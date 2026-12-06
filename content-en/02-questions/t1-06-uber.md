---
title: Design Uber / Ola
order: 6
tier: 1
time: 25
patterns: [Geospatial index, Write-heavy, Distributed lock, State machine, Real-time push]
topics: [13-geospatial, 09-locks-and-contention, 08-real-time-communication, 05-caching, 07-message-queues-kafka, 04-sharding-consistent-hashing]
askedAt: [Uber, Ola, Amazon, Google, Meta, Swiggy]
---

# Design Uber / Ola

**In one line:** a rider enters pickup and drop, the system matches a nearby free driver, and the rider watches that driver's location move toward them in real time. Two forces pull in opposite directions and define the whole problem: **lakhs of drivers each push their location every ~4 seconds (a firehose of writes), while one driver must be offered to exactly one rider at a time (strict consistency).**

**What the interviewer is really testing:** can you run two very different workloads side by side — a write-heavy, lossy, in-memory geospatial stream that doesn't need durability, and a small but strictly-consistent matching/ride path that must never double-assign a driver — and pick the right storage and coordination primitive for each. Plus the geo basics: how you index location so "find nearby drivers" is fast, and how you push live updates to the rider.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Design Uber" is enormous. Spend the first few minutes pinning it to the flows that carry the real design weight — location, matching, tracking — and dropping the rest. Each answer below flips a decision, so ask before you draw:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Scope: request, matching, tracking, fare? Payment third-party?" | Yes | We own matching and tracking; payment is a black box, so we don't design charging internals |
| "How often does a driver send location?" | Every ~4 sec | This is the dominant workload — a write firehose that forces an in-memory geo store, not a disk DB |
| "How many active drivers and riders?" | ~1M online drivers at peak, 10M rides/day | 1M × every 4s works out to ~250K location writes/sec — the number that rules out Postgres for location |
| "Strictly one ride offer per driver at a time?" | Yes | A driver is a contended resource, so matching needs a distributed lock plus a DB conditional update |
| "Pool/shared or scheduled rides in scope?" | No | Out of scope — keeps us on the matching + geo story |
| "Can we use something like Google Maps for ETA/routes?" | Yes | Maps is a black box; we rank candidates by its road ETA instead of straight-line distance |

> **Say:** "There are three flows: location updates, request + matching, and live tracking. Location is a throughput problem; matching is a consistency problem — and that split drives the whole design."

## Step 2: Requirements

**Functional**
1. Rider enters pickup/drop and sees a fare estimate + ETA
2. Rider requests a ride, system matches a nearby driver
3. Driver accepts/declines an offer, starts/ends the ride
4. Rider sees the driver's live location during the ride

**Out of scope:** payment internals, pool/shared rides, scheduled rides, ratings.

**Non-functional — in priority order.** The order isn't arbitrary; it reflects what actually hurts the business if it breaks:
1. **Matching consistency comes first.** One driver can be offered to exactly one rider at a time — a double-assign means two riders think the same car is coming, which is a visible, trust-breaking failure. So assignment is strongly consistent even though it's low volume.
2. **Scale of location, second.** 1M online drivers, ~250K location writes/sec, peak ~1K ride requests/sec. The location firehose is the thing that breaks naive designs, so the storage choice bends around it.
3. **Latency, third.** Match p95 < 10 sec, live location < 2 sec, nearby search p99 < 100 ms — a rider staring at a frozen map or a long "finding driver" spinner churns, so these are tight but not life-or-death like consistency.
4. **Availability, with a deliberate relaxation.** 99.99% for location and matching, but location is allowed to be *eventually* consistent — a driver dot that's 4 seconds stale is completely fine, and that tolerance is what lets us use a fast, lossy in-memory store.

**CAP stance:** assignment is **CP** — backed by a lock plus a DB conditional update, so under partition we'd rather fail a match than double-assign. Location and tracking are **AP** — we keep serving slightly stale positions rather than block, because a 4-second-old dot never hurt anyone.

## Step 3: Estimation (only what changes the design)

Compute each number only until it forces a decision, then move on.

- **The location write rate is the whole story.** 1M drivers each sending every 4 seconds is **~250K writes/sec**. No disk-based database wants 250K sustained writes/sec where every write also touches a geospatial index — so location *cannot* live in Postgres. It goes into an **in-memory geo store (Redis GEO)**, where an overwrite of a single key is cheap.
- **The data is small but only the latest matters.** At ~100 bytes per update that's ~25 MB/sec — modest. The key insight is we only ever need a driver's *current* position for matching, so each update **overwrites** the last; we don't accumulate. Historical breadcrumbs (for route replay and disputes) are written **asynchronously** to cheap storage, off the hot path.
- **Booking volume is trivial next to location.** 10M rides/day is **~120/sec** average, ~1K/sec at peak. That's a rounding error for a single SQL database, which is exactly why rides — the data that needs ACID transitions — comfortably live in **Postgres** while location does not.

> **Say:** "The real load is location updates at ~250K writes/sec, not bookings. Location goes in an in-memory geo index that only keeps the latest; rides are low-volume and go in SQL where I get ACID transitions."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Rider | id, name, phone, rating |
| Driver | id, vehicle, city, status (`OFFLINE`, `AVAILABLE`, `ON_TRIP`), rating |
| DriverLocation | driver_id, lat, lng, updated_at (only the latest, in Redis) |
| Ride | id, rider_id, driver_id, pickup, drop, status, fare, surge_multiplier, created_at |
| FareEstimate | id, rider_id, pickup, drop, price, expires_at |

```mermaid
erDiagram
  DRIVER ||--|| DRIVER_LOCATION : reports
  RIDER ||--o{ RIDE : requests
  DRIVER ||--o{ RIDE : serves
  RIDER ||--o{ FARE_ESTIMATE : requests
```

## Step 5: APIs

```http
POST  /fare-estimate   {pickup, drop}                 → {estimateId, price, eta, expiresAt}
POST  /rides           {estimateId}                   → {rideId, status: REQUESTED}
      Header: Idempotency-Key: <uuid>
POST  /drivers/location {lat, lng}                    → 200   (every 4 sec)
POST  /rides/{rideId}/accept                          → {status: ACCEPTED}
PATCH /rides/{rideId}  {status: STARTED | COMPLETED}  → ride
WS    /rides/{rideId}/track                           → driver location stream
```

> **Say:** "Fare estimate is a separate API; the ride is requested with that estimateId so the surge price stays locked."

## Step 6: High-level design

Build the simplest thing first, then let each number from Step 3 knock it over. That's how you show the interviewer you reach for Redis GEO and Kafka because a real requirement forced it, not by reflex.

**v1 — the strawman.** One Ride Service in front of one Postgres. Drivers POST their location into a `lat/lng` column; a ride request runs a bounding-box query to find nearby drivers and updates a row to assign one. This actually works at ~1K drivers — and saying so proves you're not over-building. Now break it, one requirement at a time:

1. **250K location writes/sec destroy Postgres.** Every update is a row write plus a geospatial index update plus WAL — Postgres falls over long before 250K/sec. → Split location into its own **Location Service** backed by **Redis GEO**, where each update is a single `GEOADD` that overwrites the driver's last position in memory. We keep only the latest, so there's nothing to accumulate, and durability doesn't matter because a lost position is resent in 4 seconds.
2. **Two matching instances can grab the same driver.** With multiple matcher instances running, two riders' searches can both pick driver `d1` at the same moment and both offer them the ride. → Put a **distributed lock in Redis** (`SET lock:driver NX PX 15s`) so only one matcher can offer a given driver, and back it with a **DB conditional update** as the final guard. This is the consistency half of the design living in exactly two places that can enforce it.
3. **The rider needs live updates the server initiates.** Polling for the driver's dot every second is wasteful and laggy. → Add a **WebSocket Gateway** so the server can *push* offers to drivers and location updates to riders within the < 2 sec budget.
4. **One location stream feeds many consumers.** Tracking needs it, surge pricing needs it, and history needs it — fanning out with direct calls couples everything and triples the write path. → Publish each location event once to **Kafka**; tracking, surge, and the S3 history writer are three independent consumer groups, and Kafka's retention gives us replay.

That reasoning produces this architecture:

```mermaid
flowchart LR
  R["Rider app"] --> G["API Gateway"]
  D["Driver app"] --> G
  G --> RS["Ride Service"]
  G --> LS["Location Service"]
  G --> WS["WebSocket Gateway"]
  LS --> GEO[("Redis GEO")]
  RS --> M["Matching Service"]
  M --> GEO
  M --> LK[("Redis locks")]
  RS --> DB[("Postgres rides")]
  RS --> MAP["Maps / ETA Service"]
  LS --> K[["Kafka"]]
  K --> WS
  K --> SP["Surge Pricing"]
  K --> H[("S3 location history")]
```

**Walk one ride through it:**
1. **Location (write-heavy, async).** Every ~4 seconds the driver app hits the gateway → Location Service → `GEOADD` into Redis GEO, overwriting the last position. The same update is emitted once to Kafka, where tracking, surge, and history each consume it independently.
2. **Match.** A rider request goes to the Ride Service, which calls the Matching Service. Matching runs `GEOSEARCH` on Redis GEO to get nearby available drivers, ranks them by **road ETA from Maps** (not straight-line distance), then takes a `SET lock:driver NX PX 15s` on the best one. With the lock held it sends the offer over the WebSocket Gateway. If the driver doesn't accept within 15 seconds, the lock expires and matching moves to the next candidate.
3. **Assign.** On accept, the Ride Service does a **conditional update** in Postgres — `AVAILABLE → ON_TRIP` for the driver and the ride to `ACCEPTED` in one transaction. This is the final, authoritative guard: even if a Redis lock was lost on failover, the DB update of zero rows means the assign fails cleanly.
4. **Live tracking (async).** Driver location flows Kafka → WS Gateway consumer → the node holding the rider's connection (found via a Redis registry) → the rider's app in under 2 seconds. Surge and the S3 history writer are just other consumers of the same stream.

**What lives where, and why:**
- **Redis GEO** — the latest driver position only, sharded city-wise. It absorbs 250K writes/sec and answers radius search in sub-100 ms because the geohash is the sorted-set score; it needs no durability since positions are re-sent constantly.
- **Redis locks** — `lock:driver:{id}` with a 15s TTL, so one driver maps to one active offer across all matcher instances, and a crashed matcher auto-releases the driver when the TTL lapses.
- **Postgres (rides)** — the source of truth for the ride state machine and fare. This is where ACID matters: conditional transitions are what actually prevent double-assign and illegal state jumps.
- **Kafka** — one location stream with three independent consumer groups (tracking, surge, history) plus replay. Doing this with direct calls or SQS would mean fanning the firehose into three separate write paths.
- **S3** — append-only location history for route replay and disputes; cheap, off the hot path.
- **Maps / ETA** — external road- and traffic-aware ETA, used to rank candidates so we don't send the driver who's physically close but across a river.

## Step 7: Main flow: ride request and matching

```mermaid
sequenceDiagram
  participant R as Rider
  participant RS as Ride Service
  participant M as Matching Service
  participant GEO as Redis GEO
  participant L as Redis Lock
  participant D as Driver
  R->>RS: POST /rides with estimateId
  RS->>M: find driver for ride 77
  M->>GEO: GEOSEARCH 2 km radius, available only
  GEO-->>M: 10 nearest drivers
  M->>M: rank by ETA from Maps
  M->>L: SET lock:driver:d1 ride77 NX PX 15000
  L-->>M: OK
  M->>D: ride offer via WebSocket
  D-->>M: accept
  M->>RS: assign d1 to ride 77
  RS->>RS: status REQUESTED to ACCEPTED, driver ON_TRIP
  RS-->>R: driver assigned, ETA 4 min
```

No accept in 15 sec / decline → release the lock, next driver in the list.

## Step 8: Data model & DB choice

List the access pattern for each kind of data, and the right store falls out of it:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Driver live location | 250K overwrites/sec, radius search, only latest, lossy OK | **Redis GEO** (city-sharded) | in-memory `GEOADD`/`GEOSEARCH`, geohash as score; no durability needed |
| Driver lock | one atomic claim per driver, auto-release on crash | **Redis** `SET NX PX 15s` | millisecond atomic set with native TTL — exactly one holder |
| Rides + drivers | ~1K writes/sec, strict state-machine transitions, fare | **Postgres** (shard by city at scale) | ACID conditional updates are the only safe way to transition and prevent double-assign |
| Location history | append-only firehose, read rarely (replay/disputes) | **S3** via Kafka (batched) | cheapest durable store; rare reads tolerate Athena-style scans |
| Location event fan-out | one stream, many independent readers, replay | **Kafka** | 3 consumer groups off one write, retention gives replay |

```sql
rides(id PK, rider_id, driver_id, status, pickup_lat, pickup_lng, drop_lat, drop_lng,
      fare, surge_multiplier, idempotency_key UNIQUE, created_at, updated_at)
drivers(id PK, city, vehicle_type, status, rating)
```

```text
Redis GEO:   GEOADD drivers:pune:available <lng> <lat> d1
Redis hash:  driver:d1 → {status, lastSeen, rideId}
Redis lock:  lock:driver:d1 → ride77  (TTL 15s)
```

**Why not one database for everything?** The two workloads have opposite needs. Location is a lossy, 250K/sec overwrite stream where durability is pointless and only the latest value matters — Postgres would drown in index churn and WAL, while Redis GEO handles it in memory for free. Rides are the exact opposite: tiny volume, but every transition must be an ACID conditional update, because that's the thing that actually stops a driver being assigned twice — and that's precisely what an in-memory store or a wide-column NoSQL (weak multi-row transactions) can't guarantee. So location lives in Redis for speed and matching lives in Postgres for correctness; forcing either into the other's store breaks the half it's bad at.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Where will you keep 250K location writes/sec?
**Requirement it serves:** absorbing the write firehose while keeping nearby search under p99 100 ms.

The problem is volume: 1M drivers updating every 4 seconds means any store that does a row write, a B-tree index update, and a WAL append per location — i.e. Postgres — collapses. The approach is **Redis GEO**, where a driver's geohash *is* the sorted-set score: `GEOADD` is O(log N) and overwrites in place, and `GEOSEARCH` returns a radius fast. To stop one city from becoming a hotspot we **shard city-wise** (`drivers:pune`, `drivers:mumbai` on separate keys/nodes). Two cheap optimisations cut the load further: a **stationary driver throttles** to every 10–15 sec, and a driver with **no update for 30 sec is dropped from the available set** so we never match a phone that fell off the network.

*Trade-off:* a Redis crash loses the last few seconds of positions — but drivers resend within 4 seconds, so the index self-heals, which is why losing durability here is an acceptable price for the throughput.

### 9.2 How will you find nearby drivers?
**Requirement it serves:** match p95 < 10 sec with the *road-nearest* driver, not the straight-line-nearest.

The naive approach — compute distance to every driver — is a 1M-row scan per request and is hopeless. The approach is to **index by geohash**: lat/lng encodes to a short string (`tdr1v`) where a shared prefix means physical closeness, so a radius search is a prefix lookup. The one subtlety to raise is the **boundary case** — a driver just across a cell edge is close but has a different hash — so you search your own cell *plus its 8 neighbours*. (Mention the alternatives to show range: a **Quadtree** uses smaller cells in dense areas; Uber's **H3** uses hexagons so all neighbours are equidistant.) The geo index gives you 10–20 candidates cheaply; you then **rank those by Maps road ETA**, because the driver across the river may be 200 m away but 20 minutes by road.

*Trade-off:* calling Maps costs latency and money, so you only rank the top 10–20 candidates rather than every nearby driver.

### 9.3 One driver must not get two rides
**Requirement it serves:** the top NFR — zero double assigns.

The problem is that independent matcher instances can pick the same driver at the same instant. The approach is two guards at two layers. First, a **distributed lock**: `SET lock:driver:d1 ride77 NX PX 15000` — only the instance that wins the key may offer that driver; the other instance sees the key taken and moves to the next candidate, and the 15s TTL auto-releases the driver if the matcher crashes or the driver never replies. Second, because a Redis lock can be silently lost on failover, the **DB conditional update is the final truth**: `UPDATE drivers SET status='ON_TRIP' WHERE id=d1 AND status='AVAILABLE'` — if it affects 0 rows, someone else already took the driver and the assign fails cleanly.

*Trade-off:* the Redis lock isn't perfectly safe on failover, so you deliberately pay for the extra DB check that makes the guarantee ironclad.

### 9.4 Ride state machine
**Requirement it serves:** the ride's state is always correct and never jumps illegally (ACID).

A ride isn't a single row flip; it moves through a defined lifecycle, and the problem is preventing illegal or out-of-order transitions (a retry turning a `COMPLETED` ride back to `STARTED`).

```mermaid
flowchart LR
  A["REQUESTED"] --> B["MATCHING"]
  B --> C["ACCEPTED"]
  C --> D["ARRIVED"]
  D --> E["STARTED"]
  E --> F["COMPLETED"]
  B --> X["CANCELLED"]
  C --> X
  B --> N["NO_DRIVER"]
```

The approach is to make every transition a **guarded update**: `UPDATE rides SET status=? WHERE id=? AND status=<expected>`, so a wrong transition simply affects no rows and is rejected. Each successful transition also writes an event (via an outbox into the same Kafka) that drives notifications and billing — at ~1K/sec this volume is small enough that SQS would also do.

*Trade-off:* clients must handle a 409 on a stale retry rather than assume success, which is the price of never corrupting ride state.

### 9.5 Live tracking and surge
**Requirement it serves:** the rider sees the driver move with < 2 sec lag; surge reflects real demand.

The problem for tracking is routing a position from a driver to the *specific* node holding that rider's connection. The approach: location flows through **Kafka → WS Gateway**, and the gateway looks up the rider's node in a **Redis registry** (`conn:rider1 → node7`) to deliver it. **Surge** is computed per geohash cell once a minute from the demand/supply ratio; above a threshold the multiplier (e.g. 1.5x) is applied, and critically it's **locked onto the fare estimate** (valid ~2 min) so the price can't jump between seeing it and booking.

*Trade-off:* the Kafka hop adds a few hundred milliseconds, which fits comfortably inside the 2-second budget and buys fully decoupled consumers (tracking, surge, history) off one stream.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Redis GEO** for live location | In-memory, 250K writes/sec, built-in radius search | **PostGIS:** can't take that many row + index updates. **Sacrifice:** durability, RAM cost |
| **Geohash / H3 cells** | Simple prefix match, easy sharding | **Distance to every driver:** 1M scan. **Quadtree:** rebalances on update. **Sacrifice:** must check 8 neighbour cells |
| **Redis lock with TTL** on driver | Fast, atomic `NX`, auto release on crash | **`SELECT FOR UPDATE`:** blocks a DB connection 15 sec. **ZooKeeper:** safer but slow. **Sacrifice:** lock loss on failover, DB check |
| **Postgres** for rides | ACID for state machine + fare, ~1K writes/sec | **Cassandra/DynamoDB:** weak conditional transitions. **Sacrifice:** shard by city ourselves at scale |
| **WebSocket** for offers + tracking | Server push, < 2 sec | **Polling:** useless requests, battery. **Sacrifice:** stateful conns, reconnect |
| **Kafka** for location stream | 250K events/sec, 3 consumer groups, replay | **SQS/RabbitMQ:** 3 queues. **Direct calls:** coupling. **Sacrifice:** cluster ops, ~100 ms hop |
| **S3** for location history | Append-only, cheap, route replay | **Cassandra:** fast reads but one more cluster. **Sacrifice:** slow history queries (Athena) |
| **ETA from Maps service** | Road + traffic aware | **Haversine:** ignores rivers/flyovers. **Sacrifice:** external call latency + cost |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Redis GEO node down | City's drivers missing from search | Replica + failover; drivers rebuild the index within 4 sec |
| Driver loses network | Stale location, wrong match | `lastSeen` > 30 sec → remove from available set |
| Matching crashes after lock | Driver stays locked | Lock TTL 15 sec, auto release |
| WebSocket gateway down | No live location | Reconnect to another node, last location via REST |
| Hot area (after a stadium match) | Too many requests in one cell | Surge + split the cell into smaller cells |
| Rider tapped twice | Two rides | Idempotency-Key, `UNIQUE` constraint |

## Step 12: How to make it better (say this yourself at the end)

- **Batch matching:** global optimal match in a 2 sec window, instead of greedy nearest-first
- **Predict next location** (speed + direction) → less effect of stale locations
- **Multi-region, city-wise stack:** one city's outage does not touch another
- **Trip chaining:** offer the next ride before the trip ends, less idle time
- **Fraud:** GPS spoofing (impossible speed jumps)

## Step 13: Likely follow-up questions

- "Why not location in Postgres?" → 250K writes/sec, only latest needed → Redis GEO (9.1)
- "Driver missed at a geohash boundary?" → own cell + 8 neighbours
- "Two instances pick the same driver?" → Redis lock `NX` + DB conditional update (9.3)
- "Driver does not accept?" → 15 sec timeout, release lock, next driver; after 3 failures, increase the radius
- "Why Kafka, not SQS?" → 250K events/sec, 3 independent consumers + replay
- **Senior signal:** raise it yourself: a hot city (Mumbai at peak) makes its Redis GEO shard and matching a hotspot; split the city into geohash cells and shard by cell. Also say that losing a Redis lock on failover is covered by the DB conditional update.

## 2-minute recap

> Load = driver location: 1M × every 4 sec = 250K writes/sec → Redis GEO (geohash, city shards). Matching: `GEOSEARCH` 10–20 drivers → rank by Maps ETA → Redis lock (`SET NX PX 15s`) → WebSocket offer. Lock + DB conditional update = one driver, one ride. Ride = Postgres state machine. Location → Kafka (tracking, surge, S3) → WS → rider. Surge = cell demand/supply, locked on the estimate.

## Checklist

- [ ] I can work out the 250K writes/sec estimate and tell why not Postgres
- [ ] I can explain nearby search with Redis GEO and geohash (with neighbour cells)
- [ ] I can tell how a distributed lock on the driver + DB conditional update stops double assign
- [ ] I can draw the ride state machine
- [ ] I can explain the live location path (driver → Kafka → WS → rider)
- [ ] I can tell the basic logic of surge pricing and ETA
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can say 3 trade-offs from the decision table without notes
