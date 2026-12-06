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

**Ek line me:** hazaron servers logs aur metrics bhejte hain; platform unhe collect karta hai, engineer ko seconds me search karne deta hai, aur kuch toote to kisi ko page karta hai. Poora problem teen forces ke beech khinchav hai jo ek dusre ko kheenchte hain: **volume TBs/day hai, collection app ko kabhi slow na kare, aur storage bill control me rahe.** Is design ka har asli decision inhi teen forces me se ek ke jeetne ka natija hai.

**Interviewer asal me kya dekhta hai:** kya tum ek aisi ingest pipeline bana sakte ho jo incident ke 5–10x burst ko bina error logs khoye aur bina app ko rok ke absorb kare — ek durable Kafka buffer with back-pressure, time-based Elasticsearch indices jo per-document ki jagah date se drop hon, tiered storage taaki saal bhar ka data SSD pe na baithe, aur metrics vs logs vs traces aur high-cardinality trap pe ek saaf kahani.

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

Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao. Logging me lagbhag har number ek hi cheez ke baare me hai — storage cost — kyunki wahi decide karta hai ki data kitne din tak searchable rakh sakte ho.

- **Ingest rate batati hai ki queue non-negotiable hai.** 10TB/day matlab **~120MB/sec average**, par logs bursty hote hain, to peak ~**400MB/sec** ke paas. ~500 bytes/log par ye **~250K events/sec average, ~800K peak** hai. 800K events/sec ko seedha Elasticsearch me index nahi kar sakte jab wo saath me searches bhi serve kar raha ho — to kisi ko wo burst absorb karna padega, aur yahi poori wajah hai Kafka buffer ko aage lagane ki.
- **Saal bhar ka data Elasticsearch me physically impossible hai, isliye tiering optional nahi.** ES apni index structures ke liye ~1.2–1.5x overhead jodta hai, aur ek replica ke saath tum **~25–30TB disk per day** pe aate ho. Sirf 7 din hot hi ~200TB hai; poora saal petabytes of SSD — bemaani. Yahi ek fact hot/warm/cold design aur purane data ke liye S3 archive force karta hai.
- **S3 hi saal bhar ko affordable banata hai.** ~10x compressed, ek din ke logs S3 pe ~1TB, to saal ~**365TB** — hot SSD ki jagah sasta object storage. Isiliye purana data delete nahi, S3 pe move hota hai.
- **Kafka tumhe ghanton ki safety deta hai, dinon ki nahi.** 120MB/sec pe 72 ghante ~31TB raw; ~5x compressed aur RF 3 replicated, matlab **~20TB Kafka disk**. To realistic buffer **~72 ghante** hai — ES outage jhelne ke liye kaafi, par durable storage ka badla nahi.
- **Worst case incident hai, aur wahi buffer ki wajah hai.** Incident par **5–10x volume aata hai theek us waqt jab ES pehle se hi ghabraye hue searches serve kar raha hota hai.** Yahi correlation — spike aur load ek saath aana — bina buffer wali pipeline ko pighla dega, isliye durable buffer must hai, nice-to-have nahi.

> **Bolo:** "Yahan sab kuch storage cost drive karta hai: recent data SSD pe fast search ke liye, purana sasti disk pe, aur saal bhar S3 pe compressed. Saal bhar Elasticsearch me petabytes of SSD hoga, isiliye tiering force hai, choose nahi kiya."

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

> **Bolo:** "Ingest gzipped batch leta hai aur turant `202` deta hai — agent ek-ek line nahi bhejta, aur wo storage ka wait kabhi nahi karta. Yahi logging ko app ke critical path se door rakhta hai."

## Step 6: High-level design

Live design ka sabse saaf tareeka: pehle obvious cheez banao, phir har requirement se use todo, taaki jo bhi component jodo uske peeche ek wajah ho jo interviewer ne abhi tumhe dhundhte dekha.

**v1 — strawman.** Har host pe ek **Filebeat agent** lagao jo log lines seedha **Elasticsearch** me bhejta hai, aur search ke liye **Kibana** laga do. Kuch sau hosts tak ye sach me chalta hai, aur ye bolna dikhata hai ki tum over-build nahi karte. Ab ise ek-ek requirement se todo:

1. **Ingest burst direct write ko todta hai.** ~800K events/sec peak — aur incident me pal bhar ko uska 5–10x — par agents seedha ES me likhein to ya to block karte hain (aur app slow) ya ES busy ho to logs drop karte hain. → Ingest aur storage ke beech ek **durable queue (Kafka)** lagao. Agents aur gateway ko sirf Kafka ko handoff karna hai; burst log me safe baith jata hai, aur ES use apni speed pe drain karta hai. Kafka ek hi stream pe **ek se zyada consumer** bhi padhne deta hai, jo aage chahiye hoga.
2. **Saal bhar ka data Elasticsearch me nahi reh sakta.** 25–30TB/day ES disk saal bhar ko physically impossible banata hai. → Processors ko **do jagah** likhne do: recent data ke liye ek searchable copy **Elasticsearch** me (hot/warm/cold tiers ke saath), aur lambi puunch ke liye ek compressed copy **S3 archive** me. ES chhota aur fast rehta hai; S3 saal bhar ko affordable rakhta hai.
3. **Metrics ko text index me rakhna fizool hai.** "5 minute me error rate" aggregate karna log documents scan karke slow aur mehenga hai. → Numeric metrics ek **alag path** se **Time-series DB** me bhejo, jo unhe compressed store karta hai aur ES se kahin sasta aur fast aggregate karta hai. Metrics Kafka skip karte hain kyunki wo pehle se hi chhote aur agent pe pre-aggregated hain.
4. **Ek noisy tenant sabko starve kar sakta hai.** Open ingest me ek misbehaving service ya tenant poori pipeline ko flood kar sakta hai. → Ingest ke aage ek **Ingest Gateway** lagao jo API-key auth karta hai aur Kafka tak kuch pahuchne se pehle per-tenant quota + rate limit enforce karta hai.
5. **Alerting ko har minute storage dobara query nahi karni chahiye.** → Ek stateless **Alert Evaluator** chalao jo thresholds TSDB se aur log-pattern rules seedha Kafka stream se (doosra consumer group) padhta hai, taaki pages ES search load ka wait na karein.

Isi reasoning se ye architecture banta hai:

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

**Ek log line ko diagram me chalao:**
1. **Ingest (write).** Host ka **Fluent Bit agent** log files tail karta hai, local disk pe buffer karta hai, aur batched, gzipped payload **Ingest Gateway** ko bhejta hai, jo API key authenticate karta hai aur tenant ka quota + rate limit check karta hai. Sab pass to gateway **Kafka logs topic** me produce karta hai aur `202` deta hai. Zaroori baat: app khud sirf ek local file me likhti hai — wo network ya storage ka wait kabhi nahi karti, yani NFR1 construction se hi pura.
2. **Process aur store.** **Processors** (Vector/Logstash) pehla Kafka consumer group hain. Wo CPU-heavy kaam karte hain — unstructured lines parse, metadata se enrich, PII mask, aur low-value debug sample out — aur ES se alag scale karte hain kyunki parsing load aur search load alag problems hain. Har processed line do jagah jaati hai: **Elasticsearch** me taaki abhi searchable ho, aur **S3 archive** me compressed taaki saal bhar sasti survive kare.
3. **Metrics (alag path).** Host ka **Metrics agent** numbers seedha **Time-series DB** me likhta hai, jaan-boojh ke Kafka bypass karke — metrics pehle se chhote aur aggregated hain, to log buffer sirf cost jodega, fayda nahi.
4. **Alerting (async).** **Alert Evaluator** doosra Kafka consumer group + ek TSDB reader hai: wo TSDB pe threshold rules aur Kafka stream pe log-pattern rules chalata hai, aur match pe **PagerDuty / Slack** page karta hai. Kafka seedha padhne se alerts tab bhi fire hote hain jab ES lag kar raha ho.
5. **Read.** Engineer ki log search **Kibana / Query UI** → Elasticsearch pe jaati hai recent data ke liye (purana data S3 se Athena via, minutes me); dashboards **Grafana** → TSDB pe jaate hain.

**Kya kahan rehta hai, aur kyun:**
- **Agent (Filebeat/Fluent Bit)** — local disk buffer NFR1 ka sabse important tukda hai: wo files tail karta aur batch + gzip karta hai, to slow network ya down pipeline kabhi app me wapas nahi faelti. App ek file me likhti hai; usse bas itna pata hai.
- **Ingest Gateway** — authenticate aur per-tenant quota enforce karne ki ek hi jagah, taaki noisy neighbour pipeline ke andar ghusne ki jagah darwaze pe hi ruke.
- **Kafka (logs topic)** — shock absorber. Ye ~72 ghante ka data rakhta hai to ES outage matlab "delayed", "lost" nahi, bure processor deploy ke baad replay deta hai, aur ek stream se do independent consumer groups (processors aur alert evaluator) ko feed karta hai.
- **Processors** — parse/mask/sample CPU-heavy aur bursty hai; use ES se alag rakhne se dono apne apne axis pe scale karte hain.
- **Elasticsearch (hot/warm/cold)** — recent 7–30 din, jaha sub-second free-text search sach me maayne rakhti hai; ye chhota rehta hai kyunki lambi puunch kahin aur rehti hai.
- **S3 archive** — saal bhar ke compressed logs ES se ~10x kam cost pe; keemat ye ki use query karna (Athena) minutes leta hai, jo purane data ke liye theek hai.
- **Time-series DB** — numeric metrics, jaha columnar/compressed storage text documents scan karne se kahin sasta aur fast aggregate karta hai.
- **Alert Evaluator** — jaan-boojh ke stateless; iske paas koi data nahi, ye bas TSDB aur Kafka evaluate karta hai, to ise scale aur restart karna aasan hai.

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

ES mapping ke andar do choices apni wajah rakhte hain. **Time-based indices** (har din ek naya index, ~50GB pe rollover) matlab retention sirf "purana index drop karo" hai — ek metadata operation — na ki karodon documents ek-ek karke delete karna, jisme Elasticsearch slow aur mehenga hai. Aur sirf `message` `text` hai (free-text search ke liye tokenised); jis par bhi tum filter ya aggregate karte ho — service, host, level, trace_id — wo `keyword` hai, kyunki har field ko full-text banana disk lagbhag double karta hai aur jo tum query karte ho uske liye kuch nahi deta.

**Sab kuch sirf Elasticsearch me kyun na daalein?** Kyunki teenon telemetry types ke access patterns sach me alag hain, aur unhe ek store me thoosne se har ek bigadta hai. Metrics numbers hain jise tum aggregate karte ho — ek TSDB unhe ES ki documents-index cost ke ek chhote hisse me compress aur roll-up karta hai. Saal bhar ke logs write-once, read-rarely hain — jo koi search nahi karta us data pe ES disk aur indexing dena nira waste hai, to wo S3 pe rehta hai. Traces sampled hain aur key se lookup hote hain, search nahi. ES apni (mehengi) jagah sirf ek cheez ke liye banata hai jisme wo uniquely achha hai: recent logs pe fast free-text search. Har store ko uske pattern se match karna hi wo tareeka hai jisse bill kaabu me rehta hai.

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
