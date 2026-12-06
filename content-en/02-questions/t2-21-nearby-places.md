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

**In one line:** given a user's location, find businesses near them ("coffee shops within 2km"), ranked by distance and rating. The whole interview turns on one asymmetry: **the business data barely changes, but searches are enormous and read-heavy (~1000:1)** — so the design is really "how do I make a geospatial read path absurdly fast and cheap, and push every update off the hot path."

**What the interviewer is really testing:** can you pick and justify a geospatial index (geohash vs quadtree), handle the cell-boundary and sparse-area problems, make the read path lean on in-memory indexes and caches, and recognise that because data is static you can batch-build the index instead of streaming updates in real time.

---

## Step 1: Clarify with the interviewer (3–5 min)

The make-or-break clarification here is how static the data is and whether this is Yelp-style (fixed businesses) or Uber-style (moving cars) — they need completely different indexes. Each answer below changes the architecture, so ask before you draw:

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

**Non-functional — in priority order.** This order reflects the read-heavy, static-data nature of the problem, so state it deliberately:
1. **Availability first.** Search must be 99.99% up; serving a slightly stale index is fine, returning an error is not. Because the data is static, "serve the old copy" is a free, correct fallback — which is why availability outranks freshness.
2. **Latency.** Search p99 < 200ms end-to-end, with the index lookup itself < 10ms. This is the budget that forces the index into memory rather than a DB geo-query.
3. **Scale.** 100M DAU, peak ~20K search QPS, and a search:write ratio around 1000:1 — the ratio that tells you to optimise reads ruthlessly and treat writes as cheap.
4. **Freshness.** A new or updated business appearing within 24 hours is fine, ratings within ~10 min. These loose bounds are a gift: they let you batch-build the index nightly instead of streaming CDC.
5. **Durability.** An acked review is never lost — the one place correctness matters more than speed, so it lands on the Postgres primary.

**CAP choice:** search is **AP** — if the freshest index is unavailable, serve the last good one rather than failing, which is safe precisely because businesses are static. Review writes go to the Postgres primary as **consistent** operations (a unique constraint enforces one review per user per business).

## Step 3: Estimation — only the numbers that change the design

Don't estimate for its own sake. Compute a number only until it forces a decision, then move on.

- **The search volume rules out a DB geo-query on the hot path.** 100M DAU × ~5 searches = 500M/day ≈ **~6K QPS average, ~20K QPS at peak**. Twenty thousand 2D geo range queries per second would blow a relational DB's p99 — so the search path can't touch the DB.
- **The whole geo index fits in RAM — this is the key realisation.** 200M businesses × ~1KB of full detail is **~200GB**, but the *index* needs only `(id, lat, long, geohash)` ≈ 200M × ~30B = **~6GB**. That fits in one machine's memory, which means you don't shard the index at all — you replicate it, and every search is an in-memory lookup under 10ms.
- **Writes are tiny, so no queue or sharding is justified.** ~100K business updates/day is **~1 QPS**; reviews at ~1M/day is **~12 writes/sec** (~1KB each, ~0.4TB/year). A single Postgres primary handles that comfortably — bringing in Kafka or sharding here would be solving a problem you don't have.
- **Detail hydration is the real read-fan-out, so it needs a cache.** Returning the top 20 per search is 20K × 20 = **~400K detail lookups/sec** at peak. That must come from a Redis business cache, not the DB.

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
  BUSINESS ||--o{ REVIEW : has
  USER ||--o{ REVIEW : writes
  BUSINESS ||--|| GEOINDEX_ENTRY : indexes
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

The clearest way to design this live is to build the simplest thing that works, then let each number knock it over.

**v1 — the strawman.** One Business Service backed by Postgres (PostGIS or a geohash column) serves search, detail, and reviews from the same DB. This genuinely works at low traffic and is the right starting point. Now break it, one number at a time:

1. **20K QPS of 2D geo range queries breaks the DB's p99.** → Lift the search out of the DB entirely: a stateless **Location Search Service** that holds the ~6GB geo index **in memory** and answers lookups in < 10ms, scaled by adding read replicas.
2. **400K detail lookups/sec would hammer Postgres.** → Put a **Redis business cache** (`biz:{id}`) in front; hot businesses are served almost entirely from cache.
3. **Reviews are only ~12 writes/sec, so don't over-build.** → They stay on **Postgres** as the source of truth; no queue, no sharding.
4. **But an in-memory index needs to be built and reloaded somehow.** → Since freshness is 24h, an **Index Builder** scans a read replica nightly and writes an **S3 snapshot**; search nodes load it on start and nightly, so a new node is ready in seconds without scanning the DB.

That reasoning produces this architecture:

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

**Walk one request through it:**
1. **Nearby search (read).** Mobile app → API Gateway → Location Search Service. It computes the geohash cells for the query, does an in-memory lookup to get candidate business IDs, filters by exact distance and ranks — all < 10ms — then batch-gets the top ~20 details from the Business Service.
2. **Detail hydrate (read).** The Business Service checks the Redis cache first (`biz:{id}`); on a miss it reads a Postgres replica and populates the cache. At a ~100% hit rate on popular places, almost none of the 400K/sec reaches the DB.
3. **Review (write).** A new review is written to the Postgres primary — the source of truth, and the one path where we want strong consistency (the unique constraint stops double reviews). It's only ~12 writes/sec, so no special machinery.
4. **Rating rollup (background).** A Rating Job runs every 10 min on cron, recomputes `avg_rating` + `review_count` from new reviews, and updates Postgres — keeping the write path contention-free instead of updating the aggregate in the review transaction.
5. **Index build (background).** The Index Builder scans a read replica nightly, builds the geo index, and writes an S3 snapshot; search nodes load it on start and nightly. A newly added business therefore appears at the next build — which the 24h freshness NFR allows.

**What lives where, and why:**
- **Location Search Service (in-memory index)** — holds the full ~6GB index in every node's RAM, so a search is a memory lookup under 10ms and scales by cloning replicas. We deliberately *don't* add a Redis "cell cache": the index is already in memory, so a cache would just add a network hop.
- **Business Service + Postgres** — the source of truth for businesses, reviews, ratings. One relational DB is plenty here; a separate sharded Review Service only earns its place at many TB or a separate owning team.
- **Redis business cache** — serves the ~400K/sec detail lookups that search fan-out generates, keyed `biz:{id}`, so the DB never feels that read storm.
- **Index Builder (nightly) + S3 snapshot** — because freshness is 24h, batch beats streaming; the snapshot also means a new search node is ready in seconds by loading one file instead of scanning 200M rows.
- **Rating Job (cron, 10 min)** — recomputes aggregates off the hot path; a cron plus a `created_at` index is enough at ~12 reviews/sec, and it's idempotent so a missed run just catches up next time.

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

List the access patterns first. Businesses are small, relational, read in bulk for detail; reviews need a uniqueness constraint and are read per-business and scanned by the Rating Job; the geo index is derived data rebuilt from businesses. That mix — joins, constraints, modest volume — is exactly Postgres's sweet spot.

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

**Why one Postgres for the stores, and not Cassandra or ES?** The write volume is tiny (~13 writes/sec total) and we actively *want* the things Postgres gives for free: a `UNIQUE(business_id, user_id)` constraint to stop double reviews, joins between a business and its reviews, and easy read replicas for the detail path. Cassandra would make the uniqueness check awkward (LWT) and buy us scale we don't need for years. PostGIS *could* serve the geo query, but we deliberately keep the search path off the DB entirely — the in-memory geohash index is both faster and cheaper than any per-request DB geo-query, and it isolates the 20K QPS search load from the 13 writes/sec that must stay durable. Elasticsearch only becomes worth it if the requirement grows to free-text + geo ("biryani near me").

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
