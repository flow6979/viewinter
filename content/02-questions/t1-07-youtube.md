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

**Ek line me:** creator ek badi video upload karta hai, system use kai resolutions me badalta hai, aur duniya bhar me laakhon viewers use bina buffering dekhte hain. Poori problem QPS se nahi, do physical reality se chalti hai: **petabytes video ingest aur transcode karna, aur phir viewers ko tens of terabits per second deliver karna.**

**Interviewer asal me kya dekhta hai:** kya tum pehchaan sakte ho ki ye ek *bytes-aur-bandwidth* problem hai, request-rate problem nahi — isliye design blob storage aur CDN ke centre pe hai, aur app servers sirf URLs aur metadata dete hain. Phir: ek async transcoding pipeline jo ek upload ko kai renditions me badle, adaptive streaming taaki playback kharab network pe bhi chale, aur viral hot row ke liye read-heavy caching.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"YouTube design karo" ka matlab search, recommendations, comments, monetization bhi ho sakta hai. Ise un do flows tak tango jo weight uthate hain — upload/processing aur watch — aur baaki chhodo. Neeche har jawab koi decision palatta hai, isliye draw karne se pehle poochho:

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

**Non-functional — priority order me.** Order batata hai ki tootne pe viewers aur creators ko kya sach me mehsoos hota hai:
1. **Durability, sabse upar.** Creator ka upload kabhi lose na ho — kisi ki ekmaatra copy khona na-maaf karne layak hai, isliye originals S3 me 11 nines pe. Ye sabse upar hai kyunki yahi ek cheez hai jiski hum maafi nahi maang sakte.
2. **Playback latency.** Start p95 < 2 sec aur rebuffering watch time ka 1% se kam, kyunki spin ya stutter karti video viewer khone ka sabse fast tareeka hai. Yahi CDN + adaptive bitrate design force karta hai.
3. **Watch path ki availability (99.99%).** Watching tab bhi up rahe jab uploading ya transcoding degrade ho — naya video kuch minute late chalega, par maujooda videos ka na chalna nahi.
4. **Scale.** 1B views/day, 500 hours upload/min, read:write 100:1 se upar, global. Read side write side se bahut bada hai, isliye caching aur CDN system uthate hain.

**CAP stance:** watch path **AP** hai — ekdam naya video ya thoda stale view count chalega, isliye consistency ke liye watch kabhi block nahi karte. Strong consistency sirf chhote, correctness-critical hisson ke liye: video ka `READY` status aur upload record, jo har ek ek single SQL row hai.

## Step 3: Estimation (sirf jo design badle)

Har number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Ingest petabytes me hai, to originals sasti blob storage me jaane chahiye.** 500 hours/min pe 1–2 GB/hour = **~1 PB raw video per day**, aur 5–6 resolutions me transcode karne se lagbhag teen-guna. Koi database wo nahi rakhta — ye bytes ke liye **S3** mandate karta hai, purane raw masters cold storage me age-out. Isiliye hum video DB me kabhi nahi rakhte.
- **Egress tens of terabits me hai, to delivery CDN hai ya kuch nahi.** 1B views/day ~12K starts/sec hai, par jo number maayne rakhta hai wo concurrency hai: ~3.5M concurrent viewers × 5 Mbps = **~15+ Tbps egress**. Duniya me koi origin fleet itna serve nahi karta — ye *sirf* edge pe segments cache karne wale **CDN** se aa sakta hai. Yahi ek number CDN ko design ke centre me bithaata hai.
- **Transcoding compute firehose hai.** 500 hours/min ko 10-sec chunks me ~6 resolutions pe baantna lagbhag **~18K transcode tasks/sec** hai. Inline processing ke liye ye bahut zyada hai, to ye ek **task queue (SQS) + autoscaling worker fleet** ban jaata hai retries aur DLQ ke saath.
- **Metadata QPS mamooli hai, par ek row viral ho jaati hai.** ~12K QPS metadata reads sambhal sakte hain, par ek viral video reads ko **ek hot row** pe concentrate kar deti hai — jo caching problem hai (Redis), sharding nahi.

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
  USER_CHANNEL ||--o{ VIDEO : uploads
  VIDEO ||--o{ RENDITION : has
  VIDEO ||--o{ UPLOAD : tracks
  VIDEO ||--|| VIEW_COUNT : counts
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

Sabse simple cheez pehle banao, phir Step 3 ka har number use todo. Isse dikhta hai ki tum CDN aur worker fleet isliye jodte ho kyunki physics maangta hai, aadat se nahi.

**v1 — strawman.** Ek API server SQL aur S3 ke aage, ek ffmpeg worker, aur viewers files seedha S3 se padhte hain. Ye kuch creators aur chhoti audience ke liye sach me chalta hai — theek shuruaat. Ab ise ek-ek requirement se todo:

1. **~15 Tbps egress kisi bhi origin ko pighla deta hai.** Laakhon concurrent streams seedha S3 (ya app servers) se serve karna physically namumkin aur barbaad karne wala mehenga hai. → Aage ek **CDN** lagao: segments viewer ke paas edges pe cache hote hain, aur origin (S3) sirf cache miss pe hit hota hai. Yahi ek change global playback ko sambhav banata hai.
2. **Ek ffmpeg worker 18K tasks/sec nahi kar sakta.** Inline transcoding uploads ko timeout kar deti aur 500 hours/min ke saath nahi chal sakti. → Transcoding ko **async** banao: upload complete pe chunk-level tasks **SQS** me daalo, jinhe ek **autoscaling worker fleet** drain kare, aur ek **orchestrator** per-video DAG track kare. SQS per-task retry, visibility timeout, aur DLQ box me deta hai — aur chunki humein stream kabhi replay nahi karna, ye yahan Kafka se behtar fit hai.
3. **10 GB upload app server se nahi ja sakta.** 10 GB ko service se bhejna uski bandwidth aur memory waste karta aur flaky network pe mar jaata hai. → **Upload Service sirf pre-signed multipart URLs deti hai**; bytes **client se seedha S3 raw bucket** me jaate hain, part by part resumable.
4. **Viral video reads ko ek row pe concentrate karti hai.** Laakhon viewers ek hi metadata row pe DB ko hammer karte, aur replicas ek hot key nahi bachate. → Aage **Redis** lagao hot metadata aur view counters (`INCR`) ke liye, viral row absorb karta aur DB writes orders-of-magnitude kam.

Isi reasoning se ye architecture banta hai:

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

**Ek video ko diagram me chalao:**
1. **Upload.** Creator Upload Service (gateway se) se pre-signed multipart URLs maangta hai; service Metadata DB me status `UPLOADING` ki row likhti hai. Asli bytes **seedha S3 raw bucket** me jaate hain, service se kabhi nahi, part by part taaki dropped connection restart ki jagah resume ho.
2. **Transcode (async).** Upload complete pe Upload Service Transcode Orchestrator ko batata hai, jo chunk tasks SQS me daalta hai. Transcode Workers tasks uthate hain, raw video padhte hain, HLS renditions S3 processed bucket me likhte hain, aur Metadata DB me status `READY` kar dete hain — tab video watchable ho jaati hai.
3. **Watch read.** Viewer Video Service ko hit karta hai, jo pehle Redis dekhta hai (hit turant serve), aur miss pe Metadata DB se row le aata hai aur cache me daalta hai. View-count `INCR` bhi Redis me, DB se hat ke.
4. **Playback.** Client segments CDN se kheenchta hai; edge miss pe CDN S3 processed bucket se origin-pull karke cache karta hai, to us region ka agla viewer edge se serve hota hai.

**Kya kahan rehta hai, aur kyun:**
- **S3 raw bucket** — original upload bytes, transcoding ka durable input; 11 nines matlab master kabhi lost nahi.
- **S3 processed bucket** — HLS segments aur renditions, aur CDN ka origin. Static files edge pe perfect cache hote hain.
- **Metadata DB** — video rows aur status (`UPLOADING`/`READY`) ka source of truth; chhota, relational, aur ekmaatra jagah jise consistency chahiye.
- **SQS task queue** — ~18K transcode tasks/sec buffer karta aur per-task retry, visibility timeout, DLQ deta hai; replay nahi chahiye, to Kafka nahi.
- **Redis** — hot metadata rows + per-video `INCR` counters (~100K ops/sec per node), wo viral hot key absorb karta jo akele replicas nahi kar sakte.
- **CDN** — ~15 Tbps egress layer; viewer ke paas edges hi wo cheez hai jo delivery number ko sambhav banati hai.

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

Har data ka access pattern likho, aur usse sahi store apne aap niklega:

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

**Sab kuch ek database me kyun nahi?** Teeno data types me kuch common nahi. Video bytes petabytes immutable blobs hain jo CDN se read hote — S3 hi ekmaatra economical ghar hai, aur unhe DB me daalna use bloat aur backups barbaad karega. Metadata chhota aur relational hai asli consistency needs ke saath (video theek ek baar `READY` ho, renditions ek video se belong karein) — ye SQL ka sweet spot hai, aur YouTube scale pe tum ise Vitess se shard karte ho, NoSQL pe ja ke relations khone ki jagah. View counts ek high-rate, approximate counter hai jaha per-view DB write ek hot row banati — isliye wo Redis me rehti aur sirf kabhi-kabhi SQL me baithti hain. Har store apne data ke shape se match karta hai; ek store teen me se do ke liye galat hota.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Bada upload: pre-signed URL, multipart, resumable
**Kaunsi requirement:** durability + 10 GB upload jo flaky network pe bina dobara shuru kiye zinda rahe.

Problem ye hai ki ek single 10 GB PUT naazuk hai — ek dropped connection aur poora upload barbaad — aur un bytes ko app server se bhejna uski bandwidth aur memory jalata hai. Approach hai file ko **5–10 MB parts** me baantna, har ek ko ek pre-signed URL dena, aur unhe **parallel seedha S3** me upload karna; ek part fail ho to sirf wahi part retry. **Resume** bhi utna hi sasta: client `GET /uploads/{id}` karta hai, server S3 ka `ListParts` lautata hai, aur client sirf jo missing hai wo bhejta hai. Har pre-signed URL ka 15–60 min TTL hai aur theek ek key pe PUT allow karta hai, aur ek lifecycle rule adhoore uploads 7 din baad abort karta hai taaki abandoned parts jama na ho.

*Trade-off:* client zyada complex hai (parts, ETags, aur resume state track karta hai), badle me hamare servers pe zero bandwidth aur uploads jo network drops jhel lete hain.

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
Problem ye hai ki poori video ko serially transcode karna slow hai — ek ghante ki film ek ghanta legi — aur har minute 500 hours aa rahe hain. Approach hai **har video ko ~10-sec chunks me baantna** aur har `chunk × resolution` ko ek alag task banana, taaki hazaron workers ek hi video ko parallel encode karein aur 1-ghante ki video minutes me khatam ho. Ek **orchestrator** (Temporal / Step Functions) per-video DAG track karta hai aur ready tasks SQS me feed karta hai; task ka message tabhi delete hota hai jab uska output S3 me confirm ho jaata hai, aur 3 failures ke baad wo DLQ me jaata hai. Tasks **idempotent** hain — same input same output key likhta hai — to crash ke baad retry duplicate ki jagah safely overwrite karta hai. "Minutes me live" paane ko hum **pehle 360p/720p** khatam karte hain taaki video watchable ho, aur 4K baad me banate hain.

*Trade-off:* chunk boundaries pe encoding thoda kam efficient hai aur orchestrator extra machinery hai, par ye ghanton ki jagah minutes khareedta hai.

### 9.3 Adaptive bitrate: HLS/DASH
**Kaunsi requirement:** start < 2 sec aur rebuffering 1% se kam, un networks pe jo hamare control me nahi.

Problem ye hai ki ek fixed-quality file ya to weak network pe ruk jaati hai ya strong network pe bandwidth waste karti hai. Approach hai **adaptive streaming**: har resolution **2–6 sec segments** me kati hai, aur ek master manifest (`master.m3u8`) har quality list karta hai. Player phir **per segment** quality chunta hai measured bandwidth ke hisaab se — metro pe 1080p, tunnel me gir ke 240p, bina rukaawat. Kyunki segments static files hain, wo **CDN pe perfect cache** hote hain, jo edge delivery ko sasta banata hai.

*Trade-off:* har video ki 5–6 encodings store karte hain (~3x storage) taaki ek playback experience mile jo kabhi nahi rukta.

### 9.4 CDN: popular vs long-tail
**Kaunsi requirement:** ~15 Tbps egress low latency pe, har jagah.

Problem ye hai ki ek single origin global demand serve nahi kar sakta, par har edge pe *sab kuch* cache karna fizool hai kyunki zyadatar videos kabhi-kabhi dekhi jaati hain. Approach skew ka faayda uthati hai: **top ~10–20% videos ~80% traffic** chalati hain, to unhe **edges pe pre-push** kiya jaata hai (Netflix aur aage ja ke Open Connect boxes *ISP ke andar* rakhta hai). **Long tail** **pull-based** serve hoti hai — pehli request pe laayi aur cache ki jaati hai — S3 ke aage ek **origin shield** ke saath taaki edges ki thundering herd ek saath origin na maare.

*Trade-off:* long-tail video ki pehli request slow hai (ek origin pull), aur CDN bill system me sabse bada single cost hai — par 15 Tbps serve karne ka aur koi tareeka nahi.

### 9.5 View counts
**Kaunsi requirement:** accuracy se zyada availability — ~30 sec peechhe approximate count chalega.

Problem ye hai ki har view pe naive `views = views + 1` ek viral video ko hot-row write storm bana deta hai. Approach hai **Redis** me count karna (`INCR views:{videoId}`, 12K/sec pe bhi mamooli load) aur ek job **har ~30 sec DB me batch-flush** kare, hazaron increments ko ek write me samet ke. Inflation rokne ko ek **fake-view filter** `SET seen:{user}:{video} NX EX 3600` use karta hai — key pehle se ho to us ghante me view dobara count nahi hota. (Kafka tab aata jab analytics, recommendations, ya fraud ML ko raw view stream replay karna ho — counter ke liye nahi.)

*Trade-off:* Redis crash last flush ke baad ke increments kho deta hai — view count ke liye acceptable, jo saaf tareeke se approximate allowed hai.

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
