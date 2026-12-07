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

**Ek line me:** user catalog browse karta, cart me daalta, checkout karta. Do waade poora problem uthaate hain: **ek hi unit do baar na bike (no oversell)**, aur jaise order alag order, payment, inventory, shipping services (jinka database alag hai) se guzarta hai, data consistent rahe.

**Interviewer kya dekhta hai:** read path (catalog, search, "in stock" badge — speed + availability) ko write path (inventory, orders — correctness) se alag karna — phir reservation-with-TTL, oversell guard, compensations wala saga, aur outbox pattern jodna, har jagah eventual vs strong consistency soch-samajh ke.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Catalog, cart, checkout, inventory, tracking? Payment third-party?" | Haan | Payment internals nahi |
| "Multiple warehouses? Stock per warehouse?" | Haan, 50+ | Inventory key = (sku, warehouse) |
| "Oversell chalega?" | Nahi (thoda buffer ok) | Checkout strong consistency |
| "'In stock' badge thoda stale chalega?" | Haan, kuch seconds | Cache + search index, eventual |
| "Checkout pe stock kitni der hold?" | 10–15 min | Reservation TTL |
| "Flash sale (Big Billion Days) scope me?" | Normal flow, spike mention karo | Flash sale alag, link karo |

> **Bolo:** "Browse/search cached aur eventual; checkout reservation strong. Order, payment, inventory, shipping ke beech saga."

## Step 2: Requirements

**Functional**
1. Search + product page (price, details, "In stock" badge)
2. Cart add/remove
3. Checkout: stock reserve → payment → order confirm
4. Order tracking (placed, packed, shipped, delivered, cancelled)

**Out of scope:** payment internals, flash sale spike, seller onboarding, pricing/discounts, reviews. WMS events sirf input.

**Non-functional (priority order me)**
1. **No oversell:** checkout strong consistency
2. **Durability:** confirmed order kabhi lost nahi
3. **Availability:** browse/cart 99.99%, checkout 99.9%
4. **Latency:** product page p99 < 200ms, checkout < 2s (excl. payment)
5. **Scale:** 50M DAU, ~60K peak read QPS, ~600 orders/sec peak (100:1 read/write)

**CAP choice:** reserve + order → **CP** (galat bikne se better checkout fail). Catalog, badge, cart → **AP** (stale chalega, down nahi).

## Step 3: Estimation (sirf jo design badle)

Reads bade par aasan; writes chhote par mushkil — yahi split poora design hai.

- **Reads bahut → cache + CDN.** 50M DAU × ~20 views = **1B reads/day, ~12K QPS, 5x peak pe ~60K**. Primary ke liye bahut zyada, par product pages shayad hi badalte → Postgres ke aage **cache + CDN** p99 < 200ms rakhta hai.
- **Writes bahut kam → abhi sharding nahi.** ~5M orders/day = **~60/sec, 10x sale day pe ~600/sec** → ek Postgres primary kaafi. Shard mat karo; numbers justify nahi karte.
- **Catalog bada par static.** 100M SKUs × ~5KB ≈ **500 GB** → source of truth Postgres me + full-text + facets ke liye **Elasticsearch**.
- **Event volume kam → Kafka out.** ~5 events/order = **~3K events/sec peak** → SNS/SQS per-consumer retries + DLQ ke saath; Kafka ka replay + 100K/sec over-engineering.
- **Dushman contention hai, throughput nahi.** Ek hot SKU (iPhone launch) hazaron writes/sec *ek hi inventory row* pe. Ladai us ek row ko serialise karne ki hai bina oversell kiye.

> **Bolo:** "Yahan sirf do mushkil cheezein hain: read scale, jo caching se hal; aur hot-SKU contention, jo atomic conditional update + reservation se hal."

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

`available = total - reserved`, alag column nahi.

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

> **Bolo:** "Checkout reserve + payment URL; confirm webhook pe. Idempotency-Key = double click pe ek hi order."

## Step 6: High-level design

Simple se shuru karo, phir har requirement use tode:

- **v1:** ek app server, ek Postgres; checkout ek local transaction (reserve ko conditional UPDATE + order insert). Chhote store ke liye correct + simple — numbers badhne tak sahi.
- **60K read QPS primary ko mel degi** → product detail ke liye aage **Redis + CDN**, write-critical primary akela chhoota rahe.
- **100M SKUs pe full-text search SQL me slow** → catalog **Elasticsearch** me index (typo-tolerant search + facets).
- **Cart ko 99.99% writable rehna hai** → **DynamoDB** (per-user key, hamesha writable, TTL), isolated taaki orders-DB blip cart na roke.
- **Payment + shipping external, multi-step** → **Order Service** = **saga orchestrator**, events **outbox pattern** se **SNS/SQS** pe taaki DB commit + event atomic rahein.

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

**Design notes:** **Inventory Service alag** hai, do writers ke saath (checkout + WMS) — isolate karne se hot-SKU contention ek service me contained rehta hai. **Outbox + SNS/SQS** DB write + event ko atomic banata hai (dual-write hole nahi); **Kafka nahi** (replay-heavy ya ~100K/sec pe hi jagah banata). **Cart DynamoDB pe** (Redis nahi — eviction chupchap carts gira deta).

**Flow:** Client → Gateway → **Catalog + Search Service**: search → **Elasticsearch**; product detail → **Redis + CDN** (hit → p99 < 200ms), miss → **Catalog Postgres** + cache bhar deta. Cart → **Cart Service** → **Cart DynamoDB** (isolated taaki writable rahe). Checkout → **Order Service** saga chalaata: **Inventory Service** conditional UPDATE on **Inventory Postgres** (reserve) + order insert **Orders Postgres** me, dono apne outbox row ke saath ek txn me → **Payment Gateway** (fail → compensating release). Outbox relay dono DB se **SNS + SQS queues** pe publish; consumers (shipping, search indexer, notifications) apne-apne queue se, retry + DLQ. Stock-in: **WMS → SQS → Inventory Service** (2nd writer, inward/damage/returns).

**Kya kahan rehta hai:** **Catalog Postgres (JSONB)** = catalog source of truth, write-light (~500GB). **Redis + CDN** = hot product detail, read fast path (p99 < 200ms). **Elasticsearch** = 100M SKUs ka search. **Cart DynamoDB** = per-user carts, AP, TTL. **Orders Postgres + outbox** = orders + saga state. **Inventory Postgres + outbox** = stock source of truth (checkout + WMS writers). **SNS + SQS** = event fan-out, per-consumer retry + DLQ (~3K/sec).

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

Access pattern store decide karta hai, aur yahan write path aur read path ulti cheezein chahte hain.

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Inventory, orders, reservations | atomic conditional updates, unique constraints, correctness | **Postgres** | "no oversell" ko bilkul ACID hi chahiye |
| Catalog detail | read-heavy, write-light, relational + JSONB attrs | **Postgres + Redis/CDN** | chhota relational source of truth; hot reads cache |
| Search | full-text, typo, facets over 100M SKUs | **Elasticsearch** | SQL ise fast nahi kar sakta |
| Cart | per-user KV, hamesha writable, expiring | **DynamoDB** (TTL) | AP, isolated, restart survive |
| Domain events | shipping/search/notifications ko fan-out | **Outbox → SNS/SQS** | DB write ke saath atomic, per-consumer DLQ |

```sql
inventory(sku_id, warehouse_id, total INT, reserved INT, version INT,
          PRIMARY KEY(sku_id, warehouse_id), CHECK (reserved <= total))
reservations(id PK, order_id, sku_id, warehouse_id, qty, status, expires_at,
             INDEX(status, expires_at))
orders(id PK, user_id, status, amount, payment_id UNIQUE, idempotency_key UNIQUE, created_at)
order_items(order_id, sku_id, qty, price)
outbox(id PK, aggregate_id, event_type, payload JSON, created_at, published BOOL)
```

Asli kaam Postgres constraints karte hain: `CHECK (reserved <= total)` + reserve statement pe conditional `WHERE` ek **DB-level oversell guard** banate hain jo application logic me bug ho tab bhi tikta hai. `payment_id` aur `idempotency_key` pe `UNIQUE` constraints retries ko safe banate hain. Jab write volume aage chal ke ek primary se bada ho, natural shard key `sku_id` hai.

**Ek Postgres me kyun nahi?** Inventory + orders ko ACID hona *hi* chahiye — oversell correctness failure hai, tolerable staleness nahi. Par catalog ke 60K read QPS aur always-writable cart ko usi primary pe daalna correctness-critical write path ko traffic-heavy read path se couple kar deta: read storm checkout ko starve kare, orders-DB blip cart roke. Isliye split — strong write core ke liye Postgres, eventual read path ke liye Redis/CDN + Elasticsearch, independent cart ke liye DynamoDB — kai stores accept karke failures isolate karte hain.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Oversell kaise rokoge?
**NFR:** no oversell.

Option A, **conditional UPDATE** (atomic, simplest):
```sql
UPDATE inventory SET reserved = reserved + :qty
WHERE sku_id = :sku AND warehouse_id = :wh AND total - reserved >= :qty;
-- rows affected = 0  →  out of stock
```
- Option B, **optimistic lock**: `... WHERE version = :old`, conflict pe retry; low contention ke liye.
- Option C, **`SELECT FOR UPDATE`**: hot SKU pe lock queue lambi.

> **Bolo:** "Conditional UPDATE: ek statement me check + decrement, row lock milliseconds ka. Extreme spike pe Redis pre-decrement + queue ([Flash Sale](../02-questions/t2-15-flash-sale.md))."

**Trade-off:** hot SKU writes ek row pe serialize: correctness vs throughput.

### 9.2 Reservation with TTL: reserve → confirm → release
**NFR:** no oversell, par us stock ko block kiye bina jo koi khareedta hi nahi.

Payment window problem hai: "buy click" aur "payment success" ke beech stock *is* user ke liye hold ho, par chhod de to apne aap wapas aaye. Teen states ise hal karti hain:
- **Reserve** (checkout): `reserved += qty`, status `HELD`, `expires_at = now + 15 min`.
- **Confirm** (payment success): status `CONFIRMED`, hamesha ke liye circulation se baahar (`total -= qty`, `reserved -= qty`).
- **Release** (payment fail / cancel / TTL): `reserved -= qty`, status `RELEASED`, phir bikne layak.

TTL pe release ek per-minute sweeper se (`WHERE status='HELD' AND expires_at < now()`) ya SQS delay message se. Reserve sirf checkout pe, **cart me kabhi nahi** (carts hafton padi rehti → bekar freeze). Tricky case: payment release ke *baad* aaye → stock free ho to re-reserve, warna oversell ki jagah **auto-refund**.

**Trade-off:** 15 min tak ek unit "out of stock" dikhe chahe checkout kabhi complete na ho — thodi der under-sell taaki kabhi over-sell na ho.

### 9.3 Order state machine + saga
**NFR:** durability, order/paisa beech me na atke.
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

Saga (Order Service orchestrator):

| Step | Action | Compensation agar aage fail ho |
|---|---|---|
| 1 | Order create `CREATED` | Order `CANCELLED` |
| 2 | Inventory reserve | Reservation release |
| 3 | Payment | Refund |
| 4 | Inventory confirm | Stock wapas `total += qty` |
| 5 | Shipment create | Shipment cancel |

- Har step **idempotent** (reservationId, paymentId unique), retries honge.
- Orchestration: 5 ordered steps, state ek jagah, debug easy. Choreography = events ka jaal.
- 2PC nahi: payment gateway external, locks lambe.

**Trade-off:** beech ke states (reserved, unpaid) dikhte hain; atomicity ki jagah compensation code.

### 9.4 Outbox + events, inventory sync, search updates
**NFR:** koi event kabhi lost nahi, aur badge seconds me fresh.

Khatra **dual-write** hai: order DB me commit karke *phir* event publish karo, aur beech me crash ho to shipping ko pata hi nahi chalega order hai. **Outbox pattern** gap band karta hai — wahi txn jo `orders` update karti hai, ek `outbox` row bhi insert karti hai, to event order jitna durable. Ek relay (~1s poller, ya CDC log padhta Debezium) outbox rows SNS pe forward karta hai, har consumer ki apni SQS queue me fan-out.

Stock *andar* bhi aata hai: WMS events (`STOCK_INWARD`, `DAMAGED`, `RETURN_RESTOCKED`) SQS pe aate, `total += x` apply, event id se deduped. Physical reality aur DB drift karte hain, isliye nightly **reconciliation** warehouse count vs DB compare karke alert/adjust karti hai. Badge `StockChanged` events se update (ES update + Redis invalidate), par sirf jab stock **threshold cross** kare (in ↔ out ↔ "only 3 left") — har decrement pe fire karna bina fayde ke write storm.

**Trade-off:** at-least-once queue → har consumer event id se dedupe kare.

### 9.5 Badge eventual, checkout strong
**NFR:** product page < 200ms *aur* no oversell — do goals jo aam taur pe ek-doosre se khinchte hain.

Hal CQRS: do models, alag consistency. **Read model** — ES + cache se badge — kuch seconds stale ho sakta, jo 60K QPS pe page fast rakhta hai. **Write model** — checkout pe conditional UPDATE — strongly-consistent source of truth. Badge hint hai; waada sirf reserve ke waqt. Honest failure mode: reserve kabhi-kabhi us SKU pe fail hota hai jise badge available dikha raha tha → "Sorry, abhi out of stock."

**Trade-off:** checkout pe kabhi-kabhi out-of-stock surprise, badle me product page jo strong inventory row ka wait nahi karti.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Conditional UPDATE** for reserve | Atomic check + decrement, short lock | **App read-then-write:** race. **SELECT FOR UPDATE:** lock queue. Sacrifice: hot row serialize |
| **Reservation with TTL** at checkout | Payment window safe, auto release | **Cart me reserve:** hafton block. **Payment ke baad check:** oversell + refunds. Sacrifice: 15 min held |
| **Saga (orchestration)** | Alag DBs, external payment | **2PC:** gateway support nahi, locks lambe. Sacrifice: compensations, temp states |
| **Outbox + SNS/SQS** | Atomic DB + event, DLQ, ~3K/sec | **Kafka:** replay nahi chahiye, ops zyada. **Publish after commit:** crash pe miss. Sacrifice: no replay, dedupe |
| **Postgres single primary** (inventory, orders, catalog) | ACID, 600 writes/sec easy | **Sharding abhi:** bekar. **Cassandra:** weak conditional multi-row. Sacrifice: vertical limit |
| **ES + Redis/CDN for catalog** | Search, facets, 60K QPS | **SQL search:** slow, no typo. Sacrifice: stale badge, sync pipeline |
| **DynamoDB for cart** | Always-writable, per-user key, TTL | **Postgres:** checkout DB pe load. **Redis:** eviction pe lost. Sacrifice: ek aur datastore |
| **Per-warehouse stock** | Nearest warehouse, accurate allocation | **Global count:** fulfilment galat. Sacrifice: rows + allocation logic |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Payment webhook miss | Paisa kata, PENDING, HELD | TTL se pehle reconciliation job gateway se poochhe |
| Inventory Service down | Checkout band | Browse/cart chalein; replicas, circuit breaker |
| Sweeper ruka | Stock bekar HELD | HA job; `available` me expired ignore |
| Outbox relay / queue lag | Shipping/search late | Pending rows alert, relay scale, DLQ + replay script |
| Hot SKU | Ek row pe hazaron updates | N sub-buckets, ya flash sale flow (Redis + queue) |
| WMS vs DB mismatch | Oversell / phantom stock | Nightly reconciliation + 1–2 unit safety buffer |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

> "Agar aur time ho to main ye improve karunga:"
- **Smart allocation:** pincode ka nearest warehouse, cost + delivery time
- Order events → **data warehouse** for demand forecasting (yahan Kafka sahi: replay + kai consumers)

## Step 13: Interviewer ke likely follow-up sawal

- "Do log last unit ek saath?" → conditional UPDATE: ek ko 1 row, doosre ko 0 → out of stock
- "Payment success, confirm fail?" → idempotent retry; phir bhi fail → refund + cancel
- "Kaunsa warehouse?" → reserve per (sku, warehouse), nearest available
- "Big Billion Days, 10 lakh log ek SKU pe?" → [Flash Sale](../02-questions/t2-15-flash-sale.md): Redis atomic decrement, queue, rate limit
- **Senior signal:** bottleneck avg load nahi, **hot SKU ki ek row** (reserves serialize) + missed webhook = 15 min HELD. Fix: sub-buckets, flash sale flow, webhook reconciliation.

## 2-minute recap (interview se pehle ye padho)

> Read path: ES + Redis + CDN, eventual badge. Cart: DynamoDB, no reserve. Checkout saga: reserve (conditional UPDATE, 15 min TTL) → payment → confirm → ship; fail → release/refund/cancel, idempotent. Outbox → SNS/SQS. Ek Postgres primary. Stock per (sku, warehouse) + nightly reconciliation. Spikes → flash sale.

## Checklist

- [ ] Read path (catalog/search) aur write path (inventory/orders) ka split samjha sakta hoon
- [ ] Conditional UPDATE se oversell prevention likh ke dikha sakta hoon
- [ ] Reserve → confirm → release with TTL flow bata sakta hoon
- [ ] Order state machine draw kar sakta hoon
- [ ] Saga steps aur har step ka compensation bata sakta hoon
- [ ] Outbox pattern kyun chahiye aur kaise kaam karta hai bata sakta hoon
- [ ] "In stock" badge eventual vs checkout strong consistency explain kar sakta hoon
- [ ] Warehouse sync aur reconciliation bata sakta hoon
