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

"Autocomplete" chhota lagta hai par bade choices chhupaata hai — popularity vs personalization, trending kitni fresh, typo count hoga ya nahi. Neeche har jawab architecture hilaata hai, isliye draw karne se pehle pin karo:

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

**Non-functional — priority order me.** Ye order har aage ke decision ko chalata hai, isliye soch-samajh ke bolo:
1. **Latency sabse upar.** Box *har keystroke* pe fire hota hai, to slow suggestion no suggestion se bura hai — p99 < 100ms end-to-end, server p99 < 10ms. Yahi ek number wajah hai ki read path pe kuch compute nahi hota.
2. **Availability.** Suggestions convenience hain, product nahi: system down ho to empty list dete hain aur search phir bhi chalti hai. Isliye replicas + caches pe lean karte hain, dead box kabhi search block na kare.
3. **Freshness (eventual).** Suggestions reality se lag kar sakti hain — trending ≤ 15 min, baaki ≤ 24 hr. Staleness chalti hai, isiliye live count karne ke bajaye offline precompute kar sakte hain.
4. **Scale.** 100M DAU, ~46K QPS avg / 150K peak reads, aur ~12K search events/sec writes (async). Caching layers data size nahi, read QPS forcing karta hai.

**CAP choice:** AP. Thodi stale suggestion chalegi; down box nahi → strict freshness se zyada replicas + caches.

## Step 3: Estimation (sirf jo design badle)

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Read QPS hi poori problem hai.** 100M DAU × 10 searches × ~6 keystrokes, aur debounce unhe ~4 calls me collapse kar deta hai, matlab **~4B requests/day ≈ 46K QPS average, peak ~150K**. In me se har ek pe 100ms me DB query nahi chala sakte, isliye *yahi* number precomputation + aage multiple cache layers forcing karta hai.
- **Data bada hai par huge nahi — bas itna ki shard karna pade.** ~100M unique queries expand hote hain ~1B prefix keys me (max 20 chars). Har key me top 10 × ~30 bytes = 300 bytes, to poora set **~300 GB** — ek box ki RAM ke liye zyada, isliye **shard** karte hain. Achhi baat: top prefixes ~90% traffic le jaate hain aur cache me aaram se aa jaate hain.
- **Live counting dhoka hai; batch karo.** Logs 1B searches/day ≈ **12K events/sec average (~35K peak)** × 50 bytes = **50 GB/day**. Har search ~20 prefixes touch karti hai, to live counting matlab 250K+ writes/sec hot keys pe — unworkable. Isliye Spark me offline aggregate karte hain, jo write-storm ko ek sasti daily job bana deta hai.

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

> **Bolo:** "Suggest cacheable GET hai (browser + CDN); logging alag async endpoint taaki wo kabhi suggest path slow na kare."

## Step 6: High-level design

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har requirement se use todo. Isse interviewer ko dikhta hai ki tum complexity tabhi lete ho jab koi asli number maange.

**v1 — strawman.** Ek Postgres table `query_stats(query, count)`, suggest query `LIKE 'ipl%' ORDER BY count DESC LIMIT 10`, aur har search pe `count+1`. Ye sach me chhote scale pe FR1–FR3 chalta hai, aur ye bolna plus point hai — tum over-engineer nahi karte. Ab ise ek-ek requirement se todo:

1. **150K QPS pe 100ms budget live query ko todta hai.** Per keystroke `LIKE` scan + sort, us QPS pe, kabhi p99 100ms hit nahi karega. → Read path pe compute band karo: har prefix ka **top-K Redis me** precompute karo aur aage **CDN** lagao, taaki common case O(1) cache lookup ho, DB scan nahi.
2. **300 GB ek box me nahi aata.** Flattened prefix set ek Redis node ke liye bada hai. → **Prefix hash se shard** karo, taaki har node ek slice ka maalik ho aur lookup ab bhi theek ek node touch kare.
3. **Har search pe `count+1` ek write-storm hai.** 250K+ counter writes/sec hot keys pe DB ko mel dega. → Counting ko serve path se *hata do*: search events **Kafka** me emit karo, phir offline aggregate karo. Kafka do consumers (archive + trending) aur bug ke baad recount ke liye 7-day replay bhi deta hai.
4. **"15 min me trending" daily batch ke liye bahut fast hai.** Nightly rebuild spike ko 15 min me surface nahi kar sakta. → Batch job ke saath ek chhota **stream aggregator** lagao jo short windows dekhe aur sirf spiking prefixes patch kare.

Isi reasoning se ye architecture banta hai:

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

**Ek request ko diagram me chalao:**
1. **Suggest read.** `Client` 150ms debounce karta hai, local cache dekhta hai, phir prefix `CDN` ko bhejta hai. Hot short prefix ("ip", "sw") sabke liye same hai, to CDN use seedha serve karta hai — origin hop bilkul nahi. Miss pe `API Gateway` → `Suggest Service`, jo `Redis` me prefix→top-K lookup karta hai, serve-time blocklist lagata hai aur return karta hai. Yahan kuch sort ya count nahi hota.
2. **Log (write).** Har search event `Log Service` → `Kafka search-logs` me jaata hai. Ye counting path jaan-boojh ke serve path se alag hai, taaki logging ka surge kabhi suggestion slow na kare.
3. **Batch path.** `Kafka` → `S3 raw logs` archive → roz `Spark batch job` 7–30 din ke time-decayed counts nikalta hai → `Top-K Builder` har prefix ka top-K banata + blocklist filter karke `Redis` me versioned bulk load karta hai.
4. **Trending path.** Wahi `Kafka` stream ek `Stream aggregator (Flink)` ko bhi feed karta hai jo 15-min sliding window pe chalta hai → `Top-K Builder` → `Redis`, to spiking query usi serve path pe minute bhar me dikhne lagti hai.

**Kya kahan rehta hai, aur kyun:**
- **Client debounce + local cache** — request ko 150ms rok ke rakhta hai, to 6-keystroke query ~4 calls banti hai, 6 nahi; iske bina read QPS ~1.5x badh jaata bina kisi fayde ke.
- **CDN** — short prefixes ("a", "ip", "sw") har user ke liye bilkul same hain, to 5-min edge cache 50%+ traffic ko origin tak pahuchne hi nahi deta. Server-side cache yahan madad nahi karta kyunki wo network round-trip nahi bachata.
- **Suggest Service** — stateless taaki flat scale ho; sirf Redis lookup, serve-time blocklist, aur (logged-in users ke liye) personalization merge karta hai.
- **Redis (prefix → top-K)** — serve ka hot store: O(1), sub-millisecond, prefix hash se sharded. RAM zyada mehnga lage to same key→value shape DynamoDB (~5ms) pe chala jaata hai, bina code badle.
- **Kafka search-logs** — throughput ke liye *nahi* chuna (~12K/sec mamuli hai); jagah isliye banata hai kyunki humein do consumers (S3 archiver + Flink) aur pipeline change ke baad recount ke liye 7-day replay chahiye.
- **S3 raw logs** — sasta durable archive aur Spark job ka input.
- **Spark batch (daily)** — 50 GB/day ko ~1B prefix keys ke decayed counts me badalta hai; sasta kyunki raat me ek baar chalta hai.
- **Flink (trending)** — 15-min sliding window jo sirf spiking prefixes patch karta hai. Alternative, har 15 min Spark micro-batch, zyada lag deta hai.
- **Top-K Builder** — batch + trending merge karta hai, blocklist lagata hai, aur atomic switch ke liye versioned keys likhta hai.

**Requirement → component map:** FR1 → Client, CDN, Suggest Service, Redis. FR2 → Log Service, Kafka, Spark, Flink, Builder. FR3 → Builder filter + serve-time blocklist. FR4 → Suggest Service + per-user Redis list.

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

"Mujhe kaunsa DB pasand hai" se mat shuru karo. Pehle access patterns likho, aur har ek se sahi store apne aap niklega:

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

- **Read store:** hot set ke liye sized Redis cluster; agar poora ~300 GB RAM me rakhna mehnga ho, to wahi key→value shape DynamoDB / Cassandra (~5ms) pe gir jaata hai bina code badle.
- Value me sirf ranked list nahi, **score bhi** rakhte hain, taaki personalization aur trending sasta re-merge aur re-rank kar sakein.

**Sab kuch ek hi database me kyun nahi?** Serve path ko 150K QPS pe sub-millisecond key lookups chahiye — wo Redis hai, sirf Redis. Raw logs 50 GB/day ka append-only firehose hai jo sirf bulk me scan hota hai — wo S3 hai, jahan ye DB ke daswe hisse me padta hai. Dono ko ek store pe daalna matlab ya to cold log data pe RAM ke daam dena, ya hot path pe 100ms+ scan latency jhelna. Alag karne se har store wahi ek kaam karta hai jisme wo accha hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Trie vs precomputed prefix → top-K
**Kaunsi requirement:** ~300 GB pe p99 < 100ms.
Textbook jawab ek trie hai jisme har node pe top-K cached ho: compact (shared prefixes repeat nahi hote) aur lookup O(length). Problem operational hai — live trie machines pe shard karna mushkil, replicate karna mushkil, aur bina lock kiye update karna mushkil. Isliye main use **flatten** karta hoon: `prefix → top-K` precompute karke plain key→value pairs me rakhta hoon. Ab lookup O(1), aur sharding, replication, CDN caching sab free kyunki ye bas ek KV hai. Cost memory hai: wahi query apne har prefix ke neeche aati hai, jo bilkul wahi 300 GB figure hai. Thodi memory wapas laata hoon prefixes 20–25 chars pe cap karke aur threshold se kam count wale prefixes drop karke (unhe koi search karta hi nahi).

> **Bolo:** "Concept trie with top-K per node hi hai; KV me flatten karta hoon taaki sharding, replication, CDN caching free mile — memory ke badle operational simplicity leta hoon."

**Trade-off:** O(1) reads + aasaan sharding, badle me zyada memory.

### 9.2 Data collection pipeline aur freshness
**Kaunsi requirement:** trending ≤ 15 min, baaki ≤ 24 hr.
Har search ek event banta hai: client → Log Service → Kafka. Wahan se do jobs wahi stream padhte hain. **Daily batch** (Spark) last 7–30 din ke scores **time decay** ke saath recompute karta hai — `score = Σ count × 0.9^days_ago` — to pichle hafte hot query naturally neeche jaati hai, hamesha chipki nahi rehti; yeh accurate, sasti backbone hai. Par nightly job match-day spike nahi pakad sakta, isliye ek **15-min stream** (Flink) sliding windows dekhta hai aur jab kisi prefix ka recent rate normal se bahut upar ho to sirf *un* prefixes ko patch karta hai, poora rebuild nahi. Top-K Builder dono ko merge karta hai taaki serve path ko ek combined result mile.

**Trade-off:** ek ke bajaye do pipelines, badle me sasti bulk accuracy + fast trending.

### 9.3 Latency < 100ms: caching layers
**Kaunsi requirement:** 150K peak QPS pe p99 < 100ms.
Is QPS pe koi ek layer 100ms tak nahi pahunchati; char stack karte ho, har ek wo traffic absorb karta hai jo agla nahi kar sakta:
1. **Client:** 150ms debounce (per keystroke fire mat karo), ek local LRU, aur prefetching — jab "ip" return ho, chupke se "ipl" bhi fetch kar lo.
2. **CDN:** 1–3 character prefixes sabse hot aur sabke liye same, to `max-age=300` zyadatar edge se serve karta hai.
3. **Service in-memory:** top ~100K prefixes process RAM me, Redis hop bhi bacha.
4. **Redis:** baaki sab, sub-millisecond.
Caching ke aage bachi latency network khud hai, isliye **multi-region** chalaate hain aur users ko nearest region pe route karte hain.

**Trade-off:** cached prefixes pe 5 min tak staleness, badle me 50%+ kam origin load.

### 9.4 Sharding by prefix
**Kaunsi requirement:** ~300 GB nodes pe bate, 99.99% availability.
Keyspace split karne ke do tareeke. **Range by first character** ("a–c" ek node pe) simple hai par bura skewed — "s" bada, "x" chhota — to ek node melt aur doosra idle. **Full prefix hash** (consistent hashing) load even baant deta hai, aur kyunki har suggest request ko theek ek prefix key chahiye, range scan ki zaroorat vaise bhi nahi. Isliye hash karte hain. Ek dikkat genuinely hot prefixes jaise "i" ya "ip" ki hai; unhe extra replicas milte hain aur wo CDN / local cache pe lean karte hain taaki ek shard hammer na ho.

**Trade-off:** range scans chhodte hain — jo is workload ko kabhi chahiye hi nahi — even load ke liye.

### 9.5 Personalization aur offensive filter
**Kaunsi requirement:** FR3 (offensive terms kabhi na dikhein) aur personalization bhi latency budget me.
**Personalization** ek merge hai, rebuild nahi: user ke last 50 searches Redis list me rakhte hain aur serve time pe matching history ko global top-K ke upar blend karte hain. Dikkat ye ki personalized response CDN-cache nahi ho sakta, isliye sirf logged-in users ke liye karte hain aur global part baaki sabke liye cached rakhte hain. **Offensive filter** jaan-boojh ke do jagah chalta hai: Builder offline blocklist + ML classifier lagata hai (sasta, bulk pakadta hai), aur Suggest Service serve time pe dobara blocklist lagata hai — to jaise hi koi naya term flag ho, wo turant gayab, agle rebuild ka wait kiye bina.

**Trade-off:** personalized (logged-in) traffic CDN bypass karke origin pe zyada hit karta hai.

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
