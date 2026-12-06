---
title: Design a Payment System (Razorpay / Stripe)
order: 11
tier: 1
time: 25
patterns: [Idempotency, Double-entry ledger, State machine, Saga, Reconciliation]
topics: [10-idempotency-retries, 16-distributed-transactions, 06-cap-consistency, 02-sql-vs-nosql, 07-message-queues-kafka, 20-reliability-observability]
askedAt: [Stripe, Amazon, Razorpay, PhonePe, Paytm, Uber]
---

# Design a Payment System (Razorpay / Stripe)

**Ek line me:** merchant (Swiggy) ka customer card/UPI/netbanking se pay karta hai, hum PSP se paisa collect karte hain, har movement ledger me record karte hain, aur merchant ko settle karte hain. Poora interview ek waade pe tika hai: **paisa na double kate aur na kho jaye — chahe request timeout ho jaye, process beech me crash ho, ya client retry kare.**

**Interviewer asal me kya dekhta hai:** kya tum "bas card charge kar do" ko ek correctness-first system me badal sakte ho — idempotent writes, ek explicit payment state machine jo timeout ko *unknown* maane, *failed* nahi, ek double-entry ledger jo hamesha balance ho, async PSP handling (webhooks), aur daily reconciliation jo dono taraf ke mismatch pakde.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Payment system" dus cheezein matlab rakh sakta hai, aur galat assumption poora interview barbaad kar deta hai. Neeche har jawab architecture badalta hai, isliye draw karne se pehle settle karo:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Gateway ya e-commerce payment module?" | Gateway: merchant pay-in | Merchant APIs, webhooks, settlement chahiye — checkout UI nahi |
| "Card/UPI khud process ya PSP/acquirer?" | External PSP / bank | PSP adapter + async callbacks, direct card-network nahi |
| "Card data store karenge?" | Nahi, tokenization | PCI scope chhota — alag vault, baaki ko sirf token |
| "Refunds, payouts scope me?" | Refund haan, payouts brief | Refund = ledger me reverse entries |
| "Paisa galat dikhe to chalega?" | Bilkul nahi | SQL + ACID; consistency > availability |
| "Scale?" | ~10M payments/day, sale pe 10x | Writes modest — abhi ek Postgres primary, merchant sharding baad me |
| "Multi-currency, fraud?" | Brief / out of scope | Mention karke aage badho |

> **Bolo:** "Correctness #1: idempotent writes, explicit payment state machine, double-entry ledger, aur PSP mismatch ke liye daily reconciliation. Throughput modest hai, to mushkil hissa hamesha paisa hai, scale nahi."

## Step 2: Requirements

**Functional**
1. Merchant payment intent create kare, status API + webhook se
2. Customer card/UPI/netbanking se pay kare (PSP ke through)
3. Merchant full/partial refund kare
4. Finance/ops ledger me har money movement dekhe, PSP se daily reconcile

**Out of scope:** fraud engine, FX, payouts detail, apna acquiring.

**Non-functional — priority order me.** Ye order har aage ke decision ki reedh hai, isliye soch-samajh ke bolo:
1. **Correctness sabse upar.** Paise ka exactly-once *effect* hona chahiye — kabhi double charge nahi — aur ledger ke debits hamesha credits ke barabar. Baaki sab iske aage jhukta hai.
2. **Consistency.** Payment state aur ledger strongly consistent hone chahiye (aisa balance read nahi kar sakte jo "lagbhag theek" ho); webhooks aur analytics eventual chal sakte hain (seconds late theek).
3. **Durability + audit.** Ledger entries immutable aur kabhi delete nahi — regulator saalon baad bhi kisi transaction ke baare me pooch sakta hai.
4. **Availability.** Create/confirm pe 99.99%, par **doubt me fail-safe**: agar sure nahi, to charge ka risk lene se achha decline karo. Failed payment recoverable hai; galat charge nahi.
5. **Latency + scale.** API p99 < 300 ms (PSP time chhod ke), 10M payments/day, peak ~1.2K TPS. Dhyan do ye correctness se *neeche* hai — slow chalega, galat nahi.
6. **Security.** PCI DSS; card data tokenized taaki wo kabhi main system ko touch na kare.

**CAP choice:** state + ledger **CP**. Partition me write fail kar dena (idempotent retry safe hai) galat balance serve/record karne se behtar hai.

## Step 3: Estimation (sirf jo design badle)

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Throughput chhota hai — aur yahi asli insight hai.** 10M payments/day sirf **~115 TPS average** hai, aur 10x sale peak bhi **~1,200 TPS**. Per payment ~5–10 DB writes (intent, attempts, ledger entries, outbox) ke saath ye peak pe ~10K writes/sec — aaram se ek bada Postgres primary. To "scale ke liye NoSQL + Kafka" wala reflex yahan *galat* hai: kuch bhi humein SQL se nahi hatata, aur jaise hi SQL chhoda, wahi ACID guarantees chali jaati hain jo ledger ko correct banati hain. `merchant_id` se shard tabhi karte hain jab volume aakhir me force kare.
- **Jo cheez sach me badhti hai wo ledger hai.** Per payment ~4 entries matlab 40M rows/day, lagbhag 15B/year. Append-only hai, to monthly partitions use manageable rakhte hain — par isiliye sharding ki planning karte hain, throughput ke liye nahi.
- **PSP slow hai aur ye flow badal deta hai.** PSP call 1–5 sec leti hai, kabhi 30+. Kisi bhi volume pe itni der request thread open nahi rakh sakte, isliye flow ko **async + webhooks** hona hi hai — hum accept karte hain, PROCESSING return karte hain, aur outcome baad me jaante hain.

> **Bolo:** "Throughput chhota hai, isliye jaan-boojh ke SQL with ACID pe rehta hoon — yahan problem correctness hai, scale nahi, aur SQL chhodna matlab wahi guarantees fek dena jo mujhe chahiye."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Merchant | id, api_keys, webhook_url, settlement account |
| PaymentIntent | id, merchant_id, amount, currency, order_id, status, idempotency_key |
| PaymentAttempt | id, intent_id, method, psp, psp_reference, status (ek intent ke multiple attempts) |
| LedgerEntry | id, txn_id, account_id, debit/credit, amount, created_at (immutable) |
| Account (ledger) | customer_receivable, merchant_payable, psp_clearing, fees |
| Refund | id, intent_id, amount, status |
| IdempotencyRecord | key, merchant_id, request_hash, response, status |

```mermaid
erDiagram
  MERCHANT ||--o{ PAYMENT_INTENT : creates
  PAYMENT_INTENT ||--o{ PAYMENT_ATTEMPT : has
  PAYMENT_INTENT ||--o{ REFUND : refunds
  PAYMENT_ATTEMPT ||--o{ LEDGER_ENTRY : posts
  ACCOUNT ||--o{ LEDGER_ENTRY : holds
  MERCHANT ||--o{ IDEMPOTENCY_RECORD : keys
```

## Step 5: APIs

```http
POST /v1/payment_intents   {amount, currency, orderId}     → {intentId, clientSecret, status: CREATED}
     Header: Idempotency-Key: <uuid>
POST /v1/payment_intents/{id}/confirm  {paymentMethodToken} → {status: PROCESSING | REQUIRES_ACTION}
     Header: Idempotency-Key: <uuid>
GET  /v1/payment_intents/{id}                               → {status, amount, attempts}
POST /v1/refunds  {intentId, amount}                        → {refundId, status}
POST /internal/psp/webhook  (PSP → us, signed)              → 200
Outgoing: POST merchant.webhook_url {event: payment.succeeded, intentId}  (HMAC signed)
```

> **Bolo:** "Create aur confirm alag (3DS/OTP ya UPI approve beech me). Har mutating API pe Idempotency-Key mandatory."

## Step 6: High-level design

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har requirement se use todo. Isse interviewer ko dikhta hai ki tum component tabhi jodte ho jab koi concrete need maange.

**v1 — strawman.** Ek Payment Service, ek Postgres, aur ek PSP pe synchronous call. Ye chhote scale pe FR1–FR3 handle karta hai, aur shuru karne ki achhi jagah hai. Ab ise ek-ek requirement se todo:

1. **Card data store karna poore system ko PCI scope me kheench leta hai.** Agar card number hamare servers se behta hai, to *sab kuch* PCI audit scope me. → Card ko browser se seedha **Token Vault** me bhejo; baaki system sirf `tok_abc` dekhe.
2. **PSP 1–30 sec leta hai — sync call wo jhel nahi sakta.** Itni der thread open rakhna load pe gir jaata hai. → PSP call **async** karo: payment accept karo, PROCESSING return karo, aur result **webhook** se jaano, missed webhooks ke liye ek **status poller** backstop ke saath.
3. **Merchant ko reliably batana hai, aur uska endpoint ghanton down ho sakta hai.** Commit ke baad plain HTTP call, agar dono ke beech crash ho, to lost. → Event ko usi transaction me ek **outbox** me likho, phir **SQS** se relay karo retries (72 hr tak) + DLQ ke saath.
4. **Ek PSP ka outage hamara outage ban jaata hai.** Single vendor pe 99.99% impossible. → Aage ek **PSP Adapter + Router** lagao jo Razorpay / PayU / Cashfree ke beech fail over kare (9.7).
5. **Finance ko prove karna hai ki paisa kho nahi gaya.** → Ek daily **Reconciliation job** PSP ki settlement file ko hamare ledger se match kare.

Throughput kabhi v1 ko nahi todta — ~1.2K TPS pe ek Postgres primary kaafi hai. Isi reasoning se ye architecture banta hai:

```mermaid
flowchart LR
  M["Merchant backend"] --> G["API Gateway (auth, rate limit)"]
  CU["Customer checkout"] --> V["Token Vault (PCI zone)"]
  G --> P["Payment Service + ledger module"]
  P --> DB[("Postgres: payments, ledger, outbox")]
  P --> PA["PSP Adapter + Router"]
  PA --> PSP["PSP / Card network / UPI"]
  PSP -- "webhook" --> WH["Webhook Ingest"]
  WH --> P
  DB -- "outbox rows" --> OR["Outbox relay worker"]
  OR --> Q[["SQS merchant-events + DLQ"]]
  Q --> MW["Merchant Webhook Dispatcher"]
  S3[("S3 PSP settlement files")] --> RE["Reconciliation job (daily)"]
  RE --> DB
```

**Ek request ko diagram me chalao:**
1. **Tokenize.** `Customer checkout` raw card ko seedha `Token Vault` (alag PCI network) me bhejta hai aur `tok_abc` wapas paata hai. Card number merchant server ya baaki system ko kabhi touch nahi karta — aur yahi PCI scope chhota rakhta hai.
2. **Charge (write).** `Merchant backend` → `API Gateway` → `Payment Service`. **Ek Postgres transaction** me service intent row, ledger entries, aur ek outbox row likhta hai (idempotency `txn_id` pe), phir `PSP Adapter + Router` ke zariye `PSP` ko async call karta hai. Ledger aur state change saath commit hote hain, isliye crash kabhi "SUCCEEDED par ledger missing" nahi chhod sakta.
3. **Confirm (async).** `PSP` baad me `webhook` bhejta hai → `Webhook Ingest` signature verify + `psp_event_id` dedup karke `Payment Service` ko deta hai, jo intent ko SUCCEEDED/FAILED karta hai. Webhook na aaye to status poller use resolve karta hai.
4. **Merchant notify.** `Outbox relay worker` committed outbox rows padh kar `SQS merchant-events` me push karta hai → `Merchant Webhook Dispatcher` merchant ko retry ke saath deliver karta hai; haar ke baad event `DLQ` me jaata hai aur merchant phir bhi `GET` poll kar sakta hai.
5. **Reconcile.** Roz `Reconciliation job` `S3 PSP settlement files` padh kar har row ko `Postgres` ledger se match karta hai — last safety net jo missed webhook ya unresolved timeout pakadta hai.

**Kya kahan rehta hai, aur kyun:**
- **Token Vault** — raw card number, PCI zone me isolated. Bahar sab ko sirf token, to mehnga PCI audit poore platform ke bajaye ek chhoti service pe aata hai.
- **Payment Service + ledger module** — state machine, idempotency checks, aur ledger writes *saath* rehte hain thik isliye taaki ledger entry aur SUCCEEDED transition ek commit share karein. Ledger ko alag service me tabhi todte hain jab volume (~15B rows/yr) force kare, aur tab bhi outbox + unique `txn_id` se, kabhi distributed write se nahi.
- **Postgres** — source of truth. ACID aur unique constraints (idempotency key, `psp_ref`) ke liye chuna, jo asal me double charge rokte hain; ~10K writes/sec peak ek primary me aata hai.
- **PSP Adapter + Router** — multiple PSPs ke upar ek common interface, success-rate routing + failover ke saath, to kisi ek vendor ka outage hamara nahi (9.7).
- **Webhook Ingest** — alag rakha taaki sale-peak pe PSP callbacks ka burst merchant-facing API ko slow na kare; signature verify, dedup, aur jaldi 200.
- **Outbox relay + SQS** — ~2–3K msgs/sec ek consumer ke saath, jahan SQS ka built-in per-message retry + DLQ bilkul sahi hai. (*Honest note:* Kafka tabhi lenge jab 4–5 consumers jaise fraud aur analytics ko wahi stream replay ke saath chahiye ho.)
- **S3 PSP settlement files + Reconciliation job** — PSP ki daily file wo independent source of truth hai jisse hum khud ko check karte hain.

**Requirement → component map:** FR1 → Payment Service, Postgres, outbox/SQS/Dispatcher. FR2 → Vault, PSP Adapter, Webhook Ingest. FR3 → ledger reverse entries. FR4 → ledger + Recon.

## Step 7: Main flow: card payment

```mermaid
sequenceDiagram
  participant M as Merchant
  participant P as Payment Service
  participant DB as Postgres
  participant A as PSP Adapter
  participant X as PSP
  participant Q as Outbox relay + SQS
  M->>P: POST confirm, Idempotency-Key k1, token tok_abc
  P->>DB: INSERT idempotency k1 IN_PROGRESS, attempt PROCESSING
  P->>A: charge 500 INR, attempt_id a1 as PSP idempotency key
  A->>X: authorize and capture
  X-->>A: 202 accepted, pending
  P-->>M: status PROCESSING
  X-->>P: webhook: a1 SUCCEEDED
  P->>DB: BEGIN, attempt and intent SUCCEEDED, ledger entries, outbox row, COMMIT
  DB-->>Q: relay reads unpublished outbox row, sends to SQS
  Q-->>M: dispatcher sends webhook payment.succeeded
```

Webhook miss → **status poller** har 1–5 min `GET status(a1)`.

## Step 8: Data model & DB choice

Shuru karo ki har data ka use kya hai, aur store apne aap niklega — aur yahan jaan-boojh ke lagbhag sab kuch ek hi jagah aata hai:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Payment intents + attempts | strong-consistent read/write, unique keys, state transitions | **Postgres** | ACID + unique constraints hi double charge rokte hain |
| Idempotency keys | per request unique insert, retry pe saved response read | **Postgres** (same DB) | unique constraint *hi* dedup mechanism hai |
| Ledger entries | append-only, state change ke saath atomic commit zaroori | **Postgres** (same DB) | ek transaction = ledger aur status diverge nahi ho sakte |
| Outbox events | transaction ke saath write, commit hone pe relay | **Postgres** (same DB) | "commit aur event" saath hone ki guarantee |
| PSP settlement files | din me ek baar recon bulk read | **S3** | sasta, immutable, batch job ke liye perfect |

```sql
payment_intents(id PK, merchant_id, amount BIGINT, currency, status, order_id,
                UNIQUE(merchant_id, idempotency_key), version, created_at)
payment_attempts(id PK, intent_id FK, psp, psp_ref UNIQUE, status, created_at)
idempotency_keys(merchant_id, key, request_hash, response_json, status, PRIMARY KEY(merchant_id, key))
ledger_entries(id PK, txn_id, account_id, direction DEBIT|CREDIT, amount BIGINT, created_at)
  -- rule: SUM(debit) = SUM(credit) per txn_id, rows never UPDATE ya DELETE
outbox(id PK, aggregate_id, event_type, payload, published BOOL)
```

- **Postgres** (ya MySQL) har transactional cheez ke liye. Paisa **BIGINT paise me** (₹500 = 50000), kabhi float nahi — float rounding errors laata hai, aur paisa round nahi kar sakte.
- Ledger *usi* DB me rehta hai taaki ek transaction status change aur uski entries dono cover kare; monthly partitions 15B-rows/year table ko manageable rakhte hain. Jab ek primary aakhir me chhota pade, `merchant_id` se shard karo.
- Relay `published=false` rows padhta hai, SQS me push karta hai, aur mark karta hai; crash pe resend ho sakta hai, isliye dispatcher event id se dedup karta hai.

**NoSQL kyun nahi, ya ledger ko alag DB me kyun nahi todte?** Kyunki is poore system ki asli value yahi hai ki ledger entry aur SUCCEEDED transition *saath* commit hote hain. Jaise hi ledger kisi alag store me gaya — Cassandra, DynamoDB, ya alag Postgres bhi — paisa consistent rakhne ke liye distributed transaction ya saga chahiye, aur beech me crash se payment succeeded mark ho sakta hai bina ledger record ke (ya ulta). Sab kuch ek ACID database me rakhna ye bug-class structurally impossible bana deta hai. Postgres se sirf settlement files bahar jaati hain, jo read-only, bulk hain aur sasti S3 pe hi theek hain.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Idempotency: double charge kaise rokoge?
**Kaunsi requirement:** retries ke bawajood exactly-once effect.
Retries yahan edge case nahi hain — timeout *hamesha* client ko retry karwata hai, to system ko repeated request harmless banana hi hai. Hum ye layers me karte hain, har ek wo window band karti hai jo pichli nahi kar sakti:
1. Caller ki `Idempotency-Key` `(merchant_id, key)` pe unique insert banti hai. Naya ho to process karke end me response save karte hain.
2. Unique violation matlab ye key pehle dekhi — to status pe branch karte hain: `IN_PROGRESS` = 409 "retry later", `DONE` = **saved response** (retry ko original result dikhe), aur same key pe alag request-body hash = 422 (client ne ek key dusre payment ke liye reuse ki).
3. PSP ko hum apna `attempt_id` *uski* idempotency key ke roop me dete hain, to PSP ko hamara apna retry bhi double charge nahi kar sakta.
4. PSP ke webhooks bhi duplicate ho sakte hain, isliye `psp_event_id` unique hai aur transitions idempotent (SUCCEEDED → SUCCEEDED no-op).

> **Bolo:** "Exactly-once *delivery* possible nahi; at-least-once retries + idempotent processing exactly-once *effect* dete hain, aur paise ke liye wahi maayne rakhta hai."

**Trade-off:** per request ek extra write, aur idempotency keys 24 hr–7 din store.

### 9.2 Payment state machine
**Kaunsi requirement:** timeouts me bhi correctness.
```mermaid
flowchart LR
  CR["CREATED"] --> PR["PROCESSING"]
  PR --> RA["REQUIRES_ACTION (OTP/3DS)"]
  RA --> PR
  PR --> SU["SUCCEEDED"]
  PR --> FA["FAILED"]
  PR --> UN["UNKNOWN (timeout)"]
  UN --> SU
  UN --> FA
  SU --> RF["REFUNDED / PARTIALLY_REFUNDED"]
```
- Transitions sirf allowed edges pe chalte hain, WHERE clause me enforce: `UPDATE ... SET status='SUCCEEDED' WHERE id=? AND status IN ('PROCESSING','UNKNOWN')`. Optimistic aur race-safe — do webhooks dono "jeet" nahi sakte.
- Jo state kaam ki hai wo **UNKNOWN** hai: timeout fail nahi hai. Timeout ko FAILED maan ke retry karna hi double charge ka raasta hai. Isliye timeout pe UNKNOWN jaate hain, kuch naya charge nahi karte, aur poller ya recon use SUCCEEDED/FAILED me resolve karta hai.

**Trade-off:** UNKNOWN resolve me minutes, tab tak customer "processing" dekhta hai.

### 9.3 Double-entry ledger
**Kaunsi requirement:** ledger kabhi galat na ho, aur har rupaya auditable.
Ledger system ka financial source of truth hai, isliye ek invariant pe bana hai: har money movement ek **txn** hai jisme kam se kam do entries, aur debits hamesha credits ke barabar. Ek successful ₹500 card payment, jaise, `debit psp_clearing 500, credit merchant_payable 490, credit fees_revenue 10` post karta hai — jo paisa aata hai wo merchant ke balance aur hamari fee revenue me poora account ho jaata hai. Refund purani rows edit nahi karta; wo **reversing entries** likhta hai, jo poora audit trail bachata hai. Balance phir bas entries ka sum hai (optionally ek materialized table me jo usi transaction me update ho). Ek nightly job invariant re-check karta hai — per txn debit = credit, aur poora system zero pe net ho — aur kuch galat ho to alert karta hai.

### 9.4 Saga across Order and Payment
**Kaunsi requirement:** do services ke beech consistency, bina 2PC.
Order (Swiggy) aur Payment alag services alag databases ke saath, to koi ek transaction dono ko span nahi karta. Hum unhe **choreography** se coordinate karte hain: Order `PENDING_PAYMENT` se shuru hota hai, payment succeed ho to `CONFIRMED` jaata hai; payment fail ho to `CANCELLED`. Dilchasp case wo hai jab payment succeed ho gaya par order *fulfil nahi ho sakta* (restaurant band) — tab compensating action ek **refund** hai. Ye events **outbox** se jaate hain (→ SQS → webhook → Order Service), to commit aur event ya dono hote hain ya koi nahi. 2PC/XA jaan-boojh ke avoid karte hain: PSP hamare transaction me nahi aata, aur two-phase commit blocking hai with coordinator jo single point of failure ban jaata hai.

**Trade-off:** har failure path ke liye explicit compensation logic likhna padta hai.

### 9.5 Reconciliation
**Kaunsi requirement:** prove karna ki paisa chupchap kho na jaye.
Upar sab ke bawajood, hamari view aur PSP ki view drift kar sakti hain — webhook miss ho jaye, timeout resolve na ho — isliye recon last safety net hai. Roz PSP ki settlement file aati hai (SFTP/API → S3), aur hum har row ko `psp_ref` se apne attempts aur ledger se match karte hain. Matches teen buckets me girte hain: **matched** (happy path); **hamare paas hai, PSP ke paas nahi** (UNKNOWN jo asal me fail hua — hum use failed mark karte hain); aur **PSP ke paas hai, hamare paas nahi** (missed webhook jo succeed hua, jise hum complete karte hain, ya auto-refund ka paisa). Koi amount mismatch manual ops queue me jaata hai.

**Trade-off:** mismatch T+1 pe surface hota hai, real-time nahi.

### 9.6 PCI aur tokenization
**Kaunsi requirement:** minimal scope ke saath PCI DSS compliance.
Poora trick card number ko hamare systems se bilkul bahar rakhna hai. Checkout pe card iframe/SDK se **seedha Vault** jaata hai — merchant ke apne server pe bhi nahi. Vault use HSM se encrypt karke `tok_abc` return karta hai; baaki har service sirf token ke saath kaam karti hai, to mehnga PCI audit poore platform ke bajaye ek chhote vault pe aata hai. Network tokenization (Visa/Mastercard) aur RBI card-on-file rules bhi yahin.

### 9.7 Multiple payment gateways: routing (Juspay jaisa)
**Kaunsi requirement:** 99.99% availability aur behtar success rate.
Bade merchants (Swiggy, Flipkart): **orchestration layer** har payment ke liye Razorpay / PayU / Cashfree / bank direct me se best route.

- **Inputs:** method, issuer bank, card network, UPI app (PhonePe/GPay), amount. Score = **success rate** (top weight) + **cost** (MDR) + **health**. Merchant rules: "HDFC credit → PayU", "₹1 lakh+ → bank direct".
- **Success rate:** `(psp, bank, method)` ka **sliding window** (5–15 min), Redis per-minute counters → saare routers same stats (~1.2K updates/sec). Redis down → static rules. Low traffic → global average; ~5% exploration.
- **Circuit breaker:** success rate gire / timeouts → **OPEN** (dusra PSP) → **HALF_OPEN** (thoda traffic) → CLOSED.
- **Dusre PSP pe retry sirf jab safe:**
  - Safe: clear **FAILED** (decline, connection refused, PSP tak nahi pahuncha) → naya `PaymentAttempt` + attempt_id.
  - Unsafe: **timeout / UNKNOWN** → retry = **double debit** risk. Pehle resolve.
  - Ek intent = max ek `PROCESSING` attempt (DB constraint), ek SUCCEEDED. Do success → doosre ka auto refund.
- **Apna vault zaroori:** PSP vault ka card sirf usi PSP pe; apna vault / network tokens → koi bhi PSP.

```mermaid
flowchart LR
  P["Payment Service"] --> R["Router: rules + success rate"]
  SR[("Redis sliding window stats")] --> R
  R --> CB{"Circuit breaker healthy?"}
  CB -- "yes" --> A1["Razorpay"]
  CB -- "no, failover" --> A2["PayU"]
  R --> A3["Cashfree or bank direct"]
  A1 -- "result" --> SR
  A2 -- "result" --> SR
```

> **Bolo:** "Router success rate, cost, health se PSP chunta hai; dusre PSP pe retry sirf definite failure pe, timeout pe nahi."

**Trade-off:** har PSP ka contract + settlement file bhi.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Postgres (ACID), ledger same DB** | Ledger + status ek commit, ~10K writes/sec | **Cassandra/DynamoDB:** weak transactions. **Alag Ledger Service:** distributed write. Sacrifice: primary write limit |
| **Idempotency key table** | Retry pe same result | **Client pe trust:** timeout pe retry hoga hi. Sacrifice: extra write |
| **Double-entry append-only ledger** | Har paisa traceable, audit | **Sirf `balance` column:** history nahi. Sacrifice: 3–4x rows |
| **Saga + outbox** | Decoupled, compensation se recover | **2PC/XA:** PSP support nahi, blocking, coordinator SPOF. Sacrifice: seconds eventual |
| **Outbox relay → SQS** | ~2–3K msgs/sec, retry + DLQ built-in | **Kafka:** overkill, no per-message retry. **HTTP after commit:** crash pe event lost. Sacrifice: ~1 sec delay |
| **Async PSP + webhooks + poller** | Slow PSP pe threads block nahi | **Sync wait 30 sec:** threads khatam. Sacrifice: merchant PROCESSING handle kare |
| **Token vault** | PCI scope ek chhoti service | **Card data main DB me:** poora system PCI scope. Sacrifice: extra hop + HSM |
| **Explicit UNKNOWN state** | Timeout pe galat assumption nahi | **Timeout = FAILED:** retry pe double charge. Sacrifice: minutes tak pending |
| **Multi-PSP routing (Redis stats)** | Failover, success rate + cost | **Single PSP:** uska outage = hamara. **Per-instance stats:** alag view. Sacrifice: kai integrations |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| PSP timeout | Charge hua ya nahi, pata nahi | UNKNOWN, poller + recon (9.2) |
| Webhook miss | Paisa kata, status PROCESSING | Status poller + daily recon |
| Payment Service crash | Half-done state | Transaction + outbox, `IN_PROGRESS` se resume |
| Merchant endpoint down | Update nahi pahuncha | SQS backoff 24–72 hrs → DLQ, merchant GET poll |
| Outbox relay down | Webhooks late, paisa safe | `published=false` se resume, lag alert |
| Ledger imbalance | Paisa mismatch | Nightly invariant check, alert, ops queue |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Fraud engine:** velocity, device fingerprint, ML score confirm se pehle.
- **Multi-region active-passive:** ledger ek primary region, DR me sync replica.
- **Dedicated immutable ledger store** (TigerBeetle / QLDB style) jab scale bade.
- **ML routing:** bandit model, per-payment PSP success probability.

## Step 13: Interviewer ke likely follow-up sawal

- "Exactly-once kaise?" → At-least-once + idempotent consumers + unique constraints = exactly-once effect
- "Ledger me galti?" → Edit nahi, reversal entry
- "Paise ke liye float kyun nahi?" → Rounding errors; smallest unit BIGINT
- **Senior signal:** khud bolo: sabse bada risk PSP timeout pe double debit (UNKNOWN, cross-PSP retry nahi); sale peak pe `psp_clearing` jaise global account ka balance row hot. Fix: append-only entries + periodic rollup, per-PSP UNKNOWN count alert.

## 2-minute recap (interview se pehle ye padho)

> Postgres ACID. Create + confirm pe Idempotency-Key (`(merchant_id, key)` unique). State machine, timeout → UNKNOWN. PSP ko attempt_id key; result webhook (dedup) + poller. Double-entry ledger, status ke same transaction me. Outbox → SQS → merchant webhooks. Order saga, fail → refund. Daily recon. Card sirf vault me.

## Checklist

- [ ] Payment intent create + confirm flow bina dekhe bata sakta hoon
- [ ] Idempotency key ka poora logic (IN_PROGRESS, DONE, hash mismatch) samjha sakta hoon
- [ ] Payment state machine aur UNKNOWN state ka role bata sakta hoon
- [ ] Double-entry ledger ka example entries ke saath likh sakta hoon
- [ ] Saga + outbox se order aur payment consistent rakhna explain kar sakta hoon
- [ ] Reconciliation ke teen mismatch buckets bata sakta hoon
- [ ] Tokenization se PCI scope kaise chhota hota hai samjha sakta hoon
- [ ] SQL kyun aur 2PC kyun nahi, ye trade-off bol sakta hoon
