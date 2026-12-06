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

**Ek line me:** jab bhi user ek ad click kare, hum click record karte hain, use advertiser ki site pe 50 ms se kam me redirect karte hain, aur advertiser ko dashboard pe per-ad per-minute counts dikhate hain. Jo twist ise mushkil banata hai: ye counts **billing** me jaate hain, to galat count galat paisa hai — undercount humein thagta hai, overcount advertiser ko.

**Interviewer asal me kya dekhta hai:** kya tum ek hi stream se do pipelines alag guarantees ke saath chala sakte ho. Dashboard ko freshness chahiye (counts ek minute me) aur zara si galti chalega; billing ko exactness chahiye aur wo kal tak ruk sakti hai. To asli skills: ek fast ingestion path jo click kabhi na khoye, live view ke liye event-time windows aur watermarks ke saath stream processing, sach-much exactly-once counting, sub-second slice-and-dice ke liye ek OLAP store, aur ek nightly batch recount jo kisi ko bill karne se pehle numbers reconcile kare.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

Ek sawal jo sab kuch badal deta hai wo hai "billing kitni accurate honi chahiye" — to wo aur rough scale draw karne se pehle establish karo. Neeche har jawab design badalta hai:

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

**Non-functional (priority order me).** Yahan accuracy latency ke upar baith-ti hai, jo anokha hai aur bolne layak, kyunki isiliye hum ek slower, two-pipeline design accept karte hain:
1. **Accuracy pehle.** Counts exactly-once hon aur click kabhi lost na ho, kyunki ye invoices ban jaate hain. Iski keemat hum ek redundant batch recount se chukate hain.
2. **Latency.** Redirect p99 < 50 ms ho (slow redirect user aur click dono khota hai), aur dashboard query p99 < 1 sec.
3. **Freshness.** Dashboard ~1 min tak stale ho sakta hai, jo humein har click live count karne ke bajaye streaming windows me aggregate karne deta hai.
4. **Scale:** 50K QPS peak, ~1B clicks/day, 1 saal retention.

**CAP choice:** ingestion → **availability** — Kafka pal bhar down ho to bhi user ko redirect karte hain, click locally buffer karke, kyunki user khona thode der buffer karne se bura hai. Dashboard eventual (~1 min). Billing → **strong consistency** aur sirf nightly batch recount ke baad final, to system ke do hisson ko jaan-boojh ke ulti guarantees milti hain.

## Step 3: Estimation (sirf jo design badle)

Yahan numbers raw volume se kam aur *shape* ke liye zyada maayne rakhte hain — ye samjhate hain ki hum pre-aggregate kyun karte hain aur Kafka replay ke liye hai, throughput ke liye nahi:

- **Write rate bada nahi hai, par per-click updates hot rows banayenge.** 1B clicks/day ≈ **12K QPS average, 50K peak** — khud me namumkin write rate nahi. Problem ek `UPDATE count+1` per click jo wahi popular ad ki row ko hammer karta hai, isliye hum per-minute counts me **pre-aggregate** karte hain. Dhyan: Kafka yahan **replay + 2 consumers** se jagah banata hai, *raw throughput se nahi* (Step 6 dekho).
- **Raw data bada hai, isliye sasti storage me jaata hai.** ~200 bytes/event pe **200 GB/day** raw clicks, jo S3 me land karta hai; sirf aggregates query store me rehte hain.
- **Aggregation row count ko orders of magnitude giraata hai.** 10M ads × 1440 min theoretical 14B rows/day hai, par sirf active ads rows banate hain, to ye ~**100M rows/day** ke kareeb hai — ek size jo OLAP store aaraam se handle karta hai.

> **Bolo:** "Main 1-minute windows me aggregate karta hoon — per ad per minute per (country, device) ek row — to 50K clicks/sec ~1K rows/sec likhe jaane me samet jata hai, isiliye DB ko hot rows dikhte hi nahi."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| ClickEvent | click_id (unique, impression time pe generated), ad_id, campaign_id, user_id, ip, country, device, ts |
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

> **Bolo:** "`click_id` + HMAC ad serve pe bante hain: dedup bhi, aur fake URL se clicks inflate nahi."

## Step 6: High-level design

Obvious version se shuru karo aur requirements se use tod-wao, har component ek named reason se add karte hue.

**v1 — strawman.** Click service har click Postgres me insert karta hai, aur dashboard on-demand `GROUP BY ad_id, minute` chalata hai. Ye ~1K/sec tak theek hai aur ye bolna fayde ka hai. Ab ise todo:

1. **Dashboard `GROUP BY` 1B rows/day ko ek second me scan nahi kar sakta.** → Pre-aggregate karo: per-minute counts ek baar compute karke ek **OLAP store (Druid/ClickHouse)** me rakho taaki dashboard reads ~100M chhoti rows pe hon, ek billion raw pe nahi.
2. **Do alag readers ko same clicks chahiye, aur humein bugs se bachna hai.** Live aggregator aur raw archiver dono ko har click chahiye, aur aggregator me bug ho to recount chahiye. → Clicks **Kafka** pe daalo — do consumers (stream job aur ek S3 sink) aur ek 7-din replay window. (Yahi, 50K QPS nahi, Kafka hone ki wajah hai.)
3. **Time ke upar sahi counting ko asli stream semantics chahiye.** Clicks out of order aur late aate hain, aur billing restart pe double-count nahi kar sakti. → **Flink** use karo event-time windows, watermarks aur exactly-once checkpoints ke saath per-minute rollups banane ke liye.
4. **Streaming "kaafi achha" hai, par billing ko "exact" chahiye.** Koi streaming system paise ke liye poori tarah bharosemand nahi. → **S3** me sasti raw copy rakho aur ek nightly **Spark** batch chalao jo zero se recount karke reconcile kare — billing batch numbers se, dashboard stream se.

Isi reasoning se ye architecture banta hai:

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

**Ek click ko diagram me chalao:**
1. **Click (write).** User ka browser Click Service ko hit karta hai, jo signed `click_id` verify karta hai, click ko **Kafka clicks topic** pe `acks=all` ke saath likhta hai (taaki response se pehle wo durably committed ho), phir user ko advertiser pe 302 redirect karta hai. Service stateless hai, to poora kaam 50 ms ke neeche rehta hai.
2. **Real-time path.** **Flink** Kafka se consume karta hai, event-time windows pe watermarks ke saath aggregate karta hai (aur exactly-once checkpoints), aur per-minute rollups **OLAP store (Druid/ClickHouse)** me likhta hai. Yahi path dashboard ko ~1 min fresh rakhta hai.
3. **Batch path (accuracy).** *Same* Kafka topic se ek **S3 sink** har click ki sasti raw copy rakhta hai. Raat ko **Spark** us raw data se exactly recount karke corrected numbers **OLAP** me aur authoritative totals **Billing DB** me likhta hai.
4. **Dashboard read.** Advertiser ki query Query Service se jaati hai, jo sahi rollup (minute/hour/day) chunta hai aur **OLAP** se slice-and-dice 1 sec se kam me return karta hai.

**Kya kahan rehta hai, aur kyun:**
- **Click Service** — stateless aur thin, kyunki ispe ek hi hard requirement hai < 50 ms redirect; stateless rakhna ise traffic ke saath horizontally scale karne deta hai.
- **Kafka clicks topic** — durable log jo do consumers (Flink aur S3 sink) ko fan out karta hai aur 7-din replay deta hai taaki Flink bug ya crash ke baad recount ho sake. Ye *replay aur fan-out* ke liye hai, throughput ke liye nahi — zor se bolne layak baat, kyunki akela 50K/sec SQS ke upar ise justify nahi karta.
- **Flink** — ek hi option jo event-time windows, late data ke liye watermarks, aur exactly-once checkpoints saaf se ek saath karta hai; ClickHouse materialized views ya Spark micro-batch inme se ek pe kam padte hain.
- **OLAP (Druid/ClickHouse)** — columnar, time aur ad se sorted, to ~100M rows/day pe ek dashboard `GROUP BY` milliseconds me return karta hai, jo Postgres nahi kar sakta.
- **S3 raw clicks** — har click ki sasti immutable copy aur nightly recount ki source of truth; 200 GB/day append-only data ka sahi ghar object storage hai.
- **Billing DB** — Spark ke exact daily totals, wahi numbers jin se advertisers ko invoice hota hai, ek plain relational store me kyunki correctness aur auditability wahin sabse zyada maayne rakhti hain.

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

**Sab kuch ek database me kyun nahi?** Kyunki teen stages ulti cheezein maangte hain. Dashboard ko bade row counts pe fast aggregation chahiye, jo bilkul ek columnar OLAP engine ke liye bana hai — `(ad_id, minute_ts)` se sorted aur day se partitioned, ye ek `GROUP BY` milliseconds me jawab deta hai jaha Postgres seconds le. Raw clicks ek 200 GB/day firehose hai jo sirf ek baar, batch job se, padha jaata hai, to wahan database ki keemat bekaar hai — S3 Parquet sasta, immutable aur scan-friendly hai. Aur final billing totals chhote par legally important hain, isliye wo Postgres me rehte hain jaha ACID correctness aur auditability hi poora point hai. Hour aur day rollups minute table ke upar materialized views hain, to "last 1 year" query ek saal ke minutes scan karne ke bajaye day table hit karti hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Exactly-once counting
**Kaunsi requirement:** har click exactly ek baar count, kyunki ye paisa hai.
"Exactly-once" ek trick nahi — ye teen alag duplicate sources hain, har ek alag se band hoti hai. Pehla, **user double-click ya bot refresh** karta hai, same `click_id` ke do clicks banta hai; Flink keyed state `seen(click_id)` 10-min TTL ke saath rakhta hai aur repeat drop kar deta hai. Doosra, **Click Service retry** karta hai apna Kafka write timeout ke baad, jo message duplicate kar deta; idempotent producer (`enable.idempotence=true`) us retry ko no-op bana deta hai. Teesra, **Flink khud restart** hota hai aur purane offset se reprocess karta hai; checkpoints Kafka offset aur window state saath snapshot karte hain, aur sink `(ad_id, minute)` pe upsert karta hai, to replay same cell overwrite karta hai, use add nahi. Aur final safety net ke taur pe, jo fir bhi streaming se slip ho jaaye use nightly batch theek kar deta hai.
*Trade-off:* ye saara dedup state + checkpointing Flink job ko heavy aur slow-to-restart banata hai — par wahi keemat hai ek aise count ki jise tum invoice pe daal sako.

### 9.2 Windows, late events aur watermarks
**Kaunsi requirement:** ~1 min freshness, har click us minute me count jisme wo sach me hua.
Subtlety ye hai ki click ka arrival time uska asli time nahi — network aur Kafka lag ki wajah se 12:05 ka click 12:06 pe dikh sakta hai. Agar hum *processing time* pe window karein, wo click galat minute me land karega aur counts galat ho jayenge. Isliye hum **event time** use karte hain ek **tumbling 1-minute** window ke saath jo click ke apne timestamp pe keyed hai. Phir open sawal: hum kab decide karein ki minute "poora" ho gaya? Wo **watermark** hai — `max_event_ts - 30 sec` pe set, to jab stream ki ghadi 12:06 cross karti hai hum confident hain ki 12:05 window complete hai aur use emit karte hain. Jo uske baad aate hain wo **late events** hain: unhe hum `allowedLateness` 5 min tak upsert karte rehte hain, aur usse late kuch bhi side output pe jaata hai, S3 me likha jaata hai, aur nightly batch utha leta hai.
*Trade-off:* watermark freshness aur accuracy ke beech ek dial hai — bada lag zyada late clicks pakadta hai par dashboard late karta hai, chhota fresher hai par zyada clicks late path me dhakel-ta hai.

### 9.3 Hot ad partitioning
**Kaunsi requirement:** ek viral ad poori pipeline ko lag na kare.
Agar hum stream ko `ad_id` se key karein, ek single viral ad — maan lo headline IPL banner 20K QPS pe — ek Kafka partition aur ek Flink task pe map hota hai, jo overload hota hai jabki baaki saare tasks khaali baithe hain. Fix hai **salting**: `ad_id + random(0..N-1)` se key karo taaki hot ad ke clicks N tasks me spread hon jo har ek partial count rakhte hain, phir ek second stage un partials ko `ad_id` pe wapas sum karta hai. Hum sirf gine-chune known hot ads ko salt karte hain (config se, ya dynamic detection se), kyunki har ad salt karna un 99% pe jo hot nahi hain bina fayde overhead add karega.
*Trade-off:* two-stage aggregation thodi latency aur code complexity add karta hai, sirf wahan chukai jati hai jaha ek single partition warna pighal jaata.

### 9.4 Batch reconciliation (Lambda style)
**Kaunsi requirement:** billing 100% accurate, stream se independently verified.
Streaming path fast hai par wo ek complex, stateful system hai, aur complex systems me bugs hote hain jo tab tak dikhte nahi jab tak paisa galat na ho. Isliye hum ek doosra, dumb-par-correct path chalate hain. Kafka Connect raw clicks ko S3 me hourly Parquet ke taur pe land karta hai, aur ek nightly **Spark** job zero se recount karta hai — `click_id` pe distinct, `(ad_id, minute)` pe grouped — jo exact truth hai bina kisi windowing ya watermark ke galat hone ke. Phir hum use streaming numbers se compare karte hain; farak threshold se zyada ho to alert karta hai aur OLAP figures overwrite karta hai, aur **billing hamesha batch se li jaati hai, kabhi stream se nahi**. Jab interviewer poochhe "Kappa (sirf Flink) kyun nahi?", imaandaar jawab ye hai ki Flink akela correct ho sakta hai agar replay aur exactly-once rock-solid hon — par billing ke liye ek sasta independent double-check iske layak hai.
*Trade-off:* tum do pipelines chalate aur maintain karte ho, aur final billing numbers ek din late hote hain — ek aasan keemat kisi advertiser ko kabhi galat bill na karne ki.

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
