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

**In one line:** millions of players' scores change in real time during a match, and every player must instantly see the **top 100** and **their own rank** — across daily, weekly and per-contest boards. On Dream11 during an IPL final, a single wicket updates lakhs of fantasy teams at once, and everyone refreshes to see where they stand.

**What's being tested:** reaching for the right data structure instead of brute-forcing with SQL. A naive `ORDER BY score` or `COUNT(*) WHERE score > mine` scans tens of millions of rows per query and dies at 200K QPS — so the answer is a Redis sorted set that ranks in O(log N). Around that: a 500K-updates/sec burst on one hot key, exactly-once scoring (prize money depends on it), ties, and sharding when a board outgrows a node.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Leaderboard" sounds simple, but scope choices decide the data model. Each answer moves the design:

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

**Non-functional (in priority order)** — tells the interviewer what you trade when they conflict:
1. **Correctness first.** Every event counts exactly once — real prize money is paid off the final ranking, so a double-counted run hands someone's prize to the wrong player.
2. **Read latency.** Top N + "my rank" p99 < 50 ms — everyone opens the board at the same dramatic moment; a slow board feels broken.
3. **Freshness.** The board can lag the match 1–5 sec (async pipeline fine) — nobody tells a 2-sec-old rank from live, but they tell a frozen one.
4. **Scale:** 20M users/contest, 500K updates/sec, 200K reads/sec (Step 3).
5. **Durability:** survive a Redis crash.

**CAP choice:** live board → **availability + eventual consistency** (1–5 sec stale rank is fine during play). At contest end a strongly consistent **final freeze** snapshot; prizes paid strictly from that — the one moment correctness matters is handled off the fast live path.

## Step 3: Estimation (only what changes the design)

The numbers overturn the obvious assumption that memory or storage is the hard part:

- **Memory is a non-issue** — ~100 bytes/entry × 20M ≈ **2 GB**, fits one Redis node. So we *don't* shard for size, only later if a key gets too hot.
- **The write burst on one key is the enemy** — a single wicket updates every contest's fantasy teams at once, a **500K-updates/sec** spike vs ~100K ops/sec per node. So the worker must **batch** many deltas per user into one `ZINCRBY`, and at the extreme **shard** the board.
- **Reads are high but cacheable** — ~200K QPS of "my rank", but the top 100 is identical for everyone → caching it 1 sec collapses the vast majority to one cached response.

> **Say:** "Memory isn't the problem at 2 GB — the problems are the 500K/sec write burst on one key and 200K QPS of reads. So I cache the top N and batch/shard the writes."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Board | id (`contest:123`, `global:daily:2026-10-03`), type, start_at, end_at |
| ScoreEvent | event_id, user_id, board_id, delta, ts |
| UserScore | board_id, user_id, score, updated_at (durable copy in the DB) |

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
POST /boards/{boardId}/scores {userId, delta, eventId}   → 202 (internal, from game service)
GET  /boards/{boardId}/top?n=100                         → [{rank, userId, score}]
GET  /boards/{boardId}/rank/{userId}                     → {rank, score}
GET  /boards/{boardId}/around/{userId}?k=5               → 5 above + 5 below
```

## Step 6: High-level design

Build the simplest thing and let the IPL-final burst knock it over:

- **v1:** each score event does a synchronous `ZINCRBY` on the board's Redis sorted set + an `UPSERT` into Postgres `user_scores` for durability. Reads are `ZREVRANGE`/`ZREVRANK` off Redis. Enough up to a few thousand updates/sec, and the read path never changes. Now break the write path:
- **A 500K/sec wicket burst overwhelms synchronous writes** (can't block on 500K round-trips/sec; a lagging consumer drops events) → events on **Kafka**, partitioned by `user_id` (ordering), with replay to rebuild.
- **500K individual `ZINCRBY`s still exceed one node** → a **Score Worker** consumes, dedups by `eventId`, and **batches** 200 ms of deltas — one user's points into a single pipelined `ZINCRBY`, cutting Redis ops 5–10x.
- **Postgres can't take lakhs of durable writes/sec** → durable copy to **Cassandra** `user_scores` (key access, linear write scaling); exists only to rebuild Redis, not to serve reads.
- **200K read QPS would still hammer Redis** → front the Leaderboard Service with a **1 sec top-N cache** (top 100 is the same for everyone).
- **Finished boards shouldn't sit in RAM, and prizes need a permanent record** → an **Archiver** cron snapshots the final board to **S3** at board end.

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

**Flow:** The Game/Match Service publishes every score event to **Kafka**, partitioned by `user_id` so a user's events process in order (scores are cumulative). The Score Worker consumes, dedups by `eventId` (a redelivery can't double-count), sums 200 ms of a user's deltas into one pipelined `ZINCRBY` on the **Redis ZSET boards**, and writes the new absolute total to **Cassandra**. A rank read hits the Leaderboard Service → **top-N cache (1 sec)** first (absorbs most of the 200K QPS); a miss or specific user's rank → **Redis ZSET** `ZREVRANGE`/`ZREVRANK`. At board end an Archiver cron snapshots the final board from Redis to **S3**, then the board expires from RAM.

**What lives where:** **Kafka score events** = durable log absorbing the 500K/sec burst, decoupling game service from worker; `user_id` partition guarantees per-user ordering, retained log lets us **replay** to rebuild Redis. **Redis ZSET boards** = live leaderboard, the only thing on the read path; O(log N) updates/ranks + built-in top-N, exactly what the 50 ms SLO needs and SQL can't. **Cassandra user_scores** = durable copy, sized for lakhs of key-access writes/sec post-batching; serves no hot reads, exists to rebuild Redis + audit prizes. **Top-N cache (1 sec)** = in-process top 100 (same for everyone), ~100x fewer Redis reads for 1 sec of unnoticed staleness. **S3 snapshots** = permanent final standings for history + payout.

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

**Why not one database?** Serving and durability pull apart. The read path needs rank-of-a-member under 50 ms at 200K QPS — only a sorted set gives that (SQL `ORDER BY`/`COUNT` scans tens of millions of rows). But Redis alone is risky for prize-deciding data, so the durable copy goes to Cassandra, sized for the post-batching write rate, key access, no joins. The worker writes the *new absolute total* from `ZINCRBY`, not a raw delta, making the Cassandra write idempotent — a retry overwrites with the same value. (Below ~10K writes/sec, plain Postgres would do; Cassandra earns it on the burst.) One API detail: `ZREVRANK` is 0-based, so the API adds 1 for a human rank.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Why not SQL, why a sorted set?
**Requirement:** "my rank" p99 < 50 ms under ~200K QPS.
The decision the whole design turns on. Rank is "how many players score higher than me" = SQL `SELECT COUNT(*) FROM scores WHERE score > my_score`, which scans tens of millions of rows per answer — even indexed, too slow at 200K QPS. A Redis sorted set is purpose-built: skip list + hash, `ZINCRBY`/`ZREVRANK` in O(log N), `ZREVRANGE 0 99` in O(log N + 100). So top 100 = one `ZREVRANGE board:c123 0 99 WITHSCORES`, neighbours = "get rank r, then `ZREVRANGE board r-5 r+5`".
*Trade-off:* the board lives in RAM (≈ 2 GB/contest) and we give up SQL's ad-hoc queries — but rank becomes logarithmic, the only way to hit the SLO.

### 9.2 How will you handle ties?
**Requirement:** a deterministic, defensible rank when prizes are on the line.
Ties aren't a corner case when money's involved — same-score players need a rule, a business decision, so ask. **Same score = same rank** (competition ranking) → compute directly: rank = `ZCOUNT board (score +inf` + 1, one more than the strictly-higher count. **First to reach the score ranks higher** → bake the tiebreak into a composite score: `score * 10^10 + (MAX_TS - ts)`, so an earlier timestamp sorts ahead at equal score. Caveat: Redis scores are doubles, exact only to 2^53, so keep score + timestamp ranges in that budget (seconds not millis).
*Trade-off:* composite is O(log N) but has the precision ceiling; `ZCOUNT` has no precision limit but costs an extra Redis call per rank read.

### 9.3 Tens of millions of users: sharding
**Requirement:** scaling the write burst + memory without destroying rank latency.
Sharding a leaderboard is harder than most data because rank is inherently global. Two schemes. **Hash by `user_id`** spreads writes evenly, but global rank needs a count from every shard (scatter-gather) and top N is a merge of each shard's top N — reads get expensive. **Score buckets (range)** — shard 1 = 0–100, shard 2 = 100–500, etc. — so "my rank" = local rank + cached counts of shards above me, and top N comes from only the top shard. Catch: a rising score moves a player between shards (remove + add), and uneven distribution creates skew, so set bucket boundaries from the actual distribution. A pragmatic escape hatch: serve an **approximate rank** ("top 35%") to the long tail, exact ranks only for the top ~10K who care.
*Trade-off:* every scheme makes rank queries more complex, so shard only when a single node can't cope — not at 2 GB, which fits one node.

### 9.4 Update pipeline, durability and boards
**Requirement:** exactly-once scoring + rebuild after a Redis crash.
Kafka is at-least-once, so an event can arrive twice — a double-counted score is a wrong winner. The worker guards with `SET seen:{eventId} NX`: key exists → already processed → skip. During a burst it also batches ~200 ms and sums a user's deltas into one pipelined `ZINCRBY`, keeping 500K/sec within one node. Durability two ways: Cassandra holds each user's absolute total, so a crashed Redis is rebuilt by scanning `user_scores` + batch-`ZADD`; or replay from a Kafka offset. Multiple time windows = multiple keys — one event `ZINCRBY`s both `global:daily:2026-10-03` and `global:weekly:2026-W40` — each board `EXPIRE`d 7 days after end, snapshot to S3 first.
*Trade-off:* batching costs ~200 ms of freshness (invisible) for 5–10x fewer Redis ops — a clear win.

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
