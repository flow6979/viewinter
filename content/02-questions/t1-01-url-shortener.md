---
title: Design URL Shortener (TinyURL / Bitly)
order: 1
tier: 1
time: 20
patterns: [Caching, ID generation, Read-heavy, Sharding]
topics: [17-unique-id-generation, 05-caching, 04-sharding-consistent-hashing, 07-message-queues-kafka, 02-sql-vs-nosql, 12-blob-storage-cdn]
askedAt: [Google, Amazon, Microsoft, Flipkart, Paytm]
---

# Design URL Shortener (TinyURL / Bitly)

**Ek line me:** lamba URL → chhota code (`bit.ly/aB3x9Z`), click pe redirect. Core challenge: **unique code fast generate karna** aur **huge read traffic ko ms me redirect karna**.

**Is question me interviewer kya check karta hai:** ID generation trade-off (hash vs counter vs pre-generated keys), read-heavy caching, 301 vs 302, scale pe sharding.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Roz kitne naye URLs, clicks?" | 100M URLs/day, read:write ~100:1 | Read path pe cache sabse zaroori |
| "Short code kitna chhota?" | 7 characters | Base62: 3.5 trillion codes |
| "Custom alias (`bit.ly/ipl2026`)?" | Haan, optional | Uniqueness check alag, same table |
| "Links expire hote hain?" | Optional expiry, default kabhi nahi | TTL column + lazy delete |
| "Analytics: clicks, country, device?" | Haan, real-time nahi | Async pipeline |
| "Same long URL → same code?" | Zaroori nahi | Dedup skip, simple design |
| "Login, link edit/delete?" | Basic delete haan, baaki nahi | Out of scope |

> **Bolo:** "2 core flows: create aur redirect. Redirect 100x zyada hai, use fast aur highly available rakhunga. Analytics async."

## Step 2: Requirements

**Functional**
1. Long URL → short URL (optional custom alias + expiry), apna link delete
2. Short URL → original URL pe redirect
3. Basic analytics: click count, country, referrer

**Out of scope:** login UI, link edit, long URL dedup, spam ML.

**Non-functional — priority order me** (har aage ka decision chalata hai):
1. **Redirect latency** — p99 < 50 ms; kisi ke page load ke aage lagta hai → read path cache-first, har click pe disk read nahi.
2. **Redirect availability** — 99.99% (create 99.9%). Redirect toota to bahar maujood har link dead → read path write-path outage me bhi chale.
3. **Uniqueness** — do long URLs kabhi same code na le (chupke galat site). Yahi ek jagah real consistency chahiye.
4. **Scale** — 100M URLs/day, 100:1 read/write, 10 saal retention → ek box + ek table dono toot → KV store + caching.
5. **Analytics eventual** — ~1 min delay theek → async pipeline, redirect budget se bahar.
6. **Non-guessable (optional, poochh lo)** — sequential codes se koi bhi doosron ke links enumerate kar le.

**CAP:** redirect pe AP — stale cache failed redirect se behtar. Consistency sirf create pe (uniqueness): range allocation + conditional insert.

## Step 3: Estimation (sirf jo design badle)

Har number → jo decision wo force karta hai:

- **Writes ~1.2K/sec** (peak ~5K) → ek DB jhel le; create path over-build mat karo.
- **Reads ~120K/sec** (peak ~500K) 100:1 pe → DB ko 500K/sec 50 ms me hit nahi kar sakte → read-through cache design ki reedh.
- **~180 TB** (~500 B × 100M/day × 365 × 10 saal ≈ 365B rows) → ek node pe nahi aayega → shard, aur har lookup code se hai to short_code pe shard.
- **~10B clicks/day** (peak ~500K/sec) → inline writes redirect ka kaam double → queue + OLAP hot path se bahar.
- **62^7 ≈ 3.5T codes** > 365B rows → 7 Base62 chars headroom ke saath; lambe code ki zaroorat nahi.

> **Bolo:** "Create path chhota hai (~1.2K/sec); asli problem 120K+ read QPS aur ~180 TB hai, isliye design heavy caching + short code pe sharded KV store hai."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| URL mapping | short_code, long_url, user_id, created_at, expires_at |
| User (optional) | id, api_key, plan |
| Click event | short_code, timestamp, ip/country, user_agent, referrer |

```mermaid
erDiagram
  USER {
    string id PK
    string plan
  }
  URL_MAPPING {
    string short_code PK
    string user_id FK
    datetime expires_at
  }
  CLICK_EVENT {
    string id PK
    string short_code FK
    string country
  }
  USER ||--o{ URL_MAPPING : "owns (user_id)"
  URL_MAPPING ||--o{ CLICK_EVENT : "generates (short_code)"
```

## Step 5: APIs

```http
POST /urls   {longUrl, customAlias?, expiresAt?}   → 201 {shortUrl, shortCode}
     Header: Authorization: Bearer <apiKey>
GET  /{shortCode}                                  → 302 Location: <longUrl>
DELETE /urls/{shortCode}                           → 204
GET  /urls/{shortCode}/stats                       → {clicks, byCountry, byDay}
```

> **Bolo:** "Redirect plain GET hai, `Location` header ke saath 302. Browser khud original URL pe jata hai."

## Step 6: High-level design — chhote se shuru karo, phir numbers use todein

Sabse simple cheez se shuru karo, phir Step 3 ke har number se use todo:

**v1 — strawman.** Ek service Postgres `urls(short_code PK, long_url)` ke aage: create = DB sequence se agli value → Base62 → insert; redirect = PK lookup → 302. Teeno functional reqs pure; low traffic pe yahi sahi. Ab todo:

1. **500K reads/sec** PK lookup todta hai → aage **Redis read-through cache** (20% links = 80% clicks → 90%+ hit, DB ko sirf misses).
2. **180 TB** single table todta hai → **sharded KV store (Cassandra/DynamoDB), short_code pe partitioned** (lookup pehle se code se → no scatter-gather).
3. **Kai write servers** global DB sequence todte hain (bottleneck + SPOF) → etcd/ZooKeeper se ids ka **pre-allocated range**; server local block se deta, coordinator ko sirf refill pe (~5/sec).
4. **10B clicks/day** inline analytics todta hai → har click **Kafka** pe, async consumer **ClickHouse** me aggregate kare, redirect path se bahar.

Isi reasoning se ye architecture banta hai:

```mermaid
flowchart LR
  C["Client / Browser"] --> LB["Load Balancer + Rate limiter"]
  LB --> W["Write Service"]
  LB --> R["Redirect Service"]
  W --> KZ[("Range counter: etcd / ZooKeeper")]
  W --> DB[("Cassandra / DynamoDB sharded by code")]
  R --> RC[("Redis cache")]
  R --> DB
  R --> K[["Kafka click events"]]
  K --> AN["Analytics consumer"]
  AN --> OL[("ClickHouse / OLAP")]
```

Ek structural choice defend karne layak: **Write aur Redirect alag services** — 100:1 traffic → alag scale, aur redirect ko create-path bugs se isolated rakhna hi us path pe 99.99% dilata hai jo maayne rakhta hai.

**Flow:** Create → Write Service local range se agla id leta (etcd/ZK sirf refill pe, ~5/sec) → Base62 code → `INSERT IF NOT EXISTS` (DB = source of truth); pehla reader cache warm karta. Redirect → Redis hit `302 Location` deta, DB chhua tak nahi (90%+ path). Miss → DB se padho, `SET ... EX 24h`, 302; missing codes negative-cache (short TTL) taaki bad-code toofan DB ko hammer na kare. Wahi redirect ek click Kafka pe daalta aur return; consumer baad me use ClickHouse me drain karta.

**Kya kahan rehta hai:** **DB (Cassandra/DynamoDB)** = `short_code → long_url` source of truth, code pe sharded, ~180 TB — KV linear scale + built-in sharding deta (Postgres = manual); **Range counter (etcd/ZK)** = id blocks, sirf refill pe hit — har write pe coordinate kiye bina collision-free; **Redis** = hot `code → long_url` (TTL 24h) + negative cache — 500K/sec sub-50 ms, 90%+ hit; **Kafka** = click buffer, 2 consumer groups (analytics + abuse), 7-day replay — 10B/day ko redirect path se door rakhta; **ClickHouse** = aggregated analytics — columnar, badi aggregations jo main DB ko kuchal dengi.

## Step 7: Main flow: create aur redirect

```mermaid
sequenceDiagram
  participant U as User
  participant W as Write Service
  participant KZ as etcd counter
  participant DB as Cassandra
  participant R as Redirect Service
  participant RC as Redis
  participant K as Kafka
  U->>W: POST /urls longUrl
  W->>KZ: next range, only when local range khatam
  KZ-->>W: range 1000000 to 1001000
  W->>W: id = next local counter, code = base62 of id
  W->>DB: INSERT code, longUrl IF NOT EXISTS
  W-->>U: 201 shortUrl
  U->>R: GET /aB3x9Z
  R->>RC: GET aB3x9Z
  RC-->>R: miss
  R->>DB: SELECT longUrl WHERE code = aB3x9Z
  R->>RC: SET aB3x9Z longUrl EX 86400
  R->>K: click event async
  R-->>U: 302 Location longUrl
```

## Step 8: Data model & DB choice — store access pattern se chuno

Access patterns likho; har ek se sahi store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| URL mapping (`code → long_url`) | `short_code` se point lookup, no joins, 180 TB | **DynamoDB / Cassandra**, PK `short_code` | huge scale pe single-key reads; built-in sharding aur shard key hi lookup key hai |
| Hot `code → long_url` | 500K reads/sec, sub-50 ms, mostly hot subset | **Redis** (TTL 24h) + negative cache | in-memory speed; 90%+ serve karta jo warna DB kuchal deta |
| Click events | ~500K appends/sec, day/country se aggregate | **Kafka → ClickHouse** | append firehose phir columnar aggregation; hot path pe kabhi query nahi |

```sql
urls(short_code PK, long_url, user_id, created_at, expires_at)
-- custom alias bhi isi table me, short_code = alias
```

Ek access pattern — **short_code se lookup**, bina joins ya multi-row txns — isliye KV store fit, partition key `short_code`. Alias uniqueness conditional write (`IF NOT EXISTS` / `attribute_not_exists`) se.

**Ek DB me kyun nahi?** Mapping = 100M writes/day, 180 TB, no joins → Postgres pe kuch mahino me hand-sharding; KV natural ghar. Click stream = ~500K append-only events/sec sirf aggregate ke roop me padhe jaate → ClickHouse, mapping store nahi. Redis reads ke aage (500K/sec, sub-50 ms) — jo latency disk store de hi nahi sakta. Har store ek access pattern ke shape aur volume se apni jagah kamata hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Short code kaise generate karoge? (sabse important)

**NFR:** uniqueness + non-guessable, bina har write pe coordination.

| Option | Kaise | Problem |
|---|---|---|
| **Hash (MD5/SHA) + first 7 chars** | `base62(md5(longUrl))[0:7]` | Collision → DB check + salt retry, load pe badhte |
| **Global counter + Base62** | DB/Redis `INCR` → Base62 | Bottleneck + SPOF; sequential, guessable |
| **Range allocation (chosen)** | etcd/ZooKeeper har server ko 1000 ids; local counter | Crash pe kuch ids waste; 3.5T me chalta |
| **Pre-generated keys** | Offline random codes `unused_keys` table me | Extra table; "used" mark atomic chahiye |

- Non-guessable: Base62 se pehle **bijective shuffle** (XOR with secret / Feistel cipher). Collision phir bhi nahi.
- Redis `INCRBY` nahi: async failover pe increments kho sakte → same range do baar → duplicate codes. Per-write DB sequence = single-node bottleneck.

> **Bolo:** "Hash me collision, single counter bottleneck. Range allocation collision-free hai, coordination har 1000 writes pe ek baar."

**Trade-off:** crash pe ids waste, codes roughly time-ordered ↔ zero collision, almost zero coordination.

### 9.2 301 vs 302 redirect

**NFR:** analytics accuracy, delete/expiry turant lage.

- **301 (Permanent):** browser cache → load kam, par **analytics miss**, change/delete ka asar nahi.
- **302 (Temporary):** har click server pe → analytics accurate, expiry/delete turant.
- Chosen: **302** (Bitly bhi), analytics requirement hai.

**Trade-off:** zyada server load/cost ↔ analytics aur control.

### 9.3 Read path ko 500K QPS tak kaise le jaoge?

**NFR:** redirect p99 < 50 ms, 99.99% availability.

- **Redis cache** (LRU, TTL 24h), consistent hashing se sharded.
- Viral link (IPL final) → **in-process local cache** (Caffeine, 60 sec), ek Redis node hot na ho.
- Negative caching: missing code bhi 5 min cache, warna random codes DB hammer karein.

**Trade-off:** delete ke baad 60 sec tak purana link (local cache/CDN) ↔ DB load ~10x kam.

### 9.4 Custom alias, expiry aur analytics

**NFR:** alias uniqueness (strong), analytics eventual.

- **Custom alias:** `INSERT ... IF NOT EXISTS`, fail → 409. Generated codes se clash na ho: min length / reserved words.
- **Expiry:** `expires_at` redirect pe check, expired → 410 Gone. Cleanup: Cassandra/DynamoDB **TTL**. Cache TTL = `min(24h, expires_at - now)`.
- **Analytics:** Redirect Service → Kafka batch (async) → consumer enrich (IP → country) → ClickHouse.

**Trade-off:** counts ~1 min late, approximate (at-least-once) ↔ redirect pe zero extra latency.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Range allocation + Base62** (etcd/ZooKeeper) | Collision-free, ~5 calls/sec | **Hash:** retries. **Redis INCRBY:** range repeat. **Alag KGS:** overkill. Sacrifice: crash pe ids waste |
| **302 redirect** | Analytics aur expiry kaam karte | **301:** browser cache, analytics miss. Sacrifice: zyada load |
| **DynamoDB / Cassandra** | Key lookup, 180 TB, built-in sharding | **Postgres:** manual sharding. Sacrifice: ad-hoc queries, multi-row txns nahi |
| **Redis + local cache** | 120K–500K reads/sec, hot links | **Sirf DB replicas:** bahut machines, p99 zyada. Sacrifice: ~60 sec stale + Redis ops |
| **Kafka** for clicks | ~120K events/sec, 2 consumer groups, replay | **SQS:** no replay/multi-consumer, mehenga. **Sync DB counter:** hot key. Sacrifice: Kafka ops |
| **ClickHouse** for analytics | 10B rows/day pe fast aggregations | **Main DB aggregates:** redirect slow. Sacrifice: ek aur store, eventual counts |
| **Sharding by short_code** | Lookup hamesha code se, uniform | **By user_id:** redirect pe scatter-gather. Sacrifice: "user ke links" query scatter |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Redis down | Saara read DB pe | DB replicas + local cache; Redis cluster with replicas |
| etcd / ZooKeeper down | Naye ranges nahi | Servers pe 1–2 ranges buffer; 3–5 node quorum |
| Viral link | Ek Redis key pe lakhon hits | Local cache + CDN |
| Spam / malicious URLs | Phishing links | Rate limit per API key, async Safe Browsing |
| Kafka lag | Analytics late | Redirect pe asar nahi; consumers scale |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Multi-region:** redirect + read replicas har region; writes home region ya region-prefixed ranges
- **CDN edge redirects:** top 1% links Cloudflare Workers/Lambda@Edge pe, latency < 10ms
- **Dedup option:** paid users ke liye same long URL → same code (`hash(longUrl) → code` index)
- Real-time dashboard: Kafka Streams / Flink se 1-min aggregates

## Step 13: Interviewer ke likely follow-up sawal

- "Hash me collision?" → conditional insert, fail → salt ke saath rehash; ya bloom filter pre-check
- "7 chars kyun?" → 62^7 ≈ 3.5T, 365B rows pe 10x headroom
- "Guessable kyun nahi?" → sequential codes se private links scrape; bijective shuffle
- "Delete hua par cache me hai?" → cache key bhi delete; 302 hai, browser cache nahi
- "Exact analytics?" → at-least-once + consumer event_id dedup; usually approximate chalta hai
- **Senior signal:** viral link ki cache entry expire → lakhon requests DB pe (cache stampede). Fix: per-key single-flight, local cache, TTL jitter.

## 2-minute recap (interview se pehle ye padho)

> Ye 100:1 read-heavy system hai, isliye poora design read path ke aas-paas mudta hai. Naive v1 (ek service + Postgres) tab tak theek jab tak 500K reads/sec aur 180 TB use na todein. Codes range allocation se aate — har server etcd/ZooKeeper se 1000 ids ka block leta aur Base62 encode karta (7 chars = 3.5T, 365B rows se zyada) — jo collision-free hai, almost zero coordination, aur alag key-gen service nahi chahiye. Mapping DynamoDB/Cassandra me short_code se keyed, ekmaatra access pattern. Redirect 302 se, 301 se nahi, taaki analytics aur expiry chalte rahein. Reads local cache → Redis → DB, negative caching ke saath taaki bure codes DB ko hammer na karein. Alias conditional insert se; expiry `expires_at` + DB TTL. ~120K clicks/sec Kafka se ClickHouse me, poori tarah redirect path se bahar.

## Checklist

- [ ] Clarifying sawal (scale, alias, expiry, analytics) bina dekhe pooch sakta hoon
- [ ] Code generation ke 3–4 options aur unke trade-offs bata sakta hoon
- [ ] Range allocation kaise kaam karta hai samjha sakta hoon
- [ ] 301 vs 302 ka farak aur apna choice justify kar sakta hoon
- [ ] Storage aur QPS estimation 2 min me kar sakta hoon
- [ ] Read path caching (local + Redis + negative cache) explain kar sakta hoon
- [ ] Short_code pe sharding kyun, ye bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
