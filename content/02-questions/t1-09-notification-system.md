---
title: Design a Notification System
order: 9
tier: 1
time: 25
patterns: [Message queues, Fan-out, Retries, Idempotency, Rate limiting]
topics: [07-message-queues-kafka, 10-idempotency-retries, 11-rate-limiting, 18-fan-out, 20-reliability-observability, 05-caching]
askedAt: [Amazon, Meta, Google, Swiggy, Flipkart, Paytm]
---

# Design a Notification System

**Ek line me:** bahut saari internal services (orders, payments, marketing) ek hi API call karti hain, aur wo user tak message pahuchata hai — push, SMS, email ya in-app — user ki preferences aur rate limits ke saath. Poora interview teen waadon pe tika hai: **notification na chhute, do baar na jaaye, aur ek slow provider baaki sabko slow na kare.**

**Interviewer asal me kya dekhta hai:** kya tum "bas bhej do" feature ko ek async, isolated, reliable pipeline me badal sakte ho — durable queue, per-channel isolation, retries + DLQ, idempotency, OTP-pehle-marketing-baad priority, aur provider fail ho to graceful behaviour.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Notification system" bahut bada aur vague hai, to pehle 3-4 min me ise concrete banao. Neeche har jawab architecture badalta hai, isliye draw karne se pehle poochho:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Channels? Push, SMS, email, in-app?" | Charon | Har channel ka alag worker pool (har ek ka provider aur speed alag) |
| "Transactional (OTP, order) aur marketing dono?" | Haan | Priority lanes — OTP kabhi marketing ke peeche na lage |
| "Scale?" | ~100M/day, campaign pe 10M ek saath | Average nahi, spike queue forcing karta hai |
| "Delivery guarantee? Duplicate chalega?" | At-least-once, par user ko duplicate nahi | Idempotency key + dedup |
| "Preferences, opt-out, quiet hours?" | Haan | Pipeline ke andar, bhejne se pehle preference check |
| "Scheduled / future sends?" | Haan, "kal 9 baje" | Scheduler component |

> **Bolo:** "Main ek async pipeline banaunga — API se durable queue, phir per-channel workers, phir providers (APNs, FCM, Twilio, SES) — transactional aur marketing alag priority lanes pe."

## Step 2: Requirements

**Functional**
1. Koi internal service ek user ya ek segment (campaign) ko bhej sake, abhi ya scheduled.
2. User ko push (iOS/Android), SMS, email ya in-app mile.
3. User preferences set kare (opt-out, allowed channels, quiet hours); system unhe aur apni rate limits maane.
4. Caller delivery status dekhe (sent, delivered, opened).

**Out of scope:** template editor UI, A/B testing, provider internals (APNs/Twilio black box).

**Non-functional — priority order me.** Ye order har aage ke decision ki reedh hai, isliye soch-samajh ke bolo:
1. **Reliability sabse upar.** Jaise hi notification accept kiya, use chupchap lose nahi karna. Matlab durable queue aur at-least-once — miss se achha ek rare duplicate.
2. **Transactional latency.** OTP kuch second me pahuche (p99 < 5s) *chahe 10M ka campaign chal raha ho*. Isiliye OTP aur marketing ek lane share nahi kar sakte.
3. **No duplicates.** At-least-once + retries se same message do baar fire ho sakta; user ko phir bhi ek hi baar dikhe ("effectively once").
4. **Scale + isolation.** 100M/day, campaign spike ~17K/sec, aur ek provider ka outage baaki channels ko na giraye.

**CAP stance:** availability chunte hain — provider ya Redis pal bhar down ho tab bhi accept + queue. Thodi stale prefs chalegi; dedup best-effort + provider idempotency se backup.

## Step 3: Estimation (sirf jo design badle)

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Average dhoka hai; spike asli kahani hai.** 100M/day sirf **~1.2K/sec average** hai — ek bada box lagbhag kar le. Par 10M ka campaign 10 min me **~17K/sec** hai. *Yahi* spike synchronous design ko maar deta hai: 17K provider calls/sec inline nahi ho sakti, isliye **burst absorb karne ko durable queue** chahiye aur workers jo use providers ki speed pe drain karein.
- **Bottleneck provider hai, tumhare servers nahi.** SMS gateway ~1K/sec leta hai; push (APNs/FCM) bahut zyada. To **throughput provider decide karta hai**, aur har worker pool apne provider ki limit pe throttle kare. Zor se bolo: 10M-SMS campaign 1K/sec pe **~3 ghante** lega — isliye caller ko ETA chahiye, "ho gaya" nahi.
- **Status write-heavy hai.** Har send se queued → sent → delivered → opened banta hai — lagbhag **3× send volume (~300M events/day, peak ~50K/sec)**. Ye append-only, time-ordered, aur ad-hoc kabhi query nahi — ye shape Cassandra kehta hai, Postgres nahi.
- **Jod do:** ~17K/sec × ~2 channels + 3× status ≈ **~100K messages/sec peak**, aur bure template ke baad replay chahiye → ye combination Kafka bolta hai.

> **Bolo:** "Bottleneck providers hain, mere servers nahi — isliye Kafka me buffer, per-channel workers se drain, aur per-provider rate limiting."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Notification | id, user_id, type, channel, priority, template_id, payload, idempotency_key, status, scheduled_at |
| Template | id, channel, locale, subject, body (`"Hi {{name}}, order {{orderId}} delivered"`) |
| UserPreference | user_id, channel, category (`OTP`/`ORDER`/`PROMO`), enabled, quiet_hours |
| DeviceToken | user_id, platform (iOS/Android), token, last_active |
| DeliveryEvent | notification_id, status (`QUEUED`/`SENT`/`DELIVERED`/`FAILED`/`OPENED`), provider, timestamp |

```mermaid
erDiagram
  USER_PREFERENCE ||--o{ NOTIFICATION : gates
  TEMPLATE ||--o{ NOTIFICATION : renders
  NOTIFICATION ||--o{ DELIVERY_EVENT : produces
  USER_PREFERENCE ||--o{ DEVICE_TOKEN : owns
```

## Step 5: APIs

```http
POST /notifications
     Header: Idempotency-Key: order-123-delivered
     {userId, type: ORDER_DELIVERED, channels: [push, sms],
      templateId, params: {orderId: 123}, priority: HIGH, sendAt?}
     → 202 {notificationId}
POST /notifications/bulk    {segmentId, templateId, sendAt}   → 202 {campaignId}
GET  /notifications/{id}                                      → status per channel
PUT  /users/{id}/preferences {category, channel, enabled}     → 200
GET  /users/{id}/inbox?cursor=...                             → in-app notifications
```

> **Bolo:** "API `202 Accepted` deti hai, `200 OK` nahi — sending async hai, caller provider ka wait kabhi nahi karta."

## Step 6: High-level design — chhote se shuru karo, phir requirements use todein

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har requirement se use todo. Isse interviewer ko dikhta hai ki tum complexity tabhi lete ho jab koi asli number maange.

**v1 — strawman.** API har notification ek Postgres table me likhti hai; ek cron worker table poll karke providers ko call karta hai. Ye sach me ~1K/sec tak chalta hai, aur ye bolna plus point hai — tum over-engineer nahi karte. Ab ise ek-ek requirement se todo:

1. **Campaign spike cron ko todta hai.** Table poll karke inline provider call 17× burst absorb nahi kar sakta. → API aur workers ke beech **durable queue (Kafka)** lagao. Ab API sirf validate + enqueue karti hai, `202` deti hai, aur burst log me safe baith jata hai.
2. **Slow SMS provider OTP ko rok deta hai.** Ek shared queue me OTP ruke hue marketing blast ke peeche lag jata hai — head-of-line blocking. → **Topic per channel × priority** me baanto, har ek ka **apna worker pool**. Ab SMS outage push OTP ko late nahi karega, aur OTP lane ko dedicated, hamesha-on workers milte hain.
3. **Duplicates aur spam.** At-least-once + retries se message do baar fire ho sakta, aur marketing user ko hammer kar sakti hai. → API edge pe **idempotency, dedup, preferences aur rate limits Redis me** check karo — sub-millisecond, aur hot counters Postgres se door.
4. **50K status writes/sec Postgres ko marega.** → Delivery status aur in-app inbox **Cassandra** me likho (write-optimised, time-ordered, TTL).

Isi reasoning se ye architecture banta hai:

```mermaid
flowchart LR
  S["Internal services"] --> API["Notification API + pref check"]
  SCH["Scheduler"] --> API
  API --> RC[("Redis prefs, dedup, limits")]
  API --> K[["Kafka topics per channel + priority"]]
  K --> PW["Push workers"]
  K --> SW["SMS workers"]
  K --> EW["Email workers"]
  K --> IW["In-app workers"]
  PW --> PRV["Providers: APNs/FCM, Twilio, SES"]
  SW --> PRV
  EW --> PRV
  IW --> DB[("Cassandra inbox + status")]
  SW --> DLQ[["DLQ topic"]]
  PRV -. "delivery callbacks" .-> TR["Tracking Service"]
  TR --> DB
```

**Ek request ko diagram me chalao:**
1. **Accept.** Internal service (ya timed send ke liye Scheduler) Notification API ko call karta hai. API validate karti hai, Redis me preference + rate limit check karti hai, dedup key set karti hai, `channel × priority` se topic chunti hai, Kafka me publish karti hai, aur turant `202` de deti hai. Caller millisecond me free, provider kabhi nahi dekhta.
2. **Per-channel drain.** Har worker pool sirf apne topics consume karta hai. Pools alag hain, isliye Twilio outage sirf SMS topic ko backup karega — push, email, in-app chalte rehte hain.
3. **Deliver.** Worker template render karta hai, device tokens leta hai, provider ko call karta hai; in-app worker seedha Cassandra inbox me likhta hai. Retries ke baad hard failure DLQ topic pe park hoti hai, lane ko block kiye bina.
4. **Track (async).** Providers baad me delivery receipt callback bhejte hain; Tracking Service `delivered` / `bounced` / `opened` Cassandra me likhta hai, hot path se hat ke.

**Kya kahan rehta hai, aur kyun:**
- **Redis** — preference cache, dedup keys, rate-limit counters. Ye chhote hain, har send pe padhe jate hain, aur sub-millisecond + auto-expiry chahiye; bilkul Redis ka kaam, aur ye hot rows Postgres se bachata hai.
- **Kafka** — spike absorb karne wala buffer aur replay log. Do independent status consumers (Cassandra writer + analytics) ko feed karta hai aur bure template ke baad re-process deta hai. (*Honest note:* sirf ~1K/sec, bina campaign, to SQS simpler — Kafka 100K/sec spike, multiple consumers aur replay ki wajah se jagah banata hai.)
- **Cassandra** — per-user inbox aur delivery-status log: ~50K append-only writes/sec, time-ordered, 90-din TTL.
- **Postgres** — templates, preferences, device tokens: chhota, relational, read-heavy config jaha correctness write-throughput se zyada maayne rakhti hai.
- **DLQ topic** — poison messages (jaise SMS outage me) alert, inspect aur fix ke baad replay ke liye side me.

## Step 7: Main flow: order delivered notification

```mermaid
sequenceDiagram
  participant O as Order Service
  participant A as Notification API
  participant R as Redis
  participant K as Kafka
  participant W as Push Worker
  participant F as FCM
  participant T as Tracking
  O->>A: POST /notifications key order-123-delivered
  A->>R: SET dedup key NX EX 86400
  R-->>A: OK, first time
  A->>R: check prefs and rate limit
  A->>K: publish to push.high topic
  A-->>O: 202 Accepted
  K->>W: consume message
  W->>W: render template, fetch device tokens
  W->>F: send push
  F-->>W: 200 message id
  W->>T: status SENT
  F-->>T: delivery receipt later
```

## Step 8: Data model & DB choice — store access pattern se chuno

"Mujhe kaunsa DB pasand hai" se mat shuru karo. Pehle access patterns likho, aur har ek se sahi store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Templates, preferences, device tokens | chhota, relational, read-heavy, kam badalta | **Postgres + Redis cache** | chhota data jaha consistency aur joins kaam aate; hot reads cache karo taaki send fast rahe |
| In-app inbox | per notification ek write, per user newest-first read | **Cassandra** (PK `user_id`, CK `created_at DESC`) | per user wide partition, natural time-ordered reads, koi join nahi |
| Delivery status events | ~50K appends/sec, `notification_id` se read, 90 din baad expire | **Cassandra** (PK `notification_id`, CK `ts`) + TTL | append-heavy, TTL built-in, ad-hoc query kabhi nahi chahiye |
| Dedup keys, rate-limit counters | laakhon chhoti keys, sub-ms, short-lived | **Redis** with TTL | in-memory speed aur native expiry |

```sql
-- Postgres: kam write, relational config
templates(id PK, channel, locale, version, subject, body)
user_preferences(user_id, category, channel, enabled, quiet_start, quiet_end,
                 PRIMARY KEY(user_id, category, channel))
device_tokens(user_id, token PK, platform, last_active)
```

```text
Cassandra: write-heavy, time-ordered
notifications_by_user  PK user_id, CK created_at DESC → in-app inbox
delivery_events        PK notification_id, CK ts      → status history
```

**Sab kuch ek Postgres me kyun nahi?** Status aur inbox tables 300M+ writes/day lete hain. Postgres pe tum kuch hafton me sharding aur write amplification se ladoge — aur us data pe tumhe joins ya ad-hoc queries chahiye hi nahi. Cassandra linear write scaling aur free TTL deta hai, isliye firehose ka sahi ghar wahi hai. Postgres chhoti relational config ke liye rehta hai, jaha uski guarantees sach me kaam aati hain. Redis preference/counter reads ke aage baithta hai kyunki wo *har* send pe hote hain aur sub-millisecond hone chahiye.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Retries, backoff aur DLQ
**Kaunsi requirement:** reliability, aur ek provider ka outage baaki ko na roke.
Provider 5xx dega ya timeout karega. Turant retry se tum struggling service ko aur hammer karte ho, isliye back off karo: **exponential backoff + jitter** (1s, 2s, 4s, 8s…), max ~5 tries. Kafka me per-message delay nahi hai, isliye wait **retry topics** se karo (`sms.retry.1m`, `sms.retry.10m`) — main topic chalta rehta hai jab failed message side topic me age hota hai. Aakhri try ke baad message **DLQ** me jaata hai, alert + dashboard ke saath, fix ke baad replay. 4xx (invalid token/number) retry nahi — token inactive maark karo. Aur jab provider poora down ho, **circuit breaker** trip hota hai aur hum ek common adapter interface se secondary vendor (jaise Gupshup/MSG91) pe fail over karte hain.
*Trade-off:* extra topics chalane padte hain, aur retries pe ordering nahi bachti.

### 9.2 Idempotency aur dedup
**Kaunsi requirement:** at-least-once pe bhi "effectively once".
Do layers. **API edge** pe caller ki `Idempotency-Key` (jaise `order-123-delivered`) Redis me `SET NX EX 24h`; duplicate request same `notificationId` lauta deti hai, dobara enqueue nahi. **Worker** pe provider call se pehle `sent:{notificationId}:{channel}` check karo aur baad me set karo — wo window band jaha worker send ke baad commit se pehle crash ho jaye. Bache chhote gap ke liye **provider ki apni idempotency key** bhi pass karo.
*Trade-off:* Redis down → dedup kamzor; transactional ke liye miss se achha ek rare duplicate.

### 9.3 Priority aur rate limits
**Kaunsi requirement:** OTP p99 < 5s, campaign ke dauraan bhi.
```mermaid
flowchart LR
  A["Notification API"] --> H[["push.high - OTP, payment"]]
  A --> M[["push.medium - order updates"]]
  A --> L[["push.low - marketing"]]
  H --> W1["Dedicated workers, always on"]
  M --> W2["Shared workers"]
  L --> W3["Throttled workers"]
```
Alag topics + consumer groups per priority, aur **OTP lane ke liye reserved, hamesha-on workers** taaki wo kabhi starve na ho. Ek **per-user limit** (jaise 3 promo/day, 1/hour Redis sliding window se) spam rokti hai — transactional pe koi limit nahi. Ek **per-provider token bucket** humein vendor ki rate (SMS ≤ 1K/sec) ke andar rakhta hai. Aur **quiet hours** (promo 10pm–8am hold) scheduled queue me jaate hain.
*Trade-off:* reserved OTP workers off-peak me idle (cost) — badle me latency guarantee.

### 9.4 Templates, scheduling aur bulk fan-out
**Kaunsi requirement:** 10M campaign ~10 min me (~17K/sec), OTP ko chhue bina.
Templates **versioned aur per-locale** hain; worker send time pe `{{name}}` fill karta hai, to copy bina deploy badalti hai. Scheduling ek `send_at` index use karti hai jise scheduler har minute sweep karta hai (bade scale pe minute-bucketed partitions). 10M ka bulk 10M API calls nahi — stages me expand hota hai: ek campaign request → **1K-row batches**, har batch ek Kafka message → fan-out workers har ek ko individual sends me kholte hain.
*Trade-off:* minute granularity → `sendAt` ±1 min tak sahi.

### 9.5 Delivery tracking
**Kaunsi requirement:** status dikhe, eventually (kuch second late chalega).
Lifecycle: `QUEUED → SENT` (worker), `DELIVERED`/`BOUNCED` (provider webhook), `OPENED`/`CLICKED` (tracking pixel ya app event). Events Kafka se Cassandra aur ek warehouse me jaate hain campaign dashboard ke liye. Bounce ya spam complaint turant **suppress list** me daalni padti hai — warna SES reputation girti hai aur poora account throttle ho jaata hai.
*Trade-off:* `OPENED` approximate hai, kyunki kai mail clients tracking pixel block karte hain.

## Step 10: Decision table (kya chuna, kyun, aur kya reject kiya)

| Decision | Kyun chuna | Kya reject kiya, aur cost |
|---|---|---|
| **Async API (202) + queue** | Caller fast; spikes buffer | **Sync send:** slow Twilio = slow Order Service. *Cost:* status poll/webhook se |
| **Topic per channel + priority** | Outage isolation; OTP marketing ke peeche nahi | **Ek shared queue:** head-of-line blocking, OTP 20 min late. *Cost:* zyada topics + pools |
| **Kafka** over SQS/RabbitMQ | ~100K msgs/sec, 2 status consumers, replay | **SQS:** built-in retry/DLQ, ~1K/sec pe behtar. **RabbitMQ:** replay nahi. *Cost:* retry topics khud banao |
| **Retry topics + backoff + DLQ** | Main flow block nahi; poison alag | **Inline infinite retry:** partition ruk jaata. *Cost:* retry pe ordering lost |
| **Idempotency key + Redis dedup** | At-least-once pe bhi user ko duplicate nahi | **Kafka exactly-once:** third-party call txn me nahi aata. *Cost:* Redis dependency, chhota window |
| **Cassandra** for logs/inbox | ~50K writes/sec, time-ordered, TTL | **Postgres:** sharding bojh. *Cost:* ad-hoc queries nahi |
| **Provider adapter + fallback** | Vendor down/mehenga → switch | **Single provider:** outage = channel down. *Cost:* 2 vendors maintain |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| SMS provider down | SMS sends fail | Circuit breaker → fallback vendor; retry topic me hold |
| Worker send ke baad, commit se pehle crash | Possible duplicate | `sent:` dedup key + provider idempotency key |
| Campaign spike (10M) | Queue lag badhta | Kafka absorb karta; low-priority topic throttled |
| Invalid device tokens | Bekar provider calls | 4xx pe inactive; periodic cleanup job |
| Redis down | Dedup/rate limit nahi | Transactional fail-open (bhejo); marketing fail-closed (hold) |
| Kafka broker down | Publish fail | RF 3 + `acks=all`; same idempotency key se retry |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Smart fallback:** important push 5 min me deliver/open na ho → SMS pe escalate.
- **Send-time optimization:** promo tab jab user aam taur pe app kholta hai.
- **Digest:** "10 likes" ki jagah "Rahul aur 9 logon ne like kiya".
- **Cost control:** push enabled aur reachable ho to SMS skip.
- **Multi-region** workers + region-local providers (India me Indian SMS gateways, DLT compliance).

## Step 13: Interviewer ke likely follow-up sawal

- *"Duplicate notification kaise rokoge?"* → API idempotency key + worker dedup (9.2).
- *"Provider down ho to?"* → backoff, retry topics, DLQ, fallback provider (9.1).
- *"Marketing blast me OTP late kyun nahi?"* → alag priority topics + dedicated OTP workers (9.3).
- *"User ne opt-out kiya?"* → send se pehle cached preference check; OTP opt-out nahi hota.
- *"Ordering preserve hoga?"* → per-user ordering chahiye to Kafka partition key = `userId`.
- *"Kafka kyun, SQS kyun nahi?"* → ~100K msgs/sec peak, 2 status consumers, replay; ~1K/sec pe main SQS lunga.
- **Senior signal:** khud bolo ki asli bottleneck provider rate limit hai (SMS ~1K/sec), hamare servers nahi — 10M SMS campaign ~3 ghante lega. Isliye per-provider token bucket, caller ko campaign ETA do, aur Redis-outage ki fail-open/closed policy pehle se decide karo.

## 2-minute recap

> API (Idempotency-Key ke saath) Redis me dedup, prefs, quiet hours aur limits check karti hai, Kafka me publish karti hai, aur `202` deti hai. Kafka ~100K msgs/sec buffer karta aur replay deta hai (~1K/sec pe SQS). Topics `channel × priority` se bante hain, to OTP marketing se isolated. Per-channel workers providers ko unki rate limit me call karte hain. Fail pe: backoff, retry topics, DLQ, fallback provider. Status Cassandra me; delivered/opened provider callbacks se. Scheduler + batched fan-out campaigns chalata hai.

## Checklist

- [ ] Channel-wise Kafka topics + workers wala HLD 5 min me bana sakta hoon
- [ ] Retries with backoff, retry topics aur DLQ ka flow samjha sakta hoon
- [ ] Idempotency key + dedup se duplicate rokna bata sakta hoon
- [ ] OTP vs marketing priority isolation explain kar sakta hoon
- [ ] Preferences, quiet hours aur rate limits kahan check hote hain bata sakta hoon
- [ ] Scheduling aur bulk campaign fan-out samjha sakta hoon
- [ ] Delivery tracking (sent, delivered, opened) ka flow bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
