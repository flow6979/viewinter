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

**Ek line me:** creator ek badi video upload karta hai, system use kai resolutions me badalta hai, aur duniya bhar me laakhon viewers bina buffering dekhte hain. QPS se nahi, do physical reality se chalti hai: **petabytes ingest/transcode karna, aur viewers ko tens of Tbps deliver karna.**

**Interviewer kya dekhta hai:** pehchaanna ki ye ek *bytes-aur-bandwidth* problem hai, request-rate nahi — isliye design blob storage + CDN ke centre pe, app servers sirf URLs aur metadata dete hain. Phir: ek async transcoding pipeline jo ek upload ko kai renditions me badle, adaptive streaming taaki playback kharab network pe bhi chale, aur viral hot row ke liye read-heavy caching.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"YouTube design karo" ka matlab search, recs, comments, monetization bhi ho sakta — ise un do flows tak tango jo weight uthate hain (upload/processing aur watch). Har jawab koi decision palatta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Scope: upload, processing, watch? Search, comments, recs?" | Upload + watch core, baaki out | Hamein storage/CDN/pipeline story pe rakhta hai, feed ya search system pe nahi |
| "Max video size?" | Up to 10 GB | 10 GB upload ek request nahi ho sakta — ye multipart + resumable, direct blob storage force karta hai |
| "Kitne uploads aur views?" | 500 hours/min upload, 1B views/day | 1B views matlab tens of Tbps egress, jo sirf CDN serve kar sakta — app servers video bytes kabhi nahi chhute |
| "Upload ke turant baad live?" | Kuch minute delay chalega | Transcoding async ho sakti, to inline processing ki jagah queue + worker fleet |
| "Live streaming scope me?" | Nahi | Sirf VOD — pre-transcoded files ke liye design, real-time encode nahi |
| "View count exact + real-time?" | Approx, thoda delay chalega | Counts Redis me async aggregate, hot row pe per-view DB write nahi |

> **Bolo:** "Do flows: upload + processing, aur watch. Asli move ye hai ki video bytes app servers se kabhi nahi guzrte — uploads seedha S3, aur watches CDN se; hamari services sirf metadata aur URLs move karti hain."

## Step 2: Requirements

**Functional**
1. Creator 10 GB tak video upload kare, network gaya to resume
2. Kuch minute me video multiple resolutions (240p–4K) me ready
3. Viewer dekhe, network ke hisaab se quality khud badle
4. Viewer metadata (title, thumbnail) + approx view count dekhe

**Out of scope:** search, comments, recommendations, live streaming, monetization.

**Non-functional — priority order me:**
1. **Durability, sabse upar** — creator ka upload kabhi lose na ho; originals S3 me 11 nines pe. Yahi ek cheez jiski hum maafi nahi maang sakte.
2. **Playback latency** — start p95 < 2s, rebuffering watch time ka 1% se kam; spin karti video viewer khone ka sabse fast tareeka. CDN + adaptive bitrate force karta hai.
3. **Watch-path availability (99.99%)** — watching tab bhi up rahe jab upload/transcode degrade ho; naya video kuch minute late chalega, maujooda videos ka na chalna nahi.
4. **Scale** — 1B views/day, 500 hours upload/min, read:write 100:1 se upar, global. Read side bahut bada hai, to caching + CDN system uthate hain.

**CAP stance:** watch path **AP** — ekdam naya video ya thoda stale count chalega, consistency ke liye watch kabhi block nahi. Strong consistency sirf chhote correctness-critical hisson ke liye: video ka `READY` status aur upload record (har ek ek SQL row).

## Step 3: Estimation (sirf jo design badle)

Har number tabhi tak jab tak wo koi decision force na kare:

- **Ingest ~1 PB/day** (500 hours/min × 1–2 GB/hour), 5–6 renditions se teen-guna. Koi DB wo nahi rakhta → bytes ke liye **S3**, purane raw masters cold storage me age-out. Isiliye video DB me kabhi nahi.
- **Egress ~15+ Tbps.** 1B views/day ≈ 12K starts/sec, par concurrency wala number: ~3.5M concurrent × 5 Mbps. Koi origin fleet itna serve nahi karta — sirf edge pe segments cache karne wala **CDN**. Isiliye CDN centre me baithta hai.
- **Transcoding ~18K tasks/sec** (500 hours/min × ~6 resolutions, 10-sec chunks). Inline ke liye bahut zyada → ek **task queue (SQS) + autoscaling worker fleet** retries aur DLQ ke saath.
- **Metadata QPS mamooli (~12K), par ek row viral** → caching problem (Redis), sharding nahi.

> **Bolo:** "Bottleneck yahan bandwidth aur storage hai, QPS nahi — delivery ~15 Tbps aur ingest ~1 PB/day. To blob storage aur CDN centre me baithte hain, aur app servers sirf metadata aur URLs lautate hain."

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
PUT  <presigned S3 part URL>                             → ETag   (client direct S3 pe)
POST /videos/{id}/complete  {uploadId, parts[{n, etag}]} → {status: PROCESSING}
GET  /videos/{id}                                        → metadata + manifestUrl
GET  <cdn>/videos/{id}/master.m3u8                       → HLS manifest
POST /videos/{id}/view      {watchedSec}                 → 202 Accepted
```

> **Bolo:** "Upload API sirf pre-signed URLs deti hai; 10 GB app server se bhejna bandwidth + memory waste hai."

## Step 6: High-level design

Sabse simple cheez se shuru karo, phir Step 3 ka har number use todo:

**v1 — strawman.** Ek API server SQL aur S3 ke aage, ek ffmpeg worker, viewers files seedha S3 se padhte hain. Kuch creators ke liye chalta hai — theek shuruaat. Ab ise todo:

1. **~15 Tbps egress kisi bhi origin ko pighla deta hai** — laakhon concurrent streams seedha S3 se serve karna physically namumkin → aage ek **CDN**: segments viewer ke paas edges pe cache, origin (S3) sirf miss pe hit. Yahi global playback sambhav banata hai.
2. **Ek ffmpeg worker 18K tasks/sec nahi kar sakta** → transcoding **async**: upload complete pe chunk tasks **SQS** me, jinhe ek **autoscaling worker fleet** drain kare, aur ek **orchestrator** per-video DAG track kare. SQS per-task retry, visibility timeout, DLQ box me deta hai; replay nahi chahiye, to Kafka nahi.
3. **10 GB upload app server se nahi ja sakta** (bandwidth/memory waste, flaky network pe mar jaata) → **Upload Service sirf pre-signed multipart URLs deti hai**; bytes **client → S3 raw bucket**, part by part resumable.
4. **Viral video reads ek row pe concentrate karti hai** — replicas ek hot key nahi bachate → aage **Redis** hot metadata aur view counters (`INCR`) ke liye, DB writes orders-of-magnitude kam.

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

**Flow:** Upload → creator Upload Service se pre-signed multipart URLs maangta hai; wo Metadata DB me `UPLOADING` row likhti hai; bytes **seedha S3 raw bucket** me, service se kabhi nahi, part by part (dropped connection resume). Transcode (async) → complete pe Upload Service Orchestrator ko batata hai, jo chunk tasks SQS me daalta hai; workers raw padhte hain, HLS renditions S3 processed bucket me likhte hain, status `READY` kar dete hain. Watch read → viewer Video Service ko hit karta hai, jo pehle Redis (hit turant serve), miss pe DB row le aata aur cache karta; view-count `INCR` Redis me, DB se hat ke. Playback → client segments CDN se kheenchta; edge miss pe CDN S3 se origin-pull karke cache karta hai, to us region ka agla viewer edge se serve hota hai.

**Kya kahan rehta hai:** **S3 raw bucket** = original upload bytes, durable transcode input (11 nines). **S3 processed bucket** = HLS segments/renditions + CDN origin; static files edge pe perfect cache. **Metadata DB** = video rows + status ka source of truth; chhota, relational, ekmaatra jagah jise consistency chahiye. **SQS** = ~18K transcode tasks/sec buffer, per-task retry, visibility timeout, DLQ; replay nahi, to Kafka nahi. **Redis** = hot metadata rows + per-video `INCR` counters, wo viral hot key absorb karta jo replicas nahi kar sakte. **CDN** = ~15 Tbps egress layer; viewer ke paas edges delivery number sambhav banate hain.

## Step 7: Main flow: upload aur processing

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

Watch: `GET /videos/{id}` → manifest URL → saare segments CDN se.

## Step 8: Data model & DB choice

Har data ka access pattern likho; store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Video + channel metadata | relational, moderate writes, har watch pe read | **Sharded SQL** (video_id se shard) | relations aur status consistency maayne rakhti; YouTube Vitess (sharded MySQL) use karta hai |
| Video bytes (raw + renditions) | petabytes, ek baar likha, CDN se read | **S3** | 11 nines, PB scale pe sasta; blobs DB me nahi hote |
| Hot metadata rows | ek viral video laakhon baar read | **Redis cache** | in-memory cache ek hot key absorb karta jo read replicas nahi kar sakte |
| View counts | ~12K increments/sec, approximate, baar-baar read | **Redis `INCR`** → SQL me flush | in-memory counters per-view hot-row DB write bachate hain |
| Transcode tasks | ~18K/sec, retried, ek baar consume | **SQS** | per-task retry, visibility timeout, DLQ; replay nahi chahiye |

```sql
videos(id PK, channel_id, title, description, status, duration_sec,
       raw_s3_key, created_at)
renditions(video_id, resolution, bitrate, codec, manifest_key,
           PRIMARY KEY(video_id, resolution))
uploads(upload_id PK, video_id, total_parts, status, expires_at)
view_counts(video_id PK, count, updated_at)
```

View counts **Redis** me rehti hain (`INCR views:{videoId}`) aur ek job unhe har ~30 sec `view_counts` me flush karta hai.

**Ek database me sab kuch kyun nahi?** Teeno types me kuch common nahi. Video bytes = petabytes immutable blobs jo CDN se read hote — S3 hi economical ghar hai; DB me daalna use bloat aur backups barbaad karega. Metadata = chhota, relational, asli consistency needs (video theek ek baar `READY` ho, renditions ek video se belong karein) — SQL ka sweet spot, scale pe Vitess se shard, NoSQL pe ja ke relations khone ki jagah. View counts = high-rate approximate counter jaha per-view DB write hot row banati — Redis me, kabhi-kabhi SQL me baithti. Har store apne data se match karta; ek store teen me se do ke liye galat hota.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Bada upload: pre-signed URL, multipart, resumable
**Kaunsi requirement:** durability + 10 GB upload jo flaky network pe bina dobara shuru kiye zinda rahe.

Ek single 10 GB PUT naazuk hai aur bytes app server se bhejna bandwidth/memory jalata hai. File ko **5–10 MB parts** me baanto, har ek ko ek pre-signed URL do, aur **parallel seedha S3** me upload karo; sirf fail part retry. **Resume** sasta: `GET /uploads/{id}` S3 ka `ListParts` lautata hai, client sirf missing bhejta hai. Har URL ka 15–60 min TTL theek ek key pe, aur ek lifecycle rule adhoore uploads 7 din baad abort karta hai.

*Trade-off:* client zyada complex (parts, ETags, resume state), badle me servers pe zero bandwidth aur uploads jo drops jhel lete hain.

### 9.2 Transcoding pipeline: DAG of tasks
**Kaunsi requirement:** video kuch minute me live, ~18K tasks/sec ke bawajood.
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
Poori video ko serially transcode karna slow hai — ek ghante ki film ek ghanta legi — aur har minute 500 hours aa rahe hain. **Har video ko ~10-sec chunks me baanto** aur har `chunk × resolution` ko ek task banao, taaki hazaron workers ek video parallel encode karein aur 1-ghante ki video minutes me khatam ho. Ek **orchestrator** (Temporal / Step Functions) per-video DAG track karta aur ready tasks SQS me feed karta hai; message tabhi delete hota hai jab output S3 me confirm ho, aur 3 failures ke baad DLQ me. Tasks **idempotent** hain (same input → same output key), to crash retry duplicate ki jagah overwrite karta hai. "Minutes me live" ke liye **pehle 360p/720p** khatam karo taaki video watchable ho, 4K baad me.

*Trade-off:* chunk-boundary encoding thoda kam efficient aur orchestrator extra machinery, par ghanton ki jagah minutes khareedta hai.

### 9.3 Adaptive bitrate: HLS/DASH
**Kaunsi requirement:** start < 2s aur rebuffering 1% se kam, un networks pe jo control me nahi.

Ek fixed-quality file ya weak network pe ruk jaati hai ya strong pe bandwidth waste karti hai. **Adaptive streaming**: har resolution **2–6 sec segments** me kati, ek master manifest (`master.m3u8`) har quality list karta, aur player **per segment** quality chunta hai measured bandwidth se — metro pe 1080p, tunnel me 240p, bina rukaawat. Segments static files hain, to **CDN pe perfect cache** hote hain.

*Trade-off:* har video ki 5–6 encodings (~3x storage) taaki playback kabhi na ruke.

### 9.4 CDN: popular vs long-tail
**Kaunsi requirement:** ~15 Tbps egress low latency pe, har jagah.

Ek single origin global demand serve nahi kar sakta, par har edge pe *sab kuch* cache karna fizool hai. Skew ka faayda: **top ~10–20% videos ~80% traffic** chalati hain → unhe **edges pe pre-push** (Netflix Open Connect boxes *ISP ke andar* rakhta hai). **Long tail** **pull-based** serve (pehli request pe laayi aur cache), S3 ke aage ek **origin shield** taaki edges ki herd ek saath origin na maare.

*Trade-off:* long-tail ki pehli request slow (origin pull), aur CDN bill sabse bada cost — par 15 Tbps serve karne ka aur koi tareeka nahi.

### 9.5 View counts
**Kaunsi requirement:** accuracy se zyada availability — ~30s peechhe approximate count chalega.

Har view pe naive `views = views + 1` viral video ko hot-row write storm bana deta hai. **Redis** me count karo (`INCR views:{videoId}`, 12K/sec pe bhi mamooli) aur ek job **har ~30s DB me batch-flush** kare, hazaron increments ek write me. Ek **fake-view filter** `SET seen:{user}:{video} NX EX 3600` — key pehle se ho to us ghante me view dobara count nahi. (Kafka tab aata jab analytics/recs/fraud ML ko raw view stream replay karna ho — counter ke liye nahi.)

*Trade-off:* Redis crash last flush ke baad ke increments kho deta — approximate count ke liye acceptable.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Pre-signed URL, direct S3 upload** | App server pe bandwidth/memory nahi, S3 scale | **Via app server:** 10 GB pe choke. **Sacrifice:** client complex, validation upload ke baad |
| **Multipart + resumable** | Parallel parts, fail pe ek part retry | **Single PUT:** 5 GB limit, poora dobara. **Sacrifice:** parts + ETags tracking |
| **SQS + workers, chunk-level DAG** | ~18K tasks/sec, retry, visibility timeout, DLQ built-in | **Kafka:** replay nahi chahiye, retry khud banana. **Sync transcode:** timeout. **Sacrifice:** extra orchestrator |
| **HLS/DASH segments** | Adaptive quality, CDN-friendly static files | **Ek badi MP4:** quality switch nahi. **Sacrifice:** ~3x storage |
| **CDN for delivery** | ~15 Tbps, user ke paas edge | **Origin se:** cost + latency. **Sacrifice:** bada bill, long-tail miss |
| **SQL (sharded) for metadata** | Relations, moderate writes | **Cassandra/DynamoDB:** joins + status consistency chhodni. **Sacrifice:** Vitess sharding manage |
| **Redis cache + counters** | Hot metadata, 12K INCR/sec, DB writes ~1000x kam | **DB increment:** hot row. **Kafka + stream:** overkill. **Sacrifice:** approx, crash pe views lost |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Upload beech me ruka | Adhoora file | `ListParts` se resume; lifecycle cleanup |
| Transcode worker crash | Task adhoora | Visibility timeout ke baad retry, idempotent output |
| Corrupt/unsupported video | Pipeline fail | Validate pehle, `FAILED` + notify; repeat fail → DLQ |
| CDN miss storm (viral) | Origin pe load | Origin shield + pre-warm |
| Metadata hot shard | Viral video reads | Redis + CDN response cache (short TTL) |
| Region down | Video nahi | Multi-CDN + S3 cross-region replication |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Per-title encoding** (Netflix): har video ki alag bitrate ladder (cartoon kam, action zyada), 20–30% bandwidth bachat
- **AV1/VP9** sirf popular videos pe: kam bytes, transcode cost zyada
- **Predictive pre-warming:** trending signals se region-wise push
- **Duplicate detection:** content hash/fingerprint → dobara transcode nahi, copyright check (Content ID)
- **Storage tiering:** 1 saal se unwatched → rare resolutions delete, on-demand transcode

## Step 13: Interviewer ke likely follow-up sawal

- "10 GB upload me network gaya?" → multipart, sirf baaki parts (9.1)
- "Transcoding fast kaise?" → chunks, parallel DAG (9.2)
- "Slow network pe buffering?" → HLS/DASH adaptive bitrate (9.3)
- "Private video CDN pe kaise protect?" → short-expiry signed CDN URLs/cookies, paid content pe DRM
- "Transcode queue Kafka kyun nahi?" → task distribution: per-task retry, visibility timeout, DLQ chahiye, replay nahi
- **Senior signal:** khud bolo ki cost CDN bandwidth aur storage me hai, compute me nahi; viral video pe CDN miss storm origin ko maar sakta hai, isliye origin shield + request collapsing. Aur poison video (har baar crash) ko DLQ me daalo warna workers loop me.

## 2-minute recap (interview se pehle ye padho)

> Bottleneck bandwidth + storage, QPS nahi. Upload: pre-signed multipart, direct S3, resumable. Complete → chunks, ~18K tasks/sec SQS (retry + DLQ) → workers DAG → HLS/DASH segments + manifest S3 me → READY. Watch: metadata (sharded SQL + Redis) + manifest URL, segments CDN se, adaptive bitrate. Popular pre-push, long-tail pull + origin shield. Views: Redis `INCR`, har 30 sec batch flush.

## Checklist

- [ ] Pre-signed URL + multipart + resumable upload ka flow bata sakta hoon
- [ ] Transcoding DAG (split, parallel transcode, package) draw kar sakta hoon
- [ ] HLS/DASH adaptive bitrate kaise kaam karta hai samjha sakta hoon
- [ ] CDN me popular vs long-tail strategy bata sakta hoon
- [ ] View count async kyun hai aur kaise aggregate hota hai bata sakta hoon
- [ ] Estimate se dikha sakta hoon ki bottleneck bandwidth hai, QPS nahi
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
