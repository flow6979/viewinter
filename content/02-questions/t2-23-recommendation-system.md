---
title: Design a Recommendation System (YouTube / Spotify / Netflix)
order: 23
tier: 2
time: 25
patterns: [Two-stage retrieval, Event streaming, Precompute + cache, Feature store, ANN search]
topics: [07-message-queues-kafka, 05-caching, 15-counting-top-k, 02-sql-vs-nosql, 20-reliability-observability, 14-search-indexing]
askedAt: [Netflix, Spotify, Google, Meta, Amazon, Flipkart]
---

# Design a Recommendation System (YouTube / Spotify / Netflix)

**Ek line me:** user ki history (plays, skips, watch time) se personalised "aapke liye" list banao jo **200ms se kam** me aaye, **isi session** ka asar dikhaye, aur naye users aur naye content pe bhi chale. Tension speed vs freshness: 10M-item catalog pe heavy model har request pe nahi chal sakta, par raat ki list abhi dekha gaya ignore kar deti hai.

**Interviewer kya dekhta hai:** model ke aas-paas ka *system*, ML nahi — event pipeline, offline training vs online serving, two-stage serving (sasti candidate gen → mehengi ranking), precompute vs live, cold start, A/B test, strict latency budget.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Kaunsi surface? Home feed, 'Up next', 'similar items'?" | Home feed + Up next | Per-user list aur per-item similar list |
| "Catalog kitna bada hai?" | ~10M videos/songs | Sab rank nahi kar sakte → candidate generation |
| "Users kitne? Latency target?" | 200M DAU, < 200ms | Precompute + cache + ANN search |
| "Abhi dekhe item ka asar kab tak?" | Session ke andar | Real-time features + online re-ranking |
| "ML model design karna hai ya system?" | System, model black box | Training pipeline + serving pe focus |
| "Experiments chalane hain?" | Haan, A/B testing | Experiment service + metrics logging |

> **Bolo:** "Model black box. Focus: data pipeline, training, two-stage serving, caching, cold start; target 200ms."

## Step 2: Requirements

**Functional**
1. Home page pe personalized list (top 50 items)
2. Item dekhte waqt "Up next" / similar items
3. Actions (play, skip, like, watch time) record → usi session me recs badlein
4. Naya user aur naya / trending item bhi recs me aaye (cold start)

**Out of scope:** ML model internals, search, ads ranking, content moderation, creator analytics.

**Non-functional (priority order me)**
1. **Latency:** home feed p99 < 200ms at ~40K peak QPS
2. **Availability:** 99.95%, page kabhi khaali nahi (popular-items fallback)
3. **Freshness:** session actions < 1 min (features), model daily
4. **Scale:** 200M DAU, ~115K events/sec avg, ~300K peak
5. **Consistency:** eventual

**CAP choice:** **AP**: stale list chalegi, khaali page nahi (paisa/booking data nahi).

## Step 3: Estimation (sirf jo design badle)

- **Event stream itna bada ki DB me nahi.** 200M DAU × ~50/day = **10B events/day, ~115K/sec avg, ~300K peak** → pehle **Kafka** pe land, phir apni speed pe fan-out.
- **Har request pe heavy model barbaad → precompute + cache.** Home feed = 200M × ~5 opens = 1B/day, **~12K QPS avg, ~40K peak**. Har ek pe poora retrieval+ranking mehenga + latency-risky → active users ki ready list **precomputed + cached**.
- **Catalog itna bada ki score nahi → pehle candidates.** ~10M items 200ms me score nahi ho sakte → **candidate generation 10M → ~500**, sirf wo ranker tak.
- **Precomputed lists RAM me fit.** 200M × ~100 IDs × 8B ≈ **160 GB** → Redis cluster me fit → fast path ek sub-5ms read.

> **Bolo:** "Two-stage numbers se force hua hai: sasta retrieval 10M me se ~500 candidates laata hai, aur heavy ranker sirf un 500 pe chalta hai."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| User | id, country, language, signup_time |
| Item | id (video/song), title, tags, genre, creator_id, duration, upload_time |
| Event | user_id, item_id, type (PLAY/SKIP/LIKE/WATCH_PROGRESS), watch_ms, timestamp, context (device, surface) |
| Embedding | entity_id, vector (128 floats), model_version |
| Recommendation list | user_id, item_ids[], scores[], model_version, generated_at |
| Experiment | id, variants, traffic_split |

```mermaid
erDiagram
  USER {
    string id PK
    string country
  }
  ITEM {
    string id PK
    string creator_id FK
    string title
  }
  EVENT {
    string id PK
    string user_id FK
    string item_id FK
    string type
  }
  EMBEDDING {
    string entity_id PK
    string model_version
  }
  RECOMMENDATION_LIST {
    string user_id PK
    string model_version
    datetime generated_at
  }
  EXPERIMENT {
    string id PK
    string variants
  }
  USER ||--o{ EVENT : "generates (user_id)"
  ITEM ||--o{ EVENT : "appears in (item_id)"
  USER ||--o| RECOMMENDATION_LIST : "receives (user_id)"
  ITEM ||--o| EMBEDDING : "has (entity_id)"
  USER ||--o| EMBEDDING : "has (entity_id)"
  EXPERIMENT ||--o{ USER : "assigned to (experiment_id)"
```

## Step 5: APIs

```http
GET  /recommendations/home?userId=u1&limit=50       → [{itemId, reason}], requestId
GET  /recommendations/similar?itemId=v9&limit=20    → [{itemId}]
POST /events  [{userId, itemId, type, watchMs, ts, requestId}]   → 202 Accepted
```

> **Bolo:** "Response me `requestId`; client events ke saath wapas bhejta hai. Isse pata chalta hai kis reco pe click hua, yahi training label hai."

## Step 6: High-level design

Simple se shuru karo, phir har requirement use tode:

- **v1:** Reco Service Postgres se padhti hai; nightly batch per user top-50 list likhti hai. FR1 chhote catalog ke liye chalta. Teen cheezein tod deti hain:
- **~300K events/sec DB me nahi ja sakte** → **Event Collector** + **Kafka**; ek baar land, kai consumers me fan-out.
- **Session freshness < 1 min nightly batch se impossible** → **Flink** Kafka padhke per-user/item fresh features **Feature Store (Redis)** me minute bhar me likhta hai + online ranking step jo unhe use kare.
- **Har request pe 10M score karna 200ms uda deta** → serving ko do me baanto: **candidate generation** (**Vector Index / ANN** + trending + subscriptions) ek **Ranking Service** ko feed karti jo sirf ~500 score kare.

Saath me, raw events **S3 data lake** me archive hote hain taaki **Offline Training (Spark + GPU)** roz embeddings, ranking model aur precomputed lists dobara bana sake.

```mermaid
flowchart LR
  C["Client app"] --> G["API Gateway"]
  G --> EV["Event Collector"]
  EV --> K[["Kafka events"]]
  K --> SP["Stream processor Flink"]
  SP --> FS[("Feature Store Redis")]
  K --> DL[("Data Lake S3")]
  DL --> TR["Offline Training Spark + GPU"]
  TR --> MR[("Model Registry")]
  TR --> VI[("Vector Index ANN")]
  TR --> PC[("Precomputed recs Redis")]
  G --> RS["Reco Service"]
  RS --> PC
  RS --> VI
  RS --> FS
  RS --> RK["Ranking Service"]
```

**Design notes:** Kafka ~300K/sec absorb karta hai aur **3 consumer groups** (Flink, S3 sink, analytics) ko feed, bug ke baad features backfill ke liye **7-day replay** (SQS me na fan-out na replay). **Ranking alag service** (GPU/large-memory, apni deploy cadence; chhote scale pe in-process). **Feature Store training + serving dono ko same features** deta hai → training-serving skew nahi.

**FR → component:** FR1 → Reco Service + Precomputed Redis + Ranking. FR2 → Vector Index. FR3 → Kafka + Flink + Feature Store. FR4 → trending (Flink) + content embeddings + exploration slot.

**Flow:** Client → Gateway → Reco Service **Precomputed recs (Redis)** check karti — hit (< 5ms) → filter + top-N return. Miss/stale → **Vector Index (ANN)** se ~hundreds nearest items + **Feature Store** se real-time features (last 10 items, aaj ke skips, trending) 500-batch me → **Ranking Service** (GBDT/NN on ~500) → sorted → filter (already-seen) + exploration slot → return. Saath me har impression/click/skip → Event Collector → **Kafka**: **Flink** < 1 min me features Feature Store me likhta hai; **S3** sink raw events archive (~1TB/day), aur daily **Offline Training (Spark+GPU)** embeddings → Vector Index, model → Model Registry, active users ki lists → Precomputed recs banata hai.

**Kya kahan rehta hai:** **Kafka** = raw stream, 7-day replay, sabhi consumers ka source. **S3** = pura history, sasti, training input. **Feature Store (Redis)** = fresh features, training + serving dono padhte. **Vector Index** = embeddings ANN ke liye (~5ms over 10M). **Model Registry** = versioned models. **Precomputed recs (Redis)** = active users ki ready top-N, fast path (< 5ms).

## Step 7: Main flow: home feed serve karna

```mermaid
sequenceDiagram
  participant U as User
  participant R as Reco Service
  participant P as Precomputed Redis
  participant V as Vector Index
  participant F as Feature Store
  participant K as Ranking Service
  U->>R: GET /recommendations/home
  R->>P: get precomputed candidates for u1
  P-->>R: 300 item ids
  R->>V: ANN query with session embedding
  V-->>R: 200 item ids
  R->>R: merge, dedupe, remove already watched
  R->>F: fetch user and item features
  F-->>R: features
  R->>K: score 500 candidates
  K-->>R: scores
  R->>R: diversity rules, top 50
  R-->>U: 50 items + requestId
```

**Latency budget (200ms):**

| Step | Budget |
|---|---|
| Precomputed fetch + ANN (parallel) | 30ms |
| Filter + dedupe | 10ms |
| Feature fetch (batched) | 30ms |
| Ranking 500 items | 60ms |
| Re-rank + network | 40ms |
| Buffer | 30ms |

## Step 8: Data model & DB choice

Paanch stores kyunki har piece ka access pattern alag hai — pehle pattern likho, store peeche aata hai.

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Raw events | bahut bada append stream, training bulk me padhti | **Kafka → S3 Parquet** (date/hour se) | durable log + Spark ke liye sasti columnar history |
| Precomputed recs | per user ek ready list, har home open pe read | **Redis** (`rec:{user_id}`, TTL 2d) | 40K QPS, ~160GB, < 5ms |
| Online features | chhote per-user/per-item blobs, 500-batch me read | **Redis / Cassandra** (`uf:{user_id}`, `if:{item_id}`) | in-memory, training + serving ke liye same features |
| Item catalog | relational metadata, moderate reads | **Postgres / Cassandra** | chhota, relational, correctness maayne rakhti |
| Embeddings | "iske sabse paas wale vectors" | **Vector Index (FAISS/Milvus)** | ANN query jo SQL me hai hi nahi |

```text
events (Kafka → S3 Parquet, partitioned by date/hour)
  user_id, item_id, type, watch_ms, ts, request_id

precomputed recs (Redis)
  key: rec:{user_id}  → list of (item_id, score), TTL 2 days

feature store online (Redis / Cassandra)
  key: uf:{user_id}  → {last_10_items, genre_affinity, skip_rate}
  key: if:{item_id}  → {ctr_24h, avg_watch_pct, age_hours}

item catalog (Postgres / Cassandra) → metadata
vector index (FAISS / Milvus)       → item_id → 128-dim embedding
```

**Ek DB me kyun nahi?** Koi ek store paanchon me fit nahi. 10B-event/day stream ko log (Kafka) + sasti bulk history (S3) chahiye, row-by-row writes nahi. 40K-QPS reads ko sub-5ms memory (Redis) chahiye, disk-DB ke p99 tail pe impossible. "Nearest vectors" relational query hai hi nahi → ANN index. Sirf chhota relational catalog Postgres me. Ek DB me ya latency budget udega ya write budget.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Two-stage: candidate generation → ranking
**NFR:** p99 < 200ms with 10M items.
- **Candidate generation (recall):** sasta, ~500 items from:
  - **Collaborative filtering:** "tumhare jaise users ne ye bhi dekha" (interactions se)
  - **Content-based:** "Arijit sune → ye bhi Arijit ka" (tags/genre/audio)
  - **Trending** in region, **subscriptions / followed creators**
- **Ranking (precision):** P(user 70%+ dekhega). Features: user history, item stats, context (time, device).
- **Re-ranking:** ek creator ke max 3 items, diversity, already-watched hatao, policy filters.

> **Bolo:** "Retrieval = recall, ranking = precision. Cost profile alag, isliye alag stages."

**Trade-off:** retrieval miss = ranking kabhi nahi dekhegi → multiple sources.

### 9.2 Embeddings + ANN search
**NFR:** retrieval < 30ms over 10M items (FR2 + FR1).
- Two-tower model: user/item → 128-dim vector; pasand wale paas.
- User vector → **ANN** (HNSW / IVF): top 200 in ~5ms. Exact search 10M pe slow.
- Similar items = item vector ke neighbours (precompute + cache).
- Har training run: naya index → **atomic swap** (blue-green).

**Trade-off:** ~5ms vs thodi recall loss.

### 9.3 Offline vs online, precompute vs real-time
**NFR:** latency + session freshness ek saath.
| Approach | Kaise | Fayda | Nuksan |
|---|---|---|---|
| **Pura precompute** | Nightly batch, top 100 Redis me | Super fast, sasta | Stale, aaj ka session ignore |
| **Pura real-time** | Har request pe retrieval + ranking | Fresh | Mehenga, latency risk |
| **Hybrid (chuna)** | Precomputed + session ANN + online ranking | Fast + fresh | Thoda complex |

- Precompute **sirf active users**; monthly users on-demand.
- **Feature store:** same feature logic, warna training-serving skew (offline achha, prod kharab).

**Trade-off:** do code paths (batch + online).

### 9.4 Cold start, freshness aur feedback loop
**NFR:** freshness < 1 min, FR4.
- **Naya user:** signup pe genre/language, region trending, pehle 5–10 clicks → session embedding.
- **Naya item:** CF nahi chalega → **content embedding** (title, tags, audio/video) + **exploration slot** (5–10% feed, bandit style).
- **Trending:** Flink 1-hour sliding window, per-region counts, top-K Redis → candidate source.
- **Feedback loop:** jo dikha wahi click → wahi training data → popular aur popular. Fix: exploration + position-bias correction.

```mermaid
flowchart LR
  S["Serve recs"] --> U["User plays or skips"]
  U --> E[["Kafka events"]]
  E --> T["Training data"]
  T --> M["New model"]
  M --> S
  X["Exploration 5 to 10 percent"] --> S
```

**Trade-off:** short-term watch time thoda kam, catalog healthy.

### 9.5 A/B testing
**NFR:** availability, kharab model se watch time na gire.
- Variant by hash: `hash(userId) % 100 < 5` → model B. Reco Service us hisaab se model version chunta hai; har event me `requestId` + `variant`.
- Metrics: watch time per user, CTR, skip rate, 7-day retention. Sirf CTR → clickbait jeetega.
- Naya model pehle **shadow mode** (score, dikhao mat), phir 1% → 5% → 50%.

**Trade-off:** achha model der se, kharab ka blast radius chhota.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Two-stage** (retrieval → ranking) | Heavy model 500 pe, 10M pe nahi | **Single model:** latency/cost. Sacrifice: retrieval miss |
| **Hybrid precompute + online** | Speed + session freshness | **Batch:** stale. **Real-time:** 40K QPS pe mehenga. Sacrifice: do code paths |
| **Kafka** for events | ~300K/sec, 3 consumers, 7-day replay | **Direct DB:** load. **SQS:** no replay. Sacrifice: Kafka ops |
| **Flink** real-time features | Session asar < 1 min | **15-min batch:** session me asar nahi. Sacrifice: stateful job |
| **Redis** for precomputed recs + online features | 40K QPS, ~160GB, < 5ms | **Postgres:** p99 risky. **Cassandra:** slower tail. Sacrifice: RAM, restart pe rebuild |
| **S3 data lake** | ~1TB/day, sasta, Spark-readable | **Warehouse/DB:** mehenga. Sacrifice: batch query latency |
| **ANN vector index** | ms me neighbours, 10M+ | **Exact / SQL:** slow. Sacrifice: thodi recall |
| **Feature store** | Training = serving features | **Per-service code:** skew. Sacrifice: ek aur platform |
| **Popular-items fallback + exploration slot** | Page kabhi khaali nahi, naye items ko data | **Error / pure exploitation:** khaali page, naya content dabta. Sacrifice: kam personalised |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Ranking slow/down | Budget toota | Timeout 80ms → precomputed order |
| Precomputed Redis miss | List nahi mili | On-demand ANN + trending, async precompute |
| Training job fail | Naya model nahi | Registry ka last good model |
| Kharab model deploy | Watch time gira | A/B guardrail metrics, auto rollback |
| Kafka lag | Features stale | Consumers scale, `updated_at` check, purane features chalein |
| Hot item (viral video) | Ek key pe load | Item features local cache 1 min |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

> "Agar aur time ho to main ye improve karunga:"
- **Session-based sequence model** (transformer): last 20 actions se next item
- **Multi-objective ranking:** watch time + likes + creator fairness
- Embeddings ka **incremental update** (hourly), naye items jaldi aayein

## Step 13: Interviewer ke likely follow-up sawal

- "CF vs content-based?" → CF behaviour se, content-based attributes se. CF cold start me fail → dono mix.
- "3 skips ke baad reco badlega?" → haan, Flink `recent_skips` → ranking
- "Already watched kaise hatao?" → Redis/bloom filter set, re-ranking me filter
- "Naya model behtar kaise pata?" → offline (AUC, recall@K) pehle, online A/B asli judge
- **Senior signal:** asli bottleneck ranking: 40K QPS × 500 = **20M item-scorings/sec** + utne feature lookups. Plan: candidates 500 → 300, hot features local cache, timeout pe precomputed order, inactive users ka precompute band.

## 2-minute recap (interview se pehle ye padho)

> Events → Kafka → Flink features (Redis) + S3. Daily Spark/GPU: embeddings, ranking model, ANN index, active users ki precomputed lists. Serving: ~500 candidates (precomputed + session ANN + trending + subs) → ranking → re-ranking. 200ms, har stage timeout + popular fallback. Cold start: onboarding + content embedding + exploration. Models: shadow + A/B.

## Checklist

- [ ] Two-stage (candidate generation → ranking) kyun chahiye, numbers ke saath bata sakta hoon
- [ ] Collaborative filtering vs content-based simple words me samjha sakta hoon
- [ ] Event pipeline (Kafka → Flink → feature store, Kafka → S3 → training) draw kar sakta hoon
- [ ] Precompute vs real-time vs hybrid ka trade-off bata sakta hoon
- [ ] Embeddings + ANN search kaise kaam karta hai bata sakta hoon
- [ ] New user aur new item cold start dono handle kar sakta hoon
- [ ] 200ms latency budget aur fallback explain kar sakta hoon
- [ ] A/B testing aur feedback loop ka problem bata sakta hoon
