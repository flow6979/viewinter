---
title: Design Distributed Logging & Monitoring (ELK / Datadog)
order: 26
tier: 2
time: 25
patterns: [Log pipeline, Buffering, Back-pressure, Time-based indices, Tiered storage, Sampling]
topics: [20-reliability-observability, 07-message-queues-kafka, 14-search-indexing, 12-blob-storage-cdn, 04-sharding-consistent-hashing, 15-counting-top-k, 11-rate-limiting]
askedAt: [Datadog, Amazon, Microsoft, Uber, Flipkart, Atlassian]
---

# Design Distributed Logging & Monitoring (ELK / Datadog)

**In one line:** thousands of servers emit logs and metrics; the platform collects them, lets an engineer search them in seconds, and pages someone when something breaks. The whole problem is dominated by three forces pulling against each other: **the volume is TBs/day, the collection must never slow the app down, and the storage bill must stay sane.** Every real decision in this design is one of those three forces winning.

**What the interviewer is really testing:** can you build an ingest pipeline that absorbs an incident's 5–10x burst without losing error logs or stalling the app — a durable Kafka buffer with back-pressure, time-based Elasticsearch indices that drop by date instead of per-document, tiered storage so a year of data isn't on SSD, and a clear story on metrics vs logs vs traces and the high-cardinality trap.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Logs, metrics, traces?" | Logs core + metrics/alerting | Search store + TSDB |
| "How many hosts, how much volume?" | 50K hosts, ~10TB logs/day | Kafka buffer, sharded ES |
| "Search latency? Ingest lag?" | < 2-5 sec, lag < 30 sec | Refresh ~5-10 sec |
| "Retention?" | 7 days fast, 30 days slow, 1 year archive | Hot/warm/cold + S3 |
| "Can some logs be dropped?" | Debug yes, error/audit no | Level-based sampling |
| "Multi-tenant (like Datadog)?" | Yes | Per-tenant quotas |
| "Can PII appear?" | Yes | Masking in the pipeline |

> **Say:** "This is write-heavy and read-light, and almost every read is for recent data. So I'll decouple ingest from storage with Kafka, and tier the storage by age — recent on fast disk, old on cheap archive."

## Step 2: Requirements

**Functional**
1. Agent ships logs → parse + enrich → store
2. Search: full text + fields (service=payments AND level=ERROR, last 15 min)
3. Metrics dashboards (CPU, latency, error rate)
4. Alerts → PagerDuty/Slack (error rate > 5% for 5 min)

**Out of scope:** deep tracing (only trace_id linking), APM profiling, billing, query UI, ML anomaly detection.

**Non-functional (in priority order)**
1. **Zero impact on the app:** slow logging must not slow the app
2. **Durability:** error/audit never lost (debug may be sampled)
3. **Freshness + latency:** lag < 30 sec, last-15-min search p95 < 5 sec
4. **Scale:** ~10TB/day, ~250K events/sec avg, 5-10x during an incident
5. **Cost:** 7 days hot, 30 days slow-searchable, 1 year S3 archive

**CAP choice:** **AP**: ingest always accepts, search may lag 10-30 sec; dropping logs is worse than stale search.

## Step 3: Estimation (only what changes the design)

Estimate only until a number forces a decision, then stop. For logging, nearly every number is about one thing — storage cost — because that's what sets how long you can keep data searchable.

- **The ingest rate tells you a queue is non-negotiable.** 10TB/day is about **~120MB/sec on average**, but logs are bursty, so peak is nearer **~400MB/sec**. At ~500 bytes per log line that's **~250K events/sec average, ~800K at peak**. You cannot index 800K events/sec directly into Elasticsearch while it's also serving searches — so something has to absorb that burst, which is the whole reason for a Kafka buffer in front.
- **A year in Elasticsearch is physically impossible, so tiering isn't optional.** ES adds ~1.2–1.5x overhead for its index structures, and with one replica you land at **~25–30TB of disk per day**. Just 7 days hot is already ~200TB; a full year would be petabytes of SSD — absurd. That single fact forces the hot/warm/cold design and an S3 archive for anything older.
- **S3 is what makes a year affordable.** Compressed ~10x, a day of logs is ~1TB on S3, so a year is **~365TB** — cheap object storage instead of hot SSD. That's why old data moves to S3 rather than being deleted.
- **Kafka buys you hours of safety, not days.** At 120MB/sec, 72 hours is ~31TB raw; compressed ~5x and replicated RF 3, that's **~20TB of Kafka disk**. So the realistic buffer is **~72 hours** — enough to ride out an ES outage, but not a substitute for durable storage.
- **The worst case is an incident, and it's the reason the buffer exists.** Incidents bring **5–10x the volume at exactly the moment ES is already busy serving frantic searches.** That correlation — spike and load arriving together — is what would melt a bufferless pipeline, so a durable buffer is a must, not a nice-to-have.

> **Say:** "Storage cost drives everything here: recent data on SSD for fast search, older data on cheap disk, and a year compressed on S3. A year in Elasticsearch would be petabytes of SSD, which is why tiering is forced, not chosen."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| LogEvent | timestamp, tenant_id, service, host, level, message, trace_id, attributes (key-value) |
| Metric point | name, tags (service, host, region), timestamp, value |
| Span (trace) | trace_id, span_id, parent_id, service, duration |
| Index | `logs-{tenant}-{yyyy.MM.dd}`, tier (hot/warm/cold) |
| AlertRule | id, query, threshold, window, channel |
| Tenant | id, daily_quota, retention_days |

```mermaid
erDiagram
  TENANT ||--o{ LOG_EVENT : emits
  TENANT ||--o{ METRIC_POINT : emits
  TENANT ||--o{ ALERT_RULE : defines
  TENANT ||--o{ INDEX : owns
  INDEX ||--o{ LOG_EVENT : stores
  SPAN ||--o{ LOG_EVENT : correlates
```

## Step 5: APIs

```http
POST /v1/logs/ingest      [ {ts, service, level, msg, attrs} ... ]    → 202
     Header: X-API-Key: <tenant key>, Content-Encoding: gzip
POST /v1/metrics          [ {name, tags, ts, value} ... ]             → 202
GET  /v1/logs/search?q=level:ERROR AND service:payments&from=-15m      → {hits, aggs}
POST /v1/alerts           {query, threshold, window: 5m, notify}      → {alertId}
```

> **Say:** "Ingest takes gzipped batches and returns `202` immediately — the agent never sends one line at a time, and it never waits on storage. That's what keeps logging off the app's critical path."

## Step 6: High-level design

The cleanest way to design this live is to build the obvious thing first and then let each requirement break it, so every component you add has a reason the interviewer just watched you discover.

**v1 — the strawman.** Put a **Filebeat agent** on each host that ships log lines straight to **Elasticsearch**, and point **Kibana** at it for search. For a few hundred hosts this genuinely works, and saying so shows you don't over-build. Now break it, one requirement at a time:

1. **The ingest burst breaks the direct write.** At ~800K events/sec at peak — and 5–10x that momentarily during an incident — agents writing straight into ES either block (and slow the app) or drop logs when ES is busy. → Put a **durable queue (Kafka)** between ingest and storage. The agents and the gateway only have to hand off to Kafka; the burst sits safely in the log, and ES drains it at its own pace. Kafka also lets **more than one consumer** read the same stream, which we'll need in a moment.
2. **A year of data can't live in Elasticsearch.** 25–30TB/day of ES disk makes a year physically impossible. → Have the processors write **two ways**: a searchable copy into **Elasticsearch** for recent data (with hot/warm/cold tiers), and a compressed copy into an **S3 archive** for the long tail. ES stays small and fast; S3 keeps a year affordable.
3. **Metrics in a text index are wasteful.** Aggregating "error rate over 5 minutes" by scanning log documents is slow and expensive. → Send numeric metrics down a **separate path** into a **Time-series DB**, which stores them compressed and aggregates them far cheaper and faster than ES. Metrics skip Kafka because they're already small and pre-aggregated at the agent.
4. **One noisy tenant can starve everyone.** With open ingest, a single misbehaving service or tenant can flood the pipeline. → Front ingest with an **Ingest Gateway** that does API-key auth and enforces per-tenant quota and rate limits before anything hits Kafka.
5. **Alerting shouldn't re-query storage every minute.** → Run a stateless **Alert Evaluator** that reads thresholds off the TSDB and log-pattern rules off the Kafka stream directly (a second consumer group), so pages don't wait on ES search load.

That reasoning produces this architecture:

```mermaid
flowchart LR
  H["Hosts with Fluent Bit agent"] --> IG["Ingest Gateway (auth, quota)"]
  IG --> K[["Kafka logs topic"]]
  K --> LS["Processors (parse, enrich, mask, sample)"]
  LS --> ES[("Elasticsearch hot-warm-cold")]
  LS --> S3[("S3 archive compressed")]
  H --> MA["Metrics agent"]
  MA --> TS[("Time-series DB Prometheus or M3")]
  K --> AL["Alert Evaluator"]
  TS --> AL
  AL --> NT["PagerDuty or Slack"]
  ES --> KB["Kibana or Query UI"]
  TS --> GF["Dashboards Grafana"]
```

**FR mapping:** FR1 (collect + store) → Agent + Gateway + Kafka + Processors + ES/S3; FR2 (search) → Elasticsearch + Kibana; FR3 (metrics dashboards) → Metrics agent + TSDB + Grafana; FR4 (alerts) → Alert Evaluator → PagerDuty/Slack.

**Walk one log line through it:**
1. **Ingest (write).** The host's **Fluent Bit agent** tails the log files, buffers to local disk, and ships batched, gzipped payloads to the **Ingest Gateway**, which authenticates the API key and checks the tenant's quota and rate limit. If everything passes, the gateway produces to the **Kafka logs topic** and returns `202`. Crucially, the app itself only ever writes to a local file — it never waits on the network or on storage, which is NFR1 satisfied by construction.
2. **Process and store.** The **Processors** (Vector/Logstash) are the first Kafka consumer group. They do the CPU-heavy work — parse unstructured lines, enrich with metadata, mask PII, and sample out low-value debug — and they scale independently of ES because parsing load and search load are different problems. Each processed line goes two ways: into **Elasticsearch** so it's searchable now, and into the **S3 archive** compressed so it survives cheaply for a year.
3. **Metrics (separate path).** The host's **Metrics agent** writes numbers straight to the **Time-series DB**, deliberately bypassing Kafka — metrics are already small and aggregated, so the log buffer would add cost without benefit.
4. **Alerting (async).** The **Alert Evaluator** is the second Kafka consumer group plus a TSDB reader: it runs threshold rules against the TSDB and log-pattern rules against the Kafka stream, and on a match it pages via **PagerDuty / Slack**. Reading Kafka directly means alerts fire even if ES is lagging.
5. **Read.** An engineer's log search hits **Kibana / Query UI** → Elasticsearch for recent data (older data is fetched from S3 via Athena, in minutes); dashboards hit **Grafana** → the TSDB.

**What lives where, and why:**
- **Agent (Filebeat/Fluent Bit)** — the local disk buffer is the single most important piece for NFR1: it tails files and batches + gzips, so a slow network or a down pipeline never propagates back into the app. The app writes to a file; that's all it knows.
- **Ingest Gateway** — the one place to authenticate and enforce per-tenant quotas, so a noisy neighbour is stopped at the door rather than deep in the pipeline.
- **Kafka (logs topic)** — the shock absorber. It holds ~72 hours of data so an ES outage means "delayed," not "lost," it gives replay after a bad processor deploy, and it feeds two independent consumer groups (processors and the alert evaluator) from one stream.
- **Processors** — parse/mask/sample is CPU-heavy and bursty; keeping it separate from ES lets each scale on its own axis.
- **Elasticsearch (hot/warm/cold)** — the recent 7–30 days, where sub-second free-text search actually matters; it stays small because the long tail lives elsewhere.
- **S3 archive** — a year of compressed logs at ~10x lower cost than ES; the price you pay is that querying it (Athena) takes minutes, which is fine for old data.
- **Time-series DB** — numeric metrics, where columnar/compressed storage aggregates far cheaper and faster than scanning text documents.
- **Alert Evaluator** — stateless on purpose; it owns no data, it just evaluates the TSDB and Kafka, so it's trivial to scale and restart.

## Step 7: Main flow: from log line to search

```mermaid
sequenceDiagram
  participant A as App
  participant F as Fluent Bit
  participant G as Ingest Gateway
  participant K as Kafka
  participant P as Processor
  participant E as Elasticsearch
  participant U as Engineer
  A->>F: write log line to stdout file
  F->>F: buffer, batch 1000 lines, gzip
  F->>G: POST ingest batch
  G->>K: produce, partition by tenant and service
  G-->>F: 202
  K->>P: consume batch
  P->>P: parse, enrich, mask PII, sample debug
  P->>E: bulk index into logs-t1-2026.10.03
  U->>E: search level ERROR last 15 min
  E-->>U: hits in about 1 sec
```

## Step 8: Data model & DB choice

Start from how each kind of telemetry is written and read, and the right store falls out of each:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Recent logs (7–30 days) | huge write rate, read by free-text + fields over recent time, retention by age | **Elasticsearch, time-based indices** | inverted index gives sub-second search; dropping a whole daily index is a cheap retention knob |
| Old logs (up to 1 year) | written once, rarely read, read by time range when read at all | **S3 archive, compressed** | ~10x cheaper than ES; minutes-latency via Athena is acceptable for cold data |
| Metrics (numbers over time) | very high write, read as aggregates ("error rate over 5m") | **Time-series DB** | columnar + Gorilla compression aggregates far cheaper/faster than scanning text docs |
| Traces (one request's path) | sampled writes, read by `trace_id` | **Jaeger/Tempo on object storage** | sampled volume, keyed lookups, no free-text needed |

```json
// ES index template: logs-{tenant}-{date}
{
  "@timestamp": "date", "tenant_id": "keyword", "service": "keyword",
  "host": "keyword", "level": "keyword", "trace_id": "keyword",
  "message": "text", "attrs": "flattened"
}
// settings: shards based on size (~30-50GB per shard), refresh_interval 10s
```

Two choices inside the ES mapping carry their own reasoning. **Time-based indices** (a new index per day, rolling over at ~50GB) mean retention is just "drop the old index" — a metadata operation — instead of deleting hundreds of millions of documents one by one, which Elasticsearch is slow and expensive at. And only `message` is `text` (tokenised for free-text search); everything you filter or aggregate on — service, host, level, trace_id — is `keyword`, because making every field full-text roughly doubles the disk and buys nothing you query.

**Why not just put everything in Elasticsearch?** Because the three telemetry types have genuinely different access patterns, and forcing them into one store makes each worse. Metrics are numbers you aggregate — a TSDB compresses and rolls them up for a fraction of the cost ES would spend indexing them as documents. A year of logs is write-once, read-rarely — paying for ES disk and indexing on data nobody searches is pure waste, so it belongs on S3. Traces are sampled and looked up by key, not searched. ES earns its (expensive) keep only for the one thing it's uniquely good at: fast free-text search over recent logs. Matching each store to its pattern is exactly how you keep the bill down.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Back-pressure: what if ES gets slow?
**NFR:** zero impact on the app + durable error logs.
- ES slow → Kafka lag grows; **data is safe**, just late. Processors use adaptive bulk; ES `429` → exponential backoff.
- Kafka full → Gateway 429 → agent disk buffer → full → **drop debug/info first**, error/audit last.
- The app never blocks: bounded buffer, drop + counter metric.

```mermaid
flowchart LR
  A["App"] --> F["Agent disk buffer"]
  F --> K[["Kafka 72h retention"]]
  K --> P["Processor"]
  P -- "429 backoff" --> E[("Elasticsearch")]
  P -. "always" .-> S3[("S3 archive")]
```

> **Say:** "A buffer at every layer: agent, Kafka, processor retry. ES down = delayed, not lost; we can also reindex from S3."

**Trade-off:** in a long outage search lags, in a very long one debug is dropped.

### 9.2 Storage tiers, ILM and cost
**NFR:** cost, 7 days fast + 1 year archive.
- **Hot (0-2 days):** SSD, indexing + most queries. **Warm (3-7):** HDD, read-only, force-merge to 1 segment, fewer replicas.
- **Cold/Frozen (7-30):** S3 searchable snapshots. **Archive:** dropped from ES after 30 days, S3 Glacier for 1 year.
- ILM: rollover → move → delete, automatically.
- Cost levers: **sampling** (debug 10%, info 50%, error 100%), **compression** (zstd/best_compression), **field drop**, **logs → metrics** (a count instead of every request log).

**Trade-off:** old logs are slow (cold) or need rehydration; in return 5-10x lower cost.

### 9.3 Metrics vs logs vs traces
**NFR:** cost + FR3, the cheapest store per question.
| | Metrics | Logs | Traces |
|---|---|---|---|
| What it is | Numbers over time | Text detail of an event | One request's path across services |
| Question | "Did error rate go up?" | "Why did it fail?" | "Which service is slow?" |
| Cost | Cheapest | Expensive (volume) | Sampled, medium |
| Store | TSDB | Elasticsearch | Jaeger/Tempo |

- Link via `trace_id`: alert (metric) → trace → that request's logs. This is Datadog's main value.

**Trade-off:** three stores to operate instead of one.

### 9.4 High cardinality and multi-tenancy
**NFR:** one tenant or bad tag must not take everyone down.
- **Cardinality:** `user_id`/`request_id` as a tag → tens of millions of series → TSDB memory blows up. Tags stay bounded (service, region, status_code); IDs go to logs/traces. Per-tenant **series limit** + new-tag alert.
- ES dynamic fields → mapping explosion → `flattened` / field limit (1000).
- **Multi-tenant:** small tenants in shared indices + `tenant_id`, big ones dedicated. Ingest quota + query timeout (noisy neighbour).

**Trade-off:** limits will sometimes reject genuine data/queries.

### 9.5 Alerting pipeline
**NFR:** alert within 1-2 min, few false pages.
- **Metric:** TSDB query every 30-60 sec (`error_rate > 5% for 5m`); the `for` window reduces flapping.
- **Log:** streaming match on Kafka (Flink), cheaper than a per-minute ES query.
- Dedup + grouping (100 hosts → 1 incident), silences, team routing.
- Dead man's switch: page if the heartbeat alert does not arrive.

**Trade-off:** `for` + dedup make alerts ~5 min late, but no flapping pages.

## Step 10: Decision table (what we chose, why, what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Kafka buffer** | 800K/sec, 72h replay, 2 consumers | **Agent → ES:** block/loss. **SQS/RabbitMQ:** expensive, no replay. Sacrifice: ~20TB Kafka ops |
| **Elasticsearch** for logs | Search in seconds | **ClickHouse/Loki:** cheaper, weak free-text. **Athena:** minutes. Sacrifice: indexing cost, disk |
| **Time-based indices + ILM** | Index drop, simple tiering | **One big index:** slow delete. Sacrifice: many indices |
| **Hot/warm/cold + S3 archive** | 5-10x cheaper, recent stays fast | **All SSD for 1 year:** very expensive. Sacrifice: old data slow |
| **Separate TSDB for metrics** | Compressed, fast aggregation | **Metrics in ES:** costly, slow. Sacrifice: one more store |
| **Level-based sampling** | Less volume, all errors kept | **Keep all:** cost explodes. **Random drop:** loses errors. Sacrifice: less debug detail |
| **Agent with local buffer** | Zero app impact | **Direct HTTP:** app latency. Sacrifice: host disk |
| **Per-tenant quotas** | Noisy neighbour protection | **No limits:** one bug stops everyone. Sacrifice: 429 on bursts |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Log storm in an incident | 10x volume | Kafka absorbs, dynamic info/debug sampling, tenant 429 |
| Kafka broker down | Partition unavailable | RF 3, `acks=all` for error logs |
| Hot shard (one service) | ES node overloaded | Tenant+service partition, separate index, more primaries |
| Mapping explosion | ES master slow | Field limit, `flattened`, schema validation |
| Agent disk full | Logs dropped | Drop low-priority first, agent health metric |
| Big query (30-day regex) | Slow for all | Timeout, per-tenant concurrency, async on cold tier |

## Step 12: How to make it better (say this yourself at the end)

> "If I had more time, I would improve these:"
- Columnar log store (ClickHouse/Loki style) indexing only labels; cheaper than full-text ES
- Automatic log-to-metric + pattern clustering (grouping similar logs)
- Tail-based trace sampling: full traces only for slow/error ones
- On-demand queries on the S3 archive (like Athena), no rehydration

## Step 13: Likely follow-up questions

- "Why no user_id tag in metrics?" → high cardinality, series explosion
- "Log ordering?" → roughly per host/service, sort by timestamp; global order not needed
- "PII?" → regex/field masking in the processor (card, phone, email), allowlist
- "Noisy tenant?" → quotas, dedicated index, query limits
- "Logs from 30 days ago?" → cold tier searchable snapshot or rehydrate from S3
- **Senior signal:** the worst time is an **incident**: 5-10x volume while search also peaks, indexing vs search on hot nodes. Plan: prioritise errors, dynamic sampling, separate ingest/search capacity, logging stack must not depend on the systems it monitors.

## 2-minute recap (read this before the interview)

> Agent → Gateway (auth, quota) → Kafka (shock absorber) → processors (parse, mask, sample) → ES + S3. ILM: hot → warm → cold → delete. Metrics in a TSDB, traces in Jaeger, linked by trace_id. Alerts on TSDB + Kafka, with dedup. No high-cardinality tags; tenant quotas.

## Checklist

- [ ] I can draw the Agent → Kafka → Processor → ES/S3 pipeline without looking
- [ ] I can explain the full chain of the Kafka buffer and back-pressure
- [ ] I can explain why we use time-based indices and hot/warm/cold ILM
- [ ] I can tell 4 ways to cut logging cost
- [ ] I can tell the difference between metrics, logs and traces, and how to link them
- [ ] I can explain the high cardinality problem and its fix
- [ ] I can explain multi-tenant isolation (quotas, dedicated indices)
- [ ] I can explain dedup and flapping handling in the alerting pipeline
