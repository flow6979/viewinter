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

**Ek line me:** users guilds (servers) ke andar rehte hain, har guild me channels hain, aur channel me post kiya message usme online har bande ko real time me dikhna chahiye — aisa channel jisme 1 lakh+ members ho sakte hain — jabki saalon ki history scroll-back pe fast load ho. Asli pench fan-out hai: ek message ko 1 lakh live pushes lag sakti hain, isliye cost *audience size* se tay hoti hai, message rate se nahi.

**Interviewer asal me kya dekhta hai:** kya tumhe dikhta hai ki ye WhatsApp *nahi* hai — per-user inbox ki jagah shared channels sab kuch badal dete hain. Kya tum stateful WebSocket gateway tier design kar sakte ho, aisa per-channel fan-out jo message ek baar store karke sirf online members ko push kare, sasti history ke liye time-bucketed ScyllaDB partitions, har member pe write kiye bina unread/mention badges, aur aisi presence jo N² events me na phoote.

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

Yahan har number design ke alag hisse pe point karta hai — connections, storage, aur fan-out multiplier.

- **Edge connections se size hota hai, requests se nahi.** ~10M concurrent WebSockets, ~100K per gateway box, yaani **~100+ gateway servers**, aur chunki WebSocket ek long-lived, stateful connection hai, ye gateways **sticky aur stateful** hain — ek stateless REST fleet se bilkul alag edge tier.
- **Write volume single SQL DB ko out kar deta hai.** ~5B messages/day yaani **~60K writes/sec (peak ~3x)**, jise koi single relational primary survive nahi karta — ye **Cassandra/ScyllaDB** jaise horizontally-scaling wide-column store ko force karta hai.
- **History bina seema badhti hai, isliye cold tier plan karo.** 5B × ~1KB ≈ **5TB/day**, saalon me petabytes, isliye purana data ek saste cold tier me age hona chahiye jabki recent messages hot rahein.
- **Asli cost fan-out hai, message rate nahi.** 1 lakh-member channel me ek message 1 lakh live pushes hai; mamooli 1 msg/sec pe bhi wo **ek channel se 1 lakh pushes/sec** hai. Jo number dard deta hai wo ek **hot guild** hai, kyunki uski cost member count ke saath, aur shayad ek hi process pe, scale karti hai.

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

> **Bolo:** "Send REST se (auth, rate limit simple), receive WebSocket se. Client ka `nonce` retry pe duplicate rokta hai."

## Step 6: High-level design

Ek-server chat app se shuru karo, phir scale aur fan-out se use todo.

**v1 — strawman.** Ek API messages Postgres me likhti hai, aur ek WebSocket server unhe connected clients ko push karta hai. Chhote Slack workspace ke liye ye sach me chalta hai. Char morchon pe tootta hai:

1. **10M connections ek server pe nahi reh sakte.** ~100 stateful gateways chahiye — ab mushkil sawal routing hai: message aaye to kaunse gateways recipients rakhte hain? → Ek **Guild Service, `guild_id` se sharded** lao: har shard ek guild ka live state (kaun online, kaun kya dekh raha) rakhta hai aur routing karta hai, taaki message theek un gateways ko jaye jinhe chahiye.
2. **60K writes/sec aur petabytes history Postgres ko mar deti hai.** → Messages **ScyllaDB** me store karo, aise key ke saath ki partitions bounded rahein aur range scans fast.
3. **1 lakh-member channel ko per-member copy nahi mil sakti.** Fan-out-on-write (WhatsApp ka model) matlab per message 1 lakh stored copies. → **Message ek baar store** karo aur live sirf online, subscribed sessions ko push karo; offline users baad me history pull karein.
4. **Search aur side effects ko apni pipeline chahiye.** → Write ke baad **Kafka** pe publish karo, jo ek **Elasticsearch** indexer aur **Read State Service** (unread/mentions) ko independent consumers ki tarah replay ke saath feed kare.

Isi reasoning se ye architecture banta hai:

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

**Har component kyun hai:**
- **Gateways:** WebSocket connections aur har user ki subscriptions rakhte hain, aur kuch nahi — baaki saari logic stateful tier se door, taaki ise independently scale aur restart kiya ja sake.
- **Message Service:** write path ka dimaag — permissions check karta hai, Snowflake ID banata hai, ScyllaDB me likhta hai, phir owning Guild Service ko RPC karta hai.
- **Guild Service (`guild_id` se sharded):** har guild ka live state (online sessions, kaun kaunsa channel dekh raha) ek process me rakhta hai aur routing wahin karta hai. Har message har gateway ko broadcast karna 60K msgs/sec × 100+ gateways ka pure waste hota; iske bajaye owner consistent hashing se milta hai aur direct RPC se contact hota hai, to koi pub/sub hop nahi chahiye.
- **ScyllaDB:** 60K writes/sec (peak 180K) aur 5TB/day sambhaalta hai; yahan Postgres ka matlab lagataar manual sharding ka dard.
- **Postgres:** guilds, roles aur members rakhta hai — relational, strongly-consistent metadata jaha correctness throughput se upar hai.
- **Presence (Redis):** 10M clients har ~40s heartbeat yaani ~250K writes/sec purely ephemeral data, jo TTL wale in-memory store me belongs karta hai, durable DB me nahi.
- **Kafka → ES / Read State:** ~180K/sec pe ek hi stream se **2 consumer groups** (search indexer aur mentions/read-state service) ko feed karta hai, search index rebuild karne ko **replay** ke saath — in dono me se kuch SQS nahi deta. Message Service Scylla write ke baad ispe produce karta hai (retry, ya CDC se).
- **Elasticsearch:** petabytes messages pe full-text search, jo ScyllaDB nahi kar sakta.
- **Voice SFU:** media ko message plane se bilkul alag path pe rakhta hai.

**Flow (kaise behta hai):**
1. **Connect:** Client → **Load Balancer** → **Gateway Server** (WebSocket) khulta hai; connection stateful, user ki subscriptions yahin. Gateway **Presence (Redis)** me session + heartbeat likhta hai.
2. **Send (write):** REST send → **API Service** → **Message Service**: permission check (Postgres se role/member), **Snowflake ID**, phir **ScyllaDB** me message write (source of truth).
3. **Fan-out (real-time):** Message Service `guild_id` hash pe consistent-hashing se owner **Guild Service** shard dhoondh ke direct RPC karta hai; Guild Service us guild ke relevant **Gateway Servers** ko push karta, gateways subscribers ko bhejte. (Har gateway sab nahi sunta.)
4. **Async (events):** Scylla write ke baad Message Service **Kafka** pe produce karta (retry ya CDC). 2 consumer groups: **Elasticsearch indexer** (search) aur **Read State Service** (unread/mentions).
5. **Read (history/search):** channel scroll → ScyllaDB se messages; search query → Elasticsearch.

**Kya kahan rehta hai:**
- **ScyllaDB (messages):** message history source of truth, 60K+ writes/sec, 5TB/day.
- **Postgres:** guilds, roles, members — relational, strongly consistent.
- **Presence (Redis):** online sessions + heartbeats, ephemeral TTL data (~250K writes/sec).
- **Kafka:** post-write event stream, 2 consumer groups + replay for reindex (~180K/sec).
- **Elasticsearch:** full-text search index over PB-scale messages.
- **Read State Service:** per-user unread counts + mentions.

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

Yahan do bilkul alag access patterns rehte hain — ek message firehose jo channel ranges me padha jaata hai, aur chhota relational metadata jo key se padha jaata hai — isliye unhe do alag stores milte hain.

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

**Sab kuch ek Postgres me kyun nahi?** Messages ek 60K+ writes/sec, petabyte-scale firehose hai jo sirf "ek channel ke recent messages, newest first" ke roop me padha jaata hai — ScyllaDB ka wide-column model wo linear write scaling aur bounded range scans deta hai, jaha Postgres ko anant manual sharding chahiye hoti. Par membership, roles aur permissions chhote, gehre relational, aur strongly consistent hone chahiye (jise abhi nikaala usko message dikha nahi sakte), isliye wo Postgres me rehte hain jaha joins aur ACID natural hain. Presence teesri shape hai — high-rate, disposable heartbeats — isliye wo Redis me TTL ke saath rehti hai, durable storage ko chhue bina.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 WhatsApp se kya alag hai? Fan-out kaise?
**NFR:** 1 lakh-member channels me bhi p99 < 300ms.

WhatsApp ke groups chhote hain (~1K), isliye wo **fan-out on write** afford kar sakta hai — har message ki copy har member ke inbox me daal do. Discord nahi kar sakta: per message 1 lakh+ copies ek storage aur write explosion hoti. Isliye model palat jaata hai — **store once** (ScyllaDB me ek row) aur **live case ke liye fan-out on read** — message sirf un sessions ko push karo jo online bhi hain aur us channel ko subscribe bhi kiye hain. Jo bhi offline hai wo wapas aane pe `before/after` se **history pull** karta hai, to hum absent users ko deliver karne ka kharcha kabhi nahi dete. Ordering simple rehti hai kyunki ek guild ka har message us ek Guild process se guzarta hai jo `guild_id` hash se chuna jaata hai.

> **Bolo:** "Chhote groups me fan-out on write; bade channels me store once, push sirf online sessions ko. Offline users pull."

**Trade-off:** offline users ko pushed inbox nahi, unhe fetch karna padta hai, par storage N copies se 1 pe aa jaata hai.

### 9.2 Hot guilds (10 lakh members wala server)
**NFR:** ek hot guild ke load me bhi latency aur availability hold karo.

Yahan failure ye hai ki ek single Guild process ko ek message 10 lakh recipients ko push karna padta hai — ek box ke bas ka nahi. Fix ek **relay layer** hai: Guild process 10–20 relays ko push karta hai, har ek gateways ke ek slice ko fan-out karta hai, aur ek flat 10 lakh fan-out ko ek shallow tree me badal deta hai. Iske upar hum wo kaam hata dete hain jise koi dekh hi nahi raha: **lazy guilds** matlab client sirf visible member range (`memberListRange 0-99`) subscribe karta hai, poore 10 lakh nahi, aur **typing aur presence bade guilds me throttle ya band** rehte hain kyunki wahi sabse zyada chalne wale, sabse kam zaroori events hain. Aakhir me, **slow mode** (jaise 1 message / 10 sec per user) + rate limits cap karte hain ki hot channel kitni tezi se fan-out bana bhi sakta hai.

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

Ek naive unread counter har message pe har channel ke har member ki ek row increment karta — is scale pe ghatak. Trick ye hai ki **unread store na karo, derive karo**: ek channel tumhare liye unread hai agar uska `last_message_id > read_state.last_read_id`, jo ek sasti comparison hai jisme per-message write nahi chahiye. Mentions wo exception hain jinhe sach me counter chahiye, isliye `@user` Read State Service (ek Kafka consumer) ko jaata hai jo sirf us ek user ke liye `mention_count++` karta hai; bade server me `@everyone` ko sabko counter write fan-out karne ki jagah cap ya client pe compute kiya jaata hai. Jab tum channel kholte ho, ek single `POST /ack` `last_read_id` set karta hai aur `mention_count = 0` reset karta hai, aur ye acks batch/debounce hote hain.

**Trade-off:** mention badge async hai, isliye kuch seconds late ho sakta hai.

### 9.4 Presence at scale
**NFR:** presence N² events me na phoote.

Naive design quadratic hai: 10 lakh-member guild me ek user online aane pe saare 10 lakh members ko notify karna, aur sabka status lagataar badalte rehne se wo N² updates hote hain. **Lazy presence** ise todta hai — ek status change sirf un logon ko jaata hai jo abhi us user ke visible range (jo member list tum sach me dekh sakte ho) ko subscribe kiye hain, aur baaki sab ka status on demand tab resolve hota hai jab wo scroll karke view me aata hai. Liveness khud ek ~40-second heartbeat se track hoti hai jo Redis me `presence:{userId}` pe TTL ke saath likhi jaati hai, to missed heartbeat key ko natural taur pe expire kar deta hai aur user ko ek short grace period ke baad offline mark kar deta hai.

**Trade-off:** off-screen members ka status live nahi hota — zaroorat pe fetch hota hai.

### 9.5 Permissions, voice, search (short)
**NFR:** sirf permitted log hi message paayein, + FR4 (search).

**Permissions** har role pe ek 64-bit bitmask hain (VIEW_CHANNEL, SEND_MESSAGES, …); user ka effective permission uske roles ka OR hai, phir per-channel overwrites se adjust hota hai (explicit deny/allow). Ye Guild Service me cached hai aur theek fan-out pe check hota hai, to jo user channel nahi dekh sakta use uske messages kabhi push nahi hote. **Voice** ek alag plane pe chalti hai: WebRTC se nearest **SFU**, jo har participant ka stream doosron ko bina mix kiye bas forward karta hai (CPU sasta) — signalling gateway se jaati hai, par media UDP pe seedha SFU ko. **Search** Kafka indexer se Elasticsearch (sharded by `guild_id`) me feed hoti hai, aur permission filter query time pe lagta hai taaki results kabhi wo channels leak na karein jo tum dekh nahi sakte.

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
