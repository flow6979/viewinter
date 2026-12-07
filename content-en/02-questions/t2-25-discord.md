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

**In one line:** users live in guilds (servers) with channels; a message in a channel must appear in real time for everyone online — a channel can have 100K+ members — while years of history still load fast on scroll-back. The crux is fan-out: one message can need 100K live pushes, so cost is driven by *audience size*, not message rate.

**What's being tested:** seeing why this is *not* WhatsApp — shared channels, not per-user inboxes. Can you design the stateful WebSocket gateway tier, per-channel fan-out that stores once and pushes only to online members, time-bucketed ScyllaDB partitions for cheap history, unread/mention badges without a per-member write, and presence that doesn't explode into N² events.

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

- **Connections, not requests, size the edge.** ~10M concurrent WebSockets at ~100K/box = **~100+ gateway servers**, and a WebSocket is long-lived → gateways are **sticky and stateful**, unlike a stateless REST fleet.
- **Write volume rules out one SQL DB.** ~5B msgs/day = **~60K writes/sec (peak ~3x)** → no single relational primary survives → wide-column store (**Cassandra/ScyllaDB**).
- **History grows unbounded → plan a cold tier.** 5B × ~1KB ≈ **5TB/day**, petabytes over years → old data ages to a cheap cold tier, recent stays hot.
- **Fan-out, not message rate, is the real cost.** 100K-member channel = 100K pushes per message; even 1 msg/sec = **100K pushes/sec from one channel**. The pain is a single **hot guild** — cost scales with member count on potentially one process.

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
  USER {
    string id PK
    string name
  }
  GUILD {
    string id PK
    string owner_id FK
    string name
  }
  CHANNEL {
    string id PK
    string guild_id FK
    string type
  }
  MEMBER {
    string guild_id FK
    string user_id FK
    datetime joined_at
  }
  ROLE {
    string id PK
    string guild_id FK
    string permissions
  }
  MESSAGE {
    string message_id PK
    string channel_id FK
    string author_id FK
    text content
  }
  READSTATE {
    string user_id FK
    string channel_id FK
    string last_read_message_id
  }
  GUILD ||--o{ CHANNEL : "contains (guild_id)"
  GUILD ||--o{ MEMBER : "has (guild_id)"
  GUILD ||--o{ ROLE : "defines (guild_id)"
  USER ||--o{ MEMBER : "joins as (user_id)"
  CHANNEL ||--o{ MESSAGE : "holds (channel_id)"
  USER ||--o{ MESSAGE : "authors (author_id)"
  USER ||--o{ READSTATE : "tracks (user_id)"
  CHANNEL ||--o{ READSTATE : "tracked in (channel_id)"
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

Start simple, then let scale and fan-out break it:

- **v1:** API writes messages to Postgres; one WebSocket server pushes to connected clients. Works for a small Slack workspace. Breaks on four fronts:
- **10M connections can't live on one server** → ~100 stateful gateways, and routing becomes the hard question → **Guild Service sharded by `guild_id`**: each shard owns one guild's live state (who's online, viewing what) + routes so a message hits exactly the gateways that need it.
- **60K writes/sec + petabytes crush Postgres** → messages in **ScyllaDB**, keyed for bounded partitions + fast range scans.
- **100K-member channel can't get a copy per member** (fan-out-on-write = 100K copies) → **store once**, live-push only to online subscribed sessions; offline users pull history.
- **Search + side effects need their own pipeline** → after the write, publish to **Kafka** feeding an **Elasticsearch** indexer and the **Read State Service** as independent consumers with replay.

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

**Design notes:** **Gateways hold only connections + subscriptions** (all logic off the stateful tier → scale/restart independently). **Guild Service keeps live state in one process** and routes via direct RPC — broadcasting every message to every gateway would be 60K/sec × 100+ gateways of waste; the owner is found by consistent hashing on `guild_id`, no pub/sub hop. **Kafka** (not SQS) feeds **2 consumer groups** (search indexer, read-state) + **replay** to rebuild the search index.

**Flow:** Client → **Load Balancer** → a **Gateway Server** opens a stateful WebSocket holding the user's subscriptions, writes session + heartbeat to **Presence (Redis)**. REST send → **API Service** → **Message Service**: permission check (Postgres), mint a **Snowflake ID**, write to **ScyllaDB** (source of truth). Message Service finds the owner **Guild Service** shard by consistent hashing on `guild_id` and RPCs it; the Guild Service pushes to the relevant **Gateway Servers**, which deliver to subscribers (no gateway hears everything). After the write it produces to **Kafka** (retry/CDC): the **Elasticsearch indexer** and **Read State Service** consume independently. History scroll → ScyllaDB; search → Elasticsearch.

**What lives where:** **ScyllaDB** = message-history source of truth, 60K+ writes/sec, 5TB/day. **Postgres** = guilds, roles, members (relational, strongly consistent). **Presence (Redis)** = online sessions + heartbeats, ephemeral TTL (~250K writes/sec). **Kafka** = post-write event stream, 2 consumer groups + replay (~180K/sec). **Elasticsearch** = full-text search over PB-scale. **Read State Service** = per-user unread + mentions.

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

Two access patterns — a message firehose read as channel ranges, and small relational metadata read by key — so two stores.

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

**Why not one Postgres?** Messages = 60K+ writes/sec, petabyte-scale firehose read only as "a channel's recent messages, newest first" → ScyllaDB's wide-column model gives linear write scaling + bounded range scans; Postgres needs endless manual sharding. Membership, roles, permissions are small, deeply relational, must be strongly consistent (can't show a message to someone just removed) → Postgres (joins + ACID). Presence is a third shape — high-rate disposable heartbeats → Redis with TTL, never durable storage.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 How is this different from WhatsApp? How does fan-out work?
**NFR:** p99 < 300ms even in 100K-member channels.

WhatsApp groups are small (~1K) → it can afford **fan-out on write** (a copy per member inbox). Discord can't: 100K+ copies per message is a storage + write explosion. So **store once** (one ScyllaDB row) and **fan-out on read for the live case** — push only to sessions both online and subscribed. Offline users **pull history** with `before/after` on return, so we never pay to deliver to absent users. Ordering stays simple: every message for a guild flows through the one Guild process selected by hashing `guild_id`.

> **Say:** "Fan-out on write for small groups; for big channels, store once and push only to online sessions. Offline users pull."

**Trade-off:** offline users get no pushed inbox and must fetch, but storage drops from N copies to 1.

### 9.2 Hot guilds (a server with 1M members)
**NFR:** hold latency and availability even under one hot guild's load.

The failure: one Guild process pushing a message to a million recipients — too much for one box. Fix: a **relay layer** — the Guild process pushes to 10–20 relays, each fanning out to a slice of gateways, turning a flat 1M fan-out into a shallow tree. Plus shed unseen work: **lazy guilds** (client subscribes only to the visible member range `memberListRange 0-99`, not all million), **typing/presence throttled or off** in big guilds (chattiest, least essential events), and **slow mode** (e.g. 1 msg / 10 sec per user) + rate limits cap how fast the channel even generates fan-out.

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

A naive counter would increment a row per member per channel per message — fatal at this scale. Trick: **derive unread, don't store it** — a channel is unread if `last_message_id > read_state.last_read_id`, a cheap comparison with no per-message write. Mentions genuinely need a counter: `@user` → Read State Service (Kafka consumer) does `mention_count++` for just that user; `@everyone` in a big server is capped or client-computed, not fanned out as a counter write. Opening a channel → one `POST /ack` sets `last_read_id` + resets `mention_count = 0`; acks are batched/debounced.

**Trade-off:** the mention badge is async, so it can lag by a few seconds.

### 9.4 Presence at scale
**NFR:** presence must not blow up into N² events.

Naive design is quadratic: one user coming online in a 1M-member guild notifies all 1M, and with everyone's status changing that's N² updates. **Lazy presence** breaks it — a status change goes only to people currently subscribed to that user's visible range (the member list you can see); everyone else resolves on demand when scrolled into view. Liveness is a ~40s heartbeat to `presence:{userId}` in Redis with TTL, so a missed heartbeat expires the key and marks offline after a short grace period.

**Trade-off:** status for members who are off-screen isn't live — it's fetched when needed.

### 9.5 Permissions, voice, search (short)
**NFR:** only permitted people ever receive a message, plus FR4 (search).

**Permissions:** 64-bit bitmask per role (VIEW_CHANNEL, SEND_MESSAGES, …); effective permission = OR of roles, then per-channel overwrites (deny/allow). Cached in the Guild Service, checked at fan-out → a user who can't view a channel never gets its messages. **Voice:** separate plane — WebRTC to the nearest **SFU**, which forwards each stream to the others without mixing (cheap CPU); signalling rides the gateway, media goes UDP straight to the SFU. **Search:** Kafka indexer → Elasticsearch (sharded by `guild_id`), permission filter at query time so results never leak channels you can't see.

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
