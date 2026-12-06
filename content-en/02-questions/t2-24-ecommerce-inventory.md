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

**In one line:** a user browses the catalog, adds to cart, and checks out. The whole problem lives in two promises: **the same unit is never sold twice (no oversell)**, and the data stays consistent as an order moves across separate order, payment, inventory and shipping services — none of which share a database.

**What the interviewer is really testing:** can you tell apart a read path that wants speed and availability (catalog, search, "in stock" badge) from a write path that wants correctness (inventory, orders) — and then wire up reservation-with-TTL, an oversell guard, a saga with compensations, and the outbox pattern, choosing eventual vs strong consistency deliberately at each point.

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

The numbers split cleanly into "reads are large but easy" and "writes are small but hard" — and that split is the whole design.

- **Reads are huge, so the read path is cache + CDN.** 50M DAU × ~20 views is **1B reads/day, ~12K QPS, ~60K at a 5x peak**. That's far too much to serve from the primary DB, but product pages barely change, so a **cache + CDN** in front of Postgres handles it and keeps p99 under 200ms.
- **Writes are tiny, so no sharding yet.** Orders are ~5M/day, only **~60/sec, ~600/sec even on a 10x sale day** — a single Postgres primary handles that comfortably. Resist the urge to shard; you'd add complexity the numbers don't justify.
- **Catalog is large but static.** 100M SKUs × ~5KB ≈ **500 GB**, which fits Postgres fine for the source of truth, with **Elasticsearch** alongside for full-text search and facets.
- **The event volume is modest, which rules Kafka out.** ~5 domain events per order is only **~3K events/sec at peak** — a managed queue (SNS/SQS) with per-consumer retries and DLQ is the right fit; Kafka's replay and 100K/sec throughput would be over-engineering here.
- **The real enemy isn't throughput, it's contention.** A hot SKU (a new iPhone launch) draws thousands of checkout writes/sec onto a *single inventory row*. Average load is trivial; the fight is serialising writes on that one row without overselling.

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
  PRODUCT ||--o{ INVENTORY : "stocked as"
  WAREHOUSE ||--o{ INVENTORY : holds
  INVENTORY ||--o{ RESERVATION : backs
  ORDER ||--o{ RESERVATION : triggers
  USER ||--o{ ORDER : places
  USER ||--|| CART : owns
  ORDER ||--o{ SHIPMENT : "fulfilled by"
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

Start with one database and one transaction, then let each requirement force a piece out of it.

**v1 — the strawman.** A single app server talks to one Postgres, and checkout is one local transaction: a conditional UPDATE to reserve stock plus an order insert. For a small store this is correct and simple — and admitting that is a plus, because it's genuinely right until the numbers grow. Then each requirement breaks it:

1. **60K read QPS would melt the primary.** Catalog reads swamp the DB that also serves checkout. → Put **Redis + CDN** in front for product detail, so the write-critical primary is left alone.
2. **Full-text search over 100M SKUs is slow in SQL.** → Index the catalog into **Elasticsearch** for typo-tolerant search and facets.
3. **The cart must stay writable at 99.99%.** If it shared the orders DB, an orders-DB blip would stop people adding to cart. → Move carts to **DynamoDB** (per-user key, always-writable, TTL), isolated from everything else.
4. **Payment and shipping are external and multi-step.** A single transaction can't span an external payment gateway. → Make the **Order Service** a **saga orchestrator**, and emit domain events reliably with the **outbox pattern** over **SNS/SQS** so a DB commit and its event are atomic.

That reasoning produces this architecture:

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

**Why each component exists:**
- **Redis + CDN:** absorbs the 60K read QPS at p99 < 200ms; read replicas alone would show a high tail under that load and still burden the primary.
- **Elasticsearch:** gives full-text search, typo tolerance and facets over 100M SKUs — queries Postgres is slow at.
- **Catalog Postgres (JSONB):** the ~500GB catalog is large but write-light and relational, so JSONB in Postgres covers it; a separate document store would buy nothing.
- **Cart DynamoDB:** the cart needs 99.99% write availability (AP), is a pure per-user key with a TTL, and must survive independently — Redis eviction would silently drop carts, so a durable KV store is the right home.
- **Order Service:** owns the saga orchestration and the order state machine — one place that knows where every order is.
- **Inventory Service (separate):** the stock source of truth, with two writers (checkout and the warehouse WMS); isolating it keeps the hot-SKU contention contained in one service.
- **Outbox + SNS/SQS:** makes the DB write and its event atomic (no dual-write hole), and at only ~3K/sec a managed queue with per-consumer retries and DLQ fits — **not Kafka**, which earns its place only at replay-heavy or ~100K/sec scale.
- **WMS → SQS:** the warehouse feeds stock changes (inward, damage, returns) in with retries, as the inventory's second writer.

**Flow (how it moves):**
1. **Browse (read):** Client → Gateway → **Catalog + Search Service**. A search query → **Elasticsearch**; product detail → first **Redis cache + CDN** (hit → p99 < 200ms), on miss read from **Catalog Postgres** and populate the cache.
2. **Cart:** Gateway → **Cart Service** → **Cart DynamoDB** (per-user KV, high-availability writes, TTL). Kept apart from catalog/orders so the cart stays writable.
3. **Checkout (write, source of truth):** the **Order Service** runs the saga: **Inventory Service** → conditional UPDATE on **Inventory Postgres** (reserve stock) and an order insert into **Orders Postgres** — each with its outbox row in the same txn. Then call the **Payment Gateway**; on failure, a compensating release.
4. **Async (events):** the outbox relay publishes from both DBs (**Orders**, **Inventory**) to the **SNS topic + SQS queues** (DB write + event atomic); consumers (**shipping, search indexer, notifications**) read their own queue with per-consumer retries + DLQ.
5. **Stock-in (external):** **Warehouse WMS** → **SQS** → **Inventory Service**, which applies inward/damage/returns to Inventory Postgres (2nd writer).

**What lives where:**
- **Catalog Postgres (JSONB):** product catalog source of truth, few writes (~500GB).
- **Redis cache + CDN:** hot product detail, the read fast path (p99 < 200ms).
- **Elasticsearch:** search index over 100M SKUs (full-text + typos + facets).
- **Cart DynamoDB:** per-user carts, AP/high-availability, expired via TTL.
- **Orders Postgres + outbox:** orders + saga state, plus outbox rows.
- **Inventory Postgres + outbox:** stock counts source of truth (both checkout + WMS write), plus outbox rows.
- **SNS topic + SQS queues:** domain-event fan-out, per-consumer retries + DLQ (~3K/sec).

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

The access pattern decides the store, and here the write path and read path want opposite things.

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

The heavy lifting is done by Postgres constraints: the `CHECK (reserved <= total)` plus the conditional `WHERE` on the reserve statement form a **DB-level oversell guard** that holds even if the application logic has a bug. The `UNIQUE` constraints on `payment_id` and `idempotency_key` make retries safe. When write volume eventually outgrows one primary, the natural shard key is `sku_id`.

**Why not just one Postgres for everything?** Inventory and orders *must* be ACID Postgres — oversell is a correctness failure, not a tolerable staleness. But forcing the catalog's 60K read QPS and the always-writable cart onto that same primary would couple a correctness-critical write path to a traffic-heavy read path: a catalog read storm could starve checkout, and an orders-DB blip would block adding to cart. So we deliberately split — Postgres for the strongly-consistent write core, Redis/CDN and Elasticsearch for the eventual read path, DynamoDB for the independent cart — and accept running several stores in exchange for isolating failures.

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

The problem is the payment window: between "I clicked buy" and "payment succeeded" the stock must be held for *this* user, yet if they abandon, it has to come back automatically. A three-state reservation solves it. On checkout we **reserve** — `reserved += qty`, status `HELD`, `expires_at = now + 15 min`. On successful payment we **confirm** — status `CONFIRMED`, and move the units out of circulation for good (`total -= qty`, `reserved -= qty`). On payment failure, cancel, or TTL expiry we **release** — `reserved -= qty`, status `RELEASED`, and the unit is sellable again.

The release-on-TTL is driven either by a sweeper that runs every minute over `WHERE status = 'HELD' AND expires_at < now()`, or by an SQS delay message (max 15 min). A crucial reason to reserve only at checkout and **never in the cart** is that carts sit untouched for weeks — reserving there would freeze inventory for nothing. The one tricky case is a payment that lands *after* we already released: we re-reserve if stock is still available, otherwise we **auto-refund** rather than oversell.

**Trade-off:** for up to 15 minutes a unit can read "out of stock" even though that checkout may never complete — we accept briefly under-selling to guarantee we never over-sell.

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

The danger is the **dual-write**: if you commit the order to the DB and *then* publish an event, a crash in between leaves shipping never knowing the order exists. The **outbox pattern** closes that gap — the same transaction that updates `orders` also inserts an `outbox` row, so the event is as durable as the order itself. A relay (a ~1-second poller, or Debezium reading the CDC log) then forwards outbox rows to SNS, which fans them to each consumer's own SQS queue.

Stock also flows *in* from the warehouse: WMS events (`STOCK_INWARD`, `DAMAGED`, `RETURN_RESTOCKED`) arrive over SQS and apply `total += x`, deduped by event id. Because physical reality and the DB can still drift, a nightly **reconciliation** compares the warehouse's physical count against the DB and alerts or adjusts on a mismatch. The "in stock" badge updates off `StockChanged` events (ES update + Redis invalidation), but only when stock **crosses a threshold** (in stock ↔ out of stock ↔ "only 3 left") — firing on every single decrement would be a write storm for no user-visible gain.

**Trade-off:** the queue is at-least-once, so every consumer must dedupe by event id.

### 9.5 Badge eventual, checkout strong
**NFR:** product page < 200ms *and* no oversell — two goals that normally pull apart.

The resolution is CQRS: use two models with different consistency. The **read model** — the "in stock" badge served from Elasticsearch and the cache — is allowed to be a few seconds stale, which is what lets the page stay fast at 60K QPS. The **write model** — the conditional UPDATE on the Inventory DB at checkout — is the final source of truth and is strongly consistent. The badge is a hint, not a promise; the promise is only made at reserve time. So the honest failure mode is that reserve occasionally fails on a SKU the badge still showed as available, and the user sees "Sorry, it just went out of stock."

**Trade-off:** a rare "out of stock" surprise at checkout, in exchange for a product page that never waits on the strongly-consistent inventory row.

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
