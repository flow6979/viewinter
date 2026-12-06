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

**Ek line me:** user aas-paas ka open restaurant dhoondhta hai, cart banata hai, pay karta hai, phir ek delivery partner order pickup karke user tak laata hai jabki user live map pe dekhta rehta hai. Andar se ye chaar bilkul alag systems ek saath jude hue hain: ek read-heavy geo **search**, ek paisa-aur-state wala **order** flow, ek contended **assignment** jisme ek partner ek hi order ko mile, aur ek write-heavy **live-location** stream.

**Interviewer asal me kya dekhta hai:** kya tumhe dikhta hai ki in chaaron flows ki zarooratein ulti hain — search aur tracking ko availability aur low latency chahiye chahe data thoda stale ho, jabki order aur assignment ko strict correctness chahiye kyunki galat assignment ya double charge asli paisa aur trust kha jaata hai. Mushkil hisse: 7K QPS pe geohash search, ek order state machine jo invalid transitions reject kare, **koi partner do order kabhi na le** (lock), aur 100K writes/sec ka location firehose jo Postgres ko kabhi na chhue.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Food delivery" bahut bada hai, to pehle kuch min me decide karo kaunse flows scope me hain aur kahan correctness freshness se zyada maayne rakhti hai. Neeche har jawab design badalta hai, isliye draw karne se pehle poochho:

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

**Non-functional (priority order me).** Ye order isliye maayne rakhta hai kyunki jab trade-offs takrayein to interviewer ko pata chalta hai tum kya chunoge:
1. **Correctness sabse pehle.** Ek order exactly ek partner ko jaaye, ek partner ko ek saath do order na milein, aur user se do baar charge na ho. Ye paisa chhuta hai, isliye inke liye hum lock aur conditional update ki keemat chukayenge chahe latency lage.
2. **Read paths pe latency.** Search instant lage (p99 < 300 ms) warna user bhaag jaata hai, aur partner ki location user tak 2 sec se kam me pahunche warna live map toota lagta hai.
3. **Browse pe availability.** Search aur menu lunch peak pe bhi 99.99% up rahein — jo user restaurant hi na dekh paaye wo gaya hua order hai.
4. **Scale:** 20M orders/day, 5 lakh partners, ~10 searches/order.

**CAP choice:** order, payment aur assignment → **consistency** — galat assignment ya double charge paisa aur trust kha jaata hai, isliye state corrupt karne se achha request fail karo. Search, menu aur tracking → **availability** — 1–2 min purani restaurant list ya 5 sec peeche wala partner dot bilkul chalega aur app load me usable rehti hai.

## Step 3: Estimation (sirf jo design badle)

Number tabhi tak nikalo jab tak wo koi decision force na kare. Yahan har flow ka load alag hai, aur yahi farak poori kahani hai:

- **Orders chhota number hain — SQL inhe sambhal le.** 20M orders/day sirf ~230/sec average hai; 3x lunch peak pe bhi ~**700 orders/sec**. Ye aaraam se ek city-sharded SQL database ke andar hai, isliye hum order path pe poora ACID afford kar sakte hain — ye throughput problem hai hi nahi.
- **Order events kam hain, par kai readers hain.** Har order ~6 status change se guzarta hai, to peak ~**4K events/sec** — phir se chhota. Fir bhi Kafka chahiye volume se nahi, balki isliye ki teen independent consumers (assignment, notification, analytics) ko wahi stream + replay chahiye.
- **Search read-heavy aur latency-bound hai.** ~200M searches/day ≈ 2.3K/sec average, peak ~**7K QPS**. Us rate pe har query pe Elasticsearch ko 300 ms me hit nahi kar sakte, isliye zyada tar reads geohash cache pe lagne chahiye.
- **Location firehose hai — yahi architecture decide karta hai.** 5 lakh partners har 5 sec ping karein = **1 lakh writes/sec**, order flow ka lagbhag 100x. Koi relational DB indexed lat/lng pe is write rate ko nahi jhelta, isliye ye data Redis GEO me rehna chahiye aur Postgres ko kabhi nahi chhuna chahiye.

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
  RESTAURANT ||--o{ MENU_ITEM : lists
  RESTAURANT ||--o{ ORDER : receives
  USER ||--o{ ORDER : places
  USER ||--|| CART : has
  CART ||--o{ MENU_ITEM : contains
  DELIVERY_PARTNER ||--o{ ORDER : delivers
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

Sabse simple cheez pehle banao, phir har requirement se use todo. Isse interviewer ko dikhta hai ki tum component tabhi add karte ho jab koi asli number maange.

**v1 — strawman.** Dono apps ek monolith se baat karti hain jo Postgres + PostGIS pe hai; restaurants, orders aur partner locations sab ek hi DB me hain, aur user ka app partner ki position poll karta hai. Ek chhote sheher ke liye ye sach me chalta hai, aur ye bolna plus point hai. Ab ise ek-ek requirement se todo:

1. **7K QPS ki fuzzy dish search PostGIS ko todti hai.** Users "biriyani" typo ke saath dhoondhte hain, cuisine aur open-now filter ke saath, rating pe ranked — PostGIS geo achha karta hai par text bura, aur 7K QPS ko 300 ms me serve nahi kar paata. → Restaurants **Elasticsearch** me daalo (geo + typo-tolerant text + filters ek query me), Postgres se CDC se sync, aur aage ek **Redis search cache** `geohash6 + filters` key pe taaki repeat queries ES tak aayein hi na.
2. **1 lakh location writes/sec DB ko pighla dete hain.** 5 lakh partners har 5 sec ping = order traffic ka 100x; indexed lat/lng column ye nahi jhelta. → Live positions **Redis GEO** me ek **Location Service** ke peeche, aur unhe users ko **Tracking WS Gateway** se push karo, lakhs apps ke poll karne ke bajaye.
3. **Assignment order request pe inline nahi chal sakti.** Partner dhoondhna matlab 30-second offers aur retries — user ki HTTP request itni der open nahi rakh sakte. → Ek order event **Kafka** pe emit karo aur ek async **Assignment Service** use consume kare, **Redis GEO** se aas-paas ke partners query kare, aur offer loop critical path se hat ke chalaye. Kafka same log se **Notification Service** aur analytics ko bhi feed karta hai.
4. **Order + payment ko fir bhi strict correctness chahiye.** → Unhe **Postgres** me rakho (order state machine aur charge ACID, city se sharded), aur order events outbox pattern se publish karo taaki DB write aur Kafka event atomic rahein.

Isi reasoning se ye architecture banta hai:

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

**Ek order ko diagram me chalao:**
1. **Search (read).** User app Gateway ko hit karta hai, jo Search Service pe route karta hai. Wo pehle **Redis search cache** dekhta hai (key `geohash6 + filters`, 1–2 min TTL); hit millisecond me return. Miss pe **Elasticsearch** query karta hai (geo + dish text + filters ek query me), result cache karta hai, return karta hai. 7K QPS ka zyada tar cache absorb karta hai, to ES ko sirf long tail dikhta hai.
2. **Order (write).** User pay karta hai, aur Order Service order row **Postgres** me likhta hai state machine ki shuruaat ke taur pe (ACID), Payment Gateway se charge karta hai, aur outbox se ek `OrderAccepted` event **Kafka** pe emit karta hai. User ko turant response milta hai; assignment abhi hua hi nahi.
3. **Assignment (async).** Assignment Service wo Kafka event consume karta hai, **Redis GEO** se aas-paas ke available partners maangta hai, aur 30-second offer/retry loop poori tarah user ki request path se hat ke chalata hai. Match pe Postgres me order ka conditional update karta hai.
4. **Tracking (push).** Pickup se aage partner app apni position stream karta hai; Location Service **Redis GEO** update karta hai aur har update user ko **Tracking WS Gateway** se push karta hai, to map bina poll ke live chalta hai.
5. **Notifications (async).** Notification Service wahi Kafka order events consume karke "order accepted", "partner assigned", "picked up" pushes bhejta hai — order path se decoupled.

**Kya kahan rehta hai, aur kyun:**
- **Elasticsearch** — restaurant/dish index. Search ko geo *aur* typo-tolerant text *aur* filters ek hi query me chahiye; PostGIS geo part kar leta hai par text nahi, isliye ES jagah banata hai. Ye read copy hai, Postgres se CDC se fresh.
- **Redis search cache** — results `geohash6 + filters` key pe, 1–2 min TTL. Dense area me wahi kuch queries baar-baar aati hain, isliye unhe cache karna ES load 10x kam karta hai aur p99 300 ms ke neeche rakhta hai.
- **Postgres orders** — order state machine aur payment ka source of truth, jaha ACID sach me maayne rakhta hai. City se sharded kyunki order city cross nahi karta, jisse har shard chhota aur peak ek node ke andar rehta hai.
- **Redis GEO partners** — live partner positions nearest-partner lookups ke liye. Sirf yahi store 1 lakh writes/sec + fast `GEOSEARCH` jhel sakta hai; data ephemeral hai, isliye in-memory sahi trade hai.
- **Kafka order events** — durable lifecycle log jo order path ko assignment, notifications aur analytics (teen consumers) se decouple karta hai aur replay deta hai agar koi consumer peeche pade ya rebuild chahiye. (*Honest note:* ek hi consumer ho to outbox + SQS simpler — Kafka yahan multiple consumers aur replay ki wajah se jagah banata hai.)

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

**Sab kuch ek Postgres me kyun nahi?** Kyunki chaaron access patterns sach me alag kheenchte hain. Order flow ko ACID transactions aur strict state transitions chahiye — bilkul Postgres ki taakat — par ye sirf ~700/sec hai, to wahan throughput issue hai hi nahi. Location ulti hai: 1 lakh writes/sec ke throwaway coordinates kisi bhi relational index ko thrash kar denge, isliye wo Redis GEO me rehti hai jaha data in-memory aur ephemeral hai. Search ko fuzzy text + geo ranking chahiye jo Postgres bura karta hai, isliye wo ek dedicated ES read copy me jaata hai CDC se fed — Postgres source of truth rehta hai. Aur per-order location trail har 30 sec ek Redis list me sample hoti hai aur `DELIVERED` pe S3 me flush ho jaati hai; ye sirf per order padhi jaati hai, to na Cassandra chahiye na koi DB.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Nearby restaurants kaise dhoondhoge?
**Kaunsi requirement:** 7K QPS pe search p99 < 300 ms, 99.99% available.
Naive "har restaurant scan karke distance nikaalo" is scale pe turant mar jaata hai, isliye hum location se index karte hain. Precision 6 ka **geohash** (≈ 1.2 km cells) radius query ko prefix lookup bana deta hai: user ki cell + uske 8 neighbours fetch karo, phir exact distance filter karo taaki cell boundary ke paar wala restaurant chhoote na. Practical me Elasticsearch ye sab ek query me karta hai — `geo_point` + `geo_distance` + `is_open` + cuisine — aur wo result Redis me 1–2 min cache karte hain, kyunki dense area me wahi query hazaaron baar aati hai. Delivery radius har restaurant ka alag hai, isliye "wo yahan deliver kar sakte hain ya nahi" ka final check ek serviceable-polygon check hai, sirf circle nahi.
*Trade-off:* `is_open` aur menu cache se 1–2 min stale ho sakte hain, isliye order time pe Postgres ke against ek final authoritative check karte hain, search copy pe bharosa nahi karte.

### 9.2 Order state machine
**Kaunsi requirement:** money path pe koi invalid ya duplicate transition nahi.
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
Order ek fixed lifecycle se guzarta hai, aur do cheezein kabhi nahi honi chahiye: illegal state pe jump (jaise `PICKED_UP` se pehle `DELIVERED`), aur retry pe same transition do baar lag jaana. Dono ka hal: har transition ko ek **conditional update** banao jo precondition `WHERE` clause me daalta hai: `UPDATE orders SET status='PICKED_UP' WHERE id=? AND status='PARTNER_ASSIGNED'`. 0 rows affect huyi to transition invalid thi ya pehle hi lag chuki thi — to database khud guard hai, koi application-level lock nahi chahiye. Har successful transition ek `order_events` row bhi likhta hai aur ek Kafka event emit karta hai, **outbox** se publish taaki state change aur event atomic rahein.
*Trade-off:* wo events thode late aur at-least-once hain, isliye downstream consumers ko `(order_id, status)` pe dedup karna padta hai taaki ek transition do baar process na ho.

### 9.3 Partner assignment: ek partner do orders pe na jaaye
**Kaunsi requirement:** no double assignment — wo correctness guarantee jiske tootne pe sabse zyada paisa jaata hai.
Ye problem ka dil hai: do assignment workers, do orders ko ek hi instant pe process karte hue, dono wahi nearest partner pakad sakte hain. Hum ise do layers me theek karte hain. Pehle, Assignment Service 3 km me `AVAILABLE` partners pe `GEOSEARCH` chalata hai aur unhe distance, rating aur current load pe score karta hai. Top candidate ko offer karne se pehle ek short-lived Redis lock leta hai, `SET lock:partner:p7 order1 NX PX 30000` — sirf wo worker jo `NX` jeet-ta hai offer kar paata hai, aur 30-second `PX` ka matlab jo partner respond na kare wo agle order ke liye apne aap free ho jaata hai. Par lock sirf wasted offers bachaane ka optimization hai; **asli guarantee database hai**: `UPDATE orders SET partner_id=p7 WHERE id=order1 AND partner_id IS NULL`, to agar do workers kisi tarah lock ke paar bhi ho gaye, sirf ek update succeed karega. Assign hote hi partner `BUSY` ho jaata hai aur agle `GEOSEARCH` se bahar ho jaata hai.
*Trade-off:* ek-ek partner ko offer karna har decline pe 30 sec tak lagata hai, jo peak pe dukhta hai. Top 2 ko parallel offer tez hai par loser ka offer cancel karne ki complexity add karta hai, isliye simple se shuru.

### 9.4 Live tracking aur ETA
**Kaunsi requirement:** partner ka dot user tak < 2 sec, 1 lakh location writes/sec ke neeche.
Polling yahan freshness aur scale dono nahi de sakti — lakhs users har kuch second poll karein to backend ko hammer kar denge — isliye tracking push-based hai. Partner app har 5 sec apni position Location Service ko bhejta hai, jo ek Redis `GEOADD` karta hai (assignment lookups ke liye) aur ek pub/sub channel `order:{id}` pe publish karta hai. User ka WS Gateway thik usi channel pe subscribed hai, to har update seedha open WebSocket pe ek second se kaafi kam me push hota hai. **ETA** teen hisson se niklta hai — restaurant ki history se prep time, partner-se-restaurant travel, aur restaurant-se-user travel (maps API, live traffic) — har update pe recalculate aur client pe smooth taaki number uchhle na.
*Trade-off:* pub/sub fire-and-forget hai, to dropped update retry nahi hota — par agla ping 5 sec me aa jaata hai, to map khud theek ho jaata hai aur user ko pata hi nahi chalta.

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
