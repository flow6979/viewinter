---
title: Design Instagram
order: 13
tier: 2
time: 22
patterns: [Pre-signed upload, Async processing, CDN, Hybrid fan-out, Counters, TTL]
topics: [12-blob-storage-cdn, 18-fan-out, 05-caching, 07-message-queues-kafka, 15-counting-top-k, 04-sharding-consistent-hashing, 02-sql-vs-nosql]
askedAt: [Meta, Amazon, Google, Microsoft, ShareChat]
---

# Design Instagram

**In one line:** users upload photos, follow each other, see a home feed, like and comment, and post 24-hour stories. The whole interview comes down to three promises: **heavy media is uploaded and served fast, the feed is built fast, and all of it holds up even when a celebrity with 500M followers posts.**

**What the interviewer is really testing:** can you keep media bytes off your app servers (direct-to-S3 upload, CDN reads), process them asynchronously, build a feed with hybrid fan-out that survives the celebrity problem, and keep hot like-counters available — turning a read-heavy social app into a cache-and-blob pipeline.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Design Instagram" is enormous, so carve it down first. Each answer changes the architecture:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Upload, follow, feed, likes? Stories?" | Yes, stories too | Stories need TTL storage that auto-expires |
| "Videos/reels too?" | Photo focus, video brief | Transcoding is a separate beast → out of scope ([YouTube](../02-questions/t1-07-youtube.md)) |
| "Feed chronological or ranked?" | Simple ranking, mostly recent | A precomputed feed with a light rerank, not a full ML stack |
| "Scale?" | 500M DAU, 100M uploads/day | Huge storage + a CDN are non-negotiable |
| "Post in feed instantly?" | A few seconds delay is fine | Fan-out can be async |
| "Exact like count?" | Approx, eventually exact | Counter sharding / batched updates, not a live `count+1` |
| "Search, DMs, explore?" | Out of scope | Acknowledge and move on |

> **Say:** "I'll split it into three parts — the media pipeline, the social graph + feed, and engagement. It's read-heavy at ~100:1, so the feed and the media get cached aggressively."

## Step 2: Requirements

**Functional**
1. Post photo + caption, and a story that disappears after 24 hours
2. Follow/unfollow
3. Home feed of recent posts from followed users
4. Like, comment, see counts

**Out of scope:** video/reels, DMs, search, explore, ads.

**Non-functional — in priority order** (this shapes the later decisions):
1. **Latency** — browsing app, so speed *is* the product: feed p99 < 300ms for metadata, images from the CDN < 100ms to first byte. This is why the feed is precomputed and media served from the edge.
2. **Availability** — 99.99% on feed + image reads; a stale feed beats a broken one, so reads stay up even when a write path struggles.
3. **Durability** — an uploaded photo is *never* lost (unlike a stale count), so media goes to S3 (11 nines) first.
4. **Consistency** — eventual for others (followers see a post in ~5–10 sec), but a user sees their *own* post instantly (read-your-own-writes).
5. **Scale** — 500M DAU, 100M uploads/day, ~100:1 read:write, celebrities with tens of crores of followers — that last fact forces hybrid fan-out.

**CAP choice:** feed, likes and counts are **AP** (a stale count is fine, an unavailable feed is not); media is **durability-first** on S3, because losing a photo is the one thing we can't undo.

## Step 3: Estimation — only the numbers that change the design

- **Media volume rules out app servers in the byte path.** 100M uploads/day = **~1,200/sec**, at ~2 MB original + 3 resized (~500 KB) = **~250 TB/day**. Can't push that *through* app servers → clients upload straight to S3, app only touches metadata.
- **Read QPS forces a precomputed, cached feed.** 500M DAU × ~10 opens ≈ 5B reads/day ≈ **60K QPS avg, ~150K peak**. Computing a feed from scratch in 300ms is impossible → precompute + cache.
- **Image QPS forces a CDN.** ~20 images/open = **~1M+ image req/sec** — only a CDN absorbs it; S3-direct would be slow + ruinous on egress.
- **Fan-out is where the celebrity problem appears.** ~200 followers × 1,200 posts/sec ≈ **240K feed writes/sec** for ordinary users — fine. But one celebrity post (25–50 crore followers) = crores of writes for one post. That asymmetry → hybrid fan-out.
- **Like volume + growth point at Cassandra.** Likes 500M × ~10 ≈ 5B/day ≈ **~60K writes/sec**; post metadata ~1 KB × 100M/day ≈ 100 GB/day (~36 TB/yr). Write-optimised, horizontally-sharded → Cassandra, not Postgres.

> **Say:** "The guiding rule is that media bytes never touch app servers — clients upload direct to S3 and read via CDN, and the app servers only ever handle metadata."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| User | id, username, profile_pic_url, follower_count, is_celebrity |
| Post | id, user_id, caption, media_keys, status (`UPLOADING`/`PROCESSING`/`LIVE`), created_at |
| Follow | follower_id, followee_id, created_at |
| Like | post_id, user_id, created_at |
| Comment | id, post_id, user_id, text, created_at |
| Story | id, user_id, media_key, created_at, expires_at |
| FeedItem | user_id → list of post_ids (precomputed) |

```mermaid
erDiagram
  USER {
    string id PK
    string username
  }
  POST {
    string id PK
    string user_id FK
    string caption
  }
  FOLLOW {
    string follower_id FK
    string followee_id FK
  }
  LIKE {
    string post_id FK
    string user_id FK
  }
  COMMENT {
    string id PK
    string post_id FK
    string user_id FK
    text text
  }
  STORY {
    string id PK
    string user_id FK
    datetime expires_at
  }
  FEED_ITEM {
    string user_id FK
    string post_id FK
  }
  USER ||--o{ POST : "posts (user_id)"
  USER ||--o{ FOLLOW : "follows (follower_id)"
  USER ||--o{ LIKE : "makes (user_id)"
  USER ||--o{ COMMENT : "writes (user_id)"
  USER ||--o{ STORY : "posts (user_id)"
  POST ||--o{ LIKE : "has (post_id)"
  POST ||--o{ COMMENT : "has (post_id)"
  USER ||--o{ FEED_ITEM : "owns (user_id)"
  POST ||--o{ FEED_ITEM : "appears in (post_id)"
```

## Step 5: APIs

```http
POST /posts/upload-url  {contentType, size}          → {postId, uploadUrl (pre-signed S3, 15 min)}
PUT  <uploadUrl>        (client → S3 direct, bytes)  → 200
POST /posts/{postId}/publish  {caption}              → {status: PROCESSING}
GET  /feed?cursor=abc&limit=20                       → {posts: [...], nextCursor}
POST /users/{id}/follow                              → 200
POST /posts/{postId}/like                            → 200 (idempotent)
POST /posts/{postId}/comments  {text}                → {commentId}
POST /stories/upload-url, GET /stories/feed          → stories tray
```

> **Say:** "Upload: pre-signed URL → client PUTs to S3. Feed is cursor-based (new posts keep arriving)."

## Step 6: High-level design

Start with the simplest thing that works, then let each requirement knock it over.

**v1 — strawman.** One app service, a Postgres DB, S3 for images behind a CDN, feed computed on read as `ORDER BY created_at LIMIT 20` across people you follow. Works for a small app. Now break it:

1. **250 TB/day of media can't flow through app servers.** → Hand the client a **pre-signed URL**, PUT straight to **S3**, reads via **CDN** — bytes never touch the app.
2. **Resizing inline makes every upload slow and fragile.** → Process **async**: S3 fires an event onto **Kafka**, an **Image Processor** makes 3 sizes, upload response returns immediately.
3. **Computing the feed on read at 150K QPS misses 300ms — and a celebrity breaks it.** → Precompute each feed into a **Redis** list via **fan-out workers**; handle celebrities *hybrid* (merge their posts at read time).
4. **60K like-writes/sec and 36 TB/yr crush Postgres.** → Posts, likes, comments in **Cassandra** (write-optimised, sharded); follows in **sharded MySQL** (only two-direction lookups).
5. **Live `count+1` per like = hot row on viral posts.** → Keep counts in **Redis**, flush to DB in batches.

These loads are wildly different (feed 150K, likes 60K, uploads 1.2K/sec), so each becomes its own service. That produces this architecture:

```mermaid
flowchart LR
  C["Mobile app"] --> G["API Gateway"]
  C -- "PUT image" --> S3[("S3 originals + resized")]
  C -- "GET image" --> CDN["CDN"]
  CDN --> S3
  G --> PS["Post Service"]
  G --> FS["Feed Service"]
  G --> GS["Graph Service"]
  G --> EN["Engagement Service (likes, comments)"]
  PS --> PDB[("Cassandra posts, likes, comments")]
  EN --> PDB
  S3 -- "upload event" --> K[["Kafka post-events"]]
  PS -- "post.live" --> K
  K --> IP["Image Processor (thumbnails)"]
  IP --> S3
  K --> FO["Fan-out workers"]
  FO --> FC[("Redis feeds + counters")]
  FS --> FC
  EN --> FC
  GS --> GDB[("Sharded MySQL follows")]
```

**Flow:** app asks for `upload-url`, PUTs bytes straight to S3 via the pre-signed URL, bypassing app servers. S3 drops an upload event on Kafka → Image Processor makes 3 sizes + WebP/AVIF, writes back to S3. Post write: app → Gateway → Post Service writes metadata to **Cassandra** (source of truth), emits `post.live` to Kafka once media is ready and published. Fan-out (async): workers consume `post.live`, look up the author's followers (Graph/MySQL), push `post_id` into each active follower's **Redis feed list** — a celebrity's post is deliberately *not* fanned out (the escape hatch). Feed read: Gateway → Feed Service reads the precomputed `post_id` list from **Redis**, merges in latest celebrity posts, hydrates from Cassandra, ranks; images from CDN (hit → edge, miss → S3). Engagement: like/comment → Engagement Service → write to Cassandra + increment a **Redis counter** (the fast path the UI reads).

**What lives where:** **Pre-signed URL + S3 + CDN** — media backbone: written once, read crores of times, so cheap durable S3 + CDN edge, never app bandwidth. **Image Processor** — 3 sizes, WebP/AVIF, strips EXIF/GPS; async so a slow resize never blocks "posted". **Kafka post-events** — not for throughput (~1.2K/sec), but 2+ consumers (processor, fan-out, notifications), replay (re-run fan-out if Redis feed cluster is lost), and per-author ordering so `post.live` isn't overtaken by `post.deleted`. **Cassandra** — posts, likes, comments: the 60K-writes/sec, 36 TB/yr firehose. **Sharded MySQL (follows)** — only two-direction lookups (who follows me / who I follow), low write volume → simple sharded relational beats a graph DB. **Fan-out + Redis feeds** — precomputed `post_id` list per active user (~500M × 500 × 8 B ≈ 2 TB RAM); paid because pull+merge on read is too slow at 150K QPS. **Feed Service** — merges precomputed feed with celebrity posts, hydrates, ranks.

**Requirement → component:** FR1 → Post Service, S3, Kafka, Image Processor (stories: TTL). FR2 → Graph + MySQL. FR3 → Fan-out, Redis, Feed Service, CDN. FR4 → Engagement, Cassandra, Redis counters.

## Step 7: Main flow: from photo upload to feed

```mermaid
sequenceDiagram
  participant U as User app
  participant P as Post Service
  participant S3 as S3
  participant K as Kafka
  participant IP as Image Processor
  participant FO as Fan-out
  participant R as Redis feeds
  U->>P: POST upload-url
  P-->>U: postId, pre-signed URL
  U->>S3: PUT original photo
  S3->>K: upload event
  K->>IP: resize to 3 sizes, WebP
  IP->>S3: put thumbnails
  IP->>P: media ready
  U->>P: publish postId with caption
  P->>K: post.live event, once media ready and published
  K->>FO: fan-out postId
  FO->>R: LPUSH feed of each follower, LTRIM 500
```

**Feed read:** 20 post_ids from `feed:{userId}` + celebrity posts → merge + rank → metadata + CDN URLs.

## Step 8: Data model & DB choice

List the access patterns first; this app genuinely needs four different stores:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Posts, likes, comments | 60K+ writes/sec, read by key, 36 TB/yr | **Cassandra** | write-optimised, auto-sharded, time-ordered clustering, no joins needed |
| Follow graph | two-direction lookups, low write rate | **Sharded MySQL** | simple relational, both directions indexed |
| Precomputed feeds + counters | push/read a list per user, hot counters | **Redis** | in-memory list ops + atomic INCR at feed-read speed |
| Image bytes | write once, read crores of times | **S3 + CDN** | cheapest durable blob store, served from the edge |

```text
posts (Cassandra, partition = user_id, clustering = post_id DESC):
  user_id, post_id (Snowflake, time-sortable), caption, media_keys, status, created_at

follows (sharded MySQL, shard key = user_id):
  followers_by_user(user_id, follower_id)   -- for fan-out
  following_by_user(user_id, followee_id)   -- for celebrities on feed read

likes (Cassandra, partition = post_id):  post_id, user_id        -- "did I like it?" check
post_counters (Redis + Cassandra counter): post_id, like_count, comment_count
comments (Cassandra, partition = post_id, clustering = created_at)
stories (Cassandra with TTL 86400 / Redis sorted set by time)
feed cache (Redis list): feed:{userId} → [post_id, ...] max 500
```

- **Snowflake post IDs** are time-sortable, so merging the precomputed feed with celebrity posts is a simple merge-sort on the ID, no extra timestamp lookup.
- The **follow graph is stored in both directions** on purpose: fan-out-on-write needs an author's *followers*, feed-read needs *following* to pull in celebrities — both avoid an expensive reverse scan.

**Why not one database?** The four workloads have nothing in common. Posts/likes firehose = 60K writes/sec, needs horizontal write scaling → Cassandra. Follow graph = small, relational, two fixed directions → sharded MySQL (Cassandra's weak indexing would hurt). Feed + counters = single-digit-ms read/mutate at 150K QPS → Redis. Media = petabyte-scale edge blob → S3 + CDN. Any shared store would break latency, write rate, or cost.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Upload path and image processing
**Requirement:** durability plus a fast upload response, at 250 TB/day.
Durable and instant-feeling pull apart → split acceptance from processing. The client calls `upload-url`, which validates (size < 20 MB, is an image), marks the post `UPLOADING`, and returns a **15-min pre-signed PUT URL**. The client uploads **straight to S3** (multipart + resumable for flaky mobile). S3 fires an event onto Kafka → an autoscaling **Image Processor** makes 3 sizes + WebP, strips EXIF/GPS, runs moderation (nudity/violence ML). Only once media is ready *and* the user has published do we flip to `LIVE`, emit `post.live`, trigger fan-out; a processing failure retries 3× then DLQ, error surfaced to the user.

> **Say:** "The upload runs at S3's scale and saves all the app bandwidth, and processing is async so the user sees 'posted' instantly — the heavy work happens behind the scenes."

**Trade-off:** followers see the post a few seconds after processing finishes, not the instant the user taps post.

### 9.2 Feed generation: hybrid fan-out
**Requirement:** feed p99 < 300ms at 150K peak QPS — including celebrity posts. Details: [News Feed](../02-questions/t1-03-news-feed.md).
Neither pure strategy survives. **Fan-out on write** (push post_id into every follower's Redis list) makes reads instant but turns one celebrity post into crores of writes. **Fan-out on read** (merge everyone's posts at read time) avoids the write storm but makes every open do 200+ merges. So **hybrid**, per author: normal users (< ~10K followers) **on write**, celebrities (Virat Kohli, 25 crore followers) **on read** — their few recent posts merged in at open. Skip **inactive** users (30 days) entirely and rebuild on return, saving wasted fan-out. Redis lists hold 8-byte post_ids; content hydrated from cache.

**Trade-off:** merging celebrity posts at read time adds a little read latency, vs never writing crores of rows per celebrity post.

### 9.3 Like and comment counters
**Requirement:** availability on hot posts and ~60K like writes/sec.
A viral post (1 lakh likes/min) turns a naive `count + 1` into one hot row. Separate the *record* from the *count*: the record is an idempotent insert into `likes(post_id, user_id)` (re-like is a no-op, also answers "did I like this?"), and the displayed count is Redis `INCR post:123:likes`, flushed to Cassandra every few seconds. For the hottest posts even one key is contended → **sharded counter** (10 keys, summed on read). The UI shows "1.2M likes" so exact precision isn't needed. Comments: partitioned by post_id, time-ordered, cursor-paginated.

**Trade-off:** count can be a few seconds stale; after a Redis crash, increments since the last flush rely on AOF.

### 9.4 Stories with TTL
**Requirement:** 24-hour expiry without cleanup jobs.
Stories are posts that delete themselves → make expiry automatic, not a cron. Same pre-signed upload, but metadata stored with a **24-hour TTL** — Cassandra (native TTL) or a Redis sorted set `stories:{userId}` scored by timestamp, trimmed with `ZREMRANGEBYSCORE`. The **tray** is fanned out on write to `tray:{userId}` (also TTL'd), celebrities checked at read time, mirroring the feed. Media is cleaned up by an **S3 lifecycle rule** after 24 hours ("highlights" stored separately).

**Trade-off:** S3 lifecycle only runs daily, so media can linger a little past 24 hr — the read path filters by `expires_at` so users never see it.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Pre-signed URL, client → S3** | Zero app bandwidth, S3 scale | **Upload proxy:** 250 TB/day through app servers. Sacrifice: validation in processor |
| **Async processing via Kafka** | Fast upload; 2+ consumers, replay, per-author order | **Resize in request:** down on spikes. **SQS:** no replay. Sacrifice: Kafka ops |
| **CDN for images** | 1M+ req/sec from the edge | **S3 direct:** latency + egress. Sacrifice: CDN purge on delete/privacy |
| **Hybrid fan-out + Redis lists** | Fast reads, no celebrity write storm | **Pure push:** 25 crore writes/post. **Pure pull:** 200+ merge per open. Sacrifice: ~2 TB RAM, two paths |
| **Cassandra for posts/likes/comments** | ~60K writes/sec, 36 TB/yr | **Sharded Postgres:** manual sharding at like volume. Sacrifice: no joins/transactions |
| **Sharded MySQL for follows** | Two-direction lookups, low writes | **Neo4j:** no multi-hop needed. Sacrifice: "mutual friends" is costly |
| **Redis counters + flush** | Fast on hot posts, less DB load | **`count+1` per like:** hot row contention. Sacrifice: seconds stale |
| **TTL for stories** | Auto expiry, no cleanup job | **Cron delete:** if late, stories show past 24 hr. Sacrifice: lazy delete, read filter |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Upload broke | Partial file | Multipart resumable; clean up `UPLOADING` posts older than 1 hr |
| Processor backlog | Posts stuck in `PROCESSING` | Autoscale on Kafka lag, low-res preview |
| Redis feed cache lost | Empty feeds | Rebuild via pull model, warm cache |
| CDN miss storm (viral) | Load on S3 | Origin shield, pre-warm popular images |
| Counter flush fails | DB count stale | Redis AOF + replica, idempotent flush (absolute value, not delta) |
| Follows shard hot | Celebrity follower list slow | Paginate; celebrities get no fan-out anyway |

## Step 12: How to make it better (say this yourself at the end)

- **ML-ranked feed:** engagement model (likes, dwell time), candidates + online ranking.
- **Adaptive images:** size/format by device/network + blur placeholder.
- **Storage tiering:** photos older than 1 year to S3 IA / Glacier, 50%+ cheaper.
- **Multi-region:** caches per region, writes to home region, async replication.

## Step 13: Likely follow-up questions

- "Celebrity post in everyone's feed?" → Fan-out on read, merge at read time (9.2)
- "Posts leave the feed after unfollow?" → Filter at read time (following set), background cleanup
- "Feed pagination?" → Cursor = last post_id (Snowflake, time-sortable)
- **Senior signal:** raise on your own: a viral celebrity post gets hot in three places: a Cassandra partition (`post_id` likes/comments), a Redis counter key, a CDN miss storm. Fix: sharded counters, comments partitioned by `(post_id, bucket)`, origin shield; rate-limit the rebuild storm if the Redis feed cluster is lost.

## 2-minute recap (read this before the interview)

> Pre-signed URL → S3 → Kafka → Image Processor → LIVE → fan-out. Images via CDN. Cassandra for posts/likes/comments, Snowflake IDs; follows in sharded MySQL. Hybrid fan-out (celebrities merged on read). Likes: Redis INCR + flush, sharded counter. Stories: TTL + S3 lifecycle.

## Checklist

- [ ] I can explain the pre-signed URL upload flow step by step
- [ ] I can explain the async image processing pipeline (S3 event → Kafka → workers)
- [ ] I can estimate the storage and CDN numbers
- [ ] I can explain hybrid fan-out and the celebrity problem
- [ ] I can tell the solution for a hot like counter (Redis + flush + sharded counter)
- [ ] I can explain the TTL design for stories
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can tell 3 trade-offs from the decision table without looking
