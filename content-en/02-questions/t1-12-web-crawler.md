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

**In one line:** start from seed URLs, download each page, extract its links, and keep crawling outward — **1B pages** for a search engine like Google. The whole interview comes down to three promises: **the crawl is fast, it is polite (never hammers a site), and it never wastes effort on duplicates.**

**What the interviewer is really testing:** can you design the URL frontier that balances priority against politeness, dedup URLs and content at billions-scale without an exact set, back your choices with estimation, and keep the crawl alive through traps, slow sites, and node crashes.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Web crawler" spans a 100-page scraper to Google's indexer, so pin the scope. Each answer moves the architecture:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Purpose? Search indexing or specific data?" | Search engine indexing | HTML only, and we store the full page for the indexer |
| "How many pages, in how long?" | 1B pages, ~1 month | ≈ 400 pages/sec → distributed fetchers, not one box |
| "Only HTML, or images/PDF too?" | Only HTML | A content-type filter at fetch time |
| "robots.txt, politeness?" | Yes, required | A per-domain queue + delay — this shapes the frontier |
| "Recrawl / freshness?" | Yes, popular pages sooner | Priority scoring + a recrawl scheduler |
| "JS-rendered pages?" | Out of scope / brief | Acknowledge a headless-browser pool and move on |
| "Duplicate content?" | Yes | Hash + simhash dedup, not just URL dedup |

> **Say:** "It's a pipeline — frontier → fetch → parse → dedup → store — with the extracted links flowing back into the frontier. The two hard parts are politeness and dedup."

## Step 2: Requirements

**Functional** (user = search/indexing team)
1. Seed URLs → fetch, extract links, keep crawling
2. The indexer can read raw HTML + metadata
3. robots.txt and crawl-delay are always followed
4. Pages are recrawled based on their change rate

**Out of scope:** JS rendering, images/PDF, login pages, indexing/ranking.

**Non-functional — in priority order** (this drives the whole frontier design):
1. **Politeness is a hard rule.** Max ~1 req/sec per domain, or the robots crawl-delay. Violate it → IP-banned + legally exposed, so politeness *outranks* throughput and the frontier is built around it.
2. **Throughput** — 1B / 30 days ≈ 400 pages/sec avg, ~1K peak, must scale horizontally → fetchers distributed.
3. **Efficiency** — duplicate URL fetches < ~1%, duplicate *content* never stored/indexed; re-fetching wastes the scarce politeness budget and bloats storage.
4. **Robustness** — bad HTML, traps, crashes must not stop the crawl; no URL ever lost (via a lease).
5. **Freshness** — news ~15 min, the rest ~1 month.

**CAP choice:** AP. A duplicate or slightly late crawl is fine; stopping is not. Politeness needs to be strong, but we make it *node-local* by sharding domains — so we get a strong per-domain guarantee without a global lock.

## Step 3: Estimation — only the numbers that change the design

- **The rate sets the machine count, not the CPU.** 1B / 30 days ≈ 33M/day ≈ **~400 pages/sec**, peak ~1,000/sec. A fetch is 500ms–2s, almost all network wait → I/O-bound: ~500 async connections/machine (≈300 pages/sec each) → only **~5–10 fetchers** (call it 20 for safety). This is why fetchers are async — threads would idle on the network.
- **Storage → S3, a DB can't hold it cheaply.** 100 KB/page × 1B = **100 TB** raw HTML (~25 TB compressed) — immutable blobs belong on S3.
- **The seen-URL set is the subtle one.** ~10B links × 50 bytes = 500 GB exact — too big for RAM on every node. A **Bloom filter** at 1% FP (~10 bits/URL) → ~12 GB, which fits. That trade — ~1% missed URLs for 40x memory — is the whole reason we dedup with Bloom.
- **Supporting:** bandwidth 400 × 100 KB = **40 MB/s ≈ 320 Mbps** (modest); metadata ~10B URLs × ~100 bytes ≈ **1 TB** at ~2–5K writes/sec, key lookups only → wide-column, not relational.

> **Say:** "The bottleneck is network and politeness, not CPU, so I use async fetchers; and the exact seen-set is 500 GB, so I dedup with a Bloom filter and accept ~1% misses."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| URL record | url, url_hash, domain, priority, last_crawled_at, next_crawl_at, status, depth |
| Page | url_hash, s3_path, content_hash, simhash, http_status, fetched_at |
| Domain | domain, robots_rules, crawl_delay, last_fetch_at, ip |
| Frontier item | url, priority, domain (in the queue) |

```mermaid
erDiagram
  DOMAIN {
    string domain PK
    string robots_rules
    int crawl_delay
  }
  URL_RECORD {
    string url_hash PK
    string domain FK
    string status
    int depth
  }
  FRONTIER_ITEM {
    string url_hash FK
    string domain FK
    int priority
  }
  PAGE {
    string url_hash FK
    string s3_path
    string content_hash
  }
  DOMAIN ||--o{ URL_RECORD : "contains (domain)"
  DOMAIN ||--o{ FRONTIER_ITEM : "schedules (domain)"
  URL_RECORD ||--|| FRONTIER_ITEM : "enqueues (url_hash)"
  URL_RECORD ||--|| PAGE : "stores (url_hash)"
```

## Step 5: APIs

Internal system, no public API:

```http
POST /seeds            {urls: [...]}                  → 202 (add to frontier)
GET  /crawl/status     ?url=https://example.com/a      → {lastCrawled, status, s3Path}
POST /crawl/priority   {domain, boost}                 → 200 (news sites boost)

Event: page.fetched  {urlHash, s3Path, contentHash}    → Kafka topic for indexer
```

> **Say:** "Focus on the contracts: frontier enqueue/dequeue and the page.fetched event."

## Step 6: High-level design

Start with the simplest thing that works, then let each requirement knock it over.

**v1 — strawman.** One machine in a loop: in-memory URL queue, in-memory `seen` set, fetch → parse → enqueue new links, pages to local disk. Works up to ~1M pages. Now break it:

1. **400–1K pages/sec can't come from one blocking loop.** → Many **async fetcher workers** across machines, each ~500 open connections.
2. **Many fetchers break politeness** — two could hit one domain at once. → Make the **frontier domain-sharded**: a domain always lives on one node, rate limit enforced locally, no distributed lock.
3. **The in-memory `seen` set doesn't fit** (10B URLs = 500 GB). → Replace with a **Bloom filter** (~12 GB), sharded alongside frontier nodes.
4. **Local disk can't hold 100 TB, and the indexer needs the pages.** → Raw HTML to **S3**, ~1 TB per-page metadata in a wide-column **KV (Cassandra)**.
5. **Parsing inside the fetcher couples two failure domains; a parser bug means re-fetching everything.** → Put **Kafka** between fetch and parse → a second consumer group (indexer) + 7-day replay so a parser fix re-runs without re-downloading a page.

That produces this architecture:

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

**Flow:** `Seed URLs` enter the `URL Frontier`, which hands URLs to `Fetcher workers` by priority *and* per-domain politeness — releasing a domain's next URL only once its delay elapses. A `Fetcher` checks the `DNS cache` + `robots.txt cache` (both would otherwise stall it), pulls the page from the `Internet`, writes raw HTML to `S3`, and emits to `Kafka page-fetched` — it does *not* parse. `Kafka` → `Parser + Link Extractor`: extracts links, makes them absolute + normalized, passes to `URL Filter + Bloom filter`; only genuinely unseen URLs loop back into the `URL Frontier`. The parser also feeds `Content Dedup (simhash)` so near-identical pages aren't stored twice; surviving metadata → `Metadata DB (Cassandra)`. Independently the `Indexer` reads the same Kafka topic as its own consumer group.

**What lives where:** **URL Frontier** — the brain: priority queues *and* per-domain politeness queues, sharded by domain (politeness local), disk-backed (RocksDB) since billions of pending URLs can't live in RAM. **Fetcher workers** — async HTTP, ~500 connections each, timeout, 5 MB cap, redirect limit; async because the work is network-wait. **DNS + robots.txt cache** — DNS is 10–200ms, robots is a separate fetch; caching both (robots ~24 hr) keeps fetchers busy. **Kafka page-fetched** — not for throughput (~1K/sec trivial) but to decouple fetch from parse (a parser crash can't stop fetching), give two consumer groups (parser + indexer), and 7-day replay to re-parse after a bug without re-fetching (SQS/SNS lack replay). **URL Filter + Bloom** — drops seen URLs, blocked domains, trap patterns; Bloom sharded with frontier nodes (~12 GB / N), no separate Redis. **S3** — ~100 TB raw HTML, cheap + durable. **Metadata DB (Cassandra)** — ~1 TB, write-heavy, key-lookup — what wide-column is built for.

**Requirement → component:** FR1 → Frontier, Fetchers, Parser, URL Filter. FR2 → S3, Kafka, Metadata DB. FR3 → robots cache + per-domain queues. FR4 → `next_crawl_at` + Frontier priority.

## Step 7: Main flow: crawling one URL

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

List the access patterns first, and each store falls out of its own line:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Per-URL / per-page metadata | billions of rows, write-heavy, lookup by `url_hash` | **Cassandra** | wide-column scales writes linearly, built-in sharding, no joins needed |
| Raw HTML bytes | write once, read in bulk by the indexer | **S3 (WARC batches)** | cheapest durable blob store; batch small pages so S3 isn't flooded |
| Seen-URL membership | one check per extracted link, ~billions | **Bloom filter (RAM)** | 500 GB exact → 12 GB probabilistic, O(1), lives with the frontier |
| Pending URLs + per-domain state | enqueue/dequeue by priority, per-domain next-fetch time | **RocksDB (frontier)** | disk-backed queues for billions, heads in memory |

```text
url_records (Cassandra, partition key = url_hash):
  url_hash, url, domain, priority, depth, status, last_crawled_at, next_crawl_at, content_hash

domains (Cassandra, next_allowed_fetch_at in the frontier node's memory):
  domain, robots_txt, crawl_delay_ms, next_allowed_fetch_at

S3 layout:
  s3://crawl/2026/10/03/<url_hash>.html.gz
```

- **Cassandra** for metadata: billions of rows, write-heavy, read only by key → linear write scaling + built-in sharding fit, and joins aren't missed.
- **S3** for raw HTML, batching small pages into big **WARC files** since millions of tiny objects are slow/costly on S3.
- The **Bloom filter** lives in RAM on each frontier node (just that node's domains), with an hourly S3 snapshot for crash reload.

**Why not one database?** Three very different shapes: the seen-set needs a 12 GB in-RAM check per link (Bloom), raw pages are 100 TB write-once blobs (S3), metadata is a billions-row key-lookup table (Cassandra). Raw HTML in Cassandra would explode storage and ruin its write path; the seen-set in a DB would mean billions of disk reads where a RAM bit-check suffices. Each store serves its one access pattern.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 URL Frontier: priority + politeness
**Requirement:** politeness (the hard rule) while still hitting throughput.
Two goals pull against each other — crawl important pages first, never exceed a domain's rate — so the classic **Mercator** design splits into two queue levels:
1. **Front queues (priority):** each URL scored (PageRank, domain importance, freshness) → high / medium / low; the selector pulls from high far more often.
2. **Back queues (politeness):** per-domain FIFO + a **min-heap** keyed on `(next_allowed_time, domain)`. A fetcher pops the domain whose time has arrived, fetches exactly one URL, sets `next_allowed_time = now + crawl_delay` — guaranteeing 1 req/sec mechanically, not by hope.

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

The frontier is **sharded by domain hash** so a domain always lives on one node — that makes politeness local, no distributed lock. With billions of pending URLs across hundreds of thousands of per-domain queues, queues are disk-backed (RocksDB), heads in memory; Kafka doesn't fit because we need that many independent queues, not a handful of topics.

### 9.2 URL dedup: Bloom filter
**Requirement:** duplicate fetches < ~1%.
Before a URL enters the frontier: "have we seen this?" — but an exact 500 GB set is too big per link. Two steps. **Normalize** so trivially-different URLs collapse: lowercase host, drop default port, drop `#fragment`, sort query params, strip `utm_*`. Then the **Bloom filter**: `mightContain` returning no = *definitely* new → enqueue; yes = *probably* seen → skip. It false-positives (~1% of new URLs skipped — acceptable) but never false-negatives, so we never re-crawl something it calls new. When certainty is needed (recrawl decision), a Bloom positive triggers an exact Cassandra lookup.

### 9.3 Content dedup: hash and simhash
**Requirement:** duplicate content is never stored or indexed.
URL dedup isn't enough — ~30% of the web is duplicate/mirrored content at different URLs. Two layers. **Exact** duplicates: hash the page (SHA-256 / MD5); if seen, link to the canonical copy instead of storing again. **Near-duplicates** (same article, different ads/timestamps): exact hash fails, so compute a 64-bit **SimHash** and treat Hamming distance ≤ 3 as same. Also respect the page's `<link rel="canonical">`.

### 9.4 Crawler traps and bad sites
**Requirement:** robustness — the crawl never gets stuck.
Bound every dimension. **Infinite URL spaces** (calendars going `/2026/10/04` forever, session IDs, `?page=1..∞`): contain with **max depth**, **max URL length** (~2,000 chars), **max pages per domain** per cycle, and repeating path-segment detection (`/a/b/a/b/a/b`). **Slow/hostile servers:** 10s timeout, max response size, per-domain back-off when error rate climbs. Known spam/malicious domains → blocklist.

**Trade-off:** depth and page-count limits miss some genuine deep pages.

### 9.5 Recrawl and freshness
**Requirement:** news ~15 min, the rest ~1 month.
Pages change at wildly different rates → a fixed interval is wasteful. Each URL carries `next_crawl_at` (news homepage 15 min, blog post monthly), made **adaptive**: same `content_hash` on recrawl → double the interval, changed → halve it, so stable pages drift to rare checks and volatile to frequent. Use a **conditional GET** (`If-Modified-Since` / `ETag`): unchanged → 304, no body. Due URLs re-enter the frontier with priority; `sitemap.xml`'s `lastmod` is an extra signal.

**Trade-off:** the bandwidth budget splits between recrawling known pages and discovering new ones.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Two-level frontier** | Important first, politeness guaranteed | **Single FIFO:** thousands of one domain's URLs, hammering. Sacrifice: complex logic |
| **Frontier shard by domain hash** | Politeness on one node, no lock | **URL hash:** distributed lock/rate limit. Sacrifice: uneven load |
| **Bloom filter for URL seen** | 10B URLs in ~12 GB, O(1) | **Exact set:** ~500 GB. **DB lookup per link:** billions of reads. Sacrifice: ~1% missed |
| **SimHash for near-dup** | Catches dups despite ads/timestamps | **Exact hash only:** near-dups missed. Sacrifice: false duplicates |
| **S3 for raw HTML** | 100 TB cheap, durable, batch reads | **DB blob:** costly, bloat. Sacrifice: needs WARC batching |
| **Cassandra for URL metadata** | ~1 TB, 2–5K writes/sec, built-in sharding | **Sharded Postgres:** manual sharding of 10B rows, transactions not needed. Sacrifice: no joins |
| **Kafka between fetch and parse** | Two consumer groups, 7-day replay | **Parse in fetcher:** parser crash = fetching stops. **SQS:** no replay. Sacrifice: a cluster for ~1K/sec |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Fetcher crash | In-flight URLs lost | Frontier lease/visibility timeout, no ack → back to queue |
| DNS slow / down | Fetches stall | Local cache, multiple resolvers, DNS prefetch on enqueue |
| Site 5xx / timeout | Retries pile on the site | Per-domain backoff, max 3 retries, then low priority |
| Frontier node down | Its domains not crawled | Disk-backed queues + replica, reassign via consistent hashing |
| Bloom filter lost | Duplicate crawls | Reload from S3 snapshot |
| Hot domain (wikipedia) | Queue very long | Multiple IPs/connections if allowed |

## Step 12: How to make it better (say this yourself at the end)

- **JS rendering:** headless Chrome pool, only where HTML comes back empty (costly).
- **Geo-distributed fetchers:** near the site's region → less latency + bandwidth.
- **Smarter priority:** PageRank + click data + change rate → ML crawl scheduling.
- **WARC + compaction:** pack small pages into big files → lower S3 cost.

## Step 13: Likely follow-up questions

- "Duplicate content from mirror sites?" → SHA for exact, SimHash for near-dup
- "Infinite calendar pages?" → Max depth, max pages/domain, URL length limit
- "A page was updated?" → Adaptive recrawl + conditional GET
- **Senior signal:** raise on your own: the bottleneck is politeness + DNS, not CPU; a big domain makes its frontier node hot, and a node crash stalls its domains. Fix: leased dequeue (no ack → URL returns), disk-backed queues + consistent-hashing reassignment, auto back-off on per-domain error rate.

## 2-minute recap

> Seeds → frontier → fetchers → S3 → Kafka → parser → dedup → frontier. ~400 pages/sec, 100 TB, bottleneck network + politeness. Two-level frontier (priority + per-domain min-heap), domain-sharded. URL dedup = normalize + Bloom; content = SHA + SimHash. Traps → limits. Cassandra metadata. Adaptive recrawl + conditional GET.

## Checklist

- [ ] I can estimate throughput, storage and machines for 1B pages without looking
- [ ] I can draw the two-level URL frontier (priority + politeness) diagram
- [ ] I can tell the reason for sharding the frontier by domain
- [ ] I can explain URL normalization and Bloom filter dedup
- [ ] I can tell the difference between exact hash and SimHash content dedup
- [ ] I can say 3 defenses against crawler traps
- [ ] I can explain recrawl freshness (adaptive interval, conditional GET)
- [ ] I can say 3 trade-offs from the decision table without looking
