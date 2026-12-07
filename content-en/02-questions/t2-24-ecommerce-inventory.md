---
title: Design E-commerce Inventory & Orders (Amazon / Flipkart)
order: 24
tier: 2
time: 25
patterns: [Reservation with TTL, Optimistic locking, Saga, Outbox, CQRS read model]
topics: [16-distributed-transactions, 09-locks-and-contention, 10-idempotency-retries, 07-message-queues-kafka, 14-search-indexing, 05-caching, 06-cap-consistency]
askedAt: [Amazon, Flipkart, Walmart, Myntra, Meesho, Shopify]
---

# Design E-commerce Inventory & Orders (Amazon / Flipkart)

**In one line:** user browses the catalog, adds to cart, checks out. Two promises carry the whole problem: **never sell the same unit twice (no oversell)**, and keep data consistent as an order moves across separate order, payment, inventory and shipping services that share no database.

**What's being tested:** separating a read path that wants speed + availability (catalog, search, "in stock" badge) from a write path that wants correctness (inventory, orders) — then wiring reservation-with-TTL, an oversell guard, a saga with compensations, and the outbox pattern, choosing eventual vs strong consistency at each point.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Catalog, cart, checkout, inventory, tracking? Payment third-party?" | Yes | No payment internals |
| "Multiple warehouses? Stock per warehouse?" | Yes, 50+ | Inventory key = (sku, warehouse) |
| "Is oversell acceptable?" | No (small buffer ok) | Strong consistency at checkout |
| "Can the 'In stock' badge be a bit stale?" | Yes, a few seconds | Cache + search index, eventual |
| "How long to hold stock at checkout?" | 10–15 min | Reservation TTL |
| "Flash sale (Big Billion Days) in scope?" | Normal flow, mention the spike | Flash sale separate, link it |

> **Say:** "Browse/search is cached and eventual; checkout reservation is strong. A saga across order, payment, inventory and shipping."

## Step 2: Requirements

**Functional**
1. Search + product page (price, details, "In stock" badge)
2. Cart add/remove
3. Checkout: reserve stock → payment → confirm order
4. Order tracking (placed, packed, shipped, delivered, cancelled)

**Out of scope:** payment internals, flash sale spikes, seller onboarding, pricing/discounts, reviews. WMS events only as input.

**Non-functional (in priority order)**
1. **No oversell:** strong consistency at checkout
2. **Durability:** a confirmed order is never lost
3. **Availability:** browse/cart 99.99%, checkout 99.9%
4. **Latency:** product page p99 < 200ms, checkout < 2s (excl. payment)
5. **Scale:** 50M DAU, ~60K peak read QPS, ~600 orders/sec peak (100:1 read/write)

**CAP choice:** reserve + order → **CP** (a failed checkout beats selling missing stock). Catalog, badge, cart → **AP** (stale is fine, down is not).

## Step 3: Estimation (only what changes the design)

Reads are large but easy; writes are small but hard — that split is the whole design.

- **Reads huge → cache + CDN.** 50M DAU × ~20 views = **1B reads/day, ~12K QPS, ~60K at 5x peak**. Too much for the primary, but product pages barely change → **cache + CDN** in front of Postgres keeps p99 < 200ms.
- **Writes tiny → no sharding yet.** ~5M orders/day = **~60/sec, ~600/sec on a 10x sale day** → one Postgres primary handles it. Don't shard; the numbers don't justify it.
- **Catalog large but static.** 100M SKUs × ~5KB ≈ **500 GB** → fits Postgres as source of truth + **Elasticsearch** for full-text + facets.
- **Event volume modest → rules Kafka out.** ~5 events/order = **~3K events/sec peak** → SNS/SQS with per-consumer retries + DLQ; Kafka's replay + 100K/sec would be over-engineering.
- **The enemy is contention, not throughput.** A hot SKU (iPhone launch) draws thousands of writes/sec onto a *single inventory row*. The fight is serialising that one row without overselling.

> **Say:** "There are only two hard parts here: read scale, solved by caching, and hot-SKU contention, solved by an atomic conditional update plus reservation."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Product / SKU | sku_id, title, attributes, price, seller_id |
| Inventory | sku_id, warehouse_id, total, reserved, version |
| Reservation | id, order_id, sku_id, warehouse_id, qty, status (HELD/CONFIRMED/RELEASED), expires_at |
| Cart | user_id, items[{sku_id, qty}] |
| Order | id, user_id, items, amount, status, idempotency_key |
| Shipment | id, order_id, warehouse_id, status, tracking_id |

```mermaid
erDiagram
  PRODUCT {
    string sku_id PK
    string seller_id FK
    float price
  }
  WAREHOUSE {
    string id PK
    string name
  }
  INVENTORY {
    string sku_id FK
    string warehouse_id FK
    int reserved
  }
  RESERVATION {
    string id PK
    string order_id FK
    string sku_id FK
    string status
  }
  ORDER {
    string id PK
    string user_id FK
    string status
  }
  USER {
    string id PK
    string name
  }
  CART {
    string user_id PK
    string items
  }
  SHIPMENT {
    string id PK
    string order_id FK
    string status
  }
  PRODUCT ||--o{ INVENTORY : "stocked as (sku_id)"
  WAREHOUSE ||--o{ INVENTORY : "holds (warehouse_id)"
  INVENTORY ||--o{ RESERVATION : "backs (sku_id)"
  ORDER ||--o{ RESERVATION : "triggers (order_id)"
  USER ||--o{ ORDER : "places (user_id)"
  USER ||--|| CART : "owns (user_id)"
  ORDER ||--o{ SHIPMENT : "fulfilled by (order_id)"
```

`available = total - reserved`, not a separate column.

## Step 5: APIs

```http
GET    /products/search?q=iphone&pincode=411001       → list + inStock badge
GET    /products/{sku}?pincode=411001                 → details, price, availability
POST   /cart/items        {sku, qty}                  → cart
POST   /checkout          {cartId, addressId}         → {orderId, reservationExpiresAt, paymentUrl}
       Header: Idempotency-Key: <uuid>
POST   /payments/webhook  {orderId, paymentId, status} → 200
GET    /orders/{orderId}                              → status timeline
POST   /orders/{orderId}/cancel                       → status
```

> **Say:** "Checkout reserves + returns a payment URL; confirm happens on the webhook. Idempotency-Key = one order even on a double click."

## Step 6: High-level design

Start simple, then let each requirement break it:

- **v1:** one app server, one Postgres; checkout is one local transaction (conditional UPDATE to reserve + order insert). Correct and simple for a small store — right until the numbers grow.
- **60K read QPS melts the primary** → **Redis + CDN** in front for product detail, leaving the write-critical primary alone.
- **Full-text search over 100M SKUs slow in SQL** → index catalog into **Elasticsearch** (typo-tolerant search + facets).
- **Cart must stay writable at 99.99%** → **DynamoDB** (per-user key, always-writable, TTL), isolated so an orders-DB blip can't stop adding to cart.
- **Payment + shipping are external, multi-step** → **Order Service** as **saga orchestrator**, emitting events via the **outbox pattern** over **SNS/SQS** so DB commit + event are atomic.

```mermaid
flowchart LR
  C["Client"] --> G["API Gateway"]
  G --> CAT["Catalog + Search Service"]
  G --> CART["Cart Service"]
  G --> ORD["Order Service"]
  CAT --> ES[("Elasticsearch")]
  CAT --> RC[("Redis cache + CDN")]
  CAT --> CDB[("Catalog Postgres")]
  CART --> CR[("Cart DynamoDB")]
  ORD --> ODB[("Orders Postgres + outbox")]
  ORD --> INV["Inventory Service"]
  INV --> IDB[("Inventory Postgres + outbox")]
  ORD --> PAY["Payment Gateway"]
  ODB -- "outbox relay" --> Q[["SNS topic + SQS queues"]]
  IDB -- "outbox relay" --> Q
  Q --> CON["Shipping, search indexer, notifications"]
  WMS["Warehouse WMS"] -- "SQS" --> INV
```

**Design notes:** **Inventory Service is separate** with two writers (checkout + WMS) — isolating it contains hot-SKU contention in one service. **Outbox + SNS/SQS** makes DB write + event atomic (no dual-write hole); **not Kafka** (earns its place only at replay-heavy or ~100K/sec scale). **Cart on DynamoDB** (not Redis — eviction would silently drop carts).

**Flow:** Client → Gateway → **Catalog + Search Service**: search → **Elasticsearch**; product detail → **Redis + CDN** (hit → p99 < 200ms), miss → **Catalog Postgres** + populate cache. Cart → **Cart Service** → **Cart DynamoDB** (isolated so it stays writable). Checkout → **Order Service** runs the saga: **Inventory Service** conditional UPDATE on **Inventory Postgres** (reserve) + order insert into **Orders Postgres**, each with its outbox row in the same txn → **Payment Gateway** (failure → compensating release). The outbox relay publishes from both DBs to **SNS + SQS queues**; consumers (shipping, search indexer, notifications) read their own queue with retries + DLQ. Stock-in: **WMS → SQS → Inventory Service** (2nd writer, inward/damage/returns).

**What lives where:** **Catalog Postgres (JSONB)** = catalog source of truth, write-light (~500GB). **Redis + CDN** = hot product detail, read fast path (p99 < 200ms). **Elasticsearch** = search over 100M SKUs. **Cart DynamoDB** = per-user carts, AP, TTL. **Orders Postgres + outbox** = orders + saga state. **Inventory Postgres + outbox** = stock source of truth (checkout + WMS write). **SNS + SQS** = event fan-out, per-consumer retries + DLQ (~3K/sec).

## Step 7: Main flow: checkout to order confirm

```mermaid
sequenceDiagram
  participant U as User
  participant O as Order Service
  participant I as Inventory Service
  participant P as Payment Gateway
  participant Q as SNS SQS
  U->>O: POST /checkout with Idempotency-Key
  O->>O: create order status PENDING
  O->>I: reserve sku 7 qty 1, ttl 15 min
  I->>I: conditional UPDATE reserved + 1 if available
  I-->>O: reservationId
  O-->>U: paymentUrl
  U->>P: pay
  P-->>O: webhook payment success
  O->>I: confirm reservationId
  I-->>O: CONFIRMED
  O->>O: order CONFIRMED + outbox row in same txn
  O->>Q: OrderConfirmed via outbox relay
  Q-->>U: notification and shipping starts
```

## Step 8: Data model & DB choice

The access pattern decides the store — here the write path and read path want opposite things.

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Inventory, orders, reservations | atomic conditional updates, unique constraints, correctness | **Postgres** | ACID is exactly what "no oversell" needs |
| Catalog detail | read-heavy, write-light, relational + JSONB attrs | **Postgres + Redis/CDN** | small, relational source of truth; cache the hot reads |
| Search | full-text, typos, facets over 100M SKUs | **Elasticsearch** | SQL can't do this fast |
| Cart | per-user KV, always writable, expiring | **DynamoDB** (TTL) | AP, isolated, survives restarts |
| Domain events | fan-out to shipping/search/notifications | **Outbox → SNS/SQS** | atomic with the DB write, per-consumer DLQ |

```sql
inventory(sku_id, warehouse_id, total INT, reserved INT, version INT,
          PRIMARY KEY(sku_id, warehouse_id), CHECK (reserved <= total))
reservations(id PK, order_id, sku_id, warehouse_id, qty, status, expires_at,
             INDEX(status, expires_at))
orders(id PK, user_id, status, amount, payment_id UNIQUE, idempotency_key UNIQUE, created_at)
order_items(order_id, sku_id, qty, price)
outbox(id PK, aggregate_id, event_type, payload JSON, created_at, published BOOL)
```

Postgres constraints do the heavy lifting: `CHECK (reserved <= total)` + the conditional `WHERE` on reserve form a **DB-level oversell guard** that holds even if app logic has a bug. `UNIQUE` on `payment_id` and `idempotency_key` make retries safe. When write volume outgrows one primary, the natural shard key is `sku_id`.

**Why not one Postgres?** Inventory + orders *must* be ACID — oversell is a correctness failure, not tolerable staleness. But putting the catalog's 60K read QPS and the always-writable cart on that primary couples a correctness-critical write path to a traffic-heavy read path: a read storm could starve checkout, an orders-DB blip could block the cart. So we split — Postgres for the strong write core, Redis/CDN + Elasticsearch for the eventual read path, DynamoDB for the independent cart — accepting several stores to isolate failures.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 How will you stop oversell?
**NFR:** no oversell.

Option A, **conditional UPDATE** (atomic, simplest):
```sql
UPDATE inventory SET reserved = reserved + :qty
WHERE sku_id = :sku AND warehouse_id = :wh AND total - reserved >= :qty;
-- rows affected = 0  →  out of stock
```
- Option B, **optimistic lock**: `... WHERE version = :old`, retry on conflict; for low contention.
- Option C, **`SELECT FOR UPDATE`**: long lock queue on a hot SKU.

> **Say:** "Conditional UPDATE: check + decrement in one statement, row lock for milliseconds. For extreme spikes, Redis pre-decrement + queue ([Flash Sale](../02-questions/t2-15-flash-sale.md))."

**Trade-off:** hot SKU writes serialize on one row: correctness vs throughput.

### 9.2 Reservation with TTL: reserve → confirm → release
**NFR:** no oversell, but without blocking stock that nobody buys.

The payment window is the problem: between "clicked buy" and "payment succeeded" stock must be held for *this* user, but return automatically if they abandon. Three states solve it:
- **Reserve** (checkout): `reserved += qty`, status `HELD`, `expires_at = now + 15 min`.
- **Confirm** (payment success): status `CONFIRMED`, out of circulation for good (`total -= qty`, `reserved -= qty`).
- **Release** (payment fail / cancel / TTL): `reserved -= qty`, status `RELEASED`, sellable again.

Release-on-TTL via a per-minute sweeper over `WHERE status='HELD' AND expires_at < now()`, or an SQS delay message. Reserve only at checkout, **never in cart** (carts sit for weeks → frozen inventory for nothing). Tricky case: payment lands *after* release → re-reserve if stock free, else **auto-refund** rather than oversell.

**Trade-off:** for up to 15 min a unit can read "out of stock" even if that checkout never completes — briefly under-sell to never over-sell.

### 9.3 Order state machine + saga
**NFR:** durability, no order/payment stuck midway.
```mermaid
flowchart LR
  A["CREATED"] --> B["INVENTORY_RESERVED"]
  B --> C["PAYMENT_PENDING"]
  C --> D["CONFIRMED"]
  D --> E["PACKED"]
  E --> F["SHIPPED"]
  F --> G["DELIVERED"]
  B -- "reserve fail" --> X["CANCELLED"]
  C -- "payment fail or timeout" --> X
  D -- "user cancel before ship" --> X
```

Saga (Order Service is the orchestrator):

| Step | Action | Compensation if a later step fails |
|---|---|---|
| 1 | Create order `CREATED` | Order `CANCELLED` |
| 2 | Inventory reserve | Release reservation |
| 3 | Payment | Refund |
| 4 | Inventory confirm | Put stock back `total += qty` |
| 5 | Create shipment | Cancel shipment |

- Every step **idempotent** (reservationId, paymentId unique); retries will happen.
- Orchestration: 5 ordered steps, state in one place, easy debugging. Choreography = a web of events.
- No 2PC: payment gateway is external, long locks.

**Trade-off:** intermediate states (reserved, unpaid) are visible; compensation code instead of atomicity.

### 9.4 Outbox + events, inventory sync, search updates
**NFR:** no event is ever lost, and the badge is fresh within seconds.

The danger is the **dual-write**: commit the order, *then* publish — a crash in between leaves shipping never knowing the order exists. The **outbox pattern** closes it — the same txn that updates `orders` inserts an `outbox` row, so the event is as durable as the order. A relay (~1s poller, or Debezium on the CDC log) forwards outbox rows to SNS, fanned to each consumer's SQS queue.

Stock also flows *in*: WMS events (`STOCK_INWARD`, `DAMAGED`, `RETURN_RESTOCKED`) arrive over SQS and apply `total += x`, deduped by event id. Since physical reality and the DB drift, a nightly **reconciliation** compares warehouse count vs DB and alerts/adjusts. The badge updates off `StockChanged` events (ES update + Redis invalidation), but only when stock **crosses a threshold** (in ↔ out ↔ "only 3 left") — firing on every decrement is a write storm for no visible gain.

**Trade-off:** at-least-once queue → every consumer dedupes by event id.

### 9.5 Badge eventual, checkout strong
**NFR:** product page < 200ms *and* no oversell — two goals that normally pull apart.

CQRS: two models, different consistency. **Read model** — the badge from Elasticsearch + cache — may be seconds stale, which keeps the page fast at 60K QPS. **Write model** — the conditional UPDATE at checkout — is the strongly-consistent source of truth. The badge is a hint; the promise is made only at reserve time. Honest failure mode: reserve occasionally fails on a SKU the badge still showed available → "Sorry, it just went out of stock."

**Trade-off:** a rare out-of-stock surprise at checkout, for a product page that never waits on the strong inventory row.

## Step 10: Decision table (what we chose, why, what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Conditional UPDATE** for reserve | Atomic check + decrement, short lock | **App read-then-write:** race. **SELECT FOR UPDATE:** lock queue. Sacrifice: hot row serializes |
| **Reservation with TTL** at checkout | Payment window safe, auto release | **Reserve in cart:** blocked for weeks. **Check after payment:** oversell + refunds. Sacrifice: 15 min held |
| **Saga (orchestration)** | Separate DBs, external payment | **2PC:** gateway doesn't support it, long locks. Sacrifice: compensations, temp states |
| **Outbox + SNS/SQS** | Atomic DB + event, DLQ, ~3K/sec | **Kafka:** no replay needed, more ops. **Publish after commit:** missed on crash. Sacrifice: no replay, dedupe |
| **Postgres single primary** (inventory, orders, catalog) | ACID, 600 writes/sec easy | **Sharding now:** needless. **Cassandra:** weak conditional multi-row. Sacrifice: vertical limit |
| **ES + Redis/CDN for catalog** | Search, facets, 60K QPS | **SQL search:** slow, no typos. Sacrifice: stale badge, sync pipeline |
| **DynamoDB for cart** | Always-writable, per-user key, TTL | **Postgres:** loads checkout DB. **Redis:** lost on eviction. Sacrifice: one more datastore |
| **Per-warehouse stock** | Nearest warehouse, accurate allocation | **Global count:** wrong fulfilment. Sacrifice: rows + allocation logic |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Payment webhook missed | Money taken, PENDING, HELD | Reconciliation job asks the gateway before TTL |
| Inventory Service down | Checkout stops | Browse/cart keep working; replicas, circuit breaker |
| Sweeper stuck | Stock HELD for nothing | HA job; ignore expired in `available` |
| Outbox relay / queue lag | Shipping/search late | Pending-rows alert, scale relay, DLQ + replay script |
| Hot SKU | Thousands of updates on one row | N sub-buckets, or flash sale flow (Redis + queue) |
| WMS vs DB mismatch | Oversell / phantom stock | Nightly reconciliation + 1–2 unit safety buffer |

## Step 12: How to make it better (say this yourself at the end)

> "If I had more time, I would improve these:"
- **Smart allocation:** warehouse nearest the pincode, by cost + delivery time
- Order events → **data warehouse** for demand forecasting (Kafka fits here: replay + many consumers)

## Step 13: Likely follow-up questions

- "Two people buy the last unit at once?" → conditional UPDATE: one gets 1 row, the other 0 → out of stock
- "Payment succeeded, confirm failed?" → idempotent retry; still failing → refund + cancel
- "Which warehouse?" → reserve per (sku, warehouse), nearest available
- "1 million people on one SKU on Big Billion Days?" → [Flash Sale](../02-questions/t2-15-flash-sale.md): Redis atomic decrement, queue, rate limit
- **Senior signal:** the bottleneck is not avg load but **one hot SKU's row** (reserves serialize) + a missed webhook = 15 min HELD. Fix: sub-buckets, flash sale flow, webhook reconciliation.

## 2-minute recap (read this before the interview)

> Read path: ES + Redis + CDN, eventual badge. Cart: DynamoDB, no reserve. Checkout saga: reserve (conditional UPDATE, 15 min TTL) → payment → confirm → ship; on failure → release/refund/cancel, idempotent. Outbox → SNS/SQS. One Postgres primary. Stock per (sku, warehouse) + nightly reconciliation. Spikes → flash sale.

## Checklist

- [ ] I can explain the split between the read path (catalog/search) and the write path (inventory/orders)
- [ ] I can write out oversell prevention with a conditional UPDATE
- [ ] I can explain the reserve → confirm → release flow with TTL
- [ ] I can draw the order state machine
- [ ] I can tell the saga steps and the compensation for each step
- [ ] I can explain why the outbox pattern is needed and how it works
- [ ] I can explain the eventual "In stock" badge vs strong consistency at checkout
- [ ] I can explain warehouse sync and reconciliation
