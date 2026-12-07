---
title: Design Google Docs (Collaborative Editing)
order: 19
tier: 2
time: 20
patterns: [Real-time sync, OT vs CRDT, Single owner per document, Event log + snapshot]
topics: [08-real-time-communication, 04-sharding-consistent-hashing, 07-message-queues-kafka, 05-caching, 06-cap-consistency]
askedAt: [Google, Microsoft, Atlassian, Notion, Zoho]
---

# Design Google Docs (Collaborative Editing)

**In one line:** many people edit one document at once, each keystroke reaches everyone in ~100ms, and whatever order concurrent edits arrive in, **everyone ends up with the exact same document**. Two promises: **edits converge to one state, and an acknowledged edit is never lost.**

**What's being tested:** concurrent-edit conflict resolution (OT vs CRDT), routing all editors of one doc to one place so ordering is simple, storing years of history cheaply — and handling a server crash without the doc diverging.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Google Docs" is huge — Sheets, Slides, comments, offline — so shrink it to the core first: real-time concurrent text editing. Each answer changes the architecture:

| You ask | Typical answer | Impact on design |
|---|---|---|
| "Only text docs? Sheets/Slides?" | Only rich text | One data model: characters + formatting |
| "Max editors on one doc?" | ~100 editors, 1000 viewers | One doc fits on one server |
| "How fast must edits show?" | < 200ms | WebSocket, not polling |
| "Offline editing?" | Yes, basic | Client pending ops queue + rebase on reconnect |
| "Version history, cursors/presence?" | Yes | Op log + snapshots, presence on a separate ephemeral channel |

> **Say:** "Focus on real-time concurrent editing: changes show fast, all converge to one state. Plus presence, history, permissions."

## Step 2: Requirements

**Functional**
1. Create, open, edit, share a doc (owner / editor / viewer)
2. Edit the same doc at once and see changes live
3. See others' cursors and "who is online"
4. View version history and restore an old version

**Out of scope:** comments, suggestions mode, PDF export, Sheets/Slides.

**Non-functional** (this order justifies every later choice):
- **Convergence above all** — all clients byte-for-byte identical; two people seeing different text = broken → conflict resolution (OT/CRDT) is the heart, not latency.
- **Durability** — an acked edit is never lost (0 acked-op loss) → write the op to the log *before* acking, so a crash can't swallow an acked keystroke.
- **Latency** — edit propagation p99 < 200ms in-region, doc open p99 < 1s; below ~200ms typing together feels live → WebSockets, not polling.
- **Availability** — 99.9% doc open, failover < 5s; ranked *below* convergence — pause edits a few seconds rather than let the doc diverge.
- **Scale** — 100M DAU, ~10M concurrent WebSockets, but only ≤ 100 editors + 1000 viewers per doc — shapes the whole sharding strategy.

**CAP:** for edits pick **consistency** — a single owner orders every op; during a partition the old owner's writes are rejected, so edits pause but never diverge. For presence + offline local edits pick **availability** — eventual, a little staleness is fine.

## Step 3: Estimation — only the numbers that change the design

- **Connection count forces a fleet, not a box.** 100M DAU, ~10M docs open at peak → **~10M concurrent WebSockets**; at ~50K/server that's **~200+ WS servers** → need a routing tier sending every editor of a doc to the *same* server.
- **Total ops huge, per-doc load tiny — the key insight.** ~2–5 ops/sec/editor × 10M = **~20–50M ops/sec** (no single DB), but one doc sees only hundreds/sec → shard by **document**: one doc's traffic on one server, ordered in memory, no cross-server coordination.
- **The log grows unbounded → snapshots.** ~100 bytes/op, a busy doc's log hits megabytes in a month; replaying it all on every open gets slower forever → periodic **snapshots**, replay only ops since the last.

> **Say:** "Total ops are huge but per-doc load is small, so the document is my unit of sharding — one doc's traffic on one owner server, ordered in memory."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Document | doc_id, title, owner_id, latest_snapshot_version, created_at |
| Operation | doc_id, version (monotonic), user_id, op (insert/delete/format at position), timestamp |
| Snapshot | doc_id, version, full content (blob) |
| Permission | doc_id, user_id, role (OWNER/EDITOR/VIEWER) |
| Presence (ephemeral) | doc_id, user_id, cursor position, color |

```mermaid
erDiagram
  DOCUMENT {
    string doc_id PK
    string owner_id FK
    int latest_snapshot_version
  }
  OPERATION {
    string doc_id FK
    int version
    string op
  }
  SNAPSHOT {
    string doc_id FK
    int version
    text content
  }
  PERMISSION {
    string doc_id FK
    string user_id FK
    string role
  }
  PRESENCE {
    string doc_id FK
    string user_id FK
    int cursor_pos
  }
  DOCUMENT ||--o{ OPERATION : "has (doc_id)"
  DOCUMENT ||--o{ SNAPSHOT : "has (doc_id)"
  DOCUMENT ||--o{ PERMISSION : "grants (doc_id)"
  DOCUMENT ||--o{ PRESENCE : "tracks (doc_id)"
```

## Step 5: APIs

```http
POST /docs                               → {docId}
GET  /docs/{docId}                        → {snapshot, version}
GET  /docs/{docId}/history?before=v500    → list of versions
POST /docs/{docId}/restore {version}      → new version
POST /docs/{docId}/share {userId, role}

WS   /docs/{docId}/live
  client → server: {type: "op", baseVersion: 120, op: {insert "a" at 15}}
  server → client: {type: "ack", version: 121}
  server → client: {type: "op", version: 122, op: {...}, userId}
  client ↔ server: {type: "cursor", pos: 40}
```

> **Say:** "Each op carries the client's `baseVersion`. From it the server knows which ops were missed in between and what to transform against."

## Step 6: High-level design

Start simple, then let each requirement break it:

- **v1:** one Doc Service holds a WebSocket per editor, appends each op to a Postgres `operations` table, broadcasts to the rest. Fine for one small doc.
- **10M WebSockets don't fit on one server** → a **WS Router** in front of ~200 WS servers, routing by `doc_id` so every editor of a doc lands on the **same** server — lets a single owner order ops with no distributed consensus.
- **"Same server" needs a stable, fail-overable mapping** (static config can't move a doc on crash) → keep ring membership + per-doc **owner lease/epoch** in **ZooKeeper/etcd** so "one doc = one owner" survives crashes.
- **20–50M ops/sec is too much for one Postgres** → append the op log to **Cassandra**, partitioned by `doc_id`, `version` as clustering key — linear write scaling, no manual sharding.
- **Replaying a month-long log on every open is slow** → the owner writes an **S3 snapshot** every 500 ops, so loading is "latest snapshot + a few ops".

That produces this architecture:

```mermaid
flowchart LR
  C["Browser editor"] --> LB["Load Balancer"]
  LB --> API["Doc API Service"]
  LB --> R["WS Router"]
  R -- "hash of doc_id" --> DS["Document Server - owner of doc"]
  R --> ZK[("Ring membership - ZooKeeper")]
  DS --> OL[("Op log - Cassandra")]
  DS -- "snapshot every 500 ops" --> S3[("Snapshots - S3")]
  API --> MD[("Postgres - docs + permissions")]
  API --> S3
  DS -- "snapshot_version" --> MD
  API -- "permission change RPC" --> DS
```

Mapped to requirements: FR1 (create/share) → Doc API + Postgres; FR2 (live co-edit) → WS Router + Document Server + Cassandra; FR3 (cursors/presence) → Document Server memory; FR4 (history/restore) → S3 snapshots + Cassandra op log.

**Flow:** Browser → LB → Doc API checks permissions in Postgres, loads the latest S3 snapshot + the handful of ops after it from Cassandra → client (even a huge doc = one snapshot read + short tail). The WebSocket goes LB → WS Router → `hash(doc_id)` to the doc's single-owner Document Server; presence joins that owner's memory (no separate store). The client sends an op tagged with `baseVersion`; the owner orders it, OT-transforms against ops the client hadn't seen, assigns a monotonic `version`, appends to Cassandra, and only *then* acks + broadcasts (append-before-ack makes an acked edit impossible to lose). Every 500 ops the owner writes current state to S3 async and bumps `snapshot_version` in Postgres. Permission change → Doc API updates Postgres + RPCs the owner so live editors are up/downgraded immediately; a missed RPC is caught by a 60s cache TTL.

**What lives where:** **WS Router** = consistent hashing `doc_id` → one Document Server so all editors share a server (round-robin would force cross-server pub/sub + distributed ordering). **Document Server (owner)** = single orderer: versions, OT-transforms, broadcasts, holds live state **and presence** in memory — turns concurrent editing into a sequential problem. **ZooKeeper/etcd** = ring membership + owner lease/epoch keeping "one doc = one owner" true across crashes. **Cassandra op log** = source of truth, append-only, `doc_id` partition + `version` clustering key, absorbs **20–50M appends/sec** (Postgres = endless manual sharding). **S3 snapshots** = periodic full state, written by the owner itself (state in memory) so **no Kafka** (one producer, one consumer, no replay). **Postgres** = doc metadata, permissions, `snapshot_version` — small, relational, strongly consistent where joins/constraints matter.

## Step 7: Main flow: two people typing at the same time

```mermaid
sequenceDiagram
  participant A as Alice
  participant B as Bob
  participant DS as Document Server
  participant L as Op Log
  A->>DS: op insert X at 5, baseVersion 10
  B->>DS: op delete at 2, baseVersion 10
  DS->>DS: Alice op becomes v11
  DS->>L: append v11
  DS-->>A: ack v11
  DS-->>B: op v11 from Alice
  DS->>DS: transform Bob op against v11
  DS->>L: append v12
  DS-->>B: ack v12
  DS-->>A: op v12 from Bob, transformed
```

Clients run the same transform on incoming ops.

## Step 8: Data model & DB choice

List the access patterns and the right store falls out: the op log is a firehose of append-only writes read as a per-doc range; metadata is small relational config; snapshots are large immutable blobs.

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Op log | ~20–50M append-only writes/sec, read as `doc_id` + `version >` range | **Cassandra** (PK `doc_id`, CK `version`) | linear write scaling, the partition+clustering key gives the exact range read, no joins needed |
| Doc metadata, permissions | tiny, relational, read on open, consistency matters | **Postgres** | joins (doc + permissions), constraints, strong reads for a share check |
| Snapshots | large immutable blobs, written every 500 ops, read once per open | **S3** | cheap durable object storage; no DB should hold multi-MB blobs |

```sql
-- Cassandra
operations(doc_id, version, user_id, op_blob, ts, PRIMARY KEY (doc_id, version))

-- Postgres
documents(doc_id PK, title, owner_id, snapshot_version, snapshot_url, updated_at)
permissions(doc_id, user_id, role, PRIMARY KEY (doc_id, user_id))
```

Doc load is then just: latest snapshot from S3 + `WHERE doc_id = ? AND version > snapshot_version` from Cassandra → only a few hundred ops replayed, never the whole history.

**Why not one database?** The op log alone is tens of millions of appends/sec — on Postgres you're sharding and fighting write amplification within weeks, for data that only needs a per-doc range read. Cassandra gives linear writes + that range read free. But it's a poor home for the open-time permission check (no real joins, weak multi-row txns), so small relational metadata stays on Postgres. Multi-MB snapshots belong in neither — S3 is an order of magnitude cheaper per byte. Three stores, each matched to one access shape.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 OT vs CRDT: how will you resolve conflicts?
**NFR: convergence.**

Problem: doc is "CAT". Alice inserts "S" at 0 ("SCAT"); Bob concurrently deletes position 2 ("T"). Applied as-is → "SCT" (wrong). Correct: "SCA".
- **OT (Operational Transformation):** server orders ops, shifts a late op against earlier ones: "delete at 2" → "delete at 3". Idea: **adjust the position**.
- **CRDT:** unique ID per char (`userId + counter`), position from ID, not index. Any merge order → same result, no central server.

**We choose OT:** the central owner gives ordering, data is small (text + ops). CRDT → per-char metadata + tombstones, 2–10x memory.

> **Say:** "Google Docs uses OT with a central server. The central server makes OT's hard part simple: only client-server transforms are needed."

**Trade-off:** OT is light but depends on a central server. Heavy P2P/offline-first (some cases like Figma, Notion) → CRDT.

### 9.2 Document server ownership and failover
**NFR: durability (no acked op lost) + failover < 5s.**

- Owner (`hash(doc_id)`, ring in ZooKeeper/etcd) keeps doc state + version in memory.
- Server dies → new owner rebuilds from snapshot + op log (a few hundred ms); clients resend un-acked ops with `baseVersion`.
- Op log write happens **before the ack** → an acked op is never lost.
- Op log writes check the owner **epoch** (Cassandra LWT / conditional write) → a still-alive old owner's writes are rejected.

**Trade-off:** edits pause a few seconds during failover (consistency > availability); the doc never diverges.

### 9.3 Offline edits
**NFR: availability (edit while offline) + convergence.**

- Client keeps a local queue of pending ops (IndexedDB); applies locally while offline.
- Reconnect: fetch ops after `baseVersion` → transform pending ops → send. Very old edits (1 week) → show "conflicting changes".

**Trade-off:** the longer offline, the costlier the rebase and the more surprising the result.

### 9.4 Cursors, presence and version history
**NFR: p99 < 200ms without filling the op log.**

- **Cursors:** same WebSocket, **not in the op log**, throttle ~50ms. "Online users" = open connections on the owner. Crash → presence resent on reconnect.
- **Version history:** any version from snapshots + ops. UI shows 5-min edit groups, not every op. Restore = old content applied as new ops (history kept).
- **Permissions:** checked on connect + server cache; viewer ops rejected. Change → Doc API RPCs the owner → connection downgraded. RPC missed → cache refreshes on a 60s TTL.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **OT + central server** | Server ordering, small data, proven | **CRDT:** 2–10x memory. Sacrifice: owner dependency, no true P2P |
| **WebSocket** | Bi-directional, low latency | **Polling:** too many requests. **SSE:** server → client only. Sacrifice: sticky connections, reconnect storm on deploy |
| **One doc = one owner (hashing + ZooKeeper lease)** | Simple ordering, in-memory state, no lock | **Any server:** lock/DB ordering per op. Sacrifice: few seconds edit-unavailable on failover, run ZooKeeper |
| **Cassandra** for op log | 20–50M appends/sec, doc_id partition, linear scale | **Postgres:** manual sharding. **Kafka as store:** per-doc range reads awkward. Sacrifice: no joins, LWT epoch check (slower write) |
| **Snapshots in S3, written by the owner** | State in memory, one hop less | **Kafka + Snapshot Worker:** extra infra. Sacrifice: some CPU on the owner |
| **Presence in owner memory** | Editors on one server, cursors temporary | **Redis:** hop + cost. **In op log:** pollutes history. Sacrifice: gone until reconnect after crash |
| **Postgres** for metadata + permissions | Small, relational, strongly consistent | **Cassandra/DynamoDB:** sharing queries, transactions hard. Sacrifice: single primary, read replicas |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Crash / split brain | Editors disconnect, two owners | See 9.2: rebuild + resend, epoch fencing |
| Viral doc (10K viewers) | Broadcast load on one server | Viewers on read-only fan-out tier, editors on owner |
| Op log long | Load slow | 500-op snapshots, old ops to cold storage |
| S3 snapshot write fails | Load a bit slower, data safe | Op log is source of truth; retry at next 500 ops, meanwhile replay older snapshot + more ops |
| Client bug, wrong transform | Client doc diverges | Periodic checksum; on mismatch reload fresh snapshot |

## Step 12: How to make it better (say this yourself at the end)

> "If I had more time, I would improve these:"
- **Multi-region:** owner in the region with most editors; migrate when editors shift
- **Op compaction:** merge "a", "b", "c" inserts into one op, smaller log
- **Comments/suggestions:** text-range anchor, shifts with OT
- **End-to-end checksum** every N ops, catch silent divergence fast

## Step 13: Likely follow-up questions

- "Two people type at the same spot at once?" → op received first goes first; ties broken deterministically by userId
- "Edits lost on a crash?" → acked ones are in the log; client resends un-acked
- "1 million viewers on one doc?" → read-only fan-out + CDN snapshot for viewers, editors limited
- "Undo?" → send the inverse of your last op as a new op (with transform)
- "Why no Kafka?" → one consumer, no replay. Kafka once several consumers appear (analytics, search)
- **Senior signal:** raise it yourself that the single owner is both the bottleneck and the risk: split brain during failover (epoch fencing on Cassandra writes) and a reconnect storm of millions of WebSockets on deploy/ring rebalance (graceful drain + jittered reconnect)

## 2-minute recap (read this before the interview)

> `hash(doc_id)` picks one owner Document Server per doc; editors connect there over WebSocket. Ops carry `baseVersion`; server orders + OT-transforms, appends to Cassandra (20–50M ops/sec), acks, broadcasts. OT since ordering is central, no CRDT memory overhead. Owner writes an S3 snapshot every 500 ops (no Kafka). History = snapshot + ops. Presence in owner memory (no Redis). Offline → client queue, rebased on reconnect. Crash → new owner rebuilds from the log; a fencing token stops split brain.

## Checklist

- [ ] I can explain the OT "CAT" example by adjusting the position
- [ ] I can tell the difference between OT and CRDT and why we chose OT
- [ ] I can explain routing from doc_id to the owner server (consistent hashing)
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can explain doc load and version history using op log + snapshots
- [ ] I can tell the recovery flow for a server crash and for offline edits
- [ ] I can tell 3 trade-offs from the decision table without looking
