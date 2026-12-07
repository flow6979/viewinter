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

**Ek line me:** client (user, IP, API key) ek time window me kitni requests bhej sakta hai, uski limit; cross ho to `429 Too Many Requests`. Core challenge: **bahut saare servers ke beech ek counter fast aur sahi rakhna**, bina request slow kiye.

**Is question me interviewer kya check karta hai:** algorithm trade-offs, race condition (atomicity), latency budget, fail-open vs fail-closed.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Client ya server-side? Kahan?" | Server-side, API gateway | Gateway middleware |
| "Limit kis pe? User, IP, API key, endpoint?" | User/API key + endpoint; unauth pe IP | Key = `rule_id:client_id` |
| "Burst? (1 sec me 10, avg 100/min)" | Haan, thoda | Token bucket |
| "Kitna strict?" | Halki inaccuracy chalegi | Eventual sync / local cache possible |
| "Scale?" | 1M requests/sec, 100M users | Redis cluster sharded by key |
| "Multi-region?" | Haan, 3 regions | Per-region limits ya async sync |
| "Limiter down → roko ya jaane do?" | Usually jaane do | Fail-open default |

> **Bolo:** "Gateway pe distributed limiter: token bucket, state Redis, rules Postgres (gateway cache). Budget ~1–2ms per request."

## Step 2: Requirements

**Functional**
1. Admins per user / IP / API key / endpoint rules bana sakein ("100 req/min per user on /search"), bina deploy
2. Limit cross → `429` + `Retry-After`
3. Clients headers me remaining quota dekhein

**Out of scope:** L3/L4 DDoS (CDN/WAF), billing quotas, usage dashboard.

**Non-functional — priority order me** (limiter har request pe baithta hai):
1. **Latency** — check har API call se pehle chalta → p99 < 2 ms, warna wo poore product ki latency pe tax → ek round trip, multi-step read-modify-write nahi.
2. **Availability** — limiter down ho tab bhi API serve kare (99.99%) → fail-open force karta.
3. **Accuracy** — per-key counting atomic (do servers ek saath aakhri token na kharchein), par multi-region + hot keys pe ~1–5% over-limit chalega (perfect global accuracy = cross-region round trips jo afford nahi).
4. **Scale** — 1M QPS, ~300M keys, chhota state → counter ek process me nahi reh sakta → sharded in-memory store.

**CAP:** AP. Redis/network partition pe allow (fail-open) aur thoda exactness chhodo — real users ko rokna zyada bura failure. Exception: login/OTP fail-closed (brute-force aane dena chhoti outage se bura).

## Step 3: Estimation (sirf jo design badle)

Har number → jo decision wo force karta hai:

- **1M Redis ops/sec** (per check ek Lua call); ek node ~100K ops/sec → **~10–20 shards**, key pe sharded taaki har client ek shard pe rahe.
- **~15 GB state** (300M keys × 2 fields × ~50 B) → Redis cluster me aaram se → storage-bound nahi, round-trip-bound.
- **~0.5 ms** gateway → Redis (same AZ) < 2 ms budget me fit *tabhi jab* ek round trip → multiple reads ya lock maangne wale algorithm bahar → ek atomic Lua script.

> **Bolo:** "Ye round-trip-bound hai, storage-bound nahi: per check ek atomic Lua call, 1M QPS pe key se ~15 shards. 15 GB state mamooli hai."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Rule | id, match (endpoint, method, client tier), key_type (user/ip/api_key), capacity, refill_rate, window |
| Bucket state (Redis) | key `rl:{rule_id}:{client_id}`, fields `tokens`, `last_refill_ts` |
| Client identity | user_id / api_key / IP (gateway auth se) |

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

Limiter internal hai; client ko sirf headers dikhte hain.

```http
# Client ko response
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

> **Bolo:** "429 ke saath `Retry-After` do, taaki clients backoff karein aur retry storm na aaye."

## Step 6: High-level design — chhote se shuru karo, phir requirements use todein

Sabse simple limiter banao, phir har requirement se use todo:

**v1 — strawman.** Ek API gateway, in-memory token buckets, rules config file me hard-coded. Ek gateway pe ye sahi enforce karta — jo batata hai scale pe hum kya khote hain. Ab todo:

1. **1M QPS ko kai gateways chahiye**, aur in-memory state limit multiply karta (N gateways → N × 100/min) → **Redis Cluster me shared state**, `rl:{rule}:{client}` se keyed, taaki har gateway *same* bucket decrement kare.
2. **Concurrency** — do gateways dono token free samajhein → refill + check + decrement **ek Lua script** me; Redis single-threaded → ek round trip me atomic (< 2 ms budget me).
3. **"Bina deploy rules badlo"** config file ko todta → rules **Postgres** me admin API ke peeche, har gateway **30s me poll** karke local cache me — bina deploy propagate, check path pe zero extra call.
4. **Galat rule chupke real users ko 429 kar sakta** → har decision (allow/429 + rule id) **metrics** ko bhejo.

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

Defend karne layak structural choice: limiter **gateway middleware** hai, per-service library ya client check nahi — ek enforcement point bad traffic ko kisi bhi backend se pehle rok deta, aur rule logic drift ya untrusted client se bypass nahi hota.

**Flow:** Admin API rules Postgres me likhta; har gateway 30s me local cache me poll karta (check path se bahar). Request pe: gateway local cache se rule match karta → Redis key `rl:{rule}:{client}` pe wahi ek Lua script (refill + check + decrement) atomically chalata. Tokens bache → backend ko forward, headers me remaining quota (poora hot path = ek in-memory match + ek Redis round trip). `allowed=false` → gateway khud `429 + Retry-After` deta, backend chhua tak nahi. Har decision (rule id ke saath) → metrics.

**Kya kahan rehta hai:** **Redis Cluster** = per-key bucket state (`tokens`, `last_refill_ts`), key pe sharded — hot, chhota, har request pe read-modified, atomic single-threaded Lua, no durability (restart = kuch sec limit loose); **Rules DB (Postgres)** = rules source of truth (capacity, refill, scope) — relational + audited, kam rows, rarely change, speed bemaani; **Gateway local cache** = 30s poll se rules copy — check ko ek round trip pe rakhta; **Metrics/alerts** = 429 counts + rule-wise breakdown, galat rule ka early-warning.

## Step 7: Main flow: ek request check karna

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
  Note over G,RC: agar tokens khatam to Redis allowed false dega
  G-->>C: 429 with Retry-After
```

## Step 8: Data model & DB choice — store access pattern se chuno

Do ulti data shapes, aur yahi split poora jawab hai:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Bucket state (`tokens`, `last_refill`) | **har request** pe read-modify-write, 1M/sec, sub-ms, atomic | **Redis Cluster** (HASH + TTL) | in-memory speed, single-threaded atomic Lua, idle keys ke liye native expiry |
| Rules (capacity, refill, scope) | rarely read (30s poll), admins badlein, audited | **Postgres** | relational, chhota, change history chahiye; speed yahan bemaani |

```text
Redis HASH  rl:{rule_id}:{client_id}
  tokens          = 37.5
  last_refill_ms  = 1760000048123
  EXPIRE          = 2 x window   (inactive keys khud saaf)

Rules table (Postgres)
  rules(id PK, endpoint, method, key_type, tier, capacity, refill_per_sec, enabled, updated_at)
```

**Dono ke liye ek DB kyun nahi?** Requirements ulti hain. Bucket state = 1M atomic updates/sec, sub-ms, no durability — in-memory Redis ka kaam, disk-backed DB ke liye kharaab (per request disk write budget uda dega). Rules = muthhi bhar rows, har 30s cache se padhi, insaan kabhi-kabhi badle, jahan relational structure + audit *chahiye* aur latency ki *parwah nahi*. Ek store matlab ya hot path pe disk latency ya rules pe durability/audit chhodo — isliye har ek us store me jo uske shape se match kare.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Kaunsa algorithm? (comparison zaroor dikhao)

**NFR:** burst allow, chhota state (300M keys), ek round trip.

| Algorithm | Kaise | Plus | Minus |
|---|---|---|---|
| **Fixed window counter** | `INCR key:minute` | Simplest, 1 counter | Boundary pe 2x burst (59th + 0th sec) |
| **Sliding window log** | Timestamps sorted set me | Exact | Memory heavy |
| **Sliding window counter** | Current + previous window weighted | Kam memory, almost exact | Approximate |
| **Token bucket (chosen)** | Tokens refill, request 1 token khati | Burst, smooth avg, 2 fields | 2 params tune |
| **Leaky bucket** | Queue se fixed rate pe nikalo | Perfectly smooth output | Burst pe requests late |

> **Bolo:** "Token bucket: burst allowed, average control me, state sirf 2 numbers. Stripe aur AWS API Gateway bhi yahi use karte hain."

**Trade-off:** capacity + refill rate tune karne padte ↔ burst + smooth average 2 fields me.

### 9.2 Race condition: Redis + Lua se atomicity

**NFR:** per key accuracy, check p99 < 2 ms.

- Problem: do gateways ek saath `tokens = 1` padhein → dono allow.
- Fix: refill + check + decrement **ek Lua script** me; Redis single-threaded → atomic.
- Script logic:
  1. `tokens, last = HMGET key`
  2. `tokens = min(capacity, tokens + (now - last) * rate)`
  3. `tokens >= cost` → decrement, `allowed = 1`
  4. `HSET` + `PEXPIRE`, return `allowed, tokens`
- `now` Redis `TIME` se, gateway clocks se nahi (clock skew).
- `MULTI/WATCH` bhi chalta hai par contention pe retries; Lua better.

**Trade-off:** business logic Redis script me (deploy/versioning ka dhyan) ↔ ek round trip me atomic check.

### 9.3 Distributed consistency aur scale

**NFR:** 1M QPS aur multi-region, bina latency badhaye.

- **Sharding:** `rl:{rule}:{client}` pe consistent hashing; ek client = ek shard, no cross-shard coordination.
- **Hot key:** bada client (1 lakh req/sec) → shard hot. Fix: gateway pe **local token bucket**, central se 100 tokens ka batch. Thodi inaccuracy, Redis load 100x kam.
- **Multi-region:** har region ka Redis. Global limit baanto (US 50%, EU 30%, India 20%), ya local count + async sync har 1 sec (halka over-limit, bata do). Sync cross-region check nahi: 100ms+ per request.

**Trade-off:** ~1–5% over-limit ↔ Redis load 100x kam, no cross-region call.

### 9.4 Limiter khud fail ho to? Fail-open vs fail-closed

**NFR:** 99.99% API availability, limiter SPOF na bane.

- **Fail-open (default):** Redis timeout (> 5ms) → allow. Backend ki apni protection bhi (load shedding, circuit breaker).
- **Fail-closed:** `/login`, OTP, payment; brute force rokna zyada zaroori.
- **Strict timeout + circuit breaker**; breaker open → per-gateway approximate local limiter.

**Trade-off:** outage me abuse window ↔ poori API down nahi.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **API Gateway middleware** | Ek jagah enforcement, bad traffic backend tak nahi | **Per-service library:** duplicate, out of sync. **Client-side:** untrusted. Sacrifice: critical path dependency |
| **Token bucket** | Burst + smooth average, 2 fields | **Fixed window:** boundary pe 2x burst. **Sliding log:** har request store. Sacrifice: 2 params tune |
| **Redis Cluster + Lua** | 1M checks/sec, sub-ms, atomic | **Postgres:** disk write per request. **Local memory:** N x limit. Sacrifice: ~10–20 shards, restart reset |
| **Rules in Postgres, poll + cache** | Bina deploy change, no extra call | **Hardcoded:** deploy per change. **Push config service:** extra service. Sacrifice: ~30 sec delay |
| **Fail-open, fail-closed for auth** | Availability; security endpoints safe | **Always fail-closed:** Redis blip = API down. Sacrifice: abuse window |
| **Per-region limits** | No cross-region latency | **Global sync counter:** 100ms+ per request. Sacrifice: global limit approximate |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Redis shard down | Us shard ke keys check nahi | Replica failover (Sentinel/Cluster); beech me fail-open + local limiter |
| Redis slow | Har API slow | 5ms timeout + circuit breaker |
| Hot client key | Ek shard overloaded | Local token batching, ya sub-keys me split |
| Rules DB down | Naye rule changes nahi | Last known rules memory me |
| Galat rule deploy | Genuine users ko 429 | Shadow mode pehle; 429 rate alert |
| 429 pe turant retry | Retry storm | `Retry-After` + SDK me exponential backoff with jitter |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Shadow mode** for naye rules: pehle sirf log, phir enforce
- **Tiered limits:** free / pro / enterprise capacity, plan change pe turant update
- **Adaptive limiting:** backend latency badhe → limits tight (load shedding)
- **Cost-based limits:** heavy endpoint (export, search) = 10 tokens
- **Abuse detection:** baar baar 429 khane wale IPs WAF pe block

## Step 13: Interviewer ke likely follow-up sawal

- "Fixed window boundary problem?" → 0:59 pe 100 + 1:00 pe 100 = 2 sec me 200; sliding window / token bucket se fix
- "Lua ki jagah INCR + EXPIRE?" → fixed window ke liye theek; token bucket read-compute-write hai, atomic chahiye
- "Redis ki jagah local memory?" → N gateways = N x limit; sticky routing kuch had tak, scaling pe tootega
- "Clock skew?" → timestamp Redis `TIME` se
- "Distributed DoS?" → CDN/WAF pe IP reputation + L3/L4 protection bhi chahiye
- "Exact limit?" → central Redis + Lua, local batching band; latency + hot key cost accept
- **Senior signal:** limiter har request ke critical path pe: Redis slow → poori API ka p99 bigde. Isliye 5 ms timeout, circuit breaker, local fallback, Redis latency alert day one se.

## 2-minute recap (interview se pehle ye padho)

> Limiter gateway middleware hai, to bad traffic edge pe hi mar jaata. Token bucket (`tokens`, `last_refill`) use karta kyunki wo burst allow karte hue average neeche rakhta, sirf do fields me. State Redis Cluster me `rl:{rule}:{client}` se keyed, aur refill + check + decrement ek atomic Lua script me (time Redis `TIME` se taaki clock skew se bachein) — ek round trip, jo check ko 2 ms ke neeche rakhta. Rules Postgres me aur gateways 30s me unhe local cache me poll karte, to changes bina deploy jaate. Limit cross → 429 + `Retry-After` taaki clients backoff karein. Redis down ho to fail-open + local fallback (availability jeet), sivaay login/OTP jo fail-closed (security jeet). Multi-region per-region quota use karta taaki cross-region latency na aaye, aur hot clients local token batching se handle hote — dono ~1–5% exactness dekar bahut kam Redis load lete.

## Checklist

- [ ] Clarifying sawal (kahan lagana, kis key pe, burst, fail behavior) pooch sakta hoon
- [ ] 5 algorithms ka comparison aur token bucket ka choice justify kar sakta hoon
- [ ] Token bucket ka Lua logic step by step bata sakta hoon
- [ ] Race condition kyun hoti hai aur Lua kaise fix karta hai, samjha sakta hoon
- [ ] Fail-open vs fail-closed kab, ye bata sakta hoon
- [ ] 429, `Retry-After` aur rate limit headers explain kar sakta hoon
- [ ] Multi-region aur hot key ka approach bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
