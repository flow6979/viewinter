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

**In one line:** at 12 o'clock sharp, 1,000 iPhones go on sale at ₹49,999 and a million people press "Buy" in the same second. The whole problem is surviving that one-second thundering herd with **zero oversell**, no crash, and bots kept out.

**What the interviewer is really testing:** whether you realise this is a **contention** problem, not a throughput problem. You are not trying to serve a million purchases — you are trying to reject 999,000 of them cheaply and let only the 1,000 winners reach the database. So the real skills are a funnel that sheds load at every layer, an atomic decrement on a single hot key that never oversells, a waiting room that makes the load predictable and fair, returning stock when a winner doesn't pay, and keeping bots from eating the whole stock.

---

## Step 1: Clarify with the interviewer (3–5 min)

The numbers here decide everything, so pin down stock, demand and the rules before you draw. Each answer below changes the design:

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

**Non-functional (in priority order).** The priority order is unusual here — correctness beats availability beats latency — and that ranking drives every later call:
1. **Correctness is non-negotiable.** Zero oversell and one unit per user. Selling the 1,001st iPhone is a public embarrassment and a refund, so we would rather undersell slightly than oversell by one.
2. **Availability under load.** 99.99% — the sale path may *throttle* (make people wait) but must never *crash*. A down page during Big Billion Day is the headline nobody wants.
3. **Latency.** p99 < 2 sec to tell a user "you got it" / "you're waiting" / "sold out" — slow is acceptable, silence is not.
4. **Fairness.** Roughly FIFO, with no advantage for bots, so real customers feel the sale was honest.
5. **Scale:** the funnel in Step 3.

**CAP choice:** inventory chooses **consistency** — if the stock Redis primary goes down we pause the sale rather than risk overselling. The product page and queue position choose **availability** — a slightly stale countdown or position number is fine and keeps the experience smooth.

## Step 3: Estimation (only what changes the design)

The point of these numbers is to show that demand shrinks by 10–100x at every layer, which is exactly why a funnel works:

- **The page read is the biggest number, and it never touches us.** A million people refreshing the product page is roughly **~500K QPS**. No origin fleet scales to that in 30 seconds, so this traffic has to be served entirely from a **CDN** — the app servers never see it.
- **The "buy" burst is what a single Redis key can't take alone.** Roughly ~200K QPS of buy clicks hit in the first 10 seconds, but one Redis key tops out near ~100K ops/sec. That gap is why we put a **waiting room / rate limit in front** — to admit buyers at a rate the stock key can actually serve.
- **The DB barely does anything, which is why there's no queue.** Only **1,000** reservations ever succeed, so the winners get a plain **synchronous insert** into Postgres. The spike never reaches the database, so adding Kafka here would be pure latency for no benefit.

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
  SALE ||--|| INVENTORY : tracks
  SALE ||--o{ RESERVATION : has
  RESERVATION ||--|| ORDER : "converts to"
  SALE ||--o{ ORDER : has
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

Start with the one-line version and let the thundering herd knock it over. That shows the interviewer you add each layer only to shed a specific load.

**v1 — the strawman.** One Postgres statement does it all: `UPDATE sales SET sold = sold + 1 WHERE id=? AND sold < total_stock`, followed by a reservation insert. This is actually correct — the `WHERE sold < total_stock` guarantees no oversell — and for a normal sale it's all you need. Keep this exact statement; it stays the winners' write. Now break it with the herd, one requirement at a time:

1. **A million page refreshes crush the origin.** 500K QPS of reads can't reach the app servers. → Serve the product page and countdown from a **CDN**, so the bulk read traffic dies at the edge.
2. **200K buy clicks on one Postgres row = a lock pile-up.** Every request fights for the same row lock, and the whole DB stalls. → Move the live stock counter into **Redis with a Lua script** — single-threaded and atomic, it does the check-and-decrement in one hop at ~100K ops/sec, far above what a DB row can.
3. **Even Redis can't take 200K QPS on one key, and a raw rush isn't fair.** → Put a **virtual waiting room (Redis ZSET)** in front: everyone joins a FIFO queue and an admission worker releases them at a fixed, serveable rate. This both caps the load on the stock key and makes the sale fair instead of a lottery for whoever has the fastest connection.
4. **Winners still need durable, correct records.** → The **Reservation Service** does a plain synchronous insert into **Postgres** (only ~1,000 rows, so **no Kafka**), with `CHECK` + `UNIQUE` constraints as the final backstop even if Redis misbehaves.
5. **Unpaid reservations would leak stock forever.** → An **Expiry worker** sweeps every 30 sec, expires reservations past their 10-min TTL, and `INCR`s the stock back in Redis so queued users get another chance.

That reasoning produces this architecture:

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

**Walk one buyer through it:**
1. **Page load.** The user opens the product page and countdown, served entirely from the **CDN**. This is where 500K QPS of reads is absorbed — the origin never sees it.
2. **Waiting room.** At sale start the "buy" click goes to the **Gateway** (which runs the bot filter), then to the Waiting Room Service, which drops the user into the **Redis queue ZSET** in FIFO order and returns their position. An admission worker releases users at a fixed rate; when the user's turn comes they receive a short-lived `buyToken` authorising a reservation attempt.
3. **Reservation.** With that token the Reservation Service runs the **Redis stock Lua script** — check-not-already-bought, check-stock, decrement, record-user — all atomically in one hop. On success it does a synchronous insert of the reservation row into **Postgres** (only ~1,000 winners ever get here, so no queue is needed).
4. **Order + payment.** The user has 10 min to pay; the Order Service turns the reservation into an order, charges via the Payment Gateway, and writes the order to Postgres.
5. **Expiry (background).** Every 30 sec the Expiry worker finds reservations past their TTL that were never paid, marks them `EXPIRED`, and `INCR`s the stock back into **Redis** so the next queued users can buy it.

**What lives where, and why:**
- **CDN** — the static product page and countdown. This is the deliberate first line of defence: it turns the 500K-QPS read storm into near-zero origin load, which no app fleet could absorb.
- **Redis queue ZSET** — the waiting-room order, scored by arrival timestamp. It exists for two reasons at once: it caps the rate of buy attempts to what the stock key can serve, and the timestamp ordering makes the sale provably FIFO-fair rather than a scramble.
- **Redis stock + Lua** — the live stock counter plus a per-user set, and the source of truth for the decrement *during* the sale. Single-threaded Lua gives atomicity without locks, so 200K contending requests resolve correctly at ~100K ops/sec.
- **Postgres (sales, reservations, orders)** — the durable record of the ~1,000 winners, with `CHECK(sold <= total_stock)` and `UNIQUE(sale_id, user_id)` as the correctness backstop. If Redis ever says "yes" wrongly after a failover, the DB constraint still refuses to oversell.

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

**Why two stores instead of one?** Because the sale has two phases with opposite needs. *During* the one-second storm, correctness is a concurrency problem — 200K requests racing on one counter — and Redis Lua solves that with lock-free atomicity at a rate Postgres simply can't match on a single row. *After* a winner is picked, correctness becomes a durability and integrity problem, and that is Postgres's job: the reservation insert and `sold = sold + 1` go in one transaction, and if that fails we `INCR` the unit back in Redis. Crucially, Redis is the fast gatekeeper but **not** the final word — the `CHECK(sold <= total_stock)` and `UNIQUE(sale_id, user_id)` constraints mean that even if Redis loses writes on a failover and lets one request too many through, the database still refuses to oversell or double-sell.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 How do you decrement inventory atomically?
**Requirement it serves:** zero oversell, even at 200K buy QPS.
The core race is obvious: two requests both read "1 left", both think they won, both decrement. On a DB row you'd serialise them with a lock, but at 200K QPS that lock queue is a pile-up that stalls the whole database. Redis sidesteps it because it runs commands single-threaded, and a **Lua script** executes as one indivisible unit — so the check, the decrement and the per-user dedup all happen with nothing interleaved in between:
```lua
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return -2 end  -- already bought
local s = tonumber(redis.call('GET', KEYS[1]))
if s <= 0 then return -1 end                                           -- sold out
redis.call('DECR', KEYS[1]); redis.call('SADD', KEYS[2], ARGV[1])
return s - 1
```
A plain `DECR` would also work (go negative, then `INCR` back), but folding the dedup into the same script closes the "two tabs, one user" gap in one atomic step. The moment stock hits 0 we set a `soldout:{saleId}` flag that the gateway and CDN read, so the remaining hundreds of thousands of requests get "Sold out" at the edge and never even touch Redis. And if a single stock key itself becomes the bottleneck, we **split the stock** — say 10 keys of 100 each — and route each user to one by hash, falling through to another key if theirs is empty.
*Trade-off:* a Redis failover can lose the last few decrements, so Redis is not trusted as the final count. The DB `CHECK` constraint is the safety net, and we accept a tiny undersell (a few unsold units) rather than ever risk an oversell.

### 9.2 Virtual waiting room and queue admission
**Requirement it serves:** fairness and a fixed, serveable load — no crash, no bot advantage.
Without a waiting room, 200K people hit the reservation path at once and the fastest connections (often bots) win; it's neither stable nor fair. So `/enter` adds the user to a sorted queue, `ZADD queue:{saleId} <timestamp> <userId>`, where the arrival timestamp is the score — that makes the ordering explicitly FIFO. An admission worker then releases users at a controlled rate, roughly N (~2,000) per second, handing each a **signed `buyToken`** valid for ~2 min; only a holder of that token can attempt a reservation, so the load on the stock key is capped at a rate it can actually serve. The client polls or uses SSE to learn its position, and once stock reaches 0 everyone still queued is immediately shown "Sold out".
*Trade-off:* users wait a little and we run an extra service — but in exchange the load is predictable and the sale is fair.

### 9.3 Payment timeout and stock release
**Requirement it serves:** a unit is never sold twice, and unpaid units come back instead of leaking.
A reservation holds a unit for 10 min via a TTL. An expiry worker runs every 30 sec and, for every reservation where `status=RESERVED AND expires_at < now()`, flips it to `EXPIRED`, `INCR`s the stock back in Redis, and removes the user from the dedup set — so those units flow to people still in the queue. The subtle case is the race between the worker expiring a reservation and the user paying at the last second. We resolve it with a conditional update, `UPDATE reservations SET status='PAID' WHERE id=? AND status='RESERVED'`: whichever runs first wins atomically. If expiry already won, the late payment finds 0 rows updated and gets an **automatic refund** rather than a phantom order.
*Trade-off:* a shorter TTL returns stock faster (less undersell) but fails more slow payers; a longer TTL is kinder to payers but leaves units locked up longer.

### 9.4 Bot protection
**Requirement it serves:** real users, not scripts, get the product.
Bots are the one thing that can make a technically-perfect sale feel rigged, so defence is layered rather than a single check. We require login and a verified phone, and either block brand-new accounts or give them low queue priority, since bots mint fresh accounts in bulk. At the gateway we apply per-user, per-IP and per-device rate limits plus device fingerprinting, and put a CAPTCHA on `/enter` so a human has to clear the first gate. The `buyToken` is signed and bound to the user, so it can't be shared or replayed by a swarm. Finally, patterns that only show up in aggregate — many accounts on one address or card — are caught by a post-sale fraud check that cancels the fraudulent orders.
*Trade-off:* every check adds friction and will turn away a few genuine users, so each layer is a balance between stopping bots and not punishing real buyers.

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
