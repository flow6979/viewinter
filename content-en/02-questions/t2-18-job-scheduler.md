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

**In one line:** users register jobs — one-time, delayed, or recurring cron ("every day at 2 AM") — and the system runs each one on a worker at its due time, with retries on failure. The whole interview comes down to three promises: **a due job is never missed, a crashed worker's job is picked up and finished, and the same job is never run twice in a way the user can see.**

**What the interviewer is really testing:** can you turn a naive "a cron box runs a loop" into a reliable, horizontally scalable system — finding due jobs cheaply, recovering from crashes with leases, surviving the midnight burst, and getting at-least-once delivery plus idempotency without a single point of failure.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Job scheduler" can mean anything from a single `cron` box to Airflow, so spend the first few minutes pinning down scale and guarantees. Each answer below changes the architecture, so ask before you draw:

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

**Non-functional — in priority order.** This order drives every later trade-off, so state it deliberately:
1. **Reliability above all.** A job that is due must not be silently dropped. That means the schedule lives in a durable store and we deliver at-least-once — we'd rather risk a rare duplicate run than a miss.
2. **Timeliness.** A job should start within p99 < 2 sec of its due time; a payment retry that fires 10 minutes late is nearly as bad as not firing. This is what forces a cheap "find due jobs" path rather than a full-table scan.
3. **HA — no SPOF.** 99.99%, and the system keeps running through scheduler and worker crashes. One dead scheduler must not freeze its jobs for long.
4. **Scale with the burst.** 10M executions/day sounds small, but cron aligns on round times, so the real target is the ~10K/sec midnight spike, not the average.

**CAP choice:** for scheduling we pick **consistency** over availability. During a partition a scheduler may pause (its jobs run a little late), but two schedulers must never both claim the same bucket and double-fire — so leadership lives in a strongly consistent store, and lateness is the price we accept.

## Step 3: Estimation — only the numbers that change the design

Don't estimate for its own sake. Compute a number only until it forces a decision, then move on.

- **The average is a decoy; the burst is the real story.** 10M/day is only **~120/sec on average** — a single box could run that in a loop. But cron jobs cluster on round times (00:00, top of every hour), so the real load is a **~10K/sec spike at midnight**. That ~80× burst is what you design for: it rules out "one scheduler polling a loop" and forces sharding so the spike splits across machines.
- **History grows, so storage is partitioned by day.** At ~1 KB per execution record, 10M/day is **~10 GB/day**; keep 30 days and that's **~300 GB**. That's fine for Postgres, but it means partitioning the executions table **by day** so old partitions can be dropped or archived cheaply instead of a slow `DELETE`.
- **The naive "find due jobs" query is the bottleneck.** Running `WHERE run_at <= now()` across the full table every second re-scans everything. The fix is a **time-bucket index**: round `scheduled_at` to a bucket and only read the current bucket, turning a full scan into a tiny indexed read.

> **Say:** "The average is nothing; the whole problem is the midnight burst plus the two reliability guarantees — no miss, and no double run when a worker crashes."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Job (definition) | job_id, owner, type (`ONCE`/`CRON`), cron_expr, handler, payload, max_retries, timeout |
| Execution (each run) | exec_id, job_id, scheduled_at, status (`SCHEDULED`/`QUEUED`/`RUNNING`/`SUCCEEDED`/`FAILED`/`DEAD`), attempt, lease_owner, lease_expires_at |
| Worker | worker_id, capacity, last_heartbeat |

```mermaid
erDiagram
  JOB ||--o{ EXECUTION : has
  WORKER ||--o{ EXECUTION : runs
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

The clearest way to design this live is to build the simplest thing that works, then let each requirement knock it over. That shows the interviewer you reach for complexity only when a real number demands it.

**v1 — the strawman.** A single Postgres `executions` table, and workers poll it directly with `SELECT ... WHERE scheduled_at <= now() FOR UPDATE SKIP LOCKED LIMIT 10`, run the job, and mark it done. `SKIP LOCKED` already gives you safe concurrency, and this genuinely works up to thousands of jobs/min — saying so is a plus, you don't over-engineer. Now break it, one requirement at a time:

1. **~1000 workers polling the same table melts it.** Every worker hammering `FOR UPDATE SKIP LOCKED` every second is lock contention and wasted scans. → Split the two jobs: a small **Scheduler** decides *what* is due and pushes it onto a queue; a large **worker pool** just drains the queue. Workers stop touching the hot "find due" query entirely.
2. **The midnight burst can't ride one scheduler.** 10K/sec through a single scheduler, and its crash would freeze everything. → **Shard** the data by `hash(job_id)` and run **one Scheduler leader per shard**, so the burst splits N ways and no shard depends on one process.
3. **A crashed worker must not lose its job.** If a worker dies mid-run, that execution can't just vanish. → Run jobs under a **lease** (the queue's per-message visibility timeout) plus a **lease reaper**, so an un-acked job becomes visible again and another worker retries it.
4. **At-least-once means a job can run twice.** Retries and reaping mean the same execution may fire more than once. → Give each execution a stable **`exec_id`** as an idempotency key and update rows **conditionally** with a fencing token, so a zombie worker's late result is rejected and the user sees one effect.

That reasoning produces this architecture:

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

Mapped to requirements: FR1/FR4 (manage + inspect jobs) → Job API + Postgres; FR2 (run at the due time) → Scheduler + SQS + Workers; FR3 (retries/DLQ) → backoff rows + DLQ.

**Walk one request through it:**
1. **Create (write).** Client → Job API → `INSERT` the job definition plus its first execution row into Postgres, routed to the `hash(job_id)` shard, status `SCHEDULED`. Postgres is the source of truth; nothing runs off anything else.
2. **Schedule (background).** Each shard's Scheduler leader wakes every second, reads only the current time bucket, and flips due rows from `SCHEDULED` to `QUEUED` with a conditional `UPDATE`, pushing each onto the SQS ready queue. It is a *leader* so that two schedulers on the same shard can't both enqueue the same job.
3. **Run (background).** A worker pops a message, conditionally updates the row to `RUNNING` and stamps a **fencing token**, runs the handler, then writes `SUCCEEDED`/`FAILED` back. The SQS visibility timeout *is* the lease — while the worker holds the message, no one else sees it.
4. **Retry / fail.** On failure the row goes back to `SCHEDULED` with an exponential backoff `scheduled_at`; after `max_retries` it lands in the SQS DLQ with an owner alert.
5. **Reaper.** If a worker crashes mid-run, its lease expires; the Lease reaper flips those stuck `RUNNING` rows back to `SCHEDULED` so another worker retries — and the fencing token keeps the dead worker's late write from corrupting state.

**What lives where, and why:**
- **Postgres, sharded by `hash(job_id)`** — the source of truth for jobs and executions (schedule, status, attempts, fencing token). We need conditional updates (`WHERE status='SCHEDULED'`) and a `UNIQUE(job_id, scheduled_at)` to make "exactly one run per due time" an invariant the DB enforces — exactly what a relational store is good at. At ~4 writes per execution × 10K/sec = ~40K writes/sec, a handful of shards carries it.
- **Scheduler leader per shard** — a tiny process that turns "what is due" into queue messages every second. Leadership is a **DB lease row** (`UPDATE shard_leases SET owner=me, expires=now()+10s WHERE expires < now()`); since Postgres is already strongly consistent, we get leader election for free and skip running a separate etcd/ZooKeeper cluster.
- **SQS ready queue (not Kafka)** — this is task *distribution*, not an event log. SQS gives per-message ack, a visibility timeout we reuse as the lease, and built-in retry/DLQ. Kafka's per-partition ordering and replay buy us nothing here and its lack of per-message ack would hurt.
- **Lease reaper** — the safety net that converts "worker died silently" into "job retried", by sweeping expired leases.
- **DLQ** — poison jobs (fail every attempt) parked for alerting and manual replay, so one bad job never blocks the lane.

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

Don't start from "which database do I like". The access patterns here are: write a job once, create an execution row per run, and — the hot one — every second read exactly the rows that are due *now*. That last pattern is what shapes the schema.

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

Two fields carry the design. `time_bucket` is `scheduled_at` rounded to the second/minute, so the scheduler's per-second query is an indexed read of one bucket instead of a full-table scan. And `UNIQUE(job_id, scheduled_at)` makes "the same cron run can never be created twice" an invariant the database enforces — so even if two schedulers briefly overlap during a failover, the second insert simply fails instead of double-firing.

**Why not Cassandra, or a pure queue?** Cassandra gives linear write scaling, but here we lean on exactly the things it's weak at: conditional updates (the status/fencing transitions) and a uniqueness constraint. Its lightweight transactions (LWT) that would emulate these are slow, and we're only at ~40K writes/sec — well within sharded Postgres. Cassandra's `(shard_id, time_bucket)` layout only earns its place at hundreds of thousands of writes/sec (Airbnb/Uber scale). A pure queue can't answer "show me this job's history" or hold the schedule durably, so the DB stays the source of truth and the queue is only the hand-off.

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
