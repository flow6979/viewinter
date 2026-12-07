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

**In one line:** long URL → short code (`bit.ly/aB3x9Z`), click → redirect. Core challenges: **generating unique codes fast** and **redirecting a huge read load in ms**.

**What the interviewer checks in this question:** ID generation trade-offs (hash vs counter vs pre-generated keys), read-heavy caching, 301 vs 302, sharding at scale.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "How many new URLs, clicks per day?" | 100M URLs/day, read:write ~100:1 | Cache on the read path matters most |
| "How short should the code be?" | 7 characters | Base62: 3.5 trillion codes |
| "Custom aliases (`bit.ly/ipl2026`)?" | Yes, optional | Separate uniqueness check, same table |
| "Do links expire?" | Optional expiry, default never | TTL column + lazy delete |
| "Analytics: clicks, country, device?" | Yes, not real-time | Async pipeline |
| "Same long URL → same code?" | Not required | Skip dedup, simpler design |
| "Login, link edit/delete?" | Basic delete yes, rest no | Out of scope |

> **Say:** "2 core flows: create and redirect. Redirect gets 100x more traffic, so I keep it fast and highly available. Analytics is async."

## Step 2: Requirements

**Functional**
1. Long URL → short URL (optional custom alias + expiry); delete own link
2. Short URL → redirect to the original URL
3. Basic analytics: click count, country, referrer

**Out of scope:** login UI, link edit, long URL dedup, spam ML.

**Non-functional — in priority order** (drives every later decision):
1. **Redirect latency** — p99 < 50 ms; it sits in front of someone's page load → read path is cache-first, no disk read per click.
2. **Redirect availability** — 99.99% (create 99.9%). A dead redirect kills every link in the wild → read path must survive a write-path outage.
3. **Uniqueness** — two long URLs must never share a code (silent wrong-site). The one place we need real consistency.
4. **Scale** — 100M URLs/day, 100:1 read/write, 10-yr retention → one box + one table both break → KV store + caching.
5. **Analytics eventual** — ~1 min delay fine → async pipeline, off the redirect budget.
6. **Non-guessable (optional, ask)** — sequential codes let anyone enumerate others' links.

**CAP:** AP on redirect — a stale cache beats a failed redirect. Consistency only on create (uniqueness): range allocation + conditional insert.

## Step 3: Estimation (only what changes the design)

Each number → the decision it forces:

- **Writes ~1.2K/sec** (peak ~5K) → a single DB absorbs it; don't over-build the create path.
- **Reads ~120K/sec** (peak ~500K) at 100:1 → can't hit the DB 500K/sec under 50 ms → read-through cache is the backbone.
- **~180 TB** (~500 B × 100M/day × 365 × 10 yr ≈ 365B rows) → won't fit one node → shard, and since every lookup is by code, shard on short_code.
- **~10B clicks/day** (peak ~500K/sec) → inline writes double the redirect's work → queue + OLAP off the hot path.
- **62^7 ≈ 3.5T codes** > 365B rows → 7 Base62 chars with headroom; no longer codes needed.

> **Say:** "The create path is tiny (~1.2K/sec); the real problem is 120K+ read QPS and ~180 TB, so the design is heavy caching plus a KV store sharded on the short code."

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

> **Say:** "Redirect is a plain GET returning 302 with a `Location` header. The browser goes to the original URL itself."

## Step 6: High-level design — start naive, then let the numbers break it

Start with the simplest thing, then let each Step-3 number break it:

**v1 — strawman.** One service over Postgres `urls(short_code PK, long_url)`: create = next DB sequence value → Base62 → insert; redirect = PK lookup → 302. Satisfies all three functional reqs; at low traffic it's right. Now break it:

1. **500K reads/sec** breaks the PK lookup → **Redis read-through cache** in front (20% of links = 80% of clicks → 90%+ hit, DB sees only misses).
2. **180 TB** breaks the single table → **sharded KV store (Cassandra/DynamoDB), partitioned by short_code** (lookup is already by code → no scatter-gather).
3. **Many write servers** break the global DB sequence (bottleneck + SPOF) → **pre-allocated id ranges** from etcd/ZooKeeper; server hands out from its local block, calls coordinator only on refill (~5/sec).
4. **10B clicks/day** breaks inline analytics → push each click to **Kafka**, async consumer aggregates into **ClickHouse**, off the redirect path.

That reasoning produces this architecture:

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

One structural choice to defend: **Write and Redirect are separate services** — 100:1 traffic → independent scaling, and isolating redirect from create-path bugs is how we hit 99.99% on the path that matters.

**Flow:** Create → Write Service takes next id from its local range (hits etcd/ZK only on refill, ~5/sec) → Base62 code → `INSERT IF NOT EXISTS` (DB = source of truth); first reader warms the cache. Redirect → Redis hit returns `302 Location`, DB untouched (the 90%+ path). Miss → read DB, `SET ... EX 24h`, 302; missing codes negative-cached (short TTL) so bad-code storms can't hammer the DB. Same redirect fires a click to Kafka and returns; a consumer drains it to ClickHouse later.

**What lives where:** **DB (Cassandra/DynamoDB)** = `short_code → long_url` source of truth, sharded by code, ~180 TB — KV gives linear scale + built-in sharding (Postgres = manual); **Range counter (etcd/ZK)** = id blocks, hit only on refill — collision-free without per-write coordination; **Redis** = hot `code → long_url` (TTL 24h) + negative cache — 500K/sec sub-50 ms, 90%+ hit; **Kafka** = click buffer, 2 consumer groups (analytics + abuse), 7-day replay — keeps 10B/day off the redirect path; **ClickHouse** = aggregated analytics — columnar for big aggregations that would crush the main DB.

## Step 7: Main flow: create and redirect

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
  W->>KZ: next range, only when local range runs out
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

## Step 8: Data model & DB choice — pick the store from the access pattern

List the access patterns; the right store falls out of each:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| URL mapping (`code → long_url`) | point lookup by `short_code`, no joins, 180 TB | **DynamoDB / Cassandra**, PK `short_code` | single-key reads at huge scale; built-in sharding and the shard key is the lookup key |
| Hot `code → long_url` | 500K reads/sec, sub-50 ms, mostly a hot subset | **Redis** (TTL 24h) + negative cache | in-memory speed; serves the 90%+ that would otherwise crush the DB |
| Click events | ~500K appends/sec, aggregated by day/country | **Kafka → ClickHouse** | append firehose then columnar aggregation; never queried on the hot path |

```sql
urls(short_code PK, long_url, user_id, created_at, expires_at)
-- custom alias also lives in this table, short_code = alias
```

One access pattern — **lookup by short_code**, no joins or multi-row txns — so a KV store fits and the partition key is `short_code`. Alias uniqueness via conditional write (`IF NOT EXISTS` / `attribute_not_exists`).

**Why not one DB?** Mapping = 100M writes/day, 180 TB, no joins → Postgres would mean hand-sharding in months; KV is the natural home. Click stream = ~500K append-only events/sec read only as aggregates → ClickHouse, not the mapping store. Redis fronts reads (500K/sec, sub-50 ms) — a latency the disk store can't promise. Each store earns its place from one access pattern's shape and volume.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 How will you generate the short code? (most important)

**NFR:** uniqueness + non-guessable, without per-write coordination.

| Option | How | Problem |
|---|---|---|
| **Hash (MD5/SHA) + first 7 chars** | `base62(md5(longUrl))[0:7]` | Collision → DB check + salt retry, grows with load |
| **Global counter + Base62** | DB/Redis `INCR` → Base62 | Bottleneck + SPOF; sequential, guessable |
| **Range allocation (chosen)** | etcd/ZooKeeper gives each server 1000 ids; local counter | A few ids wasted on crash; fine with 3.5T |
| **Pre-generated keys** | Offline random codes in `unused_keys` table | Extra table; "used" mark must be atomic |

- Non-guessable: **bijective shuffle** (XOR with secret / Feistel cipher) before Base62. Still no collisions.
- Not Redis `INCRBY`: async failover can lose increments → same range twice → duplicate codes. Per-write DB sequence = single-node bottleneck.

> **Say:** "Hashing needs collision handling, a single counter is a bottleneck. Range allocation is collision-free with coordination once per 1000 writes."

**Trade-off:** ids wasted on crash, codes roughly time-ordered ↔ zero collisions, almost zero coordination.

### 9.2 301 vs 302 redirect

**NFR:** accurate analytics, immediate delete/expiry.

- **301 (Permanent):** browser caches → less load, but **analytics missed**, change/delete has no effect.
- **302 (Temporary):** every click reaches the server → accurate analytics, immediate expiry/delete.
- Chosen: **302** (Bitly too), analytics is a requirement.

**Trade-off:** more server load/cost ↔ analytics and control.

### 9.3 How will you take the read path to 500K QPS?

**NFR:** redirect p99 < 50 ms, 99.99% availability.

- **Redis cache** (LRU, TTL 24h), sharded with consistent hashing.
- Viral link (IPL final) → **in-process local cache** (Caffeine, 60 sec) so one Redis node does not get hot.
- Negative caching: cache missing codes for 5 min too, else random codes hammer the DB.

**Trade-off:** old link served up to 60 sec after delete (local cache/CDN) ↔ ~10x less DB load.

### 9.4 Custom alias, expiry and analytics

**NFR:** alias uniqueness (strong), analytics eventual.

- **Custom alias:** `INSERT ... IF NOT EXISTS`, fail → 409. Avoid clashes with generated codes: min length / reserved words.
- **Expiry:** check `expires_at` on redirect, expired → 410 Gone. Cleanup: Cassandra/DynamoDB **TTL**. Cache TTL = `min(24h, expires_at - now)`.
- **Analytics:** Redirect Service → Kafka in batches (async) → consumer enriches (IP → country) → ClickHouse.

**Trade-off:** counts ~1 min late, approximate (at-least-once) ↔ zero extra latency on redirect.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Range allocation + Base62** (etcd/ZooKeeper) | Collision-free, ~5 calls/sec | **Hash:** retries. **Redis INCRBY:** range repeat. **Separate KGS:** overkill. Sacrifice: ids wasted on crash |
| **302 redirect** | Analytics and expiry work | **301:** browser cache, analytics missed. Sacrifice: more load |
| **DynamoDB / Cassandra** | Key lookup, 180 TB, built-in sharding | **Postgres:** manual sharding. Sacrifice: no ad-hoc queries, multi-row txns |
| **Redis + local cache** | 120K–500K reads/sec, hot links | **Only DB replicas:** many machines, higher p99. Sacrifice: ~60 sec stale + Redis ops |
| **Kafka** for clicks | ~120K events/sec, 2 consumer groups, replay | **SQS:** no replay/multi-consumer, expensive. **Sync DB counter:** hot key. Sacrifice: Kafka ops |
| **ClickHouse** for analytics | Fast aggregations on 10B rows/day | **Aggregates on main DB:** slows redirect. Sacrifice: one more store, eventual counts |
| **Sharding by short_code** | Lookup always by code, uniform | **By user_id:** scatter-gather on redirect. Sacrifice: "user's links" query scatters |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Redis down | All reads hit the DB | DB replicas + local cache; Redis cluster with replicas |
| etcd / ZooKeeper down | No new ranges | Servers buffer 1–2 ranges; 3–5 node quorum |
| Viral link | Lakhs of hits on one Redis key | Local cache + CDN |
| Spam / malicious URLs | Phishing links | Rate limit per API key, async Safe Browsing |
| Kafka lag | Analytics late | No effect on redirect; scale consumers |

## Step 12: How to make it better (say this yourself at the end)

- **Multi-region:** redirect + read replicas per region; writes in a home region or region-prefixed ranges
- **CDN edge redirects:** top 1% of links on Cloudflare Workers/Lambda@Edge, latency < 10ms
- **Dedup option:** for paid users, same long URL → same code (`hash(longUrl) → code` index)
- Real-time dashboard: 1-min aggregates with Kafka Streams / Flink

## Step 13: Likely follow-up questions

- "Hash collisions?" → conditional insert, on fail rehash with a salt; or bloom filter pre-check
- "Why 7 chars?" → 62^7 ≈ 3.5T, 10x headroom over 365B rows
- "Why non-guessable?" → sequential codes let people scrape private links; bijective shuffle
- "Deleted but still cached?" → delete the cache key too; with 302 there is no browser cache
- "Exact analytics?" → at-least-once + consumer event_id dedup; usually approximate is fine
- **Senior signal:** viral link's cache entry expires → lakhs of requests hit the DB (cache stampede). Fix: per-key single-flight, local cache, TTL jitter.

## 2-minute recap

> It's a 100:1 read-heavy system, so the whole design bends around the read path. The naive v1 (one service + Postgres) is fine until 500K reads/sec and 180 TB break it. Codes come from range allocation — each server grabs a block of 1000 ids from etcd/ZooKeeper and Base62-encodes them (7 chars = 3.5T, more than the 365B rows) — which is collision-free with almost no coordination and needs no separate key-gen service. The mapping lives in DynamoDB/Cassandra keyed by short_code, the one access pattern. We redirect with 302, not 301, so analytics and expiry keep working. Reads go local cache → Redis → DB, with negative caching so bad codes can't hammer the DB. Aliases use a conditional insert; expiry is `expires_at` plus DB TTL. The ~120K clicks/sec ride Kafka into ClickHouse, entirely off the redirect path.

## Checklist

- [ ] I can ask the clarifying questions (scale, alias, expiry, analytics) without notes
- [ ] I can tell 3–4 options for code generation and their trade-offs
- [ ] I can explain how range allocation works
- [ ] I can explain the difference between 301 and 302 and justify my choice
- [ ] I can do the storage and QPS estimation in 2 min
- [ ] I can explain read path caching (local + Redis + negative cache)
- [ ] I can tell why we shard on short_code
- [ ] I can say 3 trade-offs from the decision table without notes
