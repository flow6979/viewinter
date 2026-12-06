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

**In one line:** a user uploads files, edits them on one device, and sees those changes appear on every other device within seconds — and can share them with others. The whole problem comes down to two things: **syncing large files efficiently by moving only the bytes that actually changed, and never silently losing an edit when two devices change the same file at once.**

**What the interviewer is really testing:** can you separate the two halves of a file system — tiny, consistency-critical *metadata* and massive, cheap *bytes* — and store each where it belongs. Then the file-sync specifics: chunking plus content-hash dedup so a one-line change doesn't re-upload a gigabyte, a sync protocol that pushes changes but recovers from a missed notification, optimistic-concurrency conflict handling that keeps both edits, and versioning that doesn't double your storage.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Design Dropbox" spans upload, sync, sharing, collaboration, search. Pin it to the four core flows and explicitly rule out real-time collaboration, which is a completely different design. Each answer below flips a decision, so ask before you draw:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Scope: upload, download, multi-device sync, sharing?" | Yes | These four flows define the system; everything else is noise |
| "Real-time collaborative editing (like Google Docs)?" | No, only file sync | Rules out OT/CRDT entirely — a conflicted copy is an acceptable resolution, which hugely simplifies the write path |
| "Max file size?" | Up to 50 GB | A 50 GB file can't be one blob — it forces chunking, which then also enables dedup and delta sync |
| "How many users and how much data?" | 100M users, avg 10 GB/user | ~1 EB total means bytes go to a blob store and dedup becomes worth the complexity |
| "How fast should sync show up?" | Within a few seconds | A few-second budget rules out slow polling and points at pushed notifications (long poll / WebSocket) |
| "How many days of version history?" | 30 days | Old chunks must be retained 30 days, so deletes are soft and GC is ref-count based |

> **Say:** "Metadata and bytes are separate concerns: metadata lives in strongly consistent SQL, bytes in a blob store like S3. For sync, we push change notifications and let a cursor guarantee nothing is missed."

## Step 2: Requirements

**Functional**
1. Upload/download files (up to 50 GB), with resume
2. A change on one device auto-syncs to the others
3. Share a file/folder (view/edit permission)
4. See and restore old versions (30 days)

**Out of scope:** real-time collaborative editing (OT/CRDT), full-text search, previews, billing.

**Non-functional — in priority order.** The order reflects what users would never forgive:
1. **Durability, above all.** A file can never be lost — people trust Dropbox as their only copy, so bytes live in S3 at 11 nines. Nothing ranks higher.
2. **Metadata consistency.** Commit, rename, and version operations must be strongly consistent so that no edit is ever silently lost and a conflict is never resolved the wrong way. This is why metadata is transactional SQL, not eventually-consistent NoSQL.
3. **Sync latency and bandwidth.** Other devices should see a change in < 5 sec, and only the *changed chunks* should cross the wire — a one-line edit in a 1 GB file must not re-upload the gigabyte. These two together force chunking plus a push-based sync.
4. **Scale and availability.** 100M users, ~1 EB of data, ~2.5K commits/sec, 99.99% availability, and it must keep working through offline edits. The write rate is modest; the data volume is enormous — which splits the storage decision cleanly.

**CAP stance:** metadata is **CP** — if the primary is down, writes pause rather than risk resolving a conflict incorrectly, because a wrongly-merged file is worse than a brief write outage. Device sync is **eventually consistent** — a device can lag, and the cursor guarantees it eventually catches every change.

## Step 3: Estimation (only what changes the design)

Compute each number only until it forces a decision, then stop.

- **Storage is exabyte-scale, so bytes go to a blob store and dedup earns its keep.** 100M users × 10 GB is **~1 EB**. At that size the only economical home for bytes is S3, and because many users hold the same files (a shared PDF, a popular installer), content-hash **dedup saves 20–30%** — a large enough number to justify its complexity.
- **The chunk count forces a sharded chunk table.** 1 EB in 4 MB chunks is **~250 billion chunk rows**. No single table holds that, so the `chunks` table is **sharded by hash**. This number is why chunk metadata is handled differently from file metadata.
- **The write rate is modest, which keeps metadata on SQL.** 20M DAU making ~10 changes each is **~200M changes/day ≈ 2.5K commits/sec**, each fanning out to a user's 2–3 devices. 2.5K writes/sec is comfortable for sharded SQL — so despite the EB of data, we don't need a NoSQL store for metadata, and we keep its transactions.

> **Say:** "Storage is exabyte-scale, so bytes go in a blob store with dedup. But the write rate is only ~2.5K commits/sec, which is modest — so metadata stays in sharded SQL where I keep transactions and uniqueness."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| User | id, email, quota_used |
| File | id, owner_id, parent_folder_id, name, is_folder, latest_version, deleted |
| FileVersion | file_id, version, chunk_hashes (ordered list), size, created_by_device, created_at |
| Chunk | hash (SHA-256), s3_key, size, ref_count |
| Device | id, user_id, last_cursor (how far it has synced) |
| Share/ACL | file_id, user_id, role (`VIEWER`/`EDITOR`) |

```mermaid
erDiagram
  USER ||--o{ FILE : owns
  USER ||--o{ DEVICE : has
  FILE ||--o{ FILE_VERSION : has
  FILE_VERSION }o--o{ CHUNK : references
  FILE ||--o{ SHARE : grants
  USER ||--o{ SHARE : receives
```

## Step 5: APIs

```http
POST /files/upload-init  {path, size, chunkHashes[]}    → {fileId, missingChunks[{hash, presignedUrl}]}
PUT  <presigned S3 URL>                                 → 200   (only missing chunks)
POST /files/{id}/commit  {baseVersion, chunkHashes[]}   → {version} or 409 conflict
GET  /files/{id}?version=5                              → {chunkHashes, presigned download URLs}
GET  /changes?cursor=abc123                             → {changes[], newCursor}   (long poll)
POST /files/{id}/share   {email, role}                  → 200
```

> **Say:** "The client sends hashes, the server says which are missing, only those are uploaded: dedup + delta sync together."

## Step 6: High-level design

Build the simplest thing first, then let each number from Step 3 knock it over. That shows the interviewer you reach for chunking, sharding, and pub/sub because a requirement forced each one.

**v1 — the strawman.** A Metadata Service in front of Postgres and S3: the client uploads a whole file through a pre-signed URL, the service records it, and every device **polls** `/changes?cursor=` to find out what's new. This works for a small user base — a reasonable starting point. Now break it, one requirement at a time:

1. **A one-line edit re-uploads the whole file.** Treating a file as one blob means any change re-sends everything — unacceptable for a 1 GB file on a home connection, and it makes dedup impossible. → Split files into **4 MB content-hashed chunks** on the client. A commit is just an ordered list of chunk hashes, so only the chunks that actually changed are uploaded, and identical chunks (even across users) are stored once.
2. **Polling from 100M devices is a self-inflicted DDoS.** 100M devices polling every 30 sec is ~3M useless requests/sec, almost all returning "nothing new". → Flip to **push**: a **Notification Service** holds a long-poll/WebSocket per device, and after a commit the Metadata Service does `PUBLISH user:7` on **Redis pub/sub** to wake exactly the node holding that user's connection. A missed notification is harmless because the cursor still catches everything.
3. **1 EB and 250B chunk rows outgrow one database.** No single SQL instance holds that. → **Shard the metadata** (by owner for the file tree, by hash for the chunk table), keeping transactions within a shard so a rename or move stays atomic.
4. **Walking the ACL parent-chain on every request is expensive.** Permission depends on inherited folder permissions, so each request would walk 5–10 levels up the tree. → Cache the **ACL parent chain and hot folder listings in Redis**, invalidating on a permission change.

That reasoning produces this architecture:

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

**Walk one edit through it:**
1. **Upload (write).** The client is a sync agent: it watches the file, splits the change into 4 MB chunks, and hashes each. It asks the Metadata Service (via the gateway) which hashes are new, gets pre-signed URLs for *only those*, and pushes the new chunks **straight to S3**. Then the Metadata Service **commits** — chunk rows, a new version row, and a `change_log` entry — in one transaction. The `change_log` is the durable source of truth for sync.
2. **Fan-out notify.** Right after commit, the Metadata Service does `PUBLISH user:7` on Redis pub/sub. The Notification Service node holding that user's other devices' connections wakes up and tells them "something changed".
3. **Sync (read).** The other device calls `GET /changes?cursor=`; the Metadata Service returns every `change_log` entry after that cursor, and the client pulls only the changed chunks from S3. If the push was missed (device offline, flaky network), the next cursor call still returns everything — the notification is an optimisation, the cursor is the guarantee.
4. **Permission check.** On every request the Metadata Service checks the ACL parent chain in Redis first, and on a miss walks it from the DB and caches it.

**What lives where, and why:**
- **S3 block storage** — the actual file chunks, content-addressed by hash. At ~1 EB this is the only economical home, and content-addressing is what gives dedup for free.
- **Metadata DB (sharded SQL)** — the file tree, chunk rows, `file_versions`, the `shares` ACL, and the `change_log`. It's the source of truth, and it's SQL because commits, renames, and conflict checks need transactions.
- **change_log** — per-user ordered changes that the cursor rides on; effectively the outbox for sync, written in the same transaction as the commit so it can never drift from reality.
- **Redis** — two jobs: pub/sub channels to wake the right notification node, and a cache for the ACL parent chain and hot folder listings so permission checks don't walk the tree every time.

## Step 7: Main flow: file edit and sync to another device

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

List the access pattern for each kind of data, and the right store falls out of it:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| File tree, versions, shares | relational, transactional commit/rename/move, unique names | **Sharded SQL** (shard by owner_id) | a move or rename is a multi-row transaction on one shard; needs uniqueness and joins |
| Chunk bytes | ~250B immutable blobs, written once, fetched by hash | **S3** (`chunks/<sha256>`) | cheapest EB-scale store; content-addressed key gives dedup for free |
| Chunk metadata (`ref_count`) | 250B rows, looked up by hash | **Sharded SQL, sharded by hash** | far too many rows for the owner-sharded tables; hash-sharding spreads them |
| change_log | per-user append-only ordered log, read by cursor | **SQL** (PK `user_id, seq`) | monotonic `seq` in the commit txn is the durable sync source of truth |
| ACL parent chain, hot listings | read on every request, walks 5–10 levels | **Redis cache** | sub-ms reads so permission checks don't walk the tree each time |

```sql
files(id PK, owner_id, parent_id, name, is_folder, latest_version, deleted_at,
      UNIQUE(parent_id, name))
file_versions(file_id, version, size, chunk_hashes JSON, device_id, created_at,
      PRIMARY KEY(file_id, version))
chunks(hash PK, s3_key, size, ref_count)
shares(file_id, user_id, role, PRIMARY KEY(file_id, user_id))
change_log(user_id, seq, file_id, version, op, PRIMARY KEY(user_id, seq))
```

Two sharding keys, on purpose: the **file tree is sharded by `owner_id`** (so a move or rename stays a single-shard transaction — Dropbox's Edgestore does this on MySQL), while the **`chunks` table is sharded by hash** because its 250B rows don't belong to any one owner. A consequence of that split: `ref_count` can't be updated inside the file's commit transaction (it's on a different shard), so GC treats it as a hint and **re-verifies** before deleting. The `change_log` carries a monotonic `seq` per user, written in the commit's transaction, and a device's cursor is simply the last `seq` it has seen.

**Why not one database — or NoSQL — for everything?** The bytes and the metadata have opposite shapes. Bytes are exabytes of immutable blobs fetched by hash — S3 is the only economical home, and putting them in a DB would wreck it. Metadata is small but needs real transactions: a move/rename touches several rows atomically, filenames must be unique within a folder, and conflict detection relies on a conditional update — all of which a wide-column NoSQL (weak multi-row transactions) can't give you, so you'd lose exactly the guarantees that stop silent data loss. So bytes live in S3 and metadata in sharded SQL, each matched to its workload.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Chunking + dedup + delta sync
**Requirement it serves:** moving only the changed bytes, and resuming a 50 GB upload.

The problem is bandwidth: re-uploading a whole file on every edit is wasteful, and a 50 GB upload can't be one request. The approach is to split each file into **4 MB chunks** and hash each with SHA-256, so a version is just an *ordered list of chunk hashes*. Now a one-line change in a 1 GB file touches only one chunk, so only that chunk uploads; and if a chunk's hash is already in the `chunks` table (even from another user), it's skipped entirely — that's **cross-user dedup** for free. The subtle flaw to raise is **fixed-size chunking**: inserting one byte at the start shifts every boundary, so every chunk looks new. The fix is **content-defined chunking** (a Rabin rolling hash that picks boundaries by content), so an insert only changes the chunks around it. Worth flagging the security angle too: cross-user dedup can leak *whether a file exists*, so sensitive setups fall back to per-user dedup.

*Trade-off:* more client CPU (hashing) and a 250-billion-row chunk table, in exchange for large bandwidth and storage savings.

### 9.2 Sync: how do devices find out?
**Requirement it serves:** changes visible in < 5 sec, with no change ever missed — even if a notification is.

The problem is that polling doesn't scale: 100M devices polling every 30 sec is ~3M requests/sec, almost all returning "nothing new". The approach is **long polling** — the device calls `GET /changes?cursor=X` and the server holds it open until there's a change (or ~60 sec), which is firewall-friendly and what Dropbox actually uses (WebSocket on mobile/web). Crucially, the notification only says "*something* changed"; the device then fetches the actual changes by **cursor** from `/changes`. That separation is what makes it robust: if the device was offline or the push was lost, the next cursor call returns everything since its last `seq`. A change in a shared folder simply publishes to every member.

*Trade-off:* you hold millions of open connections (stateful notification nodes), but you cut request volume ~100x and get sub-5-sec sync.

### 9.3 Conflict handling
**Requirement it serves:** the hard NFR — no edit is ever silently lost.

The problem is two devices editing the same file while both offline, then both syncing. The approach is **optimistic concurrency**: a commit carries the `baseVersion` it started from, and the server applies it with a conditional update — `UPDATE files SET latest_version=5 WHERE id=42 AND latest_version=4`. The first commit wins; the second affects 0 rows and gets a **409 conflict**. Rather than pick a winner and discard the loser (which would lose data), the losing edit is saved as a separate file — **"report (Vaibhav's conflicted copy).docx"** — and the user reconciles by hand. (True real-time co-editing is a different problem entirely, solved with OT/CRDT — see [Google Docs](../02-questions/t2-19-google-docs.md).)

```mermaid
flowchart LR
  A["Laptop edit on v4"] --> M["Metadata Service"]
  B["Phone edit on v4"] --> M
  M -- "first commit wins" --> V5["v5 saved"]
  M -- "second gets 409" --> CC["Conflicted copy created"]
```

*Trade-off:* no automatic merge — the user occasionally sees a conflicted copy — but no edit is ever thrown away, which is the whole point.

### 9.4 Versioning, sharing, pre-signed URLs
**Requirement it serves:** durability plus 30 days of history without doubling storage.

The problem is keeping history cheap. Because a version is just a chunk list and chunks are shared, a **new version reuses all the unchanged chunks** and only stores the new ones — so 30 days of history costs almost nothing. Chunks whose `ref_count` hits 0 and have aged past 30 days are reclaimed by **GC**. **Sharing** is an entry in the `shares` ACL, with children inheriting the parent's permissions (the parent-chain check, cached in Redis). Downloads and uploads use **pre-signed S3 URLs** issued only after a permission check, with a short 15-min TTL; a public link is just a random, unguessable token.

*Trade-off:* inherited ACL checks are expensive to compute, so they're cached — which means you must invalidate the cache the moment a share is revoked, or a removed user keeps access until the TTL.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Metadata and bytes separate** | Metadata transactional, bytes cheap in blob store | **BLOB column:** DB bloat, slow backups. **Sacrifice:** orphan chunks, needs GC |
| **4 MB chunks + SHA-256** | Delta sync, dedup, parallel + resumable | **Whole file:** 1-line change re-sends 1 GB. **Sacrifice:** client CPU, huge chunk table |
| **Content hash as S3 key** | Same content stored once, free dedup | **Random UUID:** 1000 copies. **Sacrifice:** existence leak risk |
| **Sharded SQL for metadata** | Move/rename transaction, unique names, strong consistency | **Cassandra/DynamoDB:** no multi-row txn. **Sacrifice:** cross-shard share/move |
| **change_log table + Redis pub/sub** for sync | ~2.5K/sec, cursor replay, cheap wake-ups | **Kafka:** one consumer, extra ops. **Sacrifice:** new consumers (search, audit) → Kafka |
| **Long poll + cursor** for sync | Near real-time, firewall-friendly, cursor recovery | **Polling:** ~3M req/sec. **Push data:** miss = out of sync. **Sacrifice:** open conns |
| **Optimistic concurrency + conflicted copy** | Data never lost, no lock waits | **LWW:** silent data loss. **File lock:** offline device holds it. **Sacrifice:** manual merge |
| **Pre-signed URLs** | Bytes skip app servers | **Proxy:** bandwidth bottleneck. **Sacrifice:** leaked URL valid till TTL |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Upload stopped midway | No commit | No version created; resume sends missing chunks |
| Chunks uploaded, commit failed | Orphan chunks in S3 | GC: unreferenced + older than 7 days → delete |
| Notification missed | Device didn't find out | Cursor `/changes`, next long poll |
| Metadata shard down | Files read-only/unavailable | Primary-replica failover; bytes safe in S3 |
| Hot shared folder | Shard load, big fan-out | Replicas + cache, batch notifications |
| S3 region outage | Downloads fail | Cross-region replication, multi-AZ |

## Step 12: How to make it better (say this yourself at the end)

- **Content-defined chunking:** an insert in the middle changes only 1–2 chunks
- **Compression** before upload (text 5–10x smaller)
- **LAN sync:** laptops in the same office share chunks
- **Cold tiering:** unopened for 1 year → S3 Glacier/IA, 50%+ cheaper
- **Batch commits:** 1000 small files (an npm folder) in one API call

## Step 13: Likely follow-up questions

- "1 byte changed in a 1 GB file?" → only one 4 MB chunk (9.1)
- "Two devices edited the same file offline?" → baseVersion check, second becomes a conflicted copy (9.3)
- "Security risk with dedup?" → existence leak; per-user dedup or convergent encryption
- "Storage freed right away on delete?" → no: soft delete + 30-day history, then ref_count GC
- "Folder rename with 100K files?" → only the folder row; children linked by `parent_id`
- "Why no Kafka?" → ~2.5K/sec, one consumer, change_log is the durable log; new consumers → outbox → Kafka
- **Senior signal:** say it yourself: a company-wide shared folder becomes a hot shard and a fan-out problem (one commit → wake-ups for 10K users), and sharing/moving across shard boundaries needs a cross-shard transaction; so give shared folders their own namespace.

## 2-minute recap

> Metadata and bytes separate. 4 MB chunks + SHA-256 → only missing chunks go to S3 (dedup + delta sync). Commit = new version; `baseVersion` → 409 → conflicted copy. Metadata in sharded SQL (by owner). `change_log` row in the same txn; Redis pub/sub → long poll → changes via cursor. Versions reuse chunks, ref_count GC. ACL table, short-TTL pre-signed URLs.

## Checklist

- [ ] I can explain why the metadata service and block storage are separate
- [ ] I can explain dedup and delta sync with chunking + content hash
- [ ] I can draw the long poll + cursor based sync flow
- [ ] I can tell how to detect a conflict with baseVersion and create a conflicted copy
- [ ] I can explain versioning and garbage collection (ref_count)
- [ ] I can tell the role of sharing permissions and pre-signed URLs
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can say 3 trade-offs from the decision table without looking
