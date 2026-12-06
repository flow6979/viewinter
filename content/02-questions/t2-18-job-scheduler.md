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

**Ek line me:** users jobs register karte hain — one-time, delayed, ya recurring cron ("har din 2 baje") — aur system har ek ko uske due time pe kisi worker pe chalata hai, fail pe retries ke saath. Poora interview teen waadon pe tika hai: **due job kabhi na chhute, crashed worker ka job uthaya aur pura kiya jaaye, aur same job user ko dikhne wale tareeke se do baar na chale.**

**Interviewer asal me kya dekhta hai:** kya tum "ek cron box loop chalata hai" ko ek reliable, horizontally scalable system me badal sakte ho — due jobs sasta dhoondhna, leases se crash recovery, midnight burst sambhalna, aur bina single point of failure ke at-least-once + idempotency.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Job scheduler" ek `cron` box se lekar Airflow tak kuch bhi ho sakta hai, isliye pehle kuch min me scale aur guarantees pin karo. Neeche har jawab architecture badalta hai, isliye draw karne se pehle poochho:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "One-time, delayed, cron?" | Teeno | Cron: next_run compute → naya execution |
| "Job kya hai?" | Container image / handler + payload | Generic executor |
| "Time precision?" | ~1 sec chalega | Second-level buckets, ms nahi |
| "Exactly-once?" | At-least-once + idempotent OK | Leases + retries, idempotency key |
| "Scale?" | 10M jobs/day, peak 10K/sec (midnight) | Time-bucketed partitioned table, scheduler sharding |
| "Job duration?" | Seconds se 1 hour | Lease heartbeat |

> **Bolo:** "Job definition aur execution alag. Scheduler sirf due executions queue me daale, workers pull karke lease ke saath chalayein. At-least-once, isliye jobs idempotent."

## Step 2: Requirements

**Functional**
1. Job create/update/delete: one-time, delayed (`run_at`), cron (`0 2 * * *`)
2. Job due time pe payload ke saath chale
3. Fail pe retry (backoff), max retries ke baad DLQ
4. Status aur execution history dikhe

**Out of scope:** job DAG/dependencies, job code build/deploy, multi-region active-active.

**Non-functional — priority order me.** Ye order har aage ke trade-off ki reedh hai, isliye soch-samajh ke bolo:
1. **Reliability sabse upar.** Jo job due hai wo chupchap drop nahi honi chahiye. Matlab schedule durable store me ho aur delivery at-least-once — miss se achha ek rare duplicate run.
2. **Timeliness.** Job apne due time se p99 < 2 sec me start ho; ek payment retry jo 10 min late fire kare wo lagbhag na-fire karne jaisi hi buri hai. Isiliye "due jobs dhoondho" ka path sasta hona chahiye, full-table scan nahi.
3. **HA — no SPOF.** 99.99%, aur system scheduler/worker crash pe chalta rahe. Ek dead scheduler apne jobs ko lambe time tak freeze na kare.
4. **Scale + burst.** 10M executions/day chhota lagta hai, par cron round times pe align hota hai, isliye asli target ~10K/sec midnight spike hai, average nahi.

**CAP choice:** scheduling ke liye hum availability ke upar **consistency** chunte hain. Partition me ek scheduler ruk sakta hai (uske jobs thode late chalein), par do schedulers ek hi bucket claim karke double-fire kabhi na karein — isliye leadership strongly consistent store me rakhte hain, aur lateness ki keemat accept karte hain.

## Step 3: Estimation — sirf woh numbers jo design badlein

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Average dhoka hai; burst asli kahani hai.** 10M/day sirf **~120/sec average** hai — ek box loop me chala le. Par cron jobs round times pe cluster karte hain (00:00, har ghante ki shuruaat), isliye asli load **~10K/sec midnight spike** hai. Ye ~80× burst hi design force karta hai: "ek scheduler loop me poll" khatam, aur sharding chahiye taaki spike machines me bant jaaye.
- **History badhti hai, isliye storage day se partition.** ~1 KB per execution record pe 10M/day = **~10 GB/day**; 30 din rakho to **~300 GB**. Postgres ke liye theek, par matlab executions table ko **day se partition** karo taaki purane partitions sasta drop/archive ho, slow `DELETE` nahi.
- **Naive "due jobs dhoondho" query hi bottleneck hai.** Har second `WHERE run_at <= now()` poore table pe sab kuch re-scan karta hai. Fix ek **time-bucket index** hai: `scheduled_at` ko bucket me round karo aur sirf current bucket padho — full scan se chhota indexed read ban jaata hai.

> **Bolo:** "Average kuch nahi; poori problem midnight burst + do reliability guarantees hai — no miss, aur worker crash pe no double run."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Job (definition) | job_id, owner, type (`ONCE`/`CRON`), cron_expr, handler, payload, max_retries, timeout |
| Execution (har run) | exec_id, job_id, scheduled_at, status (`SCHEDULED`/`QUEUED`/`RUNNING`/`SUCCEEDED`/`FAILED`/`DEAD`), attempt, lease_owner, lease_expires_at |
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

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har requirement se use todo. Isse interviewer ko dikhta hai ki tum complexity tabhi lete ho jab koi asli number maange.

**v1 — strawman.** Ek Postgres `executions` table, aur workers use seedha `SELECT ... WHERE scheduled_at <= now() FOR UPDATE SKIP LOCKED LIMIT 10` se poll karte hain, job chalate hain, done maark karte hain. `SKIP LOCKED` safe concurrency de deta hai, aur ye sach me hazaar jobs/min tak chalta hai — ye bolna plus point hai, tum over-engineer nahi karte. Ab ise ek-ek requirement se todo:

1. **~1000 workers ek hi table poll karein to wo melt ho jaata hai.** Har worker har second `FOR UPDATE SKIP LOCKED` hammer kare = lock contention aur bekar scans. → Do kaam alag karo: ek chhota **Scheduler** decide kare *kya* due hai aur queue me daale; ek bada **worker pool** sirf queue drain kare. Workers us hot "find due" query ko chhute hi nahi.
2. **Midnight burst ek scheduler pe nahi chadhta.** 10K/sec ek scheduler se, aur uska crash sab freeze kar de. → Data ko `hash(job_id)` se **shard** karo aur **har shard ka ek Scheduler leader** chalao, taaki burst N taraf bante aur koi shard ek process pe depend na ho.
3. **Crashed worker ka job lose nahi hona chahiye.** Worker mid-run mare to wo execution gayab nahi ho sakti. → Jobs ko **lease** (queue ka per-message visibility timeout) + ek **lease reaper** ke saath chalao, taaki un-acked job dobara visible ho aur doosra worker retry kare.
4. **At-least-once matlab job do baar chal sakti hai.** Retries aur reaping se same execution ek se zyada baar fire ho sakti hai. → Har execution ko stable **`exec_id`** idempotency key do aur rows **conditional** update karo (fencing token ke saath), taaki zombie worker ka late result reject ho aur user ko ek hi effect dikhe.

Isi reasoning se ye architecture banta hai:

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

Requirements se map: FR1/FR4 (jobs manage + inspect) → Job API + Postgres; FR2 (due time pe chale) → Scheduler + SQS + Workers; FR3 (retries/DLQ) → backoff rows + DLQ.

**Ek request ko diagram me chalao:**
1. **Create (write).** Client → Job API → job definition + uska pehla execution row Postgres me `INSERT`, `hash(job_id)` shard pe, status `SCHEDULED`. Postgres source of truth hai; kuch bhi kisi aur cheez se nahi chalta.
2. **Schedule (background).** Har shard ka Scheduler leader har second jaagta hai, sirf current time bucket padhta hai, aur due rows ko conditional `UPDATE` se `SCHEDULED` se `QUEUED` karta hai, har ek SQS ready queue me daalta hai. Ye *leader* isliye hai taaki ek shard pe do schedulers same job double-enqueue na karein.
3. **Run (background).** Worker message uthata hai, row ko conditional update se `RUNNING` karta hai aur ek **fencing token** stamp karta hai, handler chalata hai, phir `SUCCEEDED`/`FAILED` likhta hai. SQS visibility timeout hi lease hai — jab tak worker message rakhta hai, use koi aur nahi dekhta.
4. **Retry / fail.** Fail pe row wapas `SCHEDULED`, exponential backoff `scheduled_at` ke saath; `max_retries` ke baad SQS DLQ me owner alert ke saath.
5. **Reaper.** Worker mid-run crash kare to uski lease expire hoti hai; Lease reaper un atke `RUNNING` rows ko wapas `SCHEDULED` karta hai taaki doosra worker retry kare — aur fencing token dead worker ke late write ko state corrupt karne se rokta hai.

**Kya kahan rehta hai, aur kyun:**
- **Postgres, `hash(job_id)` sharded** — jobs aur executions ka source of truth (schedule, status, attempts, fencing token). Humein conditional updates (`WHERE status='SCHEDULED'`) aur ek `UNIQUE(job_id, scheduled_at)` chahiye taaki "per due time exactly ek run" ek invariant ho jise DB enforce kare — bilkul jo relational store achha karta hai. ~4 writes per execution × 10K/sec = ~40K writes/sec, kuch shards sambhal lete hain.
- **Scheduler leader per shard** — ek chhota process jo "kya due hai" ko har second queue messages me badalta hai. Leadership ek **DB lease row** se (`UPDATE shard_leases SET owner=me, expires=now()+10s WHERE expires < now()`); Postgres already strongly consistent hai, to leader election muft, alag etcd/ZooKeeper cluster chalane ki zaroorat nahi.
- **SQS ready queue (Kafka nahi)** — ye task *distribution* hai, event log nahi. SQS per-message ack, ek visibility timeout (jise hum lease banate hain), aur built-in retry/DLQ deta hai. Kafka ka per-partition ordering aur replay yahan kuch nahi deta aur per-message ack ki kami nuksan karti.
- **Lease reaper** — safety net jo "worker chupchap mar gaya" ko "job retried" me badalta hai, expired leases sweep karke.
- **DLQ** — poison jobs (har attempt fail) alert aur manual replay ke liye park, taaki ek bura job poori lane block na kare.

## Step 7: Main flow: due job se completion tak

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

"Mujhe kaunsa DB pasand hai" se mat shuru karo. Yahan access patterns ye hain: job ek baar likho, har run ka ek execution row banao, aur — hot wala — har second bilkul wahi rows padho jo abhi due hain. Yahi aakhri pattern schema banata hai.

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Job definitions | kam likhe, create/inspect pe read, relational | **Postgres** | chhota config data; handler, cron expr aur retry policy relational row me |
| Executions | per-run row, states me flip, har second `(shard, bucket)` se read | **Postgres (sharded, day-partitioned)** | conditional updates + uniqueness invariant chahiye; time-bucket index "find due" ko chhota read banata hai |

```sql
jobs(job_id PK, owner, type, cron_expr, handler, payload, max_retries, timeout_sec, enabled)
executions(exec_id PK, job_id, time_bucket, scheduled_at, status, attempt,
           lease_owner, lease_expires_at, last_error,
           UNIQUE(job_id, scheduled_at))
INDEX (shard_id, time_bucket, status)
```

Do fields design chalate hain. `time_bucket` = `scheduled_at` second/minute me round, to scheduler ki per-second query full-table scan nahi balki ek bucket ka indexed read hai. Aur `UNIQUE(job_id, scheduled_at)` "same cron run do baar nahi ban sakta" ko ek invariant banata hai jise database enforce kare — to failover me do schedulers pal bhar overlap karein tab bhi doosra insert simply fail ho jaata hai, double-fire nahi.

**Cassandra kyun nahi, ya pure queue kyun nahi?** Cassandra linear write scaling deta hai, par yahan hum bilkul usi par tike hain jahan wo kamzor hai: conditional updates (status/fencing transitions) aur uniqueness constraint. Inhe emulate karne wale lightweight transactions (LWT) slow hain, aur hum sirf ~40K writes/sec pe hain — sharded Postgres ke andar. Cassandra ka `(shard_id, time_bucket)` layout tabhi jagah banata hai jab lakhon writes/sec hon (Airbnb/Uber scale). Pure queue "is job ki history dikhao" ka jawab nahi de sakti ya schedule durable nahi rakh sakti, isliye DB source of truth rehta hai aur queue sirf hand-off hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Due jobs kaise dhoondhoge?
**NFR:** due time se < 2 sec.
- **Time-bucketed:** partition key `(shard, minute_bucket)`, har second chhota index scan.
- **Alt: Redis ZSET** `ZADD due <run_at_epoch> exec_id` + `ZRANGEBYSCORE due 0 now LIMIT 1000`: fast, durability kamzor → sirf next 1 hour ka index, DB truth.
- **Delayed:** `scheduled_at = now + delay`, same path.
- **Cron:** complete/queue pe next run ka naya row; timezone + DST.
- **Trade-off:** second-level polling = constant DB load, chhote buckets, ms precision nahi.

### 9.2 Workers: pull, lease, visibility timeout
**NFR:** worker crash pe job miss nahi.
- **Pull** (capacity se) + SQS visibility timeout = lease. Crash → message visible → doosra worker.
- Lambi jobs: har 20 sec **heartbeat**; ruka → expire → reaper re-queue.
- **Zombie worker:** complete pe `WHERE lease_owner = me AND attempt = n`; fencing token = attempt → purana result reject.
- **Trade-off:** chhoti lease = jaldi detect, zyada heartbeats; lambi = kam traffic, slow recovery.

### 9.3 At-least-once, idempotency, retries, DLQ
**NFR:** duplicates rare aur harmless.
- Crash/timeout → re-run, isliye **at-least-once**. `exec_id` = idempotency key, handler ("send invoice") dedup kare.
- Fail → `attempt++`, `scheduled_at = now + backoff` (10s, 30s, 2m, 10m + jitter), `SCHEDULED`.
- `attempt > max_retries` → `DEAD`, DLQ, owner alert, manual replay API.
- `timeout_sec` cross → kill, retry.
- **Trade-off:** idempotency ka bojh job author pe; system simple (2PC nahi).

### 9.4 Scheduler HA aur scale
**NFR:** no SPOF, midnight burst sambhle.
- Per-shard **leader election** (warna duplicate enqueue): Postgres lease row, 10 sec lease, 3 sec renew. Leader mara → ~10 sec me naya, catch-up `bucket <= now AND status SCHEDULED`. Bahut shards / slow DB failover → etcd/ZooKeeper.
- Duplicate phir bhi: `UPDATE ... SET status='QUEUED' WHERE status='SCHEDULED'` ek jeetega; worker `WHERE status='QUEUED'` se claim.
- **Scale:** N shards, leaders consistent hashing se schedulers pe → burst N me bant jaata hai.
- Thundering herd: non-critical jobs pe 0–30 sec **jitter**.
- **Trade-off:** failover ke ~10 sec shard ke jobs late (consistency > availability).

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Time-bucketed sharded Postgres** | Chhota scan, durable, conditional updates | **Full scan:** slow. **In-memory PQ:** crash = loss. **Cassandra:** LWT slow. Sacrifice: sharding ops, cross-shard queries |
| **Workers pull + lease** | Natural backpressure, auto recovery | **Push to worker:** capacity pata nahi, crash detect mushkil |
| **At-least-once + idempotent** | Practical, achievable | **Exactly-once:** crash ke beech guarantee nahi, 2PC mehnga |
| **Postgres lease row leader** | Ek scheduler per shard, naya cluster nahi | **etcd/ZK:** robust par ek aur cluster. **No coordination:** duplicates. Sacrifice: ~10 sec failover, DB failover pe leader atke |
| **SQS ready queue** | Burst, visibility timeout, retries, DLQ | **Kafka:** per-message ack nahi, replay bekaar. **DB poll:** 1000 workers = lock contention. Sacrifice: no ordering, extra hop |
| **Exponential backoff + DLQ** | Downstream ko saans, poison jobs alag | **Immediate retry:** failing downstream pe load, poison job queue block |
| **Fencing token (attempt)** | Zombie ka purana result reject | **Sirf lease TTL:** GC pause ke baad galat status |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Scheduler leader crash | Due jobs queue me nahi | 10 sec me naya leader, catch-up scan |
| Worker crash mid-job | Job adhoori | Lease expire, reaper re-queue, idempotent retry |
| Midnight burst | Queue lag, jobs late | Shards, schedulers, queue-depth autoscale, jitter |
| DB slow | Scheduling ruki | History read replicas, day partitions, archive |
| Poison job | Har baar crash | max_retries → DLQ, owner alert |
| Clock skew | Jaldi/late | NTP; decision sirf leader / DB time se |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **DAG dependencies** (Airflow jaisa): B tabhi jab A succeed
- **Priority queues:** payments vs reports alag
- **Per-tenant rate limits:** ek customer ke 1 lakh jobs baaki ko starve na karein
- **Schedule lag** (start - scheduled_at) p99 dashboard + alert

## Step 13: Interviewer ke likely follow-up sawal

- "Job do baar chali?" → at-least-once accept, handler `exec_id` se idempotent (9.3)
- "1 hour job, worker mara?" → heartbeat ruka, lease expire, re-run; lambi jobs checkpoint karein
- "Previous cron run chal raha, next aa gaya?" → skip / queue / parallel, job config me
- "Leader election?" → Postgres lease row (bade setup me etcd lease / ZK ephemeral node) + fencing
- "30 din baad delayed job?" → same table, future bucket; DB me, Redis nahi
- **Senior signal:** asli risk midnight pe **schedule lag**. p99 metric, queue depth pe autoscale, non-critical jitter, Postgres primary failover ko leader lease timing se align.

## 2-minute recap (interview se pehle ye padho)

> Definition vs execution alag; execution row = `scheduled_at`, `time_bucket`, status, lease; `UNIQUE(job_id, scheduled_at)`. Sharded Postgres. Per-shard leader (Postgres lease row) har second due rows conditional update se `QUEUED` → SQS (task distribution, Kafka nahi). Workers pull, lease (visibility timeout), heartbeat, complete pe fencing check; crash → reaper re-queue. At-least-once → `exec_id` idempotency key. Backoff + jitter, phir DLQ. Cron: next run ka naya row. Burst: sharding, autoscale, jitter.

## Checklist

- [ ] Job definition vs execution model samjha sakta hoon
- [ ] Time-bucketed table se due jobs kaise milte hain bata sakta hoon
- [ ] Lease, heartbeat aur visibility timeout se crash recovery explain kar sakta hoon
- [ ] At-least-once kyun aur idempotency kaise bata sakta hoon
- [ ] Retries, backoff aur DLQ ka flow bata sakta hoon
- [ ] Scheduler leader election aur fencing token samjha sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
