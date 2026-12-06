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

**Non-functional — priority order me.** Ye order har aage ke decision chalata hai, isliye soch-samajh ke bolo:
1. **Redirect pe latency.** Redirect kisi aur ke page load ke aage lagta hai, isliye p99 < 50 ms. Isi wajah se read path cache-first hai — har click pe disk read afford nahi kar sakte.
2. **Redirect pe availability.** Redirect 99.99%, create 99.9%. Create toota to irritating; redirect toota to bahar maujood har link dead ho jaata hai, isliye read path write path ke down hone pe bhi chalna chahiye.
3. **Uniqueness.** Do alag long URLs kabhi same code pe collide na karein, warna chupchap galat site pe bhej denge. Yahi ek jagah hai jaha real consistency chahiye.
4. **Scale.** 100M naye URLs/day, 100:1 read/write, 10 saal retention — itna bada ki ek box aur ek table dono toot jaate, yahi KV store aur caching ki taraf dhakelta hai.
5. **Analytics eventual.** ~1 min delay chalega, isliye analytics async pipeline pe chale aur redirect ke latency budget ko chhue hi na.
6. **Non-guessable (optional, poochh lo).** Sequential codes se koi bhi doosron ke links enumerate kar sakta hai, isliye codes ordered na dikhein.

**CAP choice:** redirect pe AP — thoda stale cache chalega kyunki redirect serve karna use fail karne se hamesha behtar hai. Consistency sirf create path pe laate hain, jaha uniqueness maayne rakhti hai: range allocation + conditional insert.

## Step 3: Estimation (sirf jo design badle)

Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Writes chhote hain; create path over-build mat karo.** 100M/day sirf **~1,200 writes/sec**, peak ~5K/sec. Ek achha DB bhi ise jhel le, isliye pressure create path pe hai *nahi* — ye bolna plus point hai, kyunki tumhe use over-engineer karne se rokta hai.
- **Reads asli load hain, aur cache force karte hain.** 100:1 pe **~120K reads/sec**, peak ~500K/sec. p99 < 50 ms ke liye DB ko 500K baar/sec nahi hit kar sakte, isliye store ke aage read-through cache optional nahi — yahi design ki reedh hai.
- **Storage sharding force karta hai.** ~500 bytes/row × 100M/day × 365 × 10 saal ≈ 365B rows ≈ **~180 TB**. Ek node pe nahi aayega, isliye store ko shard karna hoga — aur kyunki har lookup code se hai, short code pe shard karte hain.
- **Click volume async pipeline force karta hai.** Har redirect ek click event, to **~10B events/day**, peak ~500K/sec. Inhe inline likhna redirect ka kaam double kar dega, isliye ye queue aur OLAP store me jaate hain, hot path se bahar.
- **Code length numbers se nikalta hai.** 62^7 ≈ 3.5T codes, 365B rows se kaafi zyada — to 7 Base62 characters headroom ke saath kaafi, lambe code ki zaroorat nahi.

> **Bolo:** "Create path chhota hai (~1.2K/sec); asli problem 120K+ read QPS aur ~180 TB hai, isliye design heavy caching + short code pe sharded KV store hai."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| URL mapping | short_code, long_url, user_id, created_at, expires_at |
| User (optional) | id, api_key, plan |
| Click event | short_code, timestamp, ip/country, user_agent, referrer |

```mermaid
erDiagram
  USER ||--o{ URL_MAPPING : owns
  URL_MAPPING ||--o{ CLICK_EVENT : generates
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

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir Step 3 ke har number se use todo. Isse interviewer ko dikhta hai ki tum complexity tabhi lete ho jab koi asli requirement maange.

**v1 — strawman.** Ek service Postgres `urls(short_code PK, long_url)` ke aage: create pe DB sequence se agli value lo, Base62 encode karo, insert; redirect pe primary-key lookup aur 302. Ye sach me teeno functional requirements pure karta hai aur ye bolna zaroori hai — low traffic pe yahi sahi design hai. Ab ise ek-ek number se todo:

1. **500K reads/sec PK lookup ko todta hai.** Redirect kisi ke critical path pe hai aur DB ko 500K baar/sec 50 ms ke andar hit nahi kar sakte. → Aage **Redis read-through cache** lagao: 20% links 80% clicks laate hain, to chhota cache 90%+ redirects serve karta hai aur DB ko sirf misses dikhte hain.
2. **180 TB single table ko todta hai.** 10 saal ki rows ek node pe nahi aayengi. → Source of truth **sharded KV store (Cassandra/DynamoDB), short_code pe partitioned** me daalo, kyunki har lookup pehle se code se hai — to sharding se koi scatter-gather nahi aata.
3. **Kai write servers DB sequence ko todte hain.** Create path kai servers pe scale karo to ek global counter bottleneck aur SPOF ban jaata. → Har server ko coordinator (etcd/ZooKeeper) se ids ka **pre-allocated range** do; server apne local block se ids deta aur coordinator ko sirf tab (~5 baar/sec) call karta jab block khatam ho — collision-free, almost zero coordination.
4. **10B clicks/day inline analytics ko todta hai.** Har redirect pe click row likhna redirect ka kaam double kar dega. → Har click **Kafka** pe daalo aur async consumer use **ClickHouse** me aggregate kare, poori tarah redirect path se bahar.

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

Ek structural choice jo pehle hi defend karne layak hai: **Write aur Redirect alag services hain.** Traffic 100:1 hai, to ye alag-alag scale karte hain, aur redirect ko create-path bugs se isolated rakhna hi us path pe 99.99% dilata hai jo sabse zyada maayne rakhta hai.

**Ek request ko diagram me chalao:**
1. **Create.** Client → LB → Write Service. Write Service apni local range se agla id leta (etcd/ZooKeeper range counter ko sirf tab hit karta jab block khatam ho, ~5 calls/sec), use Base62 code me encode karta, phir `code → long_url` DB me `IF NOT EXISTS` ke saath insert karta — DB source of truth hai. Code wapas deta. Cache abhi nahi likhta; pehla reader use warm karta.
2. **Redirect, cache hit.** Client → LB → Redirect Service → Redis. Hit pe turant `302 Location` deta aur DB chhua tak nahi — yahi 90%+ wala path hai jo p99 ko 50 ms ke neeche rakhta.
3. **Redirect, cache miss.** Miss pe Redirect Service DB se `long_url` padhta, use Redis me `SET ... EX 24h` se wapas likhta, aur 302 deta. Missing codes short TTL se negative-cache hote, taaki bure codes ka toofan DB ko hammer na kare.
4. **Analytics, async.** Wahi redirect ek click event Kafka pe daalta aur return ho jaata — analytics ka wait kabhi nahi karta. Consumer baad me Kafka ko ClickHouse me drain karta, to click volume redirect ka ek millisecond bhi nahi khata.

**Kya kahan rehta hai, aur kyun:**
- **DB (Cassandra / DynamoDB)** — `short_code → long_url` ka source of truth, code pe sharded, 10 saal me ~180 TB. Isliye chuna kyunki ekmaatra access pattern key lookup hai; KV store linear scale aur built-in sharding deta hai jaha Postgres me manual sharding karni padti.
- **Range counter (etcd / ZooKeeper)** — har Write Service ko ids ka block deta aur sirf refill pe hit hota (~5 calls/sec). Ye isliye hai ki id generation har write pe coordinate kiye bina collision-free rahe.
- **Redis cache** — hot codes ka `code → long_url` (TTL 24h) + negative cache. Isliye yahan hai kyunki reads 500K/sec hain aur sub-50 ms chahiye; 20% links 80% traffic laate, to hit ratio 90%+.
- **Kafka** — click-events buffer, do consumer groups (analytics loader + abuse detection) ko feed karta, 7-day replay taaki aggregation bug re-run ho sake. Yahi 10B clicks/day ko redirect path se door rakhta.
- **ClickHouse / OLAP** — aggregated analytics (counts, country, day). Columnar store kyunki queries billions rows pe badi aggregations hain, jo main DB ko kuchal dengi.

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

"Mujhe kaunsa DB pasand hai" se mat shuru karo. Access patterns likho, aur har ek se sahi store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| URL mapping (`code → long_url`) | `short_code` se point lookup, no joins, 180 TB | **DynamoDB / Cassandra**, PK `short_code` | huge scale pe single-key reads; built-in sharding aur shard key hi lookup key hai |
| Hot `code → long_url` | 500K reads/sec, sub-50 ms, mostly hot subset | **Redis** (TTL 24h) + negative cache | in-memory speed; 90%+ serve karta jo warna DB kuchal deta |
| Click events | ~500K appends/sec, day/country se aggregate | **Kafka → ClickHouse** | append firehose phir columnar aggregation; hot path pe kabhi query nahi |

```sql
urls(short_code PK, long_url, user_id, created_at, expires_at)
-- custom alias bhi isi table me, short_code = alias
```

Mapping ka theek ek access pattern hai — **short_code se lookup**, bina joins ya multi-row transactions — isliye KV store fit hai aur iska partition key `short_code` hai. Custom-alias uniqueness conditional write (`IF NOT EXISTS` / `attribute_not_exists`) se enforce hoti, taaki do creators same alias claim na kar sakein.

**Sab kuch ek DB me kyun nahi?** Mapping store 100M writes/day aur ek dashak me 180 TB leta — Postgres pe tum kuch mahino me haath se sharding karoge, aur us pe tumhe joins ya ad-hoc queries chahiye hi nahi, isliye KV store uska natural ghar hai. Click stream ek alag shape hai: ~500K append-only events/sec jinhe hum sirf aggregate ke roop me padhte hain, jo ClickHouse ka kaam hai, mapping store ka nahi. Aur Redis reads ke aage baithta hai kyunki wo 500K baar/sec hote hain aur sub-50 ms hone chahiye — jo latency disk store de hi nahi sakta. Har store apni jagah ek access pattern ke shape aur volume se kamata hai.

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
