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

**In one line:** many internal services (orders, payments, marketing) call one API, and it delivers a message to the user over push, SMS, email or in-app — respecting the user's preferences and rate limits. The whole interview comes down to three promises: **a notification is never lost, never sent twice, and one slow provider never slows everything else down.**

**What the interviewer is really testing:** can you turn a naive "just send it" feature into an async, isolated, reliable pipeline — a durable queue, per-channel isolation, retries with a DLQ, idempotency, OTP-before-marketing priority, and graceful behaviour when a provider fails.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Notification system" is deceptively broad, so spend the first few minutes shrinking it to something concrete. Each answer below changes the architecture, so ask before you draw:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Which channels — push, SMS, email, in-app?" | All four | A separate worker pool per channel (each has a different provider and speed) |
| "Both transactional (OTP, order) and marketing?" | Yes | Priority lanes — OTP must never queue behind a marketing blast |
| "What scale?" | ~100M/day, up to 10M at once for a campaign | The campaign spike, not the average, forces a queue |
| "Delivery guarantee? Are duplicates OK?" | At-least-once, but the user must not see duplicates | Idempotency key + dedup |
| "Preferences, opt-out, quiet hours?" | Yes | A preference check inside the pipeline, before sending |
| "Scheduled / future sends?" | Yes, "tomorrow at 9am" | A scheduler component |

> **Say it:** "I'll build an async pipeline — API to a durable queue to per-channel workers to the providers (APNs, FCM, Twilio, SES) — with transactional and marketing on separate priority lanes."

## Step 2: Requirements

**Functional**
1. An internal service can send to one user or to a segment (a campaign), either now or scheduled for later.
2. A user receives the message on push (iOS/Android), SMS, email or in-app.
3. A user can set preferences (opt-out, allowed channels, quiet hours); the system honours those and its own rate limits.
4. The caller can see delivery status (sent, delivered, opened).

**Out of scope:** the template-editor UI, A/B testing, and provider internals (treat APNs/Twilio as black boxes).

**Non-functional — in priority order.** This order is the backbone of every later decision, so state it deliberately:
1. **Reliability above all.** Once we accept a notification, we must never silently lose it. That means a durable queue and at-least-once delivery — we'd rather risk a rare duplicate than a miss.
2. **Transactional latency.** An OTP must reach the user in a few seconds (p99 < 5s) *even while a 10M campaign is running*. This is why OTP and marketing can't share a lane.
3. **No duplicates.** At-least-once + retries means the same message can fire twice; the user must still see it once ("effectively once").
4. **Scale with isolation.** 100M/day with ~17K/sec campaign spikes, and one provider's outage must not take down the other channels.

**CAP stance:** we choose availability — accept and queue even if a provider or Redis is momentarily down. Slightly stale preferences are acceptable; dedup is best-effort and backed up by the provider's own idempotency.

## Step 3: Estimation — only the numbers that change the design

Don't estimate for its own sake. Compute a number only until it forces a decision, then move on.

- **The average is a trap; the spike is the real story.** 100M/day is only **~1.2K/sec on average** — a single beefy box could nearly handle that. But a marketing campaign of **10M in 10 minutes is ~17K/sec**. *That* spike is what kills a synchronous design: you cannot make 17K provider calls per second inline, so you need a **durable queue to absorb the burst** and workers that drain it at the providers' pace.
- **The provider is the bottleneck, not your servers.** An SMS gateway accepts ~1K/sec; push (APNs/FCM) is far higher. So **throughput is set by the provider**, and each worker pool throttles to its provider's limit. Worth saying out loud: a 10M-SMS campaign at 1K/sec takes **~3 hours** — so the caller needs an ETA, not a "done".
- **Status is write-heavy.** Each send produces queued → sent → delivered → opened — roughly **3× the send volume (~300M events/day, ~50K/sec at peak)**. These are append-only, time-ordered, and rarely queried ad-hoc — a shape that points at Cassandra, not Postgres.
- **Put together:** ~17K/sec × ~2 channels + 3× status ≈ **~100K messages/sec at peak**, and we want replay after a bad template push → that combination says Kafka.

> **Say it:** "The bottleneck is the providers, not my servers — so I buffer in Kafka, drain with per-channel workers, and rate-limit per provider."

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

> **Say it:** "The API returns `202 Accepted`, not `200 OK` — sending is asynchronous, so the caller never waits on a provider."

## Step 6: High-level design — start naive, then let the requirements break it

The clearest way to design this live is to build the simplest thing that works, then let each requirement knock it over. That shows the interviewer you reach for complexity only when a real number demands it.

**v1 — the strawman.** The API writes each notification to a Postgres table; a cron worker polls the table and calls the providers. This genuinely works up to ~1K/sec, and saying so is a plus — you don't over-engineer. Now break it, one requirement at a time:

1. **The campaign spike breaks the cron.** Polling a table and calling providers inline can't absorb a 17× burst. → Put a **durable queue (Kafka)** between the API and the workers. The API now just validates and enqueues, returns `202`, and the burst sits safely in the log instead of melting the senders.
2. **A slow SMS provider stalls the OTPs.** With one shared queue, OTPs wait behind a stuck marketing blast — classic head-of-line blocking. → Split into **a topic per channel × priority**, each drained by its **own worker pool**. An SMS outage can no longer delay push OTPs, and the OTP lane gets dedicated, always-on workers.
3. **Duplicates and spam.** At-least-once + retries means a message can fire twice, and marketing can hammer a user. → At the API edge, check **idempotency, dedup, preferences and rate limits in Redis** — sub-millisecond, and it keeps hot counters off Postgres.
4. **50K status writes/sec would crush Postgres.** → Write delivery status and the in-app inbox to **Cassandra** (write-optimised, time-ordered, TTL).

That reasoning produces this architecture:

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

**Walk one request through it:**
1. **Accept.** An internal service (or the Scheduler, for a timed send) calls the Notification API. The API validates, checks the user's preference and rate limit in Redis, sets a dedup key, picks the topic from `channel × priority`, publishes to Kafka, and immediately returns `202`. The caller is done in milliseconds and never sees the provider.
2. **Drain per channel.** Each worker pool consumes only its own topics. Because the pools are separate, a Twilio outage backs up only the SMS topic — push, email and in-app keep flowing.
3. **Deliver.** A worker renders the template, fetches the device tokens, and calls the provider; the in-app worker instead writes the message straight into the Cassandra inbox. A hard failure after retries is parked on the DLQ topic rather than blocking the lane.
4. **Track (async).** Providers call back later with delivery receipts; the Tracking Service records `delivered` / `bounced` / `opened` into Cassandra, off the hot path.

**What lives where, and why:**
- **Redis** — preference cache, dedup keys, and rate-limit counters. These are tiny, read on every single send, and need sub-millisecond latency with automatic expiry; that's exactly Redis, and it keeps these hot rows off Postgres.
- **Kafka** — the buffer that absorbs spikes and the replay log. It feeds two independent status consumers (Cassandra writer + analytics) and lets us re-process after a buggy template. (*Honest note:* at only ~1K/sec with no campaigns, SQS would be simpler — Kafka earns its place because of the 100K/sec spike, multiple consumers, and replay.)
- **Cassandra** — the per-user inbox and the delivery-status log: ~50K append-only writes/sec, time-ordered, with a 90-day TTL.
- **Postgres** — templates, preferences, device tokens: small, relational, read-heavy config data where correctness matters more than write throughput.
- **DLQ topic** — poison messages (e.g. during an SMS outage) set aside for alerting, inspection, and replay after a fix.

## Step 7: Main flow — an "order delivered" notification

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

## Step 8: Data model & DB choice — pick the store from the access pattern

Don't start from "which database do I like". List the access patterns first, and the right store falls out of each one:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Templates, preferences, device tokens | small, relational, read-heavy, changes rarely | **Postgres + Redis cache** | tiny data where consistency and joins help; cache the hot reads so sends stay fast |
| In-app inbox | one write per notification, read newest-first per user | **Cassandra** (PK `user_id`, CK `created_at DESC`) | wide partition per user, naturally time-ordered reads, no joins needed |
| Delivery status events | ~50K appends/sec, read by `notification_id`, expire after 90 days | **Cassandra** (PK `notification_id`, CK `ts`) + TTL | append-heavy, TTL is built in, we never need ad-hoc queries on it |
| Dedup keys, rate-limit counters | millions of tiny keys, sub-ms, short-lived | **Redis** with TTL | in-memory speed and native expiry |

```sql
-- Postgres: low write volume, relational config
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

**Why not just one Postgres for everything?** The status and inbox tables take 300M+ writes a day. On Postgres you'd be sharding and fighting write amplification within weeks — and you don't need joins or ad-hoc queries on that data. Cassandra gives linear write scaling and free TTL, so it's the right home for the firehose. Postgres stays for the small relational config, where its guarantees actually pay off. Redis sits in front of the preference/counter reads because those happen on *every* send and must be sub-millisecond.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Retries, backoff and the DLQ
**Requirement it serves:** reliability, and one provider's outage not stopping the rest.
A provider will return 5xx or time out. Retry immediately and you just hammer a struggling service, so back off: **exponential backoff with jitter** (1s, 2s, 4s, 8s…), capped at ~5 attempts. Kafka has no per-message delay, so implement the wait with **retry topics** (`sms.retry.1m`, `sms.retry.10m`) — the main topic keeps flowing while a failed message ages in a side topic. After the last attempt the message goes to a **DLQ** with an alert and a dashboard, to be replayed after the fix. A 4xx (invalid token/number) is not retried — mark the token inactive instead. And when a provider is down entirely, a **circuit breaker** trips and we fail over to a secondary vendor (e.g. Gupshup/MSG91) through a common adapter interface.
*Trade-off:* extra topics to run, and ordering is not preserved across retries.

### 9.2 Idempotency and dedup
**Requirement it serves:** "effectively once" despite at-least-once delivery.
Two layers. At the **API edge**, the caller's `Idempotency-Key` (e.g. `order-123-delivered`) goes into Redis as `SET NX EX 24h`; a duplicate request returns the same `notificationId` instead of enqueuing again. At the **worker**, check `sent:{notificationId}:{channel}` before calling the provider and set it after — closing the window where a worker crashes after sending but before committing. To cover the tiny remaining gap, also pass the **provider's own idempotency key** so the provider de-dupes too.
*Trade-off:* if Redis is down, dedup weakens — for transactional messages we accept a rare duplicate rather than a miss.

### 9.3 Priority and rate limits
**Requirement it serves:** OTP p99 < 5s, even mid-campaign.
```mermaid
flowchart LR
  A["Notification API"] --> H[["push.high - OTP, payment"]]
  A --> M[["push.medium - order updates"]]
  A --> L[["push.low - marketing"]]
  H --> W1["Dedicated workers, always on"]
  M --> W2["Shared workers"]
  L --> W3["Throttled workers"]
```
Separate topics and consumer groups per priority, with **reserved, always-on workers for the OTP lane** so it's never starved. A **per-user limit** (e.g. 3 promos/day, 1/hour via a Redis sliding window) stops spam — with no limit on transactional messages. A **per-provider token bucket** keeps us under the vendor's rate (SMS ≤ 1K/sec). And **quiet hours** (hold promos 10pm–8am) route to the scheduled queue.
*Trade-off:* reserved OTP workers sit idle at off-peak (cost) in exchange for a latency guarantee.

### 9.4 Templates, scheduling and bulk fan-out
**Requirement it serves:** a 10M campaign in ~10 min (~17K/sec) without touching OTPs.
Templates are **versioned and per-locale**; the worker fills `{{name}}` at send time, so copy changes ship without a deploy. Scheduling uses a `send_at` index that a scheduler sweeps every minute (at large scale, minute-bucketed partitions). A bulk send of 10M isn't 10M API calls — it's expanded in stages: one campaign request → **1K-row batches**, each batch one Kafka message → fan-out workers expand each into individual sends.
*Trade-off:* minute granularity means `sendAt` is accurate to about ±1 minute.

### 9.5 Delivery tracking
**Requirement it serves:** visible status, eventually (a few seconds late is fine).
The lifecycle is `QUEUED → SENT` (set by the worker), `DELIVERED`/`BOUNCED` (provider webhook), `OPENED`/`CLICKED` (tracking pixel or app event). Events flow through Kafka into Cassandra and a warehouse for the campaign dashboard. A bounce or spam complaint must be added to a **suppress list** immediately — otherwise the SES reputation drops and the whole account gets throttled.
*Trade-off:* `OPENED` is approximate, since many mail clients block tracking pixels.

## Step 10: Decision table (what we chose, why, and what we rejected)

| Decision | Why we chose it | What we rejected, and the cost |
|---|---|---|
| **Async API (202) + queue** | Caller stays fast; spikes are buffered | **Sync send:** a slow Twilio would slow the Order Service. *Cost:* status needs a poll/webhook |
| **Topic per channel + priority** | Outage isolation; OTP never behind marketing | **One shared queue:** head-of-line blocking, OTP 20 min late. *Cost:* more topics + pools |
| **Kafka** over SQS/RabbitMQ | ~100K msgs/sec, 2 status consumers, replay | **SQS:** built-in retry/DLQ, better at ~1K/sec. **RabbitMQ:** no replay. *Cost:* we build retry topics ourselves |
| **Retry topics + backoff + DLQ** | Main flow never blocks; poison is isolated | **Inline infinite retry:** stalls the partition. *Cost:* ordering lost across retries |
| **Idempotency key + Redis dedup** | No user-visible duplicates despite at-least-once | **Kafka exactly-once:** a third-party call can't join the transaction. *Cost:* Redis dependency, small window |
| **Cassandra** for logs/inbox | ~50K writes/sec, time-ordered, TTL | **Postgres:** sharding burden. *Cost:* no ad-hoc queries |
| **Provider adapter + fallback** | Switch when a vendor is down or pricey | **Single provider:** its outage = channel down. *Cost:* maintain two vendors |

## Step 11: Failures & bottlenecks

| What fails | What happens | How we handle it |
|---|---|---|
| SMS provider down | SMS sends fail | Circuit breaker → fallback vendor; hold in retry topic |
| Worker crashes after send, before commit | Possible duplicate | `sent:` dedup key + the provider's idempotency key |
| Campaign spike (10M) | Queue lag grows | Kafka absorbs it; the low-priority topic is throttled |
| Invalid device tokens | Wasted provider calls | Mark inactive on 4xx; periodic cleanup job |
| Redis down | No dedup / rate limit | Transactional fails open (send anyway); marketing fails closed (hold) |
| Kafka broker down | Publish fails | RF 3 with `acks=all`; retry with the same idempotency key |

## Step 12: How to make it better (volunteer this at the end)

- **Smart fallback:** if an important push isn't delivered/opened within 5 min, escalate to SMS.
- **Send-time optimisation:** send promos when the user usually opens the app.
- **Digest:** collapse "10 likes" into "Rahul and 9 others liked this".
- **Cost control:** skip the SMS when push is enabled and reachable.
- **Multi-region** workers with region-local providers (Indian SMS gateways in India, DLT compliance).

## Step 13: Likely follow-up questions

- *"How do you stop duplicate notifications?"* → API idempotency key + worker-level dedup (9.2).
- *"A provider is down — then what?"* → backoff, retry topics, DLQ, and a fallback provider (9.1).
- *"Why won't OTPs be late during a marketing blast?"* → separate priority topics with dedicated OTP workers (9.3).
- *"The user opted out?"* → cached preference check before sending; OTPs can't be opted out of.
- *"Is ordering preserved?"* → if per-user ordering matters, key the Kafka partition by `userId`.
- *"Why Kafka and not SQS?"* → ~100K msgs/sec peak, two status consumers, and replay; at ~1K/sec I'd actually pick SQS.
- **Senior signal:** volunteer that the real bottleneck is the provider's rate limit (SMS ~1K/sec), not our servers — a 10M SMS campaign takes ~3 hours. So we rate-limit per provider with a token bucket, return a campaign ETA to the caller, and decide the Redis-outage fail-open/closed policy up front.

## 2-minute recap

> API (with an Idempotency-Key) checks dedup, prefs, quiet hours and limits in Redis, publishes to Kafka, and returns `202`. Kafka buffers ~100K msgs/sec and gives replay (at ~1K/sec you'd use SQS). Topics are split by `channel × priority`, so OTPs are isolated from marketing. Per-channel workers call providers within their rate limits. On failure: backoff, retry topics, DLQ, fallback provider. Status lands in Cassandra; delivered/opened come from provider callbacks. A scheduler plus batched fan-out drives campaigns.

## Checklist

- [ ] I can draw the HLD with channel-wise Kafka topics + workers in 5 min
- [ ] I can explain the flow of retries with backoff, retry topics and a DLQ
- [ ] I can tell how an idempotency key + dedup stop duplicates
- [ ] I can explain OTP vs marketing priority isolation
- [ ] I can tell where preferences, quiet hours and rate limits are checked
- [ ] I can explain scheduling and bulk campaign fan-out
- [ ] I can tell the delivery-tracking flow (sent, delivered, opened)
- [ ] I can say 3 trade-offs from the decision table without looking
