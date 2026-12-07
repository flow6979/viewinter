---
title: Design WhatsApp / Messenger
order: 4
tier: 1
time: 25
patterns: [WebSockets, Message routing, Ordering, Delivery guarantees, Fan-out]
topics: [08-real-time-communication, 02-sql-vs-nosql, 07-message-queues-kafka, 18-fan-out, 17-unique-id-generation, 12-blob-storage-cdn, 10-idempotency-retries]
askedAt: [Meta, Amazon, Microsoft, Google, Uber, Swiggy]
---

# Design WhatsApp / Messenger

**In one line:** 1:1 and group real-time messages, delivered later if offline, with sent/delivered/read ticks. Core challenges: **reaching the right user across crores of open connections**, **correct order**, and **never losing a message**.

**What the interviewer checks in this question:** WebSocket connections, server-to-server routing, ordering, at-least-once + dedup, offline, group fan-out.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "1:1 and group? Max group size?" | Both, max 1000 | Group fan-out on write is fine |
| "Delivery and read receipts?" | Yes, sent/delivered/read | Receipts flow like messages |
| "Offline users?" | Store on server, deliver when online + push | Storage + push service |
| "How long on the server?" | For multi-device sync, or until delivered | Cassandra retention |
| "Media?" | Yes | S3 + CDN, only URL in message |
| "Scale?" | 500M DAU, 50B msgs/day | Lakhs of conns/server, sharded storage |
| "Online/last seen?" | Yes | Heartbeat + Redis TTL |
| "E2E encryption?" | Just mention | Server stores ciphertext, Signal protocol |

> **Say:** "1:1 + group over persistent WebSockets, at-least-once delivery, per-chat ordering, receipts, offline delivery, presence. E2E only mentioned."

## Step 2: Requirements

**Functional**
1. Real-time send/receive in 1:1 and groups (max 1000)
2. Offline users get pending messages when back online, push notification meanwhile
3. Sent / delivered / read ticks and online / last seen
4. Send media (image, video, document)

**Out of scope:** voice/video calls, status/stories, payments, E2E key exchange details.

**Non-functional — in priority order** (decides what we sacrifice):
1. **Durability** — once the sender sees the "sent" tick, the message must never be lost → persist to DB *before* the tick; delivery is best-effort on top.
2. **Ordering** — correct *within a chat*, not globally → a per-chat seq number is enough, avoiding global-ordering cost.
3. **Latency** — online-to-online p99 < 200 ms → persistent WebSockets + direct server-to-server routing, not polling.
4. **Availability** — 99.99%, connect + send even under partial failure.
5. **Scale** — 500M DAU, ~200M concurrent conns, 600K msgs/sec (peak 1.5M) → connection count forces stateful conn servers + a routing layer; message rate forces a sharded write store.

**CAP:** consistency *per chat* on the message write — sent tick only after a quorum write (durability + ordering hold). Presence/last-seen/receipts are AP (stale "last seen" is fine) → cheap, available path.

## Step 3: Estimation (only what changes the design)

Two numbers dominate — message write rate and connection count:

- **600K writes/sec** (50B/day, peak ~1.5M) → a relational primary can't take it without painful sharding → write-optimised, horizontally scalable store = Cassandra.
- **~200M concurrent conns**, ~100K–500K WebSockets/server → **~1,000 connection servers** → sender's and receiver's servers differ → need a session registry (who's on which server).
- **~10 TB/day** text (50B × ~200 B, media excluded) → rules out a single node → sharded store.
- **~500 TB/day media** (5% × ~200 KB) → would choke chat servers → S3 + CDN, message carries only a URL.
- **~300K events/sec** (peak ~750K) offline push + group fan-out → Kafka partitioned by chat_id (ordered per chat).

> **Say:** "Two numbers drive it: 600K msgs/sec + 10 TB/day → Cassandra for the store, and 200M concurrent connections → ~1,000 stateful connection servers plus a session registry to route between them."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| User | id, phone, name, devices |
| Chat | chat_id, type (1:1 / group), members |
| Message | chat_id, seq_no, message_id (client-generated UUID), sender_id, content/ciphertext, media_url, created_at |
| Receipt | chat_id, user_id, last_delivered_seq, last_read_seq |
| Session | user_id → connection server id (registry) |

```mermaid
erDiagram
  USER {
    string id PK
    string phone
  }
  CHAT {
    string chat_id PK
    string type
  }
  MESSAGE {
    string message_id PK
    string chat_id FK
    string sender_id FK
    datetime created_at
  }
  RECEIPT {
    string chat_id FK
    string user_id FK
    int last_read_seq
  }
  SESSION {
    string user_id FK
    string conn_server_id
  }
  USER }o--o{ CHAT : "member of"
  CHAT ||--o{ MESSAGE : "contains (chat_id)"
  USER ||--o{ MESSAGE : "sends (sender_id)"
  CHAT ||--o{ RECEIPT : "tracks (chat_id)"
  USER ||--o{ SESSION : "has (user_id)"
```

## Step 5: APIs

Real-time over WebSocket, the rest REST.

```http
WS   /connect  (auth token)                             → persistent connection

# WebSocket frames (client → server)
send     {clientMsgId, chatId, content, mediaUrl?}
ack      {chatId, seqNo, type: delivered | read}

# WebSocket frames (server → client)
message  {chatId, seqNo, messageId, senderId, content}
sent     {clientMsgId, seqNo}          # server has persisted it, single tick
receipt  {chatId, userId, seqNo, type}

GET  /chats/{chatId}/messages?afterSeq=120&limit=50     → sync after reconnect
POST /media/upload-url   {contentType, size}            → {uploadUrl, mediaUrl}
```

> **Say:** "Every message carries a `clientMsgId`; on retry the same id → server does not store a duplicate (idempotency)."

## Step 6: High-level design — start naive, then let the numbers break it

Build the single-server strawman, then let the Step-3 numbers force each piece:

**v1 — strawman.** One server holding every WebSocket, an in-memory `user → connection` map, Postgres for history. Alice sends → server finds Bob in its map → delivers → writes to Postgres. Satisfies all four functional reqs; at small scale it's right. Now break it:

1. **200M conns need ~1,000 servers** → the in-memory map fails (Alice on server 1, Bob on server 7) → **session registry (Redis): `user_id → server_id` + presence** → any server routes directly to the right one.
2. **600K durable writes/sec** break Postgres → **Cassandra, partitioned by chat_id, clustered by seq_no** → history is one sequential read, writes scale horizontally.
3. **Offline delivery + group fan-out can't be sync** (sender can't wait on 1,000 pushes) → **Kafka partitioned by chat_id** between Message Service and fan-out/push workers — async, per-chat ordered, replayable.
4. **500 TB/day media** would choke chat servers → **S3 + CDN** via pre-signed URL; message carries only `mediaUrl`.

One more split: connection servers are **stateful** (a deploy drops 200M sockets) → real logic lives in a **stateless Message Service** deployable without a reconnect storm.

```mermaid
flowchart LR
  C1["Sender app"] --> LB["L4 Load Balancer"]
  C2["Receiver app"] --> LB
  LB --> WS["Connection Servers WebSocket"]
  WS --> MS["Message Service"]
  MS --> SEQ[("Redis seq counter per chat")]
  MS --> DB[("Cassandra messages by chat_id")]
  WS -- "session + presence TTL" --> SR[("Session Registry Redis")]
  MS --> SR
  MS -- "route to receiver server" --> WS
  MS --> K[["Kafka partitioned by chat_id"]]
  K --> GF["Group fan-out + Push workers"]
  GF --> PN["APNs / FCM"]
  C1 --> S3[("S3 + CDN media")]
```

Structural choice to defend: **durability from the DB, delivery best-effort on top.** Persist first, tick second, route after — routing can fail and nothing is lost; the client re-syncs.

**Flow:** Send → Message Service takes the chat's next `seq_no` from the Redis counter, inserts into Cassandra with `IF NOT EXISTS` on clientMsgId — *the durability point* — and only then returns the **sent tick** (Redis `INCR` for seq, not Cassandra LWT which is ~4 Paxos trips vs 600K/sec need). Online deliver → look up receiver in the registry, route straight to their Connection Server → device; its ack flows back as a delivered/read receipt. Offline → message is already safe in Cassandra, so a Kafka event → Push worker → FCM/APNs; on reconnect the client pulls everything after its last seq via `afterSeq`. Group → store one copy, emit one Kafka event (partitioned by chat_id for order); fan-out worker pushes online members, notifies offline.

**What lives where:** **Cassandra** = messages + receipts source of truth, partition `chat_id`, cluster `seq_no` — "latest N of a chat" is one sequential read, absorbs 600K writes/sec (Postgres = manual sharding); **Redis seq counter** = per-chat monotonic `seq_no` via `INCR` for ordering + gap detection — 600K/sec, DB LWT too slow; **Session Registry (Redis)** = `user_id → server_id` + presence, TTL 30–60s heartbeat-refreshed, ~200M keys — routing + presence on one key, no separate Presence Service; **Kafka (by chat_id)** = group fan-out + push buffer, per-chat order + replay; **S3 + CDN** = media bytes, message holds only `mediaUrl`, 500 TB/day off chat servers.

## Step 7: Main flow: sending a 1:1 message

```mermaid
sequenceDiagram
  participant A as Alice app
  participant WA as Conn Server 1
  participant MS as Message Service
  participant DB as Cassandra
  participant SR as Session Registry
  participant WB as Conn Server 7
  participant B as Bob app
  A->>WA: send clientMsgId m1, chat c9, hi
  WA->>MS: forward
  MS->>MS: seq = INCR chat c9 seq, now 121
  MS->>DB: INSERT c9, seq 121, m1 IF NOT EXISTS
  MS-->>WA: sent seq 121
  WA-->>A: single tick
  MS->>SR: where is Bob
  SR-->>MS: server 7
  MS->>WB: deliver c9 seq 121
  WB->>B: message
  B-->>WB: ack delivered 121
  WB->>MS: receipt delivered
  MS->>WA: receipt to Alice
  WA-->>A: double tick
```

Bob offline (not in registry) → message already safe in DB; Kafka event → Push worker → FCM/APNs. When online, `afterSeq` sync.

## Step 8: Data model & DB choice — pick the store from the access pattern

List the access patterns; the split between durable store and ephemeral state is obvious:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Messages + receipts | 600K writes/sec, read "latest N of a chat", by chat_id | **Cassandra** (PK chat_id+bucket, CK seq_no DESC) | time-ordered partition reads, linear write scale, no joins |
| Per-chat seq_no | 600K `INCR`/sec, monotonic per chat | **Redis** counter | in-memory atomic increment; DB LWT (~4 Paxos trips) is too slow |
| Session + presence | lookup/refresh on every connect + heartbeat, ~200M keys | **Redis** (TTL 30–60s) | ephemeral, fast, self-expiring; routing can't wait on disk |

```sql
-- Cassandra
messages(
  chat_id      PARTITION KEY,
  bucket       PARTITION KEY,   -- month, so one partition does not get too big
  seq_no       CLUSTERING DESC,
  message_id, sender_id, content, media_url, created_at
)
user_chats(user_id PARTITION KEY, last_activity CLUSTERING DESC, chat_id, unread_count)
chat_members(chat_id PARTITION KEY, user_id)
receipts(chat_id PARTITION KEY, user_id, last_delivered_seq, last_read_seq)
```

```text
Redis: session:{user_id} → {server_id, device}  TTL 60s, refreshed by heartbeat
Redis: seq:{chat_id}     → INCR counter
Redis: presence:{user_id} → last_seen  TTL 30s
```

The Cassandra layout follows the read pattern: partition by `chat_id` (bucketed by month so no partition grows unbounded), cluster by `seq_no DESC` → "latest N of this chat" is one sequential read, no joins. `user_chats` is a separate table because the chat-list query ("my conversations, newest first") has a different partition key.

**Why not one DB?** Durable history and ephemeral routing state have opposite needs. Messages = durable, time-ordered, 600K writes/sec — Cassandra's log-structured, partition-clustered design fits. Session/presence/seq counter = tiny, hot, constantly overwritten, worthless after a TTL — in Cassandra they'd waste durability on data we *want* to expire, and messages in Redis would risk losing the one thing we promised never to lose. So messages → durable store, fast-changing coordination state → Redis.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 How does a message go from one server to another?

**NFR:** delivery p99 < 200 ms, zero message loss.

Alice on server 1, Bob on server 7:
- **Registry + direct RPC (chosen):** Redis `bob → server 7` → direct gRPC. Fast, targeted.
- **Redis Pub/Sub:** each server subscribes to its users' channels (`user:bob`), publisher needs no server info. Fire-and-forget (subscriber down = lost) → persist to DB first.
- Server crash: reconnect to another server, registry updates, `afterSeq` sync.

> **Say:** "Routing is best-effort; durability comes from the DB. If push fails, the client pulls everything after its last seq on reconnect."

**Trade-off:** extra registry hop + stale-entry risk ↔ message goes only to the right server.

### 9.2 Ordering and exactly-once-like behavior

**NFR:** per-chat ordering + durability.

- Each chat has a **monotonic seq_no** (Redis `INCR seq:{chat_id}`, or a counter on the chat's owner shard). No global ordering needed.
- Do not trust client timestamps (clocks differ).
- **At-least-once + dedup:** server does `IF NOT EXISTS` on `clientMsgId`, receiver ignores duplicate `message_id` → looks exactly-once.
- Seq gap (122 after 120) → receiver fetches 121.

**Trade-off:** `INCR` + conditional insert per message ↔ simple ordering + gap detection.

### 9.3 Receipts, offline users and push

**NFR:** offline messages durable, receipts cheap (AP).

- **Sent (1 tick):** persisted in DB.
- **Delivered (2 ticks):** receiver device acks → `receipts.last_delivered_seq`.
- **Read (blue):** chat opened → `last_read_seq`. No per-message row, just "read up to seq", cheap.
- **Offline:** Kafka → Push worker → FCM/APNs. When online, unread chats from `user_chats` + `afterSeq` sync.
- **Multi-device:** registry has every device, deliver to all; each device keeps its own last seq.

**Trade-off:** no per-message receipt history ↔ ~1 row per user per chat.

### 9.4 Group chat fan-out, presence, media

**NFR:** group delivery latency + presence fan-out under control.

- **Group (max 1000):** store one copy (chat_id = group_id), **fan-out on write** delivery: Kafka worker (by chat_id → order) pushes to online members, notifies offline ones. 1 lakh+ channels: pull.
- Group read receipts: "read by 45 of 120", each member's last_read_seq.
- **Presence:** heartbeat 20–30 sec → `presence:{user}` TTL 30s. Push only to open chats, not the whole contact list (fan-out explosion).
- **Media:** pre-signed URL → S3, message has `mediaUrl` + thumbnail, download via CDN.
- **E2E:** Signal protocol, keys only on devices; server only stores/routes ciphertext.

**Trade-off:** 1000-member group = 1000 deliveries ↔ one copy in storage.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **WebSocket** | Bidirectional, low latency, one connection | **Long polling:** request per message. **SSE:** server → client only. Sacrifice: stateful servers, reconnect storms |
| **Session registry + direct routing** | Targeted delivery, presence lives here too | **Broadcast:** 1000x waste. **Pub/Sub only:** no durability. Sacrifice: stale entry → push fallback |
| **Cassandra by chat_id** | 600K writes/sec, history sorted in one partition | **Postgres:** hard to shard. **MongoDB:** works, wide-column more natural. Sacrifice: no joins, separate chat list table |
| **Per-chat seq_no via Redis INCR** | Ordering + gap detection, 600K/sec | **Client timestamps:** skew. **Global seq:** bottleneck. **LWT:** slow. Sacrifice: seq can repeat on failover |
| **At-least-once + clientMsgId dedup** | Never lost, duplicates hidden | **At-most-once:** loss. **True exactly-once:** expensive. Sacrifice: dedup logic on both sides |
| **Kafka (by chat_id) for fan-out + push** | 300K events/sec, per-chat order, replay | **SQS:** no ordering. **Sync fan-out:** slow sender ack. Sacrifice: Kafka ops |
| **S3 + CDN for media** | 500 TB/day off chat servers | **Media over WebSocket:** servers choke. Sacrifice: extra upload step |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Connection server crash | 2 lakh disconnects | Backoff + jitter reconnect, `afterSeq` sync |
| Reconnect storm | All clients at once | Jitter, gradual drain, LB conn limits |
| Stale session registry | Message to wrong server | "User not here" → treat as offline, send push |
| Cassandra node down | Writes on that partition | RF=3, QUORUM writes |
| Push provider slow | Notification late | Kafka retry; message safe in DB |
| Hot group (1000, very active) | Load on fan-out workers | Partition by chat_id, scale workers, batch delivery |

## Step 12: How to make it better (say this yourself at the end)

- **Multi-region:** home region, connect at nearest edge, async cross-region replication
- **Retention tiers:** delivered + 30-day-old messages to cold storage (or deleted from server in E2E mode)
- **Large channels** (1 lakh+): pull model + CDN-cached messages
- **Graceful drain** on deploys to avoid reconnect storms

## Step 13: Likely follow-up questions

- "Can a message get lost?" → persist to DB first, then sent tick; delivery fails → reconnect sync
- "Ordering?" → server assigns per-chat seq_no, client sorts by seq
- "3 devices?" → all three in registry, deliver to all, each keeps its last seq
- "Redis seq counter down?" → replica failover, or seq from Cassandra LWT / chat shard owner
- "Read receipt per message?" → no, only `last_read_seq` per user per chat
- "E2E groups?" → sender keys, an encrypted key per member; details out of scope
- **Senior signal:** on async replica failover some `INCR`s can be lost → same seq again. If `IF NOT EXISTS` on (chat_id, seq) fails, take a new seq, else overwrite.

## 2-minute recap

> Clients hold persistent WebSockets to ~1,000 stateful connection servers, and a Redis registry tracks which user is on which server so the Message Service can route between them. On send, the Message Service takes a per-chat seq_no, persists to Cassandra (partitioned by `chat_id`, clustered by `seq_no`, with clientMsgId dedup) — that write is the durability point — then returns the sent tick and routes to the receiver's server. The receiver's ack becomes delivered; opening the chat becomes read (we store only `last_read_seq`, not a row per message). If the receiver is offline the message is already safe, so a Kafka event drives an FCM/APNs push and the client re-syncs via `afterSeq` on reconnect. Groups store one copy and fan out on write. Presence is a heartbeat-refreshed TTL key. Media lives in S3 + CDN, and in E2E mode the server only ever sees ciphertext.

## Checklist

- [ ] I can ask the clarifying questions (group size, receipts, offline, media, scale)
- [ ] I can draw the HLD diagram (connection servers, registry, message service, Cassandra) in 5 min
- [ ] I can tell 2 options for routing from one server to another
- [ ] I can explain ordering and gap detection with per-chat seq_no
- [ ] I can explain at-least-once + clientMsgId dedup
- [ ] I can tell the sent / delivered / read and offline + push flow
- [ ] I can justify the Cassandra partition/clustering key
- [ ] I can say 3 trade-offs from the decision table without notes
