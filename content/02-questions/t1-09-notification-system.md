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

**Ek line me:** services ek API call karti hain; wo user ko push, SMS, email ya in-app bhejta hai, preferences aur limits ke saath. Teen mushkil baatein: **notification na chhute, do baar na jaaye, aur ek slow provider sab kuch slow na kare.**

**Interviewer kya dekhta hai:** "bas bhej do" ko ek async, isolated, reliable pipeline me badalna — queue, per-channel isolation, retries + DLQ, idempotency, OTP-vs-marketing priority.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Channels — push, SMS, email, in-app?" | Charon | Har channel ka alag worker pool (provider + speed alag) |
| "Transactional (OTP) aur marketing?" | Haan | Priority lanes — OTP blast ke peeche nahi |
| "Scale?" | ~100M/day, campaign pe 10M ek saath | Spike queue force karta hai |
| "Delivery guarantee? Duplicate chalega?" | At-least-once, user ko duplicate nahi | Idempotency + dedup |
| "Preferences, quiet hours?" | Haan | Pipeline me preference check |
| "Scheduled sends?" | Haan | Scheduler |

> **Bolo:** "Async pipeline — API → Kafka → per-channel workers → providers — transactional aur marketing alag priority lanes pe."

## Step 2: Requirements

**Functional**
1. Ek user ya segment ko bhejo, abhi ya scheduled.
2. Push, SMS, email ya in-app se deliver.
3. Preferences (opt-out, channel, quiet hours) + rate limits maano.
4. Delivery status do (sent, delivered, opened).

**Non-functional** (yahi order deep dives chalata hai):
- **Reliability** — accepted notification kabhi drop na ho (durable queue, at-least-once). Miss se achha rare duplicate.
- **Transactional latency** — OTP p99 < 5s, campaign ke dauraan bhi → OTP marketing ke saath lane share nahi kar sakta.
- **Effectively once** — retries double-fire kar sakti hain; user ko phir bhi ek baar.
- **Scale + isolation** — 100M/day, ~17K/sec spikes; ek provider ka outage baaki channels ko na roke.

Out of scope: template-editor UI, A/B testing, provider internals.

## Step 3: Estimation (sirf jo design badle)

- **Spike, average nahi, design chalata hai.** 100M/day ≈ 1.2K/sec (trivial), par 10M campaign 10 min me ≈ **17K/sec** — inline provider call nahi ho sakti, isliye queue chahiye.
- **Bottleneck provider hai, hamare servers nahi.** SMS ~1K/sec → workers per-provider throttle; 10M-SMS blast ~3h lega (caller ko ETA do).
- **Status write-heavy** — ~3× sends ≈ **50K/sec** peak, append-only + TTL → Cassandra.

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Notification | id, user_id, type, channel, priority, template_id, payload, idempotency_key, status, scheduled_at |
| Template | id, channel, locale, subject, body (`"Hi {{name}}, order {{orderId}} delivered"`) |
| UserPreference | user_id, channel, category (`OTP`/`ORDER`/`PROMO`), enabled, quiet_hours |
| DeviceToken | user_id, platform, token, last_active |
| DeliveryEvent | notification_id, status (`QUEUED`/`SENT`/`DELIVERED`/`FAILED`/`OPENED`), provider, timestamp |

```mermaid
erDiagram
  USER_PREFERENCE {
    string user_id PK
    string channel
    bool enabled
  }
  TEMPLATE {
    string id PK
    string channel
    string locale
  }
  NOTIFICATION {
    string id PK
    string user_id FK
    string template_id FK
    string status
  }
  DEVICE_TOKEN {
    string user_id FK
    string platform
    string token
  }
  DELIVERY_EVENT {
    string notification_id FK
    string status
    datetime timestamp
  }
  USER_PREFERENCE ||--o{ NOTIFICATION : "gates (user_id)"
  TEMPLATE ||--o{ NOTIFICATION : "renders (template_id)"
  NOTIFICATION ||--o{ DELIVERY_EVENT : "produces (notification_id)"
  USER_PREFERENCE ||--o{ DEVICE_TOKEN : "owns (user_id)"
```

## Step 5: APIs

```http
POST /notifications   Header: Idempotency-Key: order-123-delivered
     {userId, type, channels: [push, sms], templateId, params, priority, sendAt?}  → 202 {notificationId}
POST /notifications/bulk    {segmentId, templateId, sendAt}   → 202 {campaignId}
GET  /notifications/{id}                                      → status per channel
PUT  /users/{id}/preferences {category, channel, enabled}     → 200
GET  /users/{id}/inbox?cursor=...                             → in-app notifications
```

> **Bolo:** "API `202` deti hai — sending async hai, caller provider ka wait nahi karta."

## Step 6: High-level design

Simple se shuru karo, phir har requirement use tode:

- **v1:** API → Postgres → cron worker. ~1K/sec tak theek.
- **Spike** → API aur workers ke beech **Kafka**; API validate + enqueue karke `202` deti hai, burst log me baith jata hai.
- **Slow provider OTP ko rokta** → **topic per channel × priority**, har ek ka **apna worker pool**.
- **Duplicates, prefs, limits** → API edge pe **Redis** me check (sub-ms, hot counters Postgres se door).
- **50K status writes/sec** → **Cassandra**.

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

**Flow:** API Redis me prefs/dedup/limit check karti hai → `channel × priority` topic me publish → `202`. Har worker pool sirf apna topic drain karta hai → apne provider ko call (in-app seedha Cassandra me). Hard failure → DLQ. Provider callbacks → Tracking Service → Cassandra.

**Kya kahan rehta hai:** **Redis** = prefs + dedup + rate-limit counters (sub-ms). **Kafka** = spike buffer + replay, do status consumers. **Cassandra** = inbox + status (~50K writes/sec, 90-din TTL). **Postgres** = templates, prefs, tokens (chhota, relational). **DLQ** = poison messages, retry/inspect ke liye.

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

## Step 8: Data model & DB choice

Har store uske access pattern se chuno:

| Data | Access pattern | Store |
|---|---|---|
| Templates, prefs, tokens | chhota, relational, read-heavy | **Postgres + Redis cache** |
| In-app inbox | 1 write/notification, per user newest-first read | **Cassandra** (PK `user_id`, CK `created_at DESC`) |
| Delivery status | ~50K appends/sec, id se read, 90d expire | **Cassandra** (PK `notification_id`) + TTL |
| Dedup keys, counters | laakhon chhoti keys, sub-ms, short-lived | **Redis** + TTL |

```sql
templates(id PK, channel, locale, version, subject, body)
user_preferences(user_id, category, channel, enabled, quiet_start, quiet_end, PRIMARY KEY(user_id, category, channel))
device_tokens(user_id, token PK, platform, last_active)
-- Cassandra: notifications_by_user (PK user_id, CK created_at DESC); delivery_events (PK notification_id, CK ts)
```

**Ek Postgres me kyun nahi?** Status/inbox firehose 300M+ append-only writes/day, bina joins — Cassandra writes linearly scale karta hai + free TTL. Postgres chhoti relational config rakhta hai jaha uski guarantees kaam aati hain; Redis per-send reads ke aage baithta hai.

## Step 9: Deep dives (interviewer yahin push karega)

### 9.1 Retries, backoff aur DLQ — *reliability + isolation*
5xx/timeout → **exponential backoff + jitter**, max ~5 tries. Kafka me per-message delay nahi, isliye wait **retry topics** se (`sms.retry.1m/10m`) — main topic chalta rehta hai. Aakhri try ke baad → **DLQ** (alert + replay). 4xx (bad token) → retry nahi, inactive maark. Provider down → **circuit breaker** + fallback vendor (common adapter). *Trade-off:* extra topics; retry pe ordering lost.

### 9.2 Idempotency aur dedup — *effectively once*
**API:** caller ki `Idempotency-Key` → Redis `SET NX EX 24h`; duplicate same id lauta deta hai. **Worker:** send se pehle `sent:{id}:{channel}` check, baad me set + provider idempotency key crash window ke liye. *Trade-off:* Redis down → dedup kamzor; transactional me miss se achha rare duplicate.

### 9.3 Priority aur rate limits — *OTP p99 < 5s campaign me bhi*
```mermaid
flowchart LR
  A["Notification API"] --> H[["push.high - OTP, payment"]]
  A --> M[["push.medium - order updates"]]
  A --> L[["push.low - marketing"]]
  H --> W1["Dedicated workers, always on"]
  M --> W2["Shared workers"]
  L --> W3["Throttled workers"]
```
Alag topics + consumer groups, **reserved always-on OTP workers**. Per-user limit (3 promo/day) Redis sliding window se; transactional pe limit nahi. Per-provider token bucket (SMS ≤ 1K/sec). Quiet hours → scheduled queue. *Trade-off:* reserved workers off-peak idle (cost) — badle me latency guarantee.

### 9.4 Templates, scheduling, bulk fan-out — *10M campaign, OTP ko chhue bina*
Versioned per-locale templates, send time pe fill (no deploy). Scheduler har minute `send_at` index sweep karta hai. 10M send stages me expand: campaign → 1K-row batches → har batch ek Kafka message → fan-out workers. *Trade-off:* minute granularity → `sendAt` ±1 min.

### 9.5 Delivery tracking — *status, eventual*
`QUEUED → SENT` (worker), `DELIVERED/BOUNCED` (webhook), `OPENED` (pixel/app). Events → Kafka → Cassandra + warehouse. Bounce/complaint → suppress list (warna SES account throttle). *Trade-off:* `OPENED` approximate (pixels block hote hain).

## Step 10: Decision table (kya chuna, kya reject)

| Decision | Kyun | Reject, aur cost |
|---|---|---|
| **Async API (202) + queue** | caller fast, spikes buffer | **Sync:** slow Twilio = slow Order Service; *cost:* status poll/webhook se |
| **Topic per channel + priority** | outage isolation, OTP marketing ke peeche nahi | **Ek queue:** head-of-line blocking; *cost:* zyada topics/pools |
| **Kafka** over SQS | ~100K msgs/sec, 2 consumers, replay | **SQS:** ~1K/sec pe simpler; *cost:* retry topics khud |
| **Idempotency + Redis dedup** | user ko duplicate nahi | **Kafka exactly-once:** 3rd-party call wrap nahi hota; *cost:* Redis dep |
| **Cassandra** for logs/inbox | 50K writes/sec, TTL | **Postgres:** sharding bojh; *cost:* ad-hoc queries nahi |
| **Adapter + fallback vendor** | ek down/mehenga → switch | **Single vendor:** outage = channel down; *cost:* 2 maintain |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle |
|---|---|---|
| SMS provider down | SMS fail | circuit breaker → fallback; retry topic me hold |
| Worker send ke baad crash | duplicate | `sent:` key + provider idempotency key |
| Campaign spike | queue lag | Kafka buffer; low topic throttled |
| Invalid tokens | bekar calls | 4xx pe inactive + cleanup |
| Redis down | dedup/limit nahi | transactional fail-open, marketing fail-closed |
| Kafka broker down | publish fail | RF 3, `acks=all`; same key se retry |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- Smart fallback: important push 5 min me open na ho → SMS.
- Send-time optimization (jab user aam taur pe app kholta hai).
- Digest ("Rahul aur 9 log") 10 push ki jagah.
- Push enabled ho to SMS skip; multi-region workers + local providers (India me DLT compliance).

## Step 13: Interviewer ke likely follow-up sawal

- *Duplicate nahi?* → API idempotency key + worker dedup (9.2).
- *Provider down?* → backoff, retry topics, DLQ, fallback (9.1).
- *Blast me OTP late?* → alag priority topics + dedicated workers (9.3).
- *Opt-out?* → cached preference check; OTP opt-out nahi hota.
- *Ordering?* → Kafka partition key = `userId`.
- *Kafka kyun, SQS kyun nahi?* → ~100K/sec, 2 consumers, replay; ~1K/sec pe SQS.
- **Senior signal:** asli bottleneck provider rate limit hai, hamare servers nahi — isliye per-provider throttle, campaign ETA do, aur Redis-outage fail-open/closed policy pehle decide karo.

## 2-minute recap

> API (Idempotency-Key) → Redis (dedup, prefs, limits) → Kafka → `202`. Topics per `channel × priority` se OTP isolated; per-channel workers providers ko rate limit me call karte hain. Fail → backoff, retry topics, DLQ, fallback. Status Cassandra; delivered/opened callbacks se. Scheduler + batched fan-out campaigns ke liye. Kafka ~100K/sec + replay ke liye (SQS ~1K/sec pe).

## Checklist

- [ ] Channel-wise Kafka topics + workers wala HLD 5 min me bana sakta hoon
- [ ] Retries with backoff, retry topics aur DLQ samjha sakta hoon
- [ ] Idempotency + dedup se duplicate rokna bata sakta hoon
- [ ] OTP vs marketing priority isolation explain kar sakta hoon
- [ ] Preferences, quiet hours aur rate limits kahan check hote hain bata sakta hoon
- [ ] Scheduling aur bulk campaign fan-out samjha sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
