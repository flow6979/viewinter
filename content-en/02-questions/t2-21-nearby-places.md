---
title: Design Yelp / Nearby Places (Proximity Service)
order: 21
tier: 2
time: 18
patterns: [Geospatial index, Read-heavy caching, Ranking]
topics: [13-geospatial, 05-caching, 04-sharding-consistent-hashing, 14-search-indexing, 03-indexing-replication]
askedAt: [Google, Amazon, Uber, Swiggy, Zomato]
---

# Design Yelp / Nearby Places (Proximity Service)

**In one line:** given a user's location, find businesses near them ("coffee shops within 2km"), ranked by distance and rating. One asymmetry drives it: **business data barely changes, but searches are enormous and read-heavy (~1000:1)** — so the design is "make a geospatial read path absurdly fast and cheap, and push every update off the hot path."

**What's being tested:** picking and justifying a geospatial index (geohash vs quadtree), handling cell-boundary and sparse-area problems, leaning the read path on in-memory indexes + caches, and seeing that static data lets you batch-build the index instead of streaming updates.

---

## Step 1: Clarify with the interviewer (3–5 min)

The make-or-break clarification: how static the data is, and Yelp-style (fixed businesses) vs Uber-style (moving cars) — they need completely different indexes. Each answer changes the architecture:

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Core: location + radius search and a detail page?" | Yes | Two main APIs: search, detail |
| "How often do owners update? Must it show instantly?" | Rarely, next day is fine | Geo index rebuilt in batch |
| "Radius? Filters?" | 0.5–20 km, category/open now/rating | Geo index + filter |
| "Scale?" | 200M businesses, 100M DAU | Read-heavy, cache + replicas |
| "Reviews, photos?" | Reviews yes, photos basic | Reviews in a separate Postgres table, photos on S3 |
| "Moving objects (like Uber)?" | No, businesses are static | Static index, no frequent updates |

> **Say:** "Businesses are static and reads are huge: read-optimized geo index, heavy caching, async/batch updates."

## Step 2: Requirements

**Functional**
1. Nearby search by lat/long + radius + filters
2. Business detail page (info, rating, reviews)
3. Post a review and rating
4. Owners add/update a listing

**Out of scope:** moving objects (Uber), photo pipeline, personalization, booking/ordering.

**Non-functional** (this order reflects the read-heavy, static-data nature):
- **Availability first** — search 99.99% up; a slightly stale index is fine, an error is not. Static data makes "serve the old copy" a free, correct fallback → availability outranks freshness.
- **Latency** — search p99 < 200ms end-to-end, index lookup < 10ms → forces the index into memory, not a DB geo-query.
- **Scale** — 100M DAU, peak ~20K search QPS, search:write ~1000:1 → optimise reads ruthlessly, treat writes as cheap.
- **Freshness** — new/updated business within 24h, ratings ~10 min. Loose bounds are a gift → batch-build the index nightly instead of streaming CDC.
- **Durability** — an acked review is never lost; the one place correctness beats speed → Postgres primary.

**CAP:** search is **AP** — if the freshest index is unavailable, serve the last good one (safe because businesses are static). Review writes go to the Postgres primary as **consistent** ops (unique constraint = one review per user per business).

## Step 3: Estimation — only the numbers that change the design

- **Search volume rules out a DB geo-query on the hot path.** 100M DAU × ~5 = 500M/day ≈ **~6K QPS avg, ~20K peak**; 20K 2D geo range queries/sec blow a relational DB's p99 → the search path can't touch the DB.
- **The whole geo index fits in RAM — the key realisation.** 200M × ~1KB full detail = **~200GB**, but the *index* needs only `(id, lat, long, geohash)` ≈ 200M × ~30B = **~6GB** → don't shard the index, replicate it; every search is an in-memory lookup < 10ms.
- **Writes are tiny → no queue or sharding.** ~100K updates/day = **~1 QPS**; ~1M reviews/day = **~12 writes/sec** (~1KB each, ~0.4TB/year) → one Postgres primary; Kafka/sharding here solves a problem you don't have.
- **Detail hydration is the real read-fan-out → cache.** Top 20/search = 20K × 20 = **~400K detail lookups/sec** peak → Redis business cache, not the DB.

> **Say:** "The index is only ~6GB so it lives in memory and I just replicate it — nothing is sharded. The only cache I add is for the ~400K/sec detail lookups."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Business | id, name, category, lat, long, geohash, address, hours, avg_rating, review_count |
| Review | id, business_id, user_id, rating, text, created_at |
| User | id, name |
| GeoIndex entry | geohash, business_id (derived data) |

```mermaid
erDiagram
  BUSINESS {
    string id PK
    string name
    string geohash
  }
  REVIEW {
    string id PK
    string business_id FK
    string user_id FK
    int rating
  }
  USER {
    string id PK
    string name
  }
  GEOINDEX_ENTRY {
    string geohash PK
    string business_id FK
  }
  BUSINESS ||--o{ REVIEW : "has (business_id)"
  USER ||--o{ REVIEW : "writes (user_id)"
  BUSINESS ||--|| GEOINDEX_ENTRY : "indexes (business_id)"
```

## Step 5: APIs

```http
GET  /search?lat=18.52&lng=73.85&radius=2000&category=cafe&openNow=true&cursor=...
     → [{businessId, name, distance, rating}], nextCursor
GET  /businesses/{id}                      → details
POST /businesses        {name, lat, lng, ...}   (owner)
PUT  /businesses/{id}   {...}
POST /businesses/{id}/reviews {rating, text}
GET  /businesses/{id}/reviews?cursor=...
```

## Step 6: High-level design

Start simple, then let each number break it:

- **v1:** one Business Service on Postgres (PostGIS or a geohash column) serves search, detail, and reviews from one DB. Fine at low traffic.
- **20K QPS of 2D geo range queries breaks the DB's p99** → lift search out of the DB: a stateless **Location Search Service** holding the ~6GB geo index **in memory**, lookups < 10ms, scaled by read replicas.
- **400K detail lookups/sec would hammer Postgres** → a **Redis business cache** (`biz:{id}`) in front; hot businesses served almost entirely from cache.
- **Reviews are only ~12 writes/sec → don't over-build** → stay on **Postgres** as source of truth; no queue, no sharding.
- **The in-memory index must be built + reloaded** → freshness is 24h, so an **Index Builder** scans a read replica nightly and writes an **S3 snapshot**; search nodes load it on start + nightly, so a new node is ready in seconds without scanning the DB.

That produces this architecture:

```mermaid
flowchart LR
  C["Mobile app"] --> G["API Gateway"]
  G --> LS["Location Search Service - geo index in memory"]
  G --> BS["Business Service - details + reviews"]
  LS -- "batch get top 20" --> BS
  BS --> BC[("Redis business cache")]
  BS --> DB[("Postgres primary + read replicas")]
  RJ["Rating Job - every 10 min"] --> DB
  IB["Index Builder - nightly"] -- "read replica" --> DB
  IB --> S3[("Index snapshot - S3")]
  S3 -- "load on start and nightly" --> LS
```

Mapped to requirements: FR1 (nearby search) → Search Service + snapshot; FR2 (detail page) → Business Service + Redis + Postgres; FR3 (post a review) → Business Service + Postgres + Rating Job; FR4 (owner add/update) → Business Service + Postgres, reaching the index at the next nightly build.

**Flow:** Mobile app → API Gateway → Location Search Service computes the query's geohash cells, does an in-memory lookup for candidate IDs, filters by exact distance + ranks (all < 10ms), then batch-gets the top ~20 details from the Business Service. The Business Service checks Redis first (`biz:{id}`); on a miss it reads a Postgres replica and populates the cache (at ~100% hit rate on popular places, almost none of the 400K/sec reaches the DB). A review writes to the Postgres primary — source of truth, the one path we want strong consistency (unique constraint stops double reviews), only ~12 writes/sec. In the background, a Rating Job runs every 10 min on cron, recomputing `avg_rating` + `review_count` and updating Postgres (keeps the write path contention-free); the Index Builder scans a read replica nightly, builds the geo index, writes an S3 snapshot that search nodes load on start + nightly — so a new business appears at the next build (24h freshness allows it).

**What lives where:** **Location Search Service (in-memory index)** = full ~6GB index in every node's RAM → search is a memory lookup < 10ms, scales by cloning replicas; we deliberately *skip* a Redis "cell cache" (index already in memory, cache would just add a hop). **Business Service + Postgres** = source of truth for businesses/reviews/ratings; one relational DB is plenty (a sharded Review Service earns its place only at many TB or a separate team). **Redis business cache** = serves the ~400K/sec detail lookups from search fan-out, keyed `biz:{id}`, so the DB never feels the read storm. **Index Builder (nightly) + S3 snapshot** = freshness is 24h so batch beats streaming; the snapshot means a new search node is ready in seconds by loading one file, not scanning 200M rows. **Rating Job (cron, 10 min)** = recomputes aggregates off the hot path; cron + a `created_at` index suffices at ~12 reviews/sec, idempotent so a missed run catches up.

## Step 7: Main flow: nearby search

```mermaid
sequenceDiagram
  participant U as User
  participant LS as Search Service
  participant BS as Business Service
  participant R as Redis
  participant DB as Postgres replica
  U->>LS: search lat lng radius 2km cafe
  LS->>LS: geohash precision 6, center cell plus 8 neighbours
  LS->>LS: in-memory lookup, candidate ids with lat lng
  LS->>LS: exact distance filter, rank
  LS->>BS: batch get top 20 details
  BS->>R: mget 20 ids
  R-->>BS: 18 hits
  BS->>DB: 2 misses
  BS-->>LS: name rating hours
  LS-->>U: top 20 results
```

## Step 8: Data model & DB choice

Access patterns: businesses are small, relational, read in bulk for detail; reviews need a uniqueness constraint, read per-business + scanned by the Rating Job; the geo index is derived data rebuilt from businesses. That mix — joins, constraints, modest volume — is Postgres's sweet spot.

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Businesses | ~200GB, read in bulk by id, updated ~1/sec | **Postgres** (+ Redis cache, + derived in-memory index) | relational detail; the hot reads go to Redis and the geo lookups to the in-memory index |
| Reviews | ~12 writes/sec, unique per (business, user), read per business | **Postgres** | needs the unique constraint and `(business_id, created_at)` + `(created_at)` indexes for the page and the Rating Job |
| Geo index | derived from businesses, read on every search | **In-memory (per search node) + S3 snapshot** | ~6GB fits in RAM; rebuilt nightly, never queried on the DB |

```sql
businesses(id PK, name, category, lat, lng, geohash, hours JSONB, avg_rating, review_count, updated_at)
INDEX (geohash)   -- prefix search: geohash LIKE 'tek5%'

reviews(id, business_id, user_id, rating, text, created_at)
UNIQUE(business_id, user_id)   -- one review per user per business
INDEX (business_id, created_at), INDEX (created_at)   -- detail page + Rating Job
```

**Why one Postgres, not Cassandra or ES?** Write volume is tiny (~13 writes/sec total) and we *want* what Postgres gives free: a `UNIQUE(business_id, user_id)` constraint against double reviews, joins between a business and its reviews, and easy read replicas for detail. Cassandra makes the uniqueness check awkward (LWT) and buys scale we don't need for years. PostGIS *could* serve the geo query, but we keep the search path off the DB entirely — the in-memory geohash index is faster and cheaper than any per-request DB geo-query, and isolates the 20K QPS search load from the 13 writes/sec that must stay durable. Elasticsearch is only worth it if the requirement grows to free-text + geo ("biryani near me").

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Geohash vs Quadtree
**NFR: search p99 < 200ms at 20K QPS.**

- **Geohash:** world as a grid, each cell a string. Same prefix = close. Precision 6 ≈ 1.2km × 0.6km, 5 ≈ 5km × 5km.
- **Quadtree:** split the map into 4 until each node has ≤ 100 businesses. Dense Mumbai → small cells, empty Rajasthan → big.

| | Geohash | Quadtree (in-memory) |
|---|---|---|
| Implementation | Simple: string column + index | Build a tree, custom code |
| Density | Fixed cell, thousands in dense areas | Adaptive, ~100 per leaf |
| Updates | Easy, row update | Rebuild/rebalance, tricky |
| Storage | Directly in Redis/DB | Each server's memory, built at startup |
| Cache key | Cell string is a natural key | Node id, less clean |

**Choice:** geohash. Quadtree when density is very uneven + "k nearest" is needed. Both valid; stating the trade-off matters.

### 9.2 Boundary problem and radius expansion
**NFR: correctness (do not miss a nearby business) + latency.**

- User at a cell edge → business may be in the neighbour cell → query **center + 8 neighbours**.
- Radius → precision: 500m → 7, 2km → 6, 20km → 5.
- Too few results (3 cafes within 2km in a village) → **expand radius**: lower precision by one and re-query, until min results (like 20) or max radius.
- Cells are rectangles → finally filter by **exact haversine distance**.

**Trade-off:** 9 cells + expansion scan extra candidates, but nothing at the edge is missed.

### 9.3 Ranking: distance + rating
**NFR: latency (rank only ~500 candidates, in memory).**

- Score: `score = w1 × (1 - distance/radius) + w2 × (avg_rating/5) + w3 × log(review_count)`.
- Filters (category, open now) first, then rank. Top 20, cursor pagination.
- Personalization later via an ML ranker (just mention it).

**Trade-off:** a weighted score is explainable and fast, but not personalized.

### 9.4 Caching and sharding
**NFR: 400K detail lookups/sec + 99.99% availability.**

- Precompute top-K per category in-process for popular cells (CP, Koramangala).
- **Detail cache:** `biz:{id}` TTL 1 hour + invalidate on owner update; detail page + search enrichment.
- **Sharding:** small index → replicate, do not shard. If forced, shard by **region/geohash prefix**, but hot cities skew. Shard reviews by `business_id` when they grow.

## Step 10: Decision table (what we chose, why, what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Geohash index** | Simple, prefix query, cell = key | **Quadtree:** complex build/update. **Plain lat/lng index:** slow 2D range. Sacrifice: more candidates in dense cells |
| **Full geo index in memory + replicas** | ~6GB, < 10ms, linear read scale | **PostGIS per search:** p99 breaks at 20K QPS. **Sharding:** cross-shard queries. Sacrifice: 6GB RAM/node, nightly reload |
| **Redis business cache** | ~400K lookups/sec, ~100% hit on popular | **Read replicas:** many replicas, higher latency. Sacrifice: stale up to TTL |
| **Nightly index build + S3 snapshot** | Freshness 24 hours, ~1 update/sec | **CDC + Kafka:** real-time nobody asked for. Sacrifice: new business shows next day |
| **Rating Job (cron) for avg_rating** | ~12 reviews/sec, idempotent recompute | **Kafka + aggregator:** no replay needed. **Same-txn update:** row contention. Sacrifice: rating ~10 min late |
| **One Postgres (primary + replicas)** | 200GB + ~0.4TB/year, joins, unique constraint | **Cassandra / sharded reviews:** only ops cost. Sacrifice: plan sharding in a few years |
| **No Elasticsearch (for now)** | In-memory geohash cheaper, faster | **ES:** when text + geo ("biryani near me") is needed. Sacrifice: no free-text search |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Redis down | Lookups hit the DB | Replica failover; meanwhile read replicas + short timeouts, or enrich only top 10 |
| Search node crash | Some requests fail | Stateless, LB uses another replica; new node loads S3 snapshot |
| Bad nightly index | Wrong/empty results | Canary node first, count check, keep old snapshot for rollback |
| Dense cell (Mumbai station) | Thousands of candidates | Higher precision / quadtree split, top-K pre-sorted per cell |
| Stale index | New business missing | Acceptable; owner told "live within 24 hours" |
| Rating Job fails | Old rating | Retry; idempotent, next run catches up |
| Fake review spike | Rating manipulation | Per-user rate limit, spam ML, more weight to verified visits |

## Step 12: How to make it better (say this yourself at the end)

> "If I had more time, I would improve these:"
- **Pre-computed top-K per cell per category:** near O(1) search for popular cells
- **Personalized ranking:** ML ranker on user history + time of day (breakfast in the morning)
- **Multi-region:** index per region, serve from the nearest
- **Hybrid geohash + quadtree:** adaptive split in dense cities
- **Elasticsearch:** text + geo ("veg thali under 200 near me")

## Step 13: Likely follow-up questions

- "New restaurant must show instantly?" → incremental updates to search nodes via CDC (Debezium). Today's NFR is 24 hours, so nightly is enough
- "Why no Kafka?" → ~12 reviews/sec, ~1 update/sec; cron + nightly build suffice. Add it for many consumers or real-time freshness
- "Moving drivers like Uber?" → Redis GEO updated every 4 sec; this static design will not work
- **Senior signal:** raise it yourself that the risks are density skew (thousands of candidates in one Mumbai cell → ranking p99 rises, use adaptive split or precomputed top-K) and the nightly index rollout (a bad snapshot loaded on every node at once = all search down, so canary + rollback)

## 2-minute recap (read this before the interview)

> Read-heavy (1000:1). ~6GB geo index in memory, replicated. Geohash: precision from radius, center + 8 neighbours, haversine filter; few results → expand. Rank = distance + rating + review count. ~400K detail lookups/sec → Redis. One Postgres (reviews ~12 writes/sec). Nightly index → S3 snapshot (no CDC/Kafka). Rating cron 10 min. Quadtree: better for uneven density, complex.

## Checklist

- [ ] I can draw the geohash vs quadtree comparison table without looking
- [ ] I can explain the boundary problem and the 8 neighbour cells fix
- [ ] I can explain radius expansion and how to choose precision
- [ ] I can estimate that the geo index fits in memory
- [ ] I can tell the distance + rating ranking formula
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can say 3 trade-offs from the decision table without looking
