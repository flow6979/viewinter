---
title: Design YouTube / Netflix
order: 7
tier: 1
time: 25
patterns: [Blob storage, CDN, Async pipeline, Adaptive bitrate, Counting]
topics: [12-blob-storage-cdn, 07-message-queues-kafka, 05-caching, 15-counting-top-k, 10-idempotency-retries, 02-sql-vs-nosql]
askedAt: [Google, Netflix, Amazon, Meta, Microsoft, Hotstar]
---

# Design YouTube / Netflix

**In one line:** a creator uploads a large video, the system turns it into several resolutions, and millions of viewers watch it worldwide without buffering. The whole problem is dominated by two physical realities, not by QPS: **ingesting and transcoding petabytes of video, and then delivering tens of terabits per second to viewers.**

**What the interviewer is really testing:** can you recognise that this is a *bytes-and-bandwidth* problem, not a request-rate problem — so the design centres on blob storage and a CDN, with app servers reduced to handing out URLs and metadata. Then: an async transcoding pipeline that turns one upload into many renditions, adaptive streaming so playback survives a bad network, and read-heavy caching for the viral hot row.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Design YouTube" could mean search, recommendations, comments, monetization. Pin it to the two flows that carry the weight — upload/processing and watch — and drop the rest. Each answer below flips a decision, so ask before you draw:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Scope: upload, processing, watch? Search, comments, recs?" | Upload + watch core, rest out | Keeps us on the storage/CDN/pipeline story instead of a feed or search system |
| "Max video size?" | Up to 10 GB | A 10 GB upload can't be one request — it forces multipart + resumable, direct to blob storage |
| "How many uploads and views?" | 500 hours/min uploaded, 1B views/day | 1B views means tens of Tbps of egress, which only a CDN can serve — app servers never touch video bytes |
| "Live right after upload?" | A few minutes of delay is fine | Transcoding can be asynchronous, so a queue + worker fleet replaces inline processing |
| "Live streaming in scope?" | No | VOD only — we design for pre-transcoded files, not real-time encode |
| "Exact, real-time view count?" | Approximate, some delay is fine | Counts can be aggregated async in Redis, not a per-view DB write on a hot row |

> **Say:** "There are two flows: upload + processing, and watch. The key move is that video bytes never pass through app servers — uploads go straight to S3, and watches come from the CDN; our services only move metadata and URLs."

## Step 2: Requirements

**Functional**
1. Creator uploads up to 10 GB, resumes if the network drops
2. Video ready in multiple resolutions (240p–4K) within minutes
3. Viewer watches, quality adapts to the network
4. Viewer sees metadata (title, thumbnail) + approximate view count

**Out of scope:** search, comments, recommendations, live streaming, monetization.

**Non-functional — in priority order.** The order reflects what viewers and creators actually feel when it breaks:
1. **Durability, above all.** A creator's upload can never be lost — losing someone's only copy of a video is unforgivable, so originals live in S3 at 11 nines. This outranks everything because it's the one thing we can't apologise our way out of.
2. **Playback latency.** Start p95 < 2 sec and rebuffering under 1% of watch time, because a video that spins or stutters is the fastest way to lose a viewer. This is what forces the CDN + adaptive bitrate design.
3. **Availability of the watch path (99.99%).** Watching must stay up even if uploading or transcoding is degraded — a new video being a few minutes late is fine, but existing videos failing to play is not.
4. **Scale.** 1B views/day, 500 hours uploaded/min, read:write over 100:1, global. The read side dwarfs the write side, which is why caching and the CDN carry the system.

**CAP stance:** the watch path is **AP** — a brand-new video or a slightly stale view count is acceptable, so we never block a watch for consistency. Strong consistency is reserved for the small, correctness-critical bits: a video's `READY` status and its upload record, which are a single SQL row each.

## Step 3: Estimation (only what changes the design)

Compute each number only until it forces a decision, then stop.

- **Ingest is petabytes, so originals must go to cheap blob storage.** 500 hours/min at 1–2 GB/hour is **~1 PB of raw video per day**, and transcoding into 5–6 resolutions roughly triples it. No database holds that — it mandates **S3** for bytes, with old raw masters aged out to cold storage. This is also why we never store video in the DB.
- **Egress is tens of terabits, so delivery is a CDN or nothing.** 1B views/day is ~12K starts/sec, but the number that matters is concurrency: ~3.5M concurrent viewers × 5 Mbps is **~15+ Tbps of egress**. There is no origin fleet on earth that serves that — it can *only* come from a **CDN** caching segments at the edge. This single number is why the CDN sits at the centre of the design.
- **Transcoding is the compute firehose.** 500 hours/min split into 10-sec chunks across ~6 resolutions is roughly **~18K transcode tasks/sec**. That's far too much for inline processing, so it becomes a **task queue (SQS) plus an autoscaling worker fleet** with retries and a DLQ.
- **Metadata QPS is modest, but one row goes viral.** ~12K QPS of metadata reads is manageable, except a single viral video concentrates reads on **one hot row** — which is a caching problem (Redis), not a sharding one.

> **Say:** "The bottleneck here is bandwidth and storage, not QPS — delivery is ~15 Tbps and ingest is ~1 PB/day. So blob storage and a CDN sit at the centre, and the app servers only ever return metadata and URLs."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| User/Channel | id, name, subscribers |
| Video | id, channel_id, title, description, status (`UPLOADING`/`PROCESSING`/`READY`/`FAILED`), duration, created_at |
| VideoFile/Rendition | video_id, resolution, codec, manifest_url, segment_prefix |
| Upload | upload_id, video_id, parts_done, total_parts |
| ViewCount | video_id, count (aggregated) |

```mermaid
erDiagram
  USER_CHANNEL ||--o{ VIDEO : uploads
  VIDEO ||--o{ RENDITION : has
  VIDEO ||--o{ UPLOAD : tracks
  VIDEO ||--|| VIEW_COUNT : counts
```

## Step 5: APIs

```http
POST /videos                {title, description, size}   → {videoId, uploadId, partUrls[]}
PUT  <presigned S3 part URL>                             → ETag   (client goes directly to S3)
POST /videos/{id}/complete  {uploadId, parts[{n, etag}]} → {status: PROCESSING}
GET  /videos/{id}                                        → metadata + manifestUrl
GET  <cdn>/videos/{id}/master.m3u8                       → HLS manifest
POST /videos/{id}/view      {watchedSec}                 → 202 Accepted
```

> **Say:** "The upload API only hands out pre-signed URLs; pushing 10 GB through an app server wastes bandwidth + memory."

## Step 6: High-level design

Build the simplest thing first, then let each number from Step 3 knock it over. That proves you add the CDN and the worker fleet because the physics demand it, not by habit.

**v1 — the strawman.** An API server in front of SQL and S3, with one ffmpeg worker, and viewers reading files straight from S3. This genuinely works for a handful of creators and a small audience — a fine starting point. Now break it, one requirement at a time:

1. **~15 Tbps of egress melts any origin.** Serving millions of concurrent streams straight from S3 (or app servers) is physically impossible and ruinously expensive. → Put a **CDN** in front: segments are cached at edges near the viewer, and the origin (S3) is hit only on a cache miss. This single change is what makes global playback possible at all.
2. **One ffmpeg worker can't do 18K tasks/sec.** Transcoding inline would make uploads time out and couldn't keep up with 500 hours/min. → Make transcoding **asynchronous**: on upload complete, enqueue chunk-level tasks into **SQS**, drained by an **autoscaling worker fleet**, coordinated by an **orchestrator** that tracks the per-video DAG. SQS gives per-task retry, visibility timeout, and a DLQ out of the box — and since we never need to replay the stream, it's a better fit than Kafka here.
3. **A 10 GB upload can't go through the app server.** Pushing 10 GB through a service wastes its bandwidth and memory and dies on a flaky network. → The **Upload Service only hands out pre-signed multipart URLs**; the bytes go **directly from the client to the S3 raw bucket**, resumable part by part.
4. **A viral video concentrates reads on one row.** Millions of viewers hitting the same metadata row would hammer the DB, and adding replicas doesn't save a single hot key. → Put **Redis** in front for hot metadata and for view counters (`INCR`), absorbing the viral row and cutting DB writes by orders of magnitude.

That reasoning produces this architecture:

```mermaid
flowchart LR
  C["Creator app"] --> G["API Gateway"]
  C -- "multipart upload" --> RAW[("S3 raw bucket")]
  G --> US["Upload Service"]
  US --> MDB[("Metadata DB")]
  US -- "upload complete" --> O["Transcode Orchestrator"]
  O --> Q[["SQS task queue"]]
  Q --> TW["Transcode Workers"]
  TW --> OUT[("S3 processed bucket")]
  TW -- "status READY" --> MDB
  V["Viewer app"] --> G
  G --> VS["Video Service"]
  VS --> RC[("Redis cache + view counters")]
  VS --> MDB
  V -- "segments" --> CDN["CDN"]
  CDN --> OUT
```

**Walk one video through it:**
1. **Upload.** The creator asks the Upload Service (via the gateway) for pre-signed multipart URLs; the service writes a row in the Metadata DB with status `UPLOADING`. The actual bytes go **straight to the S3 raw bucket**, never through the service, part by part so a dropped connection resumes instead of restarting.
2. **Transcode (async).** On upload complete, the Upload Service tells the Transcode Orchestrator, which enqueues chunk tasks into SQS. Transcode Workers pull tasks, read the raw video, write HLS renditions to the S3 processed bucket, and flip the status to `READY` in the Metadata DB — at which point the video becomes watchable.
3. **Watch read.** A viewer hits the Video Service, which checks Redis first (a hit serves immediately), and on a miss loads the row from the Metadata DB and populates the cache. The view-count `INCR` also lands in Redis, off the DB.
4. **Playback.** The client pulls segments from the CDN; on an edge miss the CDN origin-pulls from the S3 processed bucket and caches them, so the next viewer in that region is served from the edge.

**What lives where, and why:**
- **S3 raw bucket** — the original upload bytes, the durable input to transcoding; 11 nines means the master is never lost.
- **S3 processed bucket** — the HLS segments and renditions, and the CDN's origin. Static files cache perfectly at the edge.
- **Metadata DB** — the source of truth for video rows and status (`UPLOADING`/`READY`); small, relational, and the one place that needs consistency.
- **SQS task queue** — buffers the ~18K transcode tasks/sec and gives per-task retry, visibility timeout, and a DLQ; no replay needed, so not Kafka.
- **Redis** — hot metadata rows plus per-video `INCR` counters (~100K ops/sec per node), absorbing the viral hot key that replicas alone can't.
- **CDN** — the ~15 Tbps egress layer; edges near the viewer are the only thing that makes the delivery number achievable.

## Step 7: Main flow: upload and processing

```mermaid
sequenceDiagram
  participant C as Creator
  participant U as Upload Service
  participant S as S3
  participant Q as Orchestrator and SQS
  participant W as Transcode Worker
  participant DB as Metadata DB
  C->>U: POST /videos size 4 GB
  U->>S: CreateMultipartUpload
  U->>DB: INSERT video status UPLOADING
  U-->>C: uploadId + 400 presigned part URLs
  C->>S: PUT part 1..400 in parallel
  C->>U: POST complete with ETags
  U->>S: CompleteMultipartUpload
  U->>DB: status PROCESSING
  U->>Q: orchestrator enqueues chunk tasks for video 99
  Q->>W: transcode chunk, package HLS
  W->>S: write segments and manifests
  W->>DB: status READY, renditions saved
```

Watch: `GET /videos/{id}` → manifest URL → all segments from the CDN.

## Step 8: Data model & DB choice

List the access pattern for each kind of data, and the right store falls out of it:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Video + channel metadata | relational, moderate writes, read on every watch | **Sharded SQL** (shard by video_id) | relations and status consistency matter; YouTube uses Vitess (sharded MySQL) |
| Video bytes (raw + renditions) | petabytes, written once, read via CDN | **S3** | 11 nines, cheap at PB scale; blobs never belong in a DB |
| Hot metadata rows | one viral video read millions of times | **Redis cache** | an in-memory cache absorbs a single hot key that read replicas cannot |
| View counts | ~12K increments/sec, approximate, read often | **Redis `INCR`** → flush to SQL | in-memory counters avoid a hot-row DB write per view |
| Transcode tasks | ~18K/sec, retried, consumed once | **SQS** | per-task retry, visibility timeout, DLQ; no replay needed |

```sql
videos(id PK, channel_id, title, description, status, duration_sec,
       raw_s3_key, created_at)
renditions(video_id, resolution, bitrate, codec, manifest_key,
           PRIMARY KEY(video_id, resolution))
uploads(upload_id PK, video_id, total_parts, status, expires_at)
view_counts(video_id PK, count, updated_at)
```

View counts live in **Redis** (`INCR views:{videoId}`) and a job flushes them into `view_counts` every ~30 sec.

**Why not one database for everything?** The three data types have nothing in common. Video bytes are petabytes of immutable blobs read over a CDN — S3 is the only economical home, and putting them in a DB would bloat it and wreck backups. Metadata is small and relational with real consistency needs (a video must flip to `READY` exactly once, renditions belong to a video) — that's SQL's sweet spot, and at YouTube scale you shard it with Vitess rather than switch to NoSQL and lose the relations. View counts are a high-rate, approximate counter where a per-view DB write would create a hot row — so they live in Redis and only periodically settle into SQL. Each store matches the shape of its data; one store would be wrong for two of the three.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Big upload: pre-signed URL, multipart, resumable
**Requirement it serves:** durability plus a 10 GB upload that survives a flaky network without starting over.

The problem is that a single 10 GB PUT is fragile — one dropped connection and the whole upload is wasted — and routing those bytes through an app server burns its bandwidth and memory. The approach is to split the file into **5–10 MB parts**, give each a pre-signed URL, and upload them in **parallel straight to S3**; if one part fails, only that part is retried. **Resuming** is just as cheap: the client calls `GET /uploads/{id}`, the server returns S3's `ListParts`, and the client sends only what's missing. Each pre-signed URL has a 15–60 min TTL and allows a PUT on exactly one key, and a lifecycle rule aborts unfinished uploads after 7 days so abandoned parts don't pile up.

*Trade-off:* the client is more complex (it tracks parts, ETags, and resume state), in exchange for zero bandwidth on our servers and uploads that shrug off network drops.

### 9.2 Transcoding pipeline: DAG of tasks
**Requirement it serves:** a video live within minutes despite ~18K tasks/sec.
```mermaid
flowchart LR
  A["Raw video"] --> B["Validate + split into chunks"]
  B --> C1["Transcode 240p"]
  B --> C2["Transcode 720p"]
  B --> C3["Transcode 1080p"]
  B --> AU["Extract audio"]
  B --> TH["Thumbnails"]
  C1 --> P["Package HLS/DASH + manifest"]
  C2 --> P
  C3 --> P
  AU --> P
  P --> R["Mark READY"]
```
The problem is that transcoding a whole video serially is slow — an hour-long film would take an hour — and we have 500 hours arriving every minute. The approach is to **split each video into ~10-sec chunks** and make each `chunk × resolution` a separate task, so thousands of workers encode a single video in parallel and a 1-hour video finishes in minutes. An **orchestrator** (Temporal / Step Functions) tracks the per-video DAG and feeds ready tasks into SQS; a task's message is deleted only after its output is confirmed in S3, and after 3 failures it goes to the DLQ. Tasks are **idempotent** — same input writes the same output key — so a retry after a crash safely overwrites rather than duplicating. To hit "live in minutes", we finish **360p/720p first** so the video is watchable, and produce 4K afterwards.

*Trade-off:* encoding at chunk boundaries is slightly less efficient and the orchestrator is extra machinery, but it buys minutes instead of hours.

### 9.3 Adaptive bitrate: HLS/DASH
**Requirement it serves:** start < 2 sec and rebuffering under 1%, on networks we don't control.

The problem is that one fixed-quality file either stalls on a weak network or wastes bandwidth on a strong one. The approach is **adaptive streaming**: each resolution is cut into **2–6 sec segments**, and a master manifest (`master.m3u8`) lists every quality. The player then picks the quality **per segment** based on measured bandwidth — 1080p on the metro, dropping to 240p in a tunnel, with no interruption. Because the segments are static files, they **cache perfectly on the CDN**, which is what makes edge delivery cheap.

*Trade-off:* we store 5–6 encodings of every video (~3x storage) to buy a playback experience that never stalls.

### 9.4 CDN: popular vs long-tail
**Requirement it serves:** ~15 Tbps of egress at low latency, everywhere.

The problem is that a single origin can't serve global demand, but caching *everything* at every edge is wasteful because most videos are rarely watched. The approach exploits the skew: the **top ~10–20% of videos drive ~80% of traffic**, so those are **pre-pushed to edges** (Netflix goes further and places Open Connect boxes *inside* ISPs). The **long tail** is served **pull-based** — fetched on first request and cached — with an **origin shield** in front of S3 so a thundering herd of edges doesn't all hit the origin at once.

*Trade-off:* the first request for a long-tail video is slow (an origin pull), and the CDN bill is the single biggest cost in the system — but there's no other way to serve 15 Tbps.

### 9.5 View counts
**Requirement it serves:** availability over accuracy — an approximate count ~30 sec behind is fine.

The problem is that a naive `views = views + 1` on every view turns a viral video into a hot-row write storm. The approach is to count in **Redis** (`INCR views:{videoId}`, trivial load even at 12K/sec) and have a job **batch-flush to the DB every ~30 sec**, collapsing thousands of increments into one write. To stop inflation, a **fake-view filter** uses `SET seen:{user}:{video} NX EX 3600` — if the key already exists, the view isn't counted again within the hour. (Kafka would enter the picture only once analytics, recommendations, or fraud ML need to replay the raw view stream — not for the counter itself.)

*Trade-off:* a Redis crash loses the increments since the last flush — acceptable for a view count, which is explicitly allowed to be approximate.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Pre-signed URL, direct S3 upload** | No bandwidth/memory on app servers, S3 scales | **Via app server:** chokes on 10 GB. **Sacrifice:** complex client, validation after upload |
| **Multipart + resumable** | Parallel parts, one part retried on failure | **Single PUT:** 5 GB limit, redo all. **Sacrifice:** tracking parts + ETags |
| **SQS + workers, chunk-level DAG** | ~18K tasks/sec, retry, visibility timeout, DLQ built in | **Kafka:** no replay needed, hand-built retry. **Sync transcode:** timeout. **Sacrifice:** extra orchestrator |
| **HLS/DASH segments** | Adaptive quality, CDN-friendly static files | **One big MP4:** no quality switch. **Sacrifice:** ~3x storage |
| **CDN for delivery** | ~15 Tbps, edge near the user | **From origin:** cost + latency. **Sacrifice:** big bill, long-tail misses |
| **SQL (sharded) for metadata** | Relations, moderate writes | **Cassandra/DynamoDB:** lose joins + status consistency. **Sacrifice:** manage Vitess sharding |
| **Redis cache + counters** | Hot metadata, 12K INCR/sec, ~1000x fewer DB writes | **DB increment:** hot row. **Kafka + stream:** overkill. **Sacrifice:** approximate, views lost on crash |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Upload stopped midway | Incomplete file | Resume via `ListParts`; lifecycle cleanup |
| Transcode worker crash | Task incomplete | Retry after visibility timeout, idempotent output |
| Corrupt/unsupported video | Pipeline fails | Validate first, `FAILED` + notify; repeat failures → DLQ |
| CDN miss storm (viral) | Load on origin | Origin shield + pre-warm |
| Metadata hot shard | Viral video reads | Redis + CDN response cache (short TTL) |
| Region down | No videos | Multi-CDN + S3 cross-region replication |

## Step 12: How to make it better (say this yourself at the end)

- **Per-title encoding** (Netflix): a bitrate ladder per video (cartoon low, action high), 20–30% bandwidth saved
- **AV1/VP9** only for popular videos: fewer bytes, higher transcode cost
- **Predictive pre-warming:** push region-wise from trending signals
- **Duplicate detection:** content hash/fingerprint → no re-transcode, copyright check (Content ID)
- **Storage tiering:** unwatched for 1 year → delete rare resolutions, transcode on demand

## Step 13: Likely follow-up questions

- "Network drops during a 10 GB upload?" → multipart, send only remaining parts (9.1)
- "How to make transcoding fast?" → chunks, parallel DAG (9.2)
- "Buffering on a slow network?" → HLS/DASH adaptive bitrate (9.3)
- "How to protect a private video on the CDN?" → short-expiry signed CDN URLs/cookies, DRM for paid content
- "Why not Kafka for the transcode queue?" → task distribution: per-task retry, visibility timeout, DLQ needed, not replay
- **Senior signal:** say it yourself: the cost is in CDN bandwidth and storage, not compute; a CDN miss storm on a viral video can hit the origin, so use an origin shield + request collapsing. And send a poison video (crashes every time) to the DLQ, or workers loop on it.

## 2-minute recap

> Bottleneck is bandwidth + storage, not QPS. Upload: pre-signed multipart, direct to S3, resumable. Complete → chunks, ~18K tasks/sec into SQS (retry + DLQ) → workers run the DAG → HLS/DASH segments + manifest in S3 → READY. Watch: metadata (sharded SQL + Redis) + manifest URL, segments from CDN, adaptive bitrate. Popular pre-pushed, long-tail pulled + origin shield. Views: Redis `INCR`, batch flush every 30 sec.

## Checklist

- [ ] I can explain the pre-signed URL + multipart + resumable upload flow
- [ ] I can draw the transcoding DAG (split, parallel transcode, package)
- [ ] I can explain how HLS/DASH adaptive bitrate works
- [ ] I can tell the popular vs long-tail strategy on the CDN
- [ ] I can explain why view counts are async and how they are aggregated
- [ ] I can show from the estimate that the bottleneck is bandwidth, not QPS
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can say 3 trade-offs from the decision table without looking
