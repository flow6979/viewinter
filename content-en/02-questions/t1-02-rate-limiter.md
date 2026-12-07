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

**Non-functional — in priority order** (the limiter sits on every request):
1. **Latency** — check runs before every API call → p99 < 2 ms, else it's a tax on the whole product → one round trip, not a multi-step read-modify-write.
2. **Availability** — API keeps serving (99.99%) even when the limiter is down → forces fail-open.
3. **Accuracy** — per-key counting atomic (no two servers spending the last token), but ~1–5% over-limit OK for multi-region + hot keys (perfect global accuracy = cross-region round trips we can't afford).
4. **Scale** — 1M QPS, ~300M keys, tiny state → counter can't live in one process → sharded in-memory store.

**CAP:** AP. On a Redis/network partition, allow (fail-open) and give up a little exactness — blocking real users is the worse failure. Exception: login/OTP fail-closed (letting brute-force through beats a brief outage).

## Step 3: Estimation (only what changes the design)

Each number → the decision it forces:

- **1M Redis ops/sec** (one Lua call per check); one node does ~100K ops/sec → **~10–20 shards**, sharded by key so each client stays on one shard.
- **~15 GB state** (300M keys × 2 fields × ~50 B) → fits a Redis cluster easily → not storage-bound, round-trip-bound.
- **~0.5 ms** gateway → Redis (same AZ) fits the < 2 ms budget *only if* one round trip → rules out any algorithm needing multiple reads or a lock → one atomic Lua script.

> **Say:** "It's round-trip-bound, not storage-bound: one atomic Lua call per check, ~15 shards by key at 1M QPS. The 15 GB of state is trivial."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Rule | id, match (endpoint, method, client tier), key_type (user/ip/api_key), capacity, refill_rate, window |
| Bucket state (Redis) | key `rl:{rule_id}:{client_id}`, fields `tokens`, `last_refill_ts` |
| Client identity | user_id / api_key / IP (from gateway auth) |

```mermaid
erDiagram
  RULE {
    string id PK
    string key_type
    int capacity
  }
  CLIENT {
    string id PK
    string type
  }
  BUCKET_STATE {
    string key PK
    string rule_id FK
    string client_id FK
    int tokens
  }
  RULE ||--o{ BUCKET_STATE : "governs (rule_id)"
  CLIENT ||--o{ BUCKET_STATE : "maps (client_id)"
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

Build the simplest limiter, then let each requirement break it:

**v1 — strawman.** One API gateway, in-memory token buckets, rules hard-coded in a config file. At one gateway this enforces correctly — which names exactly what we lose at scale. Now break it:

1. **1M QPS needs many gateways**, and in-memory state multiplies the limit (N gateways → N × 100/min) → **shared state in Redis Cluster**, keyed `rl:{rule}:{client}`, so every gateway decrements the *same* bucket.
2. **Concurrency** — two gateways both see a free token → refill + check + decrement in **one Lua script**; Redis is single-threaded → atomic in one round trip (fits the < 2 ms budget).
3. **"Change rules without a deploy"** breaks the config file → rules in **Postgres** behind an admin API, each gateway **polls every 30s** into a local cache — propagates without a deploy, zero extra calls on the check path.
4. **A bad rule silently 429s real users** → emit every decision (allow/429 + rule id) to **metrics**.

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

Structural choice to defend: the limiter is **gateway middleware**, not a per-service library or client check — one enforcement point stops bad traffic before any backend, and rule logic can't drift or be bypassed by an untrusted client.

**Flow:** Admin API writes rules to Postgres; each gateway polls every 30s into its local cache (off the check path). On a request: gateway matches the rule from local cache → runs the one Lua script (refill + check + decrement) atomically against Redis key `rl:{rule}:{client}`. Tokens remain → forward to backend, return remaining quota in headers (whole hot path = one in-memory match + one Redis round trip). `allowed=false` → gateway returns `429 + Retry-After`, backend untouched. Every decision (with rule id) → metrics.

**What lives where:** **Redis Cluster** = per-key bucket state (`tokens`, `last_refill_ts`), sharded by key — hot, tiny, read-modified per request, atomic single-threaded Lua, no durability (restart = limits loose for seconds); **Rules DB (Postgres)** = rules source of truth (capacity, refill, scope) — relational + audited, few rows, rare changes, speed irrelevant; **Gateway local cache** = rules copy from the 30s poll — keeps the check to one round trip; **Metrics/alerts** = 429 counts + per-rule breakdown, early-warning for a bad rule.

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

Two opposite data shapes, and that split is the whole answer:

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

**Why not one DB for both?** Opposite requirements. Bucket state = 1M atomic updates/sec, sub-ms, no durability — in-memory Redis's job, a disk-backed DB's nightmare (a disk write per request blows the budget). Rules = a handful of rows, read from cache every 30s, human-edited, where you *do* want relational structure + audit and *don't* care about latency. One store would mean either disk latency on the hot path or no durability/audit on rules — so each goes to the store matching its shape.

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
