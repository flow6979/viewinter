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

**Ek line me:** match ke dauraan laakhon players ke scores real-time me badalte hain, aur har player ko **top 100** aur **apna rank** turant dikhna chahiye — daily, weekly aur per-contest boards pe. Dream11 pe IPL final me ek wicket laakhon fantasy teams ke scores ek saath update kar deti hai, aur sab refresh karke dekhte hain wo kahan hain.

**Interviewer asal me kya dekhta hai:** kya tum sahi data structure uthate ho ya SQL se brute-force karte ho. Naive `ORDER BY score` ya `COUNT(*) WHERE score > mine` har query pe crores rows scan karta hai aur 200K QPS pe mar jaata hai — to asli jawab ek Redis sorted set hai jo rank O(log N) me deta hai. Us core ke aas-paas wo dekhna chahte hain ki tum ek hot key pe 500K-updates/sec write burst, exactly-once scoring (kyunki prize money ispe depend karti hai), ties, aur board node se bada hone pe sharding sambhal sakte ho.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Leaderboard" simple lagta hai, par scope ke choices data model decide karte hain, isliye pehle unhe pakdo. Neeche har jawab design badalta hai:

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

**Non-functional (priority order me).** Order jaan-boojh ke hai kyunki jab takrayein to interviewer ko pata chalta hai tum kya trade karoge:
1. **Correctness pehle.** Har score event exactly ek baar count ho, kyunki asli prize money final ranking se di jaati hai — ek double-counted run kisi aur ka prize galat player ko de sakta hai.
2. **Read latency.** Top N aur "my rank" p99 < 50 ms, kyunki sab ek hi dramatic moment pe board kholte hain aur slow board toota lagta hai.
3. **Freshness.** Board live match se 1–5 sec peeche ho sakta hai — async pipeline chalega — kyunki 2-second-purana rank live se koi pehchan nahi sakta, par frozen pehchan lega.
4. **Scale:** 2 crore users/contest, 5 lakh updates/sec, 2 lakh reads/sec (Step 3).
5. **Durability:** board Redis crash se bach jaaye.

**CAP choice:** live board → **availability + eventual consistency** — khel ke dauraan 1–5 sec stale rank bilkul chalega. Par contest end pe hum ek strongly consistent **final freeze** snapshot lete hain, aur prizes bilkul usi se di jaati hain, to wo ek moment jaha correctness sach me maayne rakhti hai fast live path se alag handle hota hai.

## Step 3: Estimation (sirf jo design badle)

Har number tabhi tak nikalo jab tak wo kuch decide na kare. Yahan numbers us obvious assumption ko ulat dete hain ki memory ya storage mushkil hissa hai:

- **Memory issue hai hi nahi — poora board RAM me fit.** ~100 bytes/entry pe 2 crore players sirf ≈ **2 GB** hain, jo ek single Redis node me aaraam se baith-te hain. To hum size ke liye shard *nahi* karte; shard sirf tab karte hain jab ek key bahut hot ho jaaye.
- **Ek key pe write burst asli dushman hai.** Ek wicket us match ke har contest ki fantasy teams ek saath update karti hai — ek **5 lakh-updates/sec** spike. Ek Redis node ~1 lakh ops/sec handle karta hai, to unhe ek-ek karke apply nahi kar sakte; worker ko per-user kai deltas ko ek `ZINCRBY` me **batch** karna padta hai, aur extreme pe board ko **shard** karna padta hai.
- **Reads zyada hain par cacheable.** ~2 lakh QPS "my rank" reads board pe aate hain, par top 100 har viewer ke liye bilkul same hai — to use 1 sec cache karna zyada tar reads ko ek cached response me samet deta hai.

> **Bolo:** "2 GB pe memory problem nahi — problems hain 5 lakh/sec write burst ek key pe aur 2 lakh QPS reads. Isliye top N cache karta hoon aur writes batch/shard karta hoon."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Board | id (`contest:123`, `global:daily:2026-10-03`), type, start_at, end_at |
| ScoreEvent | event_id, user_id, board_id, delta, ts |
| UserScore | board_id, user_id, score, updated_at (DB me durable copy) |

```mermaid
erDiagram
  BOARD ||--o{ SCORE_EVENT : receives
  BOARD ||--o{ USER_SCORE : holds
  SCORE_EVENT ||--o{ USER_SCORE : updates
```

## Step 5: APIs

```http
POST /boards/{boardId}/scores {userId, delta, eventId}   → 202 (internal, game service se)
GET  /boards/{boardId}/top?n=100                         → [{rank, userId, score}]
GET  /boards/{boardId}/rank/{userId}                     → {rank, score}
GET  /boards/{boardId}/around/{userId}?k=5               → 5 upar + 5 neeche
```

## Step 6: High-level design

Sabse simple cheez banao aur IPL-final burst se use todo, har hissa tabhi add karo jab koi number force kare.

**v1 — strawman.** Har score event pe game service board ke Redis sorted set pe ek synchronous `ZINCRBY` karta hai aur durability ke liye Postgres `user_scores` table me ek `UPSERT`. Reads seedha Redis se `ZREVRANGE`/`ZREVRANK`. Ye sach me kuch hazaar updates/sec tak kaafi hai, aur read path yahan se badalta hi nahi. Ab write path todo:

1. **5 lakh/sec wicket burst synchronous writes ko doba deta hai.** Game service ek second me 5 lakh Redis+Postgres round-trips pe block nahi kar sakta, aur peeche padne wala consumer events drop kar dega. → Events **Kafka** pe daalo, `user_id` se partitioned taaki har user ke events ordered rahein, baad me rebuild ke liye replay available.
2. **5 lakh individual `ZINCRBY` apply karna fir bhi ek Redis node se zyada hai.** → Ek **Score Worker** stream consume karta hai, `eventId` se dedup karta hai, aur 200 ms ke deltas **batch** karta hai — ek user ke saare points ek `ZINCRBY` me jod ke pipeline karta hai, Redis ops 5–10x kam.
3. **Postgres bhi lakhs durable writes/sec nahi leta.** → Durable copy **Cassandra** `user_scores` me likho (key access, linear write scaling); ye sirf isliye hai ki Redis rebuild ho sake, reads serve karne ke liye nahi.
4. **2 lakh read QPS fir bhi Redis ko hammer karega.** → Leaderboard Service ke aage ek **1 sec top-N cache** lagao, kyunki top 100 sab ke liye same hai.
5. **Khatam boards hamesha RAM me nahi baithne chahiye, aur prizes ko permanent record chahiye.** → Ek **Archiver** cron board end pe final board ka snapshot **S3** me leta hai history aur prize settlement ke liye.

Isi reasoning se ye architecture banta hai:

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

**Ek score aur ek read ko diagram me chalao:**
1. **Score write (async).** Game/Match Service har score event **Kafka** pe publish karta hai, `user_id` se partitioned taaki ek user ke events hamesha order me process hon (zaroori, kyunki scores cumulative hain).
2. **Worker.** Score Worker stream consume karta hai, har event ko `eventId` se dedup karta hai (taaki Kafka redelivery double-count na kare), ek user ke 200 ms deltas ek `ZINCRBY` me jodta hai, unhe **Redis ZSET boards** me pipeline karta hai, aur naya absolute total durability ke liye **Cassandra** me likhta hai.
3. **Rank read.** Client Leaderboard Service ko hit karta hai, jo pehle **top-N cache (1 sec)** dekhta hai — hit turant return aur 2 lakh QPS ka zyada tar absorb. Miss, ya kisi specific user ka rank, **Redis ZSET** pe `ZREVRANGE`/`ZREVRANK` jaata hai.
4. **Archive (background).** Board end pe Archiver cron **Redis** se final board snapshot **S3** me leta hai history aur prize settlement ke liye, phir board RAM se expire ho sakta hai.

**Kya kahan rehta hai, aur kyun:**
- **Kafka score events** — durable log jo 5 lakh/sec burst absorb karta hai aur game service ko worker se decouple karta hai. `user_id` se partition per-user ordering guarantee karta hai, aur retained log se hum crash ke baad Redis rebuild karne ko **replay** kar sakte hain.
- **Redis ZSET boards** — live leaderboard aur read path pe ek hi cheez. Sorted set O(log N) updates aur ranks aur built-in top-N deta hai, bilkul wahi jo 50 ms read SLO ko chahiye aur jo SQL nahi kar sakta.
- **Cassandra user_scores** — har user ke score ki durable copy, batching ke baad bhi lakhs key-access writes/sec ke liye sized. Ye hot path pe koi read serve nahi karta; sirf isliye hai ki Redis rebuild ho sake aur prizes audit ho sakein.
- **Top-N cache (1 sec)** — top 100 ka in-process cache, jo har viewer ke liye same hai, Redis reads ~100x kam karta hai badle me 1 sec staleness jo koi notice nahi karta.
- **S3 snapshots** — final standings ka permanent record history aur prize payout ke liye, jaha sasta immutable storage sahi fit hai.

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

**Sab kuch ek database me kyun nahi?** Kyunki serving aur durability yahan ulte kheenchte hain. Read path ko rank-of-a-member 50 ms se kam me 2 lakh QPS pe chahiye, aur wo sirf sorted set deta hai — SQL `ORDER BY`/`COUNT` har request pe crores rows scan karta. Par Redis akele prize-deciding data ka risky ghar hai, isliye durable copy Cassandra me jaati hai, post-batching write rate ke liye sized, simple key access aur koi join nahi. Worker `ZINCRBY` ka lautaya *naya absolute total* likhta hai, raw delta nahi, jisse Cassandra write idempotent ban jaata hai — retried event same value se overwrite karta hai, double-add nahi. (Chhote scale pe, ~10K writes/sec se neeche, plain Postgres durable copy ke liye theek rehta; Cassandra sirf burst ki wajah se jagah banata hai.) Ek API detail bolne layak: `ZREVRANK` 0-based hai, isliye API human rank lautane se pehle +1 karta hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 SQL kyun nahi, sorted set kyun?
**Kaunsi requirement:** "my rank" p99 < 50 ms ~2 lakh QPS pe.
Yahi wo decision hai jispe poora design tika hai, isliye zor se reason karo. Rank asal me "mujhse zyada score wale kitne players hain" hai, jo SQL me `SELECT COUNT(*) FROM scores WHERE score > my_score` hai — aur wo ek jawab ke liye crores rows scan karta hai. Index ke saath bhi 2 lakh QPS pe bahut slow; database bas mar jaata hai. Redis sorted set bilkul isi ke liye bana hai: andar se skip list + hash, ye `ZINCRBY` aur `ZREVRANK` O(log N) me aur `ZREVRANGE 0 99` O(log N + 100) me karta hai. To top 100 ek `ZREVRANGE board:c123 0 99 WITHSCORES` hai, aur neighbours view "mera rank r lo, phir `ZREVRANGE board r-5 r+5`" hai.
*Trade-off:* board RAM me rehna padta hai (≈ 2 GB/contest) aur hum SQL ki ad-hoc query flexibility chhod dete hain — par badle me rank full scan ke bajaye logarithmic operation ban jaata hai, jo latency SLO hit karne ka ek hi tareeka hai.

### 9.2 Ties kaise handle karoge?
**Kaunsi requirement:** jab prize daanv pe ho to ek deterministic, defensible rank.
Jab paisa juda ho to ties corner case nahi — same score wale do players ko ek rule chahiye, aur sahi rule ek business decision hai, isliye poochho. Agar rule **same score = same rank** (competition ranking) hai, to seedha compute karo: player ka rank `ZCOUNT board (score +inf` + 1 hai, yaani strictly-higher scores ki ginti se ek zyada. Agar rule **jo pehle score tak pahunche wo upar** hai, to tiebreak ko score me hi daalo ek composite se: `score * 10^10 + (MAX_TS - ts)`, taaki equal score pe pehle wala timestamp aage sort ho. Dhyan precision ka — Redis scores doubles hain, sirf 2^53 tak exact — isliye score aur timestamp ranges us budget me rakhne padte hain (millis ki jagah seconds, jaise).
*Trade-off:* composite approach O(log N) hai par wo precision ceiling hai; `ZCOUNT` approach me precision limit nahi par har rank read pe ek extra Redis call lagta hai.

### 9.3 Crores users: sharding
**Kaunsi requirement:** write burst aur memory scale karna bina rank latency todey.
Leaderboard ko shard karna zyada data shard karne se mushkil hai, kyunki rank inherently ek global sawal hai. Do schemes hain, har ek ki alag dard. **Hash by `user_id`** writes barabar spread karta hai, par ab global rank ko har shard se count chahiye (scatter-gather) aur top N har shard ke top N ka merge hai — reads mehenge. Iske bajaye **score buckets (range)** — shard 1 me 0–100, shard 2 me 100–500, aur aise — to "my rank" mera local rank + mujhse upar ke saare shards ke cached counts hai, aur top N sirf top shard se aata hai. Pecha ye ki badhta score player ko shards ke beech move karta hai (ek remove + add), aur uneven score distribution skew banata hai, isliye bucket boundaries actual distribution se set karte ho. Scale ke liye ek pragmatic escape hatch: long tail ko **approximate rank** ("top 35%") do aur exact ranks sirf top ~10K ke liye jinhe sach me parwah hai.
*Trade-off:* har sharding scheme rank queries ko complex banata hai, isliye shard tabhi karo jab ek single node sach me na jhele — 2 GB pe nahi, jo ek node me aaraam se fit hai.

### 9.4 Updates ka pipeline, durability aur boards
**Kaunsi requirement:** exactly-once scoring aur Redis crash ke baad rebuild kar paana.
Kafka at-least-once hai, to same event do baar deliver ho sakta hai — aur double-counted score galat winner hai. Worker iske khilaf `SET seen:{eventId} NX` se guard karta hai: key pehle se ho to event process ho chuka tha, so skip. Burst me worker ~200 ms ke events bhi batch karta hai aur ek user ke deltas ek pipelined `ZINCRBY` me jodta hai, jo 5 lakh/sec ko ek Redis node ke andar rakhta hai. Durability do tareeke se cover hoti hai: kyunki Cassandra har user ka absolute total rakhta hai, crashed Redis ko `user_scores` scan karke batch-`ZADD` se rebuild karte hain; ya Kafka offset se replay. Kai time windows bas kai keys hain — ek event `global:daily:2026-10-03` aur `global:weekly:2026-W40` dono pe `ZINCRBY` karta hai — aur har board khatam hone ke 7 din baad `EXPIRE` hota hai, pehle S3 me snapshot le ke.
*Trade-off:* batching ~200 ms freshness leti hai, jo users ko invisible hai, badle me Redis ops 5–10x kam — is scale pe saaf jeet.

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
