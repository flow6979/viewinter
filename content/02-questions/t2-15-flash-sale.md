---
title: Design Flash Sale (Big Billion Day / Lightning Deal)
order: 15
tier: 2
time: 22
patterns: [Contention, Atomic counters, Virtual queue, Rate limiting, CDN]
topics: [09-locks-and-contention, 05-caching, 07-message-queues-kafka, 11-rate-limiting, 12-blob-storage-cdn, 10-idempotency-retries, 16-distributed-transactions]
askedAt: [Flipkart, Amazon, Meesho, Myntra, Alibaba, Walmart]
---

# Design Flash Sale (Big Billion Day / Lightning Deal)

**Ek line me:** thik 12 baje 1,000 iPhones ₹49,999 me sale pe aate hain aur 10 lakh log ek hi second me "Buy" dabate hain. Poori problem us ek-second ke thundering herd ko **zero oversell**, no crash, aur bots bahar rakh ke survive karna hai.

**Kya test ho raha:** samajhna ki ye **contention** problem hai, throughput nahi. Tum 10 lakh purchases serve nahi kar rahe — 9,99,000 ko saste me reject karke sirf 1,000 winners ko DB tak pahunchana hai. Asli skills: ek funnel jo har layer pe load giraye, ek hot key pe atomic decrement jo kabhi oversell na kare, ek waiting room jo load ko predictable aur fair banaye, winner na pay kare to stock wapas, aur bots ko bahar rakhna.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

Numbers sab kuch decide karte hain — pehle stock, demand aur rules pin karo. Har jawab design badalta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Stock aur users?" | 1,000 units, 10 lakh users 1 min me | 1000x demand → zyada requests jaldi reject |
| "Oversell allowed?" | Zero | Atomic decrement + DB constraint |
| "Per user limit?" | 1 unit | User-level dedup key |
| "Payment window?" | 10 min | Reservation TTL, timeout pe release |
| "Thoda undersell chalega?" | Haan, baad me release | Fairness thodi loose |

> **Bolo:** "Problem throughput nahi, contention hai. 99.9% requests DB tak pahunchein hi nahi; sirf 1,000 winners order path me."

## Step 2: Requirements

**Functional**
1. Sale se pehle countdown ke saath product page dikhe
2. Sale start pe "Buy" karke unit reserve karo (max 1)
3. 10 min me pay karke confirm, warna unit pool me wapas
4. Sold out hote hi "Sold out" dikhe

**Out of scope:** catalog, search, recommendations, multi-item cart, returns.

**Non-functional (priority order me)** — anokha: correctness > availability > latency, aur yahi har aage ka decision chalata hai:
1. **Correctness pe samjhauta nahi.** Zero oversell, ek unit per user. 1,001va iPhone public sharmindagi + refund → ek oversell se achha thoda undersell.
2. **Load me availability.** 99.99% — sale path *throttle* kar sakta hai (wait karwaye) par kabhi *crash* nahi. Big Billion Day pe down page wo headline hai jo kisi ko nahi chahiye.
3. **Latency.** p99 < 2 sec taaki bataye "mil gaya" / "wait karo" / "sold out" — slow chalega, chuppi nahi.
4. **Fairness.** Roughly FIFO, bots ko advantage nahi, taaki sale imaandaar lage.
5. **Scale:** Step 3 ka funnel.

**CAP choice:** inventory → **consistency** (stock Redis primary down → sale pause, oversell risk nahi). Product page + queue position → **availability** (thoda stale countdown/position chalega, experience smooth).

## Step 3: Estimation (sirf jo design badle)

Demand har layer pe 10–100x ghat-ti hai — isiliye funnel kaam karta hai:

- **Page read ~5 lakh QPS** (10 lakh refresh) → koi origin fleet 30 sec me itna scale nahi hota, isliye poora **CDN** se serve; app servers dekhte hi nahi.
- **Buy burst ~2 lakh QPS** (pehle 10 sec) vs ek Redis key ka ~1 lakh ops/sec ceiling → yahi gap aage **waiting room / rate limit** force karta hai, buyers ko serveable rate pe admit.
- **DB mushkil se kuch karta hai** — sirf **1,000** reservations succeed → plain **synchronous insert** Postgres me. Spike DB tak aata hi nahi, isliye Kafka yahan bina fayde ki latency hai.

> **Bolo:** "Ye funnel hai: ~5 lakh QPS CDN pe, ~2 lakh gateway pe, kuch hazaar Redis pe, aur sirf ~1,000 DB pe. Har layer load 10–100x kam karta hai, to database ko toofan mehsoos hi nahi hota."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Sale | id, product_id, start_at, end_at, total_stock, per_user_limit |
| Inventory (Redis) | `stock:{saleId}` counter |
| Reservation | id, sale_id, user_id, status (`RESERVED`/`PAID`/`EXPIRED`), expires_at |
| Order | id, user_id, sale_id, reservation_id, payment_id, status |

```mermaid
erDiagram
  SALE {
    string id PK
    string product_id FK
    int total_stock
  }
  INVENTORY {
    string sale_id FK
    int stock
  }
  RESERVATION {
    string id PK
    string sale_id FK
    string user_id FK
    string status
  }
  ORDER {
    string id PK
    string sale_id FK
    string reservation_id FK
    string status
  }
  SALE ||--|| INVENTORY : "tracks (sale_id)"
  SALE ||--o{ RESERVATION : "has (sale_id)"
  RESERVATION ||--|| ORDER : "converts to (reservation_id)"
  SALE ||--o{ ORDER : "has (sale_id)"
```

## Step 5: APIs

```http
GET  /sales/{saleId}                     → product + countdown (CDN cached)
POST /sales/{saleId}/enter               → {queueToken, position}
GET  /sales/{saleId}/queue/{token}       → {position} ya {admitted, buyToken}
POST /sales/{saleId}/reserve {buyToken}  → {reservationId, expiresAt} ya SOLD_OUT
POST /orders {reservationId, paymentToken}
     Header: Idempotency-Key: <uuid>     → {orderId, status}
```

## Step 6: High-level design

Ek-line version se shuru karo aur herd se use todo:

- **v1:** ek Postgres statement sab karta hai — `UPDATE sales SET sold = sold + 1 WHERE id=? AND sold < total_stock`, phir reservation insert. Ye correct hai (`WHERE` oversell nahi hone deta) aur winners ka write rehta hai. Ab ise todo:
- **10 lakh page refreshes origin ko kuchal dete hain** (5 lakh QPS reads) → page + countdown **CDN** se serve, read traffic edge pe mar jaata hai.
- **Ek Postgres row pe 2 lakh buy clicks = lock pile-up**, poori DB ruk jaati hai → live stock counter **Redis + Lua** me (single-threaded, atomic check-and-decrement ek hop me ~1 lakh ops/sec).
- **Redis bhi ek key pe 2 lakh QPS nahi leti, aur raw rush fair nahi** → aage ek **virtual waiting room (Redis ZSET)**: FIFO queue, admission worker fixed serveable rate pe release karta hai — stock-key load cap karta hai aur sale ko fair banata hai, sabse tez connection ki lottery nahi.
- **Winners ko durable records chahiye** → **Reservation Service** **Postgres** me synchronous insert (~1,000 rows, **no Kafka**), `CHECK` + `UNIQUE` final backstop.
- **Unpaid reservations stock leak karti hain** → ek **Expiry worker** har 30 sec sweep karta hai, past-TTL reservations expire, aur Redis me stock `INCR` wapas.

```mermaid
flowchart LR
  U["Users"] --> CDN["CDN product page"]
  U --> G["API Gateway + Bot filter"]
  G --> WR["Waiting Room Service"]
  WR --> RQ[("Redis queue ZSET")]
  G --> RS["Reservation Service"]
  RS --> RI[("Redis stock + Lua")]
  RS --> DB[("Postgres sales, reservations, orders")]
  G --> OS["Order Service"]
  OS --> DB
  OS --> PG["Payment Gateway"]
  EX["Expiry worker"] --> DB
  EX --> RI
```

**Flow:** User page + countdown poora **CDN** se load karta hai (5 lakh QPS absorb). Sale start pe "buy" click → **Gateway** (bot filter) → Waiting Room Service user ko **Redis queue ZSET** me (FIFO) daalta hai aur position lauta-ta hai; admission worker fixed rate pe release karta hai, short-lived `buyToken` deta hai. Us token se Reservation Service **Redis stock Lua script** chalata hai (check-nahi-khareeda, check-stock, decrement, record-user — ek atomic hop) → success pe **Postgres** me synchronous insert (~1,000 winners, no queue). User ko 10 min pay karne ko → Order Service order me badalta hai, charge karta hai, Postgres me likhta hai. Har 30 sec Expiry worker unpaid past-TTL reservations `EXPIRED` karta hai aur stock **Redis** me `INCR` wapas.

**Kya kahan:** **CDN** = static page + countdown, jaan-boojh ke pehli raksha-pankti jo 5-lakh-QPS read storm ko lagbhag zero origin load bana deta hai. **Redis queue ZSET** = waiting-room order arrival timestamp pe scored — buy-attempt rate ko stock key jitna serve kare utna cap karta hai *aur* sale ko provably FIFO-fair banata hai. **Redis stock + Lua** = live counter + per-user set, sale ke *dauraan* decrement ka source of truth; single-threaded Lua = lock-free atomicity 2 lakh contending requests ke liye ~1 lakh ops/sec pe. **Postgres** = ~1,000 winners ka durable record `CHECK(sold <= total_stock)` + `UNIQUE(sale_id, user_id)` backstop ke saath — failover ke baad Redis galti se "haan" bole to constraint fir bhi oversell se mana karta hai.

## Step 7: Main flow: buy click se order tak

```mermaid
sequenceDiagram
  participant U as User
  participant W as Waiting Room
  participant R as Reservation Svc
  participant RD as Redis
  participant DB as Postgres
  participant O as Order Svc
  U->>W: POST /enter
  W-->>U: queueToken, position 4512
  W-->>U: admitted, buyToken
  U->>R: POST /reserve buyToken
  R->>RD: EVAL lua - check user, DECR stock
  RD-->>R: OK, left 312
  R->>DB: INSERT reservation UNIQUE sale_id user_id
  R-->>U: reserved, pay in 10 min
  U->>O: POST /orders with paymentToken
  O->>DB: UPDATE reservation PAID WHERE status RESERVED
  O-->>U: order CONFIRMED
```

## Step 8: Data model & DB choice

Access patterns saaf do hisson me baat-te hain — "sale ke dauraan hot" aur "durable truth" — aur har ek ko fit store milta hai:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Live stock + per-user dedup | sale ke dauraan 2 lakh atomic check-and-decrement/sec | **Redis + Lua** | ~1 lakh ops/sec pe single-threaded atomicity; DB row lock-contend karta |
| Waiting-room order | arrival pe FIFO, laakhon short-lived entries | **Redis ZSET** | sorted-by-score reads, in-memory, auto-expiring |
| Reservations / orders / sale | ~1,000 durable rows, correct + queryable zaroori | **Postgres** | ACID + `CHECK`/`UNIQUE` constraints oversell backstop ke taur pe |

```sql
sales(id PK, product_id, start_at, end_at, total_stock, sold INT,
      CHECK (sold <= total_stock))
reservations(id PK, sale_id, user_id, status, expires_at,
             UNIQUE(sale_id, user_id))
orders(id PK, reservation_id UNIQUE, payment_id UNIQUE, status)
```

**Ek ke bajaye do stores kyun?** Sale ke do phases hain ulti zarooraton ke saath. Toofan ke *dauraan* correctness ek concurrency problem hai — 2 lakh requests ek counter pe daud — jise Redis Lua lock-free atomicity se us rate pe solve karta hai jo Postgres single row pe de hi nahi sakta. Winner chunne ke baad correctness durability + integrity ban jaati hai — Postgres ka kaam: reservation insert + `sold = sold + 1` ek transaction me, fail pe `INCR` wapas. Redis fast gatekeeper hai par **final word nahi** — `CHECK(sold <= total_stock)` + `UNIQUE(sale_id, user_id)` ka matlab Redis failover pe writes kho ke ek extra paar kar de to bhi DB oversell ya double-sell se mana karta hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Inventory atomic kaise ghatayenge?
**Requirement:** zero oversell, 2 lakh buy QPS pe bhi.
Race: do requests dono "1 bacha" padhti hain, dono jeet samajh-ti hain, dono decrement karti hain. DB row pe lock se serialise karoge par 2 lakh QPS pe wo lock queue poori DB ko rok deta hai. Redis isse bachta hai — single-threaded commands, aur ek **Lua script** ek indivisible unit ki tarah execute hota hai, to check + decrement + per-user dedup beech me kuch interleave huye bina hote hain:
```lua
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return -2 end  -- already bought
local s = tonumber(redis.call('GET', KEYS[1]))
if s <= 0 then return -1 end                                           -- sold out
redis.call('DECR', KEYS[1]); redis.call('SADD', KEYS[2], ARGV[1])
return s - 1
```
Sirf `DECR` bhi chalta (negative jaao, `INCR` wapas), par dedup ko usi script me daalna "do tabs, ek user" gap ko atomic band kar deta hai. Jaise hi stock 0 hota hai ek `soldout:{saleId}` flag set karte hain jise gateway aur CDN padhte hain, to baaki requests ko edge pe "Sold out" mil jaata hai aur Redis tak aati hi nahi. Ek single key bottleneck ban jaaye to **stock split** karo — maan lo 10 keys × 100 — aur har user ko hash se route karo, khaali ho to dusri pe fall-through.
*Trade-off:* failover aakhri kuch decrements kho sakta hai, isliye Redis final count nahi. DB `CHECK` net hai; thoda undersell accept, oversell risk kabhi nahi.

### 9.2 Virtual waiting room aur queue admission
**Requirement:** fairness + ek fixed, serveable load — no crash, bots ko advantage nahi.
Waiting room ke bina 2 lakh log ek saath reservation path pe aate hain aur sabse tez connections (aksar bots) jeet-te hain — na stable na fair. Isliye `/enter` user ko sorted queue me daalta hai, `ZADD queue:{saleId} <timestamp> <userId>` (arrival timestamp = score → explicitly FIFO). Admission worker controlled rate pe release karta hai, ~N (2,000)/sec, har ek ko **signed `buyToken`** deta hai ~2 min valid; sirf token holder reserve kar sakta hai, to stock-key load serveable rate pe cap. Client poll ya SSE se position jaanta hai; stock 0 hote hi queue me khade sabko "Sold out".
*Trade-off:* users thoda wait + ek extra service — par load predictable aur sale fair.

### 9.3 Payment timeout aur stock release
**Requirement:** unit do baar na bike, aur unpaid units leak hone ke bajaye wapas aayein.
Reservation unit ko 10 min TTL se hold karti hai. Expiry worker har 30 sec: har `status=RESERVED AND expires_at < now()` ko `EXPIRED` karta hai, stock `INCR` wapas, user ko dedup set se hatata hai — units queue walon ko mil jaati hain. Subtle race: worker ka expire karna vs user ka aakhri second pe pay karna. Conditional update se solve, `UPDATE reservations SET status='PAID' WHERE id=? AND status='RESERVED'` — jo pehle chale atomic jeet-ta hai. Expiry jeeti to late payment ko 0 rows milta hai aur phantom order ke bajaye **automatic refund**.
*Trade-off:* chhota TTL stock tez wapas (kam undersell) par zyada slow payers fail; bada TTL meherbaan par units zyada der block.

### 9.4 Bot protection
**Requirement:** asli users ko, scripts ko nahi, maal mile.
Bots technically-perfect sale ko bhi rigged feel karwa sakte hain, isliye defence layered hai. Login + verified phone maango; bilkul naye accounts block ya low queue priority (bots thok ke accounts banate hain). Gateway pe per-user/IP/device rate limits + device fingerprinting, aur `/enter` pe CAPTCHA. `buyToken` signed aur user-bound, to swarm share ya replay nahi kar sakta. Aakhir me, aggregate-only patterns (ek address/card pe kai accounts) ek post-sale fraud check pakad-ta hai jo wo orders cancel karta hai.
*Trade-off:* har check friction add karta hai aur kuch genuine users rok dega — har layer bots rokne vs asli buyers ko saza na dene ka balance hai.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Redis Lua** decrement | Atomic, ~1 lakh ops/sec, dedup saath | **DB row update:** lakhs lock waits. **Optimistic locking:** retry storm. Sacrifice: failover pe writes loss |
| **DB CHECK + UNIQUE** | Redis fail pe bhi no oversell | **Sirf Redis:** failover oversell. Sacrifice: Redis "haan", DB "na" = user error |
| **Virtual waiting room** | Fixed-rate load, FIFO | **Rate limit + autoscale:** unfair, hot key. Sacrifice: extra service, wait |
| **Sync DB insert** | ~1,000 inserts, turant truth | **Kafka/SQS:** spike DB tak nahi aata, bekaar lag. Sacrifice: DB down = sale pause |
| **CDN** product page | 5 lakh QPS edge pe | **App servers:** origin down. Sacrifice: countdown thoda stale |
| **TTL + cron expiry** | Unpaid units wapas | **Pay ke baad decrement:** 1,000+ pay, refunds. **Delay queue:** overkill. Sacrifice: ~30 sec delay |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Redis primary crash | Decrements gaye | DB constraint; AOF `everysec` + replica; dedicated Redis |
| Postgres slow/down | Lua jeeta, insert fail | `INCR` wapas, user "retry"; DB down → sale pause |
| Payment gateway slow | Reservations expire | TTL badhao, dedicated gateway capacity |
| Hot key | Ek shard 100% CPU | Stock split, edge sold-out flag |
| Bots | Asli users khali haath | CAPTCHA, signed tokens, rate limit, fraud check |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Pre-registration lottery:** random winners → contention khatam
- **Game day:** 2x traffic pe rehearsal
- **Graceful degradation:** recos, reviews off during sale
- **Multi-region:** page har region CDN se, inventory ek primary Redis cluster

## Step 13: Interviewer ke likely follow-up sawal

- "Redis aur DB count alag?" → DB truth; sale ke baad reconciliation
- "Do tabs se buy?" → Lua `SISMEMBER` + DB `UNIQUE(sale_id, user_id)`
- "Payment success, reservation expired?" → conditional update fail, auto refund
- "1 crore users?" → waiting room ZSET shard, ya lottery
- "Fairness prove?" → timestamp FIFO + admission logs
- "Kafka kyun nahi?" → DB tak sirf ~1,000 writes
- **Senior signal:** asli single point stock Redis key hai. Failover (last writes loss) aur hot-shard CPU pehle plan karo: dedicated Redis, stock split, edge flag, DB constraint backstop.

## 2-minute recap (interview se pehle ye padho)

> Contention, throughput nahi. Funnel: CDN page → gateway (bots, rate limit) → waiting room ZSET (fixed rate) → Redis Lua (dedup + decrement). Sold out → edge flag. ~1,000 winners sync Postgres me, `CHECK(sold <= total)` + `UNIQUE(sale_id, user_id)` backstop. 10 min TTL, expiry worker stock wapas, late payment auto refund. Bots: CAPTCHA, signed tokens, per-device limits.

## Checklist

- [ ] Funnel (CDN → gateway → waiting room → Redis → DB) ke numbers bata sakta hoon
- [ ] Redis Lua script se atomic stock decrement likh sakta hoon
- [ ] DB constraint se oversell kaise rukta hai samjha sakta hoon
- [ ] Waiting room aur admission rate explain kar sakta hoon
- [ ] Payment timeout aur stock release ka race handle kar sakta hoon
- [ ] Bot protection ke 3 tareeke bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
