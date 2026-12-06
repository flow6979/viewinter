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

**Ek line me:** user movie ya event dhoondhta hai, live seat map dekhta hai, kuch seats hold karta hai, aur pay karta hai — aur ticket sirf usi ki honi chahiye, kisi aur ki nahi. Poora interview ek waade aur ek spike pe simat jaata hai: **ek seat do logon ko kabhi na bike, aur Avengers first-day-first-show ki bheed me system zinda rahe.**

**Interviewer asal me kya dekhta hai:** kya tum ek feature jo dekhne me simple CRUD lagta hai usme asli dikkat pehchaan sakte ho — *ek shared resource pe contention*, matlab ek seat, bahut saare khareedaar, ek hi millisecond pe. Iska matlab: kab availability se zyada consistency chunni hai, seat ko bina DB row 10 minute lock kiye kaise hold karna hai, aur achanak aaye lakh-user spike ko booking path pighlaane se kaise rokna hai.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

BookMyShow bada hai — search, seat maps, payments, offers. Pehle 3-4 min me ise un hisson tak chhota karo jo design weight uthate hain. Neeche har jawab koi asli decision palatta hai, isliye draw karne se pehle poochho:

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

**Non-functional — priority order me.** Ye order har aage ke trade-off ko chalaata hai, isliye soch-samajh ke bolo:
1. **No double booking, sabse upar.** Ek seat matlab theek ek confirmed booking. Ye correctness guarantee hai, performance nahi — isiliye booking write strongly consistent hai aur database constraint se backed, sirf application logic se nahi.
2. **Search aur browse ki availability (99.99%).** Browse karne wale khareedne walon se bahut zyada hote hain, aur browse ka outage aisa dikhta hai jaise poori site down hai. Ye reads tab bhi up rahein jab booking primary struggle kar raha ho, kyunki ye ek alag replicated path pe hain.
3. **Latency.** Search p99 < 500 ms aur hold p99 < 200 ms, kyunki hot launch pe slow seat-selection screen pe hi user gussa karke nikal jaate hain. Holds *khaas kar load me* fast hone chahiye — tabhi contention peak pe hota hai.
4. **Scale.** 10M DAU, lagbhag 100:1 read/write, aur launch pe ek show pe ek minute me 1 lakh tak users. Average chhota hai; wahi concentrated spike architecture decide karta hai.

**CAP choice:** booking write **CP** hai — Postgres primary na mile to double sell ka risk lene se behtar error do, isliye failover ke dauraan booking ruk jaati hai. Search aur seat map **AP** hain — replica + cache se serve, thoda stale allowed, aur asli authoritative check booking ke pal pe.

## Step 3: Estimation (sirf jo design badle)

Estimation apne aap me matlab nahi rakhta. Har number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Read average aasaan hai; use bas cache chahiye.** 10M DAU ×~10 pages = **~100M reads/day ≈ 1,200 QPS**, aur 10x peak ~12K QPS. Ek database 12K QPS seat-map + search reads aaram se serve nahi kar sakta, isliye yahi number reads ke aage **cache + read replica** lagvaata hai — data bada nahi, read fan-out bada hai.
- **Bookings chhoti hain — ek SQL DB sach me kaafi hai.** ~1M bookings/day sirf **~12 writes/sec**. Ye zor se bolna zaroori hai: isse interviewer ko dikhta hai ki tum Cassandra ya sharding tab nahi uthaoge jab ek Postgres primary write volume aaram se sambhal le. Yahan write problem *contention me correctness* hai, throughput nahi.
- **Launch spike hi asli design driver hai.** 1 lakh users, ek show, ek minute. Ye QPS ka khel nahi — ye thundering herd hai jo ek hi few-hundred seats pe tooti padti hai. Yahi concentration **virtual waiting queue** force karta hai jo users ko control waves me andar leti hai, kyunki ek show ke rows pe contention ko koi autoscaling theek nahi karta.
- **Catalog chhota aur structured hai.** Kuch hazaar movies, ~1 lakh shows/day, city/movie/date se query — chhote dataset pe structured filters. Ye **Postgres index + cache** kehta hai, Elasticsearch jaisa alag search cluster nahi.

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
  EVENT ||--o{ SHOW : has
  VENUE ||--o{ SHOW : hosts
  SHOW ||--o{ SEAT : contains
  SHOW ||--o{ BOOKING : for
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

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir Step 3 ka har number use todo. Isse interviewer ko dikhta hai ki tum complexity tabhi lete ho jab koi asli requirement maange.

**v1 — strawman.** Ek service ek Postgres ke aage. Search ek indexed query; seat map ek `status` column; booking ek single transaction jo free seats ko booked karta hai. Ye sach me saari functional requirements pura karta hai, aur ~12 bookings/sec pe theek chalega — ye bolo, kyunki ye dikhata hai ki tum over-engineer nahi karte. Ab ise ek-ek requirement se todo:

1. **12K peak reads single database ko kuchal dete hain.** Browse aur seat-map reads writes ke 100x hain aur ~12K QPS tak spike karte hain; ye sab booking primary pe daalna un writes ko hi bhookha maar dega jinhe wo primary chahiye. → Ek alag **Show Service** nikaalo jo **Postgres read replica** se padhe aur aage **Redis cache** ho. Reads thoda stale chalega (AP), to ye safe hai, aur primary us ek kaam ke liye free rehta hai jise consistent hona hai.
2. **10-minute hold database lock nahi ho sakta.** Natural instinct — user pay karte waqt `SELECT ... FOR UPDATE` — ek seat ke liye 10 minute tak DB connection pin kar dega; kuch hazaar concurrent holds aur connection pool khatam. → Hold ko **Redis** me daalo `SET hold:show:seat NX PX 600000`: atomic, fast, aur TTL khatam pe khud release — abandoned checkout bina kisi cleanup job ke seat free kar deta hai.
3. **1 lakh users ek show pe pura contention hai.** Redis holds ke saath bhi, lakh log few-hundred seats ke liye race karte hue same keys aur rows ko hammer karte hain. → Booking flow ke aage ek **virtual waiting room** (Redis sorted set) lagao jo ek baar me kuch hazaar users andar bhejta hai. Baaki "line me #2,341" dekhte hain, crashed page nahi — spike waves me smooth ho jaata hai jise booking path sach me sambhal sakta hai.
4. **Ticket bhejna booking ko slow na kare.** Agar booking transaction hi inline SMS/email provider ko call kare, to slow provider har booking slow kar dega. → Booking transaction ke andar ek **outbox row** likho aur ek alag **notification worker** ko retries ke saath ticket async bhejne do. Booking us pal commit hoti hai jab seat secure ho jaati hai.

Isi reasoning se ye architecture banta hai:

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

**Ek booking ko diagram me chalao:**
1. **Browse aur seat chuno (read).** Client gateway se Show Service tak jaata hai, jo pehle Redis cache dekhta hai aur miss pe Postgres replica se padhta hai — search `pg_trgm` use karta hai (to "avengr" bhi match karta hai), aur seat map replica se aata hai. Yahan ek-do second stale chalega; asli check booking pe hota hai.
2. **Hold.** User seats tap karta hai aur Booking Service Redis me `SET hold:show:seat NX PX 600000` chalata hai. Success pe `holdId` aur 10-min expiry milti hai; user bhatak jaye to TTL khatam hoti hai aur seat chupchaap pool me laut aati hai.
3. **Confirm (write).** User external gateway pe pay karta hai, jo webhook se callback karta hai. Success pe Booking Service ek single Postgres primary transaction me booking insert karta hai — `UNIQUE(show_id, seat_id)` constraint hi wo hard guarantee hai jo double sell rokti hai — *usi* transaction me outbox row likhta hai, phir Redis hold DEL karta hai. Primary read replica ko replicate karta hai to seat map update ho jaata hai.
4. **Notify (async).** Notification worker pending outbox rows uthata hai aur ticket SMS/email pe retries ke saath bhejta hai. Slow provider SMS late karta hai, booking kabhi nahi.

**Kya kahan rehta hai, aur kyun:**
- **Postgres primary** — bookings aur seats ka ek source of truth. Isi me `UNIQUE(show_id, seat_id)` constraint, unique idempotency key, aur outbox table hai, kyunki *saari* strong consistency ek jagah honi chahiye jo use transactionally enforce kar sake.
- **Postgres read replica** — 12K QPS search aur seat-map reads absorb karta hai. Ye thoda lag kar sakta hai, jo browse traffic ke liye bilkul acceptable hai aur load primary se door rakhta hai.
- **Redis** — teen short-lived, hot workloads: seat holds (TTL-based auto-release), waiting room (fair FIFO admission ke liye sorted set), aur read cache. Isme kisi ko durability nahi chahiye; Redis wipe ho jaye tab bhi DB constraint double booking rokta hai.
- **Payment Gateway** — external charge aur success/failure webhook; card data hum kabhi store nahi karte.
- **Notification worker → SMS/email** — outbox-driven ticket delivery, decoupled taaki provider latency kabhi booking path ko na chhue.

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

"Mujhe kaunsa DB pasand hai" se mat shuru karo. Har data ka access pattern likho, aur usse sahi store apne aap niklega:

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

`UNIQUE(show_id, seat_id)` poore design ki sabse important line hai: Redis me ya application me chahe jo race ho, database khud physically same seat do baar record karne se mana kar deta hai.

**Sab kuch ek DB me — ya ek NoSQL store me — kyun nahi?** Booking write ko ek multi-row ACID transaction chahiye (booking insert karo, uski seats insert karo, outbox likho, sab ya kuch nahi) aur ek hard uniqueness guarantee. Cassandra ya DynamoDB scale dete hain par multi-row transactions kamzor, to uniqueness tumhe application code me dobara banani padegi — wahi cheez jo contention me double-sell karti hai. Postgres ye free me deta hai, aur ~12 writes/sec pe wo scale kabhi chahiye hi nahi jo NoSQL khareedta. Ulta, holds aur waiting room high-churn, millisecond, throwaway state hain — unhe Postgres me daalna matlab us data pe row locks aur write amplification jise hum khushi se kho sakte hain. To har store wahi kare jisme wo achha hai: Postgres correctness ke liye, Redis hot ephemeral speed ke liye.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Double booking kaise rokoge?

**Kaunsi requirement:** top NFR — ek seat, ek booking, race chahe jo bhi ho.

Problem ye hai ki do users ek hi pal me same seat tap kar sakte hain, aur payment minutes baad hoti hai, to tum sirf check-then-write nahi kar sakte. Approach hai do layers jo alag windows cover karti hain. **Redis hold** (`SET NX PX`) common case fast handle karta hai: pehla tap key atomically jeet leta hai, doosra turant reject, aur hold 10 min me auto-expire to kuch leak nahi hota. Par Redis crash ho sakta hai, ya payment hold expire hone ke *baad* aa sakti hai jab seat kisi aur ko chali gayi — isliye **DB unique constraint** `UNIQUE(show_id, seat_id)` final, non-negotiable truth hai: upar sab kuch galat ho jaye tab bhi database same seat do baar insert nahi kar sakta. Jo edge case khud bolna banta hai: payment success par DB insert fail ho jaye kyunki gap me seat kisi aur ne le li — tab **auto-refund**. Ise bina poochhe uthana strong signal hai.

*Trade-off:* ab state do jagah hai aur ek rare refund path uthate ho, badle me holds fast *aur* correctness database pe guaranteed.

### 9.2 Avengers launch: 1 lakh log, 1 minute

**Kaunsi requirement:** spike ke *dauraan* availability aur hold p99 < 200 ms, sirf average din pe nahi.

Problem total throughput nahi — ek lakh users ek show ki few-hundred seats pe saath min me tooti padte hain, sab same Redis keys aur DB rows ke liye race karte hue. Services ko autoscale karna help nahi karta, kyunki bottleneck shared state pe contention hai, CPU nahi. Approach hai *admission* control karna: ek **virtual waiting queue** jo Redis sorted set pe tiki hai sabko line me rakhti hai aur ~5,000 ek baar me asli booking flow me bhejti hai, baaki ko live "line me #2,341" dikhta hai. Wait ke dauraan jo seat map dikhta hai wo **cache/CDN** se aata hai, DB se nahi, aur gateway **per-user rate limit + CAPTCHA** lagata hai taaki bots poora hall na uthayein.

```mermaid
flowchart LR
  U["1 lakh users"] --> WQ["Waiting Room\nRedis sorted set"]
  WQ -- "5000 at a time" --> B["Booking flow"]
  WQ -. "position update via SSE" .-> U
```

*Trade-off:* users thoda wait karte hain, badle me system up rehta hai aur logon ko collapse hone ki jagah fair FIFO order me admit karta hai.

### 9.3 Seat map live kaise dikhe?

**Kaunsi requirement:** browse ke liye availability; thoda stale map chalega (AP).

Problem ye hai ki hot show pe seats lagataar hold aur release hoti rehti hain, to seat map snapshot seconds me stale ho jaata hai — par lakh viewers ke liye use perfectly live rakhna mehenga hai. Pragmatic approach hai **cache se 5-second polling**, jo sasta aur kaafi hai: worst case user ek aisi seat tap karta hai jo abhi hold hui aur use dobara chunne bol dete hain. Sach me hot shows ke liye **SSE/WebSocket push** pe upgrade kar sakte ho jo seat hold hote hi map update kare — par sirf wahin, kyunki aam shows ke liye connection cost worth nahi.

*Trade-off:* ek map jo ~5 sec stale ho sakta hai, badle me ek simple, sasta read path jo poore catalog pe scale karta hai.

### 9.4 Payment double charge na ho

**Kaunsi requirement:** effectively exactly-once charge, chahe client ya gateway retry kare.

Problem ye hai ki networks retry karte hain: client confirm dobara bhej sakta hai, aur payment gateways khushi se same webhook do baar deliver karte hain. Approach hai dono taraf idempotency. Har confirm pe ek **Idempotency-Key**; wo key pehle dekhi to charge dobara karne ki jagah original booking result return karo. Aur kyunki webhook khud duplicate ho sakta hai, bookings table me `payment_id` **unique** hai, to repeated webhook no-op ban jaata hai, doosri booking nahi.

*Trade-off:* har confirm pe idempotency keys store aur lookup karte ho, badle me retries hamesha safe.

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
