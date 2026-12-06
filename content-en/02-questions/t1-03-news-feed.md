---
title: Design News Feed (Twitter / Facebook)
order: 3
tier: 1
time: 25
patterns: [Fan-out, Caching, Hybrid push-pull, Cursor pagination]
topics: [18-fan-out, 05-caching, 07-message-queues-kafka, 04-sharding-consistent-hashing, 12-blob-storage-cdn, 19-api-design, 17-unique-id-generation]
askedAt: [Meta, Twitter, Amazon, Google, LinkedIn, ShareChat]
---

# Design News Feed (Twitter / Facebook)

**In one line:** a user posts → it shows in followers' home feeds, newest-first or ranked. Core challenges: **fast feed load** when a user follows 500 people, and **delivering a celebrity's post (100 million followers)** without breaking the system.

**What the interviewer checks in this question:** fan-out on write vs read, hybrid fix for the celebrity problem, feed cache design, cursor pagination.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "One-way (Twitter) or two-way (Facebook)?" | One-way | Asymmetric graph, celebrities |
| "Chronological or ranked?" | Chronological first, ranking briefly | Ranking as a separate layer |
| "DAU, posts/day, avg follows?" | 300M DAU, 50M posts/day, avg 200 follows | Calculate fan-out load |
| "Celebrities?" | Yes, some have 100M+ followers | Hybrid fan-out needed |
| "Media?" | Yes, images/videos | S3 + CDN, only URL in feed |
| "How fresh?" | A few seconds is fine | Async fan-out via queue |
| "Likes, comments, notifications?" | Counts only | Counter service, out of scope |

> **Say:** "2 flows: create post and get feed. Reads dominate, so I precompute feeds in Redis, with a hybrid model for celebrities."

## Step 2: Requirements

**Functional**
1. Users post text + media
2. Follow/unfollow
3. Home feed: posts from followed users, newest first, infinite scroll

**Out of scope:** likes/comments write path, notifications, search, ML ranking details.

**Non-functional — in priority order.** This order decides the whole architecture, so state it on purpose:
1. **Feed-load latency.** The feed is the app's home screen, opened constantly, so p99 < 200 ms. You can't afford to merge 200 followees' posts on every open — which is exactly why feeds are precomputed and cached instead of queried live.
2. **Read availability.** Feed reads must be 99.99%, and slightly stale is fine. A feed that opens with 5-second-old content is a non-event; a feed that fails to open is a crisis — so reads must survive even when the write/fan-out side is degraded.
3. **Freshness is eventual.** A post reaching followers in p95 ~5 sec is acceptable, which is what lets fan-out be asynchronous (via a queue) instead of blocking the poster.
4. **Scale.** 300M DAU, ~35K feed reads/sec against only 600 posts/sec — a heavily read-skewed system, which is the core reason we do work at write time (fan-out) to make reads cheap.

**CAP choice:** AP. A post arriving 5 sec late is fine; a feed that won't open is not — so we favour availability and accept eventual consistency on the feed.

## Step 3: Estimation (only what changes the design)

The point of this step is to find the one number that breaks the obvious design — and here it's the celebrity.

- **The read:write skew justifies precomputing feeds.** Posts are 50M/day ≈ **600/sec** (peak ~3K/sec), but feed reads are 300M DAU × ~10 opens ≈ 3B/day ≈ **35K/sec**, peaking ~150K. You cannot assemble a feed from scratch 150K times a second, so feeds must be precomputed and read from a cache.
- **Average fan-out is large but fine.** 600 posts/sec × 200 avg followers = **~120K feed inserts/sec**. That's a lot, but it's steady and parallelisable across workers, so for normal users fan-out-on-write works.
- **The queue is modest — which rules Kafka out here.** Post events are ~600/sec (peak 3K); even splitting big authors into 1K-follower batches gives only a few thousand msgs/sec. That's SQS territory, not Kafka — we don't need Kafka's throughput or replay for a single consumer.
- **The celebrity is the number that breaks everything.** One post by a 100M-follower account = **100M feed writes**. At that fan-out, pure push would take minutes and swamp the workers. *This single case* is why we can't push for everyone and need a hybrid (push for normal, pull for celebrities).
- **Feed cache size is affordable.** 300M active users × 500 ids × 8 bytes ≈ **~1.2 TB** of Redis if we store only post_ids for active users — which is why the feed holds ids, not full posts.

> **Say:** "Reads dwarf writes (150K vs 3K), so feeds are precomputed. Average fan-out (120K/sec) is fine — the one number that breaks it is a celebrity's 100M-write post, which is why the model is hybrid."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| User | id, name, follower_count, is_celebrity |
| Post | post_id (Snowflake, time-sortable), author_id, text, media_urls, created_at |
| Follow | follower_id, followee_id, created_at |
| Feed entry (cache) | user_id → list of post_ids sorted by time |

```mermaid
erDiagram
  USER ||--o{ POST : authors
  USER ||--o{ FOLLOW : follows
  USER ||--o{ FEED_ENTRY : has
  POST ||--o{ FEED_ENTRY : "fans out to"
```

## Step 5: APIs

```http
POST /posts                {text, mediaIds[]}          → {postId}
POST /media/upload-url     {contentType}               → {uploadUrl, mediaId}
POST /users/{id}/follow                                → 204
DELETE /users/{id}/follow                              → 204
GET  /feed?cursor=<lastPostId>&limit=20                → {posts[], nextCursor}
```

> **Say:** "Cursor pagination, not offset: offsets duplicate/skip when new posts arrive, and large offsets are slow."

## Step 6: High-level design — start naive, then let the numbers break it

Build the pull-based strawman first, then let each number push it toward precompute and the hybrid model.

**v1 — the strawman.** One service over Postgres with `posts` and `follows` tables; the feed is a live query: "give me the latest posts of everyone I follow, sorted by time." This is correct and dead simple, and for a small graph it's genuinely the right answer. Now the numbers break it:

1. **150K feed reads/sec × 200 followees breaks the live query.** Joining and sorting 200 authors' recent posts on every open can't hit p99 < 200 ms at that volume. → **Precompute each user's feed into Redis** (a ZSET of post_ids) so a read is one range query, not a 200-way merge.
2. **Precompute needs someone to do the work off the write path.** The poster can't wait while we write to 200 feeds. → Put a **queue (SQS) + fan-out workers** between posting and feed-writing; the Post Service just saves and enqueues, workers do the inserts asynchronously.
3. **Celebrities break fan-out-on-write.** Pushing a 100M-follower post into 100M feeds takes minutes and overwhelms the workers. → Go **hybrid**: push for normal authors, and for celebrities skip the push entirely and **pull** their recent posts at read time, merging them into the feed.
4. **50M posts/day with time-ordered reads break a single Postgres.** → Store posts in **Cassandra** (write-heavy, time-ordered per author), and keep large media out of the DB entirely in **S3 + CDN**, with only the URL in the post.

```mermaid
flowchart LR
  C["Client app"] --> G["API Gateway"]
  G --> PS["Post Service"]
  G --> FS["Feed Service"]
  G --> GS["Follow Graph Service"]
  PS --> PDB[("Posts DB Cassandra")]
  PS --> Q[["SQS fan-out queue"]]
  Q --> FO["Fan-out Workers"]
  FO --> GS
  GS --> GDB[("Follow Graph DB")]
  FO --> FC[("Redis feed cache")]
  FS --> FC
  FS --> PDB
  C --> CDN["CDN"]
  CDN --> S3[("S3 media")]
```

The structural idea to defend: **read-time work is minimised by doing fan-out at write time**, and the one exception (celebrities) is handled by pull — that split is the heart of the design.

**Walk one request through it:**
1. **Post (write).** Client → Gateway → Post Service. The Post Service assigns a Snowflake `post_id` (time-sortable), writes the post to Cassandra, puts a `post-created` event on SQS, and acks the client immediately — it never waits for fan-out, which is what keeps posting fast.
2. **Fan-out (async).** Fan-out Workers pull the event, ask the Follow Graph Service for the author's followers, and for a **normal** author `ZADD` the post_id into each follower's Redis feed, trimming to 500. For a **celebrity** author they skip the push entirely — the post stays only in `user_posts`, to be pulled at read time.
3. **Media.** The client uploads bytes straight to S3 via a pre-signed URL; the post carries only the URL, and downloads are served by the CDN — so media never flows through the app servers.
4. **Feed read.** Client → Gateway → Feed Service. It reads the pushed post_ids from Redis, merges in the recent posts of any followed celebrities (from cached `user_posts`), hydrates the details from the post cache / Cassandra, ranks, and returns with a cursor. The merge is cheap because a user follows only a handful of celebrities.

**What lives where, and why:**
- **Posts DB (Cassandra)** — source of truth for posts; write-heavy (50M/day) and read time-ordered per author, which is exactly Cassandra's partition-plus-clustering strength, where Postgres would need manual sharding.
- **Follow Graph DB** — stores both directions (who I follow, and my followers); the followers index is what fan-out reads to know where to push. Not a graph DB, because we only ever do 1-hop lookups.
- **SQS fan-out queue** — buffers `post-created` events with retries + DLQ and lets workers autoscale on backlog. SQS (not Kafka) because there's one consumer and the volume is only a few thousand msgs/sec.
- **Redis feed cache** — per-user `feed:{id}` ZSET holding **post_ids only**, capped at 500. It's derived data (rebuildable), so Redis's volatility is fine, and ids-only keeps it to ~1.2 TB instead of 500× that.
- **S3 + CDN** — the media bytes and their delivery, kept off the app servers to save bandwidth and latency.

## Step 7: Main flow: posting and reading the feed

```mermaid
sequenceDiagram
  participant A as Author
  participant PS as Post Service
  participant Q as SQS
  participant FO as Fan-out Worker
  participant FC as Redis Feed
  participant U as Follower
  participant FS as Feed Service
  A->>PS: POST /posts
  PS->>PS: save post, postId = snowflake
  PS->>Q: post-created message
  PS-->>A: 201 postId
  Q->>FO: receive message
  FO->>FO: if author is a celebrity, skip fan-out
  FO->>FC: ZADD feed of each follower, trim to 500
  U->>FS: GET /feed
  FS->>FC: ZREVRANGE feed u1 0 20
  FS->>FS: merge recent posts of followed celebrities
  FS->>FS: hydrate post details from cache, rank
  FS-->>U: posts and nextCursor
```

## Step 8: Data model & DB choice — pick the store from the access pattern

List the access patterns first; each one points at its store:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Posts | write-heavy, read "latest N by author", by post_id | **Cassandra** (`user_posts`: PK author_id, CK post_id DESC) | time-ordered partition reads at 50M writes/day, no joins needed |
| Follow graph | 1-hop: my followees, and an author's followers | **Sharded MySQL / Cassandra**, both directions | simple key lookups both ways; fan-out needs the reverse index |
| Home feed | read newest-first per user, 150K reads/sec | **Redis ZSET** `feed:{user_id}` (ids only, max 500) | in-memory range reads; derived data, so volatility is fine |
| Post details for hydration | `MGET` by post_id on each read | **Redis HASH** `post:{post_id}`, miss → Cassandra | avoids a Cassandra hit per post on the hot read path |

```sql
posts(post_id PK, author_id, text, media_urls, created_at)
  -- Cassandra, partition by post_id. Extra table user_posts(author_id, post_id DESC) for profile + celebrity pull
follows(follower_id, followee_id, created_at)   -- PK(follower_id, followee_id)
followers(followee_id, follower_id)             -- reverse index, for fan-out
```

```text
Redis ZSET       feed:{user_id}  → member = post_id, score = post_id (time)  max 500
Redis HASH       post:{post_id}  → post details cache
```

**Why not one database for everything?** The three data shapes pull in different directions. Posts are a write-heavy, time-ordered firehose read only by author — Cassandra's partition-plus-clustering model fits, and Postgres would force manual sharding as soon as 50M/day piles up. The follow graph is tiny key lookups in both directions; it needs the *reverse* (followers) index that fan-out reads, which is a denormalisation you'd fight in a relational model. The feed is pure derived, rebuildable data read 150K times a second — it belongs in memory (Redis), and storing it durably would be wasted cost since we can always rebuild it by pull. One store can't be write-optimised, graph-shaped, and sub-ms in-memory at once, so we use the right tool for each.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Fan-out on write vs fan-out on read

**NFR:** feed p99 < 200 ms without breaking the write path.

| | Fan-out on write (push) | Fan-out on read (pull) |
|---|---|---|
| How | Post → every follower's feed | Fetch + merge on open |
| Read | Very fast, one Redis read | Slow, merge 200 users |
| Write | Heavy, celebrity = 100M writes | Light, just save |
| Waste | Feeds for inactive users too | None |
| Best for | Normal users | Celebrities |

**Trade-off:** storage + write cost (inactive users too) ↔ feed in one Redis read.

### 9.2 Celebrity problem: hybrid model

**NFR:** freshness ~5 sec, even for celebrity posts.

- Normal users (< 10K followers): **push** via fan-out workers.
- Celebrities (> 10K–100K, `is_celebrity`): **pull**, post goes into no feed.
- Read: Redis feed + latest posts of followed celebrities (`user_posts`, cached) → merge by time.
- Skip fan-out for inactive users (30 days); rebuild via pull when they return.

```mermaid
flowchart LR
  P["New post"] --> D{"Author celebrity?"}
  D -- "No" --> PUSH["Push to followers feed in Redis"]
  D -- "Yes" --> STORE["Only store in user_posts"]
  R["Feed read"] --> M["Merge pushed feed + celebrity posts"]
  PUSH --> M
  STORE --> M
```

> **Say:** "Push for normal users, pull for celebrities. A user follows only a few dozen celebrities, so the read-time merge is cheap."

**Trade-off:** merge step on read (a bit more complex/slower) ↔ no 100M-write explosion.

### 9.3 Feed cache and hydration

**NFR:** latency + Redis memory (~1.2 TB) under control.

- Feed holds only **post_ids**; edit/delete updates one place.
- Hydration: `MGET post:{id}` from the post cache, miss → Cassandra.
- Like/comment counts from a separate counter service, short TTL cache.
- Feed capped at 500; older posts pulled from the DB.
- Unfollow: async cleanup, or filter at read time (cheap).

**Trade-off:** one extra `MGET` per read ↔ 500x less memory, edit/delete in one place.

### 9.4 Pagination and ranking

**NFR:** infinite scroll without duplicates, stable latency.

- **Cursor:** `nextCursor = last post_id`, next: `post_id < cursor`. Snowflake is time-sortable → new posts do not shift pages.
- **Ranking:** ~500 candidates → score (recency, author interaction, likes velocity, media type) → top 20. ML details out of scope.
- "N new posts" banner: client polls every 30 sec or SSE.

**Trade-off:** no "jump to page 7" ↔ stable, fast pages.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Hybrid fan-out** | Fast read, no celebrity write explosion | **Pure push:** 100M writes, minutes of lag. **Pure pull:** 200 queries/open. Sacrifice: merge logic |
| **SQS async fan-out** | ~600 events/sec, retries + DLQ, autoscale | **Kafka:** one consumer, no replay, extra ops. **Sync:** 10K followers = seconds. Sacrifice: ordering, replay |
| **Redis feed, post_ids only** | 35K–150K reads/sec, little memory | **Full post:** 500x duplicate. **DB pull:** breaks p99. Sacrifice: ~1.2 TB RAM, hydration |
| **Cassandra for posts** | Write-heavy, time-ordered per author | **Single Postgres:** manual sharding. Sacrifice: no joins/txns |
| **Cursor pagination** | Stable pages, fast `post_id < cursor` | **Offset:** duplicates, slow. Sacrifice: no random page jump |
| **S3 + CDN for media** | No app server bandwidth, low latency | **DB/app servers:** costly, slow. Sacrifice: CDN cost, URL signing |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Fan-out workers lag | Posts arrive late | Autoscale on queue depth, alert on oldest-message age |
| Redis feed shard down | Some feeds empty | Replica failover, or rebuild via pull |
| Celebrity post goes viral | Heavy reads on `user_posts` | Cache recent posts locally/Redis, short TTL |
| Duplicate message (at-least-once) | Same post twice | ZSET member = post_id, duplicate ignored |
| Post deleted | Id still in feeds | Skip on hydration, async cleanup |
| Hot user feed key | Load on one Redis node | Shard by user_id, read replicas |

## Step 12: How to make it better (say this yourself at the end)

- **ML ranking** with a feature store + A/B testing
- **Real-time "new posts" push** via SSE/WebSocket for active users
- **Switch to Kafka** when moderation, search, notifications also read post-created (3+ consumers, replay)

## Step 13: Likely follow-up questions

- "Celebrity threshold?" → follower count (~10K–100K) + posting frequency, tuned via config
- "New follow, old posts?" → async job merges their last 20 posts into the feed
- "Whole feed cache lost?" → derived data; rebuild on demand via pull, warm gradually
- "Ranking + cursor?" → cache the ranked list per session, cursor = position/score
- "Like counts?" → counter service, Redis INCR + periodic DB flush
- **Senior signal:** peak 3K posts/sec × 200 = 600K Redis writes/sec. Queue lag breaks 5 sec freshness: alert on oldest-message age, skip inactive users, active feeds first.

## 2-minute recap

> Reads dwarf writes, so feeds are precomputed into Redis (post_ids only, max 500). A post goes to Cassandra plus an SQS event (not Kafka — one consumer, modest volume). Fan-out workers push the post_id into each follower's feed; the one case that breaks pure push is a celebrity's 100M-write post, so celebrities are left to pull and merged in at read time — the hybrid model — and inactive users are skipped to save fan-out. The Feed Service reads ids → hydrates details from the post cache → ranks → returns a cursor (the last Snowflake post_id, which is time-sortable so pages stay stable). Media goes client → pre-signed URL → S3 and is served from the CDN, never through the app servers.

## Checklist

- [ ] I can ask the clarifying questions (follow type, ranking, celebrities, media)
- [ ] I can build the fan-out on write vs read table without notes
- [ ] I can explain the celebrity problem and the hybrid model
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can tell why the feed cache holds only ids, and how hydration works
- [ ] I can explain why cursor pagination is better than offset
- [ ] I can tell the basic ranking flow (candidates → score → top N)
- [ ] I can say 3 trade-offs from the decision table without notes
