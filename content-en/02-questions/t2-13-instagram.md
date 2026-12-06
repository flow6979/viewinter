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

"Design Instagram" is enormous, so the first job is to carve it down. Each answer below changes the architecture, so settle them before you draw:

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

**Non-functional — in priority order.** This order shapes the later decisions, so state it deliberately:
1. **Latency.** It's a browsing app, so speed *is* the product: feed p99 < 300ms for metadata, and images from the CDN under 100ms to first byte. This is why the feed is precomputed and media is served from the edge.
2. **Availability.** 99.99% on feed + image reads — a user tolerates a slightly stale feed far more than a broken one, so reads must stay up even when a write path is struggling.
3. **Durability.** An uploaded photo is *never* lost — unlike a stale count, a lost memory is unforgivable, which is why media goes to S3 (11 nines) first.
4. **Consistency.** Eventual is fine for others (followers see a post in ~5–10 sec), but a user must see their *own* post instantly (read-your-own-writes), or the app feels broken.
5. **Scale.** 500M DAU, 100M uploads/day, ~100:1 read:write, and celebrities with tens of crores of followers — that last fact is what forces hybrid fan-out.

**CAP choice:** feed, likes and counts are **AP** (a stale count is fine, an unavailable feed is not); media is **durability-first** on S3, because losing a photo is the one thing we can't undo.

## Step 3: Estimation — only the numbers that change the design

Don't estimate for its own sake. Compute a number only until it forces a decision, then move on.

- **The media volume rules out app servers in the byte path.** 100M uploads/day is **~1,200 uploads/sec**, and at ~2 MB original + 3 resized sizes (~500 KB) that's **~250 TB/day**. You cannot push 250 TB/day *through* app servers — so clients upload straight to S3 and the app only ever touches metadata.
- **Read QPS forces a precomputed, cached feed.** 500M DAU × ~10 opens ≈ 5B feed reads/day ≈ **60K QPS average, ~150K peak**. Computing a feed from scratch on each of those is impossible in 300ms, so the feed is precomputed and cached.
- **Image QPS forces a CDN, nothing else.** ~20 images per feed open means **~1M+ image requests/sec** — a number only a CDN can absorb; serving those from S3 directly would be both slow and ruinously expensive on egress.
- **Fan-out is where the celebrity problem appears.** ~200 followers × 1,200 posts/sec ≈ **240K feed writes/sec** for ordinary users — fine. But a single celebrity post (25–50 crore followers) would be crores of writes for one post. *That* asymmetry is why we can't fan-out everyone the same way — hence hybrid fan-out.
- **Like volume + yearly growth point at Cassandra.** Likes are 500M × ~10 ≈ 5B/day ≈ **~60K writes/sec**, and post metadata is ~1 KB × 100M/day ≈ 100 GB/day (~36 TB/yr). That write rate and growth is a write-optimised, horizontally-sharded store — Cassandra, not Postgres.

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
  USER ||--o{ POST : posts
  USER ||--o{ FOLLOW : follows
  USER ||--o{ LIKE : makes
  USER ||--o{ COMMENT : writes
  USER ||--o{ STORY : posts
  POST ||--o{ LIKE : has
  POST ||--o{ COMMENT : has
  USER ||--o{ FEED_ITEM : owns
  POST ||--o{ FEED_ITEM : "appears in"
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

The clearest way to design this live is to build the simplest thing that works, then let each requirement knock it over. That shows the interviewer you reach for complexity only when a real number demands it.

**v1 — the strawman.** One app service, a Postgres DB, S3 for images behind a CDN, and the feed computed on read as `ORDER BY created_at LIMIT 20` across the people you follow. This works for a small app. Now break it, one requirement at a time:

1. **250 TB/day of media can't flow through app servers.** Proxying uploads would melt the fleet. → Hand the client a **pre-signed URL** and let it PUT straight to **S3**, with reads via a **CDN** — bytes never touch the app.
2. **Resizing inline would make every upload slow and fragile.** → Process images **asynchronously**: S3 fires an event onto **Kafka**, an **Image Processor** makes the 3 sizes, and the upload response returns immediately.
3. **Computing the feed on read at 150K QPS misses the 300ms budget — and a celebrity breaks it entirely.** → Precompute each user's feed into a **Redis** list via **fan-out workers**, and handle celebrities with a *hybrid* approach (merge their posts at read time instead of fanning out).
4. **60K like-writes/sec and 36 TB/yr would crush Postgres.** → Store posts, likes and comments in **Cassandra** (write-optimised, sharded), and keep follows in **sharded MySQL** since they only need two-direction lookups.
5. **A live `count+1` per like creates a hot row on viral posts.** → Keep counts in **Redis** and flush to the DB in batches.

These loads are wildly different (feed 150K, likes 60K, uploads 1.2K per second), so each becomes its own service. That reasoning produces this architecture:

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

**Walk one request through it:**
1. **Upload.** The app asks for a `upload-url`, then PUTs the image bytes straight to S3 via the pre-signed URL, bypassing the app servers entirely. S3 drops an "upload event" on Kafka → the Image Processor picks it up, makes 3 sizes + WebP/AVIF, and writes them back to S3.
2. **Post write.** app → Gateway → Post Service writes the post metadata to **Cassandra** (the source of truth), then emits a `post.live` event to Kafka once the media is ready and the user has published.
3. **Fan-out (async).** Fan-out workers consume `post.live`, look up the author's followers (from Graph/MySQL), and push the `post_id` into each active follower's **Redis feed list**. A celebrity's post is deliberately *not* fanned out — that's the celebrity escape hatch.
4. **Feed read.** Gateway → Feed Service reads the precomputed `post_id` list from **Redis**, merges in the latest posts of any celebrities the user follows, hydrates the metadata from Cassandra, and ranks; images load from the CDN (hit → edge, miss → pull from S3).
5. **Engagement.** A like or comment → Engagement Service → write to Cassandra (the truth) and increment a **Redis counter** (the fast path the UI reads).

**What lives where, and why:**
- **Pre-signed URL + S3 + CDN** — the media backbone: an image is written once and read crores of times, so it belongs on cheap durable S3 and gets served from the CDN edge, never through app bandwidth.
- **Image Processor** — makes 3 sizes, WebP/AVIF, and strips EXIF/GPS; it's async precisely so a slow resize never blocks the user's "posted" response.
- **Kafka post-events** — *not* for throughput (~1.2K/sec is tiny); it earns its place with 2+ consumers (processor, fan-out, notifications), replay (if the Redis feed cluster is lost we re-run fan-out), and per-author ordering so `post.live` can't be overtaken by `post.deleted`.
- **Cassandra** — posts, likes, comments: the 60K-writes/sec, 36 TB/yr firehose that only a write-optimised, auto-sharded store handles well.
- **Sharded MySQL (follows)** — the social graph needs only two-direction lookups (who follows me / who I follow) and sees low write volume, so a simple sharded relational store beats a graph DB.
- **Fan-out + Redis feeds** — a precomputed `post_id` list per active user (~500M × 500 × 8 B ≈ 2 TB of RAM). We pay that RAM because pulling and merging on read would be far too slow at 150K QPS.
- **Feed Service** — the reader that merges the precomputed feed with celebrity posts, hydrates, and ranks.

**Requirement → component map:** FR1 → Post Service, S3, Kafka, Image Processor (stories: TTL). FR2 → Graph + MySQL. FR3 → Fan-out, Redis, Feed Service, CDN. FR4 → Engagement, Cassandra, Redis counters.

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

List the access patterns first, and each store falls out of its own line — this app genuinely needs four different stores:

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
- The **follow graph is stored in both directions** on purpose: fan-out-on-write needs *followers* of an author, while feed-read needs *following* to pull in celebrities — storing both avoids an expensive reverse scan on either path.

**Why not one database for everything?** Because these four workloads have nothing in common. The posts/likes firehose is 60K writes/sec and needs horizontal write scaling → Cassandra. The follow graph is small and relational and read in two fixed directions → sharded MySQL, where Cassandra's lack of flexible indexing would hurt. The feed and counters must be read and mutated in single-digit milliseconds at 150K QPS → Redis, which no disk store matches. And the media is a petabyte-scale blob read from the edge → S3 + CDN. Forcing any one of these onto a shared store would break either its latency, its write rate, or its cost — so each lives where its access pattern is cheapest and fastest.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Upload path and image processing
**Requirement it serves:** durability plus a fast upload response, at 250 TB/day.
The upload has to be both durable and instant-feeling, and those pull apart — so we split acceptance from processing. The client first calls `upload-url`, which validates (size < 20 MB, is an image), marks the post `UPLOADING`, and returns a **15-minute pre-signed PUT URL**. The client then uploads **straight to S3** (multipart and resumable, so a flaky mobile connection can retry). S3 fires an event onto Kafka, which an autoscaling **Image Processor** consumes to make the 3 sizes + WebP, strip EXIF/GPS for privacy, and run moderation (nudity/violence ML). Only once the media is ready *and* the user has published do we flip the post to `LIVE`, emit `post.live`, and trigger fan-out; a processing failure retries 3 times, then goes to a DLQ with an error surfaced to the user.

> **Say:** "The upload runs at S3's scale and saves all the app bandwidth, and processing is async so the user sees 'posted' instantly — the heavy work happens behind the scenes."

**Trade-off:** followers see the post a few seconds after processing finishes, not the instant the user taps post.

### 9.2 Feed generation: hybrid fan-out
**Requirement it serves:** feed p99 < 300ms at 150K peak QPS — including celebrity posts. Details: [News Feed](../02-questions/t1-03-news-feed.md).
Neither pure strategy survives this. **Fan-out on write** (push a post_id into every follower's Redis list) makes reads instant but turns one celebrity post into crores of writes. **Fan-out on read** (merge everyone's posts at read time) avoids the write storm but makes every feed open do 200+ merges. So we go **hybrid**, picking per author: normal users (< ~10K followers) are **fanned out on write**, while celebrities (Virat Kohli, 25 crore followers) are **fanned out on read** — their handful of recent posts is merged in when the viewer opens their feed. We also skip **inactive** users (30 days) entirely and rebuild their feed on the fly when they return, saving a huge amount of wasted fan-out. The Redis lists hold only 8-byte post_ids; the actual content is hydrated from cache.

**Trade-off:** merging celebrity posts at read time adds a little read latency, in exchange for never writing crores of rows per celebrity post.

### 9.3 Like and comment counters
**Requirement it serves:** availability on hot posts and ~60K like writes/sec.
A viral post (1 lakh likes/minute) turns a naive `count + 1` into a single hot row that every like contends on. So we separate the *record* from the *count*. The record is an idempotent insert into `likes(post_id, user_id)` — liking again is a no-op, which also answers "did I like this?" — and the displayed count lives in Redis as `INCR post:123:likes`, flushed to Cassandra by a background job every few seconds. For the very hottest posts even one Redis key is contended, so we use a **sharded counter** (say 10 keys, summed on read). Since the UI shows "1.2M likes", exact real-time precision isn't needed anyway. Comments follow the same shape: partitioned by post_id, time-ordered, cursor-paginated.

**Trade-off:** the count can be a few seconds stale, and after a Redis crash the increments since the last flush rely on AOF.

### 9.4 Stories with TTL
**Requirement it serves:** 24-hour expiry without running cleanup jobs.
Stories are just posts that delete themselves, so the whole trick is to make expiry automatic rather than a cron we have to babysit. They use the same pre-signed upload, but the metadata is stored with a **24-hour TTL** — either in Cassandra (native TTL) or a Redis sorted set `stories:{userId}` scored by timestamp and trimmed with `ZREMRANGEBYSCORE`. The story **tray** is fanned out on write to `tray:{userId}` (also with a TTL), with celebrities checked at read time, mirroring the feed design. The media itself is cleaned up by an **S3 lifecycle rule** after 24 hours ("highlights" that users keep are stored separately).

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
