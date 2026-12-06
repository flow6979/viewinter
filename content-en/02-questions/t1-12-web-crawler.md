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

"Web crawler" spans everything from a 100-page scraper to Google's indexer, so pin the scope first. Each answer below moves the architecture:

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

**Non-functional — in priority order.** This order drives the whole frontier design, so state it deliberately:
1. **Politeness is a hard rule, not a nice-to-have.** Max ~1 req/sec per domain, or whatever the robots crawl-delay says. Violate it and you get IP-banned and legally exposed — so politeness *outranks* throughput, and the frontier is built around it.
2. **Throughput.** 1B / 30 days ≈ 400 pages/sec average, ~1K peak, and it must scale horizontally — one machine can't do this, so fetchers are distributed.
3. **Efficiency.** Duplicate URL fetches < ~1%, and duplicate *content* is never stored or indexed — re-fetching the same page wastes the scarce politeness budget and bloats storage.
4. **Robustness.** Bad HTML, crawler traps, and crashes must not stop the crawl, and no URL is ever lost (via a lease).
5. **Freshness.** News ~15 min, the rest ~1 month — recency matters for some sites far more than others.

**CAP choice:** AP. A duplicate or slightly late crawl is fine; stopping is not. Politeness needs to be strong, but we make it *node-local* by sharding domains — so we get a strong per-domain guarantee without a global lock.

## Step 3: Estimation — only the numbers that change the design

Don't estimate for its own sake. Compute a number only until it forces a decision, then move on.

- **The rate sets the machine count, not the CPU.** 1B / 30 days ≈ 33M/day ≈ **~400 pages/sec**, peaking ~1,000/sec. A fetch is 500ms–2s and almost entirely network wait, so the work is I/O-bound, not CPU-bound: with ~500 async connections per machine (≈300 pages/sec each) you need only **~5–10 fetcher machines**, call it 20 for safety. This is why fetchers are async — threads would mostly sit idle waiting on the network.
- **Storage goes to S3 because a DB can't hold it cheaply.** 100 KB/page × 1B = **100 TB** raw HTML (~25 TB compressed). That volume of immutable blobs belongs on S3, not a database.
- **The seen-URL set is the subtle one.** ~10B links seen × 50 bytes = 500 GB for an exact set — too big to keep in RAM on every node. A **Bloom filter** at 1% false-positive (~10 bits/URL) shrinks that to ~12 GB, which *does* fit in RAM. That single trade — accept ~1% missed URLs for a 40x memory saving — is the whole reason we dedup with Bloom.
- **Supporting numbers:** bandwidth is 400 × 100 KB = **40 MB/s ≈ 320 Mbps** (modest); metadata is ~10B URLs × ~100 bytes ≈ **1 TB** at ~2–5K writes/sec with key lookups only — which points straight at a wide-column store, not a relational one.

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
  DOMAIN ||--o{ URL_RECORD : contains
  DOMAIN ||--o{ FRONTIER_ITEM : schedules
  URL_RECORD ||--|| FRONTIER_ITEM : enqueues
  URL_RECORD ||--|| PAGE : stores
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

The clearest way to design this live is to build the simplest thing that works, then let each requirement knock it over. That shows the interviewer you add complexity only when a real number demands it.

**v1 — the strawman.** One machine running a loop: an in-memory queue of URLs, an in-memory `seen` set, fetch → parse → enqueue the new links, pages written to local disk. This genuinely works up to ~1M pages. Now break it, one requirement at a time:

1. **400–1K pages/sec can't come from one blocking loop.** A single machine fetching serially is far too slow, and threads would idle on network wait. → Many **async fetcher workers** across machines, each holding ~500 open connections.
2. **Many fetchers break politeness.** If any fetcher can grab any URL, two of them can hit the same domain at once and blow the 1 req/sec rule. → Make the **frontier domain-sharded**: a given domain always lives on one node, so its rate limit is enforced locally with no distributed lock.
3. **The in-memory `seen` set doesn't fit.** 10B URLs is 500 GB exact. → Replace it with a **Bloom filter** (~12 GB), sharded alongside the frontier nodes.
4. **Local disk can't hold 100 TB, and the indexer needs the pages.** → Write raw HTML to **S3**, and keep the ~1 TB of per-page metadata in a wide-column **KV (Cassandra)**.
5. **Parsing inside the fetcher couples two failure domains, and a parser bug would mean re-fetching everything.** → Put **Kafka** between fetch and parse, giving a second consumer group (the indexer) and 7-day replay so a parser fix can re-run without re-downloading a single page.

That reasoning produces this architecture:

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

**Walk one request through it:**
1. **Schedule.** `Seed URLs` enter the `URL Frontier`, which hands URLs to `Fetcher workers` according to priority *and* per-domain politeness — it only releases a domain's next URL once that domain's delay has elapsed.
2. **Fetch (write).** A `Fetcher` first checks the `DNS cache` and `robots.txt cache` (both would otherwise stall it on every page), then pulls the page from the `Internet`, writes the raw HTML to `S3`, and emits an event to `Kafka page-fetched`. It does *not* parse — that's a separate stage.
3. **Parse + discover.** `Kafka` → `Parser + Link Extractor`. The parser extracts links, makes them absolute and normalized, and passes them to the `URL Filter + Bloom filter`; only genuinely unseen URLs loop back into the `URL Frontier`, which is how the crawl expands without re-crawling.
4. **Dedup + store.** The parser also feeds `Content Dedup (simhash)`, so near-identical pages aren't stored twice; the surviving pages' metadata lands in the `Metadata DB (Cassandra)`. Independently, the `Indexer` reads the same Kafka topic as its own consumer group.

**What lives where, and why:**
- **URL Frontier** — the brain: what to crawl and when. It holds priority queues *and* per-domain politeness queues, is sharded by domain (so politeness is local), and is disk-backed (RocksDB) because billions of pending URLs can't live in RAM.
- **Fetcher workers** — async HTTP with ~500 connections each, a timeout, a 5 MB cap, and a redirect limit; async because the work is network-wait, not CPU.
- **DNS + robots.txt cache** — DNS resolution is 10–200ms and robots.txt is a separate fetch; caching both (robots ~24 hr) is what keeps fetchers busy instead of idle.
- **Kafka page-fetched** — *not* for throughput (~1K/sec is trivial); it earns its place by decoupling fetch from parse (a parser crash can't stop fetching), giving two consumer groups (parser + indexer), and offering 7-day replay to re-parse after a bug without re-fetching. SQS/SNS wouldn't give the replay.
- **URL Filter + Bloom** — drops URLs we've already seen, blocked domains, and trap patterns. The Bloom filter is sharded with the frontier nodes (~12 GB / N nodes), so there's no separate Redis to operate.
- **S3** — the ~100 TB of raw HTML blobs, cheap and durable.
- **Metadata DB (Cassandra)** — ~1 TB of per-page metadata at write-heavy, key-lookup access — exactly what a wide-column store is built for.

**Requirement → component map:** FR1 → Frontier, Fetchers, Parser, URL Filter. FR2 → S3, Kafka, Metadata DB. FR3 → robots cache + per-domain queues. FR4 → `next_crawl_at` + Frontier priority.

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

- **Cassandra** holds the metadata: billions of rows, write-heavy, and only ever read by key — so its linear write scaling and built-in sharding fit, and we don't miss the joins a relational DB would offer.
- **S3** holds the raw HTML, but we batch small pages into big **WARC files** because millions of tiny objects are slow and costly on S3.
- The **Bloom filter** lives in memory on each frontier node (covering just that node's own domains), with an hourly S3 snapshot so a crash can reload it.

**Why not one database for everything?** The three data shapes here could not be more different: the seen-set needs a 12 GB in-RAM membership check per link (Bloom), the raw pages are a 100 TB write-once blob store (S3), and the metadata is a billions-row key-lookup table (Cassandra). Forcing the raw HTML into Cassandra would explode its storage and ruin its write path; forcing the seen-set into a database would mean billions of disk reads where a RAM bit-check suffices. Each store is picked for the one access pattern it serves, and nothing shares a store it doesn't need to.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 URL Frontier: priority + politeness
**Requirement it serves:** politeness (the hard rule) while still hitting throughput.
The frontier has to satisfy two goals that pull against each other — crawl important pages first, but never exceed one domain's rate — so the classic **Mercator** design splits it into two levels of queues:
1. **Front queues (priority):** each new URL is scored (PageRank, domain importance, freshness need) and dropped into a high / medium / low queue; the selector pulls from high far more often, so important pages lead.
2. **Back queues (politeness):** a per-domain FIFO plus a **min-heap** keyed on `(next_allowed_time, domain)`. A fetcher pops the domain whose next-allowed time has arrived, fetches exactly one URL, and sets `next_allowed_time = now + crawl_delay`. This is what guarantees the 1 req/sec rule mechanically rather than by hope.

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

The frontier is **sharded by domain hash** so a domain always lives on one node — that's what makes politeness local and lets us skip a distributed lock entirely. And because there are billions of pending URLs across hundreds of thousands of per-domain queues, the queues are disk-backed (RocksDB) with only the heads in memory; Kafka doesn't fit here precisely because we need that many independent per-domain queues, not a handful of topics.

### 9.2 URL dedup: Bloom filter
**Requirement it serves:** duplicate fetches < ~1%.
Before a URL ever enters the frontier we need to know "have we seen this?" — but the honest answer, an exact 500 GB set, is too big to consult per link. Two steps solve it. First **normalize** so trivially-different URLs collapse to one key: lowercase the host, drop the default port, drop the `#fragment`, sort the query params, and strip tracking junk like `utm_*`. Then ask the **Bloom filter**: `mightContain(url)` returning no means *definitely* new, so we enqueue; returning yes means *probably* seen, so we skip. The filter can false-positive (~1% of genuinely new URLs get skipped — acceptable) but never false-negatives, so we never re-crawl something it says is new. When we truly need certainty (e.g. a recrawl decision), a Bloom positive triggers an exact Cassandra lookup.

### 9.3 Content dedup: hash and simhash
**Requirement it serves:** duplicate content is never stored or indexed.
URL dedup isn't enough — ~30% of the web is duplicate or mirrored content served at different URLs. So we dedup the *content* too, in two layers. For **exact** duplicates we hash the page (SHA-256 / MD5); if the hash already exists we don't store it again, just link to the canonical copy. For **near-duplicates** — the same article wrapped in different ads or timestamps — an exact hash fails, so we compute a 64-bit **SimHash** and treat pages within Hamming distance ≤ 3 as the same. We also respect the page's own `<link rel="canonical">` hint.

### 9.4 Crawler traps and bad sites
**Requirement it serves:** robustness — the crawl never gets stuck.
The web is full of traps that can trap a naive crawler forever, so we bound every dimension. **Infinite URL spaces** — calendars that go `/2026/10/04` forever, session IDs, `?page=1..∞` — are contained with a **max depth**, a **max URL length** (~2,000 chars), a **max pages per domain** per cycle, and detection of repeating path segments (`/a/b/a/b/a/b`). **Slow or hostile servers** are handled with a 10s timeout, a max response size, and per-domain back-off when the error rate climbs. Known spam/malicious domains go on a blocklist.

**Trade-off:** the depth and page-count limits mean some genuine deep pages get missed.

### 9.5 Recrawl and freshness
**Requirement it serves:** news ~15 min, the rest ~1 month.
Pages change at wildly different rates, so a fixed recrawl interval is wasteful. Each URL carries a `next_crawl_at` (a news homepage every 15 min, a blog post monthly), and we make it **adaptive**: if a recrawl finds the same `content_hash` we double the interval, and if the content changed we halve it — so stable pages drift toward rare checks and volatile ones toward frequent ones. To avoid wasting the bandwidth budget, we use a **conditional GET** (`If-Modified-Since` / `ETag`): an unchanged page returns 304 with no body. Due URLs re-enter the frontier with priority, and `sitemap.xml`'s `lastmod` is an extra freshness signal.

**Trade-off:** the bandwidth budget is split between recrawling known pages and discovering new ones.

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
