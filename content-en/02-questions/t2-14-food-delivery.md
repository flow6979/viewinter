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

**In one line:** user finds a nearby open restaurant, pays, a partner picks up and delivers while the user watches a live map. Underneath: four very different systems — a read-heavy geo **search**, a money-and-state **order** flow, a contended **assignment** (one partner per order), and a write-heavy **live-location** stream.

**What's being tested:** spotting that these four flows have opposite needs — search/tracking want availability + low latency even if slightly stale; orders/assignment want strict correctness (a wrong assignment or double charge costs money and trust). Hard parts: geohash search at 7K QPS, an order state machine that rejects invalid transitions, **no partner ever getting two orders** (a lock), and a 100K writes/sec location firehose that never touches Postgres.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Food delivery" is huge — decide which flows are in scope and where correctness beats freshness. Each answer moves the design:

| You ask | Typical answer | Impact on design |
|---|---|---|
| "Search, cart, order, assignment, tracking? Third-party payment?" | Yes | Gateway is a black box, result via webhook |
| "Delivery radius? 5–7 km?" | ~7 km | Geohash precision 5–6, query neighbour cells |
| "How often does partner location come?" | Every 5 sec | Heavy writes → Redis geo, not the DB |
| "One order per partner? Batching?" | One first, batching is a bonus | Lock on the partner during assignment |
| "Scale?" | 20M orders/day, 500K partners | Search read-heavy, location write-heavy |

> **Say:** "4 flows: search, order, assignment, tracking. Consistency on orders/assignment, latency + availability on search/tracking."

## Step 2: Requirements

**Functional**
1. Users should be able to search nearby open restaurants (cuisine, dish, rating)
2. Users should be able to build a cart from the menu, order and pay
3. Users should be able to get a nearby free partner when the restaurant accepts
4. Users should be able to see the partner on a live map with ETA + status pushes

**Out of scope:** ratings/reviews, offers engine, grocery, partner payouts, order batching.

**Non-functional (in priority order)** — tells the interviewer what you trade when they conflict:
1. **Correctness first.** One order → exactly one partner, no partner gets two at once, no double charge. Money path, so pay for it with locks + conditional updates even at a latency cost.
2. **Read-path latency.** Search p99 < 300 ms (else user bounces); partner location reaches user < 2 sec (else map feels broken).
3. **Browse availability.** Search + menu 99.99% up even at lunch peak — a user who can't see restaurants is a lost order.
4. **Scale:** 20M orders/day, 500K partners, ~10 searches per order.

**CAP choice:** order/payment/assignment → **consistency** (rather fail a request than corrupt money state). Search/menu/tracking → **availability** (1–2 min stale list or a 5-sec-behind dot is fine, keeps the app usable under load).

## Step 3: Estimation (only what changes the design)

Each flow has a different load — that difference is the whole point:

- **Orders ~700/sec at 3x lunch peak** (20M/day ≈ 230/sec avg) → fits a city-sharded SQL DB, so we can afford full ACID on the order path; not a throughput problem.
- **Order events ~4K/sec** (~6 status changes each) — tiny → Kafka is for the 3 consumers (assignment, notification, analytics) + replay, not volume.
- **Search ~7K QPS peak** (200M/day) → can't hit ES per query in 300 ms, so most reads land on a geohash cache.
- **Location 100K writes/sec** (500K partners × every 5 sec, ~100x orders) → no relational DB survives indexed lat/lng at that rate; lives in Redis GEO, never Postgres. This dictates the architecture.

> **Say:** "Orders are only ~700/sec — SQL handles that easily. The real load is location at 100K/sec, so I keep that in Redis and push sampled history to S3."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Restaurant | id, name, lat, lng, geohash, cuisines, is_open, rating |
| MenuItem | id, restaurant_id, name, price, in_stock |
| Cart | user_id, restaurant_id, items (in Redis, temporary) |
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
POST /partners/location {lat, lng}                      → 204 (every 5 sec)
WS   /orders/{orderId}/track                            → live location + ETA push
```

## Step 6: High-level design

Start simple, then let each requirement break it:

- **v1:** one monolith on Postgres + PostGIS; restaurants, orders, locations all in one DB, app polls for partner position. Works for a small city (say so).
- **7K QPS fuzzy dish search breaks PostGIS** (good at geo, bad at text) → **Elasticsearch** (geo + typo-text + filters in one query), CDC-synced from Postgres, fronted by a **Redis search cache** keyed `geohash6 + filters`.
- **100K location writes/sec melt the DB** → **Redis GEO** behind a **Location Service**, pushed to users via a **Tracking WS Gateway** (no polling).
- **Assignment can't run inline** (30-sec offers + retries) → emit order event to **Kafka**, async **Assignment Service** consumes it, queries **Redis GEO**, runs the offer loop off the critical path. Same log feeds **Notification Service** + analytics.
- **Order + payment need correctness** → **Postgres** (ACID state machine + charge, sharded by city); publish events via **outbox** so DB write + Kafka event are atomic.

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

**Flow:** Search read checks the **Redis cache** (`geohash6 + filters`, 1–2 min TTL) → miss hits **Elasticsearch** (geo + text + filters, one query), caches, returns; cache absorbs most of the 7K QPS. Order write → **Postgres** row (ACID state-machine start) + charge + outbox emits `OrderAccepted` to **Kafka**; user gets an immediate response, assignment not yet done. Assignment Service consumes the event → **Redis GEO** for nearby partners → 30-sec offer/retry loop off the request path → conditional `UPDATE` on match. From pickup, partner streams position → Location Service updates **Redis GEO** → pushes via **Tracking WS Gateway** (live, no polling). Notification Service consumes the same events for "accepted/assigned/picked up" pushes.

**What lives where:** **Elasticsearch** = restaurant/dish read copy (geo + typo-text + filters in one query; PostGIS can't do text), CDC-fed. **Redis search cache** = `geohash6 + filters`, 1–2 min TTL (same queries repeat in dense areas → cuts ES load ~10x). **Postgres orders** = state-machine + payment source of truth, sharded by city (an order never crosses a city). **Redis GEO partners** = live positions, the only store that takes 100K writes/sec + fast `GEOSEARCH`; ephemeral. **Kafka order events** = durable lifecycle log, decouples order path from 3 consumers + replay. (*Honest note:* single consumer → outbox + SQS is simpler; Kafka earns it on multiple consumers + replay.)

## Step 7: Main flow: from order to delivery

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

List the access patterns first, and the right store falls out of each one:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Orders + state machine | ~700 writes/sec, strict transitions, must be ACID | **Postgres**, sharded by city | correctness over throughput; an order never leaves its city, so sharding is clean |
| Restaurant / dish search | 7K QPS, geo + fuzzy text + filters | **Elasticsearch** (read copy, CDC) | only ES does geo + typo-text + filters in one fast query |
| Live partner location | 100K writes/sec, nearest-partner lookup | **Redis GEO** | in-memory is the only thing that takes this write rate; data is ephemeral |
| Cart | per-user, temporary, high churn | **Redis** | short-lived, no durability needed |
| Location history | written during a trip, read once per order (disputes, ETA training) | **Redis list → S3 on `DELIVERED`** | sampled, append-only, read by key — object storage is cheapest |

```sql
orders(id PK, user_id, restaurant_id, partner_id NULL, status, amount,
       idempotency_key UNIQUE, created_at, updated_at)   -- shard by city_id
order_events(order_id, from_status, to_status, at)       -- audit trail
restaurants(id PK, name, lat, lng, geohash, is_open, cuisines)
```

**Why not one Postgres?** The four access patterns pull apart. Orders need ACID + strict transitions (Postgres's strength) but are only ~700/sec. Location is the opposite — 100K writes/sec of throwaway coords would thrash any index, so Redis GEO (in-memory, ephemeral). Search needs fuzzy-text + geo ranking Postgres does badly → ES read copy via CDC, Postgres stays source of truth. The per-order location trail is sampled every 30 sec into a Redis list, flushed to S3 on `DELIVERED` — read only per order, so no DB at all.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 How do you find nearby restaurants?
**Requirement:** search p99 < 300 ms at 7K QPS, 99.99% available.
Scanning every restaurant dies at scale, so index by location. A **geohash** at precision 6 (≈ 1.2 km cells) turns a radius query into a prefix lookup: fetch the user's cell + its 8 neighbours, then exact-distance filter so a restaurant just across a boundary isn't missed. Elasticsearch does it all in one query — `geo_point` + `geo_distance` + `is_open` + cuisine — cached in Redis 1–2 min (same query repeats thousands of times in a dense area). Delivery radius varies per restaurant, so the final "can they deliver here" is a serviceable-polygon check, not a circle.
*Trade-off:* cached `is_open`/menu can be 1–2 min stale → final authoritative check against Postgres at order time.

### 9.2 Order state machine
**Requirement:** no invalid or duplicate transitions on the money path.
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
Two things must never happen: an illegal jump (`DELIVERED` before `PICKED_UP`) and the same transition applied twice on retry. Both solved by a **conditional update** encoding the precondition in `WHERE`: `UPDATE orders SET status='PICKED_UP' WHERE id=? AND status='PARTNER_ASSIGNED'`. 0 rows affected = invalid or already applied — the DB is the guard, no app lock. Each success writes an `order_events` row + emits a Kafka event via the **outbox** (state change + event atomic).
*Trade-off:* events are at-least-once and slightly late → consumers dedup on `(order_id, status)`.

### 9.3 Partner assignment: one partner must not get two orders
**Requirement:** no double assignment — the guarantee that costs the most money if it breaks.
The race: two workers processing two orders at the same instant both pick the same nearest partner. Fix in two layers. The Assignment Service runs `GEOSEARCH` for `AVAILABLE` partners within 3 km, scores on distance/rating/load, then takes a short-lived Redis lock before offering: `SET lock:partner:p7 order1 NX PX 30000` — only the `NX` winner offers; the 30-sec `PX` auto-frees a non-responder. But the lock is just an optimisation; the **real guarantee is the DB**: `UPDATE orders SET partner_id=p7 WHERE id=order1 AND partner_id IS NULL` — even if two workers race past the lock, only one update wins. Once assigned, the partner flips `BUSY` and drops out of the next `GEOSEARCH`.
*Trade-off:* one-at-a-time offers cost up to 30 sec per decline (hurts at peak). Top-2 in parallel is faster but adds loser-cancellation complexity, so start simple.

### 9.4 Live tracking and ETA
**Requirement:** partner's dot reaches the user < 2 sec, under 100K location writes/sec.
Polling can't give freshness + scale (lakhs polling hammers the backend), so push-based. Partner app sends position every 5 sec → Location Service does Redis `GEOADD` (for assignment lookups) + publishes to pub/sub `order:{id}`. The user's WS Gateway subscribes to that channel → each update pushed to the open WebSocket in well under a second. **ETA** = prep time (restaurant history) + partner-to-restaurant + restaurant-to-user travel (maps API, live traffic), recalculated per update and client-smoothed.
*Trade-off:* pub/sub is fire-and-forget (dropped update not retried) — but the next ping in 5 sec self-corrects the map.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Elasticsearch geo** for search | Text + geo + filters, 7K QPS | **PostGIS:** fine for geo, weak at text. Sacrifice: extra cluster, 1–2 min CDC lag |
| **Redis GEO** for location | 100K writes/sec, fast `GEOSEARCH` | **Postgres:** index thrash. **Quadtree:** costly. Sacrifice: crash → last 5 sec lost |
| **Redis lock + DB conditional update** | Lock = offer, DB = guarantee | **`SELECT FOR UPDATE`:** cannot hold a row lock 30 sec. Sacrifice: logic in two places |
| **Kafka** for order events | 3 consumers + replay | **Outbox + SQS:** for one consumer. **Sync REST:** one slow, all slow. Sacrifice: Kafka ops cost |
| **WebSocket** for tracking | Push, < 2 sec | **Polling:** wasted load. **SSE:** would work. Sacrifice: stateful, reconnects |
| **Postgres by city** | ACID, an order stays in a city | **Single DB:** peak limit. **Cassandra:** weak conditional updates. Sacrifice: cross-city reports elsewhere |
| **Outbox pattern** | DB write + event atomic | **Dual write:** failed publish → lost event. Sacrifice: relay + a little lag |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| No partner accepts | Order stuck | Raise radius/incentive; after 10 min auto cancel + refund |
| Redis GEO node down | Locations lost | Replica failover; apps resend within 5 sec |
| Payment webhook missed | Money deducted, order PENDING | Reconciliation job asks the gateway |
| Partner app offline | Tracking stops | Last location + "updating", call option |
| Lunch peak in one city | Load on search/order | City-wise autoscale, cache, throttle via restaurant "busy" |

## Step 12: How to make it better (say this yourself at the end)

- **Order batching:** 2 same-direction orders to one partner
- **Pre-assignment:** send the partner before prep ends, so they do not wait
- **ML ETA:** prep history, weather, traffic
- **H3 heatmap:** reposition partners by demand-supply

## Step 13: Likely follow-up questions

- "Two workers grab the same partner?" → 9.3: `NX` lock + `WHERE partner_id IS NULL`
- "Item out of stock after the order?" → restaurant rejects, `CANCELLED`, auto refund
- "Cancel after pickup?" → state machine disallows, or cancellation fee
- "Location history?" → disputes, ETA training; sampled every 30 sec, S3 per order, 90-day TTL
- "Geohash edge problem?" → on a boundary, also query neighbour cells
- **Senior signal:** few partners at peak → backlog, sequential 30 sec offers multiply delay. Make assignment lag a metric, auto-adjust radius/incentive, shard Redis GEO by city.

## 2-minute recap (read this before the interview)

> 4 flows, evolved from a v1 (PostGIS) on numbers. Search = ES + geohash Redis cache. Orders: city-sharded Postgres, conditional `UPDATE ... WHERE status=?`, outbox → Kafka. Assignment: Redis GEO, `SET NX PX 30s`, final `UPDATE WHERE partner_id IS NULL`. Location 100K/sec in Redis → pub/sub → WebSocket. ETA = prep + travel. Payment: idempotency key + reconciliation.

## Checklist

- [ ] I can tell the clarifying questions and scale numbers without looking
- [ ] I can explain nearby restaurant search with geohash / ES geo
- [ ] I can draw the order state machine and explain the conditional update
- [ ] I can tell how we prevent double assignment of partners
- [ ] I can explain the live tracking flow (Redis GEO, pub/sub, WebSocket)
- [ ] I can tell the components of ETA
- [ ] I can tell 3 trade-offs from the decision table without looking
