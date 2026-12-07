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

**Ek line me:** tum "ipl" type karte ho aur har keystroke pe box **100ms me top 5–10 suggestions** dikhata hai ("ipl score", "ipl 2026 schedule"). Poora interview do waadon pe tika hai: **read path pe zero computation (sab pehle se precomputed), aur phir bhi popularity badalne pe suggestions fresh rahein.**

**Interviewer asal me kya dekhta hai:** kya tum ek blazing-fast read path (precomputed prefix → top-K lookup) ko ek offline pipeline (jo logs se wahi top-K rebuild kare) se alag kar sakte ho — aur caching layer karke 150K QPS pe 100ms budget hit kar sako.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Autocomplete" bade choices chhupaata hai — popularity vs personalization, trending freshness, typos. Har jawab architecture hilaata hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Suggestions sirf popularity pe?" | Haan, popularity | Ranking = frequency + recency weight, offline compute |
| "Kitne suggestions?" | Top 5–10 | Har prefix pe sirf top-K store, saare matches nahi |
| "Latency target?" | < 100ms end-to-end | Sab precomputed — query time pe na sorting na DB scan |
| "Trending query kitni jaldi dikhe?" | Normal daily, trending ~15 min | Sasta daily batch + spike ke liye chhota stream layer |
| "Typo/spell correction bhi?" | Sirf prefix, English lowercase | Simple prefix key, fuzzy out of scope |
| "Personalization?" | Basic, optional | Global top-K + user ki apni history merge |
| "Scale?" | ~100M DAU, ~10 search/user | Bahut high read QPS → caching hi poora khel |

> **Bolo:** "Main do halve banaunga — ek fast read path jo precomputed top-K per prefix serve kare, aur ek offline pipeline jo wo top-K search logs se banaye. Query time pe kuch sort nahi hota."

## Step 2: Requirements

**Functional**
1. Prefix → top 5–10 suggestions, popularity sorted
2. Trending ~15 min me dikhe (baaki daily)
3. Offensive/blocked terms kabhi suggest na hon
4. (Optional) Logged-in users ki recent searches upar

**Out of scope:** typo/spell correction, multi-language, search results page, ads.

**Non-functional — priority order me** (ye order har aage ke decision ko chalata hai):
1. **Latency sabse upar** — box *har keystroke* pe fire hota hai, to slow no suggestion se bura: p99 < 100ms end-to-end, server p99 < 10ms. Isiliye read path pe kuch compute nahi hota.
2. **Availability** — suggestions convenience hain: down ho to empty list, search phir bhi chalti hai. Replicas + caches pe lean; dead box search block na kare.
3. **Freshness (eventual)** — trending ≤ 15 min, baaki ≤ 24 hr. Staleness chalti hai → live count ke bajaye offline precompute.
4. **Scale** — 100M DAU, ~46K QPS avg / 150K peak reads, ~12K search events/sec writes (async). Caching layers data size nahi, read QPS forcing karta hai.

**CAP choice:** AP. Thodi stale suggestion chalegi; down box nahi → strict freshness se zyada replicas + caches.

## Step 3: Estimation (sirf jo design badle)

- **Read QPS hi poori problem hai.** 100M DAU × 10 searches × ~6 keystrokes, debounce se ~4 calls → **~4B req/day ≈ 46K QPS avg, ~150K peak**. Har request pe 100ms me DB query nahi → precompute + cache layers forcing.
- **Data itna bada ki shard karna pade.** ~100M unique queries → ~1B prefix keys (max 20 chars) × (top 10 × ~30 bytes) = **~300 GB** — ek box ki RAM ke liye zyada → **shard**. Top prefixes ~90% traffic le jaate hain aur cache me aa jaate hain.
- **Live counting dhoka hai → batch karo.** 1B searches/day ≈ **12K events/sec avg (~35K peak)** × 50 bytes = **50 GB/day**. Har search ~20 prefixes touch → live counting = 250K+ writes/sec hot keys pe, unworkable → Spark me offline aggregate.

> **Bolo:** "Read path hi mushkil hissa hai — 150K QPS at 100ms — isliye har prefix ka top-K KV me precompute karta hoon aur har query O(1) lookup bana deta hoon. Counting ek alag, batched problem hai."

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

> **Bolo:** "Suggest cacheable GET hai (browser + CDN); logging alag async endpoint taaki wo kabhi suggest path slow na kare."

## Step 6: High-level design

Sabse simple cheez banao, phir har requirement se use todo.

**v1 — strawman.** Postgres `query_stats(query, count)`, suggest = `LIKE 'ipl%' ORDER BY count DESC LIMIT 10`, har search pe `count+1`. Chhote scale pe FR1–FR3 chalta hai. Ab ise todo:

1. **150K QPS pe 100ms budget live query ko todta hai** — per keystroke `LIKE` scan + sort kabhi p99 100ms hit nahi karega. → Har prefix ka **top-K Redis me** precompute, aage **CDN** → O(1) lookup, DB scan nahi.
2. **300 GB ek box me nahi aata.** → **Prefix hash se shard** — har node ek slice, lookup theek ek node touch kare.
3. **Har search pe `count+1` = write-storm** (250K+ writes/sec hot keys pe). → Counting ko serve path se hata do: events **Kafka** me emit, offline aggregate. Kafka do consumers (archive + trending) + 7-day replay bhi deta hai.
4. **"15 min me trending" daily batch ke liye bahut fast hai.** → Batch ke saath chhota **stream aggregator** jo short windows dekhe aur sirf spiking prefixes patch kare.

Isse ye architecture banta hai:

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

**Flow:** Client 150ms debounce, local cache, phir `CDN`. Hot short prefix ("ip") sabke liye same → CDN seedha serve, origin hop nahi. Miss pe: `API Gateway` → `Suggest Service` → `Redis` me prefix→top-K lookup → serve-time blocklist → return (yahan kuch sort/count nahi). Writes `Log Service` → `Kafka`, jaan-boojh ke serve se alag. **Batch:** Kafka → `S3` → roz `Spark` (time-decayed counts, 7–30 din) → `Top-K Builder` (blocklist filter, versioned bulk-load) → Redis. **Trending:** wahi Kafka → `Flink` 15-min sliding window → Builder → Redis, minute bhar me.

**Kya kahan rehta hai:** **Client debounce + local cache** — 6-keystroke query → ~4 calls (iske bina QPS ~1.5x). **CDN** — short prefixes har user ke liye same, 5-min edge cache 50%+ origin se door rakhta hai (server cache round-trip nahi bachata). **Suggest Service** — stateless; Redis lookup + serve-time blocklist + personalization merge. **Redis** — O(1), sub-ms, prefix-hash sharded; RAM mehnga ho to DynamoDB (~5ms) pe swap. **Kafka** — throughput ke liye nahi, do consumers (S3 archiver + Flink) + 7-day replay ke liye. **S3** — sasta durable archive, Spark input. **Spark (daily)** — 50 GB/day → decayed counts, sasta nightly. **Flink (trending)** — 15-min window, sirf spiking prefixes patch (vs Spark micro-batch = zyada lag). **Top-K Builder** — batch + trending merge, blocklist, atomic switch ke liye versioned keys.

**Requirement → component:** FR1 → Client, CDN, Suggest Service, Redis. FR2 → Log Service, Kafka, Spark, Flink, Builder. FR3 → Builder filter + serve-time blocklist. FR4 → Suggest Service + per-user Redis list.

## Step 7: Main flow: user "ipl" type karta hai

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

Pehle access patterns likho; har ek se sahi store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Prefix → top-K | per keystroke ek key lookup, sub-ms, 150K QPS | **Redis / KV** | O(1) key→value, no join, prefix hash se shardable, CDN-cacheable |
| Per-user recent searches | search pe append, ek user ke last 50 read | **Redis list** | chhota per-user data, fast push + bounded trim |
| Raw search logs | append-only firehose, batch job bulk me read kare | **S3** | sabse sasta durable store, batch scans ke liye perfect |
| Aggregated query stats | Spark likhe, agle run me re-read | **Parquet on S3** | columnar, sasta, batch pipeline ke liye bana |

```text
Redis / KV:
  key   = "v42:p:ipl sc"
  value = [["ipl score", 98123], ["ipl schedule", 55120], ...]   (max 10)

query_stats (Spark output, Parquet on S3):
  query_text, count_7d_decayed, last_seen, region
```

- **Read store:** hot set ke liye sized Redis cluster; ~300 GB RAM me mehnga ho to wahi key→value shape DynamoDB / Cassandra (~5ms) pe gir jaata hai, bina code badle.
- Value me sirf ranked list nahi, **score bhi** rakhte hain, taaki personalization + trending sasta re-merge aur re-rank kar sakein.

**Ek hi database kyun nahi?** Serve path ko 150K QPS pe sub-ms lookups chahiye → sirf Redis. Raw logs 50 GB/day append-only firehose, sirf bulk me scan → S3, DB ke daswe hisse me. Ek store = ya cold logs pe RAM ke daam, ya hot path pe 100ms+ scan.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Trie vs precomputed prefix → top-K
**Kaunsi requirement:** ~300 GB pe p99 < 100ms.
Textbook jawab trie with top-K per node — compact, lookup O(length) — par live trie shard/replicate/update karna mushkil (bina lock). Isliye use **flatten** karo: `prefix → top-K` precompute karke plain key→value me. Lookup O(1), aur sharding/replication/CDN caching sab free kyunki ye bas KV hai. Cost memory: wahi query har prefix ke neeche = 300 GB figure; wapas laate hain prefixes 20–25 chars pe cap karke aur threshold se kam count wale drop karke.

> **Bolo:** "Concept trie with top-K per node hi hai; KV me flatten karta hoon taaki sharding, replication, CDN caching free mile — memory ke badle operational simplicity."

**Trade-off:** O(1) reads + aasaan sharding, badle me zyada memory.

### 9.2 Data collection pipeline aur freshness
**Kaunsi requirement:** trending ≤ 15 min, baaki ≤ 24 hr.
Har search → event: client → Log Service → Kafka. Do jobs wahi stream padhte hain. **Daily batch** (Spark) 7–30 din ke scores **time decay** ke saath recompute karta hai — `score = Σ count × 0.9^days_ago` — to pichle hafte hot query neeche jaati hai; accurate, sasti backbone. Par nightly job match-day spike nahi pakadta, isliye **15-min stream** (Flink) sliding windows dekhta hai aur sirf *spiking* prefixes patch karta hai. Builder dono ko merge karta hai.

**Trade-off:** do pipelines, badle me sasti bulk accuracy + fast trending.

### 9.3 Latency < 100ms: caching layers
**Kaunsi requirement:** 150K peak QPS pe p99 < 100ms.
Koi ek layer 100ms tak nahi pahunchati; char stack karo, har ek wo traffic absorb kare jo agla nahi kar sakta:
1. **Client:** 150ms debounce, local LRU, prefetch ("ip" return → chupke se "ipl" bhi fetch).
2. **CDN:** 1–3 char prefixes sabse hot + sabke liye same → `max-age=300` zyadatar edge se serve.
3. **Service in-memory:** top ~100K prefixes process RAM me, Redis hop bhi bacha.
4. **Redis:** baaki sab, sub-ms.
Bachi latency network khud hai → **multi-region**, nearest region pe route.

**Trade-off:** cached prefixes pe 5 min staleness, badle me 50%+ kam origin load.

### 9.4 Sharding by prefix
**Kaunsi requirement:** ~300 GB nodes pe bate, 99.99% availability.
**Range by first char** ("a–c" ek node pe) simple par bura skewed — "s" bada, "x" chhota → ek node melt. **Full prefix hash** (consistent hashing) load even baanta hai, aur har request ko theek ek key chahiye to range scan vaise bhi nahi chahiye. Hot prefixes "i"/"ip" ko extra replicas + CDN/local cache pe lean, taaki ek shard hammer na ho.

**Trade-off:** range scans chhodte hain (yahan kabhi chahiye hi nahi) even load ke liye.

### 9.5 Personalization aur offensive filter
**Kaunsi requirement:** FR3 (offensive terms kabhi na dikhein) aur personalization bhi latency budget me.
**Personalization** merge hai, rebuild nahi: user ke last 50 searches Redis list me, serve time pe matching history ko global top-K ke upar blend. Personalized response CDN-cache nahi hota, isliye sirf logged-in users ke liye; global part baaki sabke liye cached. **Offensive filter** jaan-boojh ke do jagah: Builder offline blocklist + ML classifier (sasta, bulk), Suggest Service serve time pe dobara blocklist — to naya flagged term turant gayab, rebuild wait nahi.

**Trade-off:** personalized (logged-in) traffic CDN bypass karke origin pe zyada hit.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Prefix → top-K in Redis/KV** | O(1), shardable, CDN friendly | **Live trie:** 300 GB ek box me nahi. **DB `LIKE` + sort:** 100ms me impossible. Sacrifice: ~300 GB RAM |
| **Batch + small stream layer** | Batch accurate + sasta, stream sirf trending | **Live counter:** 250K+ writes/sec, hot keys. Sacrifice: do pipelines |
| **Kafka for search logs** | Do consumers, 7-day replay | **S3 files:** 15-min trending nahi. **SQS:** ek consumer, replay nahi. Sacrifice: Kafka ops |
| **Client debounce + CDN cache** | 60–80% requests origin tak nahi | **Har keystroke pe call:** QPS 3–4x, responses race. Sacrifice: 5 min stale |
| **Hash-based sharding** | Even load, single-key lookup | **Range by first letter:** "s" vs "x" skew. Sacrifice: range scan nahi |
| **Versioned rebuild + pointer flip** | Atomic switch, easy rollback | **In-place overwrite:** aadha purana data. Sacrifice: rebuild pe 2x storage |
| **Elasticsearch suggester nahi** | Fixed top-K ke liye KV sasta + fast | **Elasticsearch:** fuzzy ke liye accha, per keystroke costly + slow |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Redis shard down | Kuch prefixes ke suggestions nahi | Replica failover + CDN/local cache. Empty list, error nahi |
| Batch job fail | Suggestions stale | Purana version serve. Alert + retry |
| Bad rebuild | Galat suggestions | Version pointer rollback |
| Kafka lag | Trending late | Acceptable, consumer autoscale |
| Offensive term leak | Brand damage | Serve-time blocklist + CDN purge (9.5) |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Fuzzy / typo:** "iplsc" → "ipl score". Edit-distance-1 variants offline, ya Elasticsearch fallback.
- **Region-wise top-K + multi-language:** key me region (`in:ipl`), Mumbai vs US trends alag.
- **ML ranking:** CTR, freshness, user context → offline model, score KV me.
- **Abuse:** bots fake trending → per-user dedup + logging rate limit.

## Step 13: Interviewer ke likely follow-up sawal

- "Trending term kitni der me?" → Stream se ~15 min, baaki daily batch
- "300 GB RAM me?" → Shard, rare prefixes drop, ya disk KV (RocksDB/DynamoDB) + hot cache
- "User-specific suggestions?" → Global top-K + history merge, personalized part CDN cache nahi
- **Senior signal:** khud bolo: hot short prefixes ("i", "ip") → hot shard + CDN miss pe stampede; ek bad rebuild → poore product me galat/offensive suggestions. Fix: request coalescing + replicas, rebuild sanity checks + one-step version rollback.

## 2-minute recap (interview se pehle ye padho)

> Read-heavy, 100ms → read path pe compute nahi. Har prefix ka top-K precompute karke Redis/KV (flattened trie), O(1). Prefix hash sharding, CDN + in-memory cache, client 150ms debounce. Write: logs (~12K/sec) → Kafka → S3 → Spark daily (decay) + Flink 15-min trending → Builder (blocklist) → versioned keys + pointer flip. Personalization = global top-K + history merge.

## Checklist

- [ ] Clarifying sawal (K, latency, freshness, personalization) bina dekhe pooch sakta hoon
- [ ] Trie vs prefix → top-K KV ka trade-off samjha sakta hoon
- [ ] Data pipeline (logs → Kafka → batch/stream → rebuild) ka diagram bana sakta hoon
- [ ] 100ms latency ke liye 4 caching layers bata sakta hoon
- [ ] Prefix sharding aur hot prefix handling explain kar sakta hoon
- [ ] Versioned rebuild aur atomic pointer flip samjha sakta hoon
- [ ] Personalization aur offensive filter ka approach bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
