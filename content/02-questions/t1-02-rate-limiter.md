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

**Non-functional — priority order me.** Yahan ka order hi poora design hai, kyunki limiter har request pe baithta hai:
1. **Latency.** Check har ek API call se pehle chalta hai, isliye uska p99 < 2 ms — isse slow hua to tumne wo tax poore product ki latency pe laga diya. Isiliye check ek round trip me ho, multi-step read-modify-write nahi.
2. **Availability.** Limiter down ho tab bhi API serve karta rahe (99.99%). Rate limiter kabhi wo cheez na bane jo poori API ko offline kar de — isi wajah se neeche wala fail-open stance aata hai.
3. **Accuracy.** Per-key counting atomic ho (do servers ek saath aakhri token "kharch" na karein), par multi-region aur hot keys pe ~1–5% over-limit chalega — perfect global accuracy cross-region round trips maangegi jo afford nahi.
4. **Scale.** 1M QPS, ~300M keys, chhota state per key — itna bada ki counter ek process me nahi reh sakta, use sharded in-memory store hona padega.

**CAP choice:** AP. Redis ya network partition pe request allow karte hain (fail-open) aur thoda exactness chhodte hain, kyunki limit enforce karne ke liye real users ko rokna zyada bura failure hai. Ek exception login/OTP hai, jaha fail-closed karte hain — wahan brute-force aane dena ek chhoti outage se bura hai.

## Step 3: Estimation (sirf jo design badle)

Yahan har number ek design sawal settle karne ke liye hai.

- **Op volume sharding force karta hai.** 1M req/sec matlab **1M Redis ops/sec**, kyunki har check ek Lua call hai. Ek Redis node ~100K ops/sec karta, to **~10–20 shards** chahiye — counter ek node nahi ho sakta, aur key pe shard karte hain taaki har client ek shard pe rahe.
- **State size kehta hai ise memory me rakhna sasta hai.** 100M users × ~3 rules ≈ 300M keys, har ek sirf 2 fields (~50 bytes) ≈ **~15 GB**. Redis cluster me aaram se aata, to constraint memory nahi — throughput aur latency hai. Bolna achha: hum storage-bound nahi, round-trip-bound hain.
- **Latency topology set karti hai.** Gateway → Redis same AZ ~0.5 ms, jo < 2 ms budget me fit hota *tabhi jab* ek round trip ho. Yahi wo hard constraint hai jo multiple reads ya lock maangne wale kisi bhi algorithm ko bahar karta — isliye ek atomic Lua script.

> **Bolo:** "Ye round-trip-bound hai, storage-bound nahi: per check ek atomic Lua call, 1M QPS pe key se ~15 shards. 15 GB state mamooli hai."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Rule | id, match (endpoint, method, client tier), key_type (user/ip/api_key), capacity, refill_rate, window |
| Bucket state (Redis) | key `rl:{rule_id}:{client_id}`, fields `tokens`, `last_refill_ts` |
| Client identity | user_id / api_key / IP (gateway auth se) |

```mermaid
erDiagram
  RULE ||--o{ BUCKET_STATE : governs
  CLIENT ||--o{ BUCKET_STATE : maps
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

Sabse simple limiter banao jo chale, phir har requirement se use todo. Isse design imaandar rehta hai ki shared state aur rules DB ki zaroorat kyun hai.

**v1 — strawman.** Ek API gateway, in-memory token buckets, aur rules config file me hard-coded. Ek gateway pe ye sach me limits sahi enforce karta — aur ye bolna zaroori hai, kyunki yahi batata hai ki scale pe hum kya khote hain. Ab ise todo:

1. **1M QPS ko kai gateways chahiye, aur in-memory state limit ko multiply karta.** N gateways chalao aur har ek ka apna bucket, to "100/min" rule effectively N × 100/min ban jaata — limit bemaani. → Counter ko **Redis Cluster me shared state** me daalo, `rl:{rule}:{client}` se keyed, taaki har gateway *same* bucket decrement kare.
2. **Shared counter concurrency me sahi rehna chahiye.** Do gateways ek saath same bucket padhein to dono soch sakte token free hai. → refill + check + decrement **ek Lua script** me karo; Redis single-threaded hai, to poora ek round trip me atomic (jo < 2 ms budget bhi respect karta).
3. **"Bina deploy rules badlo" config file ko todta hai.** File edit karke redeploy karna limit badalne ke liye bahut slow hai. → Rules **Postgres** me admin API ke peeche rakho, aur har gateway **30s me poll** karke local cache me laaye — to rule changes bina deploy propagate hote aur check path phir bhi zero extra call karta.
4. **Galat rule chupchap real users ko 429 kar sakta.** → Har decision (allow/429 + rule id) **metrics** ko bhejo, taaki galat rule ya spike turant dikhe.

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

Defend karne layak structural choice: limiter **gateway middleware** ke roop me rehta hai, per-service library ya client check nahi. Ek enforcement point matlab bad traffic kisi bhi backend tak pahuchne se pehle ruk jaata, aur rule logic services ke beech drift nahi karta ya untrusted client se bypass nahi hota.

**Ek request ko diagram me chalao:**
1. **Rules load (background).** Admin API ek rule change Postgres me likhta; har gateway 30s me poll karke local cache refresh karta. Ye jaanbujhke check path se bahar hai — request kabhi Postgres ka wait nahi karti.
2. **Allowed.** Client → LB → API Gateway. Gateway local cache se rule match karta, phir Redis Cluster key `rl:{rule}:{client}` pe wahi ek Lua script (refill + check + decrement) atomically chalata. Tokens bache → backend ko forward karta aur response headers me remaining quota deta. Yahi poora hot path hai: ek in-memory rule match + ek Redis round trip.
3. **Rejected.** Script `allowed=false` de → gateway khud `429 + Retry-After` deta aur backend chhua tak nahi — yahi edge pe enforce karne ka point hai.
4. **Observability.** Har decision (allow ya 429, rule id ke saath) metrics ko jaata, to galat rule ya attack turant dashboard pe dikhe.

**Kya kahan rehta hai, aur kyun:**
- **Redis Cluster** — per-key bucket state (`tokens`, `last_refill_ts`), key pe sharded. Yahan isliye kyunki state hot, chhota, aur har request pe read-modified hota, aur Redis atomic (single-threaded Lua) updates sub-millisecond me deta. Durability nahi chahiye — restart matlab kuch sec limit loose.
- **Rules DB (Postgres)** — rules ka source of truth (capacity, refill rate, scope). Relational aur audited kyunki rules kam hain, rarely change, aur change history chahiye; iske liye Redis-level speed nahi chahiye.
- **Gateway local cache** — rules ki copy, 30s poll se refresh. Ye sirf isliye hai ki check path do round trips (rule lookup + counter) ki jagah ek pe rahe.
- **Metrics/alerts** — 429 counts aur rule-wise breakdown, galat rule ka early-warning system.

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

Yahan do bilkul alag data shapes hain, aur yahi split poora jawab hai:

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

**Dono ke liye ek DB kyun nahi?** Kyunki dono ki requirements ulti hain. Bucket state *har* request pe likha jaata — 1M atomic updates/sec, sub-millisecond latency budget aur koi durability requirement nahi, jo bilkul in-memory Redis ka kaam hai aur durable disk-backed DB ke liye bilkul kharaab (har request pe disk write latency budget turant uda dega). Rules iska ulta hai: muthhi bhar rows, har 30s local cache se padhi, kabhi-kabhi insaan badle, jahan tum relational structure aur audit trail *chahte* ho aur latency ki *parwah nahi*. Dono ko ek store me ghusaana matlab ya hot path pe disk latency bhugto ya rules pe durability aur audit chhodo — isliye har ek us store me jaata hai jo uske access shape se match kare.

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
