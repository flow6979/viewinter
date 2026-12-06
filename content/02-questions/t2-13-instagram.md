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

"Design Instagram" bahut bada hai, isliye pehla kaam use chhota karna hai. Neeche har jawab architecture badalta hai, isliye draw karne se pehle settle karo:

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

**Non-functional — priority order me.** Ye order aage ke decisions ko shape karta hai, isliye soch-samajh ke bolo:
1. **Latency.** Ye browsing app hai, to speed *hi* product hai: metadata ke liye feed p99 < 300ms, aur CDN se images 100ms-under first byte. Isiliye feed precomputed hai aur media edge se serve hota hai.
2. **Availability.** Feed + image reads pe 99.99% — user thodi stale feed ko toote hue se kahin zyada jhelta hai, to write path struggle kare tab bhi reads up rehne chahiye.
3. **Durability.** Uploaded photo *kabhi* lost nahi — stale count ke ulat, khoi hui yaad maaf nahi hoti, isiliye media pehle S3 (11 nines) pe jaata hai.
4. **Consistency.** Doosron ke liye eventual theek (followers ~5–10 sec me post dekhein), par user ko apni *khud ki* post turant dikhni chahiye (read-your-own-writes), warna app toota lagta hai.
5. **Scale.** 500M DAU, 100M uploads/day, ~100:1 read:write, aur celebrities ke followers crores me — wahi aakhri fact hybrid fan-out forcing karta hai.

**CAP choice:** feed, likes aur counts **AP** (stale count chalega, unavailable feed nahi); media **durability-first** S3 pe, kyunki photo khona wahi ek cheez hai jo undo nahi ho sakti.

## Step 3: Estimation (sirf jo design badle)

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Media volume byte path se app servers ko hata deta hai.** 100M uploads/day **~1,200 uploads/sec** hai, aur ~2 MB original + 3 resized sizes (~500 KB) ke saath wo **~250 TB/day** hai. 250 TB/day app servers ke *through* push nahi kar sakte — isliye clients seedha S3 pe upload karte hain aur app sirf metadata touch karti hai.
- **Read QPS precomputed, cached feed forcing karta hai.** 500M DAU × ~10 opens ≈ 5B feed reads/day ≈ **60K QPS average, ~150K peak**. In me se har ek pe feed scratch se banana 300ms me impossible hai, isliye feed precomputed aur cached hai.
- **Image QPS sirf CDN forcing karta hai, aur kuch nahi.** Per feed open ~20 images matlab **~1M+ image requests/sec** — wo number sirf CDN absorb kar sakta hai; unhe S3 se direct serve karna slow aur egress pe barbaad karne wala dono hoga.
- **Fan-out me celebrity problem dikhta hai.** Ordinary users ke liye ~200 followers × 1,200 posts/sec ≈ **240K feed writes/sec** — theek. Par ek celebrity post (25–50 cr followers) ek post ke liye crores writes hoga. *Yahi* asymmetry wajah hai ki sabko ek jaisa fan-out nahi kar sakte — isliye hybrid fan-out.
- **Like volume + yearly growth Cassandra ki taraf ishaara.** Likes 500M × ~10 ≈ 5B/day ≈ **~60K writes/sec**, aur post metadata ~1 KB × 100M/day ≈ 100 GB/day (~36 TB/yr). Wo write rate aur growth ek write-optimised, horizontally-sharded store hai — Cassandra, Postgres nahi.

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

> **Bolo:** "Upload: pre-signed URL → client S3 pe PUT. Feed cursor-based (nayi posts aati rehti hain)."

## Step 6: High-level design

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har requirement se use todo. Isse interviewer ko dikhta hai ki tum complexity tabhi lete ho jab koi asli number maange.

**v1 — strawman.** Ek app service, ek Postgres DB, images ke liye S3 CDN ke peeche, aur feed read pe compute: `ORDER BY created_at LIMIT 20` un logon pe jinhe tum follow karte ho. Ye chhote app pe chalta hai. Ab ise ek-ek requirement se todo:

1. **250 TB/day media app servers se nahi beh sakta.** Uploads proxy karna fleet ko mel dega. → Client ko ek **pre-signed URL** do aur use seedha **S3** pe PUT karne do, reads **CDN** se — bytes app ko touch nahi karte.
2. **Inline resizing har upload ko slow aur fragile banata.** → Images **async** process karo: S3 ek event **Kafka** pe daalta hai, ek **Image Processor** 3 sizes banata hai, aur upload response turant return.
3. **150K QPS pe read pe feed compute 300ms miss karta hai — aur celebrity use poora tod deta hai.** → Har user ki feed **Redis** list me **fan-out workers** se precompute karo, aur celebrities ko *hybrid* approach se handle karo (unki posts read time pe merge, fan-out nahi).
4. **60K like-writes/sec aur 36 TB/yr Postgres ko kuchal dega.** → Posts, likes aur comments **Cassandra** me (write-optimised, sharded), aur follows **sharded MySQL** me kyunki unhe sirf do-direction lookups chahiye.
5. **Per like live `count+1` viral posts pe hot row banata hai.** → Counts **Redis** me rakho aur batches me DB me flush karo.

Ye loads bahut alag hain (feed 150K, likes 60K, uploads 1.2K per second), isliye har ek apni service banta hai. Isi reasoning se ye architecture banta hai:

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

**Ek request ko diagram me chalao:**
1. **Upload.** App `upload-url` maangta hai, phir pre-signed URL se image bytes seedha S3 pe PUT karta hai, app servers ko poori tarah bypass karke. S3 "upload event" Kafka pe daalta hai → Image Processor use uthata hai, 3 sizes + WebP/AVIF banata hai, wapas S3 me likhta hai.
2. **Post write.** app → Gateway → Post Service post metadata **Cassandra** (source of truth) me likhta hai, phir media ready aur user ke publish karne ke baad `post.live` event Kafka pe emit karta hai.
3. **Fan-out (async).** Fan-out workers `post.live` consume karte hain, author ke followers (Graph/MySQL se) nikaalte hain, aur har active follower ki **Redis feed list** me `post_id` push karte hain. Celebrity ki post jaan-boojh ke fan-out *nahi* hoti — wahi celebrity escape hatch hai.
4. **Feed read.** Gateway → Feed Service **Redis** se precomputed `post_id` list leta hai, user ke followed celebrities ki latest posts merge karta hai, metadata Cassandra se hydrate karta hai, rank karta hai; images CDN se load hoti hain (hit → edge, miss → S3 se pull).
5. **Engagement.** Like ya comment → Engagement Service → Cassandra (truth) me write aur **Redis counter** increment (fast path jo UI padhta hai).

**Kya kahan rehta hai, aur kyun:**
- **Pre-signed URL + S3 + CDN** — media backbone: image ek baar likhi aur karodon baar padhi jaati hai, isliye sasti durable S3 pe hai aur CDN edge se serve hoti hai, kabhi app bandwidth se nahi.
- **Image Processor** — 3 sizes, WebP/AVIF, aur EXIF/GPS strip; async thik isliye taaki slow resize kabhi user ke "posted" response ko block na kare.
- **Kafka post-events** — throughput ke liye *nahi* (~1.2K/sec mamuli); jagah isliye banata hai kyunki 2+ consumers (processor, fan-out, notifications), replay (Redis feed cluster lost ho to fan-out dobara), aur per-author ordering taaki `post.live` ko `post.deleted` overtake na kar sake.
- **Cassandra** — posts, likes, comments: 60K-writes/sec, 36 TB/yr firehose jise sirf write-optimised, auto-sharded store achhe se handle karta hai.
- **Sharded MySQL (follows)** — social graph ko sirf do-direction lookups chahiye (kaun mujhe follow / main kaun) aur low write volume, isliye simple sharded relational store graph DB se behtar.
- **Fan-out + Redis feeds** — per active user precomputed `post_id` list (~500M × 500 × 8 B ≈ 2 TB RAM). Ye RAM isliye dete hain kyunki read pe pull + merge 150K QPS pe bahut slow hoga.
- **Feed Service** — reader jo precomputed feed ko celebrity posts ke saath merge karta hai, hydrate aur rank karta hai.

**Requirement → component map:** FR1 → Post Service, S3, Kafka, Image Processor (stories: TTL). FR2 → Graph + MySQL. FR3 → Fan-out, Redis, Feed Service, CDN. FR4 → Engagement, Cassandra, Redis counters.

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

Pehle access patterns likho, aur har store apni line se niklega — is app ko sach me char alag stores chahiye:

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

- **Snowflake post IDs** time-sortable hain, isliye precomputed feed ko celebrity posts ke saath merge karna ID pe ek simple merge-sort hai, koi extra timestamp lookup nahi.
- **Follow graph dono directions me** jaan-boojh ke store hota hai: fan-out-on-write ko author ke *followers* chahiye, jabki feed-read ko *following* chahiye celebrities pull karne ko — dono store karne se kisi bhi path pe mehnga reverse scan bachta hai.

**Sab kuch ek database me kyun nahi?** Kyunki in char workloads me kuch common nahi. Posts/likes firehose 60K writes/sec hai aur horizontal write scaling chahiye → Cassandra. Follow graph chhota aur relational hai aur do fixed directions me read hota hai → sharded MySQL, jahan Cassandra ki flexible indexing ki kami chubhegi. Feed aur counters 150K QPS pe single-digit milliseconds me read aur mutate hone chahiye → Redis, jise koi disk store match nahi karta. Aur media petabyte-scale blob hai jo edge se padhi jaati hai → S3 + CDN. In me se kisi ek ko shared store pe daalna ya to uski latency, ya write rate, ya cost tod dega — isliye har ek wahan rehta hai jahan uska access pattern sabse sasta aur fast hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Upload path aur image processing
**Kaunsi requirement:** durability + fast upload response, 250 TB/day pe.
Upload ko durable aur instant-feel dono hona hai, aur ye alag-alag kheenchte hain — isliye hum acceptance ko processing se alag karte hain. Client pehle `upload-url` call karta hai, jo validate karta hai (size < 20 MB, image hai), post ko `UPLOADING` mark karta hai, aur ek **15-minute pre-signed PUT URL** deta hai. Phir client **seedha S3 pe** upload karta hai (multipart aur resumable, taaki flaky mobile connection retry kar sake). S3 Kafka pe event fire karta hai, jise ek autoscaling **Image Processor** consume karke 3 sizes + WebP banata hai, privacy ke liye EXIF/GPS strip karta hai, aur moderation (nudity/violence ML) chalata hai. Media ready *aur* user ke publish karne ke baad hi hum post ko `LIVE` flip karte hain, `post.live` emit karte hain, aur fan-out trigger karte hain; processing fail ho to 3 retries, phir DLQ me, user ko error dikha ke.

> **Bolo:** "Upload S3 ki scale pe chalta hai aur poori app bandwidth bachati hai, aur processing async hai to user ko turant 'posted' dikhta hai — bhaari kaam peeche hota hai."

**Trade-off:** followers ko post processing khatam hone ke kuch second baad dikhti hai, user ke tap karte hi nahi.

### 9.2 Feed generation: hybrid fan-out
**Kaunsi requirement:** 150K peak QPS pe feed p99 < 300ms — celebrity posts samet. Detail: [News Feed](../02-questions/t1-03-news-feed.md).
Koi bhi pure strategy ise nahi jhelti. **Fan-out on write** (har follower ki Redis list me post_id push) reads instant banata hai par ek celebrity post ko crores writes bana deta hai. **Fan-out on read** (read time pe sabki posts merge) write storm bachata hai par har feed open ko 200+ merges karwata hai. Isliye hum **hybrid** jaate hain, per author chun ke: normal users (< ~10K followers) **write pe fan-out**, jabki celebrities (Virat Kohli, 25 cr followers) **read pe fan-out** — unki kuch recent posts tab merge hoti hain jab viewer unki feed kholta hai. **Inactive** users (30 din) ko poori tarah skip karte hain aur wapas aane pe feed on-the-fly banate hain, jisse bahut saara waste fan-out bachta hai. Redis lists me sirf 8-byte post_ids hote hain; actual content cache se hydrate hota hai.

**Trade-off:** celebrity posts read time pe merge karne se read latency thodi zyada, badle me celebrity post pe crores rows kabhi nahi likhte.

### 9.3 Likes aur comments counters
**Kaunsi requirement:** hot posts pe availability aur ~60K like writes/sec.
Ek viral post (1 lakh likes/minute) naive `count + 1` ko ek hot row bana deti hai jis pe har like contend karta hai. Isliye hum *record* ko *count* se alag karte hain. Record ek idempotent insert hai `likes(post_id, user_id)` me — dobara like no-op hai, jo "maine like kiya?" ka bhi jawab deta hai — aur dikhaya jaane wala count Redis me `INCR post:123:likes` ke roop me rehta hai, jise background job har few sec Cassandra me flush karta hai. Sabse hot posts ke liye ek Redis key bhi contended ho jaati hai, isliye **sharded counter** use karte hain (maan lo 10 keys, read pe sum). UI "1.2M likes" dikhata hai, to exact real-time precision waise bhi nahi chahiye. Comments wahi shape follow karte hain: post_id se partition, time-ordered, cursor-paginated.

**Trade-off:** count kuch second stale ho sakta hai, aur Redis crash pe last flush ke baad ke increments AOF pe depend karte hain.

### 9.4 Stories with TTL
**Kaunsi requirement:** cleanup jobs chalaaye bina 24-hour expiry.
Stories bas aisi posts hain jo khud ko delete kar leti hain, to poora trick expiry ko automatic banana hai, na ki ek cron jise babysit karein. Wo same pre-signed upload use karti hain, par metadata **24-hour TTL** ke saath store hota hai — ya to Cassandra me (native TTL) ya ek Redis sorted set `stories:{userId}` timestamp se scored aur `ZREMRANGEBYSCORE` se trimmed. Story **tray** write pe `tray:{userId}` me fan-out hoti hai (TTL ke saath bhi), celebrities read time pe checked, feed design ki tarah. Media khud **S3 lifecycle rule** se 24 ghante baad clean hoti hai (users jo "highlights" rakhte hain wo alag store hote hain).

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
