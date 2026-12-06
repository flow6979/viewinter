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

**Ek line me:** user catalog browse karta hai, cart me daalta hai, aur checkout karta hai. Poora problem do waadon me hai: **ek hi unit do baar na bike (no oversell)**, aur jaise order alag order, payment, inventory aur shipping services ke beech se guzarta hai, data consistent rahe — in sabka database bhi alag hai.

**Interviewer asal me kya dekhta hai:** kya tum ek aise read path (catalog, search, "in stock" badge) ko jise speed aur availability chahiye, us write path se alag kar sakte ho (inventory, orders) jise correctness chahiye — aur phir reservation-with-TTL, oversell guard, compensations wala saga, aur outbox pattern jod sakte ho, har jagah eventual vs strong consistency soch-samajh ke chunte hue.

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

Numbers saaf do hisson me bantte hain — "reads bade par aasan" aur "writes chhote par mushkil" — aur yahi split poora design hai.

- **Reads bahut hain, isliye read path cache + CDN hai.** 50M DAU × ~20 views = **1B reads/day, ~12K QPS, 5x peak pe ~60K**. Ye primary DB se serve karne ke liye bahut zyada hai, par product pages shayad hi badalte hain, isliye Postgres ke aage **cache + CDN** ise sambhal leta hai aur p99 200ms ke neeche rakhta hai.
- **Writes bahut kam, isliye abhi sharding nahi.** Orders ~5M/day, sirf **~60/sec, 10x sale day pe bhi ~600/sec** — ek Postgres primary ise aaram se sambhal leta hai. Shard karne ka lalach chhodo; numbers jise justify nahi karte wo complexity add hogi.
- **Catalog bada par static hai.** 100M SKUs × ~5KB ≈ **500 GB**, source of truth ke liye Postgres me theek fit, aur saath me full-text search + facets ke liye **Elasticsearch**.
- **Event volume kam hai, isliye Kafka out.** ~5 domain events per order yaani sirf **~3K events/sec peak** — ek managed queue (SNS/SQS) per-consumer retries aur DLQ ke saath sahi fit hai; Kafka ka replay aur 100K/sec throughput yahan over-engineering hoga.
- **Asli dushman throughput nahi, contention hai.** Ek hot SKU (naya iPhone launch) hazaron checkout writes/sec *ek hi inventory row* pe laata hai. Average load mamooli hai; ladai us ek row pe writes serialise karne ki hai bina oversell kiye.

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
  PRODUCT ||--o{ INVENTORY : "stocked as"
  WAREHOUSE ||--o{ INVENTORY : holds
  INVENTORY ||--o{ RESERVATION : backs
  ORDER ||--o{ RESERVATION : triggers
  USER ||--o{ ORDER : places
  USER ||--|| CART : owns
  ORDER ||--o{ SHIPMENT : "fulfilled by"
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

Ek database aur ek transaction se shuru karo, phir har requirement se ek-ek piece use alag karne pe majboor karo.

**v1 — strawman.** Ek app server ek Postgres se baat karta hai, aur checkout ek local transaction hai: stock reserve karne ko conditional UPDATE aur ek order insert. Chhote store ke liye ye correct aur simple hai — aur ye maanna plus point hai, kyunki ye sach me sahi hai jab tak numbers na badhein. Phir har requirement ise todti hai:

1. **60K read QPS primary ko mel degi.** Catalog reads us DB ko dubo deti hain jo checkout bhi serve karta hai. → Product detail ke liye aage **Redis + CDN** lagao, taaki write-critical primary akela chhoota rahe.
2. **100M SKUs pe full-text search SQL me slow hai.** → Catalog ko **Elasticsearch** me index karo, typo-tolerant search aur facets ke liye.
3. **Cart ko 99.99% writable rehna hai.** Agar wo orders DB share karta, to orders-DB ki ek blip logon ka cart me daalna rok deti. → Carts **DynamoDB** me daalo (per-user key, hamesha writable, TTL), baaki sab se isolated.
4. **Payment aur shipping external aur multi-step hain.** Ek transaction external payment gateway ko span nahi kar sakti. → **Order Service** ko **saga orchestrator** banao, aur domain events reliably bhejo **outbox pattern** se **SNS/SQS** pe taaki DB commit aur uska event atomic rahein.

Isi reasoning se ye architecture banta hai:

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

**Har component kyun hai:**
- **Redis + CDN:** 60K read QPS ko p99 < 200ms pe absorb karta hai; akele read replicas us load pe high tail dikhate aur phir bhi primary pe bojh daalte.
- **Elasticsearch:** 100M SKUs pe full-text search, typo tolerance aur facets deta hai — jin queries me Postgres slow hai.
- **Catalog Postgres (JSONB):** ~500GB catalog bada par write-light aur relational hai, isliye Postgres me JSONB kaafi hai; alag document store se kuch nahi milta.
- **Cart DynamoDB:** cart ko 99.99% write availability (AP) chahiye, ye ek pure per-user key hai TTL ke saath, aur independently survive karna chahiye — Redis eviction chupchap carts gira deta, isliye durable KV store sahi ghar hai.
- **Order Service:** saga orchestration aur order state machine owner — ek jagah jo har order ki position jaanti hai.
- **Inventory Service (alag):** stock source of truth, do writers ke saath (checkout aur warehouse WMS); isolate karne se hot-SKU contention ek service me contained rehta hai.
- **Outbox + SNS/SQS:** DB write aur uske event ko atomic banata hai (dual-write hole nahi), aur sirf ~3K/sec pe per-consumer retries + DLQ wala managed queue fit hai — **Kafka nahi**, jo replay-heavy ya ~100K/sec scale pe hi jagah banata.
- **WMS → SQS:** warehouse stock changes (inward, damage, returns) retries ke saath bhejta hai, inventory ka doosra writer.

**Flow (kaise behta hai):**
1. **Browse (read):** Client → Gateway → **Catalog + Search Service**. Search query → **Elasticsearch**; product detail → pehle **Redis cache + CDN** (hit → p99 < 200ms), miss pe **Catalog Postgres** se padh ke cache bhar deta.
2. **Cart:** Gateway → **Cart Service** → **Cart DynamoDB** (per-user KV, high-availability writes, TTL). Catalog/orders se alag, taaki cart hamesha writable rahe.
3. **Checkout (write, source of truth):** **Order Service** saga chalaata hai: **Inventory Service** → **Inventory Postgres** pe conditional UPDATE (stock reserve), order insert **Orders Postgres** me — dono apne outbox row ke saath ek hi txn me. Phir **Payment Gateway** call; fail → compensating release.
4. **Async (events):** outbox relay dono DB (**Orders**, **Inventory**) se **SNS topic + SQS queues** pe publish karta hai (DB write + event atomic); consumers (**shipping, search indexer, notifications**) apne-apne queue se padhte, per-consumer retry + DLQ.
5. **Stock-in (external):** **Warehouse WMS** → **SQS** → **Inventory Service**, jo inward/damage/returns ko Inventory Postgres me apply karta (2nd writer).

**Kya kahan rehta hai:**
- **Catalog Postgres (JSONB):** product catalog source of truth, kam writes (~500GB).
- **Redis cache + CDN:** hot product detail, read fast path (p99 < 200ms).
- **Elasticsearch:** 100M SKUs ka search index (full-text + typo + facets).
- **Cart DynamoDB:** per-user carts, AP/high-availability, TTL se expire.
- **Orders Postgres + outbox:** orders + saga state, aur outbox rows.
- **Inventory Postgres + outbox:** stock counts source of truth (checkout + WMS dono writers), + outbox rows.
- **SNS topic + SQS queues:** domain events fan-out, per-consumer retry + DLQ (~3K/sec).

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

**Sab kuch ek Postgres me kyun nahi?** Inventory aur orders ko ACID Postgres hona *hi* chahiye — oversell ek correctness failure hai, koi tolerable staleness nahi. Par catalog ke 60K read QPS aur hamesha-writable cart ko usi primary pe daalne ka matlab correctness-critical write path ko ek traffic-heavy read path se couple karna: catalog read storm checkout ko starve kar de, aur orders-DB blip cart me daalna rok de. Isliye hum jaan-boojh ke split karte hain — strongly-consistent write core ke liye Postgres, eventual read path ke liye Redis/CDN aur Elasticsearch, independent cart ke liye DynamoDB — aur kai stores chalane ko accept karte hain badle me failures isolate karne ke liye.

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

Problem payment window hai: "buy click kiya" aur "payment success" ke beech stock *is* user ke liye hold hona chahiye, par agar wo chhod de to apne aap wapas aana chahiye. Ek three-state reservation ise hal karti hai. Checkout pe hum **reserve** karte hain — `reserved += qty`, status `HELD`, `expires_at = now + 15 min`. Successful payment pe **confirm** — status `CONFIRMED`, aur units ko hamesha ke liye circulation se baahar (`total -= qty`, `reserved -= qty`). Payment fail, cancel ya TTL expire pe **release** — `reserved -= qty`, status `RELEASED`, aur unit phir se bikne layak.

TTL pe release ya to ek sweeper se hota hai jo har minute `WHERE status = 'HELD' AND expires_at < now()` pe chalta hai, ya ek SQS delay message se (max 15 min). Reserve sirf checkout pe aur **cart me kabhi nahi** karne ki ek badi wajah ye hai ki carts hafton tak chhue bina padi rehti hain — wahan reserve karna inventory ko bekar freeze kar dega. Ek tricky case: payment jo release ke *baad* aata hai — agar stock abhi bhi available hai to re-reserve, warna oversell ki jagah **auto-refund**.

**Trade-off:** 15 min tak ek unit "out of stock" dikha sakti hai chahe wo checkout kabhi complete na ho — hum thodi der under-sell accept karte hain taaki kabhi over-sell na ho.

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

Khatra **dual-write** hai: agar tum order DB me commit karke *phir* event publish karte ho, to beech me crash ho to shipping ko kabhi pata nahi chalega ki order hai bhi. **Outbox pattern** us gap ko band karta hai — wahi transaction jo `orders` update karta hai, ek `outbox` row bhi insert karta hai, to event order jitna hi durable ho jaata hai. Ek relay (~1-second poller, ya CDC log padhta Debezium) outbox rows ko SNS pe forward karta hai, jo unhe har consumer ki apni SQS queue me fan-out karta hai.

Stock warehouse se *andar* bhi aata hai: WMS events (`STOCK_INWARD`, `DAMAGED`, `RETURN_RESTOCKED`) SQS pe aate hain aur `total += x` apply karte hain, event id se deduped. Kyunki physical reality aur DB phir bhi drift kar sakte hain, ek nightly **reconciliation** warehouse ke physical count ko DB se compare karti hai aur mismatch pe alert ya adjust karti hai. "In stock" badge `StockChanged` events se update hota hai (ES update + Redis invalidate), par sirf jab stock ek **threshold cross** kare (in stock ↔ out of stock ↔ "only 3 left") — har ek decrement pe fire karna bina kisi user-visible fayde ke write storm hoga.

**Trade-off:** queue at-least-once hai, isliye har consumer ko event id se dedupe karna hoga.

### 9.5 Badge eventual, checkout strong
**NFR:** product page < 200ms *aur* no oversell — do goals jo aam taur pe ek-doosre se khinchte hain.

Hal CQRS hai: do models alag consistency ke saath. **Read model** — Elasticsearch aur cache se serve hone wala "in stock" badge — ko kuch seconds stale hone ki ijaazat hai, jo 60K QPS pe page ko fast rakhta hai. **Write model** — checkout pe Inventory DB pe conditional UPDATE — final source of truth hai aur strongly consistent hai. Badge ek hint hai, waada nahi; waada sirf reserve ke waqt banta hai. Isliye honest failure mode ye hai ki reserve kabhi-kabhi us SKU pe fail hota hai jise badge abhi available dikha raha tha, aur user ko "Sorry, abhi out of stock ho gaya" dikhta hai.

**Trade-off:** checkout pe kabhi-kabhi "out of stock" ka surprise, badle me ek product page jo kabhi strongly-consistent inventory row ka wait nahi karti.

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
