---
title: Design Real-time Leaderboard (Gaming / Dream11)
order: 16
tier: 2
time: 20
patterns: [Sorted sets, Top-K, Sharding, Stream processing]
topics: [15-counting-top-k, 05-caching, 07-message-queues-kafka, 04-sharding-consistent-hashing, 10-idempotency-retries, 08-real-time-communication]
askedAt: [Dream11, MPL, Amazon, Microsoft, Riot Games, Zynga]
---

# Design Real-time Leaderboard (Gaming / Dream11)

**Ek line me:** match ke dauraan laakhon players ke scores real-time me badalte hain, aur har player ko **top 100** aur **apna rank** turant dikhna chahiye — daily, weekly aur per-contest boards pe. Dream11 pe IPL final me ek wicket laakhon fantasy teams ko ek saath update kar deti hai, aur sab refresh karke dekhte hain.

**Kya test ho raha:** sahi data structure uthana, SQL se brute-force nahi. Naive `ORDER BY score` ya `COUNT(*) WHERE score > mine` har query pe crores rows scan karta hai aur 200K QPS pe mar jaata hai — to jawab ek Redis sorted set hai jo rank O(log N) me deta hai. Us core ke aas-paas: ek hot key pe 500K-updates/sec burst, exactly-once scoring (prize money ispe depend karti hai), ties, aur board node se bada hone pe sharding.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Leaderboard" simple lagta hai, par scope ke choices data model decide karte hain. Har jawab design badalta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Global board ya per contest?" | Per contest + global daily/weekly | Har board alag ZSET key |
| "Ek board pe kitne users?" | Bada contest ~2 crore | ~2 GB, ek node me fit par hot; sharding discuss |
| "Score increment ya overwrite?" | Har event pe points add (run bana) | `ZINCRBY`, events Kafka se |
| "Ties?" | Pehle pahuncha upar, ya same rank | Composite score |
| "Rank ke alawa?" | Top 100 + mera rank + aas paas ke 10 | `ZREVRANK`, `ZREVRANGE` |

> **Bolo:** "Har board ek Redis sorted set, updates Kafka se, DB sirf durability aur history. Read path pura Redis."

## Step 2: Requirements

**Functional**
1. Game event pe apna score badhta dikhe (system increment kare)
2. Board ka top N (jaise 100) dikhe
3. Apna rank aur aas paas ke users dikhein
4. Daily, weekly, per-contest boards dikhein (purane archive)

**Out of scope:** scoring rules, friends leaderboard, prize payout, anti-cheat ML.

**Non-functional (priority order me)** — batata hai jab takrayein to tum kya trade karoge:
1. **Correctness pehle.** Har event exactly ek baar count — asli prize money final ranking se di jaati hai, to ek double-counted run kisi ka prize galat player ko de sakta hai.
2. **Read latency.** Top N + "my rank" p99 < 50 ms — sab ek hi dramatic moment pe board kholte hain; slow board toota lagta hai.
3. **Freshness.** Board match se 1–5 sec peeche (async pipeline chalega) — 2-sec-purana rank live se koi pehchan nahi sakta, par frozen pehchan lega.
4. **Scale:** 2 crore users/contest, 5 lakh updates/sec, 2 lakh reads/sec (Step 3).
5. **Durability:** Redis crash se bach jaaye.

**CAP choice:** live board → **availability + eventual consistency** (khel ke dauraan 1–5 sec stale rank chalega). Contest end pe ek strongly consistent **final freeze** snapshot; prizes bilkul usi se — wo ek moment jaha correctness maayne rakhti hai fast live path se alag handle hota hai.

## Step 3: Estimation (sirf jo design badle)

Numbers us obvious assumption ko ulat dete hain ki memory ya storage mushkil hissa hai:

- **Memory issue hai hi nahi** — ~100 bytes/entry × 2 crore ≈ **2 GB**, ek Redis node me fit. To size ke liye shard *nahi* karte, sirf tab jab key bahut hot ho jaaye.
- **Ek key pe write burst asli dushman hai** — ek wicket har contest ki fantasy teams ek saath update karti hai, ek **5 lakh-updates/sec** spike vs ~1 lakh ops/sec per node. To worker ko per-user kai deltas ek `ZINCRBY` me **batch** karna padta hai, aur extreme pe board **shard** karna padta hai.
- **Reads zyada par cacheable** — ~2 lakh QPS "my rank", par top 100 har viewer ke liye same hai → use 1 sec cache karna zyada tar reads ko ek cached response me samet deta hai.

> **Bolo:** "2 GB pe memory problem nahi — problems hain 5 lakh/sec write burst ek key pe aur 2 lakh QPS reads. Isliye top N cache karta hoon aur writes batch/shard karta hoon."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Board | id (`contest:123`, `global:daily:2026-10-03`), type, start_at, end_at |
| ScoreEvent | event_id, user_id, board_id, delta, ts |
| UserScore | board_id, user_id, score, updated_at (DB me durable copy) |

```mermaid
erDiagram
  BOARD {
    string id PK
    string type
    datetime end_at
  }
  SCORE_EVENT {
    string event_id PK
    string board_id FK
    string user_id FK
    int delta
  }
  USER_SCORE {
    string board_id FK
    string user_id FK
    int score
  }
  BOARD ||--o{ SCORE_EVENT : "receives (board_id)"
  BOARD ||--o{ USER_SCORE : "holds (board_id)"
  SCORE_EVENT ||--o{ USER_SCORE : "updates (user_id)"
```

## Step 5: APIs

```http
POST /boards/{boardId}/scores {userId, delta, eventId}   → 202 (internal, game service se)
GET  /boards/{boardId}/top?n=100                         → [{rank, userId, score}]
GET  /boards/{boardId}/rank/{userId}                     → {rank, score}
GET  /boards/{boardId}/around/{userId}?k=5               → 5 upar + 5 neeche
```

## Step 6: High-level design

Sabse simple cheez banao aur IPL-final burst se use todo:

- **v1:** har score event pe Redis sorted set pe synchronous `ZINCRBY` + durability ke liye Postgres `user_scores` me `UPSERT`. Reads seedha Redis se `ZREVRANGE`/`ZREVRANK`. Kuch hazaar updates/sec tak kaafi, aur read path badalta hi nahi. Ab write path todo:
- **5 lakh/sec wicket burst synchronous writes ko doba deta hai** (ek second me 5 lakh round-trips pe block nahi; peeche padne wala consumer events drop) → events **Kafka** pe, `user_id` se partitioned (ordering), rebuild ke liye replay.
- **5 lakh individual `ZINCRBY` fir bhi ek node se zyada** → ek **Score Worker** consume karta hai, `eventId` se dedup, aur 200 ms ke deltas **batch** — ek user ke points ek pipelined `ZINCRBY` me, Redis ops 5–10x kam.
- **Postgres bhi lakhs durable writes/sec nahi leta** → durable copy **Cassandra** `user_scores` me (key access, linear write scaling); sirf Redis rebuild ke liye, reads ke liye nahi.
- **2 lakh read QPS fir bhi Redis ko hammer karega** → Leaderboard Service ke aage **1 sec top-N cache** (top 100 sab ke liye same).
- **Khatam boards RAM me nahi baithne chahiye, aur prizes ko permanent record chahiye** → ek **Archiver** cron board end pe final board ka snapshot **S3** me leta hai.

```mermaid
flowchart LR
  GS["Game / Match Service"] --> K[["Kafka score events"]]
  K --> SW["Score Worker"]
  SW --> R[("Redis ZSET boards")]
  SW --> DB[("Cassandra user_scores")]
  C["Client"] --> G["API Gateway"]
  G --> LS["Leaderboard Service"]
  LS --> TC["Top-N cache 1 sec"]
  LS --> R
  AR["Archiver at board end"] --> R
  AR --> S3[("Object storage snapshots")]
```

**Flow:** Game/Match Service har score event **Kafka** pe publish karta hai, `user_id` se partitioned taaki ek user ke events order me process hon (scores cumulative hain). Score Worker consume karta hai, `eventId` se dedup (redelivery double-count na kare), ek user ke 200 ms deltas ek pipelined `ZINCRBY` me **Redis ZSET boards** pe, aur naya absolute total **Cassandra** me. Rank read Leaderboard Service ko hit karta hai → pehle **top-N cache (1 sec)** (2 lakh QPS ka zyada tar absorb); miss ya specific user ka rank → **Redis ZSET** `ZREVRANGE`/`ZREVRANK`. Board end pe Archiver cron **Redis** se final board snapshot **S3** me leta hai, phir board RAM se expire.

**Kya kahan:** **Kafka score events** = durable log jo 5 lakh/sec burst absorb karta hai, game service ko worker se decouple; `user_id` partition per-user ordering guarantee karta hai, retained log se crash ke baad Redis rebuild ko **replay**. **Redis ZSET boards** = live leaderboard, read path pe ek hi cheez; O(log N) updates/ranks + built-in top-N, bilkul jo 50 ms SLO ko chahiye aur SQL nahi kar sakta. **Cassandra user_scores** = durable copy, batching ke baad bhi lakhs key-access writes/sec ke liye sized; hot read serve nahi karta, sirf Redis rebuild + prize audit ke liye. **Top-N cache (1 sec)** = in-process top 100 (sab ke liye same), Redis reads ~100x kam badle me 1 sec unnoticed staleness. **S3 snapshots** = permanent final standings history + payout ke liye.

## Step 7: Main flow: score update aur rank read

```mermaid
sequenceDiagram
  participant GS as Match Service
  participant K as Kafka
  participant W as Score Worker
  participant R as Redis
  participant DB as Scores DB
  participant U as User
  participant L as Leaderboard Svc
  GS->>K: ScoreEvent eventId e9, user u1, +25
  K->>W: consume batch
  W->>R: SET seen:e9 NX EX 86400
  W->>R: ZINCRBY board:c123 25 u1
  W->>DB: UPSERT absolute score 310
  W->>K: commit offset
  U->>L: GET rank u1
  L->>R: ZREVRANK board:c123 u1 and ZSCORE
  R-->>L: rank 4120, score 310
  L-->>U: rank 4121, score 310
```

## Step 8: Data model & DB choice

Teen bilkul alag access patterns, teen stores:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Live board | rank + top-N + increment, p99 < 50 ms, 2 lakh reads/sec | **Redis ZSET** | O(log N) rank/update + built-in top-N; rank itna fast aur koi nahi deta |
| Durable per-user score | lakhs key-access writes/sec, read sirf rebuild ke liye | **Cassandra** | linear write scaling, keyed access, koi join nahi |
| Dedup keys | laakhon chhoti short-lived keys | **Redis STRING + TTL** | in-memory speed, native expiry |
| Final standings | board end pe ek baar likhi, kam padhi (prizes, history) | **S3 snapshots** | sasta, immutable, audit record ke liye perfect |

```text
Redis:  board:{boardId}         ZSET  member=userId  score=composite
        seen:{eventId}          STRING (dedup, TTL 1 day)
Cassandra: user_scores(board_id, user_id, score, updated_at, PK((board_id), user_id))
S3:        final board snapshots + archived score events (audit)
```

**Sab kuch ek database me kyun nahi?** Serving aur durability ulte kheenchte hain. Read path ko rank-of-a-member 50 ms se kam me 2 lakh QPS pe chahiye — wo sirf sorted set deta hai (SQL `ORDER BY`/`COUNT` crores rows scan karta). Par Redis akele prize-deciding data ka risky ghar hai, isliye durable copy Cassandra me, post-batching write rate ke liye sized, key access, koi join nahi. Worker `ZINCRBY` ka lautaya *naya absolute total* likhta hai, raw delta nahi, jisse Cassandra write idempotent — retry same value se overwrite karta hai. (~10K writes/sec se neeche plain Postgres chalega; Cassandra burst pe jagah banata hai.) Ek API detail: `ZREVRANK` 0-based hai, isliye API human rank ke liye +1 karta hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 SQL kyun nahi, sorted set kyun?
**Requirement:** "my rank" p99 < 50 ms ~2 lakh QPS pe.
Yahi decision hai jispe poora design tika hai. Rank asal me "mujhse zyada score wale kitne players" = SQL `SELECT COUNT(*) FROM scores WHERE score > my_score`, jo ek jawab ke liye crores rows scan karta hai — index ke saath bhi 2 lakh QPS pe bahut slow. Redis sorted set bilkul isi ke liye bana: skip list + hash, `ZINCRBY`/`ZREVRANK` O(log N) me, `ZREVRANGE 0 99` O(log N + 100) me. To top 100 = ek `ZREVRANGE board:c123 0 99 WITHSCORES`, neighbours = "rank r lo, phir `ZREVRANGE board r-5 r+5`".
*Trade-off:* board RAM me (≈ 2 GB/contest) aur SQL ki ad-hoc query flexibility chhodni padti hai — par rank logarithmic ban jaata hai, SLO hit karne ka ek hi tareeka.

### 9.2 Ties kaise handle karoge?
**Requirement:** jab prize daanv pe ho to ek deterministic, defensible rank.
Jab paisa juda ho ties corner case nahi — same-score players ko ek rule chahiye, ek business decision, isliye poochho. **Same score = same rank** (competition ranking) → seedha compute: rank = `ZCOUNT board (score +inf` + 1, strictly-higher ginti se ek zyada. **Jo pehle score tak pahunche wo upar** → tiebreak ko composite score me daalo: `score * 10^10 + (MAX_TS - ts)`, taaki equal score pe pehla timestamp aage sort ho. Dhyan: Redis scores doubles hain, sirf 2^53 tak exact, to score + timestamp ranges us budget me rakho (millis ki jagah seconds).
*Trade-off:* composite O(log N) par precision ceiling; `ZCOUNT` me precision limit nahi par har rank read pe ek extra Redis call.

### 9.3 Crores users: sharding
**Requirement:** write burst + memory scale karna bina rank latency todey.
Leaderboard shard karna zyada data se mushkil hai kyunki rank inherently global hai. Do schemes. **Hash by `user_id`** writes barabar spread karta hai, par global rank ko har shard se count chahiye (scatter-gather) aur top N har shard ke top N ka merge — reads mehenge. **Score buckets (range)** — shard 1 = 0–100, shard 2 = 100–500, etc. — to "my rank" = local rank + mujhse upar ke shards ke cached counts, aur top N sirf top shard se. Pecha: badhta score player ko shards ke beech move karta hai (remove + add), aur uneven distribution skew banata hai, isliye bucket boundaries actual distribution se set karo. Pragmatic escape hatch: long tail ko **approximate rank** ("top 35%"), exact ranks sirf top ~10K ke liye jinhe parwah hai.
*Trade-off:* har scheme rank queries complex banata hai, isliye shard tabhi jab ek single node na jhele — 2 GB pe nahi, jo ek node me fit hai.

### 9.4 Updates ka pipeline, durability aur boards
**Requirement:** exactly-once scoring aur Redis crash ke baad rebuild.
Kafka at-least-once hai, to event do baar aa sakta hai — double-counted score galat winner. Worker `SET seen:{eventId} NX` se guard karta hai: key ho to process ho chuka → skip. Burst me ~200 ms batch karke ek user ke deltas ek pipelined `ZINCRBY` me jodta hai, jo 5 lakh/sec ko ek node ke andar rakhta hai. Durability do tareeke: Cassandra har user ka absolute total rakhta hai, to crashed Redis ko `user_scores` scan + batch-`ZADD` se rebuild; ya Kafka offset se replay. Kai time windows = kai keys — ek event `global:daily:2026-10-03` aur `global:weekly:2026-W40` dono pe `ZINCRBY` — har board end ke 7 din baad `EXPIRE`, pehle S3 snapshot.
*Trade-off:* batching ~200 ms freshness leti hai (invisible) badle me Redis ops 5–10x kam — saaf jeet.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Redis sorted set** | O(log N) update/rank, top N built-in | **SQL ORDER BY / COUNT:** crores rows scan. **Elasticsearch:** rank natural nahi. Sacrifice: RAM, durability alag |
| **Kafka** for events | 5 lakh/sec burst, replay, per-user order | **Direct Redis:** burst overload. **SQS:** no replay/order. Sacrifice: Kafka ops, 1–5 sec lag |
| **Cassandra durable copy** | Lakhs writes/sec, key access, prize audit | **Postgres:** heavy sharding. **Sirf Redis + AOF:** prize ke liye risky. Sacrifice: ek aur DB |
| **eventId dedup** | At-least-once pe exactly-once score | **No dedup:** double points. Sacrifice: extra Redis write/event |
| **Score-bucket sharding** (huge scale) | Top N ek shard, rank = local + upar ke counts | **Hash sharding:** scatter-gather. Sacrifice: shard change, skew |
| **Top N cache 1 sec** | Sab ke liye same, reads 100x kam | **Har request Redis:** bekaar load. Sacrifice: 1 sec purana |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Redis node crash | Board gayab | Replica failover; worst case Cassandra rebuild / Kafka replay |
| Worker crash | Event aadha | Offset commit baad me, dedup se retry safe |
| Hot board (IPL final) | Ek key pe burst | Worker batching, read replicas, top N cache |
| Kafka lag | Board 30 sec purana | Consumers/partitions badhao, lag alert |
| Fake scores | Galat winner | Score sirf server-side Match Service se |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **WebSocket push** top 10 changes, polling ki jagah
- **Friends leaderboard:** `ZMSCORE` se laake sort, ya per-user small ZSET
- **Percentile rank** neeche walon ke liye, exact sirf top 10K
- **Final freeze:** board read-only, snapshot se prizes

## Step 13: Interviewer ke likely follow-up sawal

- "Redis memory se bada?" → score-bucket sharding, ya boards Redis Cluster pe spread
- "Penalty?" → negative `ZINCRBY`, same pipeline
- "Exactly-once?" → eventId dedup + idempotent upsert
- "Dense ya competition rank?" → `ZCOUNT` se competition; business se poochho
- "Last week ka rank 1?" → S3 snapshot, Redis nahi
- **Senior signal:** asli bottleneck ek hot board key (IPL final). Redis shard single-threaded → worker aggregation, read replicas, top-N cache, Kafka lag pe freshness SLO alert.

## 2-minute recap (interview se pehle ye padho)

> Har board ek Redis ZSET. Events Kafka se (5 lakh/sec burst + replay). Worker: `eventId` dedup, 200 ms batch, `ZINCRBY`, naya total Cassandra me (rebuild ke liye). Top N `ZREVRANGE 0 99` (1 sec cache), my rank `ZREVRANK`, neighbours range. Ties: composite score ya `ZCOUNT`. 2 crore ≈ 2 GB fit; bahut bade scale pe score-bucket sharding. Daily/weekly alag keys + TTL, end pe snapshot.

## Checklist

- [ ] SQL `COUNT/ORDER BY` kyun fail hota hai bata sakta hoon
- [ ] ZINCRBY, ZREVRANK, ZREVRANGE se top N aur my rank bata sakta hoon
- [ ] Ties ke dono approaches samjha sakta hoon
- [ ] Score-bucket vs hash sharding ka trade-off bata sakta hoon
- [ ] Kafka + dedup se exactly-once scoring explain kar sakta hoon
- [ ] Redis crash pe rebuild aur daily/weekly boards ka design bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
