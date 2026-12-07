---
title: Design BookMyShow / Ticketmaster
order: 5
tier: 1
time: 25
patterns: [Contention, Locks, Idempotency, Search, Virtual queue]
topics: [09-locks-and-contention, 10-idempotency-retries, 05-caching, 14-search-indexing, 07-message-queues-kafka]
askedAt: [Amazon, Meta, Uber, Flipkart, Microsoft]
---

# Design BookMyShow / Ticketmaster

**Ek line me:** user movie dhoondhta hai, live seat map dekhta hai, kuch seats hold karta hai, aur pay karta hai — aur ticket sirf usi ki honi chahiye. Do mushkil baatein: **ek seat do logon ko kabhi na bike, aur Avengers first-day-first-show ki bheed me system zinda rahe.**

**Interviewer kya dekhta hai:** CRUD-jaisi dikhne wali booking me asli dikkat pehchaanna — *shared resource pe contention*, matlab ek seat, bahut khareedaar, ek hi millisecond pe. To: availability se zyada consistency, bina DB row 10 min lock kiye seat hold, aur lakh-user spike ko booking path se door rakhna.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

BookMyShow bada hai — ise un hisson tak chhota karo jo design weight uthate hain. Har jawab koi asli decision palatta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Search, seats, booking scope? Payment third-party?" | Haan | Booking engine humara, par payment gateway black box — flow banta hai hold → kahin aur pay → webhook pe confirm |
| "Seat hold kitni der? 10 min?" | Haan, 10 min | 10-min hold DB row lock nahi ho sakta (connection pin ho jaayega); ye Redis key banta hai 10-min TTL ke saath |
| "Double booking zero → consistency > availability?" | Haan | Booking CP problem hai: ek seat do baar bechne se behtar error do — isliye write path SQL me hard constraint ke saath |
| "Search/browse me thoda stale chalega?" | Haan | Reads replica + cache se, eventually consistent; sirf final booking write strict |
| "Scale? Peak?" | ~10M DAU, popular show pe 1 lakh+ ek saath | Average mamooli hai; launch spike hi poori problem hai, aur ye virtual waiting queue force karta hai |
| "Recommendations, reviews, food?" | Nahi | Out of scope — contention story pe tike rehte hain |

> **Bolo:** "Teen flows: search, seat map, aur book. Booking pe strong consistency chahiye; search aur browse consistency ko availability aur low latency ke liye trade kar sakte hain."

## Step 2: Requirements

**Functional**
1. City/movie/date se shows search
2. Show ka seat map (kaunsi seat free)
3. Seats 10 min hold → payment se confirm → ticket notification

**Out of scope:** payment internals, recommendations, reviews, food, dynamic pricing.

**Non-functional — priority order me** (ye order har trade-off chalaata hai):
1. **No double booking, sabse upar** — ek seat = theek ek confirmed booking. Correctness guarantee hai, isliye write strongly consistent aur DB constraint se backed, app logic se nahi.
2. **Search/browse availability (99.99%)** — browse wale khareedaaron se bahut zyada; ye reads tab bhi up rahein jab booking primary struggle kar raha ho, kyunki ek alag replicated path pe hain.
3. **Latency** — search p99 < 500 ms, hold p99 < 200 ms; launch pe slow seat screen pe hi user gussa karke nikalta hai, aur holds *khaas kar load me* fast (peak contention).
4. **Scale** — 10M DAU, ~100:1 read/write, launch pe ek show pe ek minute me 1 lakh tak users. Wahi concentrated spike architecture decide karta hai.

**CAP choice:** booking write **CP** — primary na mile to double sell ke risk se behtar error, isliye failover me booking rukti hai. Search + seat map **AP** — replica + cache, thoda stale OK, authoritative check booking ke pal pe.

## Step 3: Estimation (sirf jo design badle)

Har number tabhi tak jab tak wo koi decision force na kare:

- **Reads ≈ 1,200 QPS, 10x peak ~12K QPS.** 10M DAU × ~10 pages = ~100M reads/day. Ek DB 12K QPS seat-map/search reads serve nahi kar sakta → **cache + read replica**. Fan-out bada hai, data nahi.
- **Bookings ~12 writes/sec** (~1M/day). Ek Postgres primary aaram se sambhal leta hai — Cassandra ya sharding nahi. Write problem *contention me correctness* hai, throughput nahi.
- **Launch spike = asli driver.** 1 lakh users, ek show, ek minute → thundering herd ek hi few-hundred seats pe. Autoscaling row contention theek nahi karta → **virtual waiting queue** jo users waves me andar leti hai.
- **Catalog chhota + structured.** Kuch hazaar movies, ~1 lakh shows/day, city/movie/date se query → **Postgres index + cache**, Elasticsearch nahi.

> **Bolo:** "Yahan challenge throughput nahi — bookings sirf ~12/sec hain. Ye ek seat pe contention aur ek popular show pe sudden spike hai."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Event/Movie | id, name, duration, language |
| Venue | id, city, screens |
| Show | id, event_id, venue_id, start_time |
| Seat | show_id, seat_id, price_tier, status |
| Booking | id, user_id, show_id, seat_ids, status (`PENDING`, `CONFIRMED`, `CANCELLED`), payment_id, idempotency_key |

```mermaid
erDiagram
  EVENT {
    string id PK
    string name
  }
  VENUE {
    string id PK
    string city
  }
  SHOW {
    string id PK
    string event_id FK
    string venue_id FK
    datetime start_time
  }
  SEAT {
    string show_id FK
    string seat_id
    string status
  }
  BOOKING {
    string id PK
    string user_id FK
    string show_id FK
    string status
  }
  EVENT ||--o{ SHOW : "has (event_id)"
  VENUE ||--o{ SHOW : "hosts (venue_id)"
  SHOW ||--o{ SEAT : "contains (show_id)"
  SHOW ||--o{ BOOKING : "booked in (show_id)"
  BOOKING }o--o{ SEAT : locks
```

## Step 5: APIs

```http
GET  /shows?city=pune&movie=123&date=2026-10-10     → list of shows
GET  /shows/{showId}/seats                          → seat map + status
POST /bookings/hold   {showId, seatIds}             → {holdId, expiresAt}
POST /bookings/confirm {holdId, paymentToken}       → {bookingId, status}
     Header: Idempotency-Key: <uuid>
```

> **Bolo:** "Hold aur confirm alag APIs: seat block aur payment do steps hain, beech me 10 min ka gap ho sakta hai."

## Step 6: High-level design

Sabse simple cheez se shuru karo, phir Step 3 ka har number use todo:

**v1 — strawman.** Ek service ek Postgres ke aage. Search = indexed query; seat map = `status` column; booking = ek transaction jo free seats ko booked karta hai. Saari functional reqs pura karta hai aur ~12 bookings/sec pe theek chalta hai — ye bolo, dikhta hai tum over-engineer nahi karte. Ab ise todo:

1. **12K peak reads ek DB ko kuchal dete hain** → ek alag **Show Service** jo **Postgres read replica** se padhe, aage **Redis cache**. Reads AP (thoda stale OK), primary consistent write ke liye free.
2. **10-min hold DB lock nahi ho sakta** — pay karte waqt `SELECT ... FOR UPDATE` har seat ke liye connection pin karega; kuch hazaar holds aur pool khatam. → Hold **Redis** me: `SET hold:show:seat NX PX 600000` — atomic, fast, TTL pe auto-release, abandoned checkout bina cleanup job khud free.
3. **1 lakh ek show pe = pura contention** — Redis holds ke saath bhi same keys/rows hammer. → Ek **virtual waiting room** (Redis sorted set) ek baar me kuch hazaar andar bhejta hai; baaki "line me #2,341" dekhte hain, crash nahi.
4. **Ticket bhejna booking slow na kare** — inline SMS/email matlab slow provider har booking slow. → Booking transaction me ek **outbox row** likho; ek alag **notification worker** retries ke saath async bhejta hai. Booking seat secure hote hi commit hoti hai.

```mermaid
flowchart LR
  C["Client app"] --> G["API Gateway + Rate limiter"]
  G --> S["Show Service: search + seat map"]
  G --> B["Booking Service"]
  S --> RC[("Redis: cache, holds, waiting room")]
  S --> RR[("Postgres read replica")]
  B --> RC
  B --> DB[("Postgres primary")]
  DB -- "replication" --> RR
  B --> PG["Payment Gateway"]
  PG -- "webhook" --> B
  DB -- "outbox table" --> W["Notification worker"]
  W --> SMS["SMS / email provider"]
```

**Flow:** Browse/chuno (read) → client → gateway → Show Service pehle Redis cache, miss pe replica se padhta hai (search `pg_trgm` se, "avengr" bhi match); ek second stale theek. Hold → Booking Service `SET hold:show:seat NX PX 600000` chalata hai; `holdId` + 10-min expiry, abandon pe TTL seat free. Confirm (write) → user pay karta hai, gateway webhook se callback; ek Postgres transaction me booking insert (`UNIQUE(show_id, seat_id)` constraint double sell rokti hai) + outbox row, phir Redis hold DEL; replica seat map update karta hai. Notify (async) → worker outbox rows uthata hai, ticket retries ke saath bhejta hai — slow provider booking kabhi late nahi karta.

**Kya kahan rehta hai:** **Postgres primary** = bookings/seats ka source of truth — `UNIQUE(show_id, seat_id)` constraint, unique idempotency key, outbox (saari strong consistency ek transactional jagah). **Read replica** = 12K QPS search/seat-map reads absorb, lag acceptable. **Redis** = seat holds (TTL auto-release) + waiting room (sorted set, fair FIFO) + read cache — durability nahi chahiye, wipe pe bhi DB constraint double booking rokta hai. **Payment Gateway** = external charge + webhook, card data store nahi. **Notification worker** = outbox-driven ticket delivery, booking se decoupled.

## Step 7: Main flow: seat book karna

```mermaid
sequenceDiagram
  participant U as User
  participant B as Booking Service
  participant R as Redis
  participant DB as Postgres
  participant P as Payment Gateway
  U->>B: POST /hold {show 42, A5}
  B->>R: SET hold:42:A5 user1 NX PX 600000
  R-->>B: OK
  B-->>U: holdId, expires in 10 min
  U->>P: pay
  P-->>B: webhook: payment success
  B->>DB: BEGIN, INSERT booking show 42 A5 UNIQUE, INSERT outbox, COMMIT
  DB-->>B: OK
  B->>R: DEL hold:42:A5
  B-->>U: Booking CONFIRMED
```

## Step 8: Data model & DB choice

Har data ka access pattern likho; store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Shows, venues, movies, seat inventory | chhota, relational, read-heavy, city/movie/date se filter | **Postgres + Redis cache** | chhota structured catalog jaha indexes aur joins kaam aate; hot seat maps cache karo taaki browse fast rahe |
| Bookings + booked seats | ~12 writes/sec, par har seat per exactly-once | **Postgres primary** + `UNIQUE(show_id, seat_id)` | wahi ek jagah jaha correctness maayne rakhti; DB constraint hi akeli cheez hai jo sach me double-sell nahi kar sakti |
| Seat holds | hazaaron short-lived keys, atomic set, 10 min me auto-expire | **Redis** with TTL | in-memory speed aur native expiry; hold temporary state hai, truth ka record nahi |
| Waiting room | lakh users fairly ordered, waves me admit | **Redis sorted set** | O(log N) rank/pop, fair FIFO, kuch durable nahi chahiye |
| Ticket delivery intent | per booking ek row, worker ek baar consume kare | **Postgres outbox table** | booking txn me likhi to lose nahi ho sakti, async poll + send |

```sql
bookings(id PK, user_id, show_id, status, payment_id, idempotency_key UNIQUE, created_at)
booking_seats(booking_id, show_id, seat_id, UNIQUE(show_id, seat_id))
```

```sql
outbox(id PK, booking_id, type, payload, status, created_at)   -- same transaction me likho
```

`UNIQUE(show_id, seat_id)` poore design ki sabse important line hai: Redis me ya app me chahe jo race ho, DB khud physically same seat do baar record nahi karta.

**Ek DB — ya NoSQL — me sab kuch kyun nahi?** Booking write ko multi-row ACID transaction chahiye (booking + seats + outbox, sab ya kuch nahi) aur hard uniqueness. Cassandra/DynamoDB scale dete hain par multi-row txns kamzor — uniqueness app code me banani padegi, wahi jo contention me double-sell karti hai; Postgres ye free deta hai aur ~12 writes/sec pe NoSQL ka scale chahiye hi nahi. Ulta holds aur waiting room high-churn, millisecond, throwaway state — Postgres me matlab row locks aur write amplification us data pe jise hum khushi se kho sakte hain. Har store wahi kare jisme achha hai: Postgres correctness, Redis hot ephemeral speed.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Double booking kaise rokoge?

**Kaunsi requirement:** top NFR — ek seat, ek booking, race chahe jo ho.

Do users ek hi pal same seat tap karte hain aur payment minutes baad aati hai, to check-then-write kaam nahi karta. Do layers alag windows cover karti hain: **Redis hold** (`SET NX PX`) common case fast — pehla tap atomically jeet, doosra turant reject, 10 min me auto-expire. Par Redis crash ho sakta hai, ya payment hold expire hone ke *baad* aa sakti hai jab seat kisi aur ko chali gayi — isliye **DB constraint** `UNIQUE(show_id, seat_id)` final truth hai: DB same seat do baar insert nahi kar sakta. Edge case khud bolna: payment success par insert fail (gap me seat le li) → **auto-refund**.

*Trade-off:* state do jagah + rare refund path, badle me holds fast *aur* DB-guaranteed correctness.

### 9.2 Avengers launch: 1 lakh log, 1 minute

**Kaunsi requirement:** spike ke *dauraan* availability + hold p99 < 200 ms.

Total throughput nahi — ek lakh users 60s me few-hundred seats pe tooti padte hain, sab same Redis keys aur DB rows ke liye race. Autoscale help nahi karta (contention, CPU nahi). *Admission* control karo: ek **virtual waiting queue** (Redis sorted set) ~5,000 ek baar me andar bhejti hai, baaki ko live "line me #2,341" dikhta hai. Wait ke dauraan seat map **cache/CDN** se aata hai, DB se nahi; gateway **per-user rate limit + CAPTCHA** lagata hai taaki bots hall na uthayein.

```mermaid
flowchart LR
  U["1 lakh users"] --> WQ["Waiting Room\nRedis sorted set"]
  WQ -- "5000 at a time" --> B["Booking flow"]
  WQ -. "position update via SSE" .-> U
```

*Trade-off:* users thoda wait karte hain, badle me system up rehta hai aur fair FIFO order me admit karta hai, collapse nahi hota.

### 9.3 Seat map live kaise dikhe?

**Kaunsi requirement:** browse availability; thoda stale map chalega (AP).

Hot show pe seats lagataar hold/release hoti hain, to snapshot seconds me stale — par lakh viewers ke liye perfectly live mehenga hai. Pragmatic: **cache se 5-second polling** — worst case user ek abhi-hold seat tap karta hai aur use dobara chunne bol dete hain. Sach me hot shows ke liye **SSE/WebSocket push** pe upgrade karo jo seat hold hote hi update kare — sirf wahin, aam shows pe connection cost worth nahi.

*Trade-off:* ~5 sec stale map, badle me simple, sasta read path jo poore catalog pe scale karta hai.

### 9.4 Payment double charge na ho

**Kaunsi requirement:** effectively exactly-once charge, chahe client/gateway retry kare.

Networks retry karte hain: client confirm dobara bhej sakta hai, gateways same webhook do baar deliver karte hain. Dono taraf idempotency: har confirm pe ek **Idempotency-Key** → dekhi key pe charge dobara karne ki jagah original booking return karo; aur bookings table me `payment_id` **unique** hai, to duplicate webhook no-op ban jaata hai.

*Trade-off:* har confirm pe idempotency keys store+lookup, badle me retries hamesha safe.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Postgres** for bookings | ACID + unique constraint, ~12 writes/sec | **Cassandra/DynamoDB:** multi-row txns kamzor. Sacrifice: single primary, failover pe kuch sec ruki |
| **Redis TTL** for seat hold | Hazaaron holds/sec, atomic `NX`, auto-release | **DB `held_until`:** same rows pe lock contention. Sacrifice: Redis down = holds gaye (DB safe) |
| **Pessimistic lock nahi** | 10 min DB lock nahi pakad sakte | `SELECT FOR UPDATE` → connections khatam. Sacrifice: rare refund |
| **Postgres + `pg_trgm` + cache** for search | Structured filters, chhota catalog | **Elasticsearch:** CDC + extra cluster, lag. **LIKE:** no typos. Sacrifice: basic ranking |
| **Outbox + worker** for notifications | ~12/sec, booking ke saath atomic, retries | **Kafka:** overkill, ek consumer. **Sync call:** SMS slow = booking slow. Sacrifice: polling delay |
| **Virtual queue** at peak | Load control, fair FIFO | **Sirf autoscaling:** slow, DB/locks phir bhi bottleneck. Sacrifice: users ka wait |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Redis down | Holds gaye | DB constraint rokega; Redis replica + sentinel |
| Payment webhook miss | Paisa kata, booking PENDING | Reconciliation job har 5 min gateway se status |
| Booking service crash | In-flight fail | Stateless replicas; idempotency key se retry |
| Hot show | Ek show pe saara load | Waiting room + cache |
| Notification worker down | Ticket SMS late | Outbox rows pending, baad me retry; booking safe |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- Seat map **WebSocket** se fully live
- **Multi-region:** search har region me, booking ek primary region me (consistency)
- **Elasticsearch tab:** events, artists, venues pe full-text + relevance ranking chahiye

## Step 13: Interviewer ke likely follow-up sawal

- "Redis lock vs DB lock, dono kyun?" → Step 9.1
- "10 min me payment nahi?" → TTL expire, seat free, booking `CANCELLED`
- "Payment success, seat kisi aur ki?" → auto refund
- "Group 6 seats?" → ek Lua script me sab atomically hold; ek fail → sab release
- "Search stale?" → acceptable, final check booking pe
- **Senior signal:** hold TTL vs payment race: gateway slow → hold expire → seat kisi aur ko → late payment. DB constraint rokta hai, par auto refund + payment window < hold TTL zaroori.

## 2-minute recap (interview se pehle ye padho)

> Read-heavy, booking strongly consistent. Show Service (replica + Redis, `pg_trgm`, ES nahi) + Booking Service. Hold (Redis `SET NX PX 10min`) → confirm (Postgres txn, `UNIQUE(show_id, seat_id)`), Redis fail pe bhi safe. Payment: idempotency key + reconciliation. Peak: virtual queue + rate limit + cached seat map. Notifications: outbox + worker (Kafka nahi).

## Checklist

- [ ] Interviewer se clarifying sawal bina dekhe pooch sakta hoon
- [ ] Hold + confirm wala 2-step flow samjha sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Double booking ke dono layers (Redis + DB constraint) samjha sakta hoon
- [ ] Peak traffic ke liye virtual queue explain kar sakta hoon
- [ ] Idempotency key aur payment reconciliation bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
