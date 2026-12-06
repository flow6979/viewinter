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

**Interviewer asal me kya dekhta hai:** kya tumhe samajh aata hai ki ye **contention** problem hai, throughput nahi. Tum 10 lakh purchases serve karne ki koshish nahi kar rahe — tum 9,99,000 ko saste me reject karke sirf 1,000 winners ko database tak pahunchane ki koshish kar rahe ho. To asli skills: ek funnel jo har layer pe load giraye, ek single hot key pe atomic decrement jo kabhi oversell na kare, ek waiting room jo load ko predictable aur fair banaye, winner na pay kare to stock wapas karna, aur bots ko poora stock khane se rokna.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

Yahan numbers sab kuch decide karte hain, isliye draw karne se pehle stock, demand aur rules pin karo. Neeche har jawab design badalta hai:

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

**Non-functional (priority order me).** Yahan priority order anokha hai — correctness > availability > latency — aur yahi ranking har aage ke decision ko chalata hai:
1. **Correctness pe samjhauta nahi.** Zero oversell aur ek unit per user. 1,001va iPhone bechna public sharmindagi aur refund hai, isliye ek oversell se achha thoda undersell.
2. **Load me availability.** 99.99% — sale path *throttle* kar sakta hai (log ko wait karwaye) par kabhi *crash* nahi. Big Billion Day pe down page wo headline hai jo kisi ko nahi chahiye.
3. **Latency.** p99 < 2 sec taaki user ko bataye "mil gaya" / "wait karo" / "sold out" — slow chalega, chuppi nahi.
4. **Fairness.** Roughly FIFO, bots ko koi advantage nahi, taaki asli customers ko lage sale imaandaar thi.
5. **Scale:** Step 3 ka funnel.

**CAP choice:** inventory → **consistency** — stock Redis primary down ho to sale pause karte hain, oversell ka risk nahi lete. Product page aur queue position → **availability** — thoda stale countdown ya position number chalega aur experience smooth rehta hai.

## Step 3: Estimation (sirf jo design badle)

In numbers ka matlab ye dikhana hai ki demand har layer pe 10–100x ghat-ti hai, aur isiliye funnel kaam karta hai:

- **Page read sabse bada number hai, aur wo humein chhue bhi na.** 10 lakh log product page refresh karein = lagbhag **~5 lakh QPS**. Koi origin fleet 30 second me itna scale nahi hota, isliye ye traffic poora **CDN** se serve hona chahiye — app servers isse dekhte hi nahi.
- **"Buy" burst wo hai jo ek Redis key akele nahi jhelti.** Lagbhag ~2 lakh QPS buy clicks pehle 10 second me aate hain, par ek Redis key ~1 lakh ops/sec pe top out hoti hai. Yahi gap hai jiski wajah se hum aage **waiting room / rate limit** lagate hain — buyers ko us rate pe admit karne ke liye jo stock key sach me serve kar sake.
- **DB mushkil se kuch karta hai, isiliye koi queue nahi.** Sirf **1,000** reservations hi succeed karti hain, to winners ko Postgres me ek plain **synchronous insert** milta hai. Spike database tak aata hi nahi, isliye yahan Kafka add karna sirf bina fayde ki latency hai.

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
  SALE ||--|| INVENTORY : tracks
  SALE ||--o{ RESERVATION : has
  RESERVATION ||--|| ORDER : "converts to"
  SALE ||--o{ ORDER : has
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

Ek-line version se shuru karo aur thundering herd se use todo. Isse interviewer ko dikhta hai ki tum har layer sirf ek specific load girane ke liye add karte ho.

**v1 — strawman.** Ek Postgres statement sab karta hai: `UPDATE sales SET sold = sold + 1 WHERE id=? AND sold < total_stock`, uske baad reservation insert. Ye sach me correct hai — `WHERE sold < total_stock` oversell nahi hone deta — aur normal sale ke liye itna hi kaafi hai. Is exact statement ko rakho; ye winners ka write rehta hai. Ab ise herd se todo, ek-ek requirement:

1. **10 lakh page refreshes origin ko kuchal dete hain.** 5 lakh QPS reads app servers tak nahi aa sakte. → Product page aur countdown **CDN** se serve karo, taaki bulk read traffic edge pe hi mar jaaye.
2. **Ek Postgres row pe 2 lakh buy clicks = lock pile-up.** Har request wahi row lock ke liye ladti hai, aur poori DB ruk jaati hai. → Live stock counter **Redis me ek Lua script** se chalao — single-threaded aur atomic, ye check-and-decrement ek hop me ~1 lakh ops/sec pe karta hai, DB row se kahin zyada.
3. **Redis bhi ek key pe 2 lakh QPS nahi leti, aur raw rush fair nahi.** → Aage ek **virtual waiting room (Redis ZSET)** lagao: sab ek FIFO queue me judte hain aur ek admission worker unhe ek fixed, serveable rate pe release karta hai. Ye stock key pe load bhi cap karta hai aur sale ko fair banata hai, na ki sabse tez connection wale ki lottery.
4. **Winners ko fir bhi durable, correct records chahiye.** → **Reservation Service** **Postgres** me plain synchronous insert karta hai (sirf ~1,000 rows, isliye **no Kafka**), `CHECK` + `UNIQUE` constraints final backstop ke taur pe chahe Redis gadbad kare.
5. **Unpaid reservations hamesha stock leak kar dengi.** → Ek **Expiry worker** har 30 sec sweep karta hai, 10-min TTL se purani reservations expire karta hai, aur Redis me stock `INCR` wapas karta hai taaki queue walon ko ek aur mauka mile.

Isi reasoning se ye architecture banta hai:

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

**Ek buyer ko diagram me chalao:**
1. **Page load.** User product page aur countdown kholta hai, poora **CDN** se served. Yahin 5 lakh QPS reads absorb hote hain — origin isse dekhta hi nahi.
2. **Waiting room.** Sale start pe "buy" click **Gateway** pe jaata hai (jo bot filter chalata hai), phir Waiting Room Service, jo user ko **Redis queue ZSET** me FIFO order me daalta hai aur uski position lauta-ta hai. Ek admission worker users ko fixed rate pe release karta hai; user ka turn aane pe use ek short-lived `buyToken` milta hai jo reservation attempt authorise karta hai.
3. **Reservation.** Us token ke saath Reservation Service **Redis stock Lua script** chalata hai — check-pehle-nahi-khareeda, check-stock, decrement, record-user — sab atomic ek hop me. Success pe **Postgres** me reservation row ka synchronous insert karta hai (sirf ~1,000 winners hi yahan aate hain, isliye koi queue nahi chahiye).
4. **Order + payment.** User ko pay karne ko 10 min milte hain; Order Service reservation ko order me badalta hai, Payment Gateway se charge karta hai, aur order Postgres me likhta hai.
5. **Expiry (background).** Har 30 sec Expiry worker un reservations ko dhoondhta hai jo TTL paar ho gayi aur pay nahi huyi, unhe `EXPIRED` marks karta hai, aur stock **Redis** me `INCR` wapas karta hai taaki agle queue walon ko mil sake.

**Kya kahan rehta hai, aur kyun:**
- **CDN** — static product page aur countdown. Ye jaan-boojh ke pehli raksha-pankti hai: ye 5-lakh-QPS read storm ko lagbhag zero origin load bana deta hai, jo koi app fleet absorb nahi kar sakta.
- **Redis queue ZSET** — waiting-room order, arrival timestamp pe scored. Ye ek saath do wajah se hai: ye buy attempts ki rate ko utna cap karta hai jitna stock key serve kare, aur timestamp ordering sale ko provably FIFO-fair banata hai, na ki sabse tez connection wale ki daud.
- **Redis stock + Lua** — live stock counter + per-user set, aur sale ke *dauraan* decrement ka source of truth. Single-threaded Lua bina lock atomicity deta hai, to 2 lakh contending requests ~1 lakh ops/sec pe sahi resolve hoti hain.
- **Postgres (sales, reservations, orders)** — ~1,000 winners ka durable record, `CHECK(sold <= total_stock)` aur `UNIQUE(sale_id, user_id)` correctness backstop ke taur pe. Failover ke baad agar Redis galti se "haan" bole, DB constraint fir bhi oversell se mana kar deta hai.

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

**Ek ke bajaye do stores kyun?** Kyunki sale ke do phases hain, ulti zarooraton ke saath. Ek-second ke toofan ke *dauraan*, correctness ek concurrency problem hai — 2 lakh requests ek counter pe daud — aur Redis Lua use lock-free atomicity se solve karta hai us rate pe jo Postgres ek single row pe de hi nahi sakta. Jab winner chun liya jaata hai, correctness durability aur integrity ki problem ban jaati hai, aur wo Postgres ka kaam hai: reservation insert aur `sold = sold + 1` ek transaction me jaate hain, aur fail ho to hum Redis me unit `INCR` wapas karte hain. Khaas baat: Redis fast gatekeeper hai par **final word nahi** — `CHECK(sold <= total_stock)` aur `UNIQUE(sale_id, user_id)` constraints ka matlab chahe Redis failover pe writes kho de aur ek extra request paar kar de, database fir bhi oversell ya double-sell se mana kar deta hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Inventory atomic kaise ghatayenge?
**Kaunsi requirement:** zero oversell, 2 lakh buy QPS pe bhi.
Core race saaf hai: do requests dono "1 bacha" padhti hain, dono sochti hain jeet gaye, dono decrement karti hain. DB row pe tum unhe lock se serialise karoge, par 2 lakh QPS pe wo lock queue ek pile-up hai jo poori database rok deta hai. Redis isse bachta hai kyunki wo commands single-threaded chalata hai, aur ek **Lua script** ek indivisible unit ki tarah execute hota hai — to check, decrement aur per-user dedup sab beech me kuch interleave huye bina hote hain:
```lua
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1 then return -2 end  -- already bought
local s = tonumber(redis.call('GET', KEYS[1]))
if s <= 0 then return -1 end                                           -- sold out
redis.call('DECR', KEYS[1]); redis.call('SADD', KEYS[2], ARGV[1])
return s - 1
```
Sirf `DECR` bhi chalta (negative jaao, phir `INCR` wapas), par dedup ko usi script me daalna "do tabs, ek user" gap ko ek atomic step me band kar deta hai. Jaise hi stock 0 hota hai hum ek `soldout:{saleId}` flag set karte hain jise gateway aur CDN padhte hain, to baaki laakhon requests ko edge pe hi "Sold out" mil jaata hai aur Redis tak aati hi nahi. Aur agar ek single stock key khud bottleneck ban jaaye, to hum **stock split** karte hain — maan lo 10 keys × 100 each — aur har user ko hash se ek pe route karte hain, uski khaali ho to dusri pe fall-through.
*Trade-off:* Redis failover aakhri kuch decrements kho sakta hai, isliye Redis ko final count nahi maana jaata. DB `CHECK` constraint safety net hai, aur hum thoda undersell (kuch unsold units) accept karte hain par oversell ka risk kabhi nahi.

### 9.2 Virtual waiting room aur queue admission
**Kaunsi requirement:** fairness aur ek fixed, serveable load — no crash, bots ko advantage nahi.
Waiting room ke bina 2 lakh log ek saath reservation path pe aa jaate hain aur sabse tez connections (aksar bots) jeet-te hain; na stable na fair. Isliye `/enter` user ko ek sorted queue me daalta hai, `ZADD queue:{saleId} <timestamp> <userId>`, jaha arrival timestamp score hai — isse ordering explicitly FIFO ban jaati hai. Phir ek admission worker users ko controlled rate pe release karta hai, lagbhag N (~2,000) per second, har ek ko ek **signed `buyToken`** deta hai jo ~2 min valid hai; sirf us token ka holder reservation attempt kar sakta hai, to stock key pe load us rate pe cap hota hai jo wo sach me serve kar sake. Client poll ya SSE se apni position jaanta hai, aur jaise hi stock 0 hota hai queue me khade sabko turant "Sold out" dikh jaata hai.
*Trade-off:* users thoda wait karte hain aur hum ek extra service chalate hain — par badle me load predictable hai aur sale fair.

### 9.3 Payment timeout aur stock release
**Kaunsi requirement:** unit do baar na bike, aur unpaid units leak hone ke bajaye wapas aayein.
Ek reservation unit ko 10 min TTL se hold karti hai. Expiry worker har 30 sec chalta hai aur har us reservation ke liye jaha `status=RESERVED AND expires_at < now()`, use `EXPIRED` kar deta hai, Redis me stock `INCR` wapas karta hai, aur user ko dedup set se hatata hai — to wo units queue me khade logon ko mil jaati hain. Subtle case worker ke reservation expire karne aur user ke aakhri second pe pay karne ke beech ka race hai. Hum ise conditional update se solve karte hain, `UPDATE reservations SET status='PAID' WHERE id=? AND status='RESERVED'`: jo pehle chale wo atomic jeet-ta hai. Agar expiry pehle jeet gayi, late payment ko 0 rows updated milta hai aur ek phantom order ke bajaye **automatic refund** milta hai.
*Trade-off:* chhota TTL stock tez wapas karta hai (kam undersell) par zyada slow payers fail karta hai; bada TTL payers pe meherbaan hai par units zyada der block rakhta hai.

### 9.4 Bot protection
**Kaunsi requirement:** asli users ko, scripts ko nahi, maal mile.
Bots wo ek cheez hain jo technically-perfect sale ko bhi rigged feel karwa sakte hain, isliye defence ek single check ke bajaye layered hai. Hum login aur verified phone maangte hain, aur ya to bilkul naye accounts block karte hain ya unhe low queue priority dete hain, kyunki bots thok ke fresh accounts banate hain. Gateway pe per-user, per-IP aur per-device rate limits + device fingerprinting lagate hain, aur `/enter` pe CAPTCHA taaki pehle gate pe insaan hona pade. `buyToken` signed aur user-bound hai, to use ek swarm share ya replay nahi kar sakta. Aakhir me, wo patterns jo sirf aggregate me dikhte hain — ek address ya card pe kai accounts — ek post-sale fraud check pakad-ta hai jo fraudulent orders cancel karta hai.
*Trade-off:* har check friction add karta hai aur kuch genuine users ko bhi rok dega, isliye har layer bots rokne aur asli buyers ko saza na dene ke beech ka balance hai.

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
