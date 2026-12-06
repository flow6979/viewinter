---
title: Design Discord / Slack
order: 25
tier: 2
time: 25
patterns: [WebSocket gateway, Fan-out, Pub/sub, Wide-column storage, Snowflake IDs, Lazy presence]
topics: [08-real-time-communication, 18-fan-out, 07-message-queues-kafka, 04-sharding-consistent-hashing, 17-unique-id-generation, 02-sql-vs-nosql, 14-search-indexing, 11-rate-limiting]
askedAt: [Discord, Slack, Microsoft, Atlassian, Amazon, Meta]
---

# Design Discord / Slack

**In one line:** users live inside guilds (servers), each guild has channels, and a message posted in a channel must appear in real time for everyone online in it — a channel that can have 100K+ members — while years of history still load fast on scroll-back. The crux is fan-out: one message can need 100K live pushes, so the cost is driven by *audience size*, not message rate.

**What the interviewer is really testing:** do you see why this is *not* WhatsApp — shared channels instead of per-user inboxes change everything. Can you design the stateful WebSocket gateway tier, per-channel fan-out that stores a message once and pushes only to online members, time-bucketed ScyllaDB partitions for cheap history, unread/mention badges without a write per member, and presence that doesn't explode into N² events.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Servers, text channels, DMs, mentions? Voice/video?" | Text is core, voice high level | Separate SFU path for voice |
| "Max members per server / channel?" | Some servers 1M+, 100K+ online in a channel | No per-user inbox, per-channel fan-out |
| "How old should history go?" | Forever, scroll back | Time-bucketed partitions, cheap cold data |
| "How strict is ordering?" | Ordered within a channel | Snowflake ID, sorted in channel |
| "Unread and @mentions?" | Yes, badge needed | Read state per user per channel |
| "Show everyone's presence?" | Only the visible member list | Lazy presence, no broadcast |
| "Search, permissions/roles?" | Yes | Elasticsearch, role bitmask |

> **Say:** "WhatsApp has small groups and a per-user inbox. Here channels are huge and history is shared, so I store a message once and live-push only to online users."

## Step 2: Requirements

**Functional**
1. Send a message in a channel; everyone with permission sees it in real time
2. Scroll channel history (pagination, including old)
3. Unread / @mention badges + presence of visible members
4. Search within your servers (only visible channels)

**Out of scope:** voice/video internals (SFU high level), DMs, threads, bots, file upload, moderation ML.

**Non-functional (in priority order)**
1. **Durability:** an acked message is never lost
2. **Latency:** p99 < 300ms to online members
3. **Availability:** 99.99% send/receive, history read-heavy
4. **Scale:** ~100M MAU, ~10M concurrent WebSockets, ~60K msgs/sec avg (peak ~180K)
5. **Ordering:** only within a channel

**CAP choice:** **AP** + per-channel ordering. A late message during a partition is fine, a failed send is not. Strong consistency only for Postgres metadata (roles, membership).

## Step 3: Estimation (only what changes the design)

Each number here points at a different part of the design — connections, storage, and the fan-out multiplier.

- **Connections, not requests, size the edge.** ~10M concurrent WebSockets at ~100K per gateway box means **~100+ gateway servers**, and because a WebSocket is a long-lived, stateful connection, those gateways are **sticky and stateful** — a very different edge tier from a stateless REST fleet.
- **The write volume rules out a single SQL DB.** ~5B messages/day is **~60K writes/sec (peak ~3x)**, which no single relational primary survives — this forces a horizontally-scaling wide-column store like **Cassandra/ScyllaDB**.
- **History grows without bound, so plan a cold tier.** 5B × ~1KB ≈ **5TB/day**, reaching petabytes over years, so old data has to age into a cheap cold tier while recent messages stay hot.
- **Fan-out, not message rate, is the real cost.** One message in a 100K-member channel is 100K live pushes; even at a modest 1 msg/sec that's **100K pushes/sec from one channel**. The number that hurts is a single **hot guild**, because its cost scales with member count on potentially one process.

> **Say:** "Writes want a wide-column store, but the hard part is fan-out: in big channels the cost is set by member count, not message count."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Guild (server) | id, name, owner_id, member_count |
| Channel | id, guild_id, type (`TEXT`, `VOICE`), name, permission_overwrites |
| Member | guild_id, user_id, role_ids, joined_at |
| Role | id, guild_id, permissions (bitmask), position |
| Message | channel_id, bucket, message_id (Snowflake), author_id, content, mentions, attachments |
| ReadState | user_id, channel_id, last_read_message_id, mention_count |

```mermaid
erDiagram
  GUILD ||--o{ CHANNEL : contains
  GUILD ||--o{ MEMBER : has
  GUILD ||--o{ ROLE : defines
  USER ||--o{ MEMBER : "joins as"
  CHANNEL ||--o{ MESSAGE : holds
  USER ||--o{ MESSAGE : authors
  USER ||--o{ READSTATE : tracks
  CHANNEL ||--o{ READSTATE : "tracked in"
```

## Step 5: APIs

```http
POST /guilds/{guildId}/channels            {name, type}            → {channelId}
POST /channels/{channelId}/messages        {content, nonce}        → {messageId}
GET  /channels/{channelId}/messages?before=<msgId>&limit=50        → [messages]
POST /channels/{channelId}/ack             {messageId}             → 204
GET  /search?guild=1&q=deploy&author=7                             → [messages]
WS   wss://gateway.app/?v=10   events: MESSAGE_CREATE, TYPING_START, PRESENCE_UPDATE
     client → GUILD_SUBSCRIBE {guildId, channelIds, memberListRange}
```

> **Say:** "Send via REST (simple auth, rate limit), receive via WebSocket. The client `nonce` prevents duplicates on retry."

## Step 6: High-level design

Start with the one-server chat app, then let scale and fan-out break it.

**v1 — the strawman.** An API writes messages to Postgres, and a single WebSocket server pushes them to connected clients. For a small Slack workspace this genuinely works. It breaks on four fronts:

1. **10M connections can't live on one server.** You need ~100 stateful gateways — and now the hard question is routing: when a message lands, which gateways hold the recipients? → Introduce a **Guild Service sharded by `guild_id`**: each shard owns one guild's live state (who's online, who's viewing what) and does the routing, so a message goes to exactly the gateways that need it.
2. **60K writes/sec and petabytes of history crush Postgres.** → Store messages in **ScyllaDB**, keyed to give bounded partitions and fast range scans.
3. **A 100K-member channel can't get a copy per member.** Fan-out-on-write (WhatsApp's model) would mean 100K stored copies per message. → **Store the message once** and live-push only to online, subscribed sessions; offline users pull history later.
4. **Search and side effects need their own pipeline.** → After the write, publish to **Kafka**, feeding an **Elasticsearch** indexer and the **Read State Service** (unread/mentions) as independent consumers with replay.

That reasoning produces this architecture:

```mermaid
flowchart LR
  C["Client app"] --> LB["Load Balancer"]
  LB --> API["API Service (REST)"]
  LB --> GW["Gateway Servers (WebSocket)"]
  API --> MS["Message Service"]
  MS --> DB[("ScyllaDB messages")]
  MS -- "RPC routed by guild_id hash" --> GS["Guild Service (sharded by guild_id)"]
  GS --> GW
  API --> PG[("Postgres guilds, roles, members")]
  GW --> PR["Presence Service (Redis)"]
  MS --> K[["Kafka"]]
  K --> ES[("Elasticsearch search")]
  K --> RS["Read State Service"]
  C --> SFU["Voice SFU (WebRTC)"]
```

**Why each component exists:**
- **Gateways:** hold the WebSocket connections and each user's subscriptions, and nothing else — keeping all other logic off the stateful tier so it can be scaled and restarted independently.
- **Message Service:** the write path's brain — it checks permissions, mints a Snowflake ID, writes to ScyllaDB, then RPCs the owning Guild Service.
- **Guild Service (sharded by `guild_id`):** keeps each guild's live state (online sessions, who's viewing which channel) in a single process and does the routing there. Broadcasting every message to every gateway would be 60K msgs/sec × 100+ gateways of pure waste; instead the owner is found by consistent hashing and contacted by direct RPC, so no pub/sub hop is needed.
- **ScyllaDB:** handles 60K writes/sec (peak 180K) and 5TB/day; Postgres here would mean constant manual sharding pain.
- **Postgres:** holds guilds, roles and members — the relational, strongly-consistent metadata where correctness beats throughput.
- **Presence (Redis):** 10M clients heart-beating every ~40s is ~250K writes/sec of purely ephemeral data, which belongs in an in-memory store with TTL, not a durable DB.
- **Kafka → ES / Read State:** at ~180K/sec it feeds **two consumer groups** (the search indexer and the mentions/read-state service) off one stream, with **replay** to rebuild the search index — neither of which SQS offers. The Message Service produces to it after the Scylla write (with retry, or via CDC).
- **Elasticsearch:** full-text search over petabytes of messages, which ScyllaDB can't do.
- **Voice SFU:** keeps media on an entirely separate path from the message plane.

**Flow (how it moves):**
1. **Connect:** Client → **Load Balancer** → a **Gateway Server** (WebSocket) opens; the connection is stateful and holds the user's subscriptions. The gateway writes the session + heartbeat to **Presence (Redis)**.
2. **Send (write):** REST send → **API Service** → **Message Service**: permission check (role/member from Postgres), mint a **Snowflake ID**, then write the message to **ScyllaDB** (source of truth).
3. **Fan-out (real-time):** the Message Service finds the owner **Guild Service** shard via consistent hashing on `guild_id` and makes a direct RPC; the Guild Service pushes to the relevant **Gateway Servers** for that guild, which deliver to subscribers. (No gateway hears everything.)
4. **Async (events):** after the Scylla write the Message Service produces to **Kafka** (retry, or CDC). Two consumer groups: the **Elasticsearch indexer** (search) and the **Read State Service** (unread/mentions).
5. **Read (history/search):** channel scroll → messages from ScyllaDB; a search query → Elasticsearch.

**What lives where:**
- **ScyllaDB (messages):** message-history source of truth, 60K+ writes/sec, 5TB/day.
- **Postgres:** guilds, roles, members — relational, strongly consistent.
- **Presence (Redis):** online sessions + heartbeats, ephemeral TTL data (~250K writes/sec).
- **Kafka:** post-write event stream, 2 consumer groups + replay for reindex (~180K/sec).
- **Elasticsearch:** full-text search index over PB-scale messages.
- **Read State Service:** per-user unread counts + mentions.

## Step 7: Main flow: sending a message in a channel

```mermaid
sequenceDiagram
  participant U as Sender
  participant A as API Service
  participant M as Message Service
  participant DB as ScyllaDB
  participant G as Guild Service
  participant W as Gateway Servers
  participant R as Receivers
  U->>A: POST message, nonce n1
  A->>M: check permission SEND_MESSAGES
  M->>DB: INSERT channel 42, bucket, snowflake id
  DB-->>M: OK
  M-->>U: 200 messageId
  M->>G: RPC MESSAGE_CREATE to owner of guild 9
  G->>G: find online sessions who can view channel 42
  G->>W: batch send per gateway server
  W->>R: WebSocket push MESSAGE_CREATE
```

The Guild Service sends **one batch** per gateway (with all its receivers): ~100 calls, not 100K.

## Step 8: Data model & DB choice

Two very different access patterns live here — a message firehose read as channel ranges, and small relational metadata read by key — so they get two different stores.

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Messages | 60K+ writes/sec, read as a channel's recent range | **ScyllaDB** (PK `(channel_id, bucket)`, CK `message_id DESC`) | wide-column write scale, bounded partition, fast range scan |
| Read states | per-user per-channel point read/write | **ScyllaDB** (PK `(user_id, channel_id)`) | same firehose scale, simple key |
| Guilds, channels, members, roles | relational, strongly consistent, moderate reads | **Postgres** | joins + ACID for membership/permissions |
| Presence | ephemeral heartbeats, TTL | **Redis** | ~250K writes/sec in-memory, auto-expire |

```sql
-- ScyllaDB / Cassandra
messages(
  channel_id bigint, bucket int, message_id bigint,
  author_id bigint, content text, mentions list<bigint>, attachments text,
  PRIMARY KEY ((channel_id, bucket), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);
-- bucket = message_id timestamp / 10 days

read_states(user_id bigint, channel_id bigint, last_read_id bigint, mention_count int,
  PRIMARY KEY (user_id, channel_id));
```

```sql
-- Postgres
guilds(id PK, name, owner_id)
channels(id PK, guild_id, type, name, position)
members(guild_id, user_id, role_ids[], PRIMARY KEY(guild_id, user_id))
roles(id PK, guild_id, permissions BIGINT, position)
```

- **Snowflake ID** (41-bit time + worker + sequence): unique and time-sortable at once, so the sort key doubles as creation order and we need no separate `created_at` index.
- **Time bucket:** without it, a busy channel's single partition grows to gigabytes and slows down; bucketing by (say) 10 days keeps every partition bounded and quick to scan.
- **History scroll:** read `message_id < before LIMIT 50` from the latest bucket, and when it empties, step to the previous bucket.

**Why not just one Postgres for everything?** Messages are a 60K+ writes/sec, petabyte-scale firehose read only as "a channel's recent messages, newest first" — ScyllaDB's wide-column model gives that linear write scaling and bounded range scans, where Postgres would need endless manual sharding. But membership, roles and permissions are small, deeply relational, and must be strongly consistent (you cannot show a message to someone who was just removed), so they stay in Postgres where joins and ACID are natural. Presence is a third shape entirely — high-rate, disposable heartbeats — so it lives in Redis with TTL, never touching durable storage.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 How is this different from WhatsApp? How does fan-out work?
**NFR:** p99 < 300ms even in 100K-member channels.

WhatsApp groups are small (~1K), so it can afford **fan-out on write** — drop a copy of each message into every member's inbox. Discord can't: 100K+ copies per message would be a storage and write explosion. So the model flips to **store once** (a single row in ScyllaDB) and **fan-out on read for the live case** — push the message only to sessions that are both online and subscribed to that channel. Anyone offline simply **pulls history** with `before/after` when they come back, so we never pay to deliver to absent users. Ordering stays simple because every message for a guild flows through the one Guild process selected by hashing `guild_id`.

> **Say:** "Fan-out on write for small groups; for big channels, store once and push only to online sessions. Offline users pull."

**Trade-off:** offline users get no pushed inbox and must fetch, but storage drops from N copies to 1.

### 9.2 Hot guilds (a server with 1M members)
**NFR:** hold latency and availability even under one hot guild's load.

The failure here is that a single Guild process has to push one message to a million recipients — too much for one box. The fix is a **relay layer**: the Guild process pushes to 10–20 relays, each of which fans out to a slice of the gateways, turning a flat 1M fan-out into a shallow tree. On top of that we shed work that nobody is looking at: **lazy guilds** mean a client subscribes only to the visible member range (`memberListRange 0-99`) rather than all million, and **typing and presence are throttled or turned off** in big guilds because those are the chattiest, least essential events. Finally, **slow mode** (e.g. 1 message / 10 sec per user) plus rate limits cap how fast the hot channel can even generate fan-out.

```mermaid
flowchart TD
  M["Message in hot guild"] --> GP["Guild process"]
  GP --> R1["Relay 1"]
  GP --> R2["Relay 2"]
  GP --> R3["Relay N"]
  R1 --> G1["Gateways 1-10"]
  R2 --> G2["Gateways 11-20"]
  R3 --> G3["Gateways ..."]
```

**Trade-off:** an extra hop (a little latency), fewer typing/presence features in big guilds.

### 9.3 Unread counts and mentions
**NFR:** show badges without doing a write per member on every message.

A naive unread counter would increment a row for every member of every channel on every message — fatal at this scale. The trick is to **derive unread instead of storing it**: a channel is unread for you if its `last_message_id > read_state.last_read_id`, which is a cheap comparison needing no per-message write. Mentions are the exception that genuinely needs a counter, so `@user` goes to the Read State Service (a Kafka consumer) which does `mention_count++` for just that one user; `@everyone` in a big server is capped or computed on the client rather than fanning out a counter write to everyone. When you open a channel, a single `POST /ack` sets `last_read_id` and resets `mention_count = 0`, and those acks are batched/debounced.

**Trade-off:** the mention badge is async, so it can lag by a few seconds.

### 9.4 Presence at scale
**NFR:** presence must not blow up into N² events.

The naive design is quadratic: one user coming online in a 1M-member guild would notify all 1M members, and with everyone's status changing constantly that's N² updates. **Lazy presence** breaks it — a status change is sent only to the people currently subscribed to that user's visible range (the member list you can actually see), and everyone else's status is resolved on demand when they scroll it into view. Liveness itself is tracked by a ~40-second heartbeat written to `presence:{userId}` in Redis with a TTL, so a missed heartbeat naturally expires the key and marks the user offline after a short grace period.

**Trade-off:** status for members who are off-screen isn't live — it's fetched when needed.

### 9.5 Permissions, voice, search (short)
**NFR:** only permitted people ever receive a message, plus FR4 (search).

**Permissions** are a 64-bit bitmask per role (VIEW_CHANNEL, SEND_MESSAGES, …); a user's effective permission is the OR of their roles, then adjusted by per-channel overwrites (explicit deny/allow). This is cached in the Guild Service and checked right at fan-out, so a user who can't view a channel never gets its messages pushed. **Voice** runs on a separate plane: WebRTC to the nearest **SFU**, which just forwards each participant's stream to the others without mixing (cheap CPU) — signalling rides the gateway, but media goes over UDP straight to the SFU. **Search** is fed by the Kafka indexer into Elasticsearch (sharded by `guild_id`), with the permission filter applied at query time so results never leak channels you can't see.

**Trade-off:** the search index lags real time by a few seconds.

## Step 10: Decision table (what we chose, why, what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **ScyllaDB, `(channel_id, bucket)`** | 60K writes/sec, bounded, fast range scan | **Postgres:** manual sharding. **channel_id only:** unbounded. Sacrifice: no joins/txns |
| **Store once, push to online** | Saves storage + writes | **Per-user inbox:** 100K copies. Sacrifice: offline pulls |
| **Guild-sharded Guild Service, direct RPC** | State in one place, simple ordering | **All gateways hear all:** waste. **Pub/sub:** extra hop. Sacrifice: hot guild → relay tree |
| **Kafka for search + mentions** | 180K/sec, 2 consumers, replay | **SQS:** no replay. **Sync:** latency. Sacrifice: Kafka ops |
| **Redis for presence** | 250K heartbeats/sec, TTL offline | **Postgres/Scylla:** durable waste. Sacrifice: rebuild after restart |
| **Snowflake IDs** | Time-sortable, coordination-free | **UUID:** not sortable. **Auto-increment:** not distributed. Sacrifice: clock skew |
| **Lazy presence + member list ranges** | Events only to viewers | **Broadcast:** N² events. Sacrifice: off-screen stale |
| **REST send, WebSocket receive** | Simple auth, rate limit, retry | **All over WebSocket:** heavy gateway. Sacrifice: a little send latency |
| **SFU for voice** | No mixing, cheap CPU | **MCU:** costly. **P2P:** bandwidth runs out at 5+. Sacrifice: client download |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Gateway crash | 100K disconnect | Jittered backoff, `RESUME` with last sequence → replay |
| Guild process down | Live events stop | Restart elsewhere, state from Postgres/cache; clients fetch history |
| ScyllaDB hot partition | Busy channel slow | Time buckets, read cache for latest messages, request coalescing |
| Thundering herd after outage | Everyone reconnects at once | Jittered backoff, gateway connection rate limit |
| Spam / raid | Flood | Rate limits, slow mode, new-account limits |

## Step 12: How to make it better (say this yourself at the end)

> "If I had more time, I would improve these:"
- A **data services layer** in front of ScyllaDB: coalesce parallel reads of one channel (what Discord did)
- Old buckets to cold storage (S3 + Parquet), latest in ScyllaDB
- Multi-region gateways, nearest region
- ML spam/abuse moderation from Kafka

## Step 13: Likely follow-up questions

- "What did an offline user miss?" → `last_read_id` vs channel's latest id, then fetch history
- "How is ordering handled?" → Snowflake ID, channel goes through one guild process, client sorts by ID
- "Events lost on a gateway crash?" → `RESUME` with sequence, short buffer replay, else fetch history
- "@everyone with 1M members?" → no per-member counter, client computes, restricted in big servers
- "How does voice scale?" → regional SFU nodes, one voice channel on one SFU
- **Senior signal:** the real bottleneck is **hot guild fan-out** (1 msg × 100K online, on one process) + the **reconnect storm of 10M clients** after an outage. Plan: relay tree, lazy member lists, typing/presence off, jittered backoff + gateway connection rate limit.

## 2-minute recap (read this before the interview)

> Store once in ScyllaDB (`(channel_id, bucket)`, Snowflake). Send REST, receive WebSocket. Message Service → Guild Service (by guild_id) → gateway batches. Hot guilds: relay tree, lazy lists. Unread = id compare, mentions via Kafka. Presence lazy. Search ES. Voice SFU.

## Checklist

- [ ] I can explain the fan-out difference between Discord and WhatsApp
- [ ] I can explain why the ScyllaDB partition key is `(channel_id, bucket)` and why Snowflake IDs
- [ ] I can draw the gateway → Guild Service → gateway batch fan-out flow
- [ ] I can explain the relay tree and lazy member list for hot guilds
- [ ] I can explain the logic for unread counts and mention badges
- [ ] I can explain why lazy presence is needed
- [ ] I can explain RESUME and the reconnect strategy on a gateway crash
- [ ] I can tell the SFU vs MCU vs P2P trade-off for voice
