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

"Autocomplete" sounds trivial but hides big choices — popularity vs personalization, how fresh trending must be, whether typos count. Each answer below moves the architecture, so pin them down before you draw:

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

**Non-functional — in priority order.** This order drives every later call, so state it deliberately:
1. **Latency above all.** The box fires on *every keystroke*, so a slow suggestion is worse than no suggestion — p99 < 100ms end-to-end, server p99 < 10ms. This single number is why nothing is computed on the read path.
2. **Availability.** Suggestions are a convenience, not the product: if the system is down we return an empty list and search still works. So we lean on replicas + caches and never let a dead box block a search.
3. **Freshness (eventual).** Suggestions can lag reality — trending ≤ 15 min, the rest ≤ 24 hr. Because staleness is tolerable, we can precompute offline instead of counting live.
4. **Scale.** 100M DAU, ~46K QPS avg / 150K peak reads, and ~12K search events/sec of writes (async). The read QPS, not the data size, is what forces the caching layers.

**CAP choice:** AP. A slightly stale suggestion is fine; a dead box is not → we favour replicas + caches over strict freshness.

## Step 3: Estimation — only the numbers that change the design

Don't estimate for its own sake. Compute a number only until it forces a decision, then move on.

- **The read QPS is the whole problem.** 100M DAU × 10 searches × ~6 keystrokes, with debounce collapsing those to ~4 requests, is **~4B requests/day ≈ 46K QPS average, peaking around 150K**. You cannot run a DB query on each of those in 100ms, so *that* number is what forces precomputation plus multiple cache layers in front of it.
- **The data is big but not huge — big enough to shard.** ~100M unique queries expand to ~1B prefix keys (max 20 chars). Each key holds top 10 × ~30 bytes = 300 bytes, so the whole set is **~300 GB** — too much for one box's RAM, which is why we **shard**. The good news: the top prefixes carry ~90% of traffic and fit comfortably in cache.
- **Live counting is a trap; batch it.** Logs are 1B searches/day ≈ **12K events/sec average (~35K peak)** × 50 bytes = **50 GB/day**. Each search touches ~20 prefixes, so counting live would mean 250K+ writes/sec against hot keys — unworkable. Instead we aggregate offline in Spark, which turns a write-storm into a cheap daily job.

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
  QUERY_LOG ||--o{ QUERY_STATS : aggregates
  QUERY_STATS ||--o{ PREFIX_ENTRY : builds
  BLOCKLIST ||--o{ PREFIX_ENTRY : filters
  QUERY_LOG ||--o{ USER_HISTORY : feeds
```

## Step 5: APIs

```http
GET /suggest?q=ipl%20sc&limit=10&lang=en     → ["ipl score", "ipl schedule", ...]
    Response header: Cache-Control: public, max-age=300

POST /log/search  {query, userId, ts}         → 202 Accepted (async, fire-and-forget)
```

> **Say:** "Suggest is a cacheable GET (browser + CDN); logging is a separate async endpoint so it can never slow the suggest path."

## Step 6: High-level design

The clearest way to design this live is to build the simplest thing that works, then let each requirement knock it over. That shows the interviewer you reach for complexity only when a real number demands it.

**v1 — the strawman.** A Postgres table `query_stats(query, count)`, a suggest query of `LIKE 'ipl%' ORDER BY count DESC LIMIT 10`, and `count+1` on every search. This genuinely works for FR1–FR3 at small scale, and saying so is a plus — you don't over-engineer. Now break it, one requirement at a time:

1. **The 100ms budget at 150K QPS breaks the live query.** A `LIKE` scan plus a sort per keystroke, at that QPS, will never hit p99 100ms. → Stop computing on the read path: precompute each prefix's **top-K into Redis** and put a **CDN** in front, so the common case is an O(1) cache lookup, not a DB scan.
2. **300 GB won't fit one box.** The flattened prefix set is too big for a single Redis node. → **Shard by prefix hash**, so each node owns a slice and a lookup still touches exactly one node.
3. **`count+1` on every search is a write-storm.** 250K+ counter writes/sec against hot keys would melt the DB. → Move counting *off* the serve path entirely: emit search events to **Kafka**, then aggregate them offline. Kafka also gives us two consumers (an archive and a trending job) and 7-day replay to recount after a bug.
4. **"Trending in 15 minutes" is too fast for a daily batch.** A nightly rebuild can't surface a spike within 15 min. → Add a small **stream aggregator** beside the batch job that watches short windows and patches only the spiking prefixes.

That reasoning produces this architecture:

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

**Walk one request through it:**
1. **Suggest read.** The `Client` debounces 150ms, checks its local cache, then sends the prefix to the `CDN`. A hot short prefix ("ip", "sw") is the same for everyone, so the CDN serves it directly — no origin hop at all. On a miss, `API Gateway` → `Suggest Service`, which does a prefix→top-K lookup in `Redis`, applies the serve-time blocklist, and returns. Nothing is sorted or counted here.
2. **Log (write).** Every search event goes `Log Service` → `Kafka search-logs`. This counting path is deliberately separate from the serve path, so a surge of logging never slows a suggestion.
3. **Batch path.** `Kafka` → `S3 raw logs` archive → a daily `Spark batch job` computes time-decayed counts over 7–30 days → the `Top-K Builder` builds and blocklist-filters the top-K per prefix and versioned-bulk-loads it into `Redis`.
4. **Trending path.** The same `Kafka` stream also feeds a `Stream aggregator (Flink)` over a 15-min sliding window → `Top-K Builder` → `Redis`, so a spiking query shows up on the very same serve path within minutes.

**What lives where, and why:**
- **Client debounce + local cache** — holds the request for 150ms so a 6-keystroke query becomes ~4 calls, not 6; without it the read QPS jumps ~1.5x for no benefit.
- **CDN** — short prefixes ("a", "ip", "sw") are identical for every user, so a 5-min edge cache keeps 50%+ of traffic from ever reaching the origin. A server-side cache can't help here because it can't save the network round-trip.
- **Suggest Service** — stateless so it scales flat; it only does the Redis lookup, the serve-time blocklist, and (for logged-in users) the personalization merge.
- **Redis (prefix → top-K)** — the hot serve store: O(1), sub-millisecond, sharded by prefix hash. If RAM gets too costly we swap in DynamoDB (~5ms) behind the same interface.
- **Kafka search-logs** — *not* chosen for throughput (~12K/sec is modest); it earns its place because we need two consumers (the S3 archiver and Flink) and 7-day replay to recount after a bad pipeline change.
- **S3 raw logs** — cheap durable archive and the input to the Spark job.
- **Spark batch (daily)** — chews 50 GB/day into decayed counts across ~1B prefix keys; cheap because it runs once a night.
- **Flink (trending)** — a 15-min sliding window that patches only the spiking prefixes. The alternative, a Spark micro-batch every 15 min, adds more lag.
- **Top-K Builder** — merges batch + trending, applies the blocklist, and writes versioned keys for an atomic switch-over.

**Requirement → component map:** FR1 → Client, CDN, Suggest Service, Redis. FR2 → Log Service, Kafka, Spark, Flink, Builder. FR3 → Builder filter + serve-time blocklist. FR4 → Suggest Service + per-user Redis list.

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

Don't start from "which database do I like". List the access patterns first, and the right store falls out of each one:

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

- **Read store:** a Redis cluster sized for the hot set; if the full ~300 GB is too costly to keep in RAM, the same key→value shape drops onto DynamoDB / Cassandra (~5ms) with no code change.
- We keep the **score in the value**, not just the ranked list, so personalization and trending can re-merge and re-rank cheaply.

**Why not just one database for everything?** The serve path needs sub-millisecond key lookups at 150K QPS — that's Redis, and only Redis. The raw logs are a 50 GB/day append-only firehose that's only ever scanned in bulk — that's S3, where it's a tenth of the cost of a database. Forcing both onto one store would mean either paying RAM prices for cold log data, or paying 100ms+ scan latency on the hot path. Splitting them lets each store do the one thing it's good at.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Trie vs precomputed prefix → top-K
**Requirement it serves:** p99 < 100ms over ~300 GB.
The textbook answer is a trie with the top-K cached at each node: it's compact (shared prefixes aren't repeated) and a lookup is O(length). The problem is operational — a live trie is awkward to shard across machines, awkward to replicate, and awkward to update without locking. So I **flatten it**: precompute `prefix → top-K` and store it as plain key→value pairs. Now a lookup is O(1), and sharding, replication and CDN caching all come for free because it's just a KV. The cost is memory: the same query appears under every one of its prefixes, which is exactly the 300 GB figure. I claw some of that back by capping prefixes at 20–25 chars and dropping prefixes whose count is below a threshold (nobody searches them anyway).

> **Say:** "Conceptually it's a trie with top-K per node; I flatten it into a KV so sharding, replication and CDN caching come free — I trade memory for operational simplicity."

**Trade-off:** O(1) reads + effortless sharding, paid for with more memory.

### 9.2 Data collection pipeline and freshness
**Requirement it serves:** trending ≤ 15 min, the rest ≤ 24 hr.
Every search becomes an event: client → Log Service → Kafka. From there two jobs read the same stream. The **daily batch** (Spark) recomputes scores over the last 7–30 days with **time decay** — `score = Σ count × 0.9^days_ago` — so a query that was hot last week naturally fades instead of sticking around forever; this is the accurate, cheap backbone. But a nightly job can't catch a match-day spike, so a **15-min stream** (Flink) watches sliding windows and, when a prefix's recent rate is far above normal, patches *only* those prefixes rather than rebuilding everything. The Top-K Builder merges the two so the serve path sees one combined result.

**Trade-off:** running two pipelines instead of one, in exchange for cheap bulk accuracy plus fast trending.

### 9.3 Latency < 100ms: caching layers
**Requirement it serves:** p99 < 100ms at 150K peak QPS.
No single layer gets you to 100ms at this QPS; you stack four, each absorbing traffic the next can't:
1. **Client:** a 150ms debounce (don't fire per keystroke), a local LRU, and prefetching — when "ip" returns, quietly fetch "ipl" too.
2. **CDN:** 1–3 character prefixes are the hottest and identical for everyone, so `max-age=300` serves most of them from the edge.
3. **Service in-memory:** the top ~100K prefixes held in process RAM, saving even the Redis hop.
4. **Redis:** everything else, sub-millisecond.
Beyond caching, the remaining latency is the network itself, so we run **multi-region** and route users to the nearest region.

**Trade-off:** up to 5 min of staleness on cached prefixes, bought for 50%+ less origin load.

### 9.4 Sharding by prefix
**Requirement it serves:** ~300 GB spread across nodes, 99.99% availability.
Two ways to split the keyspace. **Range by first character** ("a–c" on one node) is simple but badly skewed — "s" is enormous, "x" is tiny — so one node melts while another idles. **Hashing the full prefix** (consistent hashing) spreads load evenly, and because every suggest request needs exactly one prefix key, we never need a range scan anyway. So we hash. The one wrinkle is genuinely hot prefixes like "i" or "ip"; those get extra replicas and lean on the CDN / local cache so a single shard isn't hammered.

**Trade-off:** we give up range scans — which this workload never needs — for even load.

### 9.5 Personalization and the offensive filter
**Requirement it serves:** FR3 (offensive terms never shown) with personalization still inside the latency budget.
**Personalization** is a merge, not a rebuild: we keep the user's last 50 searches in a Redis list and, at serve time, blend matching history on top of the global top-K. The catch is that a personalized response can't be CDN-cached, so we only do it for logged-in users and keep the global part cached for everyone else. The **offensive filter** runs in two places on purpose: the builder applies a blocklist + ML classifier offline (cheap, catches the bulk), and the Suggest Service applies a blocklist again at serve time — so the moment a new term is flagged it vanishes instantly, without waiting for the next rebuild.

**Trade-off:** personalized (logged-in) traffic bypasses the CDN and hits the origin more.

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
