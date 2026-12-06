---
title: Design a Web Crawler
order: 12
tier: 1
time: 22
patterns: [URL frontier, Politeness, Bloom filter, Dedup, Batch processing]
topics: [07-message-queues-kafka, 12-blob-storage-cdn, 04-sharding-consistent-hashing, 05-caching, 11-rate-limiting, 20-reliability-observability]
askedAt: [Google, Amazon, Microsoft, Meta, Atlassian]
---

# Design a Web Crawler

**Ek line me:** seed URLs se shuru karo, har page download karo, uske links nikalo, aur bahar ki taraf crawl karte raho — search engine (Google) jaise ke liye **1B pages**. Poora interview teen waadon pe tika hai: **crawl fast ho, polite ho (kisi site ko hammer na kare), aur duplicates pe kabhi effort waste na ho.**

**Interviewer asal me kya dekhta hai:** kya tum wo URL frontier design kar sakte ho jo priority aur politeness ko balance kare, billions-scale pe URLs aur content dedup kare bina exact set ke, apni choices ko estimation se back karo, aur traps, slow sites aur node crashes ke baad bhi crawl zinda rakho.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Web crawler" 100-page scraper se Google ke indexer tak kuch bhi ho sakta hai, isliye pehle scope pin karo. Neeche har jawab architecture hilaata hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Purpose? Search indexing ya specific data?" | Search engine indexing | Sirf HTML, aur indexer ke liye poora page store |
| "Kitne pages, kitne time me?" | 1B pages, ~1 mahina | ≈ 400 pages/sec → distributed fetchers, ek box nahi |
| "Sirf HTML ya images/PDF bhi?" | Sirf HTML | Fetch time pe content-type filter |
| "robots.txt, politeness?" | Haan, zaroori | Per-domain queue + delay — ye frontier ko shape karta hai |
| "Recrawl / freshness?" | Haan, popular pages jaldi | Priority scoring + recrawl scheduler |
| "JS-rendered pages?" | Out of scope / brief | Headless-browser pool mention karke aage |
| "Duplicate content?" | Haan | Hash + simhash dedup, sirf URL dedup nahi |

> **Bolo:** "Ye ek pipeline hai — frontier → fetch → parse → dedup → store — jisme nikle links wapas frontier me behte hain. Do mushkil hisse politeness aur dedup hain."

## Step 2: Requirements

**Functional** (user = search/indexing team)
1. Seed URLs → fetch, links nikaalo, aage crawl
2. Indexer raw HTML + metadata padh sake
3. robots.txt aur crawl-delay hamesha follow
4. Pages change rate ke hisaab se recrawl

**Out of scope:** JS rendering, images/PDF, login pages, indexing/ranking.

**Non-functional — priority order me.** Ye order poore frontier design ko chalata hai, isliye soch-samajh ke bolo:
1. **Politeness hard rule hai, nice-to-have nahi.** Ek domain pe max ~1 req/sec, ya jo robots crawl-delay kahe. Violate karo to IP-ban aur legal exposure — isliye politeness throughput se *upar* hai, aur frontier isi ke aas-paas bana hai.
2. **Throughput.** 1B / 30 din ≈ 400 pages/sec avg, ~1K peak, aur horizontally scale hona hi hai — ek machine ye nahi kar sakti, isliye fetchers distributed.
3. **Efficiency.** Duplicate URL fetch < ~1%, aur duplicate *content* kabhi store ya index nahi — same page dobara fetch karna scarce politeness budget waste karta hai aur storage bloat.
4. **Robustness.** Bad HTML, crawler traps, aur crashes se crawl na ruke, aur koi URL kabhi lost na ho (lease se).
5. **Freshness.** News ~15 min, baaki ~1 mahina — recency kuch sites ke liye doosron se kahin zyada maayne rakhti hai.

**CAP choice:** AP. Duplicate ya thodi late crawl chalegi; rukna nahi. Politeness strong honi chahiye, par hum use domains shard karke *node-local* banate hain — to global lock ke bina ek strong per-domain guarantee milti hai.

## Step 3: Estimation (sirf jo design badle)

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Rate machine count tay karta hai, CPU nahi.** 1B / 30 din ≈ 33M/day ≈ **~400 pages/sec**, peak ~1,000/sec. Ek fetch 500ms–2s hai aur lagbhag poora network wait, to kaam I/O-bound hai, CPU-bound nahi: per machine ~500 async connections (~300 pages/sec each) ke saath sirf **~5–10 fetcher machines** chahiye, safety ke liye 20 keh do. Isiliye fetchers async hain — threads zyadatar network ka wait karte idle baithte.
- **Storage S3 pe jaati hai kyunki DB use sasta nahi rakh sakta.** 100 KB/page × 1B = **100 TB** raw HTML (~25 TB compressed). Itne immutable blobs S3 pe hain, database pe nahi.
- **Seen-URL set subtle wala hai.** ~10B links seen × 50 bytes = 500 GB exact set ke liye — har node ki RAM me rakhne ke liye bada. Ek **Bloom filter** 1% false-positive (~10 bits/URL) pe use ~12 GB karta hai, jo RAM me *aa jaata* hai. Yahi ek trade — ~1% missed URLs accept karo 40x memory bachane ke liye — hi poori wajah hai ki hum Bloom se dedup karte hain.
- **Supporting numbers:** bandwidth 400 × 100 KB = **40 MB/s ≈ 320 Mbps** (mamuli); metadata ~10B URLs × ~100 bytes ≈ **1 TB** at ~2–5K writes/sec with sirf key lookups — jo seedha wide-column store ki taraf ishaara karta hai, relational ki nahi.

> **Bolo:** "Bottleneck network aur politeness hai, CPU nahi, isliye async fetchers; aur exact seen-set 500 GB hai, isliye Bloom filter se dedup karke ~1% miss accept karta hoon."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| URL record | url, url_hash, domain, priority, last_crawled_at, next_crawl_at, status, depth |
| Page | url_hash, s3_path, content_hash, simhash, http_status, fetched_at |
| Domain | domain, robots_rules, crawl_delay, last_fetch_at, ip |
| Frontier item | url, priority, domain (queue me) |

```mermaid
erDiagram
  DOMAIN ||--o{ URL_RECORD : contains
  DOMAIN ||--o{ FRONTIER_ITEM : schedules
  URL_RECORD ||--|| FRONTIER_ITEM : enqueues
  URL_RECORD ||--|| PAGE : stores
```

## Step 5: APIs

Internal system, public API nahi:

```http
POST /seeds            {urls: [...]}                  → 202 (frontier me add)
GET  /crawl/status     ?url=https://example.com/a      → {lastCrawled, status, s3Path}
POST /crawl/priority   {domain, boost}                 → 200 (news sites boost)

Event: page.fetched  {urlHash, s3Path, contentHash}    → Kafka topic for indexer
```

> **Bolo:** "Focus contracts pe: frontier enqueue/dequeue aur page.fetched event."

## Step 6: High-level design

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har requirement se use todo. Isse interviewer ko dikhta hai ki tum complexity tabhi lete ho jab koi asli number maange.

**v1 — strawman.** Ek machine ek loop chalati hai: URLs ka in-memory queue, in-memory `seen` set, fetch → parse → naye links enqueue, pages local disk pe. Ye sach me ~1M pages tak chalta hai. Ab ise ek-ek requirement se todo:

1. **400–1K pages/sec ek blocking loop se nahi aa sakti.** Ek machine serially fetch karti bahut slow hai, aur threads network wait pe idle. → Machines par kai **async fetcher workers**, har ek ~500 open connections ke saath.
2. **Kai fetchers politeness todte hain.** Agar koi bhi fetcher koi bhi URL utha le, to do ek hi domain ko ek saath hit karke 1 req/sec rule tod denge. → **Frontier ko domain-sharded** banao: ek domain hamesha ek node pe rahe, taaki uska rate limit locally enforce ho bina distributed lock.
3. **In-memory `seen` set fit nahi hota.** 10B URLs exact 500 GB hai. → Use ek **Bloom filter** (~12 GB) se replace karo, frontier nodes ke saath sharded.
4. **Local disk 100 TB nahi rakh sakti, aur indexer ko pages chahiye.** → Raw HTML **S3** me likho, aur ~1 TB per-page metadata ek wide-column **KV (Cassandra)** me rakho.
5. **Fetcher ke andar parsing do failure domains ko jodti hai, aur parser bug matlab sab kuch dobara fetch.** → Fetch aur parse ke beech **Kafka** lagao, jo ek doosra consumer group (indexer) aur 7-day replay deta hai taaki parser fix ek bhi page re-download kiye bina re-run ho sake.

Isi reasoning se ye architecture banta hai:

```mermaid
flowchart LR
  SD["Seed URLs"] --> F["URL Frontier (priority + per-domain queues)"]
  F --> FE["Fetcher workers (async)"]
  FE --> DNS[("DNS cache")]
  FE --> RB[("robots.txt cache")]
  FE --> WEB["Internet"]
  FE --> S3[("S3 raw HTML")]
  FE --> K[["Kafka page-fetched"]]
  K --> PA["Parser + Link Extractor"]
  PA --> CD["Content Dedup (simhash)"]
  PA --> UF["URL Filter + Bloom filter"]
  UF --> F
  CD --> MD[("Metadata DB Cassandra")]
  K --> IX["Indexer (downstream)"]
```

**Ek request ko diagram me chalao:**
1. **Schedule.** `Seed URLs` `URL Frontier` me jaate hain, jo priority *aur* per-domain politeness ke hisab se URL `Fetcher workers` ko deta hai — kisi domain ka agla URL tabhi release karta hai jab us domain ka delay beet chuka ho.
2. **Fetch (write).** Ek `Fetcher` pehle `DNS cache` aur `robots.txt cache` dekhta hai (dono warna har page pe use rokte), phir `Internet` se page kheenchta hai, raw HTML `S3` me likhta hai, aur ek event `Kafka page-fetched` me bhejta hai. Wo parse *nahi* karta — wo alag stage hai.
3. **Parse + discover.** `Kafka` → `Parser + Link Extractor`. Parser links nikalta hai, unhe absolute + normalize karta hai, aur `URL Filter + Bloom filter` ko deta hai; sirf genuinely unseen URLs wapas `URL Frontier` me loop karte hain, aur isi se crawl bina re-crawl kiye expand hota hai.
4. **Dedup + store.** Parser `Content Dedup (simhash)` ko bhi feed karta hai, taaki near-identical pages do baar store na hon; bache pages ka metadata `Metadata DB (Cassandra)` me jaata hai. Alag se, `Indexer` wahi Kafka topic apne consumer group ke roop me padhta hai.

**Kya kahan rehta hai, aur kyun:**
- **URL Frontier** — dimaag: kya crawl karna aur kab. Priority queues *aur* per-domain politeness queues rakhta hai, domain se sharded hai (to politeness local), aur disk-backed (RocksDB) kyunki billions pending URLs RAM me nahi reh sakte.
- **Fetcher workers** — async HTTP, har ek ~500 connections, ek timeout, 5 MB cap, aur redirect limit; async kyunki kaam network-wait hai, CPU nahi.
- **DNS + robots.txt cache** — DNS resolution 10–200ms hai aur robots.txt ek alag fetch; dono cache karna (robots ~24 hr) hi fetchers ko idle ke bajaye busy rakhta hai.
- **Kafka page-fetched** — throughput ke liye *nahi* (~1K/sec mamuli); jagah isliye banata hai kyunki wo fetch ko parse se decouple karta hai (parser crash fetching nahi rok sakta), do consumer groups (parser + indexer) deta hai, aur bug ke baad bina re-fetch re-parse ke liye 7-day replay. SQS/SNS wo replay nahi dete.
- **URL Filter + Bloom** — pehle dekhe URLs, blocked domains, aur trap patterns hataata hai. Bloom filter frontier nodes ke saath sharded hai (~12 GB / N nodes), to alag Redis operate nahi karna.
- **S3** — ~100 TB raw HTML blobs, sasta aur durable.
- **Metadata DB (Cassandra)** — ~1 TB per-page metadata, write-heavy, key-lookup access — bilkul wahi jiske liye wide-column store bana hai.

**Requirement → component map:** FR1 → Frontier, Fetchers, Parser, URL Filter. FR2 → S3, Kafka, Metadata DB. FR3 → robots cache + per-domain queues. FR4 → `next_crawl_at` + Frontier priority.

## Step 7: Main flow: ek URL crawl karna

```mermaid
sequenceDiagram
  participant F as Frontier
  participant W as Fetcher
  participant D as DNS cache
  participant R as robots cache
  participant S as Site
  participant S3 as S3
  participant P as Parser
  W->>F: dequeue next URL from a ready domain
  F-->>W: https://example.com/page1
  W->>R: allowed for example.com/page1
  R-->>W: yes, crawl delay 1s
  W->>D: resolve example.com
  D-->>W: 93.184.216.34
  W->>S: GET /page1
  S-->>W: 200 HTML
  W->>S3: put raw HTML
  W->>P: page.fetched event via Kafka
  P->>P: extract links, normalize, simhash
  P->>F: enqueue new unseen URLs
```

## Step 8: Data model & DB choice

Pehle access patterns likho, aur har store apni line se niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Per-URL / per-page metadata | billions rows, write-heavy, `url_hash` se lookup | **Cassandra** | wide-column writes linearly scale, built-in sharding, joins ki zaroorat nahi |
| Raw HTML bytes | write once, indexer bulk me read | **S3 (WARC batches)** | sabse sasta durable blob store; chhote pages batch karo taaki S3 flood na ho |
| Seen-URL membership | per extracted link ek check, ~billions | **Bloom filter (RAM)** | 500 GB exact → 12 GB probabilistic, O(1), frontier ke saath |
| Pending URLs + per-domain state | priority se enqueue/dequeue, per-domain next-fetch time | **RocksDB (frontier)** | billions ke liye disk-backed queues, heads memory me |

```text
url_records (Cassandra, partition key = url_hash):
  url_hash, url, domain, priority, depth, status, last_crawled_at, next_crawl_at, content_hash

domains (Cassandra, next_allowed_fetch_at frontier node ki memory me):
  domain, robots_txt, crawl_delay_ms, next_allowed_fetch_at

S3 layout:
  s3://crawl/2026/10/03/<url_hash>.html.gz
```

- **Cassandra** metadata rakhta hai: billions rows, write-heavy, aur sirf key se read — to uski linear write scaling aur built-in sharding fit hai, aur relational DB ke joins ki kami nahi khalti.
- **S3** raw HTML rakhta hai, par chhote pages ko bade **WARC files** me batch karte hain kyunki millions tiny objects S3 pe slow aur mehnge hain.
- **Bloom filter** har frontier node pe in-memory rehta hai (sirf us node ke apne domains), hourly S3 snapshot ke saath taaki crash pe reload ho.

**Sab kuch ek database me kyun nahi?** Yahan teen data shapes isse zyada alag nahi ho sakte: seen-set ko per link 12 GB in-RAM membership check chahiye (Bloom), raw pages ek 100 TB write-once blob store hain (S3), aur metadata ek billions-row key-lookup table hai (Cassandra). Raw HTML ko Cassandra me daalna uski storage phoda dega aur write path barbaad kar dega; seen-set ko database me daalna matlab billions disk reads jahan ek RAM bit-check kaafi hai. Har store wahi ek access pattern ke liye chuna hai jo wo serve karta hai, aur koi store share nahi karta jab zaroorat na ho.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 URL Frontier: priority + politeness
**Kaunsi requirement:** politeness (hard rule) aur phir bhi throughput.
Frontier ko do goals satisfy karne hain jo ek-doosre ko kheenchte hain — important pages pehle crawl karo, par ek domain ki rate kabhi cross na karo — isliye classic **Mercator** design use do level ki queues me baanta hai:
1. **Front queues (priority):** har naye URL ko score karo (PageRank, domain importance, freshness need) aur high / medium / low queue me daalo; selector high se kahin zyada uthata hai, to important pages lead karte hain.
2. **Back queues (politeness):** ek per-domain FIFO + ek **min-heap** `(next_allowed_time, domain)` pe keyed. Fetcher wo domain pop karta hai jiska next-allowed time aa gaya, theek ek URL fetch karta hai, aur `next_allowed_time = now + crawl_delay` set karta hai. Yahi 1 req/sec rule ko umeed ke bajaye mechanically guarantee karta hai.

```mermaid
flowchart LR
  IN["New URLs"] --> PR["Prioritizer"]
  PR --> H["High queue"]
  PR --> M["Medium queue"]
  PR --> L["Low queue"]
  H --> RT["Router by domain"]
  M --> RT
  L --> RT
  RT --> D1["Queue: flipkart.com"]
  RT --> D2["Queue: wikipedia.org"]
  D1 --> HP["Min-heap next fetch time"]
  D2 --> HP
  HP --> W["Fetchers"]
```

Frontier **domain hash se sharded** hai taaki ek domain hamesha ek node pe rahe — yahi politeness ko local banata hai aur humein distributed lock pooch hi bachata hai. Aur kyunki billions pending URLs lakhon per-domain queues me bate hain, queues disk-backed (RocksDB) hain sirf heads memory me; Kafka yahan fit nahi hota thik isliye kyunki humein utni independent per-domain queues chahiye, mutthi bhar topics nahi.

### 9.2 URL dedup: Bloom filter
**Kaunsi requirement:** duplicate fetch < ~1%.
URL frontier me aane se pehle humein pata hona chahiye "ye dekha?" — par iska imaandar jawab, ek exact 500 GB set, per link consult karne ke liye bada hai. Do steps ise solve karte hain. Pehle **normalize** karo taaki trivially-alag URLs ek key me collapse hon: host lowercase, default port hatao, `#fragment` hatao, query params sort karo, aur `utm_*` jaisa tracking junk strip karo. Phir **Bloom filter** se poocho: `mightContain(url)` jo "nahi" kahe matlab *pakka* naya, enqueue; "haan" matlab *shayad* seen, skip. Filter false-positive de sakta (~1% genuinely naye URLs skip ho jaate — acceptable) par kabhi false-negative nahi, to jise wo naya kahe use hum kabhi re-crawl nahi karte. Jab sach me certainty chahiye (jaise recrawl decision), Bloom positive ek exact Cassandra lookup trigger karta hai.

### 9.3 Content dedup: hash aur simhash
**Kaunsi requirement:** duplicate content kabhi store ya index na ho.
URL dedup kaafi nahi — ~30% web duplicate ya mirror content hai jo alag URLs pe serve hota hai. Isliye hum *content* bhi dedup karte hain, do layers me. **Exact** duplicates ke liye page hash karte hain (SHA-256 / MD5); hash pehle se ho to dobara store nahi, bas canonical copy se link. **Near-duplicates** ke liye — wahi article alag ads ya timestamps me lipta — exact hash fail hota hai, isliye 64-bit **SimHash** compute karte hain aur Hamming distance ≤ 3 wale pages ko same maante hain. Page ka apna `<link rel="canonical">` hint bhi respect karte hain.

### 9.4 Crawler traps aur bad sites
**Kaunsi requirement:** robustness — crawl kabhi atke nahi.
Web traps se bhara hai jo naive crawler ko hamesha ke liye phansa sakte hain, isliye har dimension bound karte hain. **Infinite URL spaces** — calendars jo `/2026/10/04` forever chalein, session IDs, `?page=1..∞` — ko **max depth**, **max URL length** (~2,000 chars), per cycle **max pages per domain**, aur repeating path segments (`/a/b/a/b/a/b`) detect karke contain karte hain. **Slow ya hostile servers** ko 10s timeout, max response size, aur error rate badhne pe per-domain back-off se handle karte hain. Known spam/malicious domains blocklist pe.

**Trade-off:** depth aur page-count limits matlab kuch genuine deep pages chhoot jaate hain.

### 9.5 Recrawl aur freshness
**Kaunsi requirement:** news ~15 min, baaki ~1 mahina.
Pages bahut alag-alag rate pe badalte hain, isliye fixed recrawl interval waste hai. Har URL ka `next_crawl_at` hota hai (news homepage har 15 min, blog post mahina), aur use **adaptive** banate hain: recrawl same `content_hash` paaye to interval double, content badla to aadha — to stable pages rare checks ki taraf aur volatile frequent ki taraf drift karte hain. Bandwidth budget waste na ho isliye **conditional GET** (`If-Modified-Since` / `ETag`) use karte hain: unchanged page bina body 304 return karta hai. Due URLs priority ke saath frontier me wapas aate hain, aur `sitemap.xml` ka `lastmod` ek extra freshness signal hai.

**Trade-off:** bandwidth budget known pages recrawl aur naye pages discover ke beech split hota hai.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Two-level frontier** | Important pehle, politeness guaranteed | **Single FIFO:** ek domain ke hazaron URLs, hammering. Sacrifice: complex logic |
| **Frontier shard by domain hash** | Politeness ek node pe, lock nahi | **URL hash:** distributed lock/rate limit. Sacrifice: uneven load |
| **Bloom filter for URL seen** | 10B URLs ~12 GB, O(1) | **Exact set:** ~500 GB. **DB lookup per link:** billions of reads. Sacrifice: ~1% miss |
| **SimHash for near-dup** | Alag ads/timestamps pe bhi pakde | **Exact hash only:** near-dups miss. Sacrifice: false duplicate |
| **S3 for raw HTML** | 100 TB sasta, durable, batch read | **DB blob:** costly, bloat. Sacrifice: WARC batching chahiye |
| **Cassandra for URL metadata** | ~1 TB, 2–5K writes/sec, built-in sharding | **Sharded Postgres:** 10B rows manual sharding, transactions nahi chahiye. Sacrifice: no joins |
| **Kafka between fetch and parse** | Do consumer groups, 7-day replay | **Fetcher me parse:** parser crash = fetch ruka. **SQS:** replay nahi. Sacrifice: ~1K/sec ke liye cluster |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Fetcher crash | In-flight URLs lost | Frontier lease/visibility timeout, ack nahi → wapas queue |
| DNS slow / down | Fetch rukte hain | Local cache, multiple resolvers, enqueue pe DNS prefetch |
| Site 5xx / timeout | Retries se site aur dabe | Per-domain backoff, max 3 retries, phir low priority |
| Frontier node down | Uske domains crawl nahi | Disk-backed queues + replica, consistent hashing se reassign |
| Bloom filter lost | Duplicate crawl | S3 snapshot se reload |
| Hot domain (wikipedia) | Queue bahut lambi | Allowed ho to multiple IPs/connections |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **JS rendering:** headless Chrome pool, sirf jahan HTML khaali (mehnga).
- **Geo-distributed fetchers:** site ke region ke paas → latency + bandwidth kam.
- **Smarter priority:** PageRank + click data + change rate → ML crawl scheduling.
- **WARC + compaction:** chhote pages bade files me → S3 cost kam.

## Step 13: Interviewer ke likely follow-up sawal

- "Mirror sites ka duplicate?" → SHA exact, SimHash near-dup
- "Infinite calendar pages?" → Max depth, max pages/domain, URL length limit
- "Page update hua?" → Adaptive recrawl + conditional GET
- **Senior signal:** khud bolo: bottleneck CPU nahi, politeness + DNS hai; bada domain apne frontier node pe hot, node crash pe uske domains ruk jaate hain. Fix: leased dequeue (ack nahi → URL wapas), disk-backed queues + consistent hashing reassignment, per-domain error rate pe auto back-off.

## 2-minute recap (interview se pehle ye padho)

> Seeds → frontier → fetchers → S3 → Kafka → parser → dedup → frontier. ~400 pages/sec, 100 TB, bottleneck network + politeness. Two-level frontier (priority + per-domain min-heap), domain-sharded. URL dedup = normalize + Bloom; content = SHA + SimHash. Traps → limits. Cassandra metadata. Adaptive recrawl + conditional GET.

## Checklist

- [ ] 1B pages ka throughput, storage aur machines ka estimate bina dekhe kar sakta hoon
- [ ] Two-level URL frontier (priority + politeness) ka diagram bana sakta hoon
- [ ] Frontier ko domain se shard karne ka reason bata sakta hoon
- [ ] URL normalization aur Bloom filter dedup samjha sakta hoon
- [ ] Exact hash vs SimHash content dedup ka farak bata sakta hoon
- [ ] Crawler traps ke 3 defenses bol sakta hoon
- [ ] Recrawl freshness (adaptive interval, conditional GET) explain kar sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
