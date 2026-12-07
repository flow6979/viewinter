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

**Ek line me:** users photos upload karte hain, ek-doosre ko follow karte hain, home feed dekhte hain, like aur comment karte hain, aur 24-ghante ki stories post karte hain. Poora interview teen waadon pe tika hai: **heavy media fast upload + serve ho, feed jaldi bane, aur ye sab tab bhi tike jab 50 crore followers wala celebrity post kare.**

**Interviewer asal me kya dekhta hai:** kya tum media bytes ko app servers se door rakh sakte ho (direct-to-S3 upload, CDN reads), unhe async process kar sakte ho, hybrid fan-out se feed banao jo celebrity problem jhele, aur hot like-counters available rakho — ek read-heavy social app ko cache-and-blob pipeline me badal do.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Design Instagram" bahut bada hai, isliye pehle use chhota karo. Har jawab architecture badalta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Upload, follow, feed, likes? Stories?" | Haan, stories bhi | Stories ko TTL storage chahiye jo auto-expire ho |
| "Videos/reels bhi?" | Photos focus, video brief | Transcoding alag cheez → out of scope ([YouTube](../02-questions/t1-07-youtube.md)) |
| "Feed chronological ya ranked?" | Simple ranking, mostly recent | Precomputed feed + light rerank, poora ML stack nahi |
| "Scale?" | 500M DAU, 100M uploads/day | Bada storage + CDN non-negotiable |
| "Post turant feed me dikhe?" | Kuch second delay chalega | Fan-out async ho sakta hai |
| "Like count exact?" | Approx, eventually exact | Counter sharding / batched updates, live `count+1` nahi |
| "Search, DMs, explore?" | Out of scope | Mention karke aage badho |

> **Bolo:** "Main ise teen hisson me baantunga — media pipeline, social graph + feed, aur engagement. Ye ~100:1 read-heavy hai, isliye feed aur media aggressively cache hote hain."

## Step 2: Requirements

**Functional**
1. Photo + caption post, aur story jo 24 ghante baad gayab
2. Follow/unfollow
3. Home feed me followed users ki recent posts
4. Like, comment, counts dekhna

**Out of scope:** video/reels, DMs, search, explore, ads.

**Non-functional — priority order me** (ye aage ke decisions ko shape karta hai):
1. **Latency** — browsing app, to speed *hi* product hai: metadata ke liye feed p99 < 300ms, CDN se images < 100ms first byte. Isiliye feed precomputed, media edge se serve.
2. **Availability** — feed + image reads pe 99.99%; stale feed toote se behtar, to write path struggle kare tab bhi reads up.
3. **Durability** — uploaded photo *kabhi* lost nahi (stale count ke ulat), isiliye media pehle S3 (11 nines) pe.
4. **Consistency** — doosron ke liye eventual (followers ~5–10 sec me dekhein), par user ko apni *khud ki* post turant (read-your-own-writes).
5. **Scale** — 500M DAU, 100M uploads/day, ~100:1 read:write, celebrities ke followers crores me — wahi hybrid fan-out forcing karta hai.

**CAP choice:** feed, likes aur counts **AP** (stale count chalega, unavailable feed nahi); media **durability-first** S3 pe, kyunki photo khona wahi ek cheez hai jo undo nahi ho sakti.

## Step 3: Estimation (sirf jo design badle)

- **Media volume byte path se app servers ko hata deta hai.** 100M uploads/day = **~1,200/sec**, ~2 MB original + 3 resized (~500 KB) = **~250 TB/day**. Itna app servers ke *through* push nahi kar sakte → clients seedha S3 pe upload, app sirf metadata touch karti hai.
- **Read QPS precomputed, cached feed forcing karta hai.** 500M DAU × ~10 opens ≈ 5B reads/day ≈ **60K QPS avg, ~150K peak**. Har ek pe feed scratch se 300ms me impossible → precompute + cache.
- **Image QPS CDN forcing karta hai.** ~20 images/open = **~1M+ image req/sec** — sirf CDN absorb kar sakta hai; S3-direct slow + egress pe barbaad.
- **Fan-out me celebrity problem dikhta hai.** Ordinary users ~200 followers × 1,200 posts/sec ≈ **240K feed writes/sec** — theek. Par ek celebrity post (25–50 cr followers) = ek post ke liye crores writes. Yahi asymmetry → hybrid fan-out.
- **Like volume + growth Cassandra ki taraf.** Likes 500M × ~10 ≈ 5B/day ≈ **~60K writes/sec**; post metadata ~1 KB × 100M/day ≈ 100 GB/day (~36 TB/yr). Write-optimised, horizontally-sharded → Cassandra, Postgres nahi.

> **Bolo:** "Guiding rule ye hai ki media bytes kabhi app servers ko touch na karein — clients direct S3 pe upload karte hain aur CDN se read, aur app servers sirf metadata handle karte hain."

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

> **Bolo:** "Upload: pre-signed URL → client S3 pe PUT. Feed cursor-based (nayi posts aati rehti hain)."

## Step 6: High-level design

Sabse simple cheez banao, phir har requirement se use todo.

**v1 — strawman.** Ek app service, ek Postgres DB, images ke liye S3 CDN ke peeche, aur feed read pe compute: `ORDER BY created_at LIMIT 20` un logon pe jinhe follow karte ho. Chhote app pe chalta hai. Ab ise todo:

1. **250 TB/day media app servers se nahi beh sakta.** → Client ko **pre-signed URL** do, seedha **S3** pe PUT, reads **CDN** se — bytes app ko touch nahi karte.
2. **Inline resizing har upload ko slow aur fragile banata.** → **Async** process: S3 event **Kafka** pe daalta hai, **Image Processor** 3 sizes banata hai, upload response turant return.
3. **150K QPS pe read pe feed compute 300ms miss karta hai — celebrity use poora tod deta hai.** → Har feed **Redis** list me **fan-out workers** se precompute, celebrities *hybrid* (posts read time pe merge, fan-out nahi).
4. **60K like-writes/sec aur 36 TB/yr Postgres ko kuchal dega.** → Posts, likes, comments **Cassandra** me (write-optimised, sharded); follows **sharded MySQL** me (sirf do-direction lookups).
5. **Per like live `count+1` viral posts pe hot row banata hai.** → Counts **Redis** me, batches me DB me flush.

Ye loads bahut alag hain (feed 150K, likes 60K, uploads 1.2K/sec), isliye har ek apni service banta hai. Isse ye architecture banta hai:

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

**Flow:** App `upload-url` maangta hai, phir pre-signed URL se bytes seedha S3 pe PUT, app servers bypass karke. S3 upload event Kafka pe daalta hai → Image Processor 3 sizes + WebP/AVIF banata hai, wapas S3 me likhta hai. Post write: app → Gateway → Post Service metadata **Cassandra** (source of truth) me likhta hai, media ready + publish ke baad `post.live` Kafka pe emit. Fan-out (async): workers `post.live` consume karte hain, author ke followers (Graph/MySQL se) nikaalte hain, har active follower ki **Redis feed list** me `post_id` push — celebrity ki post jaan-boojh ke fan-out *nahi* hoti (escape hatch). Feed read: Gateway → Feed Service **Redis** se precomputed `post_id` list leta hai, followed celebrities ki latest posts merge, Cassandra se hydrate, rank; images CDN se (hit → edge, miss → S3). Engagement: like/comment → Engagement Service → Cassandra me write + **Redis counter** increment (fast path jo UI padhta hai).

**Kya kahan rehta hai:** **Pre-signed URL + S3 + CDN** — media backbone: ek baar likhi, karodon baar padhi, isliye sasti durable S3 + CDN edge, kabhi app bandwidth se nahi. **Image Processor** — 3 sizes, WebP/AVIF, EXIF/GPS strip; async taaki slow resize "posted" response block na kare. **Kafka post-events** — throughput ke liye nahi (~1.2K/sec), par 2+ consumers (processor, fan-out, notifications), replay (Redis feed cluster lost ho to fan-out dobara), aur per-author ordering taaki `post.live` ko `post.deleted` overtake na kare. **Cassandra** — posts, likes, comments: 60K-writes/sec, 36 TB/yr firehose. **Sharded MySQL (follows)** — sirf do-direction lookups (kaun mujhe follow / main kaun), low write volume → simple sharded relational graph DB se behtar. **Fan-out + Redis feeds** — per active user precomputed `post_id` list (~500M × 500 × 8 B ≈ 2 TB RAM); isliye kyunki read pe pull + merge 150K QPS pe bahut slow hoga. **Feed Service** — precomputed feed ko celebrity posts ke saath merge, hydrate, rank.

**Requirement → component:** FR1 → Post Service, S3, Kafka, Image Processor (stories: TTL). FR2 → Graph + MySQL. FR3 → Fan-out, Redis, Feed Service, CDN. FR4 → Engagement, Cassandra, Redis counters.

## Step 7: Main flow: photo upload se feed tak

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

**Feed read:** `feed:{userId}` 20 post_ids + celebrity posts → merge + rank → metadata + CDN URLs.

## Step 8: Data model & DB choice

Pehle access patterns likho; is app ko sach me char alag stores chahiye:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Posts, likes, comments | 60K+ writes/sec, key se read, 36 TB/yr | **Cassandra** | write-optimised, auto-sharded, time-ordered clustering, joins ki zaroorat nahi |
| Follow graph | do-direction lookups, low write rate | **Sharded MySQL** | simple relational, dono directions indexed |
| Precomputed feeds + counters | per user list push/read, hot counters | **Redis** | in-memory list ops + atomic INCR feed-read speed pe |
| Image bytes | write once, karodon baar read | **S3 + CDN** | sabse sasta durable blob store, edge se serve |

```text
posts (Cassandra, partition = user_id, clustering = post_id DESC):
  user_id, post_id (Snowflake, time-sortable), caption, media_keys, status, created_at

follows (sharded MySQL, shard key = user_id):
  followers_by_user(user_id, follower_id)   -- fan-out ke liye
  following_by_user(user_id, followee_id)   -- feed read pe celebrities ke liye

likes (Cassandra, partition = post_id):  post_id, user_id        -- "maine like kiya?" check
post_counters (Redis + Cassandra counter): post_id, like_count, comment_count
comments (Cassandra, partition = post_id, clustering = created_at)
stories (Cassandra with TTL 86400 / Redis sorted set by time)
feed cache (Redis list): feed:{userId} → [post_id, ...] max 500
```

- **Snowflake post IDs** time-sortable hain, isliye precomputed feed ko celebrity posts ke saath merge karna ID pe simple merge-sort hai, koi extra timestamp lookup nahi.
- **Follow graph dono directions me** jaan-boojh ke store: fan-out-on-write ko author ke *followers* chahiye, feed-read ko *following* chahiye celebrities pull karne ko — dono se mehnga reverse scan bachta hai.

**Sab kuch ek database me kyun nahi?** Char workloads me kuch common nahi. Posts/likes firehose = 60K writes/sec, horizontal write scaling chahiye → Cassandra. Follow graph = chhota, relational, do fixed directions → sharded MySQL (Cassandra ki weak indexing chubhegi). Feed + counters = 150K QPS pe single-digit-ms read/mutate → Redis. Media = petabyte-scale edge blob → S3 + CDN. Koi shared store latency, write rate, ya cost tod dega.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Upload path aur image processing
**Kaunsi requirement:** durability + fast upload response, 250 TB/day pe.
Durable aur instant-feel alag-alag kheenchte hain → acceptance ko processing se alag karo. Client `upload-url` call karta hai, jo validate (size < 20 MB, image), post `UPLOADING` mark karta hai, aur **15-min pre-signed PUT URL** deta hai. Phir client **seedha S3 pe** upload (multipart + resumable, flaky mobile retry ke liye). S3 Kafka pe event fire karta hai → autoscaling **Image Processor** 3 sizes + WebP banata hai, EXIF/GPS strip, moderation (nudity/violence ML) chalata hai. Media ready *aur* publish ke baad hi post `LIVE` flip, `post.live` emit, fan-out trigger; fail ho to 3 retries, phir DLQ, user ko error.

> **Bolo:** "Upload S3 ki scale pe chalta hai aur poori app bandwidth bachati hai, aur processing async hai to user ko turant 'posted' dikhta hai — bhaari kaam peeche hota hai."

**Trade-off:** followers ko post processing khatam hone ke kuch second baad dikhti hai, user ke tap karte hi nahi.

### 9.2 Feed generation: hybrid fan-out
**Kaunsi requirement:** 150K peak QPS pe feed p99 < 300ms — celebrity posts samet. Detail: [News Feed](../02-questions/t1-03-news-feed.md).
Koi pure strategy nahi jhelti. **Fan-out on write** (har follower ki Redis list me post_id push) reads instant banata hai par ek celebrity post ko crores writes. **Fan-out on read** (read time pe sabki posts merge) write storm bachata hai par har open ko 200+ merges. Isliye **hybrid**, per author: normal users (< ~10K followers) **write pe**, celebrities (Virat Kohli, 25 cr followers) **read pe** — unki kuch recent posts open pe merge. **Inactive** users (30 din) skip, wapas aane pe rebuild, waste fan-out bachta hai. Redis lists me sirf 8-byte post_ids; content cache se hydrate.

**Trade-off:** celebrity posts read time pe merge se read latency thodi zyada, badle me crores rows kabhi nahi likhte.

### 9.3 Likes aur comments counters
**Kaunsi requirement:** hot posts pe availability aur ~60K like writes/sec.
Ek viral post (1 lakh likes/min) naive `count + 1` ko ek hot row bana deti hai. *Record* ko *count* se alag karo: record idempotent insert `likes(post_id, user_id)` me (dobara like no-op, "maine like kiya?" ka bhi jawab), aur dikhaya jaane wala count Redis `INCR post:123:likes`, jise background job har few sec Cassandra me flush karta hai. Sabse hot posts pe ek key bhi contended → **sharded counter** (10 keys, read pe sum). UI "1.2M likes" dikhata hai to exact precision waise bhi nahi chahiye. Comments: post_id se partition, time-ordered, cursor-paginated.

**Trade-off:** count kuch second stale; Redis crash pe last flush ke baad ke increments AOF pe depend.

### 9.4 Stories with TTL
**Kaunsi requirement:** cleanup jobs bina 24-hour expiry.
Stories aisi posts hain jo khud ko delete kar leti hain → expiry automatic banao, cron nahi. Same pre-signed upload, par metadata **24-hour TTL** ke saath — Cassandra (native TTL) ya Redis sorted set `stories:{userId}` timestamp se scored, `ZREMRANGEBYSCORE` se trimmed. **Tray** write pe `tray:{userId}` me fan-out (TTL ke saath), celebrities read time pe checked, feed ki tarah. Media khud **S3 lifecycle rule** se 24 ghante baad clean ("highlights" alag store).

**Trade-off:** S3 lifecycle sirf daily chalta hai, to media 24 hr se thoda zyada reh sakti hai — read path `expires_at` se filter karta hai to users kabhi nahi dekhte.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Pre-signed URL, client → S3** | Zero app bandwidth, S3 scale | **Upload proxy:** 250 TB/day app servers se. Sacrifice: validation processor me |
| **Async processing via Kafka** | Fast upload; 2+ consumers, replay, per-author order | **Resize in request:** spike pe down. **SQS:** replay nahi. Sacrifice: Kafka ops |
| **CDN for images** | 1M+ req/sec edge se | **S3 direct:** latency + egress. Sacrifice: delete/privacy pe CDN purge |
| **Hybrid fan-out + Redis lists** | Fast reads, celebrity write storm nahi | **Pure push:** 25 cr writes/post. **Pure pull:** 200+ merge per open. Sacrifice: ~2 TB RAM, do paths |
| **Cassandra for posts/likes/comments** | ~60K writes/sec, 36 TB/yr | **Sharded Postgres:** likes volume pe manual sharding. Sacrifice: no joins/transactions |
| **Sharded MySQL for follows** | Do-direction lookups, low writes | **Neo4j:** multi-hop chahiye hi nahi. Sacrifice: "mutual friends" mehnga |
| **Redis counters + flush** | Hot post pe fast, DB load kam | **`count+1` per like:** hot row contention. Sacrifice: seconds stale |
| **TTL for stories** | Auto expiry, no cleanup job | **Cron delete:** late chale to 24 hr ke baad bhi dikhe. Sacrifice: lazy delete, read filter |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Upload toota | Adhuri file | Multipart resumable; 1 hr purane `UPLOADING` posts cleanup |
| Processor backlog | Posts `PROCESSING` me atke | Kafka lag pe autoscale, low-res preview |
| Redis feed cache lost | Feeds khaali | Pull model rebuild, cache warm |
| CDN miss storm (viral) | S3 pe load | Origin shield, popular images pre-warm |
| Counter flush fail | DB count purana | Redis AOF + replica, flush idempotent (absolute value, delta nahi) |
| Follows shard hot | Celebrity follower list slow | Paginate; celebrity ka fan-out hota hi nahi |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **ML-ranked feed:** engagement model (likes, dwell time), candidates + online ranking.
- **Adaptive images:** device/network se size/format + blur placeholder.
- **Storage tiering:** 1 saal purani photos S3 IA / Glacier, cost 50%+ kam.
- **Multi-region:** caches per region, writes home region, async replication.

## Step 13: Interviewer ke likely follow-up sawal

- "Celebrity post sabki feed me?" → Fan-out on read, read time merge (9.2)
- "Unfollow pe feed se posts?" → Read time filter (following set), background cleanup
- "Feed pagination?" → Cursor = last post_id (Snowflake time-sortable)
- **Senior signal:** khud bolo: viral celebrity post teen jagah hot: Cassandra partition (`post_id` ke likes/comments), Redis counter key, CDN miss storm. Fix: sharded counters, comments `(post_id, bucket)` partition, origin shield; Redis feed cluster loss pe rebuild storm rate-limit.

## 2-minute recap (interview se pehle ye padho)

> Pre-signed URL → S3 → Kafka → Image Processor → LIVE → fan-out. CDN images. Cassandra posts/likes/comments, Snowflake IDs; follows sharded MySQL. Hybrid fan-out (celebrities read pe merge). Likes Redis INCR + flush, sharded counter. Stories TTL + S3 lifecycle.

## Checklist

- [ ] Pre-signed URL upload flow step-by-step bata sakta hoon
- [ ] Async image processing pipeline (S3 event → Kafka → workers) samjha sakta hoon
- [ ] Storage aur CDN ke numbers estimate kar sakta hoon
- [ ] Hybrid fan-out aur celebrity problem explain kar sakta hoon
- [ ] Hot like counter ka solution (Redis + flush + sharded counter) bata sakta hoon
- [ ] Stories ka TTL design bata sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
