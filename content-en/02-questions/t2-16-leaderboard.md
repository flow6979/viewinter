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

**In one line:** millions of players' scores change in real time during a match, and every player must instantly see the **top 100** and **their own rank** — across daily, weekly and per-contest boards. On Dream11 during an IPL final, a single wicket updates the scores of lakhs of fantasy teams at once, and everyone refreshes to see where they stand.

**What the interviewer is really testing:** whether you reach for the right data structure instead of brute-forcing it with SQL. A naive `ORDER BY score` or `COUNT(*) WHERE score > mine` scans tens of millions of rows per query and dies at 200K QPS — so the real answer is a Redis sorted set that does rank in O(log N). Around that core, they want to see you handle a 500K-updates/sec write burst on one hot key, exactly-once scoring (because prize money depends on it), ties, and sharding when a board outgrows a node.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Leaderboard" sounds simple, but the scope choices decide the data model, so nail them down first. Each answer below moves the design:

| You ask | Typical answer | Impact on design |
|---|---|---|
| "Global board or per contest?" | Per contest + global daily/weekly | Each board is its own ZSET key |
| "Users per board?" | Big contest ~20M | ~2 GB, fits one node but hot; discuss sharding |
| "Increment or overwrite score?" | Points added per event (a run scored) | `ZINCRBY`, events from Kafka |
| "Ties?" | First to arrive is higher, or same rank | Composite score |
| "Besides rank?" | Top 100 + my rank + 10 around me | `ZREVRANK`, `ZREVRANGE` |

> **Say:** "Each board is a Redis sorted set, updates come via Kafka, the DB is only for durability and history. The whole read path is Redis."

## Step 2: Requirements

**Functional**
1. Users should be able to see their score rise on a game event (the system increments it)
2. Users should be able to see a board's top N (say 100)
3. Users should be able to see their rank and the users around them
4. Users should be able to see daily, weekly, per-contest boards (old ones archived)

**Out of scope:** scoring rules, friends leaderboard, prize payout, anti-cheat ML.

**Non-functional (in priority order).** The order is deliberate because it tells the interviewer what you'll trade when they conflict:
1. **Correctness first.** Every score event must count exactly once, because real prize money is paid off the final ranking — a double-counted run can hand someone else's prize to the wrong player.
2. **Read latency.** Top N and "my rank" at p99 < 50 ms, because everyone opens the board at the same dramatic moment and a slow board feels broken.
3. **Freshness.** The board can lag the live match by 1–5 sec — an async pipeline is fine — because nobody can tell a 2-second-old rank from a live one, but they can tell a frozen one.
4. **Scale:** 20M users/contest, 500K updates/sec, 200K reads/sec (Step 3).
5. **Durability:** the board must survive a Redis crash.

**CAP choice:** the live board chooses **availability + eventual consistency** — a 1–5 sec stale rank is perfectly acceptable during play. But at contest end we take a strongly consistent **final freeze** snapshot, and prizes are paid strictly from that, so the one moment correctness truly matters is handled separately from the fast live path.

## Step 3: Estimation (only what changes the design)

Compute each number only until it decides something. Here the numbers overturn the obvious assumption that memory or storage is the hard part:

- **Memory is a non-issue — the whole board fits in RAM.** At ~100 bytes per entry, 20M players is only ≈ **2 GB**, which sits comfortably in a single Redis node. So we do *not* shard for size; we only shard later if one key gets too hot.
- **The write burst on one key is the real enemy.** A single wicket updates the fantasy teams in every contest of that match at once — a **500K-updates/sec** spike. One Redis node handles ~100K ops/sec, so we can't apply those one-by-one; the worker must **batch** many deltas per user into one `ZINCRBY`, and at the extreme we **shard** the board.
- **Reads are high but cacheable.** ~200K QPS of "my rank" reads land on the board, but the top 100 is identical for every viewer — so caching it for 1 sec collapses the vast majority of reads to a single cached response.

> **Say:** "Memory isn't the problem at 2 GB — the problems are the 500K/sec write burst on one key and 200K QPS of reads. So I cache the top N and batch/shard the writes."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Board | id (`contest:123`, `global:daily:2026-10-03`), type, start_at, end_at |
| ScoreEvent | event_id, user_id, board_id, delta, ts |
| UserScore | board_id, user_id, score, updated_at (durable copy in the DB) |

```mermaid
erDiagram
  BOARD ||--o{ SCORE_EVENT : receives
  BOARD ||--o{ USER_SCORE : holds
  SCORE_EVENT ||--o{ USER_SCORE : updates
```

## Step 5: APIs

```http
POST /boards/{boardId}/scores {userId, delta, eventId}   → 202 (internal, from game service)
GET  /boards/{boardId}/top?n=100                         → [{rank, userId, score}]
GET  /boards/{boardId}/rank/{userId}                     → {rank, score}
GET  /boards/{boardId}/around/{userId}?k=5               → 5 above + 5 below
```

## Step 6: High-level design

Build the simplest thing and let the IPL-final burst knock it over, adding each piece only when a number forces it.

**v1 — the strawman.** On each score event the game service does a synchronous `ZINCRBY` on the board's Redis sorted set and an `UPSERT` into a Postgres `user_scores` table for durability. Reads are `ZREVRANGE`/`ZREVRANK` straight off Redis. This is genuinely enough up to a few thousand updates/sec, and the read path never changes from here. Now break the write path:

1. **A 500K/sec wicket burst overwhelms synchronous writes.** The game service can't block on 500K Redis+Postgres round-trips in a second, and a consumer that falls behind would drop events. → Put the events on **Kafka**, partitioned by `user_id` so each user's events stay ordered, with replay available to rebuild later.
2. **Applying 500K individual `ZINCRBY`s still exceeds one Redis node.** → A **Score Worker** consumes the stream, dedups by `eventId`, and **batches** 200 ms of deltas — summing all of one user's points into a single `ZINCRBY` and pipelining them, cutting Redis ops 5–10x.
3. **Postgres can't take lakhs of durable writes/sec either.** → Write the durable copy to **Cassandra** `user_scores` (key access, linear write scaling); it exists only so we can rebuild Redis, not to serve reads.
4. **200K read QPS would still hammer Redis.** → Front the Leaderboard Service with a **1 sec top-N cache**, since the top 100 is the same for everyone.
5. **Finished boards shouldn't sit in RAM forever, and prizes need a permanent record.** → An **Archiver** cron snapshots the final board to **S3** at board end for history and prize settlement.

That reasoning produces this architecture:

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

**Walk one score and one read through it:**
1. **Score write (async).** The Game/Match Service publishes every score event to **Kafka**, partitioned by `user_id` so a single user's events are always processed in order (critical, since scores are cumulative).
2. **Worker.** The Score Worker consumes the stream, dedups each event by `eventId` (so a Kafka redelivery can't double-count), sums 200 ms of a user's deltas into one `ZINCRBY`, pipelines those into the **Redis ZSET boards**, and writes the new absolute total to **Cassandra** for durability.
3. **Rank read.** A client hits the Leaderboard Service, which checks the **top-N cache (1 sec)** first — a hit returns instantly and absorbs most of the 200K QPS. A miss, or a specific user's rank, goes to the **Redis ZSET** as `ZREVRANGE`/`ZREVRANK`.
4. **Archive (background).** At board end an Archiver cron snapshots the final board from **Redis** to **S3** for history and prize settlement, then the board can be expired from RAM.

**What lives where, and why:**
- **Kafka score events** — the durable log that absorbs the 500K/sec burst and decouples the game service from the worker. Partitioning by `user_id` guarantees per-user ordering, and the retained log lets us **replay** to rebuild Redis after a crash.
- **Redis ZSET boards** — the live leaderboard and the only thing on the read path. A sorted set gives O(log N) updates and ranks and a built-in top-N, which is exactly what the 50 ms read SLO needs and what SQL cannot do.
- **Cassandra user_scores** — the durable copy of each user's score, sized for lakhs of key-access writes/sec even after batching. It serves no reads in the hot path; it exists purely so Redis can be rebuilt and prizes can be audited.
- **Top-N cache (1 sec)** — an in-process cache of the top 100, which is identical for every viewer, cutting Redis reads by ~100x at the cost of 1 sec of staleness nobody notices.
- **S3 snapshots** — the permanent record of final standings for history and prize payout, where cheap immutable storage is the right fit.

## Step 7: Main flow: score update and rank read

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

Three very different access patterns, three stores:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Live board | rank + top-N + increment, p99 < 50 ms, 200K reads/sec | **Redis ZSET** | O(log N) rank/update + built-in top-N; nothing else does rank this fast |
| Durable per-user score | lakhs of key-access writes/sec, read only to rebuild | **Cassandra** | linear write scaling, keyed access, no joins needed |
| Dedup keys | millions of tiny short-lived keys | **Redis STRING + TTL** | in-memory speed, native expiry |
| Final standings | written once at board end, read rarely (prizes, history) | **S3 snapshots** | cheap, immutable, perfect for an audit record |

```text
Redis:  board:{boardId}         ZSET  member=userId  score=composite
        seen:{eventId}          STRING (dedup, TTL 1 day)
Cassandra: user_scores(board_id, user_id, score, updated_at, PK((board_id), user_id))
S3:        final board snapshots + archived score events (audit)
```

**Why not one database for everything?** Because serving and durability pull in opposite directions here. The read path demands rank-of-a-member in under 50 ms at 200K QPS, and only a sorted set gives that — a SQL `ORDER BY`/`COUNT` would scan tens of millions of rows per request. But Redis alone is a risky home for prize-deciding data, so the durable copy goes to Cassandra, sized for the post-batching write rate with simple key access and no joins. The worker writes the *new absolute total* returned by `ZINCRBY` rather than a raw delta, which makes the Cassandra write idempotent — a retried event overwrites with the same value instead of double-adding. (At a smaller scale, below ~10K writes/sec, plain Postgres would be fine as the durable copy; Cassandra earns its place only because of the burst.) One API detail worth stating: `ZREVRANK` is 0-based, so the API adds 1 before returning a human rank.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Why not SQL, why a sorted set?
**Requirement it serves:** "my rank" at p99 < 50 ms under ~200K QPS.
This is the decision the whole design turns on, so reason it out loud. Rank is fundamentally "how many players have a higher score than me", which in SQL is `SELECT COUNT(*) FROM scores WHERE score > my_score` — and that scans tens of millions of rows for a single answer. Even with an index it's far too slow at 200K QPS; the database simply dies. A Redis sorted set is purpose-built for exactly this: internally a skip list plus a hash, it does `ZINCRBY` and `ZREVRANK` in O(log N) and `ZREVRANGE 0 99` in O(log N + 100). So the top 100 is one `ZREVRANGE board:c123 0 99 WITHSCORES`, and the neighbours view is "get my rank r, then `ZREVRANGE board r-5 r+5`".
*Trade-off:* the board has to live in RAM (≈ 2 GB/contest) and we give up SQL's ad-hoc query flexibility — but in exchange rank becomes a logarithmic operation instead of a full scan, which is the only way to hit the latency SLO.

### 9.2 How will you handle ties?
**Requirement it serves:** a deterministic, defensible rank when prizes are on the line.
Ties aren't a corner case when money is involved — two players on the same score need a rule, and the right one is a business decision, so ask. If the rule is **same score = same rank** (competition ranking), compute it directly: a player's rank is `ZCOUNT board (score +inf` + 1, i.e. one more than the number of strictly-higher scores. If the rule is **first to reach the score ranks higher**, bake the tiebreak into the score itself with a composite: `score * 10^10 + (MAX_TS - ts)`, so an earlier timestamp sorts ahead at equal score. The caveat is precision — Redis scores are doubles, exact only up to 2^53 — so you must keep the score and timestamp ranges within that budget (using seconds instead of millis, for instance).
*Trade-off:* the composite approach is O(log N) but has that precision ceiling; the `ZCOUNT` approach has no precision limit but costs an extra Redis call per rank read.

### 9.3 Tens of millions of users: sharding
**Requirement it serves:** scaling the write burst and memory without destroying rank latency.
Sharding a leaderboard is harder than sharding most data, because rank is inherently a global question. There are two schemes, each with a different pain. **Hash by `user_id`** spreads writes evenly, but now a global rank needs a count from every shard (scatter-gather) and the top N is a merge of each shard's top N — reads get expensive. **Score buckets (range)** instead — shard 1 holds 0–100, shard 2 holds 100–500, and so on — so "my rank" is my local rank plus the cached counts of all shards above me, and the top N comes from only the top shard. The catch is that a rising score moves a player between shards (a remove + add), and an uneven score distribution creates skew, so you set bucket boundaries from the actual distribution. A pragmatic escape hatch for scale is to serve an **approximate rank** ("top 35%") to the long tail and reserve exact ranks for the top ~10K who actually care.
*Trade-off:* every sharding scheme makes rank queries more complex, so shard only when a single node genuinely can't cope — not at 2 GB, which fits one node easily.

### 9.4 Update pipeline, durability and boards
**Requirement it serves:** exactly-once scoring plus the ability to rebuild after a Redis crash.
Kafka is at-least-once, so the same event can be delivered twice — and a double-counted score is a wrong winner. The worker guards against that with `SET seen:{eventId} NX`: if the key already exists, the event was processed, so it's skipped. During a burst the worker also batches ~200 ms of events and sums a user's deltas into a single pipelined `ZINCRBY`, which is what keeps 500K/sec within one Redis node. Durability is covered two ways: because Cassandra holds each user's absolute total, a crashed Redis is rebuilt by scanning `user_scores` and batch-`ZADD`-ing it back; alternatively we replay from a Kafka offset. Multiple time windows are just multiple keys — a single event does a `ZINCRBY` on both `global:daily:2026-10-03` and `global:weekly:2026-W40` — and each board is `EXPIRE`d 7 days after it ends, with a snapshot to S3 first.
*Trade-off:* batching costs ~200 ms of freshness, which is invisible to users, in exchange for 5–10x fewer Redis ops — a clear win at this scale.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Redis sorted set** | O(log N) update/rank, top N built in | **SQL ORDER BY / COUNT:** scans tens of millions of rows. **Elasticsearch:** rank not natural. Sacrifice: RAM, separate durability |
| **Kafka** for events | 500K/sec burst, replay, per-user order | **Direct Redis:** burst overload. **SQS:** no replay/order. Sacrifice: Kafka ops, 1–5 sec lag |
| **Cassandra durable copy** | Lakhs of writes/sec, key access, prize audit | **Postgres:** heavy sharding. **Only Redis + AOF:** risky for prizes. Sacrifice: one more DB |
| **eventId dedup** | Exactly-once score on at-least-once Kafka | **No dedup:** double points. Sacrifice: extra Redis write/event |
| **Score-bucket sharding** (huge scale) | Top N from one shard, rank = local + counts above | **Hash sharding:** scatter-gather. Sacrifice: shard changes, skew |
| **Top N cache 1 sec** | Same for all, 100x fewer reads | **Every request to Redis:** wasted load. Sacrifice: 1 sec old |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Redis node crash | Board gone | Replica failover; worst case Cassandra rebuild / Kafka replay |
| Worker crash | Event half done | Commit offset after, dedup makes retry safe |
| Hot board (IPL final) | Burst on one key | Worker batching, read replicas, top N cache |
| Kafka lag | Board 30 sec old | More consumers/partitions, lag alert |
| Fake scores | Wrong winner | Scores only from the server-side Match Service |

## Step 12: How to make it better (say this yourself at the end)

- **WebSocket push** of top 10 changes instead of polling
- **Friends leaderboard:** fetch with `ZMSCORE` and sort, or a small ZSET per user
- **Percentile rank** for users lower down, exact only for the top 10K
- **Final freeze:** board read-only, prizes from the snapshot

## Step 13: Likely follow-up questions

- "Redis bigger than memory?" → score-bucket sharding, or spread boards across Redis Cluster
- "Penalty?" → negative `ZINCRBY`, same pipeline
- "Exactly-once?" → eventId dedup + idempotent upsert
- "Dense or competition rank?" → competition via `ZCOUNT`; ask the business
- "Rank 1 last week?" → S3 snapshot, not Redis
- **Senior signal:** the real bottleneck is one hot board key (IPL final). A Redis shard is single-threaded → worker aggregation, read replicas, top-N cache, freshness-SLO alert on Kafka lag.

## 2-minute recap (read this before the interview)

> One Redis ZSET per board. Events via Kafka (500K/sec burst + replay). Worker: `eventId` dedup, 200 ms batch, `ZINCRBY`, new total to Cassandra (for rebuild). Top N `ZREVRANGE 0 99` (1 sec cache), my rank `ZREVRANK`, neighbours a range. Ties: composite score or `ZCOUNT`. 20M ≈ 2 GB fits; at very large scale score-bucket sharding. Daily/weekly as separate keys + TTL, snapshot at end.

## Checklist

- [ ] I can tell why SQL `COUNT/ORDER BY` fails
- [ ] I can explain top N and my rank with ZINCRBY, ZREVRANK, ZREVRANGE
- [ ] I can explain both approaches for ties
- [ ] I can tell the trade-off between score-bucket and hash sharding
- [ ] I can explain exactly-once scoring with Kafka + dedup
- [ ] I can explain the rebuild on Redis crash and the design of daily/weekly boards
- [ ] I can tell 3 trade-offs from the decision table without looking
