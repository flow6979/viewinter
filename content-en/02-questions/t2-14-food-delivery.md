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

**In one line:** a user finds an open restaurant nearby, builds a cart, pays, and then a delivery partner picks the order up and brings it over while the user watches on a live map. Underneath, this is four very different systems glued together: a read-heavy geo **search**, a money-and-state **order** flow, a contended **assignment** of one partner to one order, and a write-heavy **live-location** stream.

**What the interviewer is really testing:** whether you notice that these four flows have opposite needs — search and tracking want availability and low latency even if data is a little stale, while orders and assignment want strict correctness because a wrong assignment or a double charge costs real money and trust. The hard parts are geohash search at 7K QPS, an order state machine that rejects invalid transitions, **no partner ever getting two orders** (a lock), and a 100K writes/sec location firehose that must never touch Postgres.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Food delivery" is huge, so spend the first few minutes deciding which flows are in scope and where correctness matters more than freshness. Each answer below moves the design, so ask before you draw:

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

**Non-functional (in priority order).** The order matters because it tells the interviewer which trade-offs you will make when they conflict:
1. **Correctness comes first.** An order must go to exactly one partner, a partner must not be handed two orders at once, and the user must not be charged twice. These touch money, so we will pay for them with locks and conditional updates even when it costs latency.
2. **Latency on the read paths.** Search must feel instant (p99 < 300 ms) or the user bounces, and the partner's location must reach the user in under 2 sec or the live map feels broken.
3. **Availability on browse.** Search and menu must stay up at 99.99% even at the lunch peak — a user who cannot even see restaurants is a lost order.
4. **Scale:** 20M orders/day, 500K partners, ~10 searches per order.

**CAP choice:** order, payment and assignment choose **consistency** — a wrong assignment or a double charge costs money and trust, so we would rather fail a request than corrupt state. Search, menu and tracking choose **availability** — a restaurant list that is 1–2 min stale, or a partner dot that is 5 sec behind, is completely fine and keeps the app usable under load.

## Step 3: Estimation (only what changes the design)

Only compute a number until it forces a decision. For this problem every flow has a different load, and that difference is the whole point:

- **Orders are the small number — SQL can own them.** 20M orders/day is only ~230/sec on average; even at a 3x lunch peak that is ~**700 orders/sec**. That is comfortably inside a city-sharded SQL database, which is why we can afford full ACID on the order path — it is simply not a throughput problem.
- **Order events are modest, but they have multiple readers.** Each order goes through ~6 status changes, so peak is ~**4K events/sec** — again tiny. The reason this still pushes us to Kafka is not volume, it is that three independent consumers (assignment, notification, analytics) need the same stream plus replay.
- **Search is read-heavy and latency-bound.** ~200M searches/day ≈ 2.3K/sec average, peaking near **7K QPS**. At that rate we cannot hit Elasticsearch for every query within 300 ms, so most reads must land on a geohash cache.
- **Location is the firehose — it dictates the architecture.** 500K partners each pinging every 5 sec is **100K writes/sec**, roughly 100x the order flow. No relational DB survives that write rate on an indexed lat/lng, so this data has to live in Redis GEO and never touch Postgres.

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
POST /partners/location {lat, lng}                      → 204 (every 5 sec)
WS   /orders/{orderId}/track                            → live location + ETA push
```

## Step 6: High-level design

Build the simplest thing first, then let each requirement knock it over. That shows the interviewer you add a component only when a real number demands it.

**v1 — the strawman.** Both apps talk to one monolith backed by Postgres + PostGIS; restaurants, orders and partner locations all live in that one database, and the user's app polls for the partner's position. This genuinely works for a small city, and saying so is a plus. Now break it, one requirement at a time:

1. **7K QPS of fuzzy dish search breaks PostGIS.** Users search "biriyani" with typos, filtered by cuisine and open-now, ranked by rating — PostGIS does geo well but text poorly, and it can't serve 7K QPS in 300 ms. → Put restaurants in **Elasticsearch** (geo + typo-tolerant text + filters in one query), kept in sync from Postgres via CDC, and front it with a **Redis search cache** keyed by `geohash6 + filters` so repeat queries never even reach ES.
2. **100K location writes/sec melt the DB.** 500K partners pinging every 5 sec is 100x the order traffic; an indexed lat/lng column can't take it. → Move live positions to **Redis GEO** behind a **Location Service**, and push them to users over a **Tracking WS Gateway** instead of having lakhs of apps poll.
3. **Assignment can't run inline on the order request.** Finding a partner means 30-second offers and retries — you cannot hold the user's HTTP request open for that. → Emit an order event to **Kafka** and let an async **Assignment Service** consume it, query **Redis GEO** for nearby partners, and run the offer loop off the critical path. Kafka also feeds the **Notification Service** and analytics from the same log.
4. **The order + payment still need strict correctness.** → Keep them in **Postgres** (the order state machine and charge are ACID, sharded by city), and publish the order events via the outbox pattern so the DB write and the Kafka event are atomic.

That reasoning produces this architecture:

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

**Walk one order through it:**
1. **Search (read).** The user app hits the Gateway, which routes to the Search Service. It checks the **Redis search cache** first (key `geohash6 + filters`, 1–2 min TTL); a hit returns in milliseconds. On a miss it queries **Elasticsearch** (geo + dish text + filters in one query), caches the result, and returns. Most of the 7K QPS is absorbed by the cache, so ES only sees the long tail.
2. **Order (write).** The user pays, and the Order Service writes the order row to **Postgres** as the start of the state machine (ACID), charges through the Payment Gateway, and — via the outbox — emits an `OrderAccepted` event to **Kafka**. The user gets a response immediately; assignment has not happened yet.
3. **Assignment (async).** The Assignment Service consumes that Kafka event, asks **Redis GEO** for nearby available partners, and runs the 30-second offer/retry loop entirely off the user's request path. On a match it does a conditional update of the order in Postgres.
4. **Tracking (push).** From pickup onward the partner app streams its position; the Location Service updates **Redis GEO** and pushes each update to the user through the **Tracking WS Gateway**, so the map moves live with no polling.
5. **Notifications (async).** The Notification Service consumes the same Kafka order events to fire "order accepted", "partner assigned", "picked up" pushes — decoupled from the order path.

**What lives where, and why:**
- **Elasticsearch** — the restaurant/dish index. Search needs geo *and* typo-tolerant text *and* filters in a single query; PostGIS can do the geo part but not the text, so ES earns its place. It is a read copy, kept fresh from Postgres by CDC.
- **Redis search cache** — results keyed by `geohash6 + filters` with a 1–2 min TTL. The same few queries repeat constantly in a dense area, so caching them cuts the ES load by an order of magnitude and keeps p99 under 300 ms.
- **Postgres orders** — the source of truth for the order state machine and payment, where ACID actually matters. Sharded by city because an order never crosses a city, which keeps each shard small and the peak well within a single node.
- **Redis GEO partners** — live partner positions for nearest-partner lookups. This is the only store that can take 100K writes/sec plus fast `GEOSEARCH`; the data is ephemeral, so in-memory is the right trade.
- **Kafka order events** — the durable lifecycle log that decouples the order path from assignment, notifications and analytics (three consumers) and gives replay if a consumer falls behind or needs to be rebuilt. (*Honest note:* with a single consumer, an outbox + SQS would be simpler — Kafka earns it here because of the multiple consumers and replay.)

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

**Why not one Postgres for everything?** Because the four access patterns genuinely pull apart. The order flow needs ACID transactions and strict state transitions — exactly Postgres's strength — but it is only ~700/sec, so throughput is a non-issue there. Location is the opposite: 100K writes/sec of throwaway coordinates would thrash any relational index, so it lives in Redis GEO where the data is in-memory and ephemeral. Search needs fuzzy text + geo ranking that Postgres does badly, so it goes to a dedicated ES read copy fed by CDC — with Postgres staying the source of truth. And the per-order location trail is sampled every 30 sec into a Redis list and flushed to S3 on `DELIVERED`; it is only ever read per order, so it needs neither Cassandra nor a DB at all.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 How do you find nearby restaurants?
**Requirement it serves:** search p99 < 300 ms at 7K QPS, 99.99% available.
The naive "scan every restaurant and compute distance" dies instantly at this scale, so we index by location. A **geohash** at precision 6 (≈ 1.2 km cells) turns a radius query into a prefix lookup: fetch the user's cell plus its 8 neighbours, then filter by exact distance so a restaurant just across a cell boundary isn't missed. In practice Elasticsearch does all of it in one query — `geo_point` + `geo_distance` + `is_open` + cuisine — and we cache that result in Redis for 1–2 min, because in a dense area the same query repeats thousands of times. Delivery radius varies per restaurant, so the final "can they actually deliver here" is a serviceable-polygon check, not just a circle.
*Trade-off:* `is_open` and the menu can be 1–2 min stale from the cache, so we do a final authoritative check against Postgres at order time rather than trusting the search copy.

### 9.2 Order state machine
**Requirement it serves:** no invalid or duplicate transitions on the money path.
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
An order moves through a fixed lifecycle, and two things must never happen: a jump to an illegal state (e.g. `DELIVERED` before `PICKED_UP`), and the same transition applied twice on a retry. Both are solved by making every transition a **conditional update** that encodes the precondition in the `WHERE` clause: `UPDATE orders SET status='PICKED_UP' WHERE id=? AND status='PARTNER_ASSIGNED'`. If it affects 0 rows, the transition was invalid or already applied — so the database itself is the guard, and no application-level lock is needed. Every successful transition also writes an `order_events` row and emits a Kafka event, published via the **outbox** so the state change and the event are atomic.
*Trade-off:* those events are slightly late and at-least-once, so downstream consumers must dedup on `(order_id, status)` to avoid double-processing a transition.

### 9.3 Partner assignment: one partner must not get two orders
**Requirement it serves:** no double assignment — the correctness guarantee that costs the most money if it breaks.
This is the heart of the problem: two assignment workers, processing two orders at the same instant, can both pick the same nearest partner. We fix it in two layers. First, the Assignment Service runs `GEOSEARCH` for `AVAILABLE` partners within 3 km and scores them on distance, rating and current load. Before offering to the top candidate it takes a short-lived Redis lock, `SET lock:partner:p7 order1 NX PX 30000` — only the worker that wins the `NX` gets to offer, and the 30-second `PX` means a partner who never responds frees up automatically for the next order. The lock is just an optimisation to avoid wasted offers, though; the **real guarantee is the database**: `UPDATE orders SET partner_id=p7 WHERE id=order1 AND partner_id IS NULL`, so even if two workers somehow raced past the lock, only one update succeeds. Once assigned, the partner flips to `BUSY` and drops out of the next `GEOSEARCH`.
*Trade-off:* offering to one partner at a time costs up to 30 sec per decline, which hurts at peak. Offering to the top 2 in parallel is faster but adds the complexity of cancelling the loser's offer, so we start simple.

### 9.4 Live tracking and ETA
**Requirement it serves:** the partner's dot reaches the user in < 2 sec, under 100K location writes/sec.
Polling can't give both freshness and scale here — lakhs of users polling every few seconds would hammer the backend — so tracking is push-based. The partner app sends its position every 5 sec to the Location Service, which does a Redis `GEOADD` (for assignment lookups) and publishes to a pub/sub channel `order:{id}`. The user's WS Gateway is subscribed to exactly that channel, so each update is pushed straight to the open WebSocket in well under a second. The **ETA** is computed from three parts — prep time from the restaurant's history, partner-to-restaurant travel, and restaurant-to-user travel (maps API, live traffic) — recalculated on every update and smoothed on the client so the number doesn't jump around.
*Trade-off:* pub/sub is fire-and-forget, so a dropped update isn't retried — but the next ping arrives in 5 sec, so the map self-corrects and the user never notices.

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
