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

**In one line:** services call one API; it delivers to the user over push, SMS, email or in-app, honouring preferences and limits. Three hard parts: **don't lose it, don't send it twice, and don't let one slow provider stall everything.**

**What's being tested:** turning "just send it" into an async, isolated, reliable pipeline — queue, per-channel isolation, retries + DLQ, idempotency, OTP-vs-marketing priority.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Channels — push, SMS, email, in-app?" | All four | A worker pool per channel (different provider + speed) |
| "Transactional (OTP) and marketing?" | Yes | Priority lanes — OTP never behind a blast |
| "Scale?" | ~100M/day, 10M at once in a campaign | The spike forces a queue |
| "Delivery guarantee? Duplicates OK?" | At-least-once, no user-visible duplicates | Idempotency + dedup |
| "Preferences, quiet hours?" | Yes | Preference check in the pipeline |
| "Scheduled sends?" | Yes | A scheduler |

> **Say:** "Async pipeline — API → Kafka → per-channel workers → providers — with transactional and marketing on separate priority lanes."

## Step 2: Requirements

**Functional**
1. Send to a user or a segment, now or scheduled.
2. Deliver via push, SMS, email or in-app.
3. Honour preferences (opt-out, channel, quiet hours) + rate limits.
4. Expose delivery status (sent, delivered, opened).

**Non-functional** (this order drives the deep dives):
- **Reliability** — never drop an accepted notification (durable queue, at-least-once). A miss is worse than a rare duplicate.
- **Transactional latency** — OTP p99 < 5s, even mid-campaign → OTP can't share a lane with marketing.
- **Effectively once** — retries can double-fire; the user still sees one.
- **Scale + isolation** — 100M/day, ~17K/sec spikes; one provider's outage mustn't stall other channels.

Out of scope: template-editor UI, A/B testing, provider internals.

## Step 3: Estimation (only the numbers that change the design)

- **The spike, not the average, drives it.** 100M/day ≈ 1.2K/sec (trivial), but a 10M campaign in 10 min ≈ **17K/sec** — can't call providers inline, so we need a queue.
- **The provider is the bottleneck, not our servers.** SMS ~1K/sec → workers throttle per provider; a 10M-SMS blast takes ~3h (give the caller an ETA).
- **Status is write-heavy** — ~3× sends ≈ **50K/sec** at peak, append-only + TTL → Cassandra.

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

> **Say:** "The API returns `202` — sending is async, the caller never waits on a provider."

## Step 6: High-level design

Start simple, then let each requirement break it:

- **v1:** API → Postgres → cron worker. Fine to ~1K/sec.
- **The spike** → put **Kafka** between API and workers; the API validates, enqueues, returns `202`, and the burst sits in the log.
- **A slow provider blocks OTPs** → **a topic per channel × priority**, each drained by its **own worker pool**.
- **Duplicates, prefs, limits** → check in **Redis** at the API edge (sub-ms, hot counters off Postgres).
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

**Flow:** API checks prefs/dedup/limit in Redis → publishes to the `channel × priority` topic → returns `202`. Each worker pool drains only its own topic → calls its provider (in-app writes straight to Cassandra). Hard failures → DLQ. Provider callbacks → Tracking Service → Cassandra.

**What lives where:** **Redis** = prefs + dedup + rate-limit counters (sub-ms). **Kafka** = spike buffer + replay, two status consumers. **Cassandra** = inbox + status (~50K writes/sec, 90-day TTL). **Postgres** = templates, prefs, tokens (small, relational). **DLQ** = poison messages, for retry/inspection.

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

Pick each store from its access pattern:

| Data | Access pattern | Store |
|---|---|---|
| Templates, prefs, tokens | small, relational, read-heavy | **Postgres + Redis cache** |
| In-app inbox | 1 write/notification, read newest-first per user | **Cassandra** (PK `user_id`, CK `created_at DESC`) |
| Delivery status | ~50K appends/sec, read by id, expire 90d | **Cassandra** (PK `notification_id`) + TTL |
| Dedup keys, counters | millions of tiny keys, sub-ms, short-lived | **Redis** + TTL |

```sql
templates(id PK, channel, locale, version, subject, body)
user_preferences(user_id, category, channel, enabled, quiet_start, quiet_end, PRIMARY KEY(user_id, category, channel))
device_tokens(user_id, token PK, platform, last_active)
-- Cassandra: notifications_by_user (PK user_id, CK created_at DESC); delivery_events (PK notification_id, CK ts)
```

**Why not one Postgres?** The status/inbox firehose is 300M+ append-only writes/day with no joins — Cassandra scales writes linearly with free TTL. Postgres keeps the small relational config where its guarantees matter; Redis fronts the per-send reads.

## Step 9: Deep dives (where the interviewer pushes)

### 9.1 Retries, backoff and DLQ — *reliability + isolation*
5xx/timeout → **exponential backoff + jitter**, max ~5 tries. No per-message delay in Kafka, so wait via **retry topics** (`sms.retry.1m/10m`) — the main topic keeps flowing. After the last try → **DLQ** (alert + replay). 4xx (bad token) → no retry, mark inactive. Provider down → **circuit breaker** + fallback vendor via a common adapter. *Trade-off:* extra topics; ordering lost on retry.

### 9.2 Idempotency and dedup — *effectively once*
**API:** caller's `Idempotency-Key` → Redis `SET NX EX 24h`; a duplicate returns the same id. **Worker:** check `sent:{id}:{channel}` before sending, set after + pass the provider's idempotency key for the crash window. *Trade-off:* Redis down → weaker dedup; for transactional, accept a rare duplicate over a miss.

### 9.3 Priority and rate limits — *OTP p99 < 5s mid-campaign*
```mermaid
flowchart LR
  A["Notification API"] --> H[["push.high - OTP, payment"]]
  A --> M[["push.medium - order updates"]]
  A --> L[["push.low - marketing"]]
  H --> W1["Dedicated workers, always on"]
  M --> W2["Shared workers"]
  L --> W3["Throttled workers"]
```
Separate topics + consumer groups, **reserved always-on OTP workers**. Per-user limit (3 promos/day) via a Redis sliding window; no limit on transactional. Per-provider token bucket (SMS ≤ 1K/sec). Quiet hours → scheduled queue. *Trade-off:* reserved workers idle off-peak (cost) for a latency guarantee.

### 9.4 Templates, scheduling, bulk fan-out — *10M campaign without touching OTPs*
Versioned per-locale templates filled at send time (no deploy). Scheduler sweeps a `send_at` index each minute. A 10M send expands in stages: campaign → 1K-row batches → one Kafka message each → fan-out workers. *Trade-off:* minute granularity → ±1 min on `sendAt`.

### 9.5 Delivery tracking — *status, eventual*
`QUEUED → SENT` (worker), `DELIVERED/BOUNCED` (webhook), `OPENED` (pixel/app). Events → Kafka → Cassandra + warehouse. Bounces/complaints → suppress list (or SES throttles the account). *Trade-off:* `OPENED` is approximate (pixels get blocked).

## Step 10: Decision table (what we chose, and what we rejected)

| Decision | Why | Rejected, and the cost |
|---|---|---|
| **Async API (202) + queue** | fast caller, spikes buffered | **Sync:** slow Twilio = slow Order Service; *cost:* status via poll/webhook |
| **Topic per channel + priority** | outage isolation, OTP not behind marketing | **One queue:** head-of-line blocking; *cost:* more topics/pools |
| **Kafka** over SQS | ~100K msgs/sec, 2 consumers, replay | **SQS:** simpler at ~1K/sec; *cost:* we build retry topics |
| **Idempotency + Redis dedup** | no user duplicates | **Kafka exactly-once:** can't wrap a 3rd-party call; *cost:* Redis dep |
| **Cassandra** for logs/inbox | 50K writes/sec, TTL | **Postgres:** sharding burden; *cost:* no ad-hoc queries |
| **Adapter + fallback vendor** | switch when one is down/pricey | **Single vendor:** outage = channel down; *cost:* maintain two |

## Step 11: Failures & bottlenecks

| What fails | What happens | Handle |
|---|---|---|
| SMS provider down | SMS fails | circuit breaker → fallback; hold in retry topic |
| Worker crash after send | duplicate | `sent:` key + provider idempotency key |
| Campaign spike | queue lag | Kafka buffers; low topic throttled |
| Invalid tokens | wasted calls | mark inactive on 4xx + cleanup |
| Redis down | no dedup/limit | transactional fail-open, marketing fail-closed |
| Kafka broker down | publish fails | RF 3, `acks=all`; retry with same key |

## Step 12: How to make it better (volunteer at the end)

- Smart fallback: important push not opened in 5 min → SMS.
- Send-time optimisation (send when the user usually opens the app).
- Digest ("Rahul and 9 others") instead of 10 pushes.
- Skip SMS when push is enabled; multi-region workers + local providers (DLT compliance in India).

## Step 13: Likely follow-up questions

- *No duplicates?* → API idempotency key + worker dedup (9.2).
- *Provider down?* → backoff, retry topics, DLQ, fallback (9.1).
- *OTP late in a blast?* → separate priority topics + dedicated workers (9.3).
- *Opted out?* → cached preference check; OTP can't be opted out of.
- *Ordering?* → key the Kafka partition by `userId`.
- *Why Kafka not SQS?* → ~100K/sec, 2 consumers, replay; at ~1K/sec, SQS.
- **Senior signal:** the real bottleneck is the provider rate limit, not our servers — so throttle per provider, return a campaign ETA, and pre-decide the Redis-outage fail-open/closed policy.

## 2-minute recap

> API (Idempotency-Key) → Redis (dedup, prefs, limits) → Kafka → `202`. Topics per `channel × priority` keep OTP isolated; per-channel workers call providers within rate limits. Failure → backoff, retry topics, DLQ, fallback. Status in Cassandra; delivered/opened from callbacks. Scheduler + batched fan-out for campaigns. Kafka for ~100K/sec + replay (SQS at ~1K/sec).

## Checklist

- [ ] I can draw the HLD with channel-wise Kafka topics + workers in 5 min
- [ ] I can explain retries with backoff, retry topics and a DLQ
- [ ] I can explain idempotency + dedup stopping duplicates
- [ ] I can explain OTP vs marketing priority isolation
- [ ] I can say where preferences, quiet hours and rate limits are checked
- [ ] I can explain scheduling and bulk campaign fan-out
- [ ] I can say 3 trade-offs from the decision table without looking
