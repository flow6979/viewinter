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

**In one line:** on every ad click we record it, redirect to the advertiser in under 50 ms, and show per-ad per-minute counts on a dashboard. The twist: those counts feed **billing**, so a wrong count is wrong money — undercount cheats us, overcount cheats the advertiser.

**What's being tested:** running two pipelines with different guarantees off the same stream. The dashboard wants freshness (counts within a minute) and tolerates tiny error; billing wants exactness and can wait until tomorrow. Real skills: a fast ingestion path that never loses a click, stream processing with event-time windows + watermarks, true exactly-once counting, an OLAP store for sub-second slice-and-dice, and a nightly batch recount that reconciles before anyone is billed.

---

## Step 1: Clarify with the interviewer (3–5 min)

The one question that reshapes everything is "how accurate must billing be" — establish that and rough scale first. Each answer moves the design:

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

**Non-functional (in priority order)** — accuracy above latency (unusual, worth stating), which is why we accept a slower two-pipeline design:
1. **Accuracy first.** Counts exactly-once, a click never lost — they become invoices. Pay for it with a redundant batch recount.
2. **Latency.** Redirect p99 < 50 ms (a slow redirect loses user + click); dashboard query p99 < 1 sec.
3. **Freshness.** Dashboard up to ~1 min stale — this is what lets us aggregate in streaming windows instead of counting live.
4. **Scale:** 50K QPS peak, ~1B clicks/day, 1 year retention.

**CAP choice:** ingestion → **availability** (redirect even if Kafka is momentarily down, buffer locally — losing the user is worse). Dashboard eventual (~1 min). Billing → **strong consistency**, final only after the nightly recount — the two parts get opposite guarantees on purpose.

## Step 3: Estimation (only what changes the design)

The numbers matter less for volume, more for *shape* — why we pre-aggregate and why Kafka is for replay, not throughput:

- **Write rate ~12K QPS avg, 50K peak** (1B/day) — not huge. The problem is an `UPDATE count+1` per click hammering the same popular ad's row → **pre-aggregate** into per-minute counts. So Kafka earns its place on **replay + 2 consumers**, *not* throughput (Step 6).
- **Raw data ~200 GB/day** (~200 bytes/event) → lands in S3; only aggregates live in the query store.
- **Aggregation collapses rows** — 10M ads × 1440 min is a theoretical 14B rows/day, but only active ads produce rows → ~**100M rows/day**, which an OLAP store handles comfortably.

> **Say:** "I aggregate into 1-minute windows — one row per ad per minute per (country, device) — so 50K clicks/sec collapses to ~1K rows/sec written, which is why the DB never sees hot rows."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| ClickEvent | click_id (unique, generated at impression time), ad_id, campaign_id, user_id, ip, country, device, ts |
| AdAggregate | ad_id, minute_bucket, country, device, click_count |
| Ad | ad_id, campaign_id, advertiser_id, target_url |

```mermaid
erDiagram
  AD {
    string ad_id PK
    string campaign_id FK
    string target_url
  }
  CLICK_EVENT {
    string click_id PK
    string ad_id FK
    string country
  }
  AD_AGGREGATE {
    string ad_id FK
    datetime minute_bucket
    int click_count
  }
  AD ||--o{ CLICK_EVENT : "generates (ad_id)"
  AD ||--o{ AD_AGGREGATE : "rolls up (ad_id)"
  CLICK_EVENT ||--o{ AD_AGGREGATE : "counted in (ad_id)"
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

Start with the obvious version and let the requirements dismantle it:

- **v1:** the click service inserts every click into Postgres, the dashboard runs `GROUP BY ad_id, minute` on demand. Fine up to ~1K/sec (worth saying). Now break it:
- **The dashboard `GROUP BY` can't scan 1B rows/day in under a second** → pre-aggregate per-minute counts into an **OLAP store (Druid/ClickHouse)** so reads are over ~100M small rows, not a billion.
- **Two readers need the same clicks, and we must survive bugs** (live aggregator + raw archiver both need every click; an aggregator bug needs a recount) → clicks on **Kafka**, two consumers (stream job + S3 sink), 7-day replay. (This, not 50K QPS, is why Kafka is here.)
- **Counting correctly over time needs real stream semantics** (clicks arrive out of order + late; no double-count on restart) → **Flink** with event-time windows, watermarks, exactly-once checkpoints.
- **Streaming is "good enough", billing needs "exact"** → keep a cheap raw copy in **S3** + a nightly **Spark** batch that recounts from scratch and reconciles — billing from batch, dashboard from stream.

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

**Flow:** The browser hits the Click Service → verifies the signed `click_id` → writes to the **Kafka clicks topic** with `acks=all` (durably committed before responding) → 302-redirects to the advertiser. Stateless, so the whole thing stays under 50 ms. **Flink** consumes from Kafka, aggregates over event-time windows with watermarks + exactly-once checkpoints, writes per-minute rollups into the **OLAP store** — keeping the dashboard ~1 min fresh. From the *same* topic an **S3 sink** keeps a cheap raw copy; nightly **Spark** recounts exactly and writes corrected numbers to **OLAP** + authoritative totals to the **Billing DB**. The advertiser's query → Query Service picks the right rollup (minute/hour/day) → slice-and-dice from **OLAP** under 1 sec.

**What lives where:** **Click Service** = stateless + thin (only hard requirement is a < 50 ms redirect; stateless → scales horizontally). **Kafka clicks topic** = durable log fanning out to 2 consumers (Flink + S3 sink) + 7-day replay to recount after a Flink bug — here for *replay + fan-out*, not throughput (50K/sec alone wouldn't justify it over SQS). **Flink** = the only option that cleanly does event-time windows + watermarks + exactly-once checkpoints together (ClickHouse MVs or Spark micro-batch each fall short on one). **OLAP (Druid/ClickHouse)** = columnar, time+ad-sorted, so a `GROUP BY` over ~100M rows/day returns in ms (Postgres can't). **S3 raw clicks** = cheap immutable copy, source of truth for the recount; right home for 200 GB/day append-only. **Billing DB** = Spark's exact daily totals, what advertisers are invoiced from, relational for correctness + auditability.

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

**Why not one database?** The three stages want opposite things. The dashboard needs fast aggregation over huge row counts — exactly a columnar OLAP engine, sorted by `(ad_id, minute_ts)` + partitioned by day, answering a `GROUP BY` in ms where Postgres takes seconds. The raw clicks are a 200 GB/day firehose read only once (by the batch) → a DB is wasteful, S3 Parquet is cheap, immutable, scans well. Final billing totals are small but legally important → Postgres, where ACID + auditability are the point. Hour/day rollups are materialized views over the minute table, so "last 1 year" hits the day table, not a year of minutes.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Exactly-once counting
**Requirement:** every click counted exactly once, because it's money.
"Exactly-once" isn't one trick — three duplicate sources, each closed separately. **User double-clicks / bot refreshes** → two clicks, same `click_id`; Flink keeps keyed state `seen(click_id)` (10-min TTL) and drops the repeat. **Click Service retries** its Kafka write after a timeout → the idempotent producer (`enable.idempotence=true`) makes the retry a no-op. **Flink restarts** from an old offset → checkpoints snapshot the Kafka offset + window state together, and the sink upserts on `(ad_id, minute)`, so a replay overwrites the same cell. Final net: anything that slips through is corrected by the nightly batch.
*Trade-off:* all that dedup state + checkpointing makes Flink heavy and slow to restart — the price of a count you can invoice.

### 9.2 Windows, late events and watermarks
**Requirement:** ~1 min freshness with each click counted in the minute it actually happened.
A click's arrival time isn't its real time — network + Kafka lag mean a 12:05 click shows up at 12:06. Windowing on *processing time* would land it in the wrong minute. So **event time** with a **tumbling 1-minute** window keyed on the click's own timestamp. When is a minute "done"? The **watermark** = `max_event_ts - 30 sec`, so when the stream clock crosses 12:06 we emit the 12:05 window. Stragglers after that are **late events**: upserted for `allowedLateness` of 5 min, anything later goes to a side output → S3 → nightly batch.
*Trade-off:* the watermark is a freshness-vs-accuracy dial — larger lag catches more late clicks but delays the dashboard, smaller is fresher but pushes more into the late path.

### 9.3 Hot ad partitioning
**Requirement:** one viral ad must not lag the whole pipeline.
Keying by `ad_id`, a single viral ad — the headline IPL banner at 20K QPS — maps to one Kafka partition + one Flink task, which overloads while others sit idle. Fix: **salting** — key by `ad_id + random(0..N-1)` so the hot ad spreads across N tasks each keeping a partial count, then a second stage sums partials back by `ad_id`. Only salt the handful of known hot ads (config or dynamic detection); salting every ad adds overhead for no benefit on the 99% that aren't hot.
*Trade-off:* two-stage aggregation adds a little latency + complexity, paid only where a single partition would melt.

### 9.4 Batch reconciliation (Lambda style)
**Requirement:** 100% billing accuracy, verified independently of the stream.
The streaming path is fast but complex and stateful, and complex systems have bugs you don't notice until the money is wrong. So run a second, dumb-but-correct path. Kafka Connect lands raw clicks in S3 as hourly Parquet, and a nightly **Spark** job recounts from scratch — distinct on `click_id`, grouped by `(ad_id, minute)` — exact truth with no windowing/watermarks to get wrong. Compare to the stream; if the diff exceeds a threshold it alerts + overwrites OLAP, and **billing is always from the batch, never the stream**. "Why not Kappa (Flink only)?" — Flink alone can be correct if replay + exactly-once are rock-solid, but for billing a cheap independent double-check is worth it.
*Trade-off:* two pipelines to maintain, and final billing is a day late — an easy price for never billing an advertiser wrong.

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
