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

"Payment system" dus cheezein matlab rakh sakta hai; galat assumption poora interview barbaad kar deta hai. Har jawab architecture badalta hai:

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

**Non-functional — priority order me** (har aage ke decision ki reedh):
1. **Correctness sabse upar** — paise ka exactly-once *effect* ho (kabhi double charge nahi) aur ledger debits hamesha credits ke barabar. Baaki sab iske aage jhukta hai.
2. **Consistency** — payment state + ledger strongly consistent ("lagbhag theek" balance nahi); webhooks + analytics eventual chal sakte hain.
3. **Durability + audit** — ledger entries immutable, kabhi delete nahi; regulator saalon baad pooch sakta hai.
4. **Availability** — create/confirm pe 99.99%, par **doubt me fail-safe**: sure nahi to charge ka risk lene se achha decline. Failed payment recoverable; galat charge nahi.
5. **Latency + scale** — API p99 < 300 ms (PSP time chhod ke), 10M payments/day, peak ~1.2K TPS. Ye correctness se *neeche* hai — slow chalega, galat nahi.
6. **Security** — PCI DSS; card data tokenized, kabhi main system ko touch na kare.

**CAP choice:** state + ledger **CP**. Partition me write fail kar dena (idempotent retry safe hai) galat balance serve/record karne se behtar hai.

## Step 3: Estimation (sirf jo design badle)

- **Throughput chhota hai — yahi asli insight hai.** 10M payments/day = **~115 TPS avg**, 10x sale peak = **~1,200 TPS**. Per payment ~5–10 DB writes se peak pe ~10K writes/sec — ek bada Postgres primary. To "scale ke liye NoSQL + Kafka" reflex yahan *galat* hai: kuch bhi SQL se nahi hatata, aur SQL chhoda to wahi ACID chala jaata hai jo ledger ko correct banata hai. `merchant_id` se shard tabhi jab volume force kare.
- **Jo sach me badhta hai wo ledger hai.** ~4 entries/payment = 40M rows/day ≈ 15B/year. Append-only → monthly partitions; isiliye sharding plan karte hain, throughput ke liye nahi.
- **PSP slow hai → flow badal deta hai.** PSP call 1–5 sec, kabhi 30+. Itni der thread open nahi rakh sakte → **async + webhooks**: accept, PROCESSING return, outcome baad me.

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
  MERCHANT {
    string id PK
    string webhook_url
  }
  PAYMENT_INTENT {
    string id PK
    string merchant_id FK
    int amount
    string status
  }
  PAYMENT_ATTEMPT {
    string id PK
    string intent_id FK
    string psp_reference
    string status
  }
  REFUND {
    string id PK
    string intent_id FK
    int amount
    string status
  }
  ACCOUNT {
    string account_id PK
    string type
  }
  LEDGER_ENTRY {
    string id PK
    string txn_id FK
    string account_id FK
    int amount
  }
  IDEMPOTENCY_RECORD {
    string key PK
    string merchant_id FK
    string request_hash
  }
  MERCHANT ||--o{ PAYMENT_INTENT : "creates (merchant_id)"
  PAYMENT_INTENT ||--o{ PAYMENT_ATTEMPT : "has (intent_id)"
  PAYMENT_INTENT ||--o{ REFUND : "refunds (intent_id)"
  PAYMENT_ATTEMPT ||--o{ LEDGER_ENTRY : "posts (txn_id)"
  ACCOUNT ||--o{ LEDGER_ENTRY : "holds (account_id)"
  MERCHANT ||--o{ IDEMPOTENCY_RECORD : "keys (merchant_id)"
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

Sabse simple cheez banao, phir har requirement se use todo.

**v1 — strawman.** Ek Payment Service, ek Postgres, ek PSP pe synchronous call. Chhote scale pe FR1–FR3 handle karta hai. Ab ise todo:

1. **Card data store karna poore system ko PCI scope me kheench leta hai.** → Card ko browser se seedha **Token Vault** me bhejo; baaki system sirf `tok_abc` dekhe.
2. **PSP 1–30 sec leta hai — sync call jhel nahi sakta.** → PSP call **async**: accept, PROCESSING return, result **webhook** se, missed webhooks ke liye **status poller** backstop.
3. **Merchant ko reliably batana hai, uska endpoint ghanton down ho sakta hai.** Commit ke baad plain HTTP crash pe lost. → Event usi transaction me **outbox** me likho, phir **SQS** se relay (72 hr tak) + DLQ.
4. **Ek PSP ka outage hamara outage ban jaata hai.** → Ek **PSP Adapter + Router** jo Razorpay / PayU / Cashfree ke beech fail over kare (9.7).
5. **Finance ko prove karna hai ki paisa kho nahi gaya.** → Daily **Reconciliation job** PSP ki settlement file ko ledger se match kare.

Throughput kabhi v1 ko nahi todta — ~1.2K TPS pe ek Postgres primary kaafi. Isse ye architecture banta hai:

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

**Flow:** `Customer checkout` raw card seedha `Token Vault` (alag PCI network) me bhejta hai, `tok_abc` paata hai — card number merchant server ya system ko kabhi touch nahi karta. Charge: `Merchant backend` → `API Gateway` → `Payment Service`, jo **ek Postgres transaction** me intent row, ledger entries, aur outbox row likhta hai (idempotency `txn_id` pe), phir `PSP Adapter + Router` se `PSP` ko async call — crash kabhi "SUCCEEDED par ledger missing" nahi chhod sakta. Confirm: `PSP` baad me `webhook` bhejta hai → `Webhook Ingest` signature verify + `psp_event_id` dedup → `Payment Service` → SUCCEEDED/FAILED; webhook na aaye to status poller resolve karta hai. Notify: `Outbox relay` committed rows padh kar `SQS merchant-events` → `Merchant Webhook Dispatcher` retry ke saath deliver, phir `DLQ` (merchant phir bhi `GET` poll kar sakta hai). Reconcile: daily `Reconciliation job` `S3 PSP settlement files` ko ledger se match karta hai — last safety net.

**Kya kahan rehta hai:** **Token Vault** — raw card PCI zone me isolated; bahar sab ko sirf token, to PCI audit ek chhoti service pe. **Payment Service + ledger module** — state machine, idempotency, ledger writes *saath* taaki ledger entry aur SUCCEEDED transition ek commit share karein; ledger ko alag tabhi todte hain jab ~15B rows/yr force kare, aur tab bhi outbox + unique `txn_id` se, kabhi distributed write nahi. **Postgres** — source of truth; ACID + unique constraints (idempotency key, `psp_ref`) double charge rokte hain; ~10K writes/sec peak ek primary me. **PSP Adapter + Router** — PSPs ke upar common interface, success-rate routing + failover (9.7). **Webhook Ingest** — alag taaki callback burst merchant API ko slow na kare; verify, dedup, jaldi 200. **Outbox relay + SQS** — ~2–3K msgs/sec, ek consumer; SQS ka per-message retry + DLQ bilkul sahi. (*Honest note:* Kafka tabhi jab 4–5 consumers jaise fraud/analytics ko stream replay ke saath chahiye.) **S3 settlement files + Reconciliation** — PSP ki daily file independent source of truth.

**Requirement → component:** FR1 → Payment Service, Postgres, outbox/SQS/Dispatcher. FR2 → Vault, PSP Adapter, Webhook Ingest. FR3 → ledger reverse entries. FR4 → ledger + Recon.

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

Shuru karo ki har data ka use kya hai; yahan jaan-boojh ke lagbhag sab kuch ek hi jagah aata hai:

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

- **Postgres** (ya MySQL) har transactional cheez ke liye. Paisa **BIGINT paise me** (₹500 = 50000), kabhi float nahi — float round karta hai, aur paisa round nahi kar sakte.
- Ledger *usi* DB me taaki ek transaction status change aur entries dono cover kare; monthly partitions 15B-rows/year table ko manageable rakhte hain. Ek primary chhota pade to `merchant_id` se shard.
- Relay `published=false` rows padhta hai, SQS me push, mark karta hai; crash pe resend ho sakta hai, isliye dispatcher event id se dedup karta hai.

**NoSQL kyun nahi, ya alag ledger DB kyun nahi?** Asli value yahi hai ki ledger entry aur SUCCEEDED transition *saath* commit hote hain. Ledger kisi alag store me gaya (Cassandra, DynamoDB, ya alag Postgres bhi) → distributed transaction ya saga chahiye, aur beech me crash se payment succeeded bina ledger record ke (ya ulta). Ek ACID DB ye bug-class structurally impossible bana deta hai. Postgres se sirf read-only bulk settlement files bahar jaati hain — wo sasti S3 pe theek hain.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Idempotency: double charge kaise rokoge?
**Kaunsi requirement:** retries ke bawajood exactly-once effect.
Timeout *hamesha* client ko retry karwata hai, to repeated request ko harmless banana hi hai. Layers me, har ek wo window band karti hai jo pichli nahi:
1. Caller ki `Idempotency-Key` → `(merchant_id, key)` pe unique insert. Naya ho to process karke end me response save.
2. Unique violation = pehle dekhi → status pe branch: `IN_PROGRESS` = 409 "retry later", `DONE` = **saved response**, same key pe alag request-body hash = 422 (key dusre payment ke liye reuse ki).
3. PSP ko apna `attempt_id` *uski* idempotency key ke roop me dete hain, to hamara apna retry bhi double charge nahi kar sakta.
4. PSP webhooks bhi duplicate ho sakte hain → `psp_event_id` unique, transitions idempotent (SUCCEEDED → SUCCEEDED no-op).

> **Bolo:** "Exactly-once *delivery* possible nahi; at-least-once retries + idempotent processing exactly-once *effect* dete hain, aur paise ke liye wahi maayne rakhta hai."

**Trade-off:** per request ek extra write, aur idempotency keys 24 hr–7 din store.

### 9.2 Payment state machine
**Kaunsi requirement:** timeouts me correctness.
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
- Transitions sirf allowed edges pe, WHERE clause me enforce: `UPDATE ... SET status='SUCCEEDED' WHERE id=? AND status IN ('PROCESSING','UNKNOWN')` — optimistic aur race-safe, do webhooks dono jeet nahi sakte.
- Jo state kaam ki hai wo **UNKNOWN** hai: timeout fail nahi. Timeout ko FAILED maan ke retry karna hi double charge ka raasta hai. Timeout pe UNKNOWN, kuch naya charge nahi, poller ya recon SUCCEEDED/FAILED me resolve kare.

**Trade-off:** UNKNOWN resolve me minutes, tab tak customer "processing" dekhta hai.

### 9.3 Double-entry ledger
**Kaunsi requirement:** ledger kabhi galat na ho, har rupaya auditable.
Ek invariant: har money movement ek **txn** hai jisme ≥2 entries, debits hamesha credits ke barabar. Successful ₹500 card payment `debit psp_clearing 500, credit merchant_payable 490, credit fees_revenue 10` post karta hai — aaya paisa merchant balance aur fee revenue me poora account. Refund purani rows edit nahi karta; **reversing entries** likhta hai, audit trail bachta hai. Balance = entries ka sum (optionally usi transaction me update hone wali materialized table). Nightly job per txn debit = credit aur system zero pe net re-check karta hai, drift pe alert.

### 9.4 Saga across Order and Payment
**Kaunsi requirement:** do services ke beech consistency, bina 2PC.
Order (Swiggy) aur Payment alag services/DBs — koi ek transaction dono ko span nahi karta. **Choreography** se coordinate: Order `PENDING_PAYMENT` se shuru → success pe `CONFIRMED`, fail pe `CANCELLED`. Dilchasp case: payment succeed par order fulfil nahi ho sakta (restaurant band) → compensating action **refund**. Events **outbox** se jaate hain (→ SQS → webhook → Order Service), to commit aur event ya dono ya koi nahi. 2PC/XA avoid: PSP transaction me nahi aata, aur 2PC blocking hai with coordinator SPOF.

**Trade-off:** har failure path ke liye explicit compensation logic.

### 9.5 Reconciliation
**Kaunsi requirement:** prove karna ki paisa chupchap kho na jaye.
Hamari view aur PSP ki drift kar sakti hain (webhook miss, timeout unresolved) → recon last safety net. Roz PSP ki settlement file aati hai (SFTP/API → S3); har row ko `psp_ref` se apne attempts + ledger se match karte hain. Teen buckets: **matched** (happy path); **hamare paas hai, PSP ke paas nahi** (UNKNOWN jo asal me fail hua → failed mark); **PSP ke paas hai, hamare paas nahi** (missed webhook jo succeed → complete karo, ya auto-refund). Amount mismatch → manual ops queue.

**Trade-off:** mismatch T+1 pe surface, real-time nahi.

### 9.6 PCI aur tokenization
**Kaunsi requirement:** minimal scope ke saath PCI DSS.
Card number ko systems se bilkul bahar rakho. Checkout pe card iframe/SDK se **seedha Vault** — merchant ke apne server pe bhi nahi. Vault HSM se encrypt karke `tok_abc` return; baaki har service sirf token, to PCI audit ek chhote vault pe. Network tokenization (Visa/Mastercard) aur RBI card-on-file rules bhi yahin.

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
