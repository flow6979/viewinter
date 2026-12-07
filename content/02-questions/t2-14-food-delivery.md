---
title: Design Swiggy / Zomato (Food Delivery)
order: 14
tier: 2
time: 22
patterns: [Geospatial, State machine, Locks, Real-time tracking, Async events]
topics: [13-geospatial, 14-search-indexing, 09-locks-and-contention, 08-real-time-communication, 07-message-queues-kafka, 16-distributed-transactions, 10-idempotency-retries]
askedAt: [Swiggy, Zomato, Uber, DoorDash, Amazon, Flipkart]
---

# Design Swiggy / Zomato (Food Delivery)

**Ek line me:** user aas-paas ka open restaurant dhoondhta hai, pay karta hai, ek partner pickup karke deliver karta hai jabki user live map dekhta hai. Andar: chaar bilkul alag systems — read-heavy geo **search**, paisa-aur-state wala **order** flow, contended **assignment** (ek partner ek order), aur write-heavy **live-location** stream.

**Kya test ho raha:** ye dekhna ki in chaaron flows ki zarooratein ulti hain — search/tracking ko availability + low latency chahiye chahe thoda stale ho; order/assignment ko strict correctness (galat assignment ya double charge paisa aur trust kha jaata hai). Mushkil hisse: 7K QPS pe geohash search, ek order state machine jo invalid transitions reject kare, **koi partner do order kabhi na le** (lock), aur 100K writes/sec location firehose jo Postgres ko kabhi na chhue.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Food delivery" bahut bada hai — decide karo kaunse flows scope me hain aur kahan correctness freshness se upar hai. Har jawab design badalta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Search, cart, order, assignment, tracking? Payment third-party?" | Haan | Gateway black box, webhook result |
| "Delivery radius? 5–7 km?" | ~7 km | Geohash precision 5–6, neighbour cells query |
| "Partner location kitni baar?" | Har 5 sec | Heavy writes → Redis geo, DB nahi |
| "Ek partner ek order? Batching?" | Pehle ek, batching bonus | Assignment me partner pe lock |
| "Scale?" | 20M orders/day, 5 lakh partners | Search read-heavy, location write-heavy |

> **Bolo:** "4 flows: search, order, assignment, tracking. Order/assignment pe consistency, search/tracking pe latency + availability."

## Step 2: Requirements

**Functional**
1. Nearby open restaurants search (cuisine, dish, rating)
2. Menu se cart banao, order karo, pay karo
3. Restaurant accept kare to nearby free partner mile
4. Partner live map pe ETA ke saath dikhe + status push

**Out of scope:** ratings/reviews, offers engine, grocery, partner payouts, order batching.

**Non-functional (priority order me)** — batata hai jab takrayein to tum kya trade karoge:
1. **Correctness sabse pehle.** Ek order → exactly ek partner, ek partner ko ek saath do nahi, double charge nahi. Paisa path, isliye lock + conditional update ki keemat chukao chahe latency lage.
2. **Read-path latency.** Search p99 < 300 ms (warna user bhaagta hai); partner location user tak < 2 sec (warna map toota lagta hai).
3. **Browse availability.** Search + menu lunch peak pe bhi 99.99% up — jo restaurant hi na dekh paaye wo gaya hua order.
4. **Scale:** 20M orders/day, 5 lakh partners, ~10 searches/order.

**CAP choice:** order/payment/assignment → **consistency** (state corrupt karne se achha request fail). Search/menu/tracking → **availability** (1–2 min stale list ya 5 sec peeche dot chalega, app load me usable).

## Step 3: Estimation (sirf jo design badle)

Har flow ka load alag hai — yahi farak poori kahani hai:

- **Orders ~700/sec 3x lunch peak pe** (20M/day ≈ 230/sec avg) → city-sharded SQL DB me fit, isliye order path pe poora ACID afford; throughput problem hai hi nahi.
- **Order events ~4K/sec** (~6 status change each) — chhota → Kafka 3 consumers (assignment, notification, analytics) + replay ke liye, volume ke liye nahi.
- **Search ~7K QPS peak** (200M/day) → har query pe ES ko 300 ms me hit nahi kar sakte, isliye zyada tar reads geohash cache pe.
- **Location 1 lakh writes/sec** (5 lakh partners × har 5 sec, ~100x orders) → koi relational DB indexed lat/lng pe ye rate nahi jhelta; Redis GEO me, Postgres kabhi nahi. Yahi architecture decide karta hai.

> **Bolo:** "Orders sirf ~700/sec hain — SQL aaraam se handle karta hai. Asli load location ka hai, 1 lakh/sec, isliye wo Redis me rakhta hoon aur sampled history S3 me."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Restaurant | id, name, lat, lng, geohash, cuisines, is_open, rating |
| MenuItem | id, restaurant_id, name, price, in_stock |
| Cart | user_id, restaurant_id, items (Redis me, temporary) |
| Order | id, user_id, restaurant_id, partner_id, items, amount, status, idempotency_key |
| DeliveryPartner | id, status (`OFFLINE`/`AVAILABLE`/`BUSY`), current_lat, current_lng |

```mermaid
erDiagram
  RESTAURANT {
    string id PK
    string name
    string geohash
  }
  MENU_ITEM {
    string id PK
    string restaurant_id FK
    float price
  }
  CART {
    string user_id FK
    string restaurant_id FK
  }
  ORDER {
    string id PK
    string user_id FK
    string restaurant_id FK
    string partner_id FK
    string status
  }
  DELIVERY_PARTNER {
    string id PK
    string status
  }
  RESTAURANT ||--o{ MENU_ITEM : "lists (restaurant_id)"
  RESTAURANT ||--o{ ORDER : "receives (restaurant_id)"
  USER ||--o{ ORDER : "places (user_id)"
  USER ||--|| CART : "has (user_id)"
  CART ||--o{ MENU_ITEM : "contains (restaurant_id)"
  DELIVERY_PARTNER ||--o{ ORDER : "delivers (partner_id)"
```

## Step 5: APIs

```http
GET  /restaurants?lat=18.52&lng=73.85&cuisine=biryani   → nearby list
GET  /restaurants/{id}/menu                             → menu items
PUT  /cart  {restaurantId, items}                       → cart
POST /orders {cartId, addressId, paymentToken}          → {orderId, status}
     Header: Idempotency-Key: <uuid>
POST /partners/location {lat, lng}                      → 204 (har 5 sec)
WS   /orders/{orderId}/track                            → live location + ETA push
```

## Step 6: High-level design

Simple se shuru karo, phir har requirement se use todo:

- **v1:** ek monolith Postgres + PostGIS pe; restaurants, orders, locations sab ek DB me, app partner position poll karta hai. Chhote sheher ke liye chalta hai (ye bolo).
- **7K QPS fuzzy dish search PostGIS ko todti hai** (geo achha, text bura) → **Elasticsearch** (geo + typo-text + filters ek query me), Postgres se CDC-synced, aage **Redis search cache** `geohash6 + filters` key pe.
- **1 lakh location writes/sec DB ko pighlate hain** → **Redis GEO** ek **Location Service** ke peeche, users ko **Tracking WS Gateway** se push (no polling).
- **Assignment inline nahi chal sakti** (30-sec offers + retries) → order event **Kafka** pe emit, async **Assignment Service** consume kare, **Redis GEO** query kare, offer loop critical path se hat ke. Same log **Notification Service** + analytics ko feed karta hai.
- **Order + payment ko correctness chahiye** → **Postgres** (ACID state machine + charge, city se sharded); events **outbox** se publish taaki DB write + Kafka event atomic rahein.

```mermaid
flowchart LR
  C["User app"] --> G["API Gateway"]
  P["Partner app"] --> G
  G --> S["Search Service"]
  G --> O["Order Service"]
  G --> L["Location Service"]
  S --> SC[("Redis search cache")]
  S --> ES[("Elasticsearch geo")]
  O --> DB[("Postgres orders")]
  O --> PG["Payment Gateway"]
  O --> K[["Kafka order events"]]
  K --> A["Assignment Service"]
  A --> RG[("Redis GEO partners")]
  L --> RG
  L --> T["Tracking WS Gateway"]
  K --> N["Notification Service"]
  T --> C
```

**Flow:** Search read **Redis cache** dekhta hai (`geohash6 + filters`, 1–2 min TTL) → miss pe **Elasticsearch** (geo + text + filters, ek query), cache, return; cache 7K QPS ka zyada tar absorb karta hai. Order write → **Postgres** row (ACID state-machine start) + charge + outbox `OrderAccepted` ko **Kafka** pe emit; user ko turant response, assignment abhi nahi. Assignment Service event consume karta hai → **Redis GEO** se nearby partners → 30-sec offer/retry loop request path se hat ke → match pe conditional `UPDATE`. Pickup se partner position stream karta hai → Location Service **Redis GEO** update → **Tracking WS Gateway** se push (live, no polling). Notification Service wahi events consume karke "accepted/assigned/picked up" pushes bhejta hai.

**Kya kahan:** **Elasticsearch** = restaurant/dish read copy (geo + typo-text + filters ek query; PostGIS text nahi kar sakta), CDC-fed. **Redis search cache** = `geohash6 + filters`, 1–2 min TTL (dense area me wahi queries baar-baar → ES load ~10x kam). **Postgres orders** = state-machine + payment source of truth, city se sharded (order city cross nahi karta). **Redis GEO partners** = live positions, sirf yahi store 1 lakh writes/sec + fast `GEOSEARCH` jhelta hai; ephemeral. **Kafka order events** = durable lifecycle log, order path ko 3 consumers se decouple + replay. (*Honest note:* single consumer → outbox + SQS simpler; Kafka multiple consumers + replay pe jagah banata hai.)

## Step 7: Main flow: order se delivery tak

```mermaid
sequenceDiagram
  participant U as User
  participant O as Order Service
  participant K as Kafka
  participant A as Assignment
  participant R as Redis GEO
  participant P as Partner
  U->>O: POST /orders with Idempotency-Key
  O->>O: payment success, status PLACED
  O->>K: OrderAccepted by restaurant
  K->>A: consume event
  A->>R: GEOSEARCH partners near restaurant 3 km
  A->>R: SET lock:partner:p7 order1 NX PX 30000
  A->>P: offer order1, accept in 30 sec
  P-->>A: accept
  A->>O: UPDATE order SET partner p7 WHERE partner IS NULL
  O->>K: PartnerAssigned
  K-->>U: push notification and live tracking starts
```

## Step 8: Data model & DB choice

Pehle access patterns likho, aur har ek se sahi store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Orders + state machine | ~700 writes/sec, strict transitions, ACID zaroori | **Postgres**, city se sharded | correctness > throughput; order apni city nahi chhodta, to sharding saaf |
| Restaurant / dish search | 7K QPS, geo + fuzzy text + filters | **Elasticsearch** (read copy, CDC) | sirf ES geo + typo-text + filters ek fast query me karta hai |
| Live partner location | 1 lakh writes/sec, nearest-partner lookup | **Redis GEO** | in-memory hi ye write rate leta hai; data ephemeral |
| Cart | per-user, temporary, high churn | **Redis** | short-lived, durability nahi chahiye |
| Location history | trip ke dauraan likhi, per order ek baar padhi (disputes, ETA training) | **Redis list → `DELIVERED` pe S3** | sampled, append-only, key se read — object storage sabse sasta |

```sql
orders(id PK, user_id, restaurant_id, partner_id NULL, status, amount,
       idempotency_key UNIQUE, created_at, updated_at)   -- shard by city_id
order_events(order_id, from_status, to_status, at)       -- audit trail
restaurants(id PK, name, lat, lng, geohash, is_open, cuisines)
```

**Sab kuch ek Postgres me kyun nahi?** Chaaron access patterns alag kheenchte hain. Orders ko ACID + strict transitions chahiye (Postgres ki taakat) par sirf ~700/sec. Location ulti hai — 1 lakh writes/sec throwaway coords kisi bhi index ko thrash karenge, isliye Redis GEO (in-memory, ephemeral). Search ko fuzzy-text + geo ranking chahiye jo Postgres bura karta hai → ES read copy CDC se, Postgres source of truth. Per-order location trail har 30 sec Redis list me sample, `DELIVERED` pe S3 me flush — sirf per order padhi jaati hai, to koi DB nahi.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Nearby restaurants kaise dhoondhoge?
**Requirement:** 7K QPS pe search p99 < 300 ms, 99.99% available.
Har restaurant scan karna scale pe mar jaata hai, isliye location se index karo. Precision 6 ka **geohash** (≈ 1.2 km cells) radius query ko prefix lookup bana deta hai: user ki cell + uske 8 neighbours fetch, phir exact distance filter taaki boundary ke paar wala restaurant chhoote na. Elasticsearch ye sab ek query me karta hai — `geo_point` + `geo_distance` + `is_open` + cuisine — Redis me 1–2 min cache (dense area me wahi query hazaaron baar). Delivery radius har restaurant ka alag, isliye "yahan deliver kar sakte hain ya nahi" ka final check serviceable-polygon check hai, circle nahi.
*Trade-off:* cached `is_open`/menu 1–2 min stale → order time pe Postgres ke against final authoritative check.

### 9.2 Order state machine
**Requirement:** money path pe koi invalid ya duplicate transition nahi.
```mermaid
flowchart LR
  A["PLACED"] --> B["ACCEPTED"]
  B --> C["PARTNER_ASSIGNED"]
  C --> D["PICKED_UP"]
  D --> E["DELIVERED"]
  A --> X["CANCELLED"]
  B --> X
  B --> F["PREPARING"]
  F --> C
```
Do cheezein kabhi nahi honi chahiye: illegal jump (`PICKED_UP` se pehle `DELIVERED`) aur retry pe same transition do baar. Dono ka hal ek **conditional update** jo precondition `WHERE` me daalta hai: `UPDATE orders SET status='PICKED_UP' WHERE id=? AND status='PARTNER_ASSIGNED'`. 0 rows affect = invalid ya pehle hi lag chuki — database khud guard hai, koi app lock nahi. Har success ek `order_events` row + Kafka event **outbox** se emit karta hai (state change + event atomic).
*Trade-off:* events at-least-once aur thode late → consumers `(order_id, status)` pe dedup karte hain.

### 9.3 Partner assignment: ek partner do orders pe na jaaye
**Requirement:** no double assignment — wo guarantee jiske tootne pe sabse zyada paisa jaata hai.
Race: do workers do orders ko ek hi instant pe process karte hue dono wahi nearest partner pakad sakte hain. Do layers me theek karo. Assignment Service 3 km me `AVAILABLE` partners pe `GEOSEARCH`, distance/rating/load pe score, phir offer se pehle short-lived Redis lock: `SET lock:partner:p7 order1 NX PX 30000` — sirf `NX` jeetne wala offer karta hai; 30-sec `PX` non-responder ko auto-free karta hai. Par lock sirf optimization hai; **asli guarantee DB hai**: `UPDATE orders SET partner_id=p7 WHERE id=order1 AND partner_id IS NULL` — do workers lock ke paar bhi ho jaayein, sirf ek update jeet-ta hai. Assign hote hi partner `BUSY`, agle `GEOSEARCH` se bahar.
*Trade-off:* ek-ek offer har decline pe 30 sec tak (peak pe dukhta hai). Top-2 parallel tez par loser-cancel complexity, isliye simple se shuru.

### 9.4 Live tracking aur ETA
**Requirement:** partner ka dot user tak < 2 sec, 1 lakh location writes/sec ke neeche.
Polling freshness + scale dono nahi de sakti (lakhs poll backend ko hammer karte hain), isliye push-based. Partner app har 5 sec position bhejta hai → Location Service Redis `GEOADD` (assignment lookups ke liye) + pub/sub `order:{id}` pe publish. User ka WS Gateway usi channel pe subscribed → har update open WebSocket pe ek second se kaafi kam me push. **ETA** = prep time (restaurant history) + partner-se-restaurant + restaurant-se-user travel (maps API, live traffic), har update pe recalculate aur client-smoothed.
*Trade-off:* pub/sub fire-and-forget (dropped update retry nahi) — par agla ping 5 sec me map self-correct karta hai.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Elasticsearch geo** for search | Text + geo + filters, 7K QPS | **PostGIS:** geo ok, text kamzor. Sacrifice: extra cluster, 1–2 min CDC lag |
| **Redis GEO** for location | 1 lakh writes/sec, fast `GEOSEARCH` | **Postgres:** index thrash. **Quadtree:** mehnga. Sacrifice: crash → last 5 sec gayab |
| **Redis lock + DB conditional update** | Lock = offer, DB = guarantee | **`SELECT FOR UPDATE`:** 30 sec row lock nahi. Sacrifice: logic do jagah |
| **Kafka** for order events | 3 consumers + replay | **Outbox + SQS:** 1 consumer ke liye. **Sync REST:** ek slow, sab slow. Sacrifice: Kafka ops cost |
| **WebSocket** for tracking | Push, < 2 sec | **Polling:** bekaar load. **SSE:** chalega. Sacrifice: stateful, reconnects |
| **Postgres by city** | ACID, order city ke andar | **Single DB:** peak limit. **Cassandra:** conditional update kamzor. Sacrifice: cross-city reports alag |
| **Outbox pattern** | DB write + event atomic | **Dual write:** publish fail → event gayab. Sacrifice: relay + thoda lag |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Koi partner accept nahi karta | Order atka | Radius/incentive badhao; 10 min baad auto cancel + refund |
| Redis GEO node down | Locations gayab | Replica failover; app 5 sec me fir bhejegi |
| Payment webhook miss | Paisa kata, order PENDING | Reconciliation job gateway se status poochhe |
| Partner app offline | Tracking ruka | Last location + "updating", call option |
| Ek city me lunch peak | Search/order pe load | City-wise autoscale, cache, restaurant "busy" throttle |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Order batching:** same direction ke 2 orders ek partner ko
- **Pre-assignment:** prep khatam hone se pehle partner bhejo, wait na ho
- **ML ETA:** prep history, weather, traffic
- **H3 heatmap:** demand-supply dekh ke partners reposition

## Step 13: Interviewer ke likely follow-up sawal

- "Do workers same partner pakdein?" → 9.3: `NX` lock + `WHERE partner_id IS NULL`
- "Order ke baad item out of stock?" → restaurant reject, `CANCELLED`, auto refund
- "Pickup ke baad cancel?" → state machine allow nahi, ya cancellation fee
- "Location history?" → disputes, ETA training; 30 sec sampled, S3 per order, 90 din TTL
- "Geohash edge problem?" → boundary pe neighbour cells bhi query
- **Senior signal:** peak pe partners kam → backlog, sequential 30 sec offers delay multiply. Assignment lag metric, radius/incentive auto-adjust, Redis GEO city-wise shard.

## 2-minute recap (interview se pehle ye padho)

> 4 flows, v1 (PostGIS) se evolve. Search = ES + geohash Redis cache. Orders: city-sharded Postgres, conditional `UPDATE ... WHERE status=?`, outbox → Kafka. Assignment: Redis GEO, `SET NX PX 30s`, final `UPDATE WHERE partner_id IS NULL`. Location 1 lakh/sec Redis → pub/sub → WebSocket. ETA = prep + travel. Payment: idempotency key + reconciliation.

## Checklist

- [ ] Clarifying sawal aur scale numbers bina dekhe bata sakta hoon
- [ ] Geohash / ES geo se nearby restaurant search samjha sakta hoon
- [ ] Order state machine draw kar sakta hoon aur conditional update bata sakta hoon
- [ ] Partner assignment me double assignment kaise rokte hain bata sakta hoon
- [ ] Live tracking ka flow (Redis GEO, pub/sub, WebSocket) explain kar sakta hoon
- [ ] ETA ke components bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
