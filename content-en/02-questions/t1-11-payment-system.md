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

A "payment system" can mean a dozen things, and the wrong assumption wastes the whole interview. Each answer below changes the architecture, so settle them before you draw:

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

**Non-functional — in priority order.** This order is the spine of every later decision, so state it deliberately:
1. **Correctness above all.** Money must have an exactly-once *effect* — never a double charge — and the ledger's debits must always equal its credits. Everything else bends to this.
2. **Consistency.** The payment state and the ledger must be strongly consistent (you cannot read a balance that's "mostly right"); webhooks and analytics can be eventual (seconds late is fine).
3. **Durability + audit.** Ledger entries are immutable and never deleted — a regulator may ask about a transaction years later.
4. **Availability.** 99.99% on create/confirm, but **fail-safe when in doubt**: if we can't be sure, we decline rather than risk charging. A failed payment is recoverable; a wrong charge is not.
5. **Latency + scale.** API p99 < 300 ms excluding PSP time, 10M payments/day, peak ~1.2K TPS. Notice this sits *below* correctness — we'd rather be slow than wrong.
6. **Security.** PCI DSS; card data tokenized so it never touches our main system.

**CAP choice:** the state and ledger are **CP**. During a partition we'd rather fail the write (an idempotent retry is safe) than serve or record a wrong balance.

## Step 3: Estimation — only the numbers that change the design

Don't estimate for its own sake. Compute a number only until it forces a decision, then move on.

- **Throughput is small — which is itself the key insight.** 10M payments/day is only **~115 TPS average**, and even a 10x sale peak is **~1,200 TPS**. With ~5–10 DB writes per payment (intent, attempts, ledger entries, outbox) that's ~10K writes/sec at peak — comfortably one large Postgres primary. So the usual "NoSQL + Kafka for scale" reflex is *wrong* here: nothing forces us off SQL, and the moment we're off SQL we lose the ACID guarantees that make the ledger correct. We shard by `merchant_id` only when volume eventually demands it.
- **The ledger is the thing that actually grows.** At ~4 entries per payment that's 40M rows/day, roughly 15B/year. It's append-only, so monthly partitions keep it manageable — but it's why we plan for sharding, not throughput.
- **The PSP is slow and that reshapes the flow.** A PSP call takes 1–5 seconds, sometimes 30+. You cannot hold a request thread open that long at any volume, so the flow has to be **async + webhooks** — we accept, return PROCESSING, and learn the outcome later.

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

> **Say:** "Create and confirm are separate (3DS/OTP or UPI approval happens in between). Idempotency-Key is mandatory on every mutating API."

## Step 6: High-level design

The clearest way to design this live is to build the simplest thing that works, then let each requirement knock it over. That shows the interviewer you add a component only when a concrete need demands it.

**v1 — the strawman.** A Payment Service, one Postgres, and a synchronous call to one PSP. This handles FR1–FR3 at small scale, and it's a fine starting point. Now break it, one requirement at a time:

1. **Storing card data drags the whole system into PCI scope.** If the card number flows through our servers, *everything* is in PCI audit scope. → Send the card from the browser straight to a **Token Vault**; the rest of the system only ever sees `tok_abc`.
2. **The PSP takes 1–30 seconds — a sync call can't survive that.** Holding threads open that long collapses under load. → Make the PSP call **async**: accept the payment, return PROCESSING, and learn the result via a **webhook**, with a **status poller** as a backstop for missed webhooks.
3. **The merchant must be told reliably, and their endpoint may be down for hours.** A plain HTTP call after commit is lost if we crash between the two. → Write the event to an **outbox** in the same transaction, then relay it through **SQS** with retries (up to 72 hr) and a DLQ.
4. **One PSP's outage becomes our outage.** 99.99% is impossible on a single vendor. → Put a **PSP Adapter + Router** in front that can fail over between Razorpay / PayU / Cashfree (9.7).
5. **Finance must prove no money went missing.** → A daily **Reconciliation job** matches the PSP's settlement file against our ledger.

Throughput never breaks v1 — at ~1.2K TPS one Postgres primary is plenty. That reasoning produces this architecture:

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

**Walk one request through it:**
1. **Tokenize.** `Customer checkout` sends the raw card straight to the `Token Vault` (a separate PCI network) and gets back `tok_abc`. The card number never touches the merchant server or the rest of our system — which is exactly what keeps PCI scope small.
2. **Charge (write).** `Merchant backend` → `API Gateway` → `Payment Service`. In **one Postgres transaction** the service writes the intent row, the ledger entries, and an outbox row (idempotent on `txn_id`), then calls the `PSP` asynchronously through the `PSP Adapter + Router`. Because the ledger and the state change commit together, a crash can never leave "SUCCEEDED but ledger missing".
3. **Confirm (async).** The `PSP` later sends a `webhook` → `Webhook Ingest` verifies the signature, dedups on `psp_event_id`, and hands it to `Payment Service`, which moves the intent to SUCCEEDED/FAILED. If the webhook never arrives, a status poller resolves it.
4. **Merchant notify.** The `Outbox relay worker` reads committed outbox rows and pushes them to `SQS merchant-events` → the `Merchant Webhook Dispatcher` delivers to the merchant with retries; after exhaustion the event lands in the `DLQ` and the merchant can still poll `GET`.
5. **Reconcile.** A daily `Reconciliation job` reads the `S3 PSP settlement files` and matches every row against the `Postgres` ledger — the last safety net that catches a missed webhook or an unresolved timeout.

**What lives where, and why:**
- **Token Vault** — the raw card number, isolated in the PCI zone. Everything outside sees only the token, so the expensive PCI audit covers one small service instead of the whole platform.
- **Payment Service + ledger module** — the state machine, idempotency checks, and ledger writes live *together* precisely so the ledger entry and the SUCCEEDED transition share one commit. We split the ledger into its own service only when volume (~15B rows/yr) forces it, and even then via outbox + a unique `txn_id`, never a distributed write.
- **Postgres** — the source of truth. Chosen for ACID and unique constraints (the idempotency key, `psp_ref`), which are what actually prevent double charges; ~10K writes/sec peak fits one primary.
- **PSP Adapter + Router** — a common interface over multiple PSPs, with success-rate routing and failover, so no single vendor's outage is ours (9.7).
- **Webhook Ingest** — kept separate so a sale-peak burst of PSP callbacks can't slow the merchant-facing API; it verifies the signature, dedups, and returns 200 fast.
- **Outbox relay + SQS** — ~2–3K msgs/sec with one consumer, where SQS's built-in per-message retry + DLQ is exactly right. (*Honest note:* we'd reach for Kafka only when 4–5 consumers like fraud and analytics need the same stream with replay.)
- **S3 PSP settlement files + Reconciliation job** — the PSP's daily file is the independent source of truth we check ourselves against.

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

Webhook missed → **status poller** calls `GET status(a1)` every 1–5 min.

## Step 8: Data model & DB choice

Start from what each piece of data is used for, and the store falls out — and here almost everything lands in one place on purpose:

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

- **Postgres** (or MySQL) for everything transactional. Money is stored as **BIGINT in paise** (₹500 = 50000), never a float — floats introduce rounding errors, and you can't round money.
- The ledger lives in the *same* DB so a single transaction covers both the status change and its entries; monthly partitions keep the 15B-rows/year table manageable. When one primary is finally too small, shard by `merchant_id`.
- The relay reads `published=false` rows, pushes to SQS, and marks them; a crash can resend, so the dispatcher dedups by event id.

**Why not reach for NoSQL or split the ledger into its own DB?** Because the entire value of this system is that the ledger entry and the SUCCEEDED transition commit *together*. The moment the ledger lives in a different store — Cassandra, DynamoDB, or even a separate Postgres — you need a distributed transaction or a saga just to keep money consistent, and a crash in between can leave a payment marked succeeded with no ledger record (or the reverse). Keeping it all in one ACID database makes that class of bug structurally impossible. The only data that leaves Postgres is the settlement files, which are read-only, bulk, and belong on cheap S3.

## Step 9: Deep dives (the interviewer will push here)

### 9.1 Idempotency: how will you stop a double charge?
**Requirement it serves:** an exactly-once effect despite retries.
Retries are not an edge case here — a timeout *always* makes the client retry, so the system must make a repeated request harmless. We do it in layers, each closing a window the previous one can't:
1. The caller's `Idempotency-Key` becomes a unique insert on `(merchant_id, key)`. If it's new, we process and save the response at the end.
2. A unique violation means we've seen this key — so we branch on its status: `IN_PROGRESS` returns 409 "retry later", `DONE` returns the **saved response** (so the retry sees the original result), and a different request-body hash on the same key returns 422 (the client reused a key for a different payment).
3. We pass our `attempt_id` to the PSP as *its* idempotency key, so even our own retry to the PSP can't double charge at the PSP.
4. The PSP's webhooks can also duplicate, so `psp_event_id` is unique and transitions are idempotent (SUCCEEDED → SUCCEEDED is a no-op).

> **Say:** "Exactly-once *delivery* is impossible; at-least-once retries plus idempotent processing give an exactly-once *effect*, which is what actually matters for money."

**Trade-off:** one extra write per request, and idempotency keys kept for 24 hr–7 days.

### 9.2 Payment state machine
**Requirement it serves:** correctness under timeouts.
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
- Transitions only move along allowed edges, enforced in the WHERE clause: `UPDATE ... SET status='SUCCEEDED' WHERE id=? AND status IN ('PROCESSING','UNKNOWN')`. That's optimistic and race-safe — two webhooks can't both "win".
- The state that earns its keep is **UNKNOWN**: a timeout is not a failure. Treating a timeout as FAILED and retrying is how you double charge. So on a timeout we go to UNKNOWN, charge nothing new, and let the poller or recon resolve it to SUCCEEDED/FAILED.

**Trade-off:** UNKNOWN can take minutes to resolve, during which the customer sees "processing".

### 9.3 Double-entry ledger
**Requirement it serves:** the ledger is never wrong, and every rupee is auditable.
The ledger is the system's source of financial truth, so it's built on one invariant: every money movement is a **txn** with at least two entries, and the debits always equal the credits. A successful ₹500 card payment, for example, posts `debit psp_clearing 500, credit merchant_payable 490, credit fees_revenue 10` — the money that arrives is fully accounted for across the merchant's balance and our fee revenue. A refund never edits the old rows; it writes **reversing entries**, which preserves the full audit trail. A balance is then just the sum of entries (optionally kept in a materialized table updated in the same transaction). A nightly job re-checks the invariant — debit = credit per txn, and the whole system nets to zero — and alerts if anything is off.

### 9.4 Saga across Order and Payment
**Requirement it serves:** consistency across two services without 2PC.
Order (Swiggy) and Payment are separate services with separate databases, so there is no single transaction that spans both. We coordinate them with **choreography** instead: the Order starts `PENDING_PAYMENT`, and when payment succeeds it moves to `CONFIRMED`; if payment fails it moves to `CANCELLED`. The interesting case is when the payment succeeded but the order *can't* be fulfilled (restaurant closed) — then the compensating action is a **refund**. These events travel through the **outbox** (→ SQS → webhook → Order Service), so the commit and the event either both happen or neither does. We deliberately avoid 2PC/XA: the PSP can't join our transaction, and a two-phase commit is blocking with a coordinator that becomes a single point of failure.

**Trade-off:** we have to write explicit compensation logic for every failure path.

### 9.5 Reconciliation
**Requirement it serves:** proving money is never silently lost.
Even with everything above, our view and the PSP's view can drift — a webhook gets missed, a timeout never resolves — so recon is the last safety net. Every day the PSP's settlement file arrives (SFTP/API → S3), and we match each row by `psp_ref` against our attempts and ledger. The matches fall into three buckets: **matched** (the happy path); **we have it, the PSP doesn't** (an UNKNOWN that actually failed — we mark it failed); and **the PSP has it, we don't** (a missed webhook that succeeded, which we complete, or money to auto-refund). Any amount mismatch goes to a manual ops queue.

**Trade-off:** mismatches surface at T+1, not in real time.

### 9.6 PCI and tokenization
**Requirement it serves:** PCI DSS compliance with minimal scope.
The whole trick is to keep the card number out of our systems entirely. At checkout the card goes, via an iframe/SDK, **straight to the Vault** — not even to the merchant's own server. The Vault encrypts it with an HSM and returns `tok_abc`; every other service works only with the token, so the expensive PCI audit covers one small vault instead of the whole platform. Network tokenization (Visa/Mastercard) and the RBI card-on-file rules live here too.

### 9.7 Multiple payment gateways: routing (like Juspay)
**Requirement it serves:** 99.99% availability and higher success rate.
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
