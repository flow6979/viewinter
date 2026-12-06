---
title: Design BookMyShow / Ticketmaster
order: 5
tier: 1
time: 25
patterns: [Contention, Locks, Idempotency, Search, Virtual queue]
topics: [09-locks-and-contention, 10-idempotency-retries, 05-caching, 14-search-indexing, 07-message-queues-kafka]
askedAt: [Amazon, Meta, Uber, Flipkart, Microsoft]
---

# Design BookMyShow / Ticketmaster

**In one line:** a user finds a movie or event, sees the live seat map, holds a few seats, and pays — and the ticket must be theirs and no one else's. The whole interview collapses to one promise and one spike: **a single seat is never sold to two people, and the system survives the first-day-first-show rush of Avengers.**

**What the interviewer is really testing:** can you take a feature that looks like simple CRUD and spot that the hard part is *contention on a shared resource* — one seat, many buyers, at the same millisecond. That means knowing when to pick consistency over availability, how to hold a seat without locking a database row for ten minutes, and how to keep a sudden lakh-user spike from melting the booking path.

---

## Step 1: Clarify with the interviewer (3–5 min)

BookMyShow is broad — search, seat maps, payments, offers. Spend the first few minutes shrinking it to the parts that actually carry design weight. Each answer below flips a real decision, so ask before you draw:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Search, seats, booking in scope? Payment third-party?" | Yes | We own the booking engine but treat the payment gateway as a black box, so the flow becomes hold → pay elsewhere → confirm on webhook |
| "How long is a seat hold? 10 min?" | Yes, 10 min | A 10-min hold can't be a DB row lock (it would pin a connection); it becomes a Redis key with a 10-min TTL |
| "Zero double booking → consistency > availability?" | Yes | Booking is a CP problem: better to error out than sell one seat twice, so the write path lives in SQL with a hard constraint |
| "Slightly stale search/browse OK?" | Yes | Reads can go to a replica + cache and be eventually consistent; only the final booking write must be strict |
| "Scale? Peak?" | ~10M DAU, 1 lakh+ at once on a popular show | The average is trivial; the launch spike is the whole problem, and it forces a virtual waiting queue |
| "Recommendations, reviews, food?" | No | Out of scope — keeps us on the contention story |

> **Say:** "There are three flows: search, seat map, and book. Booking needs strong consistency; search and browse can trade consistency for availability and low latency."

## Step 2: Requirements

**Functional**
1. Search shows by city/movie/date
2. See a show's seat map (which seats are free)
3. Hold seats for 10 min → confirm with payment → ticket notification

**Out of scope:** payment internals, recommendations, reviews, food, dynamic pricing.

**Non-functional — in priority order.** This order drives every later trade-off, so state it deliberately:
1. **No double booking, above all.** One seat equals exactly one confirmed booking. This is a correctness guarantee, not a performance one — which is why the booking write is strongly consistent and backed by a database constraint, not just application logic.
2. **Availability of search and browse (99.99%).** People browsing shows vastly outnumber people buying, and a browsing outage looks like the whole site is down. These reads stay up even when the booking primary is struggling, because they live on a different, replicated path.
3. **Latency.** Search p99 < 500 ms and hold p99 < 200 ms, because a slow seat-selection screen during a hot launch is where users rage-quit. Holds must be fast *especially* under load — that's the moment contention peaks.
4. **Scale.** 10M DAU, roughly 100:1 read/write, and up to 1 lakh users hitting one show in one minute at launch. The average is small; it's that concentrated spike that dictates the architecture.

**CAP choice:** the booking write is **CP** — if the Postgres primary is unreachable we'd rather return an error than risk a double sell, so booking pauses during a failover. Search and the seat map are **AP** — served from replica + cache, allowed to be slightly stale, with the authoritative check deferred to the moment of booking.

## Step 3: Estimation (only what changes the design)

Don't estimate for its own sake. Compute each number only until it forces a decision, then stop.

- **The read average is easy; it just needs a cache.** 10M DAU browsing ~10 pages each is **~100M reads/day ≈ 1,200 QPS**, and a 10x peak is ~12K QPS. A single database can't comfortably serve 12K QPS of seat-map and search reads, so this number is exactly why we put a **cache plus read replica** in front of reads — not because the data is large, but because the read fan-out is.
- **Bookings are tiny — one SQL database is genuinely enough.** ~1M bookings/day is only **~12 writes/sec**. Saying this out loud matters: it tells the interviewer you won't reach for Cassandra or sharding when a single Postgres primary handles the write volume with room to spare. The write problem here is *correctness under contention*, not throughput.
- **The launch spike is the real design driver.** 1 lakh users, one show, one minute. This isn't about QPS — it's a thundering herd all contending for the same few hundred seats. That concentration is what forces a **virtual waiting queue** to admit users in controlled waves, because no amount of autoscaling fixes contention on one show's rows.
- **The catalog is small and structured.** A few thousand movies and ~1 lakh shows/day, queried by city/movie/date — structured filters over a small dataset. That points at a **Postgres index plus cache**, not a separate search cluster like Elasticsearch.

> **Say:** "The challenge here isn't throughput — bookings are only ~12/sec. It's contention on a single seat and a sudden spike on one popular show."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Event/Movie | id, name, duration, language |
| Venue | id, city, screens |
| Show | id, event_id, venue_id, start_time |
| Seat | show_id, seat_id, price_tier, status |
| Booking | id, user_id, show_id, seat_ids, status (`PENDING`, `CONFIRMED`, `CANCELLED`), payment_id, idempotency_key |

```mermaid
erDiagram
  EVENT ||--o{ SHOW : has
  VENUE ||--o{ SHOW : hosts
  SHOW ||--o{ SEAT : contains
  SHOW ||--o{ BOOKING : for
  BOOKING }o--o{ SEAT : locks
```

## Step 5: APIs

```http
GET  /shows?city=pune&movie=123&date=2026-10-10     → list of shows
GET  /shows/{showId}/seats                          → seat map + status
POST /bookings/hold   {showId, seatIds}             → {holdId, expiresAt}
POST /bookings/confirm {holdId, paymentToken}       → {bookingId, status}
     Header: Idempotency-Key: <uuid>
```

> **Say:** "Separate hold and confirm APIs: blocking a seat and paying are two steps, up to 10 min apart."

## Step 6: High-level design

The cleanest way to design this live is to build the simplest thing that works, then let each number from Step 3 knock it over. That shows the interviewer you add complexity only when a real requirement demands it.

**v1 — the strawman.** One service in front of one Postgres. Search is an indexed query; the seat map is a `status` column; a booking is a single transaction that flips free seats to booked. This genuinely satisfies all the functional requirements, and at ~12 bookings/sec it would run fine — say so, because it proves you're not over-engineering. Now break it, one requirement at a time:

1. **12K peak reads crush the single database.** Browse and seat-map reads are 100x the writes and spike to ~12K QPS; pointing all of that at the booking primary would starve the writes that actually need it. → Split off a **Show Service** that reads from a **Postgres read replica** with a **Redis cache** in front. Reads are allowed to be slightly stale (AP), so this is safe, and it keeps the primary free for the one thing that must be consistent.
2. **A 10-minute hold can't be a database lock.** The natural instinct — `SELECT ... FOR UPDATE` while the user pays — would pin a DB connection for up to ten minutes per seat; a few thousand concurrent holds and the connection pool is dead. → Move the hold into **Redis** as `SET hold:show:seat NX PX 600000`: atomic, fast, and it auto-releases when the TTL lapses, so an abandoned checkout frees the seat on its own with no cleanup job.
3. **1 lakh users on one show is pure contention.** Even with Redis holds, a lakh people racing for a few hundred seats hammers the same keys and rows. → Put a **virtual waiting room** (a Redis sorted set) in front of the booking flow that admits a few thousand users at a time. The rest see "you're #2,341 in line" instead of a crashed page — the spike is smoothed into waves the booking path can actually handle.
4. **Sending the ticket must not slow the booking.** If the booking transaction also calls the SMS/email provider inline, a slow provider makes every booking slow. → Write an **outbox row inside the booking transaction** and let a separate **notification worker** deliver the ticket asynchronously with retries. The booking commits the instant the seat is secured.

That reasoning produces this architecture:

```mermaid
flowchart LR
  C["Client app"] --> G["API Gateway + Rate limiter"]
  G --> S["Show Service: search + seat map"]
  G --> B["Booking Service"]
  S --> RC[("Redis: cache, holds, waiting room")]
  S --> RR[("Postgres read replica")]
  B --> RC
  B --> DB[("Postgres primary")]
  DB -- "replication" --> RR
  B --> PG["Payment Gateway"]
  PG -- "webhook" --> B
  DB -- "outbox table" --> W["Notification worker"]
  W --> SMS["SMS / email provider"]
```

**Walk one booking through it:**
1. **Browse and pick a seat (read).** The client goes through the gateway to the Show Service, which checks the Redis cache first and on a miss reads the Postgres replica — search uses `pg_trgm` (so "avengr" still matches), and the seat map comes from the replica. Being a second or two stale here is fine; the authoritative check happens at booking.
2. **Hold.** The user taps seats and the Booking Service runs `SET hold:show:seat NX PX 600000` in Redis. Success returns a `holdId` and a 10-minute expiry; if the user wanders off, the TTL expires and the seat quietly returns to the pool.
3. **Confirm (write).** The user pays on the external gateway, which calls back via webhook. On success the Booking Service inserts the booking in a single Postgres primary transaction — the `UNIQUE(show_id, seat_id)` constraint is the hard guarantee that blocks a double sell — writes the outbox row in the *same* transaction, then deletes the Redis hold. The primary replicates to the read replica so the seat map updates.
4. **Notify (async).** The notification worker picks up pending outbox rows and sends the ticket over SMS/email with retries. A slow provider delays the SMS, never the booking.

**What lives where, and why:**
- **Postgres primary** — the single source of truth for bookings and seats. It carries the `UNIQUE(show_id, seat_id)` constraint, the unique idempotency key, and the outbox table, because *all* strong consistency has to live in one place that can enforce it transactionally.
- **Postgres read replica** — absorbs the 12K QPS of search and seat-map reads. It can lag a little, which is exactly acceptable for browse traffic and keeps that load off the primary.
- **Redis** — three short-lived, hot workloads: seat holds (TTL-based auto-release), the waiting room (a sorted set for fair FIFO admission), and the read cache. None of it needs durability; even if Redis is wiped, the DB constraint still prevents any double booking.
- **Payment Gateway** — external charge plus the success/failure webhook; we never store card data.
- **Notification worker → SMS/email** — outbox-driven ticket delivery, decoupled so provider latency never touches the booking path.

## Step 7: Main flow: booking a seat

```mermaid
sequenceDiagram
  participant U as User
  participant B as Booking Service
  participant R as Redis
  participant DB as Postgres
  participant P as Payment Gateway
  U->>B: POST /hold {show 42, A5}
  B->>R: SET hold:42:A5 user1 NX PX 600000
  R-->>B: OK
  B-->>U: holdId, expires in 10 min
  U->>P: pay
  P-->>B: webhook: payment success
  B->>DB: BEGIN, INSERT booking show 42 A5 UNIQUE, INSERT outbox, COMMIT
  DB-->>B: OK
  B->>R: DEL hold:42:A5
  B-->>U: Booking CONFIRMED
```

## Step 8: Data model & DB choice

Don't start from "which database do I like". List the access pattern for each kind of data, and the right store falls out of it:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Shows, venues, movies, seat inventory | small, relational, read-heavy, filtered by city/movie/date | **Postgres + Redis cache** | tiny structured catalog where indexes and joins help; cache the hot seat maps so browse stays fast |
| Bookings + booked seats | ~12 writes/sec, but each must be exactly-once per seat | **Postgres primary** with `UNIQUE(show_id, seat_id)` | the one place correctness matters; a DB constraint is the only thing that truly can't double-sell |
| Seat holds | thousands of short-lived keys, atomic set, auto-expire in 10 min | **Redis** with TTL | in-memory speed and native expiry; a hold is temporary state, not a record of truth |
| Waiting room | a lakh users ordered fairly, admitted in waves | **Redis sorted set** | O(log N) rank/pop, fair FIFO, nothing durable needed |
| Ticket delivery intent | one row per booking, consumed once by a worker | **Postgres outbox table** | written in the booking txn so it can't be lost, polled and sent asynchronously |

```sql
bookings(id PK, user_id, show_id, status, payment_id, idempotency_key UNIQUE, created_at)
booking_seats(booking_id, show_id, seat_id, UNIQUE(show_id, seat_id))
```

```sql
outbox(id PK, booking_id, type, payload, status, created_at)   -- written in the same transaction
```

`UNIQUE(show_id, seat_id)` is the single most important line in the whole design: no matter what races in Redis or the application, the database itself physically refuses to record the same seat twice.

**Why not just one database — or a NoSQL store — for everything?** The booking write needs a multi-row ACID transaction (insert the booking, insert its seats, write the outbox, all or nothing) and a hard uniqueness guarantee. Cassandra or DynamoDB give you scale but weak multi-row transactions, so you'd have to rebuild uniqueness in application code — exactly the thing that double-sells under contention. Postgres gives it for free, and at ~12 writes/sec we never need the scale NoSQL would buy. Conversely, the holds and waiting room are high-churn, millisecond, throwaway state — forcing them into Postgres would mean row locks and write amplification for data we're happy to lose. So each store does what it's good at: Postgres for correctness, Redis for hot ephemeral speed.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 How will you stop double booking?

**Requirement it serves:** the top NFR — one seat, one booking, no matter the race.

The problem is that two users can tap the same seat in the same instant, and payment happens minutes later, so you can't just check-then-write. The approach is two layers that cover different windows. The **Redis hold** (`SET NX PX`) handles the common case fast: the first tap wins the key atomically, the second is rejected instantly, and the hold auto-expires in 10 minutes so nothing leaks. But Redis can crash, or a payment can land *after* a hold has expired and the seat went to someone else — so the **DB unique constraint** `UNIQUE(show_id, seat_id)` is the final, non-negotiable truth: even if everything above it misbehaves, the database physically cannot insert the same seat twice. The subtle edge case worth raising yourself: payment succeeds but the DB insert fails because the seat was taken in the gap — then you **auto-refund**. Surfacing that unprompted is a strong signal.

*Trade-off:* you now hold state in two places and carry a rare refund path, in exchange for holds that are fast *and* correctness that's guaranteed at the database.

### 9.2 Avengers launch: 1 lakh people, 1 minute

**Requirement it serves:** availability and hold p99 < 200 ms *during* the spike, not just on an average day.

The problem isn't total throughput — it's a lakh users converging on one show's few hundred seats in sixty seconds, all contending for the same Redis keys and DB rows. Autoscaling the services doesn't help, because the bottleneck is contention on shared state, not CPU. The approach is to control *admission*: a **virtual waiting queue** backed by a Redis sorted set holds everyone in line and admits ~5,000 at a time into the actual booking flow, with the rest seeing a live "you're #2,341 in line". The seat map they stare at while waiting is served from **cache/CDN**, never the DB, and the gateway adds a **per-user rate limit plus CAPTCHA** to keep bots from grabbing the whole hall.

```mermaid
flowchart LR
  U["1 lakh users"] --> WQ["Waiting Room\nRedis sorted set"]
  WQ -- "5000 at a time" --> B["Booking flow"]
  WQ -. "position update via SSE" .-> U
```

*Trade-off:* users wait a little, in exchange for a system that stays up and admits people in a fair FIFO order instead of collapsing.

### 9.3 How does the seat map stay live?

**Requirement it serves:** availability for browsing; a slightly stale map is acceptable (AP).

The problem is that seats are being held and released constantly during a hot show, so a seat map snapshot goes stale within seconds — but making it perfectly live for a lakh viewers is expensive. The pragmatic approach is **5-second polling from the cache**, which is cheap and good enough: worst case a user taps a seat that just got held and is told to pick again. For genuinely hot shows you can upgrade to **SSE/WebSocket push** that updates the map the moment a seat is held — but only there, because the connection cost isn't worth it for ordinary shows.

*Trade-off:* a map that can be ~5 seconds stale, in exchange for a simple, cheap read path that scales to the whole catalog.

### 9.4 No double charge on payment

**Requirement it serves:** an effectively exactly-once charge, even when the client or gateway retries.

The problem is that networks retry: the client may resend a confirm, and payment gateways happily deliver the same webhook twice. The approach is idempotency at both ends. Every confirm carries an **Idempotency-Key**; if we've seen that key before we return the original booking result instead of charging again. And because the webhook itself can duplicate, the `payment_id` is **unique** in the bookings table, so a repeated webhook is a no-op rather than a second booking.

*Trade-off:* you store and look up idempotency keys on every confirm, in exchange for retries that are always safe.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Postgres** for bookings | ACID + unique constraint, ~12 writes/sec | **Cassandra/DynamoDB:** weak multi-row txns. Sacrifice: single primary, failover pauses booking a few sec |
| **Redis TTL** for seat hold | Thousands of holds/sec, atomic `NX`, auto-release | **DB `held_until`:** lock contention on same rows. Sacrifice: Redis down = holds lost (DB safe) |
| **No pessimistic lock** | Cannot hold a DB lock for 10 min | `SELECT FOR UPDATE` → connections run out. Sacrifice: rare refund |
| **Postgres + `pg_trgm` + cache** for search | Structured filters, small catalog | **Elasticsearch:** CDC + extra cluster, lag. **LIKE:** no typos. Sacrifice: basic ranking |
| **Outbox + worker** for notifications | ~12/sec, atomic with booking, retries | **Kafka:** overkill, one consumer. **Sync call:** slow SMS = slow booking. Sacrifice: polling delay |
| **Virtual queue** at peak | Load control, fair FIFO | **Autoscaling only:** slow, DB/locks still bottleneck. Sacrifice: users wait |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Redis down | Holds lost | DB constraint still blocks; Redis replica + sentinel |
| Payment webhook missed | Money taken, booking PENDING | Reconciliation job asks gateway every 5 min |
| Booking service crash | In-flight fail | Stateless replicas; retry safely with idempotency key |
| Hot show | All load on one show | Waiting room + cache |
| Notification worker down | Ticket SMS late | Outbox rows stay pending, retried later; booking safe |

## Step 12: How to make it better (say this yourself at the end)

- Fully live seat map via **WebSocket**
- **Multi-region:** search in every region, booking in one primary region (consistency)
- **Elasticsearch when** full-text + relevance ranking over events, artists, venues is needed

## Step 13: Likely follow-up questions

- "Redis lock vs DB lock, why both?" → Step 9.1
- "No payment in 10 min?" → TTL expires, seat free, booking `CANCELLED`
- "Payment succeeded, seat taken?" → auto refund
- "Group of 6 seats?" → hold all atomically in one Lua script; one fails → release all
- "Stale search?" → acceptable, final check at booking
- **Senior signal:** hold TTL vs payment race: slow gateway → hold expires → seat goes to someone else → late payment. DB constraint blocks it, but auto refund + payment window < hold TTL are needed.

## 2-minute recap

> Read-heavy, booking strongly consistent. Show Service (replica + Redis, `pg_trgm`, no ES) + Booking Service. Hold (Redis `SET NX PX 10min`) → confirm (Postgres txn, `UNIQUE(show_id, seat_id)`), safe even if Redis fails. Payment: idempotency key + reconciliation. Peak: virtual queue + rate limit + cached seat map. Notifications: outbox + worker (no Kafka).

## Checklist

- [ ] I can ask the interviewer the clarifying questions without notes
- [ ] I can explain the 2-step hold + confirm flow
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can explain both layers against double booking (Redis + DB constraint)
- [ ] I can explain the virtual queue for peak traffic
- [ ] I can tell how the idempotency key and payment reconciliation work
- [ ] I can say 3 trade-offs from the decision table without notes
