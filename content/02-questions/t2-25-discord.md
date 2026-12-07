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

**Ek line me:** users guilds (servers) me rehte hain, har guild me channels; channel me post kiya message usme online har bande ko real time me dikhe — aise channel me 1 lakh+ members ho sakte hain — jabki saalon ki history scroll-back pe fast load ho. Asli pench fan-out: ek message ko 1 lakh live pushes lag sakti hain, isliye cost *audience size* se tay hoti hai, message rate se nahi.

**Interviewer kya dekhta hai:** ye WhatsApp *nahi* hai — shared channels, per-user inbox nahi. Stateful WebSocket gateway tier, per-channel fan-out jo ek baar store karke sirf online members ko push kare, sasti history ke liye time-bucketed ScyllaDB partitions, per-member write ke bina unread/mention badges, aur presence jo N² events me na phoote.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Servers, text channels, DMs, mentions? Voice/video?" | Text core, voice high level | Voice ka alag SFU path |
| "Max members per server / channel?" | Kuch servers 10 lakh+, channel 1 lakh+ online | Per-user inbox nahi, per-channel fan-out |
| "History kitni purani?" | Hamesha, scroll back | Time-bucketed partitions, cold data sasta |
| "Ordering kitni strict?" | Channel ke andar ordered | Snowflake ID, channel me sort |
| "Unread aur @mentions?" | Haan, badge chahiye | Read state per user per channel |
| "Sabki presence dikhani hai?" | Sirf visible member list | Lazy presence, broadcast nahi |
| "Search, permissions/roles?" | Haan | Elasticsearch, role bitmask |

> **Bolo:** "WhatsApp me groups chhote, har user ka inbox. Yahan channels bade aur history shared, isliye message ek baar store, live push sirf online logon ko."

## Step 2: Requirements

**Functional**
1. Channel me message bhejo; permission wale sabko real-time dikhe
2. Channel history scroll (pagination, purana bhi)
3. Unread / @mention badges + visible members ki presence
4. Apne servers me search (sirf visible channels)

**Out of scope:** voice/video internals (SFU high level), DMs, threads, bots, file upload, moderation ML.

**Non-functional (priority order me)**
1. **Durability:** acked message kabhi lost nahi
2. **Latency:** online members tak p99 < 300ms
3. **Availability:** 99.99% send/receive, history read-heavy
4. **Scale:** ~100M MAU, ~10M concurrent WebSockets, ~60K msgs/sec avg (peak ~180K)
5. **Ordering:** sirf channel ke andar

**CAP choice:** **AP** + per-channel ordering. Partition me late message chalega, failed send nahi. Strong consistency sirf Postgres metadata (roles, membership).

## Step 3: Estimation (sirf jo design badle)

- **Edge connections se size hota hai, requests se nahi.** ~10M concurrent WebSockets, ~100K per box = **~100+ gateway servers**, aur WebSocket long-lived hai → gateways **sticky aur stateful**, stateless REST fleet se alag.
- **Write volume single SQL DB ko out karta hai.** ~5B messages/day = **~60K writes/sec (peak ~3x)** → koi single relational primary survive nahi karta → wide-column store (**Cassandra/ScyllaDB**).
- **History bina seema badhti → cold tier plan karo.** 5B × ~1KB ≈ **5TB/day**, saalon me petabytes → purana data saste cold tier me age ho, recent hot rahe.
- **Asli cost fan-out hai, message rate nahi.** 1 lakh-member channel = per message 1 lakh pushes; 1 msg/sec pe bhi **ek channel se 1 lakh pushes/sec**. Dard ek **hot guild** hai — cost member count ke saath, shayad ek hi process pe, scale karti hai.

> **Bolo:** "Writes ko wide-column store chahiye, par mushkil hissa fan-out hai: bade channels me cost member count se tay hoti hai, message count se nahi."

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

> **Bolo:** "Send REST se (auth, rate limit simple), receive WebSocket se. Client ka `nonce` retry pe duplicate rokta hai."

## Step 6: High-level design

Simple se shuru karo, phir scale aur fan-out use tode:

- **v1:** ek API messages Postgres me likhti; ek WebSocket server connected clients ko push karta. Chhote Slack workspace ke liye chalta. Char morchon pe tootta:
- **10M connections ek server pe nahi reh sakte** → ~100 stateful gateways, aur routing mushkil sawal ban jaata → **Guild Service `guild_id` se sharded**: har shard ek guild ka live state (kaun online, kya dekh raha) rakhta + route karta taaki message theek un gateways ko jaye jinhe chahiye.
- **60K writes/sec + petabytes Postgres ko maar deti** → messages **ScyllaDB** me, aise key se ki partitions bounded + range scans fast.
- **1 lakh-member channel ko per-member copy nahi mil sakti** (fan-out-on-write = per message 1 lakh copies) → **ek baar store**, live sirf online subscribed sessions ko push; offline users history pull karein.
- **Search + side effects ko apni pipeline chahiye** → write ke baad **Kafka** pe publish jo **Elasticsearch** indexer aur **Read State Service** ko independent consumers ki tarah replay ke saath feed kare.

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

**Design notes:** **Gateways sirf connections + subscriptions rakhte hain** (baaki logic stateful tier se door → independently scale/restart). **Guild Service live state ek process me rakhta** aur direct RPC se route karta — har message har gateway ko broadcast karna 60K/sec × 100+ gateways ka waste hota; owner consistent hashing se `guild_id` pe milta, koi pub/sub hop nahi. **Kafka** (SQS nahi) **2 consumer groups** (search indexer, read-state) + **replay** search index rebuild ke liye.

**Flow:** Client → **Load Balancer** → **Gateway Server** stateful WebSocket kholta hai jisme user ki subscriptions, **Presence (Redis)** me session + heartbeat likhta. REST send → **API Service** → **Message Service**: permission check (Postgres), **Snowflake ID**, **ScyllaDB** me write (source of truth). Message Service `guild_id` pe consistent-hashing se owner **Guild Service** shard dhoondh ke RPC karta; Guild Service relevant **Gateway Servers** ko push, gateways subscribers ko (har gateway sab nahi sunta). Write ke baad **Kafka** pe produce (retry/CDC): **Elasticsearch indexer** aur **Read State Service** independently consume. History scroll → ScyllaDB; search → Elasticsearch.

**Kya kahan rehta hai:** **ScyllaDB** = message history source of truth, 60K+ writes/sec, 5TB/day. **Postgres** = guilds, roles, members (relational, strongly consistent). **Presence (Redis)** = online sessions + heartbeats, ephemeral TTL (~250K writes/sec). **Kafka** = post-write event stream, 2 consumer groups + replay (~180K/sec). **Elasticsearch** = PB-scale full-text search. **Read State Service** = per-user unread + mentions.

## Step 7: Main flow: channel me message bhejna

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

Guild Service har gateway ko **ek batch** (saare receivers ke saath) bhejta hai: 1 lakh calls nahi, ~100.

## Step 8: Data model & DB choice

Do access patterns — ek message firehose jo channel ranges me padha jaata, aur chhota relational metadata key se — isliye do stores.

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Messages | 60K+ writes/sec, channel ke recent range me read | **ScyllaDB** (PK `(channel_id, bucket)`, CK `message_id DESC`) | wide-column write scale, bounded partition, fast range scan |
| Read states | per-user per-channel point read/write | **ScyllaDB** (PK `(user_id, channel_id)`) | wahi firehose scale, simple key |
| Guilds, channels, members, roles | relational, strongly consistent, moderate reads | **Postgres** | membership/permissions ke liye joins + ACID |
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

- **Snowflake ID** (41-bit time + worker + sequence): ek saath unique aur time-sortable, isliye sort key hi creation order ban jaata hai aur alag `created_at` index nahi chahiye.
- **Time bucket:** bina iske busy channel ka single partition GBs ka ho ke slow ho jaata hai; (maan lo) 10-din se bucketing har partition ko bounded aur scan me fast rakhti hai.
- **History scroll:** latest bucket se `message_id < before LIMIT 50` padho, aur jab wo khatam ho, pichle bucket pe jao.

**Ek Postgres me kyun nahi?** Messages = 60K+ writes/sec, petabyte-scale firehose jo sirf "ek channel ke recent messages, newest first" padha jaata → ScyllaDB ka wide-column model linear write scaling + bounded range scans deta; Postgres ko anant manual sharding chahiye. Membership, roles, permissions chhote, gehre relational, strongly consistent hone chahiye (jise abhi nikaala usko message dikha nahi sakte) → Postgres (joins + ACID). Presence teesri shape — high-rate disposable heartbeats → Redis me TTL ke saath, durable storage ko chhue bina.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 WhatsApp se kya alag hai? Fan-out kaise?
**NFR:** 1 lakh-member channels me bhi p99 < 300ms.

WhatsApp ke groups chhote (~1K) → wo **fan-out on write** afford kar sakta (per member inbox me ek copy). Discord nahi: per message 1 lakh+ copies storage + write explosion. Isliye **store once** (ScyllaDB me ek row) aur **live case ke liye fan-out on read** — push sirf un sessions ko jo online bhi aur subscribed bhi. Offline user wapas aane pe `before/after` se **history pull** karta, to absent users ko deliver karne ka kharcha kabhi nahi. Ordering simple: ek guild ka har message us ek Guild process se guzarta jo `guild_id` hash se chuna jaata.

> **Bolo:** "Chhote groups me fan-out on write; bade channels me store once, push sirf online sessions ko. Offline users pull."

**Trade-off:** offline users ko pushed inbox nahi, unhe fetch karna padta hai, par storage N copies se 1 pe aa jaata hai.

### 9.2 Hot guilds (10 lakh members wala server)
**NFR:** ek hot guild ke load me bhi latency aur availability hold karo.

Failure: ek single Guild process ko ek message 10 lakh recipients ko push karna padta — ek box ke bas ka nahi. Fix **relay layer**: Guild process 10–20 relays ko push karta, har ek gateways ke slice ko fan-out karta, flat 10 lakh fan-out ko shallow tree me badal deta. Plus wo kaam hata do jise koi dekh nahi raha: **lazy guilds** (client sirf visible member range `memberListRange 0-99` subscribe kare, poore 10 lakh nahi), **typing/presence bade guilds me throttle ya band** (sabse chalne wale, kam zaroori events), aur **slow mode** (jaise 1 msg / 10 sec per user) + rate limits cap karte hain ki hot channel fan-out kitni tezi se bana bhi sakta.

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

**Trade-off:** extra hop (thodi latency), bade guilds me kam typing/presence.

### 9.3 Unread counts aur mentions
**NFR:** badges dikhao bina har message pe har member pe ek write kiye.

Naive counter har message pe har channel ke har member ki row increment karta — is scale pe ghatak. Trick: **unread store na karo, derive karo** — channel unread hai agar `last_message_id > read_state.last_read_id`, ek sasti comparison bina per-message write. Mentions ko sach me counter chahiye: `@user` → Read State Service (Kafka consumer) sirf us user ke liye `mention_count++` karta; bade server me `@everyone` cap ya client pe compute hota, sabko counter write fan-out nahi. Channel kholne pe ek `POST /ack` `last_read_id` set + `mention_count = 0` reset karta; acks batch/debounce hote.

**Trade-off:** mention badge async hai, isliye kuch seconds late ho sakta hai.

### 9.4 Presence at scale
**NFR:** presence N² events me na phoote.

Naive design quadratic: 10 lakh-member guild me ek user online aane pe saare 10 lakh ko notify, aur sabka status lagataar badalne se N² updates. **Lazy presence** ise todta — status change sirf un logon ko jaata jo abhi us user ke visible range (jo member list tum dekh sakte ho) ko subscribe kiye; baaki sab on demand resolve hota jab scroll karke view me aata. Liveness ek ~40s heartbeat se track hoti jo Redis me `presence:{userId}` pe TTL ke saath likhi jaati, to missed heartbeat key expire karke user ko short grace period ke baad offline mark kar deta.

**Trade-off:** off-screen members ka status live nahi hota — zaroorat pe fetch hota hai.

### 9.5 Permissions, voice, search (short)
**NFR:** sirf permitted log hi message paayein, + FR4 (search).

**Permissions:** har role pe 64-bit bitmask (VIEW_CHANNEL, SEND_MESSAGES, …); effective permission = roles ka OR, phir per-channel overwrites (deny/allow). Guild Service me cached, fan-out pe check → jo user channel nahi dekh sakta use uske messages kabhi push nahi. **Voice:** alag plane — WebRTC se nearest **SFU**, jo har stream doosron ko bina mix kiye forward karta (CPU sasta); signalling gateway se, media UDP pe seedha SFU ko. **Search:** Kafka indexer → Elasticsearch (sharded by `guild_id`), permission filter query time pe taaki results wo channels leak na karein jo tum dekh nahi sakte.

**Trade-off:** search index real time se kuch seconds peeche rehta hai.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **ScyllaDB, `(channel_id, bucket)`** | 60K writes/sec, bounded, fast range scan | **Postgres:** manual sharding. **Sirf channel_id:** unbounded. Sacrifice: no joins/txns |
| **Store once, push to online** | Storage + writes bachte | **Per-user inbox:** 1 lakh copies. Sacrifice: offline pull |
| **Guild-sharded Guild Service, direct RPC** | State ek jagah, simple ordering | **Sab gateways sunein:** waste. **Pub/sub:** extra hop. Sacrifice: hot guild → relay tree |
| **Kafka for search + mentions** | 180K/sec, 2 consumers, replay | **SQS:** no replay. **Sync:** latency. Sacrifice: Kafka ops |
| **Redis for presence** | 250K heartbeats/sec, TTL offline | **Postgres/Scylla:** durable waste. Sacrifice: restart pe rebuild |
| **Snowflake IDs** | Time-sortable, coordination-free | **UUID:** sort nahi. **Auto-increment:** distributed nahi. Sacrifice: clock skew |
| **Lazy presence + member list ranges** | Events sirf visible logon ko | **Broadcast:** N² events. Sacrifice: off-screen stale |
| **REST send, WebSocket receive** | Auth, rate limit, retry simple | **Sab WebSocket:** gateway heavy. Sacrifice: send pe thodi latency |
| **SFU for voice** | No mixing, CPU sasta | **MCU:** costly. **P2P:** 5+ pe bandwidth khatam. Sacrifice: client download |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Gateway crash | 100K disconnect | Jitter backoff, `RESUME` with last sequence → replay |
| Guild process down | Live events ruke | Dusre node pe, Postgres/cache se state; clients history fetch |
| ScyllaDB hot partition | Busy channel slow | Time buckets, latest messages read cache, request coalescing |
| Outage ke baad thundering herd | Sab ek saath reconnect | Jittered backoff, gateway connection rate limit |
| Spam / raid | Flood | Rate limits, slow mode, new-account limits |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

> "Agar aur time ho to main ye improve karunga:"
- ScyllaDB ke aage **data services layer**: same channel ki parallel reads coalesce (Discord ne yahi kiya)
- Purane buckets cold storage (S3 + Parquet), latest ScyllaDB me
- Multi-region gateways, nearest region
- Kafka se ML spam/abuse moderation

## Step 13: Interviewer ke likely follow-up sawal

- "Offline user ne kya miss kiya?" → `last_read_id` vs channel latest id, phir history fetch
- "Ordering kaise?" → Snowflake ID, channel ek guild process se, client ID se sort
- "Gateway crash pe events lost?" → `RESUME` with sequence, short buffer replay, warna history fetch
- "@everyone 10 lakh members pe?" → har counter nahi, client compute, bade servers me restrict
- "Voice kaise scale?" → regional SFU nodes, ek voice channel ek SFU pe
- **Senior signal:** asli bottleneck **hot guild fan-out** (1 msg × 1 lakh online, ek process pe) + outage ke baad **10M clients ka reconnect storm**. Plan: relay tree, lazy member lists, typing/presence off, jittered backoff + gateway connection rate limit.

## 2-minute recap (interview se pehle ye padho)

> ScyllaDB me store once (`(channel_id, bucket)`, Snowflake). Send REST, receive WebSocket. Message Service → Guild Service (by guild_id) → gateway batches. Hot guilds: relay tree, lazy lists. Unread = id compare, mentions via Kafka. Presence lazy. Search ES. Voice SFU.

## Checklist

- [ ] Discord aur WhatsApp ke fan-out ka farak samjha sakta hoon
- [ ] ScyllaDB partition key `(channel_id, bucket)` aur Snowflake ID kyun, bata sakta hoon
- [ ] Gateway → Guild Service → gateway batch fan-out flow bana sakta hoon
- [ ] Hot guild ke liye relay tree aur lazy member list explain kar sakta hoon
- [ ] Unread count aur mention badge ka logic bata sakta hoon
- [ ] Lazy presence kyun zaroori hai samjha sakta hoon
- [ ] Gateway crash pe RESUME aur reconnect strategy bata sakta hoon
- [ ] Voice ke liye SFU vs MCU vs P2P trade-off bol sakta hoon
