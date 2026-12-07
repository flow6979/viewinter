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

**Non-functional — in priority order** (decides the whole architecture):
1. **Feed-load latency** — the home screen, opened constantly → p99 < 200 ms; can't merge 200 followees per open → precompute + cache, not live query.
2. **Read availability** — 99.99%, slightly stale is fine. A 5-sec-old feed is a non-event, a feed that won't open is a crisis → reads must survive a degraded write/fan-out side.
3. **Freshness eventual** — p95 ~5 sec to reach followers → fan-out can be async (queue), not blocking the poster.
4. **Scale** — 300M DAU, ~35K feed reads/sec vs only 600 posts/sec → heavily read-skewed → do work at write time (fan-out) to make reads cheap.

**CAP:** AP. A 5-sec-late post is fine; a feed that won't open is not → favour availability, eventual consistency on the feed.

## Step 3: Estimation (only what changes the design)

Find the one number that breaks the obvious design — here it's the celebrity:

- **Read:write skew** — posts ~600/sec (peak ~3K), feed reads ~35K/sec (peak ~150K) → can't assemble a feed 150K/sec → precompute + cache.
- **Average fan-out** — 600 posts/sec × 200 followers = **~120K inserts/sec** → heavy but steady + parallelisable → fan-out-on-write works for normal users.
- **Modest queue** — ~600 events/sec (peak 3K), even batched → a few thousand msgs/sec → SQS territory, not Kafka (one consumer, no replay need).
- **The celebrity breaks everything** — one 100M-follower post = **100M feed writes** → pure push takes minutes and swamps workers → this one case forces a hybrid (push normal, pull celebrities).
- **Feed cache affordable** — 300M × 500 ids × 8 B ≈ **~1.2 TB** Redis storing only post_ids → feed holds ids, not full posts.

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
  USER {
    string id PK
    bool is_celebrity
  }
  POST {
    string post_id PK
    string author_id FK
    datetime created_at
  }
  FOLLOW {
    string follower_id FK
    string followee_id FK
    datetime created_at
  }
  FEED_ENTRY {
    string user_id FK
    string post_id FK
    datetime created_at
  }
  USER ||--o{ POST : "authors (author_id)"
  USER ||--o{ FOLLOW : "follows (follower_id)"
  USER ||--o{ FEED_ENTRY : "has (user_id)"
  POST ||--o{ FEED_ENTRY : "fans out to (post_id)"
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

Build the pull-based strawman, then let each number push it toward precompute + hybrid:

**v1 — strawman.** One service over Postgres with `posts` + `follows`; the feed is a live query: "latest posts of everyone I follow, sorted by time." Correct and dead simple; for a small graph it's the right answer. Now break it:

1. **150K reads/sec × 200 followees** breaks the live query (can't join+sort 200 authors per open under 200 ms) → **precompute each feed into Redis** (ZSET of post_ids) → a read is one range query, not a 200-way merge.
2. **Precompute off the write path** — poster can't wait to write 200 feeds → **queue (SQS) + fan-out workers**; Post Service saves + enqueues, workers insert async.
3. **Celebrities break fan-out-on-write** (100M feeds takes minutes, overwhelms workers) → **hybrid**: push normal authors, skip the push for celebrities and **pull** their recent posts at read time, merging in.
4. **50M posts/day + time-ordered reads** break single Postgres → posts in **Cassandra** (write-heavy, time-ordered per author); large media out of the DB in **S3 + CDN**, only the URL in the post.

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

Structural idea to defend: **fan-out at write time minimises read-time work**, and the one exception (celebrities) is handled by pull — that split is the heart of the design.

**Flow:** Post → Post Service assigns a Snowflake `post_id` (time-sortable), writes to Cassandra, puts a `post-created` event on SQS, acks immediately (never waits for fan-out). Fan-out workers pull the event, get followers from the Follow Graph, and for a **normal** author `ZADD` the post_id into each follower's Redis feed (trim to 500); for a **celebrity** they skip the push — the post stays only in `user_posts` for read-time pull. Media: client uploads to S3 via pre-signed URL, post carries only the URL, CDN serves downloads (never through app servers). Feed read → Feed Service reads pushed post_ids from Redis, merges recent posts of followed celebrities (cached `user_posts`), hydrates from post cache / Cassandra, ranks, returns a cursor. The merge is cheap — a user follows only a handful of celebrities.

**What lives where:** **Posts DB (Cassandra)** = posts source of truth — write-heavy (50M/day), time-ordered per author (its partition+clustering strength; Postgres = manual sharding); **Follow Graph DB** = both directions, followers index is what fan-out reads — not a graph DB, only 1-hop lookups; **SQS** = `post-created` buffer with retries + DLQ, workers autoscale on backlog — not Kafka (one consumer, few thousand msgs/sec); **Redis feed cache** = per-user `feed:{id}` ZSET of **post_ids only**, capped 500 — derived/rebuildable so volatility is fine, ids-only keeps it ~1.2 TB (not 500×); **S3 + CDN** = media bytes + delivery, off the app servers.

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

**Why not one DB?** Three shapes pull different ways. Posts = write-heavy, time-ordered firehose read by author → Cassandra's partition+clustering fits; Postgres = manual sharding at 50M/day. Follow graph = tiny two-way key lookups needing the *reverse* (followers) index for fan-out — a denormalisation you'd fight in relational. Feed = pure derived, rebuildable data read 150K/sec → memory (Redis); durable storage is wasted cost (rebuild by pull). One store can't be write-optimised, graph-shaped, and sub-ms in-memory at once.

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
