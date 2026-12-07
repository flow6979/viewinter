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

**Ek line me:** hazaron servers logs aur metrics bhejte hain; platform unhe collect karta hai, engineer ko seconds me search deta hai, aur kuch toote to kisi ko page karta hai. Teen forces ek dusre ko kheenchte hain: **TBs/day volume, collection app ko kabhi slow na kare, aur storage bill control me rahe.** Har decision inme se ek ke jeetne ka natija hai.

**Kya test ho raha:** ek ingest pipeline jo incident ke 5–10x burst ko bina error logs khoye aur bina app ko rok ke absorb kare — durable Kafka buffer + back-pressure, time-based ES indices jo per-document ki jagah date se drop hon, tiered storage taaki saal bhar SSD pe na baithe, aur ek saaf metrics-vs-logs-vs-traces + high-cardinality kahani.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Logs, metrics, traces?" | Logs core + metrics/alerting | Search store + TSDB |
| "Kitne hosts, kitna volume?" | 50K hosts, ~10TB logs/day | Kafka buffer, sharded ES |
| "Search latency? Ingest lag?" | < 2-5 sec, lag < 30 sec | Refresh ~5-10 sec |
| "Retention?" | 7 din fast, 30 din slow, 1 saal archive | Hot/warm/cold + S3 |
| "Kuch logs drop ho sakte?" | Debug haan, error/audit nahi | Level-based sampling |
| "Multi-tenant (Datadog jaisa)?" | Haan | Per-tenant quotas |
| "PII aa sakta hai?" | Haan | Pipeline masking |

> **Bolo:** "Ye write-heavy aur read-light hai, aur lagbhag har read recent data ke liye hai. Isliye main ingest ko storage se Kafka se decouple karunga, aur storage ko age se tier karunga — recent fast disk pe, purana sasti archive pe."

## Step 2: Requirements

**Functional**
1. Agent se logs → parse + enrich → store
2. Search: full-text + fields (service=payments AND level=ERROR, last 15 min)
3. Metrics dashboards (CPU, latency, error rate)
4. Alerts → PagerDuty/Slack (error rate > 5% for 5 min)

**Out of scope:** deep tracing (sirf trace_id link), APM profiling, billing, query UI, ML anomaly detection.

**Non-functional (priority order me)**
1. **App pe zero impact:** logging slow → app slow nahi
2. **Durability:** error/audit kabhi lost nahi (debug sample ho sakta)
3. **Freshness + latency:** lag < 30 sec, last-15-min search p95 < 5 sec
4. **Scale:** ~10TB/day, ~250K events/sec avg, incident pe 5-10x
5. **Cost:** 7 din hot, 30 din slow searchable, 1 saal S3 archive

**CAP choice:** **AP**: ingest hamesha accept, search 10-30 sec late chalega; drop stale se bura.

## Step 3: Estimation (sirf jo design badle)

Yahan lagbhag har number ek hi cheez ke baare me hai — storage cost — jo decide karta hai data kitne din searchable rahe.

- **Ingest rate → queue non-negotiable.** 10TB/day ≈ ~120MB/sec avg, ~400MB/sec peak (bursty). ~500 bytes/line par **~250K events/sec avg, ~800K peak** — ise seedha ES me index nahi kar sakte jab wo saath searches bhi serve kare, to Kafka burst absorb karta hai.
- **Saal bhar ES me physically impossible → tiering force.** ES ~1.2–1.5x overhead jodta; ek replica → **~25–30TB disk/day**. Sirf 7 din hot ≈ 200TB; saal = petabytes of SSD. Isliye hot/warm/cold + S3 archive.
- **S3 saal bhar ko affordable banata hai.** ~10x compressed → ~1TB/day, **~365TB/saal** sasta object storage. Isliye purana data delete nahi, S3 pe move.
- **Kafka ghante deta hai, din nahi.** 120MB/sec × 72h ≈ 31TB raw; ~5x compressed, RF 3 → **~20TB Kafka disk**. Realistic buffer **~72h** — ES outage jhelne ko, durable store ka badla nahi.
- **Worst case = incident:** **5–10x volume theek us waqt jab ES pehle se frantic searches serve kar raha.** Yahi correlation bina buffer wali pipeline ko pighla deta — buffer must hai.

> **Bolo:** "Sab kuch storage cost drive karta hai: recent SSD pe, purana sasti disk pe, saal bhar S3 pe compressed. Saal bhar ES me petabytes of SSD hoga — tiering force hai, choose nahi kiya."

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

> **Bolo:** "Ingest gzipped batch leta hai aur turant `202` deta hai — agent ek-ek line nahi bhejta, aur wo storage ka wait kabhi nahi karta. Yahi logging ko app ke critical path se door rakhta hai."

## Step 6: High-level design

Pehle obvious cheez banao, phir har requirement se use todo:

- **v1 strawman:** har host pe **Filebeat agent** lines seedha **Elasticsearch** me bhejta hai; search ke liye **Kibana**. Kuch sau hosts tak chalta hai — ye bolna dikhata hai tum over-build nahi karte.
- **Ingest burst direct write todta hai** (~800K/sec peak, incident me 5–10x): agents ya to app block karte ya logs drop. → Ingest aur storage ke beech **Kafka**; burst log me safe baithta, ES apni speed pe drain, aur kai consumers ek stream padh sakte.
- **Saal bhar ES me nahi reh sakta** (25–30TB/day): processors **do jagah** likhte — searchable copy **Elasticsearch** (hot/warm/cold), compressed copy **S3 archive** lambi puunch ke liye.
- **Metrics text index me fizool:** "5m me error rate" docs scan karke aggregate slow hai. → numeric metrics **alag path** se **TSDB** me; Kafka skip (pehle se chhote + agent pe pre-aggregated).
- **Ek noisy tenant sabko starve karta hai:** → **Ingest Gateway** API-key auth + per-tenant quota/rate-limit Kafka se pehle.
- **Alerting har minute storage dobara query na kare:** → stateless **Alert Evaluator** thresholds TSDB se aur log-pattern rules seedha Kafka se (doosra consumer group) padhta, pages ES ka wait na karein.

Isse ye architecture banta hai:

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

**Flow:** **Fluent Bit agent** files tail karta, local disk pe buffer, batched gzipped payload **Ingest Gateway** ko (API-key auth + quota/rate-limit) → **Kafka** me produce, `202`. App sirf local file me likhti — network/storage ka wait kabhi nahi (NFR1 construction se). **Processors** (pehla consumer group) parse, enrich, PII mask, debug sample out, aur do jagah likhte: **ES** (abhi searchable) + **S3** (compressed, saal bhar sasta). **Metrics agent** seedha **TSDB** me likhta, Kafka bypass. **Alert Evaluator** (doosra consumer group + TSDB reader) TSDB pe threshold aur Kafka pe log-pattern rules chalata, **PagerDuty/Slack** page karta — ES lag kare tab bhi fire. Reads: log search → **Kibana** → ES (purana data S3 se Athena via, minutes me); dashboards → **Grafana** → TSDB.

**Kya kahan rehta hai:** **Agent** = local disk buffer (NFR1 ka key tukda — slow network/down pipeline kabhi app tak nahi). **Gateway** = auth + per-tenant quota ki ek hi jagah (noisy neighbour darwaze pe ruke). **Kafka** = shock absorber: ~72h retention (ES outage = delayed, lost nahi), bure deploy ke baad replay, ek stream se do consumer groups. **Processors** = CPU-heavy parse/mask/sample, ES se alag scale. **ES (hot/warm/cold)** = recent 7–30 din jaha sub-second free-text search maayne rakhti; chhota rehta. **S3** = saal bhar compressed ~10x kam cost (Athena query = minutes, purane data ke liye theek). **TSDB** = numeric metrics, columnar/compressed aggregation. **Alert Evaluator** = stateless, koi data nahi, scale/restart aasan.

## Step 7: Main flow: log line se search tak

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

Har tarah ki telemetry kaise likhi aur padhi jaati hai, wahan se shuru karo, aur sahi store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Recent logs (7–30 din) | bahut bada write rate, recent time pe free-text + fields se read, retention age se | **Elasticsearch, time-based indices** | inverted index sub-second search deta; poora daily index drop karna sasta retention knob |
| Purane logs (1 saal tak) | ek baar likhe, kabhi-kabhi padhe, padhe to time range se | **S3 archive, compressed** | ES se ~10x sasta; cold data ke liye Athena se minutes-latency theek |
| Metrics (numbers over time) | bahut high write, aggregate se read ("5m me error rate") | **Time-series DB** | columnar + Gorilla compression text docs scan karne se kahin sasta/fast aggregate |
| Traces (ek request ka path) | sampled writes, `trace_id` se read | **Jaeger/Tempo on object storage** | sampled volume, keyed lookups, free-text nahi chahiye |

```json
// ES index template: logs-{tenant}-{date}
{
  "@timestamp": "date", "tenant_id": "keyword", "service": "keyword",
  "host": "keyword", "level": "keyword", "trace_id": "keyword",
  "message": "text", "attrs": "flattened"
}
// settings: shards based on size (~30-50GB per shard), refresh_interval 10s
```

Do ES-mapping choices maayne rakhte hain. **Time-based indices** (har din naya index, ~50GB pe rollover) retention ko metadata op banate — "purana index drop karo" — na ki karodon docs ek-ek delete (ES me slow + mehenga). Aur sirf `message` `text` hai; jo bhi filter/aggregate hota — service, host, level, trace_id — wo `keyword`, kyunki har field full-text karna disk lagbhag double karta bina query fayde ke.

**Sab kuch sirf ES me kyun nahi?** Teenon telemetry types ke access patterns sach me alag hain. Metrics numbers hain jise aggregate karte ho — TSDB unhe ES ki index cost ke chhote hisse me compress/roll-up karta. Saal bhar ke logs write-once/read-rarely — jo koi search nahi karta us data pe ES disk + indexing nira waste, to S3. Traces sampled + key lookups, search nahi. ES apni (mehengi) jagah sirf recent logs pe fast free-text search ke liye banata hai. Har store ko uske pattern se match karna hi bill kaabu me rakhta hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Back-pressure: ES slow ho gaya to?
**NFR:** app pe zero impact + error logs durable.
- ES slow → Kafka lag badhta; **data safe**, bas late. Processors adaptive bulk; ES `429` → exponential backoff.
- Kafka full → Gateway 429 → agent disk buffer → full → **debug/info pehle drop**, error/audit last.
- App kabhi block nahi: bounded buffer, drop + counter metric.

```mermaid
flowchart LR
  A["App"] --> F["Agent disk buffer"]
  F --> K[["Kafka 72h retention"]]
  K --> P["Processor"]
  P -- "429 backoff" --> E[("Elasticsearch")]
  P -. "always" .-> S3[("S3 archive")]
```

> **Bolo:** "Har layer pe buffer: agent, Kafka, processor retry. ES down = delayed, lost nahi; S3 se reindex bhi."

**Trade-off:** lambi outage me search late, bahut lambi me debug drop.

### 9.2 Storage tiers, ILM aur cost
**NFR:** cost, 7 din fast + 1 saal archive.
- **Hot (0-2 din):** SSD, indexing + most queries. **Warm (3-7):** HDD, read-only, force-merge 1 segment, kam replicas.
- **Cold/Frozen (7-30):** S3 searchable snapshots. **Archive:** 30 din baad ES se drop, S3 Glacier 1 saal.
- ILM: rollover → move → delete automatic.
- Cost levers: **sampling** (debug 10%, info 50%, error 100%), **compression** (zstd/best_compression), **field drop**, **logs → metrics** (har request log ki jagah count).

**Trade-off:** purane logs slow (cold) ya rehydrate; badle me 5-10x kam cost.

### 9.3 Metrics vs logs vs traces
**NFR:** cost + FR3, har sawal ke liye sasta store.
| | Metrics | Logs | Traces |
|---|---|---|---|
| Kya hai | Numbers over time | Event ka text detail | Request ka services ke across path |
| Sawal | "Error rate badha?" | "Kyun fail hua?" | "Kaunsi service slow?" |
| Cost | Sabse sasta | Mehenga (volume) | Sampled, medium |
| Store | TSDB | Elasticsearch | Jaeger/Tempo |

- `trace_id` se jodo: alert (metric) → trace → us request ke logs. Datadog ki main value yahi.

**Trade-off:** ek ki jagah teen stores operate.

### 9.4 High cardinality aur multi-tenancy
**NFR:** ek tenant ya bura tag sabko down na kare.
- **Cardinality:** tag me `user_id`/`request_id` → crore series → TSDB memory blast. Tags bounded (service, region, status_code); IDs logs/traces me. Per-tenant **series limit** + new-tag alert.
- ES dynamic fields → mapping explosion → `flattened` / field limit (1000).
- **Multi-tenant:** chhote shared indices + `tenant_id`, bade dedicated. Ingest quota + query timeout (noisy neighbour).

**Trade-off:** limits kabhi genuine data/query reject karenge.

### 9.5 Alerting pipeline
**NFR:** alert 1-2 min me, false pages kam.
- **Metric:** har 30-60 sec TSDB query (`error_rate > 5% for 5m`), `for` window = less flapping.
- **Log:** Kafka streaming match (Flink), per-minute ES query se sasta.
- Dedup + grouping (100 hosts → 1 incident), silences, team routing.
- Dead man's switch: heartbeat alert na aaye → page.

**Trade-off:** `for` + dedup se alert ~5 min late, par flapping pages nahi.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Kafka buffer** | 800K/sec, 72h replay, 2 consumers | **Agent → ES:** block/loss. **SQS/RabbitMQ:** mehenga, no replay. Sacrifice: ~20TB Kafka ops |
| **Elasticsearch** for logs | Search in seconds | **ClickHouse/Loki:** sasta, weak free-text. **Athena:** minutes. Sacrifice: indexing cost, disk |
| **Time-based indices + ILM** | Index drop, simple tiering | **Ek bada index:** slow delete. Sacrifice: kai indices |
| **Hot/warm/cold + S3 archive** | 5-10x sasta, recent fast | **Sab SSD 1 saal:** bahut mehenga. Sacrifice: purana slow |
| **Alag TSDB for metrics** | Compressed, fast aggregation | **Metrics ES me:** costly, slow. Sacrifice: ek aur store |
| **Level-based sampling** | Volume kam, errors poore | **Sab rakho:** cost explode. **Random drop:** errors bhi. Sacrifice: kam debug detail |
| **Agent with local buffer** | Zero app impact | **Direct HTTP:** app latency. Sacrifice: host disk |
| **Per-tenant quotas** | Noisy neighbour | **No limits:** ek bug sabko roke. Sacrifice: burst pe 429 |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Incident pe log storm | 10x volume | Kafka absorb, info/debug dynamic sampling, tenant 429 |
| Kafka broker down | Partition unavailable | RF 3, error logs ke liye `acks=all` |
| Hot shard (ek service) | ES node overload | Tenant+service partition, alag index, more primaries |
| Mapping explosion | ES master slow | Field limit, `flattened`, schema validation |
| Agent disk full | Logs drop | Low-priority pehle drop, agent health metric |
| Bada query (30 din regex) | Sab slow | Timeout, per-tenant concurrency, cold tier async |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

> "Agar aur time ho to main ye improve karunga:"
- Columnar log store (ClickHouse/Loki style), sirf labels index; full-text ES se sasta
- Log-to-metric automatic + pattern clustering (ek jaise logs group)
- Tail-based trace sampling: sirf slow/error traces poore
- S3 archive pe on-demand query (Athena jaisa), rehydrate nahi

## Step 13: Interviewer ke likely follow-up sawal

- "Metrics me user_id tag kyun nahi?" → high cardinality, series explosion
- "Logs ka order?" → per host/service approx, timestamp se sort; global order zaroori nahi
- "PII?" → processor me regex/field mask (card, phone, email), allowlist
- "Noisy tenant?" → quotas, dedicated index, query limits
- "30 din purane logs?" → cold tier searchable snapshot ya S3 se rehydrate
- **Senior signal:** worst time = **incident**: 5-10x volume jab search bhi peak, hot nodes pe indexing vs search. Plan: error priority, dynamic sampling, ingest/search capacity alag, logging stack monitored systems pe depend na kare.

## 2-minute recap (interview se pehle ye padho)

> Agent → Gateway (auth, quota) → Kafka (shock absorber) → processors (parse, mask, sample) → ES + S3. ILM: hot → warm → cold → delete. Metrics TSDB, traces Jaeger, trace_id se jude. Alerts TSDB + Kafka, dedup. No high-cardinality tags; tenant quotas.

## Checklist

- [ ] Agent → Kafka → Processor → ES/S3 pipeline bina dekhe bana sakta hoon
- [ ] Kafka buffer aur back-pressure ka poora chain explain kar sakta hoon
- [ ] Time-based indices aur hot/warm/cold ILM kyun, bata sakta hoon
- [ ] Logging cost kam karne ke 4 tareeke bol sakta hoon
- [ ] Metrics vs logs vs traces ka farak aur unhe jodne ka tareeka bata sakta hoon
- [ ] High cardinality problem aur uska fix samjha sakta hoon
- [ ] Multi-tenant isolation (quotas, dedicated indices) explain kar sakta hoon
- [ ] Alerting pipeline me dedup aur flapping handling bata sakta hoon
