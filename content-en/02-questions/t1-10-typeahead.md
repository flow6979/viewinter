---
title: Design Typeahead / Autocomplete
order: 10
tier: 1
time: 22
patterns: [Trie, Precomputed top-K, Caching, Batch pipeline, Sharding]
topics: [15-counting-top-k, 05-caching, 07-message-queues-kafka, 04-sharding-consistent-hashing, 12-blob-storage-cdn, 14-search-indexing]
askedAt: [Google, Amazon, Microsoft, Flipkart, LinkedIn]
---

# Design Typeahead / Autocomplete

**In one line:** you type "ipl" and on every keystroke the box shows the **top 5–10 suggestions within 100ms** ("ipl score", "ipl 2026 schedule"). The whole interview comes down to two promises: **the read path does zero computation (everything is precomputed), and the suggestions still stay fresh as search popularity shifts.**

**What the interviewer is really testing:** can you separate a blazing-fast read path (a precomputed prefix → top-K lookup) from an offline pipeline that rebuilds that top-K from search logs — and layer caching so you hit the 100ms budget at 150K QPS.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Autocomplete" hides big choices — popularity vs personalization, trending freshness, typos. Each answer moves the architecture:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Suggestions by popularity only?" | Yes, popularity | Ranking = frequency + recency weight, computed offline |
| "How many suggestions?" | Top 5–10 | We store only top-K per prefix, not all matches |
| "Latency target?" | < 100ms end-to-end | Everything precomputed — no sorting or DB scan at query time |
| "How fast must trending show up?" | Normal daily, trending ~15 min | A cheap daily batch plus a small stream layer for spikes |
| "Typo/spell correction too?" | Prefix only, English lowercase | A simple prefix key; fuzzy matching is out of scope |
| "Personalization?" | Basic, optional | Global top-K merged with the user's own history |
| "Scale?" | ~100M DAU, ~10 searches/user | Very high read QPS → caching is the whole game |

> **Say:** "I'll build two halves — a fast read path that serves precomputed top-K per prefix, and an offline pipeline that builds that top-K from search logs. Nothing gets sorted at query time."

## Step 2: Requirements

**Functional**
1. Prefix → top 5–10 suggestions, sorted by popularity
2. Trending shows up within ~15 min (the rest daily)
3. Offensive/blocked terms are never suggested
4. (Optional) Logged-in users see their recent searches at the top

**Out of scope:** typo/spell correction, multi-language, the search results page, ads.

**Non-functional — in priority order** (this order drives every later call):
1. **Latency above all** — box fires on *every keystroke*, so slow is worse than none: p99 < 100ms end-to-end, server p99 < 10ms. This is why nothing is computed on the read path.
2. **Availability** — suggestions are a convenience: if down, return an empty list and search still works. Lean on replicas + caches; never let a dead box block a search.
3. **Freshness (eventual)** — trending ≤ 15 min, the rest ≤ 24 hr. Staleness is tolerable → precompute offline instead of counting live.
4. **Scale** — 100M DAU, ~46K QPS avg / 150K peak reads, ~12K search events/sec writes (async). Read QPS, not data size, forces the caching layers.

**CAP choice:** AP. A slightly stale suggestion is fine; a dead box is not → we favour replicas + caches over strict freshness.

## Step 3: Estimation — only the numbers that change the design

- **Read QPS is the whole problem.** 100M DAU × 10 searches × ~6 keystrokes, debounced to ~4 requests → **~4B req/day ≈ 46K QPS avg, ~150K peak**. Can't run a DB query per request in 100ms → forces precompute + cache layers.
- **Data is big enough to shard.** ~100M unique queries → ~1B prefix keys (max 20 chars) × (top 10 × ~30 bytes) = **~300 GB** — too much for one box's RAM → **shard**. Top prefixes carry ~90% of traffic and fit in cache.
- **Live counting is a trap → batch it.** 1B searches/day ≈ **12K events/sec avg (~35K peak)** × 50 bytes = **50 GB/day**. Each search touches ~20 prefixes → live counting = 250K+ writes/sec on hot keys, unworkable → aggregate offline in Spark.

> **Say:** "The read path is the hard part — 150K QPS at 100ms — so I precompute every prefix's top-K into a KV and make each query an O(1) lookup. Counting is a separate, batched problem."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Query log | query_text, user_id, timestamp, region |
| Query stats | query_text, count, last_seen (aggregated) |
| Prefix entry | prefix → list of (query, score), max K |
| Blocklist | offensive terms / patterns |
| User history (optional) | user_id → recent queries |

```mermaid
erDiagram
  QUERY_LOG {
    string query_text PK
    string user_id FK
    datetime timestamp
  }
  QUERY_STATS {
    string query_text PK
    int count
    datetime last_seen
  }
  PREFIX_ENTRY {
    string prefix PK
    string query_text FK
    float score
  }
  BLOCKLIST {
    string term PK
    string pattern
  }
  USER_HISTORY {
    string user_id PK
    string query_text FK
    datetime timestamp
  }
  QUERY_LOG ||--o{ QUERY_STATS : "aggregates (query_text)"
  QUERY_STATS ||--o{ PREFIX_ENTRY : "builds (query_text)"
  BLOCKLIST ||--o{ PREFIX_ENTRY : "filters (term)"
  QUERY_LOG ||--o{ USER_HISTORY : "feeds (user_id)"
```

## Step 5: APIs

```http
GET /suggest?q=ipl%20sc&limit=10&lang=en     → ["ipl score", "ipl schedule", ...]
    Response header: Cache-Control: public, max-age=300

POST /log/search  {query, userId, ts}         → 202 Accepted (async, fire-and-forget)
```

> **Say:** "Suggest is a cacheable GET (browser + CDN); logging is a separate async endpoint so it can never slow the suggest path."

## Step 6: High-level design

Start with the simplest thing that works, then let each requirement knock it over.

**v1 — strawman.** Postgres `query_stats(query, count)`, suggest = `LIKE 'ipl%' ORDER BY count DESC LIMIT 10`, `count+1` per search. Works for FR1–FR3 at small scale. Now break it:

1. **100ms at 150K QPS breaks the live query** — a `LIKE` scan + sort per keystroke never hits p99 100ms. → Precompute each prefix's **top-K into Redis**, put a **CDN** in front → O(1) lookup, not a DB scan.
2. **300 GB won't fit one box.** → **Shard by prefix hash** — each node owns a slice, a lookup still touches one node.
3. **`count+1` per search = write-storm** (250K+ writes/sec on hot keys). → Move counting off the serve path: emit events to **Kafka**, aggregate offline. Kafka also gives two consumers (archive + trending) and 7-day replay.
4. **"Trending in 15 min" is too fast for a daily batch.** → Add a small **stream aggregator** beside the batch that watches short windows and patches only spiking prefixes.

That produces this architecture:

```mermaid
flowchart LR
  C["Client (debounce + local cache)"] --> CDN["CDN (hot prefixes)"]
  CDN --> G["API Gateway"]
  G --> S["Suggest Service"]
  S --> RC[("Redis prefix to top-K")]
  C -- "search event" --> L["Log Service"]
  L --> K[["Kafka search-logs"]]
  K --> SP["Stream aggregator (trending)"]
  K --> S3[("S3 raw logs")]
  S3 --> B["Spark batch job (daily)"]
  B --> BU["Top-K Builder + filter"]
  SP --> BU
  BU --> RC
```

**Flow:** Client debounces 150ms, checks local cache, hits `CDN`. A hot short prefix ("ip") is identical for everyone → CDN serves it, no origin hop. On a miss: `API Gateway` → `Suggest Service` → prefix→top-K lookup in `Redis` → serve-time blocklist → return (nothing sorted/counted). Writes go `Log Service` → `Kafka`, deliberately separate from serve. **Batch:** Kafka → `S3` → daily `Spark` (time-decayed counts, 7–30 days) → `Top-K Builder` (blocklist filter, versioned bulk-load) → Redis. **Trending:** same Kafka → `Flink` 15-min sliding window → Builder → Redis, within minutes.

**What lives where:** **Client debounce + local cache** — 6-keystroke query → ~4 calls (without it QPS jumps ~1.5x). **CDN** — short prefixes identical for all users, 5-min edge cache keeps 50%+ off origin (a server cache can't save the round-trip). **Suggest Service** — stateless; Redis lookup + serve-time blocklist + personalization merge. **Redis** — O(1), sub-ms, prefix-hash sharded; swap to DynamoDB (~5ms) if RAM too costly. **Kafka** — chosen not for throughput but for two consumers (S3 archiver + Flink) + 7-day replay. **S3** — cheap durable archive, Spark input. **Spark (daily)** — 50 GB/day → decayed counts, cheap nightly. **Flink (trending)** — 15-min window, patches only spiking prefixes (vs Spark micro-batch = more lag). **Top-K Builder** — merges batch + trending, blocklist, versioned keys for atomic switch.

**Requirement → component:** FR1 → Client, CDN, Suggest Service, Redis. FR2 → Log Service, Kafka, Spark, Flink, Builder. FR3 → Builder filter + serve-time blocklist. FR4 → Suggest Service + per-user Redis list.

## Step 7: Main flow: user types "ipl"

```mermaid
sequenceDiagram
  participant U as User
  participant CL as Client
  participant CDN as CDN
  participant S as Suggest Service
  participant R as Redis
  U->>CL: types i, p, l
  CL->>CL: debounce 150ms, check local cache for ipl
  CL->>CDN: GET /suggest?q=ipl
  CDN-->>CL: cache hit, top 10
  U->>CL: types ipl sc
  CL->>CDN: GET /suggest?q=ipl sc
  CDN->>S: cache miss
  S->>R: GET prefix ipl sc
  R-->>S: ipl score, ipl schedule
  S-->>CDN: top-K, max-age 300
  CDN-->>CL: suggestions
```

**Rebuild flow:** Kafka → S3 → Spark daily → Builder top 10 per prefix → versioned keys (`v42:prefix:ipl`) → pointer flip `current_version = 42`. Atomic.

## Step 8: Data model & DB choice

List the access patterns first; the right store falls out of each:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Prefix → top-K | one key lookup per keystroke, sub-ms, 150K QPS | **Redis / KV** | O(1) key→value, no joins, shardable by prefix hash, CDN-cacheable |
| Per-user recent searches | append on search, read last 50 for one user | **Redis list** | tiny per-user data, fast push + bounded trim |
| Raw search logs | append-only firehose, read in bulk by the batch job | **S3** | cheapest durable store, perfect for batch scans |
| Aggregated query stats | written by Spark, re-read next run | **Parquet on S3** | columnar, cheap, built for the batch pipeline |

```text
Redis / KV:
  key   = "v42:p:ipl sc"
  value = [["ipl score", 98123], ["ipl schedule", 55120], ...]   (max 10)

query_stats (Spark output, Parquet on S3):
  query_text, count_7d_decayed, last_seen, region
```

- **Read store:** Redis cluster sized for the hot set; if ~300 GB in RAM is too costly, same key→value shape drops onto DynamoDB / Cassandra (~5ms), no code change.
- Keep the **score in the value**, not just the ranked list, so personalization + trending re-merge and re-rank cheaply.

**Why not one database?** Serve path needs sub-ms lookups at 150K QPS → Redis only. Raw logs are a 50 GB/day append-only firehose scanned only in bulk → S3, a tenth the cost. One store = either RAM prices for cold logs or 100ms+ scans on the hot path.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Trie vs precomputed prefix → top-K
**Requirement:** p99 < 100ms over ~300 GB.
Textbook answer is a trie with top-K per node — compact, lookup O(length) — but a live trie is awkward to shard, replicate and update without locking. So **flatten it**: precompute `prefix → top-K` as plain key→value. Lookup becomes O(1), and sharding/replication/CDN caching all come free because it's just a KV. Cost is memory — the same query under every prefix = the 300 GB figure; claw back by capping prefixes at 20–25 chars and dropping below-threshold prefixes.

> **Say:** "Conceptually a trie with top-K per node; I flatten to a KV so sharding, replication and CDN caching come free — I trade memory for operational simplicity."

**Trade-off:** O(1) reads + effortless sharding, paid in memory.

### 9.2 Data collection pipeline and freshness
**Requirement:** trending ≤ 15 min, the rest ≤ 24 hr.
Every search → event: client → Log Service → Kafka. Two jobs read the same stream. **Daily batch** (Spark) recomputes 7–30-day scores with **time decay** — `score = Σ count × 0.9^days_ago` — so last week's hot query fades; accurate, cheap backbone. But a nightly job misses a match-day spike, so a **15-min stream** (Flink) watches sliding windows and patches *only* the spiking prefixes. Builder merges the two.

**Trade-off:** two pipelines, in exchange for cheap bulk accuracy + fast trending.

### 9.3 Latency < 100ms: caching layers
**Requirement:** p99 < 100ms at 150K peak QPS.
No single layer gets there; stack four, each absorbing what the next can't:
1. **Client:** 150ms debounce, local LRU, prefetch ("ip" returns → quietly fetch "ipl").
2. **CDN:** 1–3 char prefixes are hottest + identical for all → `max-age=300` serves most from the edge.
3. **Service in-memory:** top ~100K prefixes in process RAM, saving even the Redis hop.
4. **Redis:** everything else, sub-ms.
Remaining latency is the network → **multi-region**, route to nearest.

**Trade-off:** up to 5 min staleness on cached prefixes, for 50%+ less origin load.

### 9.4 Sharding by prefix
**Requirement:** ~300 GB across nodes, 99.99% availability.
**Range by first char** ("a–c" on one node) is simple but badly skewed — "s" huge, "x" tiny → one node melts. **Hashing the full prefix** (consistent hashing) spreads load evenly, and every request needs exactly one key so we never need a range scan. Hot prefixes like "i"/"ip" get extra replicas + lean on CDN/local cache so one shard isn't hammered.

**Trade-off:** give up range scans (never needed here) for even load.

### 9.5 Personalization and the offensive filter
**Requirement:** FR3 (offensive terms never shown) with personalization inside the latency budget.
**Personalization** is a merge, not a rebuild: keep the user's last 50 searches in a Redis list, blend matching history onto the global top-K at serve time. A personalized response can't be CDN-cached, so only for logged-in users; global part stays cached for everyone else. **Offensive filter** runs twice on purpose: Builder applies blocklist + ML classifier offline (cheap, bulk), Suggest Service applies blocklist again at serve time — so a newly-flagged term vanishes instantly, no rebuild wait.

**Trade-off:** personalized (logged-in) traffic bypasses the CDN, hits origin more.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Prefix → top-K in Redis/KV** | O(1), shardable, CDN friendly | **Live trie:** 300 GB won't fit one box. **DB `LIKE` + sort:** impossible in 100ms. Sacrifice: ~300 GB RAM |
| **Batch + small stream layer** | Batch accurate + cheap, stream only for trending | **Live counter:** 250K+ writes/sec, hot keys. Sacrifice: two pipelines |
| **Kafka for search logs** | Two consumers, 7-day replay | **S3 files:** no 15-min trending. **SQS:** one consumer, no replay. Sacrifice: Kafka ops |
| **Client debounce + CDN cache** | 60–80% of requests never reach origin | **Call per keystroke:** 3–4x QPS, responses race. Sacrifice: 5 min stale |
| **Hash-based sharding** | Even load, single-key lookup | **Range by first letter:** "s" vs "x" skew. Sacrifice: no range scans |
| **Versioned rebuild + pointer flip** | Atomic switch, easy rollback | **In-place overwrite:** half-old data. Sacrifice: 2x storage during rebuild |
| **No Elasticsearch suggester** | KV cheaper + faster for fixed top-K | **Elasticsearch:** good for fuzzy, costly + slow per keystroke |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Redis shard down | No suggestions for some prefixes | Replica failover + CDN/local cache. Empty list, not an error |
| Batch job fails | Suggestions go stale | Old version keeps serving. Alert + retry |
| Bad rebuild | Wrong suggestions | Roll back the version pointer |
| Kafka lag | Trending is late | Acceptable, autoscale consumers |
| Offensive term leak | Brand damage | Serve-time blocklist + CDN purge (9.5) |

## Step 12: How to make it better (say this yourself at the end)

- **Fuzzy / typo:** "iplsc" → "ipl score". Edit-distance-1 variants offline, or Elasticsearch fallback.
- **Region-wise top-K + multi-language:** region in the key (`in:ipl`), Mumbai vs US trends differ.
- **ML ranking:** CTR, freshness, user context → offline model, score in the KV.
- **Abuse:** bots fake trending → per-user dedup + logging rate limit.

## Step 13: Likely follow-up questions

- "How soon does a trending term show?" → ~15 min via stream, the rest via daily batch
- "300 GB in RAM?" → Shard, drop rare prefixes, or disk KV (RocksDB/DynamoDB) + hot cache
- "User-specific suggestions?" → Global top-K + history merge, personalized part not CDN-cached
- **Senior signal:** raise on your own: hot short prefixes ("i", "ip") → hot shard + stampede on CDN miss; one bad rebuild → wrong/offensive suggestions across the product. Fix: request coalescing + replicas, rebuild sanity checks + one-step version rollback.

## 2-minute recap

> Read-heavy, 100ms → nothing computed on the read path. Precompute every prefix's top-K into Redis/KV (flattened trie), O(1). Prefix-hash sharding, CDN + in-memory cache, client 150ms debounce. Write: logs (~12K/sec) → Kafka → S3 → Spark daily (decay) + Flink 15-min trending → Builder (blocklist) → versioned keys + pointer flip. Personalization = global top-K + history merge.

## Checklist

- [ ] I can ask the clarifying questions (K, latency, freshness, personalization) without looking
- [ ] I can explain the trade-off between a trie and a prefix → top-K KV
- [ ] I can draw the data pipeline (logs → Kafka → batch/stream → rebuild)
- [ ] I can tell the 4 caching layers for 100ms latency
- [ ] I can explain prefix sharding and hot prefix handling
- [ ] I can explain the versioned rebuild and atomic pointer flip
- [ ] I can tell the approach for personalization and the offensive filter
- [ ] I can say 3 trade-offs from the decision table without looking
