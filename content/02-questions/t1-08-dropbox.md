---
title: Design Dropbox / Google Drive
order: 8
tier: 1
time: 25
patterns: [Chunking, Dedup, Blob storage, Sync, Versioning]
topics: [12-blob-storage-cdn, 08-real-time-communication, 06-cap-consistency, 02-sql-vs-nosql, 07-message-queues-kafka, 10-idempotency-retries]
askedAt: [Dropbox, Google, Microsoft, Amazon, Atlassian]
---

# Design Dropbox / Google Drive

**Ek line me:** user files upload karta hai, ek device pe edit karta hai, aur wo changes har doosre device pe seconds me dikhte hain — aur share bhi kar sakta hai. Do mushkil baatein: **badi files ko efficiently sync karna sirf badle bytes bhej ke, aur do devices ek saath same file badlein to koi edit chupchaap lose na ho.**

**Interviewer kya dekhta hai:** file system ke do aadhe alag karna — chhota consistency-critical *metadata* aur bada sasta *bytes* — aur har ek ko sahi jagah rakhna. Phir sync specifics: chunking + content-hash dedup taaki ek-line change ek gigabyte dobara upload na kare, ek push sync jo missed notification se recover kare, optimistic-concurrency conflict handling jo dono edits bachaye, aur versioning jo storage double na kare.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Dropbox design karo" upload, sync, sharing, collaboration, search tak faila hai — ise chaar core flows tak tango aur real-time collaboration (bilkul alag design) chhodo. Har jawab koi decision palatta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Scope: upload, download, multi-device sync, sharing?" | Haan | Yahi chaar flows system define karte hain; baaki shor hai |
| "Real-time collaborative editing (Google Docs jaisa)?" | Nahi, sirf file sync | OT/CRDT poori tarah hat gaya — conflicted copy acceptable resolution hai, jo write path bahut simple karta hai |
| "Max file size?" | 50 GB tak | 50 GB file ek blob nahi ho sakti — ye chunking force karti hai, jo phir dedup aur delta sync bhi enable karti hai |
| "Kitne users aur data?" | 100M users, avg 10 GB/user | ~1 EB total matlab bytes blob store me jaate aur dedup complexity worth ho jaati |
| "Sync kitni jaldi?" | Kuch seconds me | Kuch-second budget slow polling hata deta aur pushed notifications (long poll / WebSocket) ki taraf ishaara karta |
| "Version history kitne din?" | 30 din | Purane chunks 30 din tak rakhne hain, to deletes soft aur GC ref-count based |

> **Bolo:** "Metadata aur bytes alag concerns hain: metadata strongly consistent SQL me, bytes S3 jaise blob store me. Sync ke liye hum change notifications push karte hain aur ek cursor se guarantee dete hain ki kuch miss na ho."

## Step 2: Requirements

**Functional**
1. File (50 GB tak) upload/download, resume ke saath
2. Ek device pe change → baaki devices pe auto sync
3. File/folder share (view/edit permission)
4. Purane versions (30 din) dekh ke restore

**Out of scope:** real-time collaborative editing (OT/CRDT), full-text search, previews, billing.

**Non-functional — priority order me:**
1. **Durability, sabse upar** — file kabhi lose na ho; log Dropbox ko apni ekmaatra copy ki tarah trust karte hain, bytes S3 me 11 nines pe. Isse upar kuch nahi.
2. **Metadata consistency** — commit, rename, version ops strongly consistent taaki koi edit chupchaap lose na ho aur conflict galat resolve na ho. Isiliye transactional SQL, eventually-consistent NoSQL nahi.
3. **Sync latency + bandwidth** — doosre devices change < 5s me dekhein, aur sirf *badle chunks* wire par jaayein (1 GB file me ek-line edit poora gigabyte dobara upload na kare). Ye dono chunking + push-based sync force karte hain.
4. **Scale + availability** — 100M users, ~1 EB data, ~2.5K commits/sec, 99.99%, offline edits ke dauraan bhi chale. Write rate mamooli, data volume bahut bada — storage decision saaf baant deta hai.

**CAP stance:** metadata **CP** — primary down → writes rukein, conflict galat resolve karne ke risk ki jagah (galat-merge file chhote outage se bura). Device sync **eventually consistent** — ek device lag kar sakta hai; cursor guarantee deta hai wo aakhir me har change pakad le.

## Step 3: Estimation (sirf jo design badle)

Har number tabhi tak jab tak wo koi decision force na kare:

- **Storage ~1 EB** (100M users × 10 GB) → bytes ke liye S3; bahut users same files rakhte hain, to content-hash **dedup 20–30% bachata hai** — itna bada ki complexity justify ho jaati.
- **~250 billion chunk rows** (1 EB ko 4 MB chunks me). Koi single table wo nahi rakhti → `chunks` table **hash se sharded**, file metadata se alag handle.
- **Write rate ~2.5K commits/sec** (20M DAU × ~10 changes = ~200M/day), har ek 2–3 devices pe fan-out. Sharded SQL ke liye aaram se — to EB data ke bawajood metadata SQL me rehta aur transactions bach jaati hain.

> **Bolo:** "Storage exabyte-scale hai, to bytes blob store me dedup ke saath. Par write rate sirf ~2.5K commits/sec hai, jo mamooli — to metadata sharded SQL me rehta hai jaha mujhe transactions aur uniqueness milti hain."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| User | id, email, quota_used |
| File | id, owner_id, parent_folder_id, name, is_folder, latest_version, deleted |
| FileVersion | file_id, version, chunk_hashes (ordered list), size, created_by_device, created_at |
| Chunk | hash (SHA-256), s3_key, size, ref_count |
| Device | id, user_id, last_cursor (kahan tak sync hua) |
| Share/ACL | file_id, user_id, role (`VIEWER`/`EDITOR`) |

```mermaid
erDiagram
  USER {
    string id PK
    string email
  }
  FILE {
    string id PK
    string owner_id FK
    string parent_folder_id FK
    string name
  }
  FILE_VERSION {
    string file_id FK
    int version
    bigint size
  }
  CHUNK {
    string hash PK
    string s3_key
    int ref_count
  }
  DEVICE {
    string id PK
    string user_id FK
    string last_cursor
  }
  SHARE {
    string file_id FK
    string user_id FK
    string role
  }
  USER ||--o{ FILE : "owns (owner_id)"
  USER ||--o{ DEVICE : "has (user_id)"
  FILE ||--o{ FILE_VERSION : "has (file_id)"
  FILE_VERSION }o--o{ CHUNK : "references (hash)"
  FILE ||--o{ SHARE : "grants (file_id)"
  USER ||--o{ SHARE : "receives (user_id)"
```

## Step 5: APIs

```http
POST /files/upload-init  {path, size, chunkHashes[]}    → {fileId, missingChunks[{hash, presignedUrl}]}
PUT  <presigned S3 URL>                                 → 200   (sirf missing chunks)
POST /files/{id}/commit  {baseVersion, chunkHashes[]}   → {version} ya 409 conflict
GET  /files/{id}?version=5                              → {chunkHashes, presigned download URLs}
GET  /changes?cursor=abc123                             → {changes[], newCursor}   (long poll)
POST /files/{id}/share   {email, role}                  → 200
```

> **Bolo:** "Client hashes bhejta hai, server missing batata hai, sirf woh upload: dedup + delta sync dono."

## Step 6: High-level design

Sabse simple cheez se shuru karo, phir Step 3 ka har number use todo:

**v1 — strawman.** Ek Metadata Service Postgres aur S3 ke aage: client poori file ek pre-signed URL se upload karta hai, service record karti hai, har device `/changes?cursor=` **poll** karta hai. Chhote user base ke liye chalta hai. Ab ise todo:

1. **Ek-line edit poori file dobara upload karta hai** (aur dedup namumkin) → client pe files ko **4 MB content-hashed chunks** me baanto. Ek commit chunk hashes ki ordered list hai, to sirf badle chunks upload hote, aur ek jaise chunks (users ke paar bhi) ek baar store hote hain.
2. **100M devices ka polling khud par DDoS hai** (~3M bekaar req/sec) → **push** pe palto: ek **Notification Service** per device long-poll/WebSocket hold karti hai, aur commit ke baad Metadata Service **Redis pub/sub** pe `PUBLISH user:7` karti hai taaki us user ka node jage. Missed notification harmless — cursor phir bhi sab pakad leta hai.
3. **1 EB aur 250B chunk rows ek DB se bade ho jaate hain** → **metadata shard karo** (file tree owner se, chunk table hash se), transactions ek shard ke andar taaki rename/move atomic rahe.
4. **Har request pe ACL parent-chain walk mehenga hai** (5–10 levels) → **ACL parent chain + hot folder listings Redis me** cache karo, permission change pe invalidate.

```mermaid
flowchart LR
  C["Desktop/Mobile client"] --> G["API Gateway"]
  G --> MS["Metadata Service"]
  G --> NS["Notification Service"]
  MS --> DB[("Metadata DB - sharded SQL + change_log")]
  MS --> RC[("Redis cache + pub/sub")]
  C -- "chunks via presigned URL" --> S3[("S3 block storage")]
  MS --> S3
  RC -- "user 7 changed" --> NS
  NS -- "long poll / WebSocket" --> C
```

**Flow:** Upload (write) → client (ek sync agent) change ko 4 MB chunks me baantta hai, har ek hash karta, Metadata Service se poochhta kaunse hashes naye hain, *sirf unke* liye pre-signed URLs leta, naye chunks **seedha S3** me daalta hai; phir Metadata Service ek transaction me chunk rows + nayi version row + `change_log` entry **commit** karti hai (`change_log` sync ka durable source of truth). Fan-out notify → commit ke theek baad Redis pub/sub pe `PUBLISH user:7` us user ke doosre devices wale Notification node ko jagata hai. Sync (read) → doosra device `GET /changes?cursor=` karta hai, cursor ke baad ki har `change_log` entry leta, aur sirf badle chunks S3 se kheenchta hai; push miss hui to agli cursor call phir bhi sab lautati hai — notification optimisation, cursor guarantee. Permission check → Metadata Service pehle Redis me ACL parent chain dekhti, miss pe DB se walk karke cache karti hai.

**Kya kahan rehta hai:** **S3 block storage** = file chunks, hash se content-addressed — ~1 EB pe ekmaatra economical ghar, content-addressing dedup free deti hai. **Metadata DB (sharded SQL)** = file tree, chunk rows, `file_versions`, `shares` ACL, `change_log` — source of truth; SQL kyunki commits/renames/conflict checks ko transactions chahiye. **change_log** = per-user ordered changes jin par cursor chalta, commit txn me likha taaki reality se kabhi na bhatke. **Redis** = sahi notification node jagane ko pub/sub channels + ACL parent chain aur hot folder listings ke liye cache.

## Step 7: Main flow: file edit aur doosre device pe sync

```mermaid
sequenceDiagram
  participant L as Laptop
  participant M as Metadata Service
  participant S as S3
  participant K as Redis pubsub
  participant N as Notification Service
  participant P as Phone
  L->>L: file changed, split into 4MB chunks, hash each
  L->>M: upload-init with 25 chunk hashes
  M-->>L: only chunk 7 is missing, presigned URL
  L->>S: PUT chunk 7
  L->>M: commit baseVersion 4, new chunk list
  M->>M: v4 is latest, save v5 and change_log row in one txn
  M->>K: PUBLISH user 7 changed
  K->>N: wake up
  N-->>P: long poll returns, changes available
  P->>M: GET /changes with cursor
  M-->>P: file 42 v5 chunk list
  P->>S: download chunk 7 only
```

## Step 8: Data model & DB choice

Har data ka access pattern likho; store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| File tree, versions, shares | relational, transactional commit/rename/move, unique names | **Sharded SQL** (owner_id se shard) | move ya rename ek shard pe multi-row transaction; uniqueness aur joins chahiye |
| Chunk bytes | ~250B immutable blobs, ek baar likha, hash se fetch | **S3** (`chunks/<sha256>`) | sabse sasta EB-scale store; content-addressed key dedup free me deta hai |
| Chunk metadata (`ref_count`) | 250B rows, hash se lookup | **Sharded SQL, hash se sharded** | owner-sharded tables ke liye bahut zyada rows; hash-sharding unhe failaata hai |
| change_log | per-user append-only ordered log, cursor se read | **SQL** (PK `user_id, seq`) | commit txn me monotonic `seq` hi durable sync source of truth hai |
| ACL parent chain, hot listings | har request pe read, 5–10 levels walk | **Redis cache** | sub-ms reads taaki permission checks har baar tree na walk karein |

```sql
files(id PK, owner_id, parent_id, name, is_folder, latest_version, deleted_at,
      UNIQUE(parent_id, name))
file_versions(file_id, version, size, chunk_hashes JSON, device_id, created_at,
      PRIMARY KEY(file_id, version))
chunks(hash PK, s3_key, size, ref_count)
shares(file_id, user_id, role, PRIMARY KEY(file_id, user_id))
change_log(user_id, seq, file_id, version, op, PRIMARY KEY(user_id, seq))
```

Do sharding keys, jaan-boojh ke: **file tree `owner_id` se sharded** (to move/rename ek single-shard transaction rahe — Dropbox ka Edgestore MySQL pe yahi karta hai), **`chunks` table hash se sharded** kyunki uski 250B rows kisi ek owner ki nahi. Nateeja: `ref_count` file ke commit txn me update nahi ho sakta (alag shard), isliye GC use hint maanta aur delete se pehle **re-verify** karta hai. `change_log` per user ek monotonic `seq` rakhta, commit txn me likha, aur device ka cursor bas aakhri dekha `seq`.

**Ek database me — ya NoSQL me — kyun nahi?** Ulte shapes. Bytes exabytes immutable blobs hain jo hash se fetch hote — S3 hi economical ghar; DB me daalna use barbaad karega. Metadata chhota par asli transactions chahiye: ek move/rename kai rows atomically chhuta, filenames folder me unique hone chahiye, aur conflict detection ek conditional update pe tiki — ye sab wide-column NoSQL (multi-row txns kamzor) nahi deta, to tum theek wo guarantees kho dete jo silent data loss rokti hain. Bytes S3 me, metadata sharded SQL me, har ek apne workload se matched.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Chunking + dedup + delta sync
**Kaunsi requirement:** sirf badle bytes bhejna, aur 50 GB upload resume karna.

Har edit pe poori file dobara upload karna fizool hai, aur 50 GB upload ek request nahi ho sakti. Har file ko **4 MB chunks** me baanto, har ek SHA-256 se hash karo, to ek version bas *chunk hashes ki ordered list* hai. 1 GB file me ek-line change sirf ek chunk chhuta, to sirf wahi upload hota; aur jis chunk ka hash pehle se `chunks` table me hai (kisi aur user se bhi) wo skip ho jaata — ye **cross-user dedup** free. Subtle khaami bolni chahiye: **fixed-size chunking** — shuru me ek byte daalne se har boundary shift, to har chunk naya lagta. Fix: **content-defined chunking** (ek Rabin rolling hash jo boundaries content se chunta), to ek insert sirf aas-paas ke chunks badalta. Security angle: cross-user dedup *file maujood hai ya nahi* leak kar sakta, isliye sensitive setups per-user dedup use karte hain.

*Trade-off:* zyada client CPU (hashing) + 250-billion-row chunk table, badle me badi bandwidth/storage bachat.

### 9.2 Sync: devices ko kaise pata chale?
**Kaunsi requirement:** changes < 5s me dikhein, koi change kabhi miss na ho — chahe notification miss ho jaye.

Polling scale nahi karta (100M devices × har 30s ≈ 3M req/sec, lagbhag sab "kuch naya nahi"). **Long polling** — device `GET /changes?cursor=X` karta aur server use change (ya ~60s) tak hold karta hai, firewall-friendly aur Dropbox yahi use karta hai (mobile/web pe WebSocket). Notification sirf "*kuch* badla" kehta; device phir asli changes **cursor** se `/changes` se laata hai. Yahi alagaav ise robust banata: device offline tha ya push lost hui to agli cursor call aakhri `seq` ke baad ka sab lautati hai. Shared folder me change har member ko publish ho jaata hai.

*Trade-off:* lakhon open connections (stateful notification nodes), par request volume ~100x kam aur sub-5s sync.

### 9.3 Conflict handling
**Kaunsi requirement:** hard NFR — koi edit kabhi chupchaap lose na ho.

Do devices offline same file edit karein, phir dono sync karein. **Optimistic concurrency**: commit apna `baseVersion` carry karta, server use ek conditional update se apply karta — `UPDATE files SET latest_version=5 WHERE id=42 AND latest_version=4`. Pehla commit jeet; doosra 0 rows chhuta aur **409 conflict**. Loser phenk dene (data loss) ki jagah, use ek alag file me bachao — **"report (Vaibhav's conflicted copy).docx"** — user khud reconcile karta hai. (Sach me real-time co-editing alag problem hai, OT/CRDT se solve — dekho [Google Docs](../02-questions/t2-19-google-docs.md).)

```mermaid
flowchart LR
  A["Laptop edit on v4"] --> M["Metadata Service"]
  B["Phone edit on v4"] --> M
  M -- "first commit wins" --> V5["v5 saved"]
  M -- "second gets 409" --> CC["Conflicted copy created"]
```

*Trade-off:* koi automatic merge nahi — user kabhi-kabhi conflicted copy dekhta hai — par koi edit kabhi phenka nahi jaata, jo poora point hai.

### 9.4 Versioning, sharing, pre-signed URLs
**Kaunsi requirement:** durability + 30 din history bina storage double kiye.

Kyunki ek version bas ek chunk list hai aur chunks share hote hain, ek **naya version saare unchanged chunks reuse karta** aur sirf naye store karta hai — to 30 din history lagbhag kuch nahi kharchti. Jin chunks ka `ref_count` 0 ho jaata aur 30 din purane ho jaate unhe **GC** reclaim karta hai. **Sharing** `shares` ACL me ek entry hai, children parent ki permissions inherit karte (parent-chain check, Redis me cached). Downloads/uploads **pre-signed S3 URLs** use karte hain jo sirf permission check ke baad milti, 15-min TTL; public link ek random un-guessable token hai.

*Trade-off:* inherited ACL checks mehenge hain, to cached hote hain — share revoke hote hi invalidate karna zaroori, warna hataya gaya user TTL tak access rakhta hai.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Metadata aur bytes alag** | Metadata transactional, bytes blob me sasta | **BLOB column:** DB bloat, slow backup. **Sacrifice:** orphan chunks, GC chahiye |
| **4 MB chunks + SHA-256** | Delta sync, dedup, parallel + resumable | **Poori file:** 1 line pe 1 GB dobara. **Sacrifice:** client CPU, badi chunk table |
| **Content hash as S3 key** | Same content ek baar, free dedup | **Random UUID:** 1000 copies. **Sacrifice:** existence leak risk |
| **Sharded SQL for metadata** | Move/rename transaction, unique names, strong consistency | **Cassandra/DynamoDB:** multi-row txn nahi. **Sacrifice:** cross-shard share/move |
| **change_log table + Redis pub/sub** for sync | ~2.5K/sec, cursor replay, sasta wake-up | **Kafka:** ek consumer, extra ops. **Sacrifice:** naye consumers (search, audit) pe Kafka |
| **Long poll + cursor** for sync | Near real-time, firewall-friendly, cursor recovery | **Polling:** ~3M req/sec. **Push data:** miss = out of sync. **Sacrifice:** open conns |
| **Optimistic concurrency + conflicted copy** | Data lose nahi, lock wait nahi | **LWW:** silent data loss. **File lock:** offline device pakde. **Sacrifice:** manual merge |
| **Pre-signed URLs** | Bytes app servers se nahi | **Proxy:** bandwidth bottleneck. **Sacrifice:** leaked URL TTL tak valid |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Upload beech me ruka | Commit nahi hua | Version nahi bana; resume pe missing chunks |
| Chunks upload, commit fail | Orphan chunks S3 me | GC: unreferenced + 7 din purane → delete |
| Notification miss | Device ko pata nahi | Cursor `/changes`, next long poll |
| Metadata shard down | Files read-only/unavailable | Primary-replica failover; bytes S3 me safe |
| Hot shared folder | Shard load, bada fan-out | Replicas + cache, batch notifications |
| S3 region outage | Downloads fail | Cross-region replication, multi-AZ |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Content-defined chunking:** beech me insert pe sirf 1–2 chunks badlein
- **Compression** upload se pehle (text 5–10x chhota)
- **LAN sync:** same office ke laptops ek doosre se chunks lein
- **Cold tiering:** 1 saal se unopened → S3 Glacier/IA, cost 50%+ kam
- **Batch commits:** 1000 chhoti files (npm folder) ek API call me

## Step 13: Interviewer ke likely follow-up sawal

- "1 GB file me 1 byte badla?" → sirf ek 4 MB chunk (9.1)
- "Do devices ne offline same file edit ki?" → baseVersion check, doosra conflicted copy (9.3)
- "Dedup se security risk?" → existence leak; per-user dedup ya convergent encryption
- "Delete pe storage turant free?" → nahi: soft delete + 30 din history, phir ref_count GC
- "Folder rename me 1 lakh files?" → sirf folder row; children `parent_id` se linked
- "Kafka kyun nahi?" → ~2.5K/sec, ek consumer, change_log hi durable log; naye consumers aayein tab outbox → Kafka
- **Senior signal:** khud bolo ki company-wide shared folder hot shard aur fan-out problem banega (ek commit → 10K users ko wake-up), aur shard boundaries ke paar share/move cross-shard transaction maangta hai; isliye shared folder ko apna namespace do.

## 2-minute recap (interview se pehle ye padho)

> Metadata aur bytes alag. 4 MB chunks + SHA-256 → sirf missing chunks S3 pe (dedup + delta sync). Commit = naya version; `baseVersion` → 409 → conflicted copy. Metadata sharded SQL (by owner). Same txn me `change_log` row; Redis pub/sub → long poll → cursor se changes. Versions chunks reuse, ref_count GC. ACL table, short-TTL pre-signed URLs.

## Checklist

- [ ] Metadata service aur block storage alag kyun hain samjha sakta hoon
- [ ] Chunking + content hash se dedup aur delta sync explain kar sakta hoon
- [ ] Long poll + cursor based sync flow draw kar sakta hoon
- [ ] baseVersion se conflict detect karna aur conflicted copy bata sakta hoon
- [ ] Versioning aur garbage collection (ref_count) samjha sakta hoon
- [ ] Sharing permissions aur pre-signed URLs ka role bata sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
