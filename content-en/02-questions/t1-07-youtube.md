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

**In one line:** a creator uploads a large video, the system turns it into several resolutions, and millions watch worldwide without buffering. Dominated by two physical realities, not QPS: **ingesting/transcoding petabytes, and delivering tens of Tbps to viewers.**

**What's being tested:** recognising this is a *bytes-and-bandwidth* problem, not a request-rate one — so the design centres on blob storage + a CDN, with app servers reduced to handing out URLs and metadata. Then: an async transcoding pipeline turning one upload into many renditions, adaptive streaming so playback survives a bad network, and read-heavy caching for the viral hot row.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Design YouTube" could mean search, recs, comments, monetization — pin it to the two flows that carry the weight (upload/processing and watch). Each answer flips a decision:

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

**Non-functional — in priority order:**
1. **Durability, above all** — a creator's upload can never be lost; originals live in S3 at 11 nines. The one thing we can't apologise our way out of.
2. **Playback latency** — start p95 < 2s, rebuffering < 1% of watch time; a spinning video is the fastest way to lose a viewer. Forces CDN + adaptive bitrate.
3. **Watch-path availability (99.99%)** — watching stays up even if upload/transcode is degraded; a new video a few minutes late is fine, existing videos failing to play is not.
4. **Scale** — 1B views/day, 500 hours uploaded/min, read:write over 100:1, global. The read side dwarfs the write side, so caching + CDN carry the system.

**CAP stance:** watch path is **AP** — a brand-new video or slightly stale count is OK, never block a watch for consistency. Strong consistency only for the small correctness-critical bits: a video's `READY` status and upload record (one SQL row each).

## Step 3: Estimation (only what changes the design)

Each number only until it forces a decision:

- **Ingest ~1 PB/day** (500 hours/min × 1–2 GB/hour), tripled by 5–6 renditions. No DB holds that → **S3** for bytes, old raw masters aged to cold storage. Also why video never goes in the DB.
- **Egress ~15+ Tbps.** 1B views/day ≈ 12K starts/sec, but concurrency is the number: ~3.5M concurrent × 5 Mbps. No origin fleet serves that — only a **CDN** caching segments at the edge. This is why the CDN sits at the centre.
- **Transcoding ~18K tasks/sec** (500 hours/min × ~6 resolutions in 10-sec chunks). Too much for inline → a **task queue (SQS) + autoscaling worker fleet** with retries and a DLQ.
- **Metadata QPS modest (~12K), but one row goes viral** → a caching problem (Redis), not sharding.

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
  USER_CHANNEL {
    string id PK
    string name
  }
  VIDEO {
    string id PK
    string channel_id FK
    string title
    string status
  }
  RENDITION {
    string video_id FK
    string resolution
    string manifest_url
  }
  UPLOAD {
    string upload_id PK
    string video_id FK
    int parts_done
  }
  VIEW_COUNT {
    string video_id FK
    bigint count
  }
  USER_CHANNEL ||--o{ VIDEO : "uploads (channel_id)"
  VIDEO ||--o{ RENDITION : "has (video_id)"
  VIDEO ||--o{ UPLOAD : "tracks (video_id)"
  VIDEO ||--|| VIEW_COUNT : "counts (video_id)"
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

Start with the simplest thing, then let each Step 3 number knock it over:

**v1 — strawman.** An API server over SQL and S3, one ffmpeg worker, viewers reading files straight from S3. Works for a handful of creators — a fine start. Now break it:

1. **~15 Tbps of egress melts any origin** — serving millions of concurrent streams from S3 is physically impossible → a **CDN** in front: segments cached at edges near the viewer, origin (S3) hit only on a miss. This makes global playback possible at all.
2. **One ffmpeg worker can't do 18K tasks/sec** → make transcoding **async**: on upload complete, enqueue chunk tasks into **SQS**, drained by an **autoscaling worker fleet**, coordinated by an **orchestrator** tracking the per-video DAG. SQS gives per-task retry, visibility timeout, and a DLQ out of the box; no replay needed, so not Kafka.
3. **A 10 GB upload can't go through the app server** (burns bandwidth/memory, dies on flaky networks) → the **Upload Service only hands out pre-signed multipart URLs**; bytes go **client → S3 raw bucket**, resumable part by part.
4. **A viral video concentrates reads on one row** — replicas don't save a single hot key → **Redis** in front for hot metadata and view counters (`INCR`), cutting DB writes by orders of magnitude.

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

**Flow:** Upload → creator asks the Upload Service for pre-signed multipart URLs; it writes a Metadata DB row at `UPLOADING`; bytes go **straight to the S3 raw bucket**, never through the service, part by part (dropped connection resumes). Transcode (async) → on complete, the Upload Service tells the Orchestrator, which enqueues chunk tasks into SQS; workers read raw, write HLS renditions to the S3 processed bucket, flip status to `READY`. Watch read → viewer hits the Video Service, which checks Redis (hit serves immediately), on miss loads the DB row and populates the cache; view-count `INCR` lands in Redis, off the DB. Playback → client pulls segments from the CDN; on an edge miss the CDN origin-pulls from S3 and caches, so the next regional viewer is served from the edge.

**What lives where:** **S3 raw bucket** = original upload bytes, durable transcode input (11 nines). **S3 processed bucket** = HLS segments/renditions + CDN origin; static files cache perfectly at the edge. **Metadata DB** = source of truth for video rows + status; small, relational, the one place needing consistency. **SQS** = buffers ~18K transcode tasks/sec with per-task retry, visibility timeout, DLQ; no replay, so not Kafka. **Redis** = hot metadata rows + per-video `INCR` counters, absorbing the viral hot key replicas can't. **CDN** = the ~15 Tbps egress layer; edges near the viewer make the delivery number achievable.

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

List the access pattern per data kind; the store falls out:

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

**Why not one DB for everything?** The three types have nothing in common. Video bytes = petabytes of immutable blobs read via CDN — S3 is the only economical home; in a DB they'd bloat it and wreck backups. Metadata = small, relational, real consistency needs (a video flips to `READY` exactly once, renditions belong to a video) — SQL's sweet spot, sharded with Vitess at scale rather than switching to NoSQL and losing relations. View counts = a high-rate approximate counter where a per-view DB write makes a hot row — Redis, periodically settled to SQL. Each store matches its data; one store would be wrong for two of three.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Big upload: pre-signed URL, multipart, resumable
**Requirement:** durability + a 10 GB upload that survives a flaky network without restarting.

A single 10 GB PUT is fragile and routing bytes through an app server burns bandwidth/memory. Split into **5–10 MB parts**, give each a pre-signed URL, upload in **parallel straight to S3**; only a failed part is retried. **Resume** is cheap: `GET /uploads/{id}` returns S3's `ListParts`, the client sends only what's missing. Each URL has a 15–60 min TTL on exactly one key, and a lifecycle rule aborts unfinished uploads after 7 days.

*Trade-off:* a more complex client (tracks parts, ETags, resume state), in exchange for zero server bandwidth and uploads that shrug off drops.

### 9.2 Transcoding pipeline: DAG of tasks
**Requirement:** a video live within minutes despite ~18K tasks/sec.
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
Transcoding a whole video serially is slow — an hour-long film takes an hour — and 500 hours arrive every minute. **Split each video into ~10-sec chunks** and make each `chunk × resolution` a task, so thousands of workers encode one video in parallel and a 1-hour video finishes in minutes. An **orchestrator** (Temporal / Step Functions) tracks the per-video DAG and feeds ready tasks into SQS; a message is deleted only after its output is confirmed in S3, and after 3 failures goes to the DLQ. Tasks are **idempotent** (same input → same output key), so a crash retry overwrites rather than duplicates. For "live in minutes", finish **360p/720p first** so the video is watchable, 4K after.

*Trade-off:* chunk-boundary encoding is slightly less efficient and the orchestrator is extra machinery, but it buys minutes instead of hours.

### 9.3 Adaptive bitrate: HLS/DASH
**Requirement:** start < 2s, rebuffering < 1%, on networks we don't control.

One fixed-quality file either stalls on a weak network or wastes bandwidth on a strong one. **Adaptive streaming**: each resolution cut into **2–6 sec segments**, a master manifest (`master.m3u8`) lists every quality, and the player picks quality **per segment** from measured bandwidth — 1080p on the metro, 240p in a tunnel, no interruption. Segments are static files, so they **cache perfectly on the CDN**.

*Trade-off:* store 5–6 encodings per video (~3x storage) to buy playback that never stalls.

### 9.4 CDN: popular vs long-tail
**Requirement:** ~15 Tbps egress at low latency, everywhere.

One origin can't serve global demand, but caching *everything* at every edge is wasteful. Exploit the skew: the **top ~10–20% of videos drive ~80% of traffic** → **pre-push those to edges** (Netflix puts Open Connect boxes *inside* ISPs). The **long tail** is served **pull-based** (fetched on first request and cached), with an **origin shield** in front of S3 so a herd of edges doesn't all hit the origin at once.

*Trade-off:* the first long-tail request is slow (origin pull), and the CDN bill is the biggest cost — but there's no other way to serve 15 Tbps.

### 9.5 View counts
**Requirement:** availability over accuracy — an approximate count ~30s behind is fine.

A naive `views = views + 1` per view turns a viral video into a hot-row write storm. Count in **Redis** (`INCR views:{videoId}`, trivial even at 12K/sec) and **batch-flush to the DB every ~30s**, collapsing thousands of increments into one write. A **fake-view filter** uses `SET seen:{user}:{video} NX EX 3600` — an existing key isn't counted again within the hour. (Kafka only enters once analytics/recs/fraud ML need to replay the raw view stream — not for the counter.)

*Trade-off:* a Redis crash loses increments since the last flush — acceptable for an approximate count.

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
