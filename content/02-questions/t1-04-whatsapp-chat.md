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

**Ek line me:** 1:1 aur group real-time messages, offline ho to baad me milein, sent/delivered/read ticks. Core challenge: **crores of open connections me sahi user tak message**, **sahi order**, aur **message kabhi na khoye**.

**Is question me interviewer kya check karta hai:** WebSocket connections, server-to-server routing, ordering, at-least-once + dedup, offline, group fan-out.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "1:1 aur group? Max group size?" | Dono, max 1000 | Group fan-out on write theek |
| "Delivery aur read receipts?" | Haan, sent/delivered/read | Receipts bhi messages ki tarah flow |
| "Offline user?" | Server store, online pe deliver + push | Storage + push service |
| "Server pe kab tak?" | Multi-device sync, ya deliver tak | Cassandra retention |
| "Media?" | Haan | S3 + CDN, message me sirf URL |
| "Scale?" | 500M DAU, 50B msgs/day | Lakhs conns/server, sharded storage |
| "Online/last seen?" | Haan | Heartbeat + Redis TTL |
| "E2E encryption?" | Sirf mention | Server ciphertext store, Signal protocol |

> **Bolo:** "1:1 + group, persistent WebSockets, at-least-once delivery, per-chat ordering, receipts, offline delivery, presence. E2E sirf mention."

## Step 2: Requirements

**Functional**
1. 1:1 aur group (max 1000) me real-time send/receive
2. Offline users ko online aane pe pending messages, beech me push notification
3. Sent / delivered / read ticks aur online / last seen
4. Media (image, video, document) bhejna

**Out of scope:** voice/video calls, status/stories, payments, E2E key exchange detail.

**Non-functional — priority order me** (decide karta hum kya chhodte hain):
1. **Durability** — jaise hi sender ko "sent" tick dikhe, message kabhi na khoye → tick se *pehle* DB me persist; delivery uske upar best-effort.
2. **Ordering** — *ek chat ke andar* sahi, global nahi → per-chat seq number kaafi, global-ordering cost bachti.
3. **Latency** — online-to-online p99 < 200 ms → persistent WebSockets + direct server-to-server routing, polling nahi.
4. **Availability** — 99.99%, partial failure me bhi connect + send.
5. **Scale** — 500M DAU, ~200M concurrent conns, 600K msgs/sec (peak 1.5M) → connection count stateful conn servers + routing layer force karta; message rate sharded write store force karta.

**CAP:** message write pe *per-chat* consistency — sent tick quorum write ke baad hi (durability + ordering bani rehti). Presence/last-seen/receipts AP (stale "last seen" chalegi) → saste, available path.

## Step 3: Estimation (sirf jo design badle)

Do numbers haavi hain — message write rate aur connection count:

- **600K writes/sec** (50B/day, peak ~1.5M) → relational primary bina painful sharding ke nahi le sakta → write-optimised, horizontally scalable store = Cassandra.
- **~200M concurrent conns**, ~100K–500K WebSockets/server → **~1,000 connection servers** → sender aur receiver ka server alag → session registry chahiye (kaun kis server pe).
- **~10 TB/day** text (50B × ~200 B, media chhod ke) → ek node bahar → sharded store.
- **~500 TB/day media** (5% × ~200 KB) → chat servers choke karega → S3 + CDN, message me sirf URL.
- **~300K events/sec** (peak ~750K) offline push + group fan-out → chat_id pe partitioned Kafka (per-chat ordered).

> **Bolo:** "Do numbers isko chalate: 600K msgs/sec + 10 TB/day → store ke liye Cassandra, aur 200M concurrent connections → ~1,000 stateful connection servers + un ke beech route karne ko session registry."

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

Real-time WebSocket pe, baaki REST.

```http
WS   /connect  (auth token)                             → persistent connection

# WebSocket frames (client → server)
send     {clientMsgId, chatId, content, mediaUrl?}
ack      {chatId, seqNo, type: delivered | read}

# WebSocket frames (server → client)
message  {chatId, seqNo, messageId, senderId, content}
sent     {clientMsgId, seqNo}          # server ne persist kar liya, single tick
receipt  {chatId, userId, seqNo, type}

GET  /chats/{chatId}/messages?afterSeq=120&limit=50     → sync after reconnect
POST /media/upload-url   {contentType, size}            → {uploadUrl, mediaUrl}
```

> **Bolo:** "Har message ke saath `clientMsgId`; retry pe same id → server duplicate store nahi karta (idempotency)."

## Step 6: High-level design — chhote se shuru karo, phir numbers use todein

Single-server strawman banao, phir Step 3 ke numbers har piece ko force karein:

**v1 — strawman.** Ek server jo har WebSocket rakhta, ek in-memory `user → connection` map, history ke liye Postgres. Alice bhejti → server map me Bob dhoondhta → deliver → Postgres me likhta. Chaaron functional reqs pure; chhote scale pe sahi. Ab todo:

1. **200M conns ko ~1,000 servers chahiye** → in-memory map fail (Alice server 1 pe, Bob server 7 pe) → **session registry (Redis): `user_id → server_id` + presence** → koi bhi server seedha sahi tak route kare.
2. **600K durable writes/sec** Postgres todte hain → **Cassandra, chat_id pe partitioned, seq_no pe clustered** → history ek sequential read, writes horizontally scale.
3. **Offline delivery + group fan-out sync nahi ho sakte** (sender 1,000 pushes ka wait nahi kar sakta) → Message Service aur fan-out/push workers ke beech **chat_id pe partitioned Kafka** — async, per-chat ordered, replayable.
4. **500 TB/day media** chat servers ko choke karega → **S3 + CDN** pre-signed URL se; message me sirf `mediaUrl`.

Ek aur split: connection servers **stateful** hain (ek deploy 200M sockets gira deta) → asli logic ek **stateless Message Service** me jo bina reconnect storm deploy ho.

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

Defend karne layak structural choice: **durability DB se, delivery uske upar best-effort.** Pehle persist, phir tick, phir route — routing fail ho tab bhi kuch nahi khota, client re-sync kar leta.

**Flow:** Send → Message Service Redis counter se chat ka agla `seq_no` leta, clientMsgId pe `IF NOT EXISTS` ke saath Cassandra me insert — *durability point* — aur tabhi **sent tick** (seq Redis `INCR` se, Cassandra LWT nahi jo ~4 Paxos trips vs 600K/sec need). Online deliver → registry me receiver dhoondho, seedha uske Connection Server ko route → device; uska ack delivered/read receipt banke wapas. Offline → message Cassandra me pehle se safe, to Kafka event → Push worker → FCM/APNs; reconnect pe client `afterSeq` se last seq ke baad sab pull karta. Group → ek copy store, ek Kafka event emit (order ke liye chat_id pe partitioned); fan-out worker online ko push, offline ko notify.

**Kya kahan rehta hai:** **Cassandra** = messages + receipts source of truth, partition `chat_id`, cluster `seq_no` — "chat ke latest N" ek sequential read, 600K writes/sec jhelta (Postgres = manual sharding); **Redis seq counter** = per-chat monotonic `seq_no` `INCR` se, ordering + gap detection — 600K/sec, DB LWT bahut slow; **Session Registry (Redis)** = `user_id → server_id` + presence, TTL 30–60s heartbeat-refreshed, ~200M keys — routing + presence ek key pe, alag Presence Service nahi; **Kafka (by chat_id)** = group fan-out + push buffer, per-chat order + replay; **S3 + CDN** = media bytes, message me sirf `mediaUrl`, 500 TB/day chat servers se door.

## Step 7: Main flow: 1:1 message bhejna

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

Bob offline (registry me nahi) → message DB me already safe; Kafka event → Push worker → FCM/APNs. Online aane pe `afterSeq` sync.

## Step 8: Data model & DB choice — store access pattern se chuno

Access patterns likho; durable store vs ephemeral state ka split saaf dikhta:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Messages + receipts | 600K writes/sec, "chat ke latest N" read, chat_id se | **Cassandra** (PK chat_id+bucket, CK seq_no DESC) | time-ordered partition reads, linear write scale, joins nahi |
| Per-chat seq_no | 600K `INCR`/sec, per chat monotonic | **Redis** counter | in-memory atomic increment; DB LWT (~4 Paxos trips) bahut slow |
| Session + presence | har connect + heartbeat pe lookup/refresh, ~200M keys | **Redis** (TTL 30–60s) | ephemeral, fast, self-expiring; routing disk ka wait nahi kar sakti |

```sql
-- Cassandra
messages(
  chat_id      PARTITION KEY,
  bucket       PARTITION KEY,   -- month, taaki ek partition bahut bada na ho
  seq_no       CLUSTERING DESC,
  message_id, sender_id, content, media_url, created_at
)
user_chats(user_id PARTITION KEY, last_activity CLUSTERING DESC, chat_id, unread_count)
chat_members(chat_id PARTITION KEY, user_id)
receipts(chat_id PARTITION KEY, user_id, last_delivered_seq, last_read_seq)
```

```text
Redis: session:{user_id} → {server_id, device}  TTL 60s, heartbeat se refresh
Redis: seq:{chat_id}     → INCR counter
Redis: presence:{user_id} → last_seen  TTL 30s
```

Cassandra layout read pattern se chalta: `chat_id` pe partition (month se bucketed taaki koi partition unbounded na badhe), `seq_no DESC` pe clustering → "is chat ke latest N" ek sequential read, bina joins. `user_chats` alag table kyunki chat-list query ("meri conversations, newest first") ka partition key alag hai.

**Ek DB me kyun nahi?** Durable history aur ephemeral routing state ki needs ulti. Messages = durable, time-ordered, 600K writes/sec — Cassandra ka log-structured, partition-clustered design fit. Session/presence/seq counter = chhote, hot, lagataar overwrite, TTL ke baad bekaar — Cassandra me daalna us data pe durability waste jise *expire karna chahte*, aur messages Redis me daalna wahi ek cheez khone ka risk jise kabhi na khone ka waada kiya. To messages → durable store, tezi se badalti coordination state → Redis.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Message ek server se doosre server tak kaise jaata hai?

**NFR:** delivery p99 < 200 ms, zero message loss.

Alice server 1 pe, Bob server 7 pe:
- **Registry + direct RPC (chosen):** Redis `bob → server 7` → seedha gRPC. Fast, targeted.
- **Redis Pub/Sub:** server apne users ke channels (`user:bob`) subscribe kare, publisher ko server pata nahi chahiye. Fire-and-forget (subscriber down = lost) → DB persist pehle.
- Server crash: reconnect doosre server pe, registry update, `afterSeq` sync.

> **Bolo:** "Routing best-effort hai, durability DB se. Push fail ho to client reconnect pe last seq ke baad pull kar leta hai."

**Trade-off:** registry ka extra hop + stale entry risk ↔ message sirf sahi server pe.

### 9.2 Ordering aur exactly-once jaisa behavior

**NFR:** per-chat ordering + durability.

- Har chat ka **monotonic seq_no** (Redis `INCR seq:{chat_id}`, ya chat owner shard pe counter). Global ordering nahi chahiye.
- Client timestamps pe bharosa nahi (clocks alag).
- **At-least-once + dedup:** server `clientMsgId` pe `IF NOT EXISTS`, receiver `message_id` se duplicate ignore → exactly-once jaisa dikhta hai.
- Seq gap (120 ke baad 122) → receiver 121 fetch kare.

**Trade-off:** har message pe `INCR` + conditional insert ↔ simple ordering + gap detection.

### 9.3 Receipts, offline users aur push

**NFR:** offline message durable, receipts cheap (AP).

- **Sent (1 tick):** DB me persist.
- **Delivered (2 ticks):** receiver device ack → `receipts.last_delivered_seq`.
- **Read (blue):** chat kholi → `last_read_seq`. Per-message row nahi, sirf "is seq tak", cheap.
- **Offline:** Kafka → Push worker → FCM/APNs. Online pe `user_chats` se unread chats + `afterSeq` sync.
- **Multi-device:** registry me har device, sabko deliver; har device apna last seq.

**Trade-off:** per-message receipt history nahi ↔ ~1 row per user per chat.

### 9.4 Group chat fan-out, presence, media

**NFR:** group delivery latency + presence fan-out control me.

- **Group (max 1000):** ek copy store (chat_id = group_id), **fan-out on write** delivery: Kafka worker (by chat_id → order) online members ko push, offline ko notification. 1 lakh+ channels: pull.
- Group read receipts: "read by 45 of 120", har member ka last_read_seq.
- **Presence:** heartbeat 20–30 sec → `presence:{user}` TTL 30s. Push sirf open chats ko, poori contact list ko nahi (fan-out explosion).
- **Media:** pre-signed URL → S3, message me `mediaUrl` + thumbnail, CDN download.
- **E2E:** Signal protocol, keys sirf devices pe; server sirf ciphertext store/route.

**Trade-off:** 1000-member group = 1000 deliveries ↔ storage me ek copy.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **WebSocket** | Bidirectional, low latency, ek connection | **Long polling:** request per message. **SSE:** sirf server → client. Sacrifice: stateful servers, reconnect storms |
| **Session registry + direct routing** | Targeted delivery, presence bhi yahin | **Broadcast:** 1000x waste. **Pub/Sub only:** no durability. Sacrifice: stale entry → push fallback |
| **Cassandra by chat_id** | 600K writes/sec, history ek partition me sorted | **Postgres:** sharding mushkil. **MongoDB:** chalega, wide-column natural. Sacrifice: no joins, chat list alag table |
| **Per-chat seq_no via Redis INCR** | Ordering + gap detection, 600K/sec | **Client timestamps:** skew. **Global seq:** bottleneck. **LWT:** slow. Sacrifice: failover pe seq repeat |
| **At-least-once + clientMsgId dedup** | Kabhi nahi khota, duplicates hidden | **At-most-once:** loss. **True exactly-once:** mehenga. Sacrifice: dono side dedup logic |
| **Kafka (by chat_id) for fan-out + push** | 300K events/sec, per-chat order, replay | **SQS:** ordering nahi. **Sync fan-out:** sender ack slow. Sacrifice: Kafka ops |
| **S3 + CDN for media** | 500 TB/day chat servers pe nahi | **Media over WebSocket:** servers choke. Sacrifice: extra upload step |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Connection server crash | 2 lakh disconnects | Backoff + jitter reconnect, `afterSeq` sync |
| Reconnect storm | Saare clients ek saath | Jitter, gradual drain, LB conn limits |
| Session registry stale | Galat server pe message | "User not here" → offline treat, push bhejo |
| Cassandra node down | Us partition ke writes | RF=3, QUORUM writes |
| Push provider slow | Notification late | Kafka retry; message DB me safe |
| Hot group (1000, bahut active) | Fan-out workers pe load | Partition by chat_id, workers scale, batch delivery |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Multi-region:** home region, nearest edge connection, async cross-region replicate
- **Retention tiers:** delivered + 30 din purane cold storage me (ya E2E mode me server se delete)
- **Large channels** (1 lakh+): pull model + CDN cached messages
- **Graceful drain** deploys, reconnect storm se bachne ke liye

## Step 13: Interviewer ke likely follow-up sawal

- "Message khoyega?" → pehle DB persist, phir sent tick; delivery fail → reconnect sync
- "Ordering?" → server per-chat seq_no, client sort by seq
- "3 devices?" → registry me teeno, sabko deliver, har device ka last seq
- "Redis seq counter down?" → replica failover, ya Cassandra LWT / chat shard owner se seq
- "Har message ka read receipt?" → nahi, sirf `last_read_seq` per user per chat
- "E2E group?" → sender keys, har member ke liye encrypted key; detail out of scope
- **Senior signal:** async replica failover pe kuch `INCR` kho sakte → same seq dobara. (chat_id, seq) pe `IF NOT EXISTS` fail → naya seq lo, warna overwrite.

## 2-minute recap (interview se pehle ye padho)

> Clients persistent WebSockets rakhte ~1,000 stateful connection servers se, aur ek Redis registry track karta ki kaun kis server pe hai taaki Message Service un ke beech route kar sake. Send pe Message Service per-chat seq_no leta, Cassandra me persist karta (`chat_id` pe partition, `seq_no` pe clustered, clientMsgId dedup ke saath) — wahi write durability point hai — phir sent tick deta aur receiver ke server ko route karta. Receiver ka ack delivered banta; chat kholna read banta (hum sirf `last_read_seq` rakhte, per message row nahi). Receiver offline ho to message pehle se safe, isliye ek Kafka event FCM/APNs push chalata aur client reconnect pe `afterSeq` se re-sync karta. Groups ek copy store karke fan-out on write karte. Presence ek heartbeat-refreshed TTL key hai. Media S3 + CDN me, aur E2E mode me server sirf ciphertext dekhta.

## Checklist

- [ ] Clarifying sawal (group size, receipts, offline, media, scale) pooch sakta hoon
- [ ] HLD diagram (connection servers, registry, message service, Cassandra) 5 min me bana sakta hoon
- [ ] Ek server se doosre server tak routing ke 2 options bata sakta hoon
- [ ] Per-chat seq_no se ordering aur gap detection samjha sakta hoon
- [ ] At-least-once + clientMsgId dedup explain kar sakta hoon
- [ ] Sent / delivered / read aur offline + push flow bata sakta hoon
- [ ] Cassandra ka partition/clustering key justify kar sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
