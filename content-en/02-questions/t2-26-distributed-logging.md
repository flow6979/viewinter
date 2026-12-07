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

**In one line:** thousands of servers emit logs and metrics; the platform collects them, lets an engineer search in seconds, and pages someone when something breaks. Three forces pull against each other: **TBs/day of volume, collection must never slow the app, and the storage bill must stay sane.** Every decision is one of them winning.

**What's being tested:** an ingest pipeline that absorbs an incident's 5–10x burst without losing error logs or stalling the app — durable Kafka buffer + back-pressure, time-based ES indices that drop by date not per-document, tiered storage so a year isn't on SSD, and a clear metrics-vs-logs-vs-traces + high-cardinality story.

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

Nearly every number here is about one thing — storage cost — which sets how long data stays searchable.

- **Ingest rate → a queue is non-negotiable.** 10TB/day ≈ ~120MB/sec avg, ~400MB/sec peak (bursty). At ~500 bytes/line that's **~250K events/sec avg, ~800K peak** — can't index that into ES while it also serves searches, so Kafka absorbs the burst.
- **A year in ES is physically impossible → tiering is forced.** ES adds ~1.2–1.5x overhead; one replica → **~25–30TB disk/day**. 7 days hot alone ≈ 200TB; a year = petabytes of SSD. Forces hot/warm/cold + S3 archive.
- **S3 makes a year affordable.** Compressed ~10x → ~1TB/day, **~365TB/year** of cheap object storage. So old data moves to S3, not deleted.
- **Kafka buys hours, not days.** 120MB/sec × 72h ≈ 31TB raw; ~5x compressed, RF 3 → **~20TB Kafka disk**. Realistic buffer **~72h** — rides out an ES outage, not a durable store.
- **Worst case = incident:** **5–10x volume exactly when ES is already serving frantic searches.** That correlation is what melts a bufferless pipeline — the buffer is a must.

> **Say:** "Storage cost drives everything: recent on SSD, old on cheap disk, a year compressed on S3. A year in ES would be petabytes of SSD — tiering is forced, not chosen."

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
  TENANT {
    string id PK
    int daily_quota
    int retention_days
  }
  INDEX {
    string id PK
    string tenant_id FK
    string tier
  }
  LOG_EVENT {
    string id PK
    string tenant_id FK
    string index_id FK
    string trace_id FK
    string level
  }
  METRIC_POINT {
    string id PK
    string tenant_id FK
    string name
    float value
  }
  ALERT_RULE {
    string id PK
    string tenant_id FK
    string query
    float threshold
  }
  SPAN {
    string span_id PK
    string trace_id FK
    string service
    int duration
  }
  TENANT ||--o{ LOG_EVENT : "emits (tenant_id)"
  TENANT ||--o{ METRIC_POINT : "emits (tenant_id)"
  TENANT ||--o{ ALERT_RULE : "defines (tenant_id)"
  TENANT ||--o{ INDEX : "owns (tenant_id)"
  INDEX ||--o{ LOG_EVENT : "stores (index_id)"
  SPAN ||--o{ LOG_EVENT : "correlates (trace_id)"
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

Build the obvious thing first, then let each requirement break it:

- **v1 strawman:** **Filebeat agent** per host ships lines straight to **Elasticsearch**; **Kibana** for search. Fine for a few hundred hosts — saying so shows you don't over-build.
- **Ingest burst breaks direct writes** (~800K/sec peak, 5–10x in an incident): agents either block the app or drop logs. → **Kafka** between ingest and storage; burst sits in the log, ES drains at its own pace, and multiple consumers can read the stream.
- **A year can't live in ES** (25–30TB/day): processors write **two ways** — searchable copy to **Elasticsearch** (hot/warm/cold), compressed copy to **S3 archive** for the long tail.
- **Metrics in a text index are wasteful:** aggregating "error rate over 5m" by scanning docs is slow. → numeric metrics down a **separate path** to a **TSDB**; they skip Kafka (already small + pre-aggregated at the agent).
- **One noisy tenant starves everyone:** → **Ingest Gateway** does API-key auth + per-tenant quota/rate-limit before Kafka.
- **Alerting shouldn't re-query storage every minute:** → stateless **Alert Evaluator** reads thresholds off the TSDB and log-pattern rules off Kafka directly (second consumer group), so pages don't wait on ES.

That produces this architecture:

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

**FR mapping:** FR1 (collect + store) → Agent + Gateway + Kafka + Processors + ES/S3; FR2 (search) → ES + Kibana; FR3 (metrics) → Metrics agent + TSDB + Grafana; FR4 (alerts) → Alert Evaluator → PagerDuty/Slack.

**Flow:** The **Fluent Bit agent** tails files, buffers to local disk, ships batched gzipped payloads to the **Ingest Gateway** (API-key auth + quota/rate-limit) → produces to **Kafka**, returns `202`. The app only ever writes to a local file — never waits on network or storage (NFR1 by construction). **Processors** (first consumer group) parse, enrich, mask PII, sample out debug, and write two ways: **ES** (searchable now) + **S3** (compressed, cheap for a year). **Metrics agent** writes straight to the **TSDB**, bypassing Kafka. The **Alert Evaluator** (second consumer group + TSDB reader) runs threshold rules on the TSDB and log-pattern rules on Kafka, pages via **PagerDuty/Slack** — fires even if ES lags. Reads: log search → **Kibana** → ES (old data from S3 via Athena, in minutes); dashboards → **Grafana** → TSDB.

**What lives where:** **Agent** = local disk buffer (the key NFR1 piece — slow network/down pipeline never reaches the app). **Gateway** = the one place for auth + per-tenant quota (noisy neighbour stopped at the door). **Kafka** = shock absorber: ~72h retention (ES outage = delayed, not lost), replay after a bad deploy, feeds two consumer groups from one stream. **Processors** = CPU-heavy parse/mask/sample, scales apart from ES. **ES (hot/warm/cold)** = recent 7–30 days where sub-second free-text search matters; stays small. **S3** = a year compressed at ~10x lower cost (Athena query = minutes, fine for old data). **TSDB** = numeric metrics, columnar/compressed aggregation. **Alert Evaluator** = stateless, owns no data, trivial to scale/restart.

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

Two ES-mapping choices matter. **Time-based indices** (new index/day, rollover at ~50GB) make retention a metadata op — "drop the old index" — instead of deleting millions of docs one by one (slow + expensive in ES). And only `message` is `text`; everything filtered/aggregated — service, host, level, trace_id — is `keyword`, since full-text on every field roughly doubles disk for nothing you query.

**Why not everything in ES?** The three telemetry types have genuinely different access patterns. Metrics are numbers you aggregate — a TSDB compresses/rolls them up for a fraction of ES's indexing cost. A year of logs is write-once/read-rarely — ES disk + indexing on data nobody searches is pure waste, so S3. Traces are sampled + keyed lookups, not searched. ES earns its (expensive) keep only for fast free-text search over recent logs. Matching each store to its pattern is how you keep the bill down.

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
