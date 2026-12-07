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

**Ek line me:** user post kare → followers ki home feed me newest/ranked order me dikhe. Core challenge: **feed fast load** jab user 500 logon ko follow kare, aur **celebrity (10 crore followers) ki post sab tak** bina system tode.

**Is question me interviewer kya check karta hai:** fan-out on write vs read, celebrity problem ka hybrid, feed cache design, cursor pagination.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "One-way (Twitter) ya two-way (Facebook)?" | One-way | Asymmetric graph, celebrities |
| "Chronological ya ranked?" | Pehle chronological, ranking briefly | Ranking alag layer |
| "DAU, posts/day, avg follows?" | 300M DAU, 50M posts/day, avg 200 follows | Fan-out load calculate karo |
| "Celebrities hain?" | Haan, kuch ke 100M+ followers | Hybrid fan-out zaroori |
| "Media?" | Haan, images/videos | S3 + CDN, feed me sirf URL |
| "Kitni fresh feed?" | Kuch seconds chalega | Async fan-out via queue |
| "Likes, comments, notifications?" | Sirf counts | Counter service, out of scope |

> **Bolo:** "2 flows: create post aur get feed. Read heavy hai, isliye feed Redis me precompute; celebrities ke liye hybrid."

## Step 2: Requirements

**Functional**
1. Users text + media post karein
2. Follow/unfollow
3. Home feed: followed users ki posts, newest first, infinite scroll

**Out of scope:** likes/comments write path, notifications, search, ML ranking detail.

**Non-functional — priority order me** (poori architecture decide karta hai):
1. **Feed-load latency** — home screen, baar-baar khulti → p99 < 200 ms; har open pe 200 followees merge afford nahi → precompute + cache, live query nahi.
2. **Read availability** — 99.99%, thoda stale chalega. 5-sec purani feed koi baat nahi, feed na khulna crisis → reads degraded write/fan-out side pe bhi chalein.
3. **Freshness eventual** — p95 ~5 sec me followers tak → fan-out async (queue), poster ko block kiye bina.
4. **Scale** — 300M DAU, ~35K feed reads/sec vs sirf 600 posts/sec → bhaari read-skewed → kaam write time pe (fan-out) taaki reads saste.

**CAP:** AP. Post 5 sec late chalega; feed na khulna nahi → availability chunte hain, feed pe eventual consistency.

## Step 3: Estimation (sirf jo design badle)

Wo ek number dhoondho jo obvious design tode — yahan wo celebrity hai:

- **Read:write skew** — posts ~600/sec (peak ~3K), feed reads ~35K/sec (peak ~150K) → feed ko 150K/sec zero se assemble nahi kar sakte → precompute + cache.
- **Average fan-out** — 600 posts/sec × 200 followers = **~120K inserts/sec** → bhaari par steady + parallelisable → normal users ke liye fan-out-on-write chalta.
- **Mamooli queue** — ~600 events/sec (peak 3K), batch karke bhi → kuch hazaar msgs/sec → SQS territory, Kafka nahi (ek consumer, replay nahi chahiye).
- **Celebrity sab todta hai** — ek 100M-follower post = **10 crore feed writes** → pure push minutes legi aur workers ko doob degi → yahi ek case hybrid force karta (push normal, pull celebrities).
- **Feed cache affordable** — 300M × 500 ids × 8 B ≈ **~1.2 TB** Redis agar sirf post_ids → feed me ids, poore posts nahi.

> **Bolo:** "Reads writes se bahut bade (150K vs 3K), isliye feeds precompute. Average fan-out (120K/sec) theek — ek number jo use todta hai wo celebrity ki 10-crore-write post hai, isliye model hybrid hai."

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

> **Bolo:** "Cursor pagination, offset nahi: offset pe naye posts se duplicates/skip, aur bade offset slow."

## Step 6: High-level design — chhote se shuru karo, phir numbers use todein

Pull-based strawman banao, phir har number use precompute + hybrid ki taraf dhakele:

**v1 — strawman.** Ek service Postgres ke upar `posts` + `follows`; feed ek live query: "jinhe follow karta hoon unki latest posts, time se sorted." Sahi aur bilkul simple; chhote graph ke liye sahi jawab. Ab todo:

1. **150K reads/sec × 200 followees** live query todta hai (har open pe 200 authors join+sort 200 ms me nahi) → **har feed Redis me precompute** (post_ids ka ZSET) → read ek range query, 200-way merge nahi.
2. **Precompute write path se bahar** — poster 200 feeds likhne ka wait nahi kar sakta → **queue (SQS) + fan-out workers**; Post Service save + enqueue, workers async insert.
3. **Celebrities fan-out-on-write todte hain** (100M feeds minutes legi, workers doob) → **hybrid**: normal authors push, celebrities ke liye push skip aur read time pe unki recent posts **pull** karke merge.
4. **50M posts/day + time-ordered reads** single Postgres todte hain → posts **Cassandra** me (write-heavy, author-wise time-ordered); bada media DB se bahar **S3 + CDN** me, post me sirf URL.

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

Defend karne layak structural idea: **fan-out write time pe karke read-time kaam kam karte hain**, aur ek exception (celebrities) pull se — yahi split design ka dil hai.

**Flow:** Post → Post Service ek Snowflake `post_id` (time-sortable) deta, Cassandra me likhta, SQS pe `post-created` event daalta, turant ack (fan-out ka wait nahi). Fan-out workers event lete, Follow Graph se followers lete, aur **normal** author ke liye har follower ki Redis feed me post_id `ZADD` (500 pe trim); **celebrity** ke liye push skip — post sirf `user_posts` me read-time pull ke liye. Media: client S3 pe pre-signed URL se upload, post me sirf URL, download CDN se (app servers se nahi). Feed read → Feed Service Redis se pushed post_ids padhta, followed celebrities ki recent posts merge (cached `user_posts`), post cache / Cassandra se hydrate, rank, cursor deta. Merge sasta — user muthhi bhar celebrities hi follow karta.

**Kya kahan rehta hai:** **Posts DB (Cassandra)** = posts source of truth — write-heavy (50M/day), author-wise time-ordered (uski partition+clustering strength; Postgres = manual sharding); **Follow Graph DB** = dono directions, followers index wahi jo fan-out padhta — graph DB nahi, sirf 1-hop lookups; **SQS** = `post-created` buffer retries + DLQ ke saath, workers backlog pe autoscale — Kafka nahi (ek consumer, kuch hazaar msgs/sec); **Redis feed cache** = per-user `feed:{id}` ZSET, **sirf post_ids**, cap 500 — derived/rebuildable to volatility theek, ids-only ~1.2 TB (500× nahi); **S3 + CDN** = media bytes + delivery, app servers se bahar.

## Step 7: Main flow: post karna aur feed padhna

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
  FO->>FO: author celebrity hai to skip fan-out
  FO->>FC: ZADD feed of each follower, trim to 500
  U->>FS: GET /feed
  FS->>FC: ZREVRANGE feed u1 0 20
  FS->>FS: merge recent posts of followed celebrities
  FS->>FS: hydrate post details from cache, rank
  FS-->>U: posts and nextCursor
```

## Step 8: Data model & DB choice — store access pattern se chuno

Pehle access patterns likho; har ek apne store ki taraf ishaara karta:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Posts | write-heavy, "author ki latest N" read, post_id se | **Cassandra** (`user_posts`: PK author_id, CK post_id DESC) | 50M writes/day pe time-ordered partition reads, joins nahi chahiye |
| Follow graph | 1-hop: mere followees, aur author ke followers | **Sharded MySQL / Cassandra**, dono directions | dono taraf simple key lookups; fan-out ko reverse index chahiye |
| Home feed | per user newest-first read, 150K reads/sec | **Redis ZSET** `feed:{user_id}` (sirf ids, max 500) | in-memory range reads; derived data, to volatility theek |
| Hydration ke liye post details | har read pe post_id se `MGET` | **Redis HASH** `post:{post_id}`, miss → Cassandra | hot read path pe per post Cassandra hit se bachta |

```sql
posts(post_id PK, author_id, text, media_urls, created_at)
  -- Cassandra, partition by post_id. Extra table user_posts(author_id, post_id DESC) for profile + celebrity pull
follows(follower_id, followee_id, created_at)   -- PK(follower_id, followee_id)
followers(followee_id, follower_id)             -- reverse index, fan-out ke liye
```

```text
Redis ZSET       feed:{user_id}  → member = post_id, score = post_id (time)  max 500
Redis HASH       post:{post_id}  → post details cache
```

**Ek DB me kyun nahi?** Teeno shapes alag directions me kheenchte. Posts = write-heavy, time-ordered firehose author se padhi → Cassandra ka partition+clustering fit; Postgres = 50M/day pe manual sharding. Follow graph = dono taraf chhote key lookups, use *reverse* (followers) index chahiye fan-out ke liye — relational me denormalisation jisse ladna padta. Feed = pure derived, rebuildable data 150K/sec padhi → memory (Redis); durable store wasted cost (pull se rebuild). Ek store ek saath write-optimised, graph-shaped, aur sub-ms in-memory nahi ho sakta.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Fan-out on write vs fan-out on read

**NFR:** feed p99 < 200 ms, write path tode bina.

| | Fan-out on write (push) | Fan-out on read (pull) |
|---|---|---|
| Kaise | Post → har follower ki feed | Open pe fetch + merge |
| Read | Super fast, ek Redis read | Slow, 200 users merge |
| Write | Heavy, celebrity = 100M writes | Halka, sirf save |
| Waste | Inactive users ki feed bhi | Nahi |
| Best for | Normal users | Celebrities |

**Trade-off:** storage + write cost (inactive users bhi) ↔ ek Redis read me feed.

### 9.2 Celebrity problem: hybrid model

**NFR:** freshness ~5 sec, celebrity post pe bhi.

- Normal users (< 10K followers): **push** via fan-out workers.
- Celebrities (> 10K–100K, `is_celebrity`): **pull**, post kisi feed me nahi jaati.
- Read: Redis feed + followed celebrities ki latest posts (`user_posts`, cached) → merge by time.
- Inactive users (30 din) ko fan-out skip; wapas aayein to pull se rebuild.

```mermaid
flowchart LR
  P["New post"] --> D{"Author celebrity?"}
  D -- "No" --> PUSH["Push to followers feed in Redis"]
  D -- "Yes" --> STORE["Only store in user_posts"]
  R["Feed read"] --> M["Merge pushed feed + celebrity posts"]
  PUSH --> M
  STORE --> M
```

> **Bolo:** "Normal users push, celebrities pull. User kuch dozen celebrities hi follow karta hai, isliye read-time merge sasta."

**Trade-off:** read pe merge step (thoda complex/slow) ↔ 100M writes ka explosion nahi.

### 9.3 Feed cache aur hydration

**NFR:** latency + Redis memory (~1.2 TB) control me.

- Feed me sirf **post_ids**; edit/delete ek jagah update.
- Hydration: `MGET post:{id}` post cache se, miss → Cassandra.
- Like/comment counts alag counter service, short TTL cache.
- Feed cap 500; purani posts DB se pull.
- Unfollow: async cleanup, ya read time filter (cheap).

**Trade-off:** har read pe extra `MGET` ↔ 500x kam memory, edit/delete ek jagah.

### 9.4 Pagination aur ranking

**NFR:** infinite scroll bina duplicates, stable latency.

- **Cursor:** `nextCursor = last post_id`, next: `post_id < cursor`. Snowflake time-sortable → naye posts se page shift nahi.
- **Ranking:** ~500 candidates → score (recency, author interaction, likes velocity, media type) → top 20. ML detail out of scope.
- "N new posts" banner: client 30 sec poll ya SSE.

**Trade-off:** "page 7 pe jump" nahi ↔ stable, fast pages.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Hybrid fan-out** | Fast read, no celebrity write explosion | **Pure push:** 100M writes, minutes lag. **Pure pull:** 200 queries/open. Sacrifice: merge logic |
| **SQS async fan-out** | ~600 events/sec, retries + DLQ, autoscale | **Kafka:** ek consumer, no replay, extra ops. **Sync:** 10K followers = seconds. Sacrifice: ordering, replay |
| **Redis feed, post_ids only** | 35K–150K reads/sec, kam memory | **Full post:** 500x duplicate. **DB pull:** p99 tootega. Sacrifice: ~1.2 TB RAM, hydration |
| **Cassandra for posts** | Write-heavy, time-ordered per author | **Single Postgres:** manual sharding. Sacrifice: no joins/txns |
| **Cursor pagination** | Stable pages, fast `post_id < cursor` | **Offset:** duplicates, slow. Sacrifice: random page jump nahi |
| **S3 + CDN for media** | No app server bandwidth, low latency | **DB/app servers:** costly, slow. Sacrifice: CDN cost, URL signing |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Fan-out workers lag | Posts late | Queue depth pe autoscale, oldest-message age alert |
| Redis feed shard down | Kuch feeds khali | Replica failover, ya pull se rebuild |
| Celebrity post viral | `user_posts` pe heavy reads | Recent posts local/Redis cache, short TTL |
| Duplicate message (at-least-once) | Same post do baar | ZSET member = post_id, duplicate ignore |
| Post delete | Feeds me id baaki | Hydration pe skip, async cleanup |
| Hot user ka feed key | Ek Redis node pe load | Shard by user_id, read replicas |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **ML ranking** with feature store + A/B testing
- **Real-time "new posts" push** via SSE/WebSocket, active users ke liye
- **Kafka tab:** moderation, search, notifications bhi post-created padhein (3+ consumers, replay)

## Step 13: Interviewer ke likely follow-up sawal

- "Celebrity threshold?" → follower count (~10K–100K) + posting frequency, config se tune
- "Naya follow, purani posts?" → async job uske last 20 posts feed me merge
- "Feed cache poora gaya?" → derived data; pull se on-demand rebuild, gradually warm
- "Ranking + cursor?" → ranked list session ke liye cache, cursor = position/score
- "Likes count?" → counter service, Redis INCR + periodic DB flush
- **Senior signal:** peak 3K posts/sec × 200 = 600K Redis writes/sec. Queue lag → 5 sec freshness tooti: oldest-message age alert, inactive skip, active feeds pehle.

## 2-minute recap (interview se pehle ye padho)

> Reads writes se bahut bade, isliye feeds Redis me precompute (sirf post_ids, max 500). Post Cassandra me jaata + ek SQS event (Kafka nahi — ek consumer, mamooli volume). Fan-out workers post_id har follower ki feed me push karte; wo ek case jo pure push ko todta hai wo celebrity ki 100M-write post hai, isliye celebrities ko pull pe chhoda jaata aur read time pe merge kiya jaata — hybrid model — aur inactive users ko fan-out bachane ko skip karte. Feed Service ids padhta → details post cache se hydrate → rank → cursor deta (last Snowflake post_id, jo time-sortable hai to pages stable rehte). Media client → pre-signed URL → S3 jaata aur CDN se serve hota, kabhi app servers se nahi.

## Checklist

- [ ] Clarifying sawal (follow type, ranking, celebrities, media) pooch sakta hoon
- [ ] Fan-out on write vs read ka table bina dekhe bana sakta hoon
- [ ] Celebrity problem aur hybrid model samjha sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Feed cache me sirf ids kyun, aur hydration kaise hota hai, bata sakta hoon
- [ ] Cursor pagination offset se better kyun hai, explain kar sakta hoon
- [ ] Ranking ka basic flow (candidates → score → top N) bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
