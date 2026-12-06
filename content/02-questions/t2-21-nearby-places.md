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

**Ek line me:** user ki location se uske paas businesses dhoondhna ("mere 2km me coffee shops"), distance aur rating se rank. Poora interview ek asymmetry pe ghoomta hai: **business data bahut kam badalta hai, par searches bahut zyada aur read-heavy (~1000:1) hain** — to design asal me ye hai ki "ek geospatial read path ko behad fast aur sasta kaise banaun, aur har update ko hot path se kaise hataun."

**Interviewer asal me kya dekhta hai:** kya tum ek geospatial index chun aur defend kar sakte ho (geohash vs quadtree), cell-boundary aur sparse-area problems sambhal sakte ho, read path ko in-memory indexes aur caches pe tika sakte ho, aur pehchan sakte ho ki data static hai isliye index ko batch-build kar sakte ho, real time me updates stream karne ke bajaye.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

Yahan sabse important clarification ye hai ki data kitna static hai aur ye Yelp-style (fixed businesses) hai ya Uber-style (moving cars) — dono ko bilkul alag indexes chahiye. Neeche har jawab architecture badalta hai, isliye draw karne se pehle poochho:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Core: location + radius search aur detail page?" | Haan | Do main APIs: search, detail |
| "Owners kitni baar update karte hain? Turant dikhe?" | Kam, next day chalega | Geo index batch rebuild |
| "Radius? Filters?" | 0.5–20 km, category/open now/rating | Geo index + filter |
| "Scale?" | 200M businesses, 100M DAU | Read-heavy, cache + replicas |
| "Reviews, photos?" | Reviews haan, photos basic | Reviews Postgres me alag table, photos S3 |
| "Moving objects (Uber jaisa)?" | Nahi, businesses static | Static index, frequent updates nahi |

> **Bolo:** "Businesses static, reads bahut zyada: geo index read-optimized, heavy cache, updates async/batch."

## Step 2: Requirements

**Functional**
1. Lat/long + radius + filters se nearby search
2. Business detail page (info, rating, reviews)
3. Review aur rating dena
4. Owners listing add/update karein

**Out of scope:** moving objects (Uber), photo pipeline, personalization, booking/ordering.

**Non-functional — priority order me.** Ye order problem ki read-heavy, static-data nature dikhata hai, isliye soch-samajh ke bolo:
1. **Availability pehle.** Search 99.99% up ho; thoda stale index serve karna theek, error dena nahi. Data static hai isliye "purani copy serve karo" ek muft, sahi fallback hai — isiliye availability freshness se upar hai.
2. **Latency.** Search p99 < 200ms end-to-end, index lookup khud < 10ms. Yahi budget index ko memory me force karta hai, DB geo-query ke bajaye.
3. **Scale.** 100M DAU, peak ~20K search QPS, aur search:write ratio ~1000:1 — wo ratio jo kehta hai reads ko ruthlessly optimize karo aur writes ko sasta maano.
4. **Freshness.** Naya/updated business 24 ghante me dikhe, ratings ~10 min me. Ye dheele bounds tohfa hain: ye index ko nightly batch-build karne dete hain, CDC stream karne ke bajaye.
5. **Durability.** Acked review kabhi lose na ho — ek jagah jahan correctness speed se zyada maayne rakhti hai, isliye wo Postgres primary pe jaati hai.

**CAP choice:** search **AP** hai — freshest index na mile to last good serve karo, fail nahi, jo safe hai kyunki businesses static hain. Review writes Postgres primary pe **consistent** operations hain (unique constraint ek user ek business pe ek review enforce karta hai).

## Step 3: Estimation — sirf woh numbers jo design badlein

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Search volume hot path pe DB geo-query ko rule out karta hai.** 100M DAU × ~5 search = 500M/day ≈ **~6K QPS average, ~20K QPS peak**. Bees hazaar 2D geo range queries/sec ek relational DB ka p99 uda dega — isliye search path DB ko chhu hi nahi sakta.
- **Poora geo index RAM me fit hota hai — yahi key realisation hai.** 200M businesses × ~1KB full detail = **~200GB**, par *index* ko sirf `(id, lat, long, geohash)` ≈ 200M × ~30B = **~6GB** chahiye. Wo ek machine ki memory me fit hai, matlab index ko shard karte hi nahi — use replicate karte hain, aur har search ek in-memory lookup 10ms ke andar.
- **Writes bahut chhote hain, to koi queue ya sharding justified nahi.** ~1 lakh business updates/day = **~1 QPS**; reviews ~10 lakh/day = **~12 writes/sec** (~1KB each, ~0.4TB/saal). Ek Postgres primary ise aaraam se sambhalta hai — yahan Kafka ya sharding laana ek aisi problem solve karna hai jo hai hi nahi.
- **Detail hydration asli read-fan-out hai, isliye cache chahiye.** Top 20 per search return karna = 20K × 20 = **~400K detail lookups/sec** peak. Wo Redis business cache se aana chahiye, DB se nahi.

> **Bolo:** "Index sirf ~6GB hai isliye wo memory me rehta hai aur main bas replicate karta hoon — kuch shard nahi. Ek hi cache main jodunga, ~400K/sec detail lookups ke liye."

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

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har number se use todo.

**v1 — strawman.** Ek Business Service, Postgres (PostGIS ya geohash column) ke saath, search, detail aur reviews ek hi DB se serve karta hai. Low traffic pe ye sach me chalta hai aur sahi shuruaat hai. Ab ise ek-ek number se todo:

1. **20K QPS ki 2D geo range queries DB ka p99 todti hain.** → Search ko DB se poora bahar nikaalo: ek stateless **Location Search Service** jo ~6GB geo index **memory me** rakhe aur lookups < 10ms me de, read replicas add karke scale.
2. **400K detail lookups/sec Postgres ko hammer karega.** → Aage ek **Redis business cache** (`biz:{id}`) lagao; hot businesses lagbhag poore cache se serve.
3. **Reviews sirf ~12 writes/sec hain, to over-build mat karo.** → Wo **Postgres** pe source of truth ke roop me rehte hain; koi queue, koi sharding nahi.
4. **Par in-memory index ko banana aur reload karna kaise?** → Freshness 24h hai, isliye ek **Index Builder** nightly ek read replica scan karke ek **S3 snapshot** likhta hai; search nodes use start pe + nightly load karte hain, to naya node bina DB scan seconds me ready.

Isi reasoning se ye architecture banta hai:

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

Requirements se map: FR1 (nearby search) → Search Service + snapshot; FR2 (detail page) → Business Service + Redis + Postgres; FR3 (review dena) → Business Service + Postgres + Rating Job; FR4 (owner add/update) → Business Service + Postgres, index me agli nightly build se.

**Ek request ko diagram me chalao:**
1. **Nearby search (read).** Mobile app → API Gateway → Location Search Service. Query ke geohash cells compute karta hai, in-memory lookup se candidate business IDs nikaalta hai, exact distance se filter aur rank karta hai — sab < 10ms — phir Business Service se top ~20 ka batch detail leta hai.
2. **Detail hydrate (read).** Business Service pehle Redis cache dekhta hai (`biz:{id}`); miss pe ek Postgres replica se padh ke cache bharta hai. Popular places pe ~100% hit rate pe 400K/sec me se lagbhag kuch bhi DB tak nahi pahunchta.
3. **Review (write).** Naya review Postgres primary me likha jaata hai — source of truth, aur ek hi path jahan hum strong consistency chahte hain (unique constraint double reviews rokta hai). Sirf ~12 writes/sec, to koi special machinery nahi.
4. **Rating rollup (background).** Ek Rating Job har 10 min cron pe naye reviews se `avg_rating` + `review_count` recompute karke Postgres update karta hai — write path ko contention-free rakhta hai, review transaction me aggregate update karne ke bajaye.
5. **Index build (background).** Index Builder nightly ek read replica scan karke geo index banata hai aur S3 snapshot likhta hai; search nodes use start pe + nightly load karte hain. Naya add hua business isliye agli build pe dikhta hai — jo 24h freshness NFR allow karta hai.

**Kya kahan rehta hai, aur kyun:**
- **Location Search Service (in-memory index)** — pura ~6GB index har node ki RAM me rakhta hai, to search ek memory lookup 10ms ke andar hai aur replicas clone karke scale karta hai. Hum jaan-boojh ke Redis "cell cache" *nahi* jodte: index already memory me hai, to cache sirf ek network hop add karti.
- **Business Service + Postgres** — businesses, reviews, ratings ka source of truth. Ek relational DB yahan kaafi hai; alag sharded Review Service tabhi jagah banata hai jab kai TB ho ya alag owning team.
- **Redis business cache** — ~400K/sec detail lookups serve karta hai jo search fan-out generate karti hai, `biz:{id}` key se, to DB ko wo read storm mehsoos hi nahi hoti.
- **Index Builder (nightly) + S3 snapshot** — freshness 24h hai isliye batch streaming se behtar; snapshot ka matlab bhi hai ki naya search node ek file load karke seconds me ready, 200M rows scan karne ke bajaye.
- **Rating Job (cron, 10 min)** — aggregates hot path se hat ke recompute; ~12 reviews/sec pe cron + `created_at` index kaafi, aur idempotent hai to miss hua run agli baar catch up kar leta hai.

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

Pehle access patterns likho. Businesses chhote, relational, detail ke liye bulk me read; reviews ko uniqueness constraint chahiye aur wo per-business read aur Rating Job se scan hote hain; geo index businesses se banaya derived data hai. Ye mix — joins, constraints, modest volume — bilkul Postgres ka sweet spot hai.

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Businesses | ~200GB, id se bulk read, ~1/sec update | **Postgres** (+ Redis cache, + derived in-memory index) | relational detail; hot reads Redis pe aur geo lookups in-memory index pe |
| Reviews | ~12 writes/sec, (business, user) pe unique, per business read | **Postgres** | unique constraint aur `(business_id, created_at)` + `(created_at)` indexes page aur Rating Job ke liye |
| Geo index | businesses se derived, har search pe read | **In-memory (per search node) + S3 snapshot** | ~6GB RAM me fit; nightly rebuild, DB pe kabhi query nahi |

```sql
businesses(id PK, name, category, lat, lng, geohash, hours JSONB, avg_rating, review_count, updated_at)
INDEX (geohash)   -- prefix search: geohash LIKE 'tek5%'

reviews(id, business_id, user_id, rating, text, created_at)
UNIQUE(business_id, user_id)   -- ek user ek business pe ek review
INDEX (business_id, created_at), INDEX (created_at)   -- detail page + Rating Job
```

**Stores ke liye ek Postgres kyun, Cassandra ya ES kyun nahi?** Write volume bahut chhota hai (~13 writes/sec total) aur hum jaan-boojh ke wo cheezein *chahte* hain jo Postgres muft deta hai: double reviews rokne ko ek `UNIQUE(business_id, user_id)` constraint, ek business aur uske reviews ke beech joins, aur detail path ke liye easy read replicas. Cassandra uniqueness check ko awkward banata (LWT) aur aisi scale deta jo saalon tak nahi chahiye. PostGIS geo query serve *kar* sakta tha, par hum jaan-boojh ke search path ko DB se poora alag rakhte hain — in-memory geohash index kisi bhi per-request DB geo-query se fast aur sasta dono hai, aur ye 20K QPS search load ko un 13 writes/sec se isolate karta hai jo durable rehni chahiye. Elasticsearch tabhi worth hai jab requirement free-text + geo tak badhe ("biryani near me").

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Geohash vs Quadtree
**NFR: search p99 < 200ms at 20K QPS.**

- **Geohash:** duniya ko grid, har cell ek string. Same prefix = paas. Precision 6 ≈ 1.2km × 0.6km, 5 ≈ 5km × 5km.
- **Quadtree:** map ko 4 me todo jab tak node me ≤ 100 businesses. Dense Mumbai → chhote cells, khaali Rajasthan → bade.

| | Geohash | Quadtree (in-memory) |
|---|---|---|
| Implementation | Simple: string column + index | Tree build, custom code |
| Density | Fixed cell, dense me hazaaron | Adaptive, leaf me ~100 |
| Updates | Easy, row update | Rebuild/rebalance, tricky |
| Storage | Redis/DB me directly | Har server memory, startup pe build |
| Cache key | Cell string natural key | Node id, kam clean |

**Choice:** geohash. Quadtree jab density bahut uneven + "k nearest" chahiye. Dono valid; trade-off bolna important.

### 9.2 Boundary problem aur radius expansion
**NFR: correctness (paas ka business miss na ho) + latency.**

- Cell ke kinare pe user → business padosi cell me ho sakta hai → **center + 8 neighbours** query.
- Radius → precision: 500m → 7, 2km → 6, 20km → 5.
- Kam results (gaon me 2km me 3 cafe) → **radius expand**: precision ek kam karke dobara query, jab tak min results (jaise 20) ya max radius.
- Cell rectangle hai → last me **exact haversine distance** filter.

**Trade-off:** 9 cells + expansion → extra candidates scan, par edge pe miss nahi.

### 9.3 Ranking: distance + rating
**NFR: latency (rank sirf ~500 candidates pe, in-memory).**

- Score: `score = w1 × (1 - distance/radius) + w2 × (avg_rating/5) + w3 × log(review_count)`.
- Filters (category, open now) pehle, fir rank. Top 20, cursor pagination.
- Personalization baad me ML ranker se (mention kar do).

**Trade-off:** weighted score explainable aur fast, par personalized nahi.

### 9.4 Caching aur sharding
**NFR: 400K detail lookups/sec + 99.99% availability.**

- Popular cells (CP, Koramangala) ke liye top-K per category in-process precompute.
- **Detail cache:** `biz:{id}` TTL 1 ghanta + owner update pe invalidate; detail page + search enrichment.
- **Sharding:** index chhota → replicate, shard nahi. Shard karna pade to **region/geohash prefix**, par hot cities skew. Reviews bade hon to `business_id` se shard.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Geohash index** | Simple, prefix query, cell = key | **Quadtree:** build/update complex. **Plain lat/lng index:** 2D range slow. Sacrifice: dense cells me zyada candidates |
| **Pura geo index memory me + replicas** | ~6GB, < 10ms, linear read scale | **PostGIS per search:** 20K QPS pe p99 tootega. **Shard:** cross-shard queries. Sacrifice: 6GB RAM/node, nightly reload |
| **Redis business cache** | ~400K lookups/sec, popular ~100% hit | **Read replicas:** bahut replicas, latency zyada. Sacrifice: TTL tak stale |
| **Nightly index build + S3 snapshot** | Freshness 24 ghante, ~1 update/sec | **CDC + Kafka:** real-time ki requirement nahi. Sacrifice: naya business agle din |
| **Rating Job (cron) for avg_rating** | ~12 reviews/sec, idempotent recompute | **Kafka + aggregator:** replay nahi chahiye. **Same txn update:** row contention. Sacrifice: rating ~10 min late |
| **Ek Postgres (primary + replicas)** | 200GB + ~0.4TB/saal, joins, unique constraint | **Cassandra / sharded reviews:** sirf ops cost. Sacrifice: kuch saal baad sharding planning |
| **Elasticsearch nahi (abhi)** | In-memory geohash sasta, fast | **ES:** text + geo ("biryani near me") chahiye tab. Sacrifice: free-text search nahi |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Redis down | Lookups DB pe | Replica failover; beech me read replicas + short timeouts, ya sirf top 10 enrich |
| Search node crash | Kuch requests fail | Stateless, LB doosre replica pe; naya node S3 snapshot se |
| Kharab nightly index | Galat/khaali results | Canary node pe pehle, count check, purana snapshot rollback |
| Dense cell (Mumbai station) | Hazaaron candidates | Higher precision / quadtree split, top-K pre-sorted per cell |
| Index stale | Naya business missing | Acceptable; owner ko "24 ghante me live" |
| Rating Job fail | Rating purani | Retry; idempotent, agla run catch up |
| Fake reviews spike | Rating manipulation | Per-user rate limit, spam ML, verified visits ko zyada weight |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

> "Agar aur time ho to main ye improve karunga:"
- **Pre-computed top-K per cell per category:** popular cells pe search almost O(1)
- **Personalized ranking:** user history + time of day (subah breakfast) se ML ranker
- **Multi-region:** har region me index, nearest region se serve
- **Hybrid geohash + quadtree:** dense cities me adaptive split
- **Elasticsearch:** text + geo ("veg thali under 200 near me")

## Step 13: Interviewer ke likely follow-up sawal

- "Naya restaurant turant dikhe?" → CDC (Debezium) se search nodes pe incremental update. Abhi 24 ghante NFR, nightly kaafi
- "Kafka kyun nahi?" → ~12 reviews/sec, ~1 update/sec; cron + nightly kaafi. Kai consumers ya real-time freshness pe
- "Uber jaise moving drivers?" → Redis GEO me har 4 sec update; ye static design nahi chalega
- **Senior signal:** khud bolo ki risk density skew hai (Mumbai ke ek cell me hazaaron candidates → ranking p99 badhti hai, adaptive split ya precomputed top-K) aur nightly index rollout (sab nodes pe ek saath kharab snapshot = sab search down, isliye canary + rollback)

## 2-minute recap (interview se pehle ye padho)

> Read-heavy (1000:1). ~6GB geo index memory me, replicated. Geohash: radius se precision, center + 8 neighbours, haversine filter; kam results → expand. Rank = distance + rating + review count. ~400K detail lookups/sec → Redis. Ek Postgres (reviews ~12 writes/sec). Nightly index → S3 snapshot (CDC/Kafka nahi). Rating cron 10 min. Quadtree: uneven density me better, complex.

## Checklist

- [ ] Geohash aur quadtree ka comparison table bina dekhe bana sakta hoon
- [ ] Boundary problem aur 8 neighbour cells wala fix samjha sakta hoon
- [ ] Radius expansion aur precision choice bata sakta hoon
- [ ] Geo index memory me fit hone ka estimation kar sakta hoon
- [ ] Distance + rating ranking formula bata sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
