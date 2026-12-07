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

**In one line:** a user finds a movie, sees the live seat map, holds a few seats, and pays — and the ticket must be theirs alone. Two hard parts: **a single seat is never sold twice, and the system survives the first-day-first-show Avengers rush.**

**What's being tested:** spotting that CRUD-looking booking is really *contention on a shared resource* — one seat, many buyers, same millisecond. So: consistency over availability, holding a seat without locking a DB row for 10 min, and keeping a lakh-user spike off the booking path.

---

## Step 1: Clarify with the interviewer (3–5 min)

BookMyShow is broad — shrink it to the parts that carry design weight. Each answer flips a real decision:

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

**Non-functional — in priority order** (this order drives every trade-off):
1. **No double booking, above all** — one seat = exactly one confirmed booking. A correctness guarantee, so the write is strongly consistent and backed by a DB constraint, not app logic.
2. **Search/browse availability (99.99%)** — browsers vastly outnumber buyers; these reads stay up even when the booking primary struggles, because they live on a separate replicated path.
3. **Latency** — search p99 < 500 ms, hold p99 < 200 ms; a slow seat screen at launch is where users rage-quit, and holds must be fast *especially* under load (peak contention).
4. **Scale** — 10M DAU, ~100:1 read/write, up to 1 lakh users on one show in one minute at launch. The concentrated spike dictates the architecture.

**CAP choice:** booking write is **CP** — primary unreachable → error rather than risk a double sell, so booking pauses during failover. Search + seat map are **AP** — replica + cache, slightly stale OK, authoritative check deferred to booking.

## Step 3: Estimation (only what changes the design)

Each number only until it forces a decision:

- **Reads ≈ 1,200 QPS, 10x peak ~12K QPS.** 10M DAU × ~10 pages = ~100M reads/day. One DB can't serve 12K QPS of seat-map/search reads → **cache + read replica**. The fan-out is big, not the data.
- **Bookings ~12 writes/sec** (~1M/day). One Postgres primary handles it easily — no Cassandra or sharding. The write problem is *correctness under contention*, not throughput.
- **Launch spike = the real driver.** 1 lakh users, one show, one minute → thundering herd on the same few hundred seats. Autoscaling can't fix row contention → **virtual waiting queue** admitting users in waves.
- **Catalog small + structured.** Few thousand movies, ~1 lakh shows/day, queried by city/movie/date → **Postgres index + cache**, not Elasticsearch.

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
  EVENT {
    string id PK
    string name
  }
  VENUE {
    string id PK
    string city
  }
  SHOW {
    string id PK
    string event_id FK
    string venue_id FK
    datetime start_time
  }
  SEAT {
    string show_id FK
    string seat_id
    string status
  }
  BOOKING {
    string id PK
    string user_id FK
    string show_id FK
    string status
  }
  EVENT ||--o{ SHOW : "has (event_id)"
  VENUE ||--o{ SHOW : "hosts (venue_id)"
  SHOW ||--o{ SEAT : "contains (show_id)"
  SHOW ||--o{ BOOKING : "booked in (show_id)"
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

Start with the simplest thing, then let each Step 3 number knock it over:

**v1 — strawman.** One service over one Postgres. Search = indexed query; seat map = `status` column; booking = one transaction flipping free seats to booked. Satisfies all functional reqs and runs fine at ~12 bookings/sec — say so, it proves you're not over-engineering. Now break it:

1. **12K peak reads crush one DB** → split off a **Show Service** reading a **Postgres read replica** with a **Redis cache** in front. Reads are AP (slightly stale OK), keeping the primary free for the consistent write.
2. **A 10-min hold can't be a DB lock** — `SELECT ... FOR UPDATE` while the user pays pins a connection per seat; a few thousand holds kills the pool. → Hold in **Redis**: `SET hold:show:seat NX PX 600000` — atomic, fast, auto-releases on TTL, so abandoned checkouts free themselves with no cleanup job.
3. **1 lakh on one show = pure contention** — even with Redis holds, they hammer the same keys/rows. → A **virtual waiting room** (Redis sorted set) admits a few thousand at a time; the rest see "you're #2,341 in line" instead of a crash.
4. **Ticket send must not slow booking** — inline SMS/email means a slow provider slows every booking. → Write an **outbox row in the booking transaction**; a separate **notification worker** delivers async with retries. Booking commits the instant the seat is secured.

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

**Flow:** Browse/pick (read) → client → gateway → Show Service checks Redis cache, on miss reads the replica (search via `pg_trgm` so "avengr" matches); a second stale is fine. Hold → Booking Service runs `SET hold:show:seat NX PX 600000`; returns `holdId` + 10-min expiry, TTL frees the seat if abandoned. Confirm (write) → user pays, gateway webhooks back; one Postgres transaction inserts the booking (the `UNIQUE(show_id, seat_id)` constraint blocks double sell) + the outbox row, then deletes the Redis hold; replica updates the seat map. Notify (async) → worker drains outbox rows, sends ticket with retries — a slow provider never delays booking.

**What lives where:** **Postgres primary** = source of truth for bookings/seats — holds the `UNIQUE(show_id, seat_id)` constraint, unique idempotency key, outbox (all strong consistency in one transactional place). **Read replica** = absorbs 12K QPS of search/seat-map reads, lag acceptable. **Redis** = seat holds (TTL auto-release) + waiting room (sorted set, fair FIFO) + read cache — no durability needed, DB constraint still blocks double booking if wiped. **Payment Gateway** = external charge + webhook, no card data stored. **Notification worker** = outbox-driven ticket delivery, decoupled from booking.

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

List the access pattern per data kind; the store falls out:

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

`UNIQUE(show_id, seat_id)` is the single most important line: whatever races in Redis or the app, the DB physically refuses the same seat twice.

**Why not one DB — or NoSQL — for everything?** The booking write needs a multi-row ACID transaction (booking + seats + outbox, all-or-nothing) and hard uniqueness. Cassandra/DynamoDB scale but have weak multi-row txns, forcing uniqueness into app code — exactly what double-sells under contention; Postgres gives it free and we never need NoSQL's scale at ~12 writes/sec. Conversely holds and waiting room are high-churn, millisecond, throwaway state — in Postgres that's row locks and write amplification for data we're happy to lose. Each store does what it's good at: Postgres for correctness, Redis for hot ephemeral speed.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 How will you stop double booking?

**Requirement:** the top NFR — one seat, one booking, whatever the race.

Two users tap the same seat at once and payment lands minutes later, so check-then-write fails. Two layers cover different windows: the **Redis hold** (`SET NX PX`) handles the common case — first tap wins atomically, second rejected instantly, auto-expires in 10 min. But Redis can crash, or payment can land *after* a hold expired and the seat went elsewhere — so the **DB constraint** `UNIQUE(show_id, seat_id)` is the final truth: the DB physically can't insert the same seat twice. Edge case to raise yourself: payment succeeds but the insert fails (seat taken in the gap) → **auto-refund**.

*Trade-off:* state in two places + a rare refund path, in exchange for holds that are fast *and* DB-guaranteed correctness.

### 9.2 Avengers launch: 1 lakh people, 1 minute

**Requirement:** availability + hold p99 < 200 ms *during* the spike.

Not total throughput — a lakh users converging on a few hundred seats in 60s, all contending for the same Redis keys and DB rows. Autoscaling doesn't help (contention, not CPU). Control *admission*: a **virtual waiting queue** (Redis sorted set) admits ~5,000 at a time, the rest see a live "you're #2,341 in line". The seat map while waiting comes from **cache/CDN**, never the DB; the gateway adds **per-user rate limit + CAPTCHA** so bots can't grab the hall.

```mermaid
flowchart LR
  U["1 lakh users"] --> WQ["Waiting Room\nRedis sorted set"]
  WQ -- "5000 at a time" --> B["Booking flow"]
  WQ -. "position update via SSE" .-> U
```

*Trade-off:* users wait a little, in exchange for a system that stays up and admits fairly instead of collapsing.

### 9.3 How does the seat map stay live?

**Requirement:** browse availability; slightly stale map OK (AP).

Seats are held/released constantly on a hot show, so a snapshot goes stale in seconds — but perfectly-live for a lakh viewers is expensive. Pragmatic: **5-second polling from cache** — worst case a user taps a just-held seat and is told to pick again. For genuinely hot shows, upgrade to **SSE/WebSocket push** that updates the moment a seat is held — only there, as the connection cost isn't worth it elsewhere.

*Trade-off:* a ~5s-stale map, in exchange for a simple, cheap read path that scales to the whole catalog.

### 9.4 No double charge on payment

**Requirement:** effectively exactly-once charge, even on client/gateway retries.

Networks retry: the client may resend a confirm, and gateways deliver the same webhook twice. Idempotency at both ends: every confirm carries an **Idempotency-Key** → a seen key returns the original booking instead of charging again; and `payment_id` is **unique** in the bookings table, so a duplicate webhook is a no-op.

*Trade-off:* store+look up idempotency keys on every confirm, in exchange for always-safe retries.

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
