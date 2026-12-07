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

**In one line:** a merchant's (Swiggy) customer pays by card/UPI/netbanking, we collect the money through a PSP, record every movement in a ledger, and settle to the merchant. The whole interview comes down to one promise: **money is never charged twice and never lost — even when a request times out, a process crashes mid-flight, or the client retries.**

**What the interviewer is really testing:** can you turn "just charge the card" into a correctness-first system — idempotent writes, an explicit payment state machine that treats a timeout as *unknown* not *failed*, a double-entry ledger that always balances, async PSP handling via webhooks, and daily reconciliation to catch anything the two sides disagree on.

---

## Step 1: Clarify with the interviewer (3–5 min)

"Payment system" can mean a dozen things; the wrong assumption wastes the interview. Each answer changes the architecture:

| You ask | Typical answer | Why it changes the design |
|---|---|---|
| "Gateway or an e-commerce payment module?" | Gateway: merchant pay-in | We need merchant APIs, webhooks, and settlement — not a checkout UI |
| "Process cards/UPI ourselves or via a PSP/acquirer?" | External PSP / bank | A PSP adapter and async callbacks, not direct card-network integration |
| "Do we store card data?" | No, tokenization | Keeps PCI scope tiny — a separate vault, the rest sees only a token |
| "Refunds, payouts in scope?" | Refunds yes, payouts brief | Refunds are reverse entries in the ledger |
| "OK if money shows wrong?" | Not at all | SQL + ACID; consistency wins over availability |
| "Scale?" | ~10M payments/day, 10x at sales | Writes are modest — one Postgres primary now, merchant sharding later |
| "Multi-currency, fraud?" | Brief / out of scope | Acknowledge and move on |

> **Say:** "Correctness comes first: idempotent writes, an explicit payment state machine, a double-entry ledger, and daily reconciliation to catch PSP mismatches. Throughput is modest, so the hard part is never money, not scale."

## Step 2: Requirements

**Functional**
1. Merchant creates a payment intent, gets status via API + webhook
2. Customer pays by card/UPI/netbanking (through a PSP)
3. Merchant issues full/partial refunds
4. Finance/ops see every money movement in a ledger, reconcile daily with the PSP

**Out of scope:** fraud engine, FX, payout details, our own acquiring.

**Non-functional — in priority order** (the spine of every later decision):
1. **Correctness above all** — money has an exactly-once *effect* (never a double charge) and ledger debits always equal credits. Everything else bends to this.
2. **Consistency** — payment state + ledger strongly consistent (no "mostly right" balance); webhooks and analytics can be eventual.
3. **Durability + audit** — ledger entries immutable, never deleted; a regulator may ask years later.
4. **Availability** — 99.99% on create/confirm, but **fail-safe when in doubt**: decline rather than risk charging. A failed payment is recoverable; a wrong charge is not.
5. **Latency + scale** — API p99 < 300 ms excl. PSP time, 10M payments/day, peak ~1.2K TPS. Sits *below* correctness — rather slow than wrong.
6. **Security** — PCI DSS; card data tokenized, never touches our main system.

**CAP choice:** the state and ledger are **CP**. During a partition we'd rather fail the write (an idempotent retry is safe) than serve or record a wrong balance.

## Step 3: Estimation — only the numbers that change the design

- **Throughput is small — the key insight.** 10M payments/day = **~115 TPS avg**, 10x sale peak = **~1,200 TPS**. At ~5–10 DB writes/payment that's ~10K writes/sec peak — one large Postgres primary. So the "NoSQL + Kafka for scale" reflex is *wrong*: nothing forces us off SQL, and off SQL we lose the ACID that keeps the ledger correct. Shard by `merchant_id` only when volume eventually demands.
- **The ledger is what actually grows.** ~4 entries/payment = 40M rows/day ≈ 15B/year. Append-only → monthly partitions; this is why we plan for sharding, not throughput.
- **The PSP is slow → reshapes the flow.** A PSP call takes 1–5s, sometimes 30+. Can't hold a thread open that long → **async + webhooks**: accept, return PROCESSING, learn the outcome later.

> **Say:** "The throughput is small, so I deliberately stay on SQL with ACID — the problem here is correctness, not scale, and leaving SQL would throw away exactly the guarantees I need."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Merchant | id, api_keys, webhook_url, settlement account |
| PaymentIntent | id, merchant_id, amount, currency, order_id, status, idempotency_key |
| PaymentAttempt | id, intent_id, method, psp, psp_reference, status (one intent, multiple attempts) |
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

> **Say:** "Create and confirm are separate (3DS/OTP or UPI approval happens in between). Idempotency-Key is mandatory on every mutating API."

## Step 6: High-level design

Start with the simplest thing that works, then let each requirement knock it over.

**v1 — strawman.** A Payment Service, one Postgres, a synchronous call to one PSP. Handles FR1–FR3 at small scale. Now break it:

1. **Storing card data drags everything into PCI scope.** → Send the card from the browser straight to a **Token Vault**; the rest only sees `tok_abc`.
2. **PSP takes 1–30s — a sync call can't survive it.** → Make the PSP call **async**: accept, return PROCESSING, learn the result via **webhook**, with a **status poller** backstop for missed webhooks.
3. **Merchant must be told reliably, their endpoint may be down for hours.** A plain HTTP call after commit is lost on crash. → Write the event to an **outbox** in the same transaction, relay via **SQS** with retries (up to 72 hr) + DLQ.
4. **One PSP's outage becomes ours.** → A **PSP Adapter + Router** that fails over between Razorpay / PayU / Cashfree (9.7).
5. **Finance must prove no money went missing.** → A daily **Reconciliation job** matches the PSP's settlement file against our ledger.

Throughput never breaks v1 — at ~1.2K TPS one Postgres primary is plenty. That produces this architecture:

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

**Flow:** `Customer checkout` sends the raw card straight to the `Token Vault` (separate PCI network), gets `tok_abc` — the card never touches the merchant server or our system. Charge: `Merchant backend` → `API Gateway` → `Payment Service`, which in **one Postgres transaction** writes the intent row, ledger entries, and an outbox row (idempotent on `txn_id`), then calls the `PSP` async via the `PSP Adapter + Router` — so a crash can never leave "SUCCEEDED but ledger missing". Confirm: the `PSP` later sends a `webhook` → `Webhook Ingest` verifies signature, dedups on `psp_event_id`, hands to `Payment Service` → SUCCEEDED/FAILED; if no webhook, the status poller resolves it. Notify: `Outbox relay` reads committed rows → `SQS merchant-events` → `Merchant Webhook Dispatcher` delivers with retries, then `DLQ` (merchant can still poll `GET`). Reconcile: daily `Reconciliation job` matches `S3 PSP settlement files` against the ledger — the last safety net.

**What lives where:** **Token Vault** — raw card isolated in PCI zone; everything outside sees only the token, so the PCI audit covers one small service. **Payment Service + ledger module** — state machine, idempotency, ledger writes live *together* so the ledger entry and the SUCCEEDED transition share one commit; split the ledger out only when ~15B rows/yr forces it, and then via outbox + unique `txn_id`, never a distributed write. **Postgres** — source of truth; ACID + unique constraints (idempotency key, `psp_ref`) prevent double charges; ~10K writes/sec peak fits one primary. **PSP Adapter + Router** — common interface over PSPs, success-rate routing + failover (9.7). **Webhook Ingest** — separate so a callback burst can't slow the merchant API; verify, dedup, fast 200. **Outbox relay + SQS** — ~2–3K msgs/sec, one consumer; SQS's per-message retry + DLQ is exactly right. (*Honest note:* Kafka only when 4–5 consumers like fraud/analytics need the stream with replay.) **S3 settlement files + Reconciliation** — the PSP's daily file is the independent source of truth.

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

Webhook missed → **status poller** calls `GET status(a1)` every 1–5 min.

## Step 8: Data model & DB choice

Start from what each piece of data is used for; here almost everything lands in one place on purpose:

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Payment intents + attempts | strong-consistent read/write, unique keys, state transitions | **Postgres** | ACID + unique constraints are what prevent double charges |
| Idempotency keys | unique insert per request, read the saved response on retry | **Postgres** (same DB) | the unique constraint *is* the dedup mechanism |
| Ledger entries | append-only, must commit atomically with the state change | **Postgres** (same DB) | one transaction = ledger and status can't diverge |
| Outbox events | write with the transaction, relayed once committed | **Postgres** (same DB) | guarantees "commit and event" happen together |
| PSP settlement files | bulk read once a day by recon | **S3** | cheap, immutable, perfect for a batch job |

```sql
payment_intents(id PK, merchant_id, amount BIGINT, currency, status, order_id,
                UNIQUE(merchant_id, idempotency_key), version, created_at)
payment_attempts(id PK, intent_id FK, psp, psp_ref UNIQUE, status, created_at)
idempotency_keys(merchant_id, key, request_hash, response_json, status, PRIMARY KEY(merchant_id, key))
ledger_entries(id PK, txn_id, account_id, direction DEBIT|CREDIT, amount BIGINT, created_at)
  -- rule: SUM(debit) = SUM(credit) per txn_id, rows never UPDATE or DELETE
outbox(id PK, aggregate_id, event_type, payload, published BOOL)
```

- **Postgres** (or MySQL) for everything transactional. Money is **BIGINT in paise** (₹500 = 50000), never a float — floats round, and you can't round money.
- The ledger lives in the *same* DB so one transaction covers the status change and its entries; monthly partitions keep the 15B-rows/year table manageable. Shard by `merchant_id` when one primary is finally too small.
- The relay reads `published=false` rows, pushes to SQS, marks them; a crash can resend, so the dispatcher dedups by event id.

**Why not NoSQL or a separate ledger DB?** The whole value is that the ledger entry and the SUCCEEDED transition commit *together*. The moment the ledger lives elsewhere (Cassandra, DynamoDB, even a separate Postgres) you need a distributed transaction or saga, and a crash in between can leave a payment succeeded with no ledger record (or the reverse). One ACID DB makes that bug structurally impossible. Only the read-only bulk settlement files leave Postgres — those belong on cheap S3.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Idempotency: how will you stop a double charge?
**Requirement:** an exactly-once effect despite retries.
A timeout *always* makes the client retry, so a repeated request must be harmless. Layers, each closing a window the previous can't:
1. Caller's `Idempotency-Key` → unique insert on `(merchant_id, key)`. If new, process and save the response at the end.
2. Unique violation = seen before → branch on status: `IN_PROGRESS` → 409 "retry later", `DONE` → the **saved response**, a different request-body hash on the same key → 422 (key reused for a different payment).
3. Pass our `attempt_id` to the PSP as *its* idempotency key, so even our own retry to the PSP can't double charge.
4. PSP webhooks can duplicate → `psp_event_id` unique, transitions idempotent (SUCCEEDED → SUCCEEDED is a no-op).

> **Say:** "Exactly-once *delivery* is impossible; at-least-once retries plus idempotent processing give an exactly-once *effect*, which is what actually matters for money."

**Trade-off:** one extra write per request, and idempotency keys kept for 24 hr–7 days.

### 9.2 Payment state machine
**Requirement:** correctness under timeouts.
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
- Transitions only move along allowed edges, enforced in the WHERE clause: `UPDATE ... SET status='SUCCEEDED' WHERE id=? AND status IN ('PROCESSING','UNKNOWN')` — optimistic and race-safe, two webhooks can't both win.
- The state that earns its keep is **UNKNOWN**: a timeout is not a failure. Treating a timeout as FAILED and retrying is how you double charge. On a timeout → UNKNOWN, charge nothing new, let the poller or recon resolve to SUCCEEDED/FAILED.

**Trade-off:** UNKNOWN can take minutes to resolve, during which the customer sees "processing".

### 9.3 Double-entry ledger
**Requirement:** the ledger is never wrong, every rupee auditable.
One invariant: every money movement is a **txn** with ≥2 entries, debits always equal credits. A successful ₹500 card payment posts `debit psp_clearing 500, credit merchant_payable 490, credit fees_revenue 10` — the arriving money is fully accounted across the merchant's balance and our fee revenue. A refund never edits old rows; it writes **reversing entries**, preserving the audit trail. A balance is the sum of entries (optionally a materialized table updated in the same transaction). A nightly job re-checks debit = credit per txn and that the system nets to zero, alerting on drift.

### 9.4 Saga across Order and Payment
**Requirement:** consistency across two services without 2PC.
Order (Swiggy) and Payment are separate services/DBs — no single transaction spans both. Coordinate with **choreography**: Order starts `PENDING_PAYMENT` → `CONFIRMED` on success, `CANCELLED` on failure. The interesting case: payment succeeded but the order can't be fulfilled (restaurant closed) → compensating action is a **refund**. Events travel via the **outbox** (→ SQS → webhook → Order Service), so commit and event both happen or neither. Avoid 2PC/XA: the PSP can't join our transaction, and 2PC is blocking with a coordinator SPOF.

**Trade-off:** explicit compensation logic for every failure path.

### 9.5 Reconciliation
**Requirement:** proving money is never silently lost.
Our view and the PSP's can drift (missed webhook, unresolved timeout) → recon is the last safety net. Daily the PSP's settlement file arrives (SFTP/API → S3); match each row by `psp_ref` against our attempts + ledger. Three buckets: **matched** (happy path); **we have it, PSP doesn't** (an UNKNOWN that actually failed → mark failed); **PSP has it, we don't** (a missed webhook that succeeded → complete it, or auto-refund). Amount mismatch → manual ops queue.

**Trade-off:** mismatches surface at T+1, not real-time.

### 9.6 PCI and tokenization
**Requirement:** PCI DSS with minimal scope.
Keep the card number out of our systems entirely. At checkout the card goes via iframe/SDK **straight to the Vault** — not even to the merchant's server. The Vault HSM-encrypts it, returns `tok_abc`; every other service works only with the token, so the PCI audit covers one small vault. Network tokenization (Visa/Mastercard) and RBI card-on-file rules live here too.

### 9.7 Multiple payment gateways: routing (like Juspay)
**Requirement:** 99.99% availability and higher success rate.
Big merchants (Swiggy, Flipkart): an **orchestration layer** picks the best route per payment among Razorpay / PayU / Cashfree / bank direct.

- **Inputs:** method, issuer bank, card network, UPI app (PhonePe/GPay), amount. Score = **success rate** (top weight) + **cost** (MDR) + **health**. Merchant rules: "HDFC credit → PayU", "₹1 lakh+ → bank direct".
- **Success rate:** **sliding window** (5–15 min) per `(psp, bank, method)`, per-minute Redis counters → all routers see the same stats (~1.2K updates/sec). Redis down → static rules. Low traffic → global average; ~5% exploration.
- **Circuit breaker:** success rate drops / timeouts → **OPEN** (other PSP) → **HALF_OPEN** (a little traffic) → CLOSED.
- **Retry on another PSP only when safe:**
  - Safe: a clear **FAILED** (decline, connection refused, never reached the PSP) → new `PaymentAttempt` + attempt_id.
  - Unsafe: **timeout / UNKNOWN** → retry = **double debit** risk. Resolve first.
  - One intent = at most one `PROCESSING` attempt (DB constraint), one SUCCEEDED. Two successes → auto refund the second.
- **Own vault is a must:** a card in a PSP's vault works only on that PSP; own vault / network tokens → any PSP.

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

> **Say:** "The router picks a PSP by success rate, cost and health; retry on another PSP only on a definite failure, never on a timeout."

**Trade-off:** each PSP also brings a contract + settlement file.

## Step 10: Decision table (what we chose, why, and what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Postgres (ACID), ledger in same DB** | Ledger + status in one commit, ~10K writes/sec | **Cassandra/DynamoDB:** weak transactions. **Separate Ledger Service:** distributed write. Sacrifice: primary write limit |
| **Idempotency key table** | Same result on retry | **Trust the client:** retries happen on timeouts. Sacrifice: extra write |
| **Double-entry append-only ledger** | Every rupee traceable, auditable | **Only a `balance` column:** no history. Sacrifice: 3–4x rows |
| **Saga + outbox** | Decoupled, recover via compensation | **2PC/XA:** PSP doesn't support it, blocking, coordinator SPOF. Sacrifice: seconds eventual |
| **Outbox relay → SQS** | ~2–3K msgs/sec, retry + DLQ built in | **Kafka:** overkill, no per-message retry. **HTTP after commit:** event lost on crash. Sacrifice: ~1 sec delay |
| **Async PSP + webhooks + poller** | Slow PSP doesn't block threads | **Sync 30 sec wait:** threads run out. Sacrifice: merchant handles PROCESSING |
| **Token vault** | PCI scope is one small service | **Card data in main DB:** whole system in PCI scope. Sacrifice: extra hop + HSM |
| **Explicit UNKNOWN state** | No wrong assumption on timeout | **Timeout = FAILED:** retry double charges. Sacrifice: minutes pending |
| **Multi-PSP routing (Redis stats)** | Failover, success rate + cost | **Single PSP:** its outage = ours. **Per-instance stats:** views differ. Sacrifice: many integrations |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| PSP timeout | Unknown if charged | UNKNOWN, poller + recon (9.2) |
| Webhook missed | Money taken, status PROCESSING | Status poller + daily recon |
| Payment Service crash | Half-done state | Transaction + outbox, resume from `IN_PROGRESS` |
| Merchant endpoint down | Update not delivered | SQS backoff 24–72 hrs → DLQ, merchant polls GET |
| Outbox relay down | Webhooks late, money safe | Resume from `published=false`, lag alert |
| Ledger imbalance | Money mismatch | Nightly invariant check, alert, ops queue |

## Step 12: How to make it better (say this yourself at the end)

- **Fraud engine:** velocity, device fingerprint, ML score before confirm.
- **Multi-region active-passive:** ledger in one primary region, sync replica in DR.
- **Dedicated immutable ledger store** (TigerBeetle / QLDB style) as scale grows.
- **ML routing:** bandit model, per-payment PSP success probability.

## Step 13: Likely follow-up questions

- "How do you get exactly-once?" → At-least-once + idempotent consumers + unique constraints = exactly-once effect
- "Mistake in the ledger?" → Never edit, add a reversal entry
- "Why not float for money?" → Rounding errors; smallest unit as BIGINT
- **Senior signal:** raise on your own: the biggest risk is a double debit on PSP timeout (UNKNOWN, no cross-PSP retry); at sale peak the balance row of a global account like `psp_clearing` gets hot. Fix: append-only entries + periodic rollup, alert on per-PSP UNKNOWN count.

## 2-minute recap

> Postgres ACID. Idempotency-Key on create + confirm (`(merchant_id, key)` unique). State machine, timeout → UNKNOWN. attempt_id as the PSP's key; result via webhook (dedup) + poller. Double-entry ledger in the same transaction as the status. Outbox → SQS → merchant webhooks. Order saga, failure → refund. Daily recon. Card data only in the vault.

## Checklist

- [ ] I can explain the payment intent create + confirm flow without looking
- [ ] I can explain the full idempotency key logic (IN_PROGRESS, DONE, hash mismatch)
- [ ] I can tell the payment state machine and the role of the UNKNOWN state
- [ ] I can write a double-entry ledger example with entries
- [ ] I can explain keeping order and payment consistent with saga + outbox
- [ ] I can tell the three mismatch buckets of reconciliation
- [ ] I can explain how tokenization makes the PCI scope smaller
- [ ] I can tell the trade-off of why SQL and why not 2PC
