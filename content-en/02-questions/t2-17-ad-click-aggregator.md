---
title: Design Ad Click Aggregator
order: 17
tier: 2
time: 22
patterns: [Stream processing, Windowing, Exactly-once, OLAP, Lambda reconciliation]
topics: [07-message-queues-kafka, 15-counting-top-k, 10-idempotency-retries, 04-sharding-consistent-hashing, 02-sql-vs-nosql, 20-reliability-observability]
askedAt: [Google, Meta, Amazon, InMobi, Flipkart, Uber]
---

# Design Ad Click Aggregator

**In one line:** every time a user clicks an ad, we record the click, redirect them to the advertiser's site in under 50 ms, and show the advertiser per-ad per-minute counts on a dashboard. The twist that makes this hard: those counts feed **billing**, so a wrong count is wrong money — an undercount cheats us, an overcount cheats the advertiser.

**What the interviewer is really testing:** whether you can run two pipelines with different guarantees off the same stream. The dashboard wants freshness (counts within a minute) and will tolerate a tiny error; billing wants exactness and can wait until tomorrow. So the real skills are a fast ingestion path that never loses a click, stream processing with event-time windows and watermarks for the live view, true exactly-once counting, an OLAP store for sub-second slice-and-dice, and a nightly batch recount that reconciles the numbers before anyone is billed.

---

## Step 1: Clarify with the interviewer (3–5 min)

The one question that reshapes everything is "how accurate must billing be" — so establish that and the rough scale before drawing. Each answer below moves the design:

| You ask | Typical answer | Impact on design |
|---|---|---|
| "Clicks per second?" | ~10K avg, peak 50K | Kafka + stream processor, not the DB directly |
| "Granularity?" | Per ad per minute + hour/day rollups | 1 min tumbling window |
| "Billing accuracy?" | Exact, 100% | Dedup + daily batch reconciliation |
| "Do we redirect too?" | Yes, via our server | Click server < 50ms |

> **Say:** "Two paths: streaming that updates the dashboard within 1 min, and a nightly batch that counts exactly from raw data and reconciles. Billing uses batch numbers."

## Step 2: Requirements

**Functional**
1. Users should be able to click an ad and be redirected to the advertiser URL (click recorded)
2. Advertisers should be able to query an ad's clicks per minute (last 1 hour, or hour/day rollups)
3. Advertisers should be able to filter by campaign, country, device
4. Advertisers should be able to see a campaign's top N ads (last 1 hour)

**Out of scope:** impressions/CTR, ML fraud (basic `click_id` dedup is in scope), ad serving/auction, invoice UI.

**Non-functional (in priority order).** Accuracy sits above latency here, which is unusual and worth stating, because it is why we accept a slower, two-pipeline design:
1. **Accuracy first.** Counts must be exactly-once and a click must never be lost, because they become invoices. We will pay for this with a redundant batch recount.
2. **Latency.** The redirect must be p99 < 50 ms (a slow redirect loses the user and the click), and a dashboard query p99 < 1 sec.
3. **Freshness.** The dashboard can be up to ~1 min stale, which is what lets us aggregate in streaming windows instead of counting every click live.
4. **Scale:** 50K QPS peak, ~1B clicks/day, 1 year retention.

**CAP choice:** ingestion chooses **availability** — we redirect the user even if Kafka is momentarily down, buffering the click locally, because losing the user is worse than briefly buffering. The dashboard is eventual (~1 min). Billing chooses **strong consistency** and is only final after the nightly batch recount, so the two parts of the system get opposite guarantees on purpose.

## Step 3: Estimation (only what changes the design)

The numbers here matter less for raw volume and more for *shape* — they explain why we pre-aggregate and why Kafka is here for replay, not throughput:

- **The write rate isn't huge, but per-click updates would create hot rows.** 1B clicks/day is ≈ **12K QPS average, 50K peak** — not an impossible write rate by itself. The problem is an `UPDATE count+1` per click hammering the same popular ad's row, so we **pre-aggregate** into per-minute counts instead. Note what this means: Kafka earns its place here through **replay + 2 consumers**, *not* raw throughput (see Step 6).
- **Raw data is large, so it goes to cheap storage.** At ~200 bytes/event that's **200 GB/day** of raw clicks, which lands in S3; only the aggregates live in the query store.
- **Aggregation collapses the row count by orders of magnitude.** 10M ads × 1440 minutes is a theoretical 14B rows/day, but only active ads produce rows, so it's closer to **~100M rows/day** — a size an OLAP store handles comfortably.

> **Say:** "I aggregate into 1-minute windows — one row per ad per minute per (country, device) — so 50K clicks/sec collapses to ~1K rows/sec written, which is why the DB never sees hot rows."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| ClickEvent | click_id (unique, generated at impression time), ad_id, campaign_id, user_id, ip, country, device, ts |
| AdAggregate | ad_id, minute_bucket, country, device, click_count |
| Ad | ad_id, campaign_id, advertiser_id, target_url |

```mermaid
erDiagram
  AD ||--o{ CLICK_EVENT : generates
  AD ||--o{ AD_AGGREGATE : "rolls up"
  CLICK_EVENT ||--o{ AD_AGGREGATE : "counted in"
```

## Step 5: APIs

```http
GET /click?ad=123&cid=<click_id>&sig=<hmac>   → 302 Location: advertiser URL
GET /ads/{adId}/clicks?from=..&to=..&granularity=minute&country=IN
                                              → [{minute, count}]
GET /campaigns/{id}/top-ads?window=1h&n=10    → [{adId, count}]
```

> **Say:** "`click_id` + HMAC are created at ad serving: they give dedup, and nobody can inflate clicks with a fake URL."

## Step 6: High-level design

Start with the obvious version and let the requirements dismantle it, adding each component for a named reason.

**v1 — the strawman.** The click service inserts every click into Postgres, and the dashboard runs `GROUP BY ad_id, minute` on demand. This is fine up to ~1K/sec and is worth saying. Now break it:

1. **The dashboard `GROUP BY` can't scan 1B rows/day in under a second.** → Pre-aggregate: compute per-minute counts once and store them in an **OLAP store (Druid/ClickHouse)** so dashboard reads are over ~100M small rows, not a billion raw ones.
2. **Two different readers need the same clicks, and we must survive bugs.** The live aggregator and the raw archiver both need every click, and if the aggregator has a bug we need to recount. → Put clicks on **Kafka** — two consumers (the stream job and an S3 sink) and a 7-day replay window. (This, not 50K QPS, is why Kafka is here.)
3. **Counting correctly over time needs real stream semantics.** Clicks arrive out of order and late, and billing can't double-count on a restart. → Use **Flink** with event-time windows, watermarks and exactly-once checkpoints to produce the per-minute rollups.
4. **Streaming is "good enough", but billing needs "exact".** No streaming system is perfectly trustworthy for money. → Keep a cheap raw copy in **S3** and run a nightly **Spark** batch that recounts from scratch and reconciles — billing is paid from the batch numbers, the dashboard from the stream.

That reasoning produces this architecture:

```mermaid
flowchart LR
  U["User browser"] --> CS["Click Service redirect"]
  CS --> K[["Kafka clicks topic"]]
  CS -- "302 redirect" --> U
  K --> F["Flink stream job"]
  F --> OL[("OLAP Druid / ClickHouse")]
  K --> S3[("S3 raw clicks")]
  S3 --> SP["Spark daily batch"]
  SP --> OL
  SP --> BL[("Billing DB")]
  A["Advertiser dashboard"] --> Q["Query Service"]
  Q --> OL
```

**Walk one click through it:**
1. **Click (write).** The user's browser hits the Click Service, which verifies the signed `click_id`, writes the click to the **Kafka clicks topic** with `acks=all` (so it's durably committed before we respond), then 302-redirects the user to the advertiser. The service is stateless, so the whole thing stays under 50 ms.
2. **Real-time path.** **Flink** consumes from Kafka, aggregates over event-time windows with watermarks (and exactly-once checkpoints), and writes per-minute rollups into the **OLAP store (Druid/ClickHouse)**. This is the path that keeps the dashboard ~1 min fresh.
3. **Batch path (accuracy).** From the *same* Kafka topic, an **S3 sink** keeps a cheap raw copy of every click. Nightly, **Spark** recounts from that raw data exactly and writes corrected numbers to **OLAP** and the authoritative totals to the **Billing DB**.
4. **Dashboard read.** The advertiser's query goes through the Query Service, which picks the right rollup (minute/hour/day) and returns slice-and-dice from **OLAP** in under 1 sec.

**What lives where, and why:**
- **Click Service** — stateless and thin, because the only hard requirement on it is a < 50 ms redirect; keeping it stateless lets it scale horizontally with the traffic.
- **Kafka clicks topic** — the durable log that fans out to two consumers (Flink and the S3 sink) and offers a 7-day replay so we can recount after a Flink bug or crash. It is here for *replay and fan-out*, not throughput — an important thing to say out loud, since 50K/sec alone wouldn't justify it over SQS.
- **Flink** — the only option that cleanly does event-time windows, watermarks for late data, and exactly-once checkpoints together; ClickHouse materialized views or Spark micro-batch each fall short on one of those.
- **OLAP (Druid/ClickHouse)** — columnar, sorted by time and ad, so a dashboard `GROUP BY` over ~100M rows/day returns in milliseconds, which Postgres cannot.
- **S3 raw clicks** — a cheap immutable copy of every click and the source of truth for the nightly recount; object storage is the right home for 200 GB/day of append-only data.
- **Billing DB** — Spark's exact daily totals, the numbers advertisers are actually invoiced from, kept in a plain relational store because that's where correctness and auditability matter most.

## Step 7: Main flow: from click to dashboard

```mermaid
sequenceDiagram
  participant U as User
  participant CS as Click Service
  participant K as Kafka
  participant F as Flink
  participant O as OLAP
  participant A as Advertiser
  U->>CS: GET /click ad 123, cid c77
  CS->>CS: verify HMAC
  CS->>K: produce click c77, acks all
  CS-->>U: 302 to advertiser URL
  K->>F: consume
  F->>F: dedup c77, add to window 12:05
  F->>O: at watermark, write ad 123, 12:05, count 842
  A->>O: clicks for ad 123 last 1 hour
  O-->>A: per minute counts
```

## Step 8: Data model & DB choice

Three stages of the data, three very different access patterns, three stores:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Per-minute aggregates | slice-and-dice `GROUP BY` over ~100M rows/day, p99 < 1 sec | **OLAP (ClickHouse/Druid)** | columnar + time-sorted, aggregates in ms; Postgres can't |
| Raw clicks | append-only, 200 GB/day, read once by the nightly batch | **S3 (Parquet)** | cheap, immutable, scan-friendly for Spark |
| Final billing totals | ~daily writes, must be exact and auditable | **Billing DB (Postgres)** | relational correctness + invoices where it matters |

```sql
-- OLAP (ClickHouse / Druid)
ad_clicks_1m(ad_id, campaign_id, minute_ts, country, device, clicks)
  PARTITION BY day, ORDER BY (ad_id, minute_ts)
-- rollups
ad_clicks_1h, ad_clicks_1d   -- materialized views
```

**Why not one database for everything?** Because the three stages want opposite things. The dashboard needs fast aggregation over huge row counts, which is exactly what a columnar OLAP engine is built for — sorted by `(ad_id, minute_ts)` and partitioned by day, it answers a `GROUP BY` in milliseconds where Postgres would take seconds. The raw clicks are a 200 GB/day firehose that is only ever read once, by the batch job, so paying for a database there is wasteful — S3 Parquet is cheap, immutable and scans well. And the final billing totals are small but legally important, so they live in Postgres where ACID correctness and auditability are the whole point. The hour and day rollups are materialized views over the minute table, so a "last 1 year" query hits the day table instead of scanning a year of minutes.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Exactly-once counting
**Requirement it serves:** every click counted exactly once, because it's money.
"Exactly-once" isn't one trick — it's three different duplicate sources, each closed separately. First, a **user double-clicks or a bot refreshes**, producing two clicks with the same `click_id`; Flink keeps keyed state `seen(click_id)` with a 10-min TTL and drops the repeat. Second, the **Click Service retries** its Kafka write after a timeout, which would duplicate the message; the idempotent producer (`enable.idempotence=true`) makes that retry a no-op. Third, **Flink itself restarts** and reprocesses from an old offset; checkpoints snapshot the Kafka offset and the window state together, and the sink upserts on `(ad_id, minute)`, so a replay overwrites the same cell rather than adding to it. And as a final safety net, anything that still slips through streaming is corrected by the nightly batch.
*Trade-off:* all that dedup state plus checkpointing makes the Flink job heavy and slow to restart — but that's the price of a count you can put on an invoice.

### 9.2 Windows, late events and watermarks
**Requirement it serves:** ~1 min freshness with each click counted in the minute it actually happened.
The subtlety is that a click's arrival time isn't its real time — network and Kafka lag mean a 12:05 click can show up at 12:06. If we windowed on *processing time*, that click would land in the wrong minute and the counts would be wrong. So we use **event time** with a **tumbling 1-minute** window keyed on the click's own timestamp. The open question then is: when do we decide a minute is "done"? That's the **watermark** — set to `max_event_ts - 30 sec`, so when the stream's clock crosses 12:06 we're confident the 12:05 window is complete and we emit it. Stragglers that arrive after that are **late events**: we keep upserting them for `allowedLateness` of 5 min, and anything later than that is sent to a side output, written to S3, and picked up by the nightly batch.
*Trade-off:* the watermark is a dial between freshness and accuracy — a larger lag catches more late clicks but delays the dashboard, a smaller one is fresher but pushes more clicks into the late path.

### 9.3 Hot ad partitioning
**Requirement it serves:** one viral ad must not lag the whole pipeline.
If we key the stream by `ad_id`, a single viral ad — say the headline IPL banner at 20K QPS — maps to one Kafka partition and one Flink task, which overloads while every other task sits idle. The fix is **salting**: key by `ad_id + random(0..N-1)` so the hot ad's clicks spread across N tasks that each keep a partial count, then a second stage sums those partials back by `ad_id`. We only salt the handful of known hot ads (by config, or by dynamic detection), because salting every ad would add overhead for no benefit on the 99% that aren't hot.
*Trade-off:* the two-stage aggregation adds a little latency and code complexity, paid only where a single partition would otherwise melt.

### 9.4 Batch reconciliation (Lambda style)
**Requirement it serves:** 100% billing accuracy, verified independently of the stream.
The streaming path is fast but it's a complex, stateful system, and complex systems have bugs you don't notice until the money is wrong. So we run a second, dumb-but-correct path. Kafka Connect lands raw clicks in S3 as hourly Parquet, and a nightly **Spark** job recounts from scratch — distinct on `click_id`, grouped by `(ad_id, minute)` — which is the exact truth with no windowing or watermarks to get wrong. We then compare it to the streaming numbers; if the difference exceeds a threshold it alerts and overwrites the OLAP figures, and **billing is always taken from the batch, never the stream**. When the interviewer asks "why not Kappa (Flink only)?", the honest answer is that Flink alone can be correct if replay and exactly-once are rock-solid — but for billing, a cheap independent double-check is worth it.
*Trade-off:* you run and maintain two pipelines, and final billing numbers are a day late — an easy price for never billing an advertiser wrong.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Kafka** ingestion | 50K QPS, 2 consumers, 7-day replay | **Direct DB:** hot rows. **SQS:** one consumer, no replay. Sacrifice: Kafka ops |
| **Flink** aggregation | Event-time windows, watermarks, exactly-once | **ClickHouse MVs:** weak dedup/late events. **Spark micro-batch:** latency. Sacrifice: stateful job is hard |
| **Tumbling 1 min** | Simple, matches dashboard | **Sliding:** event in many windows. Sacrifice: nothing below 1 min |
| **OLAP (ClickHouse/Druid/Pinot)** | Group by < 1 sec on ~100M rows/day | **Postgres:** slow. **Cassandra:** no ad-hoc group by. Sacrifice: costly updates, extra store |
| **Spark reconciliation** | Exact truth from raw | **Kappa only:** a bug = wrong money, unnoticed. Sacrifice: two pipelines, next-day billing |
| **click_id + HMAC** | Dedup + no fake URLs | **IP + ad_id dedup:** drops real clicks behind NAT. Sacrifice: signing at ad serving |
| **Salted keys** (hot ads) | No single hot partition | **Salt every ad:** pointless overhead. Sacrifice: maintain a hot list |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Kafka slow / down | Click not recorded | Local disk buffer, still redirect; RF 3 |
| Flink crash | Dashboard stops | Restart from checkpoint, offset replay, idempotent sink |
| OLAP down | Dashboard down | Sink backpressure, data safe in Kafka; show stale cache |
| Hot ad | One task lags | Salting + two stages |
| Bot click flood | Fake bill | Per IP/user rate limit, dedup, batch fraud filter before billing |

## Step 12: How to make it better (say this yourself at the end)

- **Fraud stage** in Flink: 20 clicks in 1 min → flag
- **Real-time top-K:** Count-Min Sketch + heap
- **Retention tiers:** 1-min data for 30 days, then hourly only
- **Drift alert:** stream vs batch > 0.1% → page on-call

## Step 13: Likely follow-up questions

- "Why wait for the Kafka ack before redirecting?" → billing data; ack ~5–10ms fits the budget
- "Event 1 day late?" → dropped by streaming, counted by batch
- "End-to-end exactly-once?" → idempotent producer + checkpoint + upsert sink + click_id dedup
- "Query 1 year?" → from the day rollup table
- "Kappa vs Lambda?" → 9.4
- **Senior signal:** the Kafka ack is on the redirect's critical path → slow Kafka = every redirect slow. Local disk buffer + redirect on timeout; make stream-vs-batch drift an alerting metric, or billing errors pile up silently.

## 2-minute recap (read this before the interview)

> Click Service verifies the signed `click_id` → Kafka (acks=all) → 302. Kafka partitioned by `ad_id` (for 2 consumers + 7-day replay). Flink: event-time 1 min tumbling, watermark close, 5 min lateness, the rest to a side output. Exactly-once = dedup state + idempotent producer + checkpoints + `(ad_id, minute)` upsert. OLAP (ClickHouse/Druid) + hourly/daily rollups. Raw in S3, nightly Spark recount reconciles OLAP + billing. Hot ads: salting + two stages.

## Checklist

- [ ] I can explain the click → redirect → Kafka flow and why we redirect after the ack
- [ ] I can explain tumbling windows, event time and watermarks
- [ ] I can tell the 3 layers of exactly-once (dedup, checkpoint, idempotent sink)
- [ ] I can tell why an OLAP store, and why not Postgres
- [ ] I can explain the role of batch reconciliation (Lambda)
- [ ] I can explain salting and two-stage aggregation for hot ads
- [ ] I can tell 3 trade-offs from the decision table without looking
