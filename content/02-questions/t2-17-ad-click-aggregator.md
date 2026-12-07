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

**Ek line me:** har ad click pe hum use record karte hain, advertiser pe 50 ms se kam me redirect karte hain, aur dashboard pe per-ad per-minute counts dikhate hain. Twist: ye counts **billing** me jaate hain, to galat count galat paisa hai — undercount humein thagta hai, overcount advertiser ko.

**Kya test ho raha:** ek hi stream se do pipelines alag guarantees ke saath chalana. Dashboard ko freshness chahiye (counts ek minute me) aur zara si galti chalega; billing ko exactness chahiye aur wo kal tak ruk sakti hai. Asli skills: ek fast ingestion path jo click kabhi na khoye, event-time windows + watermarks ke saath stream processing, sach-much exactly-once counting, sub-second slice-and-dice ke liye ek OLAP store, aur ek nightly batch recount jo bill karne se pehle reconcile kare.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

Ek sawal jo sab kuch badalta hai wo hai "billing kitni accurate honi chahiye" — wo aur rough scale pehle establish karo. Har jawab design badalta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Clicks per second?" | ~10K avg, peak 50K | Kafka + stream processor, DB direct nahi |
| "Granularity?" | Per ad per minute + hour/day rollups | 1 min tumbling window |
| "Billing accuracy?" | Exact, 100% | Dedup + daily batch reconciliation |
| "Redirect bhi hum?" | Haan, hamare server se | Click server < 50ms |

> **Bolo:** "Do paths: streaming jo 1 min me dashboard update kare, aur raat ka batch jo raw se exact count karke reconcile kare. Billing batch numbers se."

## Step 2: Requirements

**Functional**
1. Ad click pe advertiser URL pe redirect ho (click record ho)
2. Advertiser ad ke clicks per minute query kare (last 1 hour, ya hour/day rollup)
3. Advertiser campaign, country, device se filter kare
4. Advertiser campaign ke top N ads (last 1 hour) dekhe

**Out of scope:** impressions/CTR, ML fraud (basic `click_id` dedup in scope), ad serving/auction, invoice UI.

**Non-functional (priority order me)** — accuracy latency ke upar (anokha, bolne layak), isiliye hum ek slower two-pipeline design accept karte hain:
1. **Accuracy pehle.** Counts exactly-once, click kabhi lost na ho — ye invoices ban jaate hain. Keemat ek redundant batch recount se.
2. **Latency.** Redirect p99 < 50 ms (slow redirect user + click dono khota hai); dashboard query p99 < 1 sec.
3. **Freshness.** Dashboard ~1 min tak stale — isiliye har click live count karne ke bajaye streaming windows me aggregate karte hain.
4. **Scale:** 50K QPS peak, ~1B clicks/day, 1 saal retention.

**CAP choice:** ingestion → **availability** (Kafka pal bhar down ho to bhi redirect, click locally buffer — user khona bura hai). Dashboard eventual (~1 min). Billing → **strong consistency**, final sirf nightly recount ke baad — do hisson ko jaan-boojh ke ulti guarantees.

## Step 3: Estimation (sirf jo design badle)

Numbers volume se kam, *shape* ke liye zyada maayne rakhte hain — pre-aggregate kyun aur Kafka replay ke liye hai, throughput ke liye nahi:

- **Write rate ~12K QPS avg, 50K peak** (1B/day) — bada nahi. Problem ek `UPDATE count+1` per click jo wahi popular ad ki row ko hammer karta hai → per-minute counts me **pre-aggregate**. To Kafka **replay + 2 consumers** se jagah banata hai, *throughput se nahi* (Step 6).
- **Raw data ~200 GB/day** (~200 bytes/event) → S3 me land; sirf aggregates query store me.
- **Aggregation rows giraata hai** — 10M ads × 1440 min theoretical 14B rows/day, par sirf active ads rows banate hain → ~**100M rows/day**, jo OLAP store aaraam se handle karta hai.

> **Bolo:** "Main 1-minute windows me aggregate karta hoon — per ad per minute per (country, device) ek row — to 50K clicks/sec ~1K rows/sec likhe jaane me samet jata hai, isiliye DB ko hot rows dikhte hi nahi."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| ClickEvent | click_id (unique, impression time pe generated), ad_id, campaign_id, user_id, ip, country, device, ts |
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

> **Bolo:** "`click_id` + HMAC ad serve pe bante hain: dedup bhi, aur fake URL se clicks inflate nahi."

## Step 6: High-level design

Obvious version se shuru karo aur requirements se use tod-wao:

- **v1:** click service har click Postgres me insert karta hai, dashboard on-demand `GROUP BY ad_id, minute` chalata hai. ~1K/sec tak theek (ye bolna fayde ka). Ab todo:
- **Dashboard `GROUP BY` 1B rows/day ek second me scan nahi kar sakta** → per-minute counts ek **OLAP store (Druid/ClickHouse)** me pre-aggregate karo taaki reads ~100M chhoti rows pe hon, ek billion pe nahi.
- **Do readers ko same clicks chahiye, aur bugs se bachna hai** (live aggregator + raw archiver dono ko har click; aggregator bug pe recount) → clicks **Kafka** pe, do consumers (stream job + S3 sink), 7-din replay. (Yahi, 50K QPS nahi, Kafka ki wajah hai.)
- **Time ke upar sahi counting ko asli stream semantics chahiye** (clicks out of order + late; restart pe double-count nahi) → **Flink** event-time windows, watermarks, exactly-once checkpoints ke saath.
- **Streaming "kaafi achha", billing ko "exact" chahiye** → **S3** me sasti raw copy + ek nightly **Spark** batch jo zero se recount karke reconcile kare — billing batch se, dashboard stream se.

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

**Flow:** User ka browser Click Service ko hit karta hai → signed `click_id` verify → **Kafka clicks topic** pe `acks=all` ke saath likhta hai (response se pehle durably committed) → advertiser pe 302 redirect. Stateless, to poora kaam 50 ms ke neeche. **Flink** Kafka se consume karta hai, event-time windows pe watermarks + exactly-once checkpoints ke saath aggregate karta hai, per-minute rollups **OLAP store** me likhta hai — dashboard ~1 min fresh. *Same* topic se ek **S3 sink** sasti raw copy rakhta hai; raat ko **Spark** exactly recount karke corrected numbers **OLAP** me + authoritative totals **Billing DB** me. Advertiser ki query → Query Service sahi rollup (minute/hour/day) chunta hai → **OLAP** se slice-and-dice 1 sec se kam me.

**Kya kahan:** **Click Service** = stateless + thin (ek hi hard requirement < 50 ms redirect; stateless → horizontally scale). **Kafka clicks topic** = durable log jo 2 consumers (Flink + S3 sink) ko fan out + 7-din replay deta hai taaki Flink bug ke baad recount ho sake — *replay + fan-out* ke liye, throughput ke liye nahi (akela 50K/sec SQS ke upar justify nahi karta). **Flink** = ek hi option jo event-time windows + watermarks + exactly-once checkpoints saaf se ek saath karta hai (ClickHouse MVs ya Spark micro-batch ek pe kam padte hain). **OLAP (Druid/ClickHouse)** = columnar, time+ad se sorted, to ~100M rows/day pe `GROUP BY` ms me (Postgres nahi kar sakta). **S3 raw clicks** = sasti immutable copy, recount ki source of truth; 200 GB/day append-only ka sahi ghar. **Billing DB** = Spark ke exact daily totals, jin se advertisers ko invoice hota hai, relational correctness + auditability ke liye.

## Step 7: Main flow: click se dashboard tak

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

Data ke teen stages, teen bilkul alag access patterns, teen stores:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Per-minute aggregates | ~100M rows/day pe slice-and-dice `GROUP BY`, p99 < 1 sec | **OLAP (ClickHouse/Druid)** | columnar + time-sorted, aggregates ms me; Postgres nahi kar sakta |
| Raw clicks | append-only, 200 GB/day, nightly batch se ek baar read | **S3 (Parquet)** | sasta, immutable, Spark ke liye scan-friendly |
| Final billing totals | ~daily writes, exact aur auditable zaroori | **Billing DB (Postgres)** | relational correctness + invoices jaha maayne rakhta hai |

```sql
-- OLAP (ClickHouse / Druid)
ad_clicks_1m(ad_id, campaign_id, minute_ts, country, device, clicks)
  PARTITION BY day, ORDER BY (ad_id, minute_ts)
-- rollups
ad_clicks_1h, ad_clicks_1d   -- materialized views
```

**Sab kuch ek database me kyun nahi?** Teen stages ulti cheezein maangte hain. Dashboard ko bade row counts pe fast aggregation chahiye — bilkul ek columnar OLAP engine, `(ad_id, minute_ts)` se sorted + day se partitioned, `GROUP BY` ms me jaha Postgres seconds le. Raw clicks ek 200 GB/day firehose jo sirf ek baar (batch se) padha jaata hai → database bekaar, S3 Parquet sasta, immutable, scan-friendly. Final billing totals chhote par legally important → Postgres, jaha ACID + auditability poora point hai. Hour/day rollups minute table ke upar materialized views hain, to "last 1 year" query day table hit karti hai, ek saal ke minutes nahi.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Exactly-once counting
**Requirement:** har click exactly ek baar count, kyunki ye paisa hai.
"Exactly-once" ek trick nahi — teen alag duplicate sources, har ek alag se band. **User double-click / bot refresh** → same `click_id` ke do clicks; Flink keyed state `seen(click_id)` (10-min TTL) rakhta hai aur repeat drop. **Click Service retry** apna Kafka write timeout ke baad → idempotent producer (`enable.idempotence=true`) retry ko no-op banata hai. **Flink restart** purane offset se → checkpoints Kafka offset + window state saath snapshot karte hain, aur sink `(ad_id, minute)` pe upsert karta hai, to replay same cell overwrite karta hai. Final net: jo slip ho jaaye use nightly batch theek karta hai.
*Trade-off:* ye saara dedup state + checkpointing Flink ko heavy aur slow-to-restart banata hai — ek aise count ki keemat jise invoice pe daal sako.

### 9.2 Windows, late events aur watermarks
**Requirement:** ~1 min freshness, har click us minute me count jisme wo sach me hua.
Click ka arrival time uska asli time nahi — network + Kafka lag se 12:05 ka click 12:06 pe dikhta hai. *Processing time* pe window karo to galat minute me land karega. Isliye **event time** ek **tumbling 1-minute** window ke saath jo click ke apne timestamp pe keyed hai. Minute "poora" kab? **Watermark** = `max_event_ts - 30 sec`, to jab stream ghadi 12:06 cross karti hai hum 12:05 window emit karte hain. Uske baad aane wale **late events**: `allowedLateness` 5 min tak upsert, usse late kuch bhi side output → S3 → nightly batch.
*Trade-off:* watermark freshness vs accuracy ka dial — bada lag zyada late clicks pakadta hai par dashboard late karta hai, chhota fresher par zyada clicks late path me.

### 9.3 Hot ad partitioning
**Requirement:** ek viral ad poori pipeline ko lag na kare.
`ad_id` se key karo to ek single viral ad — headline IPL banner 20K QPS pe — ek Kafka partition + ek Flink task pe map hota hai, jo overload hota hai jabki baaki khaali baithe hain. Fix: **salting** — `ad_id + random(0..N-1)` se key karo taaki hot ad N tasks me spread ho jo har ek partial count rakhte hain, phir ek second stage partials ko `ad_id` pe wapas sum karta hai. Sirf gine-chune known hot ads ko salt karo (config ya dynamic detection); har ad salt karna un 99% pe jo hot nahi bina fayde overhead hai.
*Trade-off:* two-stage aggregation thodi latency + complexity add karta hai, sirf wahan jaha ek single partition warna pighal jaata.

### 9.4 Batch reconciliation (Lambda style)
**Requirement:** billing 100% accurate, stream se independently verified.
Streaming path fast par complex, stateful hai, aur complex systems me bugs hote hain jo tab tak dikhte nahi jab tak paisa galat na ho. Isliye ek doosra dumb-par-correct path. Kafka Connect raw clicks ko S3 me hourly Parquet land karta hai, aur ek nightly **Spark** job zero se recount karta hai — `click_id` pe distinct, `(ad_id, minute)` pe grouped — exact truth bina windowing/watermark ke galat hone ke. Stream se compare; farak threshold se zyada ho to alert + OLAP overwrite, aur **billing hamesha batch se, kabhi stream se nahi**. "Kappa (sirf Flink) kyun nahi?" — Flink akela correct ho sakta hai agar replay + exactly-once rock-solid hon, par billing ke liye ek sasta independent double-check layak hai.
*Trade-off:* do pipelines maintain, aur final billing ek din late — ek aasan keemat kisi advertiser ko galat bill na karne ki.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Kafka** ingestion | 50K QPS, 2 consumers, 7 din replay | **Direct DB:** hot rows. **SQS:** ek consumer, no replay. Sacrifice: Kafka ops |
| **Flink** aggregation | Event-time windows, watermarks, exactly-once | **ClickHouse MVs:** dedup/late kamzor. **Spark micro-batch:** latency. Sacrifice: stateful job mushkil |
| **Tumbling 1 min** | Simple, dashboard granularity | **Sliding:** event kai windows me. Sacrifice: < 1 min nahi |
| **OLAP (ClickHouse/Druid/Pinot)** | ~100M rows/day group by < 1 sec | **Postgres:** slow. **Cassandra:** ad-hoc group by nahi. Sacrifice: updates mehnge, extra store |
| **Spark reconciliation** | Raw se exact truth | **Sirf Kappa:** bug = galat paisa, pata bhi nahi. Sacrifice: do pipelines, next-day billing |
| **click_id + HMAC** | Dedup + fake URLs se bachav | **IP + ad_id dedup:** NAT ke peeche asli clicks drop. Sacrifice: ad serving pe signing |
| **Salted keys** (hot ads) | Ek partition pe load nahi | **Har ad salt:** bekaar overhead. Sacrifice: hot list maintain |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Kafka slow / down | Click record nahi | Local disk buffer, redirect phir bhi; RF 3 |
| Flink crash | Dashboard ruka | Checkpoint se restart, offset replay, idempotent sink |
| OLAP down | Dashboard down | Sink backpressure, data Kafka me safe; stale cache dikhao |
| Hot ad | Ek task lag | Salting + two-stage |
| Bot click flood | Fake bill | Per IP/user rate limit, dedup, batch fraud filter before billing |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Fraud stage** Flink me: 1 min me 20 clicks → flag
- **Real-time top-K:** Count-Min Sketch + heap
- **Retention tiers:** 1-min data 30 din, phir sirf hourly
- **Drift alert:** stream vs batch > 0.1% → page on-call

## Step 13: Interviewer ke likely follow-up sawal

- "Redirect se pehle Kafka ack ka wait kyun?" → billing data; ack ~5–10ms, budget me
- "1 din late event?" → streaming drop, batch count karega
- "End-to-end exactly-once?" → idempotent producer + checkpoint + upsert sink + click_id dedup
- "1 saal ka query?" → day rollup table se
- "Kappa vs Lambda?" → 9.4
- **Senior signal:** Kafka ack redirect ke critical path pe hai → Kafka slow = har redirect slow. Local disk buffer + timeout pe redirect; stream vs batch drift ko alert metric banao, warna billing galti chupchap.

## 2-minute recap (interview se pehle ye padho)

> Click Service signed `click_id` verify → Kafka (acks=all) → 302. Kafka `ad_id` partitioned (2 consumers + 7 din replay ke liye). Flink: event-time 1 min tumbling, watermark close, 5 min lateness, baaki side output. Exactly-once = dedup state + idempotent producer + checkpoints + `(ad_id, minute)` upsert. OLAP (ClickHouse/Druid) + hourly/daily rollups. Raw S3, raat ko Spark recount → OLAP + billing reconcile. Hot ads: salting + two-stage.

## Checklist

- [ ] Click → redirect → Kafka flow aur kyun ack ke baad redirect bata sakta hoon
- [ ] Tumbling window, event time aur watermark samjha sakta hoon
- [ ] Exactly-once ke 3 layers (dedup, checkpoint, idempotent sink) bata sakta hoon
- [ ] OLAP store kyun, Postgres kyun nahi bata sakta hoon
- [ ] Batch reconciliation (Lambda) ka role explain kar sakta hoon
- [ ] Hot ad ke liye salting aur two-stage aggregation bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
