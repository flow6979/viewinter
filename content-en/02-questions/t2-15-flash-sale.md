---
title: Design Flash Sale (Big Billion Day / Lightning Deal)
order: 15
tier: 2
time: 22
patterns: [Contention, Atomic counters, Virtual queue, Rate limiting, CDN]
topics: [09-locks-and-contention, 05-caching, 07-message-queues-kafka, 11-rate-limiting, 12-blob-storage-cdn, 10-idempotency-retries, 16-distributed-transactions]
askedAt: [Flipkart, Amazon, Meesho, Myntra, Alibaba, Walmart]
---

# Design Flash Sale (Big Billion Day / Lightning Deal)

**In one line:** at 12 sharp, 1,000 iPhones go on sale at ₹49,999 and a million people press "Buy" in the same second. The whole problem is surviving that one-second thundering herd with **zero oversell**, no crash, and bots kept out.

**What's being tested:** realising this is a **contention** problem, not throughput. You're not serving a million purchases — you're rejecting 999,000 cheaply and letting only the 1,000 winners reach the DB. Real skills: a funnel that sheds load at every layer, an atomic decrement on one hot key that never oversells, a waiting room that makes load predictable and fair, returning stock when a winner doesn't pay, and keeping bots out.

---

## Step 1: Clarify with the interviewer (3–5 min)

The numbers decide everything — pin down stock, demand and the rules first. Each answer changes the design:

| You ask | Typical answer | Impact on design |
|---|---|---|
| "Stock and users?" | 1,000 units, 1M users in 1 min | 1000x demand → reject most requests early |
| "Is oversell allowed?" | Zero | Atomic decrement + DB constraint |
| "Per user limit?" | 1 unit | User-level dedup key |
| "Payment window?" | 10 min | Reservation TTL, release on timeout |
| "Is a little undersell OK?" | Yes, released later | Fairness can be a bit loose |

> **Say:** "The problem is contention, not throughput. 99.9% of requests never reach the DB; only the 1,000 winners enter the order path."

## Step 2: Requirements

**Functional**
1. Users should be able to see the product page with a countdown before the sale
2. Users should be able to press "Buy" at sale start and reserve a unit (max 1)
3. Users should be able to pay within 10 min to confirm, otherwise the unit returns to the pool
4. Users should be able to see "Sold out" once stock is gone

**Out of scope:** catalog, search, recommendations, multi-item cart, returns.

**Non-functional (in priority order)** — unusual here: correctness > availability > latency, and that drives every later call:
1. **Correctness, non-negotiable.** Zero oversell, one unit per user. The 1,001st iPhone is a public embarrassment + refund → rather undersell slightly than oversell by one.
2. **Availability under load.** 99.99% — the sale path may *throttle* (make people wait) but never *crash*. A down page during Big Billion Day is the headline nobody wants.
3. **Latency.** p99 < 2 sec to say "you got it" / "you're waiting" / "sold out" — slow is OK, silence isn't.
4. **Fairness.** Roughly FIFO, no bot advantage, so the sale feels honest.
5. **Scale:** the funnel in Step 3.

**CAP choice:** inventory → **consistency** (stock Redis primary down → pause the sale, don't risk oversell). Product page + queue position → **availability** (slightly stale countdown/position is fine, keeps it smooth).

## Step 3: Estimation (only what changes the design)

Demand shrinks 10–100x at every layer — that's why a funnel works:

- **Page read ~500K QPS** (a million refreshing) → no origin fleet scales to that in 30 sec, so served entirely from a **CDN**; app servers never see it.
- **Buy burst ~200K QPS** (first 10 sec) vs one Redis key's ~100K ops/sec ceiling → that gap forces a **waiting room / rate limit in front**, admitting buyers at a serveable rate.
- **DB does almost nothing** — only **1,000** reservations succeed → a plain **synchronous insert** into Postgres. The spike never reaches the DB, so Kafka here is pure latency for no benefit.

> **Say:** "It's a funnel: ~500K QPS at the CDN, ~200K at the gateway, a few thousand at Redis, and only ~1,000 at the DB. Each layer cuts the load 10–100x, so the database never feels the storm."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Sale | id, product_id, start_at, end_at, total_stock, per_user_limit |
| Inventory (Redis) | `stock:{saleId}` counter |
| Reservation | id, sale_id, user_id, status (`RESERVED`/`PAID`/`EXPIRED`), expires_at |
| Order | id, user_id, sale_id, reservation_id, payment_id, status |

```mermaid
erDiagram
  SALE {
    string id PK
    string product_id FK
    int total_stock
  }
  INVENTORY {
    string sale_id FK
    int stock
  }
  RESERVATION {
    string id PK
    string sale_id FK
    string user_id FK
    string status
  }
  ORDER {
    string id PK
    string sale_id FK
    string reservation_id FK
    string status
  }
  SALE ||--|| INVENTORY : "tracks (sale_id)"
  SALE ||--o{ RESERVATION : "has (sale_id)"
  RESERVATION ||--|| ORDER : "converts to (reservation_id)"
  SALE ||--o{ ORDER : "has (sale_id)"
```

## Step 5: APIs

```http
GET  /sales/{saleId}                     → product + countdown (CDN cached)
POST /sales/{saleId}/enter               → {queueToken, position}
GET  /sales/{saleId}/queue/{token}       → {position} or {admitted, buyToken}
POST /sales/{saleId}/reserve {buyToken}  → {reservationId, expiresAt} or SOLD_OUT
POST /orders {reservationId, paymentToken}
     Header: Idempotency-Key: <uuid>     → {orderId, status}
```

## Step 6: High-level design

Start with the one-liner and let the herd knock it over:

- **v1:** one Postgres statement does it all — `UPDATE sales SET sold = sold + 1 WHERE id=? AND sold < total_stock`, then a reservation insert. This is correct (the `WHERE` guarantees no oversell) and stays the winners' write. Now break it:
- **A million page refreshes crush the origin** (500K QPS reads) → serve page + countdown from a **CDN**, read traffic dies at the edge.
- **200K buy clicks on one Postgres row = lock pile-up**, whole DB stalls → live stock counter in **Redis + Lua** (single-threaded, atomic check-and-decrement in one hop at ~100K ops/sec).
- **Even Redis can't take 200K QPS on one key, and a raw rush isn't fair** → a **virtual waiting room (Redis ZSET)** in front: FIFO queue, an admission worker releases at a fixed serveable rate — caps the stock-key load and makes the sale fair, not a fastest-connection lottery.
- **Winners need durable records** → **Reservation Service** does a synchronous insert into **Postgres** (~1,000 rows, **no Kafka**), `CHECK` + `UNIQUE` as the final backstop.
- **Unpaid reservations leak stock** → an **Expiry worker** sweeps every 30 sec, expires past-TTL reservations, and `INCR`s stock back in Redis.

```mermaid
flowchart LR
  U["Users"] --> CDN["CDN product page"]
  U --> G["API Gateway + Bot filter"]
  G --> WR["Waiting Room Service"]
  WR --> RQ[("Redis queue ZSET")]
  G --> RS["Reservation Service"]
  RS --> RI[("Redis stock + Lua")]
  RS --> DB[("Postgres sales, reservations, orders")]
  G --> OS["Order Service"]
  OS --> DB
  OS --> PG["Payment Gateway"]
  EX["Expiry worker"] --> DB
  EX --> RI
```

**Flow:** User loads page + countdown entirely from the **CDN** (absorbs the 500K QPS). At sale start the "buy" click → **Gateway** (bot filter) → Waiting Room Service drops the user into the **Redis queue ZSET** (FIFO) and returns their position; an admission worker releases at a fixed rate, handing a short-lived `buyToken`. With it, the Reservation Service runs the **Redis stock Lua script** (check-not-bought, check-stock, decrement, record-user — one atomic hop) → on success a synchronous insert into **Postgres** (~1,000 winners, no queue). User has 10 min to pay → Order Service converts to an order, charges, writes to Postgres. Every 30 sec the Expiry worker marks unpaid past-TTL reservations `EXPIRED` and `INCR`s stock back in **Redis**.

**What lives where:** **CDN** = static page + countdown, the deliberate first line of defence turning a 500K-QPS read storm into near-zero origin load. **Redis queue ZSET** = waiting-room order scored by arrival timestamp — caps buy-attempt rate to what the stock key serves *and* makes the sale provably FIFO-fair. **Redis stock + Lua** = live counter + per-user set, source of truth for the decrement *during* the sale; single-threaded Lua = lock-free atomicity for 200K contending requests at ~100K ops/sec. **Postgres** = durable record of ~1,000 winners with `CHECK(sold <= total_stock)` + `UNIQUE(sale_id, user_id)` as the backstop — if Redis says "yes" wrongly after failover, the constraint still refuses to oversell.

## Step 7: Main flow: from buy click to order

```mermaid
sequenceDiagram
  participant U as User
  participant W as Waiting Room
  participant R as Reservation Svc
  participant RD as Redis
  participant DB as Postgres
  participant O as Order Svc
  U->>W: POST /enter
  W-->>U: queueToken, position 4512
  W-->>U: admitted, buyToken
  U->>R: POST /reserve buyToken
  R->>RD: EVAL lua - check user, DECR stock
  RD-->>R: OK, left 312
  R->>DB: INSERT reservation UNIQUE sale_id user_id
  R-->>U: reserved, pay in 10 min
  U->>O: POST /orders with paymentToken
  O->>DB: UPDATE reservation PAID WHERE status RESERVED
  O-->>U: order CONFIRMED
```

## Step 8: Data model & DB choice

The access patterns split cleanly into "hot during the sale" and "durable truth", and each gets the store that fits:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Live stock + per-user dedup | 200K atomic check-and-decrement/sec during the sale | **Redis + Lua** | single-threaded atomicity at ~100K ops/sec; a DB row would lock-contend |
| Waiting-room order | FIFO by arrival, millions of short-lived entries | **Redis ZSET** | sorted-by-score reads, in-memory, auto-expiring |
| Reservations / orders / sale | ~1,000 durable rows, must be correct + queryable | **Postgres** | ACID + `CHECK`/`UNIQUE` constraints as the oversell backstop |

```sql
sales(id PK, product_id, start_at, end_at, total_stock, sold INT,
      CHECK (sold <= total_stock))
reservations(id PK, sale_id, user_id, status, expires_at,
             UNIQUE(sale_id, user_id))
orders(id PK, reservation_id UNIQUE, payment_id UNIQUE, status)
```

**Why two stores, not one?** The sale has two phases with opposite needs. *During* the storm, correctness is a concurrency problem — 200K requests racing on one counter — which Redis Lua solves with lock-free atomicity at a rate Postgres can't match on a single row. *After* a winner is picked, correctness becomes durability + integrity — Postgres's job: reservation insert + `sold = sold + 1` in one transaction, `INCR` back on failure. Redis is the fast gatekeeper but **not** the final word — `CHECK(sold <= total_stock)` + `UNIQUE(sale_id, user_id)` mean that even if Redis loses writes on failover and lets one too many through, the DB still refuses to oversell or double-sell.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 How do you decrement inventory atomically?
**Requirement:** zero oversell, even at 200K buy QPS.
The race: two requests both read "1 left", both think they won, both decrement. A DB row would serialise them with a lock, but at 200K QPS that lock queue stalls the whole DB. Redis sidesteps it — single-threaded commands, and a **Lua script** runs as one indivisible unit, so check + decrement + per-user dedup happen with nothing interleaved:
```lua
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return -2 end  -- already bought
local s = tonumber(redis.call('GET', KEYS[1]))
if s <= 0 then return -1 end                                           -- sold out
redis.call('DECR', KEYS[1]); redis.call('SADD', KEYS[2], ARGV[1])
return s - 1
```
A plain `DECR` would work (go negative, `INCR` back), but folding dedup into the same script closes the "two tabs, one user" gap atomically. The moment stock hits 0 we set a `soldout:{saleId}` flag the gateway and CDN read, so the remaining requests get "Sold out" at the edge and never touch Redis. If a single key becomes the bottleneck, **split the stock** — say 10 keys of 100 — and route each user by hash, falling through to another key if theirs is empty.
*Trade-off:* a failover can lose the last few decrements, so Redis isn't the final count. The DB `CHECK` is the net; accept a tiny undersell over any oversell risk.

### 9.2 Virtual waiting room and queue admission
**Requirement:** fairness + a fixed, serveable load — no crash, no bot advantage.
Without a waiting room, 200K hit the reservation path at once and the fastest connections (often bots) win — neither stable nor fair. So `/enter` adds the user to a sorted queue, `ZADD queue:{saleId} <timestamp> <userId>` (arrival timestamp = score → explicitly FIFO). An admission worker releases at a controlled rate, ~N (2,000)/sec, handing each a **signed `buyToken`** valid ~2 min; only a token holder can reserve, so stock-key load is capped at a serveable rate. Client polls or SSEs its position; once stock hits 0 everyone still queued sees "Sold out".
*Trade-off:* users wait a little + an extra service — but load is predictable and the sale is fair.

### 9.3 Payment timeout and stock release
**Requirement:** a unit is never sold twice, and unpaid units come back instead of leaking.
A reservation holds a unit 10 min via TTL. The expiry worker runs every 30 sec: for each `status=RESERVED AND expires_at < now()`, flips it `EXPIRED`, `INCR`s stock back, removes the user from the dedup set — units flow to people still queued. The subtle race: the worker expiring vs the user paying at the last second. Resolved with a conditional update, `UPDATE reservations SET status='PAID' WHERE id=? AND status='RESERVED'` — whichever runs first wins atomically. If expiry won, the late payment finds 0 rows and gets an **automatic refund**, not a phantom order.
*Trade-off:* shorter TTL returns stock faster (less undersell) but fails more slow payers; longer TTL is kinder but locks units longer.

### 9.4 Bot protection
**Requirement:** real users, not scripts, get the product.
Bots can make a perfect sale feel rigged, so defence is layered. Require login + verified phone; block brand-new accounts or give them low queue priority (bots mint accounts in bulk). At the gateway: per-user/IP/device rate limits + device fingerprinting, and a CAPTCHA on `/enter`. The `buyToken` is signed and user-bound, so a swarm can't share or replay it. Finally, aggregate-only patterns (many accounts on one address/card) are caught by a post-sale fraud check that cancels those orders.
*Trade-off:* every check adds friction and turns away a few genuine users — each layer balances stopping bots vs punishing real buyers.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Redis Lua** decrement | Atomic, ~100K ops/sec, dedup included | **DB row update:** lakhs of lock waits. **Optimistic locking:** retry storm. Sacrifice: writes lost on failover |
| **DB CHECK + UNIQUE** | No oversell even if Redis fails | **Only Redis:** oversell on failover. Sacrifice: Redis "yes", DB "no" = user error |
| **Virtual waiting room** | Fixed-rate load, FIFO | **Rate limit + autoscale:** unfair, hot key. Sacrifice: extra service, wait |
| **Sync DB insert** | ~1,000 inserts, truth right away | **Kafka/SQS:** spike never reaches the DB, useless lag. Sacrifice: DB down = sale paused |
| **CDN** product page | 500K QPS at the edge | **App servers:** origin goes down. Sacrifice: countdown slightly stale |
| **TTL + cron expiry** | Unpaid units come back | **Decrement after pay:** 1,000+ pay, refunds. **Delay queue:** overkill. Sacrifice: ~30 sec delay |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Redis primary crash | Decrements lost | DB constraint; AOF `everysec` + replica; dedicated Redis |
| Postgres slow/down | Lua won, insert failed | `INCR` back, user gets "retry"; DB down → pause sale |
| Payment gateway slow | Reservations expire | Raise TTL, dedicated gateway capacity |
| Hot key | One shard at 100% CPU | Split stock, sold-out flag at the edge |
| Bots | Real users get nothing | CAPTCHA, signed tokens, rate limit, fraud check |

## Step 12: How to make it better (say this yourself at the end)

- **Pre-registration lottery:** random winners → no contention
- **Game day:** rehearse at 2x traffic
- **Graceful degradation:** turn off recos, reviews during the sale
- **Multi-region:** page via CDN in every region, inventory in one primary Redis cluster

## Step 13: Likely follow-up questions

- "Redis and DB counts differ?" → DB is truth; reconciliation after the sale
- "Buy from two tabs?" → Lua `SISMEMBER` + DB `UNIQUE(sale_id, user_id)`
- "Payment succeeded, reservation expired?" → conditional update fails, auto refund
- "10 million users?" → shard the waiting room ZSET, or a lottery
- "Prove fairness?" → timestamp FIFO + admission logs
- "Why no Kafka?" → only ~1,000 writes reach the DB
- **Senior signal:** the real single point is the stock Redis key. Plan failover (last-writes loss) and hot-shard CPU up front: dedicated Redis, stock split, edge flag, DB constraint backstop.

## 2-minute recap (read this before the interview)

> Contention, not throughput. Funnel: CDN page → gateway (bots, rate limit) → waiting room ZSET (fixed rate) → Redis Lua (dedup + decrement). Sold out → edge flag. ~1,000 winners go sync to Postgres with `CHECK(sold <= total)` + `UNIQUE(sale_id, user_id)` as backstop. 10 min TTL, expiry worker returns stock, late payment auto refund. Bots: CAPTCHA, signed tokens, per-device limits.

## Checklist

- [ ] I can tell the numbers for the funnel (CDN → gateway → waiting room → Redis → DB)
- [ ] I can write the Redis Lua script for atomic stock decrement
- [ ] I can explain how a DB constraint stops oversell
- [ ] I can explain the waiting room and the admission rate
- [ ] I can handle the race between payment timeout and stock release
- [ ] I can tell 3 ways to protect against bots
- [ ] I can tell 3 trade-offs from the decision table without looking
