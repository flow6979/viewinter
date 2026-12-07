---
title: Design Distributed Job Scheduler (Cron at Scale)
order: 18
tier: 2
time: 20
patterns: [Leases, Leader election, At-least-once, Retries, Time bucketing]
topics: [07-message-queues-kafka, 10-idempotency-retries, 09-locks-and-contention, 04-sharding-consistent-hashing, 20-reliability-observability, 06-cap-consistency]
askedAt: [Amazon, Google, Microsoft, Atlassian, Razorpay, Uber]
---

# Design Distributed Job Scheduler (Cron at Scale)

**In one line:** users register jobs — one-time, delayed, or recurring cron ("every day at 2 AM") — and the system runs each at its due time on a worker, retrying on failure. Three promises: **a due job is never missed, a crashed worker's job is picked up and finished, and the same job never runs twice in a way the user sees.**

**What's being tested:** turning a naive "cron box runs a loop" into a reliable, horizontally scalable system — finding due jobs cheaply, crash recovery via leases, surviving the midnight burst, at-least-once + idempotency with no SPOF.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Job scheduler" spans a single `cron` box to Airflow — pin down scale and guarantees first. Each answer changes the architecture:

| You ask | Typical answer | Impact on design |
|---|---|---|
| "One-time, delayed, cron?" | All three | Cron: compute next_run → new execution |
| "What is a job?" | Container image / handler + payload | Generic executor |
| "Time precision?" | ~1 sec is fine | Second-level buckets, not ms |
| "Exactly-once?" | At-least-once + idempotent is OK | Leases + retries, idempotency key |
| "Scale?" | 10M jobs/day, peak 10K/sec (midnight) | Time-bucketed partitioned table, scheduler sharding |
| "Job duration?" | Seconds to 1 hour | Lease heartbeat |

> **Say:** "Job definition and execution are separate. The scheduler only queues due executions; workers pull and run them under a lease. At-least-once, so jobs are idempotent."

## Step 2: Requirements

**Functional**
1. Users should be able to create/update/delete jobs: one-time, delayed (`run_at`), cron (`0 2 * * *`)
2. Users should be able to have the job run at its due time with its payload
3. Users should be able to get retries (backoff) on failure, DLQ after max retries
4. Users should be able to see status and execution history

**Out of scope:** job DAGs/dependencies, building/deploying job code, multi-region active-active.

**Non-functional** (this order drives the deep dives):
- **Reliability above all** — a due job is never silently dropped → durable schedule store + at-least-once (rare duplicate beats a miss).
- **Timeliness** — p99 < 2 sec from due time; a payment retry 10 min late ≈ not firing → forces a cheap "find due" path, not a full scan.
- **HA — no SPOF** — 99.99%, survives scheduler/worker crashes; one dead scheduler mustn't freeze its jobs for long.
- **Scale with the burst** — 10M/day is small, but cron aligns on round times → design for the ~10K/sec midnight spike, not the average.

**CAP:** pick **consistency** over availability — a scheduler may pause during a partition (jobs run late), but two schedulers must never claim the same bucket and double-fire. Leadership lives in a strongly consistent store; lateness is the price.

## Step 3: Estimation — only the numbers that change the design

- **The burst, not the average, drives it.** 10M/day ≈ **120/sec** (a single box handles it), but cron clusters on round times → **~10K/sec at midnight**. That ~80× burst rules out "one scheduler polling a loop" and forces sharding.
- **History → day-partitioned storage.** ~1 KB/record × 10M/day ≈ **10 GB/day**, 30 days ≈ **300 GB** → partition executions **by day** so old partitions drop/archive cheaply, not a slow `DELETE`.
- **The naive "find due" query is the bottleneck.** `WHERE run_at <= now()` every second re-scans the whole table → a **time-bucket index**: round `scheduled_at` to a bucket, read only the current bucket (tiny indexed read).

> **Say:** "The average is nothing; the whole problem is the midnight burst plus the two reliability guarantees — no miss, and no double run when a worker crashes."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Job (definition) | job_id, owner, type (`ONCE`/`CRON`), cron_expr, handler, payload, max_retries, timeout |
| Execution (each run) | exec_id, job_id, scheduled_at, status (`SCHEDULED`/`QUEUED`/`RUNNING`/`SUCCEEDED`/`FAILED`/`DEAD`), attempt, lease_owner, lease_expires_at |
| Worker | worker_id, capacity, last_heartbeat |

```mermaid
erDiagram
  JOB {
    string job_id PK
    string type
    string cron_expr
  }
  EXECUTION {
    string exec_id PK
    string job_id FK
    string lease_owner FK
    string status
  }
  WORKER {
    string worker_id PK
    int capacity
  }
  JOB ||--o{ EXECUTION : "has (job_id)"
  WORKER ||--o{ EXECUTION : "runs (lease_owner)"
```

## Step 5: APIs

```http
POST   /jobs {handler, payload, schedule: {cron | runAt | delaySec}, maxRetries, timeoutSec}
       Header: Idempotency-Key: <uuid>                 → {jobId}
GET    /jobs/{jobId}                                   → definition + next_run
DELETE /jobs/{jobId}                                   → 204
GET    /jobs/{jobId}/executions?limit=20               → history + status
POST   /executions/{execId}/heartbeat   (worker)       → extend lease
POST   /executions/{execId}/complete {status, output}  (worker)
```

## Step 6: High-level design

Start with the simplest thing, then let each requirement break it:

- **v1:** one Postgres `executions` table; workers poll `SELECT ... WHERE scheduled_at <= now() FOR UPDATE SKIP LOCKED LIMIT 10`, run, mark done. `SKIP LOCKED` gives safe concurrency — fine to thousands of jobs/min.
- **~1000 workers polling one table melts it** (lock contention, wasted scans) → split roles: a small **Scheduler** decides *what's* due and queues it; a large **worker pool** just drains the queue.
- **The midnight burst can't ride one scheduler** (10K/sec, crash freezes all) → **shard** by `hash(job_id)`, **one Scheduler leader per shard** — burst splits N ways, no shard depends on one process.
- **A crashed worker must not lose its job** → run under a **lease** (queue's visibility timeout) + a **lease reaper**; an un-acked job becomes visible and another worker retries.
- **At-least-once means a job can run twice** → stable **`exec_id`** as idempotency key + **conditional** updates with a fencing token, so a zombie's late result is rejected.

That produces this architecture:

```mermaid
flowchart LR
  C["Client / Service"] --> API["Job API"]
  API --> DB[("Postgres sharded jobs + executions")]
  SC["Scheduler leader per shard"] -- "lease row" --> DB
  SC --> Q[["SQS ready queue"]]
  Q --> W1["Worker pool"]
  W1 --> DB
  Q --> DLQ[["SQS dead letter queue"]]
  W1 --> M["Metrics + Alerts"]
  RP["Lease reaper"] --> DB
```

Mapped to requirements: FR1/FR4 (manage + inspect) → Job API + Postgres; FR2 (run on time) → Scheduler + SQS + Workers; FR3 (retries/DLQ) → backoff rows + DLQ.

**Flow:** Client → Job API `INSERT`s the definition + first execution row to the `hash(job_id)` shard, status `SCHEDULED` (Postgres = source of truth). Each shard's Scheduler leader wakes every second, reads only the current bucket, flips due rows `SCHEDULED`→`QUEUED` via conditional `UPDATE`, and pushes to SQS. A worker pops a message, conditionally sets `RUNNING` + stamps a fencing token, runs the handler, writes `SUCCEEDED`/`FAILED` (SQS visibility timeout *is* the lease). On failure → back to `SCHEDULED` with backoff; after `max_retries` → DLQ + owner alert. If a worker crashes mid-run, its lease expires and the reaper flips stuck `RUNNING` rows back — the fencing token blocks the dead worker's late write.

**What lives where:** **Postgres (sharded by `hash(job_id)`)** = source of truth; needs conditional updates (`WHERE status='SCHEDULED'`) + `UNIQUE(job_id, scheduled_at)` to make "one run per due time" a DB-enforced invariant; ~4 writes/exec × 10K/sec = ~40K writes/sec, a handful of shards. **Scheduler leader per shard** = turns "what's due" into queue messages; leadership is a **DB lease row** (`UPDATE shard_leases SET owner=me, expires=now()+10s WHERE expires < now()`) — free leader election, no separate etcd/ZK. **SQS ready queue (not Kafka)** = task distribution: per-message ack, visibility timeout reused as lease, built-in retry/DLQ (Kafka's ordering/replay buy nothing, no per-message ack hurts). **Lease reaper** = sweeps expired leases, turns "worker died silently" into "job retried". **DLQ** = poison jobs parked for alert + manual replay.

## Step 7: Main flow: from due job to completion

```mermaid
sequenceDiagram
  participant S as Scheduler leader
  participant DB as Executions DB
  participant Q as Ready Queue
  participant W as Worker
  S->>DB: SELECT due WHERE bucket = 12:00:05 AND status SCHEDULED
  S->>DB: UPDATE status QUEUED WHERE status SCHEDULED
  S->>Q: enqueue exec e1
  W->>Q: poll
  Q-->>W: e1, invisible for 60 sec
  W->>DB: UPDATE RUNNING, lease_owner w3, lease till now+60s WHERE status QUEUED
  W->>W: run handler with idempotency key e1
  W->>DB: heartbeat, extend lease
  W->>DB: UPDATE SUCCEEDED WHERE lease_owner w3
  W->>Q: ack e1
  S->>DB: CRON job - insert next execution 2026-10-04 02:00
```

## Step 8: Data model & DB choice

Access patterns: write a job once, create an execution row per run, and — the hot one — every second read exactly the rows due *now*. That last one shapes the schema.

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Job definitions | written rarely, read on create/inspect, relational | **Postgres** | small config data; the handler, cron expr and retry policy belong in a relational row |
| Executions | per-run row, flipped through states, read by `(shard, bucket)` every second | **Postgres (sharded, day-partitioned)** | needs conditional updates + a uniqueness invariant; the time-bucket index makes "find due" a tiny read |

```sql
jobs(job_id PK, owner, type, cron_expr, handler, payload, max_retries, timeout_sec, enabled)
executions(exec_id PK, job_id, time_bucket, scheduled_at, status, attempt,
           lease_owner, lease_expires_at, last_error,
           UNIQUE(job_id, scheduled_at))
INDEX (shard_id, time_bucket, status)
```

Two fields carry the design. `time_bucket` (= `scheduled_at` rounded to sec/min) makes the per-second query an indexed one-bucket read, not a full scan. `UNIQUE(job_id, scheduled_at)` makes "the same cron run can't be created twice" a DB-enforced invariant — if two schedulers briefly overlap on failover, the second insert just fails.

**Why not Cassandra or a pure queue?** We lean on exactly Cassandra's weak spots — conditional updates (status/fencing) and a uniqueness constraint; its LWTs are slow, and ~40K writes/sec fits sharded Postgres fine. Cassandra's `(shard_id, time_bucket)` layout only earns its place at hundreds of thousands of writes/sec (Airbnb/Uber scale). A pure queue can't answer "show this job's history" or hold the schedule durably — so the DB stays truth, the queue is just the hand-off.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 How do you find due jobs?
**NFR:** < 2 sec from the due time.
- **Time-bucketed:** partition key `(shard, minute_bucket)`, a small index scan every second.
- **Alt: Redis ZSET** `ZADD due <run_at_epoch> exec_id` + `ZRANGEBYSCORE due 0 now LIMIT 1000`: fast, weak durability → only an index for the next 1 hour, DB is truth.
- **Delayed:** `scheduled_at = now + delay`, same path.
- **Cron:** on complete/queue, insert a new row for the next run; watch timezone + DST.
- **Trade-off:** second-level polling = constant DB load, small buckets, no ms precision.

### 9.2 Workers: pull, lease, visibility timeout
**NFR:** no job missed on a worker crash.
- **Pull** (by capacity) + SQS visibility timeout = lease. Crash → message visible again → another worker.
- Long jobs: **heartbeat** every 20 sec; stops → expires → reaper re-queues.
- **Zombie worker:** on complete check `WHERE lease_owner = me AND attempt = n`; fencing token = attempt → old result rejected.
- **Trade-off:** short lease = fast detection, more heartbeats; long = less traffic, slow recovery.

### 9.3 At-least-once, idempotency, retries, DLQ
**NFR:** duplicates rare and harmless.
- Crash/timeout → re-run, so **at-least-once**. `exec_id` = idempotency key, the handler ("send invoice") dedups on it.
- Failure → `attempt++`, `scheduled_at = now + backoff` (10s, 30s, 2m, 10m + jitter), `SCHEDULED`.
- `attempt > max_retries` → `DEAD`, DLQ, alert the owner, manual replay API.
- Past `timeout_sec` → kill, retry.
- **Trade-off:** the job author carries idempotency; the system stays simple (no 2PC).

### 9.4 Scheduler HA and scale
**NFR:** no SPOF, handle the midnight burst.
- Per-shard **leader election** (else duplicate enqueues): Postgres lease row, 10 sec lease, renewed every 3 sec. Leader dies → new one in ~10 sec, catches up `bucket <= now AND status SCHEDULED`. Many shards / slow DB failover → etcd/ZooKeeper.
- Duplicates anyway: `UPDATE ... SET status='QUEUED' WHERE status='SCHEDULED'` lets one win; the worker claims with `WHERE status='QUEUED'`.
- **Scale:** N shards, leaders assigned to schedulers by consistent hashing → the burst splits across N.
- Thundering herd: 0–30 sec **jitter** on non-critical jobs.
- **Trade-off:** that shard's jobs run late during the ~10 sec failover (consistency > availability).

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Time-bucketed sharded Postgres** | Small scan, durable, conditional updates | **Full scan:** slow. **In-memory PQ:** crash = loss. **Cassandra:** slow LWTs. Sacrifice: sharding ops, cross-shard queries |
| **Workers pull + lease** | Natural backpressure, auto recovery | **Push to worker:** capacity unknown, hard crash detection |
| **At-least-once + idempotent** | Practical, achievable | **Exactly-once:** no guarantee across crashes, 2PC is costly |
| **Postgres lease row leader** | One scheduler per shard, no new cluster | **etcd/ZK:** robust but one more cluster. **No coordination:** duplicates. Sacrifice: ~10 sec failover, leader stalls on DB failover |
| **SQS ready queue** | Bursts, visibility timeout, retries, DLQ | **Kafka:** no per-message ack, replay unneeded. **DB polling:** 1000 workers = lock contention. Sacrifice: no ordering, extra hop |
| **Exponential backoff + DLQ** | Downstream gets breathing room, poison jobs apart | **Immediate retry:** load on a failing downstream, poison job blocks the queue |
| **Fencing token (attempt)** | Rejects a zombie's old result | **Lease TTL only:** wrong status after a GC pause |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Scheduler leader crash | Due jobs not queued | New leader in 10 sec, catch-up scan |
| Worker crash mid-job | Job incomplete | Lease expires, reaper re-queues, idempotent retry |
| Midnight burst | Queue lag, jobs late | Shards, schedulers, queue-depth autoscale, jitter |
| DB slow | Scheduling stops | History read replicas, day partitions, archive |
| Poison job | Crashes every time | max_retries → DLQ, owner alert |
| Clock skew | Early/late runs | NTP; decisions only from the leader / DB time |

## Step 12: How to make it better (say this yourself at the end)

- **DAG dependencies** (like Airflow): B runs only when A succeeds
- **Priority queues:** payments vs reports separate
- **Per-tenant rate limits:** one customer's 100K jobs must not starve others
- **Schedule lag** (start - scheduled_at) p99 dashboard + alert

## Step 13: Likely follow-up questions

- "Job ran twice?" → accept at-least-once, handler idempotent on `exec_id` (9.3)
- "1 hour job, worker died?" → heartbeat stops, lease expires, re-run; long jobs should checkpoint
- "Previous cron run still running, next one due?" → skip / queue / parallel, set in job config
- "Leader election?" → Postgres lease row (etcd lease / ZK ephemeral node in bigger setups) + fencing
- "Delayed job 30 days out?" → same table, future bucket; in the DB, not Redis
- **Senior signal:** the real risk is **schedule lag** at midnight. Make it a p99 metric, autoscale on queue depth, jitter non-critical jobs, align Postgres primary failover with leader lease timing.

## 2-minute recap (read this before the interview)

> Definition vs execution are separate; execution row = `scheduled_at`, `time_bucket`, status, lease; `UNIQUE(job_id, scheduled_at)`. Sharded Postgres. Per-shard leader (Postgres lease row) every second marks due rows `QUEUED` via conditional update → SQS (task distribution, not Kafka). Workers pull, lease (visibility timeout), heartbeat, fencing check on complete; crash → reaper re-queues. At-least-once → `exec_id` idempotency key. Backoff + jitter, then DLQ. Cron: new row for the next run. Burst: sharding, autoscale, jitter.

## Checklist

- [ ] I can explain the job definition vs execution model
- [ ] I can tell how due jobs are found with a time-bucketed table
- [ ] I can explain crash recovery with lease, heartbeat and visibility timeout
- [ ] I can tell why at-least-once, and how idempotency works
- [ ] I can tell the flow of retries, backoff and DLQ
- [ ] I can explain scheduler leader election and the fencing token
- [ ] I can tell 3 trade-offs from the decision table without looking
