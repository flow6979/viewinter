---
title: Design a Rate Limiter
order: 2
tier: 1
time: 20
patterns: [Rate limiting, Atomic counters, Distributed state]
topics: [11-rate-limiting, 05-caching, 06-cap-consistency, 04-sharding-consistent-hashing, 20-reliability-observability, 19-api-design]
askedAt: [Google, Amazon, Stripe, Microsoft, Uber, Razorpay]
---

# Design a Rate Limiter

**In one line:** cap how many requests a client (user, IP, API key) can send in a time window; over the limit → `429 Too Many Requests`. Core challenge: **keeping one counter fast and correct across many servers**, without slowing requests.

**What the interviewer checks in this question:** algorithm trade-offs, race conditions (atomicity), latency budget, fail-open vs fail-closed.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Client or server-side? Where?" | Server-side, API gateway | Gateway middleware |
| "Limit on what? User, IP, API key, endpoint?" | User/API key + endpoint; IP if unauth | Key = `rule_id:client_id` |
| "Bursts? (10 in 1 sec, avg 100/min)" | Yes, small | Token bucket |
| "How strict?" | Slight inaccuracy is fine | Eventual sync / local cache possible |
| "Scale?" | 1M requests/sec, 100M users | Redis cluster sharded by key |
| "Multi-region?" | Yes, 3 regions | Per-region limits or async sync |
| "Limiter down → block or allow?" | Usually allow | Fail-open by default |

> **Say:** "A distributed limiter at the gateway: token bucket, state in Redis, rules in Postgres (cached by gateways). Budget ~1–2ms per request."

## Step 2: Requirements

**Functional**
1. Admins create rules per user / IP / API key / endpoint ("100 req/min per user on /search"), without a deploy
2. Over the limit → `429` + `Retry-After`
3. Clients see remaining quota in headers

**Out of scope:** L3/L4 DDoS (CDN/WAF), billing quotas, usage dashboard.

**Non-functional — in priority order.** The order here is the whole design, because a limiter sits on every request:
1. **Latency.** The check runs before every single API call, so its p99 < 2 ms — any slower and you've just added that tax to the entire product's latency. This is why the check must be one round trip, not a multi-step read-modify-write.
2. **Availability.** The API must keep serving (99.99%) even when the limiter is down. A rate limiter must never become the thing that takes the whole API offline — which is what forces the fail-open stance below.
3. **Accuracy.** Per-key counting must be atomic (no two servers both "spending" the last token), but ~1–5% over the limit is acceptable for multi-region and hot keys — perfect global accuracy would cost cross-region round trips we can't afford.
4. **Scale.** 1M QPS, ~300M keys, tiny state per key — large enough that the counter can't live in one process and must be a sharded in-memory store.

**CAP choice:** AP. On a Redis or network partition we allow the request (fail-open) and give up a little exactness, because blocking real users to enforce a limit is the worse failure. The one exception is login/OTP, where we fail-closed — there, letting brute-force through is worse than a brief outage.

## Step 3: Estimation (only what changes the design)

Each number here exists to settle one design question.

- **Op volume forces sharding.** 1M req/sec means **1M Redis ops/sec**, because each check is one Lua call. A single Redis node does ~100K ops/sec, so we need **~10–20 shards** — the counter can't be one node, and we shard by key so each client stays on one shard.
- **State size says this is cheap to hold in memory.** 100M users × ~3 rules ≈ 300M keys, each just 2 fields (~50 bytes) ≈ **~15 GB**. That fits comfortably in a Redis cluster, so memory is not the constraint — throughput and latency are. Good to say: we're not storage-bound, we're round-trip-bound.
- **Latency sets the topology.** Gateway → Redis in the same AZ is ~0.5 ms, which fits the < 2 ms budget *only if* it's a single round trip. That's the hard constraint that rules out any algorithm needing multiple reads or a lock — hence one atomic Lua script.

> **Say:** "It's round-trip-bound, not storage-bound: one atomic Lua call per check, ~15 shards by key at 1M QPS. The 15 GB of state is trivial."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Rule | id, match (endpoint, method, client tier), key_type (user/ip/api_key), capacity, refill_rate, window |
| Bucket state (Redis) | key `rl:{rule_id}:{client_id}`, fields `tokens`, `last_refill_ts` |
| Client identity | user_id / api_key / IP (from gateway auth) |

```mermaid
erDiagram
  RULE ||--o{ BUCKET_STATE : governs
  CLIENT ||--o{ BUCKET_STATE : maps
```

## Step 5: APIs

The limiter is internal; the client only sees headers.

```http
# Response to the client
HTTP/1.1 429 Too Many Requests
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1760000060
Retry-After: 12

# Internal (gateway → limiter library / sidecar)
POST /check  {ruleKey, clientId, cost: 1}  → {allowed, remaining, resetAt}

# Admin
PUT  /rules/{ruleId}  {endpoint, keyType, capacity, refillPerSec}
```

> **Say:** "Send `Retry-After` with 429 so clients back off and we avoid a retry storm."

## Step 6: High-level design — start naive, then let the requirements break it

Build the simplest limiter that works, then let each requirement break it. That keeps the design honest about why shared state and a rules DB are even needed.

**v1 — the strawman.** A single API gateway with in-memory token buckets and rules hard-coded in a config file. At one gateway this actually enforces limits correctly — and that's worth saying, because it names exactly what we lose when we scale. Now break it:

1. **1M QPS needs many gateways, and in-memory state multiplies the limit.** Run N gateways and each keeps its own bucket, so a "100/min" rule effectively becomes N × 100/min — the limit is meaningless. → Move the counter to **shared state in a Redis Cluster**, keyed by `rl:{rule}:{client}`, so every gateway decrements the *same* bucket.
2. **The shared counter must stay correct under concurrency.** Two gateways reading the same bucket at once can both think a token is free. → Do refill + check + decrement in **one Lua script**; Redis is single-threaded, so the whole thing is atomic in a single round trip (which also respects the < 2 ms budget).
3. **"Change rules without a deploy" breaks the config file.** Editing a file and redeploying to change a limit is too slow. → Put rules in **Postgres** behind an admin API, and have each gateway **poll every 30s** into a local cache — so rule changes propagate without a deploy and the check path still makes zero extra calls.
4. **A bad rule can silently 429 real users.** → Emit every decision (allow/429 + rule id) to **metrics**, so a wrong rule or a spike is visible immediately.

```mermaid
flowchart LR
  C["Clients"] --> LB["Load Balancer"]
  LB --> G["API Gateway with rate limit middleware"]
  G -- "Lua script check" --> RC[("Redis Cluster sharded by key")]
  G -- "allowed" --> S["Backend services"]
  G -- "rejected 429" --> C
  AD["Rules admin API"] --> RDB[("Rules DB Postgres")]
  G -- "poll every 30s" --> RDB
  G -- "metrics" --> M["Metrics and alerts"]
```

The structural choice to defend: the limiter lives as **gateway middleware**, not a per-service library or a client check. One enforcement point means bad traffic is stopped before it reaches any backend, and the rule logic can't drift between services or be bypassed by an untrusted client.

**Walk one request through it:**
1. **Rules load (background).** The admin API writes a rule change to Postgres; each gateway polls every 30s and refreshes its local cache. This is deliberately off the check path — a request never waits on Postgres.
2. **Allowed.** Client → LB → API Gateway. The gateway matches the rule from its local cache, then runs the one Lua script (refill + check + decrement) atomically against the Redis Cluster key `rl:{rule}:{client}`. Tokens remain → it forwards to the backend and returns the remaining quota in the response headers. That's the whole hot path: one in-memory rule match plus one Redis round trip.
3. **Rejected.** If the script returns `allowed=false`, the gateway returns `429 + Retry-After` itself and the backend is never touched — which is the point of enforcing at the edge.
4. **Observability.** Every decision (allow or 429, with the rule id) is emitted to metrics, so a mis-configured rule or an attack shows up on a dashboard right away.

**What lives where, and why:**
- **Redis Cluster** — per-key bucket state (`tokens`, `last_refill_ts`), sharded by key. It's here because the state is hot, tiny, and read-modified on every request, and Redis gives atomic (single-threaded Lua) updates in sub-millisecond time. No durability needed — a restart just means limits run loose for a few seconds.
- **Rules DB (Postgres)** — the source of truth for rules (capacity, refill rate, scope). Relational and audited because rules are few, change rarely, and we want a change history; none of that needs Redis-level speed.
- **Gateway local cache** — a copy of the rules refreshed by the 30s poll. It exists purely to keep the check path to a single round trip instead of two (rule lookup + counter).
- **Metrics/alerts** — 429 counts and a per-rule breakdown, the early-warning system for a bad rule.

## Step 7: Main flow: checking one request

```mermaid
sequenceDiagram
  participant C as Client
  participant G as API Gateway
  participant RC as Redis
  participant S as Backend
  C->>G: GET /search with api key
  G->>G: match rule from local cache, search 100 per min
  G->>RC: EVALSHA token_bucket key rl search u42, now, cost 1
  RC->>RC: refill tokens since last_ts, if tokens ge 1 then decrement
  RC-->>G: allowed true, remaining 37
  G->>S: forward request
  S-->>G: 200
  G-->>C: 200 with X-RateLimit-Remaining 37
  Note over G,RC: if tokens run out, Redis returns allowed false
  G-->>C: 429 with Retry-After
```

## Step 8: Data model & DB choice — pick the store from the access pattern

There are two completely different data shapes here, and that split is the whole answer:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Bucket state (`tokens`, `last_refill`) | read-modify-write on **every request**, 1M/sec, sub-ms, atomic | **Redis Cluster** (HASH + TTL) | in-memory speed, single-threaded atomic Lua, native expiry for idle keys |
| Rules (capacity, refill, scope) | read rarely (30s poll), changed by admins, audited | **Postgres** | relational, small, needs a change history; speed is irrelevant here |

```text
Redis HASH  rl:{rule_id}:{client_id}
  tokens          = 37.5
  last_refill_ms  = 1760000048123
  EXPIRE          = 2 x window   (inactive keys clean themselves up)

Rules table (Postgres)
  rules(id PK, endpoint, method, key_type, tier, capacity, refill_per_sec, enabled, updated_at)
```

**Why not one database for both?** Because the two have opposite requirements. Bucket state is written on *every* request — 1M atomic updates/sec with a sub-millisecond latency budget and no durability requirement, which is exactly what in-memory Redis is for and exactly what a durable disk-backed DB is terrible at (a disk write per request would blow the latency budget instantly). Rules are the mirror image: a handful of rows, read from a local cache every 30s, changed occasionally by a human, where you *do* want relational structure and an audit trail and you *don't* care about latency. Forcing both into one store would mean either paying disk latency on the hot path or giving up durability and audit on the rules — so each goes to the store that matches its access shape.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Which algorithm? (always show the comparison)

**NFR:** allow bursts, small state (300M keys), one round trip.

| Algorithm | How | Plus | Minus |
|---|---|---|---|
| **Fixed window counter** | `INCR key:minute` | Simplest, 1 counter | 2x burst at boundary (59th + 0th sec) |
| **Sliding window log** | Timestamps in a sorted set | Exact | Memory heavy |
| **Sliding window counter** | Weighted current + previous window | Low memory, almost exact | Approximate |
| **Token bucket (chosen)** | Tokens refill, each request uses 1 | Bursts, smooth avg, 2 fields | 2 params to tune |
| **Leaky bucket** | Drain a queue at a fixed rate | Perfectly smooth output | Requests wait during bursts |

> **Say:** "Token bucket: bursts allowed, average under control, state is just 2 numbers. Stripe and AWS API Gateway use it too."

**Trade-off:** tune capacity + refill rate ↔ burst + smooth average in 2 fields.

### 9.2 Race condition: atomicity with Redis + Lua

**NFR:** per-key accuracy, check p99 < 2 ms.

- Problem: two gateways read `tokens = 1` at once → both allow.
- Fix: refill + check + decrement in **one Lua script**; Redis is single-threaded → atomic.
- Script logic:
  1. `tokens, last = HMGET key`
  2. `tokens = min(capacity, tokens + (now - last) * rate)`
  3. `tokens >= cost` → decrement, `allowed = 1`
  4. `HSET` + `PEXPIRE`, return `allowed, tokens`
- Take `now` from Redis `TIME`, not gateway clocks (clock skew).
- `MULTI/WATCH` also works but retries under contention; Lua is better.

**Trade-off:** business logic in a Redis script (mind deploys/versioning) ↔ atomic check in one round trip.

### 9.3 Distributed consistency and scale

**NFR:** 1M QPS and multi-region without adding latency.

- **Sharding:** consistent hashing on `rl:{rule}:{client}`; one client = one shard, no cross-shard coordination.
- **Hot key:** big client (1 lakh req/sec) → hot shard. Fix: **local token bucket** at the gateway, taking batches of 100 tokens from the central one. Slight inaccuracy, 100x less Redis load.
- **Multi-region:** Redis per region. Split the global limit (US 50%, EU 30%, India 20%), or count locally + async sync every 1 sec (slight over-limit, say so). No sync cross-region check: 100ms+ per request.

**Trade-off:** ~1–5% over the limit ↔ 100x less Redis load, no cross-region calls.

### 9.4 What if the limiter itself fails? Fail-open vs fail-closed

**NFR:** 99.99% API availability; the limiter must not be a SPOF.

- **Fail-open (default):** Redis timeout (> 5ms) → allow. Backend keeps its own protection (load shedding, circuit breaker).
- **Fail-closed:** `/login`, OTP, payment; stopping brute force matters more.
- **Strict timeout + circuit breaker**; breaker open → per-gateway approximate local limiter.

**Trade-off:** abuse window during an outage ↔ the API never goes fully down.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **API Gateway middleware** | One enforcement point, bad traffic stops early | **Per-service library:** duplicated, drifts. **Client-side:** untrusted. Sacrifice: critical path dependency |
| **Token bucket** | Burst + smooth average, 2 fields | **Fixed window:** 2x burst at boundary. **Sliding log:** stores every request. Sacrifice: 2 params to tune |
| **Redis Cluster + Lua** | 1M checks/sec, sub-ms, atomic | **Postgres:** disk write per request. **Local memory:** N x limit. Sacrifice: ~10–20 shards, reset on restart |
| **Rules in Postgres, poll + cache** | Change without deploy, no extra call | **Hardcoded:** deploy per change. **Push config service:** extra service. Sacrifice: ~30 sec delay |
| **Fail-open, fail-closed for auth** | Availability; security endpoints safe | **Always fail-closed:** Redis blip = API down. Sacrifice: abuse window |
| **Per-region limits** | No cross-region latency | **Global sync counter:** 100ms+ per request. Sacrifice: approximate global limit |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle |
|---|---|---|
| Redis shard down | Its keys cannot be checked | Replica failover (Sentinel/Cluster); fail-open + local limiter meanwhile |
| Redis slow | Every API slows | 5ms timeout + circuit breaker |
| Hot client key | One shard overloaded | Local token batching, or split into sub-keys |
| Rules DB down | No new rule changes | Last known rules in memory |
| Wrong rule deployed | Genuine users get 429 | Shadow mode first; alert on 429 rate |
| Instant retry on 429 | Retry storm | `Retry-After` + exponential backoff with jitter in SDK |

## Step 12: How to make it better (say this yourself at the end)

- **Shadow mode** for new rules: log only first, then enforce
- **Tiered limits:** free / pro / enterprise capacity, updated right away on plan change
- **Adaptive limiting:** backend latency rises → tighten limits (load shedding)
- **Cost-based limits:** heavy endpoint (export, search) = 10 tokens
- **Abuse detection:** block IPs that keep hitting 429 at the WAF

## Step 13: Likely follow-up questions

- "Fixed window boundary problem?" → 100 at 0:59 + 100 at 1:00 = 200 in 2 sec; fix with sliding window / token bucket
- "INCR + EXPIRE instead of Lua?" → fine for fixed window; token bucket is read-compute-write, must be atomic
- "Local memory instead of Redis?" → N gateways = N x limit; sticky routing helps a bit, breaks when scaling
- "Clock skew?" → timestamp from Redis `TIME`
- "Distributed DoS?" → also need IP reputation + L3/L4 protection at CDN/WAF
- "Exact limit?" → central Redis + Lua, no local batching; accept latency + hot key cost
- **Senior signal:** the limiter is on every request's critical path: slow Redis → the whole API's p99 suffers. Hence 5 ms timeout, circuit breaker, local fallback, Redis latency alert from day one.

## 2-minute recap

> The limiter is gateway middleware, so bad traffic dies at the edge. It uses a token bucket (`tokens`, `last_refill`) because that allows bursts while holding the average down, in just two fields. State lives in a Redis Cluster keyed by `rl:{rule}:{client}`, and refill + check + decrement run in one atomic Lua script (time taken from Redis `TIME` to dodge clock skew) — one round trip, which is what keeps the check under 2 ms. Rules sit in Postgres and gateways poll them every 30s into a local cache, so changes ship without a deploy. Over the limit → 429 + `Retry-After` so clients back off. If Redis is down we fail-open with a local fallback (availability wins), except login/OTP which fail-closed (security wins). Multi-region uses per-region quotas to avoid cross-region latency, and hot clients are handled by batching tokens locally — both trade ~1–5% exactness for far less Redis load.

## Checklist

- [ ] I can ask the clarifying questions (where to put it, which key, burst, fail behavior)
- [ ] I can compare the 5 algorithms and justify choosing the token bucket
- [ ] I can tell the token bucket Lua logic step by step
- [ ] I can explain why the race condition happens and how Lua fixes it
- [ ] I can tell when to use fail-open vs fail-closed
- [ ] I can explain 429, `Retry-After` and the rate limit headers
- [ ] I can tell the approach for multi-region and hot keys
- [ ] I can say 3 trade-offs from the decision table without notes
