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

**In one line:** given a user's history (plays, skips, watch time), produce a personalised "for you" list that returns in **under 200ms**, reflects what they did **in this session**, and still works for brand-new users and brand-new content. The real tension is speed versus freshness: a heavy model over a 10M-item catalog can't run per request, yet a nightly-baked list ignores what the user just watched.

**What the interviewer is really testing:** the *system* around the model, not the ML. Can you build the event pipeline, separate offline training from online serving, split serving into two stages (cheap candidate generation → expensive ranking), decide what to precompute versus compute live, handle cold start, run A/B tests, and hold a strict latency budget.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Which surface? Home feed, 'Up next', 'similar items'?" | Home feed + Up next | Per-user list and per-item similar list |
| "How big is the catalog?" | ~10M videos/songs | Cannot rank all → candidate generation |
| "How many users? Latency target?" | 200M DAU, < 200ms | Precompute + cache + ANN search |
| "How soon should a just-watched item matter?" | Within the session | Real-time features + online re-ranking |
| "Design the ML model or the system?" | System, model is a black box | Focus on training pipeline + serving |
| "Do we run experiments?" | Yes, A/B testing | Experiment service + metrics logging |

> **Say:** "Model is a black box. Focus: data pipeline, training, two-stage serving, caching, cold start; target 200ms."

## Step 2: Requirements

**Functional**
1. Personalized list (top 50 items) on the home page
2. "Up next" / similar items while watching an item
3. Actions (play, skip, like, watch time) recorded → recs change within the session
4. New users and new / trending items also get sensible recs (cold start)

**Out of scope:** ML model internals, search, ads ranking, content moderation, creator analytics.

**Non-functional (in priority order)**
1. **Latency:** home feed p99 < 200ms at ~40K peak QPS
2. **Availability:** 99.95%, page never empty (popular-items fallback)
3. **Freshness:** session actions < 1 min (features), model daily
4. **Scale:** 200M DAU, ~115K events/sec avg, ~300K peak
5. **Consistency:** eventual

**CAP choice:** **AP**: a stale list is fine, an empty page is not (no money/booking data).

## Step 3: Estimation (only what changes the design)

Each number here forces one architectural choice; compute it, take the decision, move on.

- **The interaction stream is too big to write straight to a DB.** 200M DAU × ~50 events/day is **10B events/day, ~115K/sec average and ~300K/sec at peak**. You cannot point that at a database; it has to land on **Kafka** first and fan out to consumers at its own pace.
- **A heavy model per request would be ruinous, so we precompute and cache.** The home feed alone is 200M × ~5 opens = 1B/day, **~12K QPS average and ~40K at peak**. Running a full retrieval-plus-ranking pass on every one of those is expensive and latency-risky, which is exactly why the ready list for active users is **precomputed and cached**.
- **The catalog is too large to score, so we generate candidates first.** With ~10M items, scoring all of them per request is impossible inside 200ms. The two-stage shape falls out of this: **candidate generation narrows 10M down to ~500**, and only those 500 reach the ranker.
- **The precomputed lists are small enough to keep in RAM.** 200M users × ~100 item IDs × 8 bytes ≈ **160 GB**, which comfortably fits a Redis cluster — so the fast path can be a single sub-5ms Redis read.

> **Say:** "Two-stage is forced by the numbers: cheap retrieval pulls ~500 candidates from 10M, and the heavy ranker runs only on those 500."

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
  USER ||--o{ EVENT : generates
  ITEM ||--o{ EVENT : "appears in"
  USER ||--o| RECOMMENDATION_LIST : receives
  ITEM ||--o| EMBEDDING : has
  USER ||--o| EMBEDDING : has
  EXPERIMENT ||--o{ USER : "assigned to"
```

## Step 5: APIs

```http
GET  /recommendations/home?userId=u1&limit=50       → [{itemId, reason}], requestId
GET  /recommendations/similar?itemId=v9&limit=20    → [{itemId}]
POST /events  [{userId, itemId, type, watchMs, ts, requestId}]   → 202 Accepted
```

> **Say:** "The response carries a `requestId`; the client sends it back with events. That tells us which reco got the click, which is the training label."

## Step 6: High-level design

Start with the simplest thing that serves a feed, then let each requirement break it.

**v1 — the strawman.** A Reco Service reads from Postgres, and a nightly batch job writes a top-50 list per user. FR1 (a personalised home feed) works, and for a small catalog this is genuinely enough. It breaks on three requirements:

1. **~300K events/sec can't be written to a DB.** Logging every play/skip/like straight to Postgres melts it. → Put an **Event Collector** in front of **Kafka**; events land once and fan out to multiple consumers.
2. **Session freshness < 1 min is impossible with a nightly batch.** A list baked last night can't react to what the user watched a minute ago. → Add a **Flink** stream processor that reads Kafka and writes fresh per-user/per-item features to a **Feature Store (Redis)** within a minute, plus an online ranking step that uses them.
3. **Scoring 10M items per request blows the 200ms budget.** → Split serving into **candidate generation** (a **Vector Index / ANN** for nearest items, plus trending and subscriptions) feeding a **Ranking Service** that scores only ~500.

Alongside this, raw events are archived to an **S3 data lake** so **Offline Training (Spark + GPU)** can rebuild embeddings, the ranking model and the precomputed lists each day. Each add-on fixes exactly one broken requirement:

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

**Why each component exists:**
- **Event Collector + Kafka:** Kafka absorbs the ~300K/sec peak (NFR4) and feeds **3 consumer groups** (Flink, the S3 sink, analytics) off one stream, with **7-day replay** to backfill features after a bug — SQS gives neither fan-out nor replay. The collector just validates and batches before publishing.
- **Flink:** computes the real-time features (last 10 items, skips today, what's trending) within a minute, which is what makes session freshness (NFR3) possible.
- **S3 (data lake):** stores the full raw event history (~1TB/day at 10B × ~100 bytes) cheaply, as the input to daily training.
- **Offline Training (Spark + GPU):** the daily batch that produces the embeddings, the ranking model and the precomputed lists for active users — none of which can be computed per request.
- **Vector Index (FAISS/ScaNN/Milvus):** serves FR2 and candidate generation, returning nearest items in ~5ms over 10M — a query SQL simply can't do.
- **Precomputed recs (Redis):** the fast serving path at 40K QPS, ~160GB in RAM, read in < 5ms so it fits comfortably inside the 30ms retrieval budget.
- **Feature Store (Redis):** holds the same features for both training and serving (so there's no training-serving skew), read in-memory as a batch for all 500 candidates at once.
- **Reco Service:** the serving orchestrator — gathers candidates, filters, calls ranking, and falls back to popular items if anything downstream is slow.
- **Ranking Service (separate):** runs the GBDT/neural-net scorer on the ~500 candidates; it's split out because it needs GPU/large-memory boxes and its own deploy cadence. At small scale an in-process library would do.

**FR → component:** FR1 → Reco Service + Precomputed Redis + Ranking. FR2 → Vector Index. FR3 → Kafka + Flink + Feature Store. FR4 → trending (Flink) + content embeddings + exploration slot.

**Flow (how it moves):**
1. **Serve (read):** Client → Gateway → Reco Service. First check **Precomputed recs (Redis)** for the user's ready list — on hit (< 5ms), filter + return top-N. On miss (new/cold user, or stale) → fallback path.
2. **Candidate generation (fallback / personalize):** Reco Service pulls ~hundreds of nearest items from the **Vector Index (ANN)** and reads real-time features (last 10 items, skips today, trending) from the **Feature Store (Redis)** in a 500-item batch.
3. **Rank:** candidates + features → **Ranking Service** (GBDT/NN on ~500) → sorted list; Reco Service applies filters (already-seen, out-of-stock) + an exploration slot and returns.
4. **Write (events):** every impression/click/skip → Event Collector (validate + batch) → **Kafka**. From here it fans out to 3 consumer groups.
5. **Async — online:** **Flink** reads Kafka and writes features to the **Feature Store** in < 1 min. **Async — offline:** the **S3** sink archives raw events (~1TB/day); daily **Offline Training (Spark+GPU)** reads S3 and produces embeddings → **Vector Index**, a model → **Model Registry**, and active-user lists → **Precomputed recs**.

**What lives where:**
- **Kafka (events):** raw interaction stream, 7-day replay; source for all downstream consumers.
- **S3 (Data Lake):** full event history, cheap, the input for offline training.
- **Feature Store (Redis):** per-user/per-item fresh features; read by both training and serving (consistency).
- **Vector Index (ANN):** item embeddings for nearest-neighbor candidate lookup (~5ms over 10M).
- **Model Registry:** trained ranking/embedding models, versioned; serving loads the model from here.
- **Precomputed recs (Redis):** ready top-N list for active users, the fast serving path (< 5ms).

## Step 7: Main flow: serving the home feed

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

This system deliberately spreads data across five stores because each piece has a completely different access pattern — list the pattern first and the store follows.

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Raw events | huge append stream, read in bulk by training | **Kafka → S3 Parquet** (by date/hour) | durable log + cheap columnar history for Spark |
| Precomputed recs | one ready list per user, read on every home open | **Redis** (`rec:{user_id}`, TTL 2d) | 40K QPS, ~160GB, < 5ms |
| Online features | small per-user/per-item blobs, read as a 500-batch | **Redis / Cassandra** (`uf:{user_id}`, `if:{item_id}`) | in-memory, same features for training + serving |
| Item catalog | relational metadata, moderate reads | **Postgres / Cassandra** | small, relational, correctness matters |
| Embeddings | "nearest vectors to this one" | **Vector Index (FAISS/Milvus)** | ANN query SQL cannot express |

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

**Why not one database for everything?** No single store fits all five patterns. A 10B-event/day append stream wants a log (Kafka) and cheap bulk history (S3), not row-by-row DB writes. The 40K-QPS serving reads want sub-5ms memory (Redis), which a disk-based DB can't guarantee at the p99 tail. "Find the nearest vectors" is a query relational engines simply don't have, so embeddings must live in an ANN index. Only the small relational catalog genuinely belongs in Postgres. Forcing all of this into one DB would blow either the latency budget or the write budget.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Two-stage: candidate generation → ranking
**NFR:** p99 < 200ms with 10M items.
- **Candidate generation (recall):** cheap, ~500 items from:
  - **Collaborative filtering:** "people like you also watched this" (from interactions)
  - **Content-based:** "you played Arijit → this is Arijit too" (tags/genre/audio)
  - **Trending** in region, **subscriptions / followed creators**
- **Ranking (precision):** P(user watches 70%+). Features: user history, item stats, context (time, device).
- **Re-ranking:** max 3 items per creator, diversity, remove already-watched, policy filters.

> **Say:** "Retrieval = recall, ranking = precision. Different cost profiles, so separate stages."

**Trade-off:** a retrieval miss is never ranked → multiple sources.

### 9.2 Embeddings + ANN search
**NFR:** retrieval < 30ms over 10M items (FR2 + FR1).
- Two-tower model: user/item → 128-dim vector; liked items sit close.
- User vector → **ANN** (HNSW / IVF): top 200 in ~5ms. Exact search over 10M is slow.
- Similar items = neighbours of the item vector (precompute + cache).
- Each training run: new index → **atomic swap** (blue-green).

**Trade-off:** ~5ms vs a little recall loss.

### 9.3 Offline vs online, precompute vs real-time
**NFR:** latency and session freshness together.
| Approach | How | Benefit | Drawback |
|---|---|---|---|
| **Full precompute** | Nightly batch, top 100 in Redis | Super fast, cheap | Stale, ignores today's session |
| **Full real-time** | Retrieval + ranking per request | Fresh | Expensive, latency risk |
| **Hybrid (chosen)** | Precomputed + session ANN + online ranking | Fast + fresh | A bit complex |

- Precompute **only for active users**; monthly users on-demand.
- **Feature store:** same feature logic, else training-serving skew (good offline, bad in prod).

**Trade-off:** two code paths (batch + online).

### 9.4 Cold start, freshness and feedback loop
**NFR:** freshness < 1 min, plus FR4.
- **New user:** genre/language at signup, regional trending, first 5–10 clicks → session embedding.
- **New item:** CF won't work → **content embedding** (title, tags, audio/video) + **exploration slot** (5–10% of feed, bandit style).
- **Trending:** Flink 1-hour sliding window, per-region counts, top-K in Redis → candidate source.
- **Feedback loop:** shown → clicked → training data → popular gets more popular. Fix: exploration + position-bias correction.

```mermaid
flowchart LR
  S["Serve recs"] --> U["User plays or skips"]
  U --> E[["Kafka events"]]
  E --> T["Training data"]
  T --> M["New model"]
  M --> S
  X["Exploration 5 to 10 percent"] --> S
```

**Trade-off:** slightly lower short-term watch time, healthy catalog.

### 9.5 A/B testing
**NFR:** availability, a bad model must not drop watch time.
- Variant by hash: `hash(userId) % 100 < 5` → model B. Reco Service picks the model version accordingly; every event logs `requestId` + `variant`.
- Metrics: watch time per user, CTR, skip rate, 7-day retention. CTR alone → clickbait wins.
- New model first in **shadow mode** (score, don't show), then 1% → 5% → 50%.

**Trade-off:** good model arrives later, bad one has a small blast radius.

## Step 10: Decision table (what we chose, why, what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Two-stage** (retrieval → ranking) | Heavy model on 500, not 10M | **Single model:** latency/cost. Sacrifice: retrieval misses |
| **Hybrid precompute + online** | Speed + session freshness | **Batch:** stale. **Real-time:** expensive at 40K QPS. Sacrifice: two code paths |
| **Kafka** for events | ~300K/sec, 3 consumers, 7-day replay | **Direct DB:** load. **SQS:** no replay. Sacrifice: Kafka ops |
| **Flink** real-time features | Session effect < 1 min | **15-min batch:** no in-session effect. Sacrifice: stateful job |
| **Redis** for precomputed recs + online features | 40K QPS, ~160GB, < 5ms | **Postgres:** p99 risky. **Cassandra:** slower tail. Sacrifice: RAM, rebuild after restart |
| **S3 data lake** | ~1TB/day, cheap, Spark-readable | **Warehouse/DB:** expensive. Sacrifice: batch query latency |
| **ANN vector index** | Neighbours in ms, 10M+ | **Exact / SQL:** slow. Sacrifice: a little recall |
| **Feature store** | Training = serving features | **Per-service code:** skew. Sacrifice: one more platform |
| **Popular-items fallback + exploration slot** | Page never empty, new items get data | **Error / pure exploitation:** empty page, new content buried. Sacrifice: less personalised |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Ranking slow/down | Budget broken | Timeout 80ms → precomputed order |
| Precomputed Redis miss | No list | On-demand ANN + trending, async precompute |
| Training job fails | No new model | Last good model from registry |
| Bad model deployed | Watch time drops | A/B guardrail metrics, auto rollback |
| Kafka lag | Features stale | Scale consumers, check `updated_at`, older features still work |
| Hot item (viral video) | Load on one key | Item features in local cache 1 min |

## Step 12: How to make it better (say this yourself at the end)

> "If I had more time, I would improve these:"
- **Session-based sequence model** (transformer): next item from the last 20 actions
- **Multi-objective ranking:** watch time + likes + creator fairness
- **Incremental embedding updates** (hourly) so new items show up sooner

## Step 13: Likely follow-up questions

- "CF vs content-based?" → CF from behaviour, content-based from attributes. CF fails on cold start → mix both.
- "After 3 skips, does the reco change?" → yes, Flink `recent_skips` → ranking
- "How do you remove already-watched?" → Redis/bloom filter set, filtered in re-ranking
- "How do you know the new model is better?" → offline (AUC, recall@K) first, online A/B is the real judge
- **Senior signal:** the real bottleneck is ranking: 40K QPS × 500 = **20M item-scorings/sec** + as many feature lookups. Plan: candidates 500 → 300, hot features in local cache, precomputed order on timeout, no precompute for inactive users.

## 2-minute recap (read this before the interview)

> Events → Kafka → Flink features (Redis) + S3. Daily Spark/GPU: embeddings, ranking model, ANN index, precomputed lists for active users. Serving: ~500 candidates (precomputed + session ANN + trending + subs) → ranking → re-ranking. 200ms, timeout per stage + popular fallback. Cold start: onboarding + content embedding + exploration. Models: shadow + A/B.

## Checklist

- [ ] I can explain why we need two stages (candidate generation → ranking), with numbers
- [ ] I can explain collaborative filtering vs content-based in simple words
- [ ] I can draw the event pipeline (Kafka → Flink → feature store, Kafka → S3 → training)
- [ ] I can tell the trade-off between precompute, real-time and hybrid
- [ ] I can explain how embeddings + ANN search work
- [ ] I can handle both new user and new item cold start
- [ ] I can explain the 200ms latency budget and the fallback
- [ ] I can explain A/B testing and the feedback loop problem
