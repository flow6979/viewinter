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

**In one line:** a rider enters pickup/drop, the system matches a nearby free driver, and the rider watches that driver move in real time. Two forces pull opposite: **lakhs of drivers push location every ~4s (write firehose), yet one driver must be offered to exactly one rider at a time (strict consistency).**

**What's being tested:** running two opposite workloads side by side — a write-heavy, lossy, in-memory geo stream (no durability) and a small strictly-consistent matching/ride path that must never double-assign — and picking the right store + coordination primitive for each. Plus geo basics: indexing location so "find nearby drivers" is fast, and pushing live updates to the rider.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Design Uber" is enormous — pin it to the flows that carry design weight (location, matching, tracking). Each answer flips a decision:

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

**Non-functional — in priority order:**
1. **Matching consistency first** — one driver offered to exactly one rider at a time; a double-assign means two riders think the same car is coming — visible, trust-breaking. So assignment is strongly consistent despite low volume.
2. **Location scale, second** — 1M online drivers, ~250K location writes/sec, peak ~1K ride requests/sec. The firehose breaks naive designs, so storage bends around it.
3. **Latency, third** — match p95 < 10s, live location < 2s, nearby search p99 < 100 ms; a frozen map or long spinner churns riders.
4. **Availability, with a relaxation** — 99.99% for location and matching, but location is *eventually* consistent: a 4s-stale driver dot is fine, which lets us use a fast, lossy in-memory store.

**CAP stance:** assignment is **CP** — lock + DB conditional update, so under partition fail a match rather than double-assign. Location/tracking are **AP** — serve slightly stale positions rather than block.

## Step 3: Estimation (only what changes the design)

Each number only until it forces a decision:

- **Location write rate = the whole story.** 1M drivers × every 4s = **~250K writes/sec**. No disk DB wants 250K sustained writes/sec that each touch a geo index → location *can't* live in Postgres; it goes in an **in-memory geo store (Redis GEO)** where a single-key overwrite is cheap.
- **Data small, only the latest matters.** ~100 bytes/update ≈ 25 MB/sec — modest. We only need the *current* position, so each update **overwrites** the last. Historical breadcrumbs (replay/disputes) go **async** to cheap storage, off the hot path.
- **Booking volume trivial.** 10M rides/day ≈ **120/sec** avg, ~1K/sec peak — a rounding error for one SQL DB. That's why rides (needing ACID transitions) live in **Postgres** and location doesn't.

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
  RIDER {
    string id PK
    string name
  }
  DRIVER {
    string id PK
    string status
  }
  DRIVER_LOCATION {
    string driver_id FK
    float lat
    float lng
  }
  RIDE {
    string id PK
    string rider_id FK
    string driver_id FK
    string status
  }
  FARE_ESTIMATE {
    string id PK
    string rider_id FK
    float price
  }
  DRIVER ||--|| DRIVER_LOCATION : "reports (driver_id)"
  RIDER ||--o{ RIDE : "requests (rider_id)"
  DRIVER ||--o{ RIDE : "serves (driver_id)"
  RIDER ||--o{ FARE_ESTIMATE : "requests (rider_id)"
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

Start with the simplest thing, then let each Step 3 number knock it over:

**v1 — strawman.** One Ride Service over one Postgres. Drivers POST location into a `lat/lng` column; a ride request runs a bounding-box query and updates a row to assign. Works at ~1K drivers — say so, it proves you're not over-building. Now break it:

1. **250K location writes/sec destroy Postgres** (row write + geo index + WAL each) → a separate **Location Service** on **Redis GEO**, where each update is one `GEOADD` overwriting the last position in memory. Only the latest is kept, and durability doesn't matter (lost position resent in 4s).
2. **Two matcher instances grab the same driver** → a **distributed lock in Redis** (`SET lock:driver NX PX 15s`) so only one matcher can offer a driver, backed by a **DB conditional update** as the final guard.
3. **Rider needs server-initiated live updates** — polling is wasteful and laggy → a **WebSocket Gateway** to *push* offers to drivers and locations to riders within the < 2s budget.
4. **One location stream feeds many consumers** (tracking, surge, history) — direct fan-out couples everything → publish each location event once to **Kafka**; tracking, surge, and the S3 writer are three independent consumer groups, and retention gives replay.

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

**Flow:** Location (write-heavy, async) → every ~4s driver app → gateway → Location Service → `GEOADD` into Redis GEO, overwriting the last position; the same update is emitted once to Kafka for tracking/surge/history. Match → rider request → Ride Service → Matching Service runs `GEOSEARCH` for nearby available drivers, ranks by **road ETA from Maps** (not straight-line), takes `SET lock:driver NX PX 15s` on the best, offers via WebSocket; no accept in 15s → lock expires → next candidate. Assign → on accept, a Postgres **conditional update** flips driver `AVAILABLE → ON_TRIP` and ride to `ACCEPTED` in one transaction — final guard: a lost Redis lock still fails cleanly (0 rows). Live tracking (async) → location flows Kafka → WS Gateway consumer → the node holding the rider's connection (via Redis registry) → rider's app in < 2s.

**What lives where:** **Redis GEO** = latest driver position only, city-sharded — absorbs 250K writes/sec, radius search sub-100 ms (geohash = sorted-set score), no durability needed. **Redis locks** = `lock:driver:{id}` 15s TTL — one driver, one active offer; crashed matcher auto-releases on TTL. **Postgres (rides)** = source of truth for ride state machine + fare; conditional transitions prevent double-assign and illegal jumps. **Kafka** = one location stream, three independent consumer groups (tracking, surge, history) + replay. **S3** = append-only location history for replay/disputes, cheap, off the hot path. **Maps/ETA** = road- and traffic-aware ETA to rank candidates (not the driver across a river).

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

List the access pattern per data kind; the store falls out:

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

**Why not one DB for everything?** Opposite needs. Location is a lossy 250K/sec overwrite stream where durability is pointless and only the latest matters — Postgres drowns in index churn and WAL, Redis GEO handles it in memory for free. Rides are the opposite: tiny volume, but every transition must be an ACID conditional update — the thing that actually stops a double-assign, which an in-memory store or wide-column NoSQL (weak multi-row txns) can't guarantee. Location in Redis for speed, matching in Postgres for correctness; forcing either into the other breaks the half it's bad at.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Where will you keep 250K location writes/sec?
**Requirement:** absorb the firehose while keeping nearby search p99 < 100 ms.

1M drivers × every 4s collapses any store doing a row write + B-tree update + WAL per location (Postgres). Use **Redis GEO**, where a driver's geohash *is* the sorted-set score: `GEOADD` is O(log N) and overwrites in place, `GEOSEARCH` returns a radius fast. **Shard city-wise** (`drivers:pune`, `drivers:mumbai`) so no city is a hotspot. Two cheap cuts: a **stationary driver throttles** to every 10–15s, and **no update for 30s drops a driver from the available set** so we never match a dead phone.

*Trade-off:* a Redis crash loses the last few seconds — but drivers resend within 4s, so the index self-heals; losing durability buys the throughput.

### 9.2 How will you find nearby drivers?
**Requirement:** match p95 < 10s with the *road-nearest* driver, not straight-line.

Distance to every driver = a 1M-row scan per request, hopeless. **Index by geohash**: lat/lng encodes to a short string (`tdr1v`) where a shared prefix means closeness, so radius search is a prefix lookup. Subtlety: the **boundary case** — a driver just across a cell edge has a different hash — so search your cell *plus its 8 neighbours*. (Alternatives, to show range: a **Quadtree** uses smaller cells where dense; Uber's **H3** uses hexagons so neighbours are equidistant.) The index gives 10–20 candidates cheaply; then **rank by Maps road ETA**, since the driver across the river may be 200 m away but 20 min by road.

*Trade-off:* Maps costs latency and money, so rank only the top 10–20, not every nearby driver.

### 9.3 One driver must not get two rides
**Requirement:** the top NFR — zero double assigns.

Independent matcher instances can pick the same driver at once. Two guards: first, a **distributed lock** — `SET lock:driver:d1 ride77 NX PX 15000` — only the key-winner may offer that driver; the loser moves on, and the 15s TTL auto-releases if the matcher crashes or the driver never replies. Second, since a Redis lock can be silently lost on failover, the **DB conditional update is final**: `UPDATE drivers SET status='ON_TRIP' WHERE id=d1 AND status='AVAILABLE'` — 0 rows means someone else took the driver and the assign fails cleanly.

*Trade-off:* the Redis lock isn't failover-safe, so you pay for the extra DB check that makes it ironclad.

### 9.4 Ride state machine
**Requirement:** ride state always correct, never jumps illegally (ACID).

A ride moves through a defined lifecycle; the problem is blocking illegal/out-of-order transitions (a retry turning `COMPLETED` back to `STARTED`).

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

Make every transition a **guarded update**: `UPDATE rides SET status=? WHERE id=? AND status=<expected>`, so a wrong transition affects 0 rows and is rejected. Each success also writes an event (outbox into the same Kafka) driving notifications and billing — at ~1K/sec, SQS would also do.

*Trade-off:* clients handle a 409 on a stale retry instead of assuming success — the price of never corrupting ride state.

### 9.5 Live tracking and surge
**Requirement:** rider sees the driver move with < 2s lag; surge reflects real demand.

Tracking must route a position to the *specific* node holding that rider's connection: location flows **Kafka → WS Gateway**, which looks up the rider's node in a **Redis registry** (`conn:rider1 → node7`). **Surge** is computed per geohash cell once a minute from demand/supply; above a threshold the multiplier (e.g. 1.5x) applies, and it's **locked onto the fare estimate** (valid ~2 min) so the price can't jump between seeing and booking.

*Trade-off:* the Kafka hop adds a few hundred ms, well inside the 2s budget, and buys fully decoupled consumers off one stream.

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
