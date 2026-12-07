---
title: Design a ChatGPT-style LLM Chat App
order: 22
tier: 2
time: 22
patterns: [Streaming, Request queueing, Rate limiting, Caching, RAG, Model routing]
topics: [08-real-time-communication, 11-rate-limiting, 05-caching, 07-message-queues-kafka, 20-reliability-observability, 02-sql-vs-nosql]
askedAt: [OpenAI, Anthropic, Google, Microsoft, Meta, Amazon]
---

# Design a ChatGPT-style LLM Chat App

**Ek line me:** user prompt type karta hai; LLM jawab **token by token stream** karta hai aur conversation save hoti hai taaki baad me continue ho. Ek hi baat pe sab tika hai: **GPU mehenga aur kam hai** — asli kaam "model call karo" nahi, balki fleet ko busy aur fair rakhna (queueing, admission control, per-tier limits, caching, small-vs-large routing).

**Interviewer kya dekhta hai:** toy "API wrap" app ko asli inference platform me badalna — SSE streaming, context-window management, GPU fleet ko backpressure ke saath schedule (crash nahi), per-tier charge + rate limits, cost control, safety.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Model khud host ya third-party API?" | Khud host, GPU fleet | Inference scheduling design karna |
| "Response stream ho?" | Haan, token by token | SSE, long-lived connections |
| "History save? Kitni lambi?" | Haan, unlimited threads | Context window management |
| "Free/paid tiers?" | Haan, free/plus/enterprise | Per-tier rate limits + priority queue |
| "File upload / RAG?" | Basic RAG | Vector DB + retrieval step |

> **Bolo:** "Focus 3 cheezon pe: streaming flow, GPU ka fair aur sasta use, conversation + context management. Saath me safety, observability."

## Step 2: Requirements

**Functional**
1. Naya chat, message bhejna, jawab stream
2. Purani conversations list + continue
3. Response beech me stop + regenerate
4. Documents upload karke sawal (basic RAG)

**Out of scope:** images, voice, agents/tools, fine-tuning, chat sharing.

**Non-functional (priority order)**
1. **TTFT (time to first token):** p50 < 1s, p99 < 3s (paid tiers)
2. **Streaming:** ~30+ tokens/sec per user, smooth
3. **Availability:** 99.9%. Overload → graceful degrade (queue/smaller model/429), crash nahi
4. **Durability:** completed message history lose na ho
5. **Cost:** GPU utilization high, per-query cost kam (GPU hi bill hai)
6. **Safety:** harmful input/output block
7. **Scale:** 50M DAU, peak ~20K messages/sec, ~2 lakh concurrent streams

**CAP choice:** history → **availability** + conversation me read-your-writes (same partition key). Usage/billing + rate-limit counters **eventual/approximate**: rate limiter down → fail-open with local limits.

## Step 3: Estimation (sirf jo design badle)

- **Trap concurrency hai, request rate nahi.** 50M DAU × ~10 msgs = 500M/day → sirf **~6K req/sec avg, ~20K peak** (stateless tier aaram se le le). Par har jawab ~500 tokens, ~10s me → **ek saath ~2 lakh streams khule**. Long-lived connections, call-and-return nahi — yahi downstream sab size karta hai.
- **GPU count hi poora design hai.** H100-class + continuous batching ≈ 2–3K tokens/sec ≈ 50–100 streams. 2 lakh / isse = **peak pe ~3,000+ GPUs**. GPU *hi* bill hai → unhe busy rakho (batching), saste requests door (small-model routing, caching), bharne pe graceful shed (admission control) — extra GPU nahi.
- **History ek firehose hai.** 1B msgs/day × ~1.5KB = **~1.5TB/day (~0.5PB/saal)**, ~12K writes/sec + partial checkpoints. Simple "ek conversation order me" access → ek Postgres ke bas ka nahi → DynamoDB/Cassandra.
- **Usage ko log chahiye, call nahi.** ~20K events/sec, 3 alag teams (billing, analytics, abuse) → ek durable replayable stream = Kafka.

> **Bolo:** "Storage aur API servers saste hain. GPU bottleneck bhi hai aur bill bhi, isliye design budget routing, caching, batching aur rate limits pe lagaunga."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| User | id, tier (FREE/PLUS/ENTERPRISE), token quota |
| Conversation | id, user_id, title, model, summary, created_at, updated_at |
| Message | conversation_id, message_id, role (user/assistant/system), content, token_count, status (STREAMING/DONE/STOPPED/FAILED) |
| Document chunk (RAG) | id, user_id, doc_id, text, embedding |
| Usage record | user_id, model, input_tokens, output_tokens, cost, ts |

```mermaid
erDiagram
  USER {
    string id PK
    string tier
  }
  CONVERSATION {
    string id PK
    string user_id FK
    string title
  }
  MESSAGE {
    string message_id PK
    string conversation_id FK
    string role
    text content
  }
  DOCUMENT_CHUNK {
    string id PK
    string user_id FK
    string doc_id
    text text
  }
  USAGE_RECORD {
    string id PK
    string user_id FK
    string model
    float cost
  }
  USER ||--o{ CONVERSATION : "owns (user_id)"
  CONVERSATION ||--o{ MESSAGE : "contains (conversation_id)"
  USER ||--o{ DOCUMENT_CHUNK : "uploads (user_id)"
  USER ||--o{ USAGE_RECORD : "accrues (user_id)"
```

## Step 5: APIs

```http
POST /conversations                                → {conversationId}
GET  /conversations?cursor=...                     → list
GET  /conversations/{id}/messages?cursor=...       → messages
POST /conversations/{id}/messages {content, model?}
     Accept: text/event-stream
     → SSE stream: data: {"delta":"Hello"} ... data: {"done":true,"usage":{...}}
POST /conversations/{id}/messages/{msgId}/stop
POST /files {file}                                  → {fileId} (async indexing)
```

> **Bolo:** "Message POST ka response hi SSE stream hai. Stream one-way hai, isliye WebSocket nahi; stop ke liye alag chhoti API."

## Step 6: High-level design

Simple se shuru karo, phir har requirement use tode:

- **v1:** client → SSE Chat Service se → ek inference server → stream wapas; history + usage ek Postgres me. Single-GPU demo ke liye theek.
- **2 lakh streams, ~3,000 GPUs, overload** → **Model Router + scheduler** with **per-model in-memory priority queue** + **admission control**: tier wise thodi der wait, KV-cache bhare to degrade (chhota model / 429), OOM crash nahi.
- **Bada model 5–10x mehenga** → **small-vs-large routing** taaki "hi" aur title-gen saste pool pe jaayein.
- **1.5TB/day Postgres ko maar degi** → messages **DynamoDB/Cassandra** me (single-key access, horizontal scale).
- **Tiers + abuse ko limits chahiye** → **API Gateway** pe per-user/tier rate limits, shared **Redis** counters se.
- **Usage ke 3 consumers** → **Kafka** taaki billing, analytics, abuse independently consume karein + replay.

```mermaid
flowchart LR
  C["Web or mobile client"] --> G["API Gateway - auth + rate limit"]
  G --> RL[("Redis - rate limit counters")]
  G --> CS["Chat Service - SSE + context builder"]
  CS --> DB[("Messages - DynamoDB or Cassandra")]
  CS --> VDB[("Vector DB - pgvector")]
  CS --> MOD["Safety - Moderation"]
  CS --> RT["Model Router + scheduler"]
  RT --> Q["In-memory priority queue per model"]
  Q --> SM["Small model GPU pool"]
  Q --> LM["Large model GPU pool"]
  CS --> K[["Kafka - usage events"]]
  K --> BILL["Billing"]
  K --> AN[("Analytics - ClickHouse")]
```

**Flow:** client → **API Gateway** (auth + Redis rate-limit check) → SSE Chat Service se, jo user message likhti hai, prompt banati hai (history + pgvector RAG chunks `user_id` se), input **Moderation** se check. **Model Router** small/large chunta hai aur KV-cache capacity dekh ke **per-model in-memory priority queue** me daalta hai (tier priority). GPU pool generate karta hai → Chat Service SSE pe stream, output chunks moderate, complete message save. Cancel → Router → GPU stop. Har request ek usage event **Kafka** me; Billing + ClickHouse independently consume (billing bug pe replay).

**Design notes:** context builder **Chat Service ke andar module** hai (koi independent scaling nahi, hot-path hop bache). Moderation **alag** (apna GPU/CPU footprint, alag scale curve). Priority queue **Kafka/SQS nahi** — client abhi SSE pe atka hai, durability kuch nahi deti; node crash = retry. TTFT jaisi latency Prometheus me (time-series), Kafka me nahi.

**Requirement map:** FR1 (chat+stream) = Gateway → Chat → Router → GPU; FR2 (list/continue) = Messages DB; FR3 (stop) = Chat cancel → Router → GPU; FR4 (RAG) = pgvector + context builder.

**Kya kahan rehta hai:** **Messages DB** = history, ~1.5TB/day, source of truth. **Redis** = rate-limit counters, shared. **pgvector** = RAG embeddings `user_id` se. **In-memory queue** = pending requests, tier priority (persistent nahi). **Kafka** = usage log, 3 consumers + replay. **ClickHouse** = analytics.

## Step 7: Main flow: message bhejna aur stream karna

```mermaid
sequenceDiagram
  participant U as User
  participant CS as Chat Service
  participant DB as Messages DB
  participant M as Moderation
  participant Q as Queue
  participant GPU as Inference Server
  U->>CS: POST message, SSE open
  CS->>DB: load summary and last turns for conv 42
  DB-->>CS: history
  CS->>CS: build context, system prompt plus summary plus turns plus RAG chunks
  CS->>M: check input
  M-->>CS: safe
  CS->>Q: enqueue, priority by tier
  Q->>GPU: dispatch when slot free
  GPU-->>CS: token stream
  CS-->>U: data delta tokens
  CS->>CS: buffer full reply, output moderation on chunks
  CS->>DB: save assistant message DONE
  CS-->>U: data done with usage
```

## Step 8: Data model & DB choice

Har store uske access pattern se chuno.

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Conversations list | per user newest-first list | **DynamoDB/Cassandra** (PK `user_id`, SK `updated_at#conv_id`) | per user ek partition, natural order, koi join nahi |
| Messages | per turn append, ek conversation order me read | **DynamoDB/Cassandra** (PK `conversation_id`, SK ULID `message_id`) | ~1.5TB/day firehose, single key access, time-sortable id |
| Accounts, billing plans, RAG chunks | chhota, relational, read-heavy | **Postgres** (+ chunks ke liye pgvector) | correctness aur joins write volume se zyada maayne |
| Usage events | ~20K/sec, 3 consumers, analytics | **Kafka → ClickHouse/warehouse** | durable replayable log billing + analytics ko feed |

```
conversations   PK: user_id, SK: updated_at#conv_id     -- list chats newest first
messages        PK: conversation_id, SK: message_id (time-sortable, ULID)
usage           Kafka → ClickHouse/warehouse (analytics + billing)
doc_chunks      Vector DB (pgvector / Pinecone / Milvus), filter by user_id
```

`message_id` time-sortable ULID hai taaki sort key hi chronological order ban jaye; har message pe `token_count` taaki Kafka usage stored history se billing ke liye reconcile ho.

**Ek Postgres me kyun nahi?** Messages = 1.5TB/day append stream, bilkul simple access, koi join nahi — kuch hafton me sharding aur write amplification se ladoge. DynamoDB/Cassandra writes linearly scale karte hain. Accounts, plans, RAG chunks chhote + relational → Postgres pe jaha ACID/joins kaam aate hain; pgvector wahin saath (per-user set chhota, SQL me native nearest-vector query nahi).

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Streaming: SSE aur connection handling
**NFR: TTFT + smooth streaming, partial jawab lose na ho.**

- **SSE** (`text/event-stream`, khula HTTP response): proxy/CDN friendly, auto-reconnect. Chat Service ↔ inference: gRPC stream, tokens forward + buffer.
- Har ~N tokens pe partial checkpoint → disconnect ke baad reload pe dikhe. Background me poora ya stop: product decision.
- **Stop button:** stop API → inference ko cancel → GPU slot turant free (cost bachat).

**Trade-off:** ~2 lakh long-lived connections → Chat Service nodes pe connection limits + graceful drain.

### 9.2 Context window management
**NFR: cost + TTFT (har input token ka paisa aur latency).**

Context limited (jaise 128K tokens):
- **Sliding window / truncation:** system prompt + last K turns jo budget me fit.
- **Summarization:** purani turns ka running summary (chhota model, async) → `conversation.summary`. Context = system prompt + summary + recent turns.
- **RAG:** docs chunk → embeddings vector DB; query se top 5 chunks context me, poora doc nahi.
- Budget order: system prompt > current message > RAG chunks > recent turns > summary. Overflow → neeche wale kaato.
- File upload: S3 + SQS job → embedding worker (retry + DLQ). Ek consumer, task distribution → Kafka nahi.

**Trade-off:** summary sasta par lossy; purani detail kabhi model bhool jaata hai.

### 9.3 GPU fleet, queueing aur model routing
**NFR: 99.9% availability under overload + GPU cost.**

- **Continuous batching:** kai requests ek batch me, naye beech me join → GPU utilization 2–5x.
- **Admission control:** pool capacity (KV cache memory) limited → queue me wait; bahut lambi → free tier ko 429 ya chhota model. Backpressure, crash nahi.
- **Priority:** enterprise > plus > free; free tier ka max queue wait limit.
- **Model routing:** "hi", simple factual, title generation → small (10x sasta). Coding/reasoning/lambe → large. User ka chuna model → woh.
- **Autoscaling:** model load minutes leta hai → queue depth pe scale, daily pattern pe pre-warm, peak + enterprise ke liye reserved capacity.

**Trade-off:** peak pe free tier ko kharab experience (429/small model), taaki paid TTFT bache.

### 9.4 Caching, rate limits, cost aur safety
**NFR: cost, abuse se GPU waste nahi, safety.**

- **Prompt caching (prefix/KV cache):** system prompt + conversation start har turn same → prefix KV cache, sirf naye tokens compute. Isliye **same GPU node pe sticky route**.
- **Response cache:** semantic, sirf generic queries ("what is GST"), personal chats nahi.
- **Rate limits:** token bucket per user per tier: requests/min + tokens/day, gateway pe Redis. Enterprise → org-level quota.
- **Cost control:** max output tokens per tier, small model routing, stop pe cancel, prompt caching, batching, per-user cost alerts.
- **Safety:** input pe fast classifier (jailbreak, harmful). Output chunks stream ke saath check; unsafe → stream rok, safe message. Abusers flag/ban, logs me PII mask.

**Trade-off:** output moderation → thoda latency + cost.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **SSE** for streaming | One-way, simple HTTP, auto-reconnect | **WebSocket:** infra complex. **Polling:** token feel nahi. Sacrifice: stop ke liye alag POST |
| **In-memory priority queue + admission control** | Graceful degrade, paid priority | **Seedha GPU:** spike pe OOM. **Kafka/SQS:** durability bekar, latency. Sacrifice: router crash pe client retry |
| **Model routing small vs large** | 5–10x bachat | **Sab large:** bill + latency. **Sab small:** hard sawal kharab. Sacrifice: galat route → weak jawab |
| **Summary + recent turns** for context | Token cost kam, lambi chats chalein | **Poori history:** overflow, har turn mehenga. Sacrifice: summary lossy |
| **Prefix/KV cache + sticky routing** | Prefix compute bache, TTFT kam | **Random LB:** har turn prefix dobara. Sacrifice: hot nodes |
| **DynamoDB/Cassandra** for messages | ~1.5TB/day, ~12K writes/sec, simple key access | **Postgres:** heavy sharding, joins chahiye nahi. Sacrifice: ad-hoc queries/joins nahi |
| **Kafka** for usage events | ~20K events/sec, 3 consumers, replay | **SQS:** ek consumer, replay nahi. **Sync billing:** billing slow → chat slow. Sacrifice: Kafka ops cost |
| **Redis** for rate limits | Shared counters across gateways, sub-ms | **Local limits:** nodes badal ke bypass. Sacrifice: Redis down → fail-open, approximate |
| **pgvector** for RAG | Per-user chhota set, Postgres pehle se | **Pinecone/Milvus:** billions pe sahi, abhi extra system. Sacrifice: bade scale pe migrate |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Inference node crash mid-stream | Jawab beech me ruka | Doosre node pe retry (continue ya regenerate), `FAILED` mark |
| Client disconnect | Stream tooti | Partial checkpoint, reconnect pe dikhao; configurable cancel → GPU free |
| Moderation down | Safety risk | High-risk categories pe fail closed, ya rule-based fallback |
| Vector DB slow | RAG latency | Timeout, bina RAG jawab + user ko batao |
| Bot spam | GPU waste | Token bucket, CAPTCHA, abuse detection |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

> "Agar aur time ho to main ye improve karunga:"
- **Speculative decoding:** small model draft, large verify → tokens/sec 2–3x
- **Multi-region GPU fleet:** region-aware routing, capacity khatam → doosre region me spill
- **Batch/offline tier:** non-urgent jobs (summaries, evals) off-peak sasti GPU pe
- **Learned router:** thumbs up/down feedback se small vs large better decide
- **Observability:** TTFT p50/p99, tokens/sec, queue wait, GPU utilization, cost per 1K tokens per tier, cache hit rate, quality evals

## Step 13: Interviewer ke likely follow-up sawal

- "Traffic 5x, GPU nahi?" → admission control, priority queue, free tier small model, tight rate limits
- "TTFT kaise kam?" → pehla token ka time: kam queue wait, prefix cache, chhota prompt, nearby region
- **Senior signal:** khud bolo ki GPU pe concurrency FLOPs se nahi, **KV-cache memory** se limited hai. Admission control KV-cache headroom pe ho, aur sticky routing se bane hot nodes pe fallback (doosre node pe bhejo, prefix cache miss accept karo)

## 2-minute recap (interview se pehle ye padho)

> GPU = cost + bottleneck. POST → SSE stream. Chat Service context banaye (system prompt + summary + recent turns + RAG chunks), input moderation, Router small/large chune. In-memory priority queue (tier wise, Kafka nahi) + admission control. Continuous batching + prefix KV cache → sticky routing. Output moderation chunks pe, message DynamoDB/Cassandra me. Usage Kafka → billing + ClickHouse. Redis rate limits: requests/min + tokens/day. Overload → small model, free tier 429.

## Checklist

- [ ] SSE streaming flow aur stop button ka GPU cancel bata sakta hoon
- [ ] GPU count ka estimation aur "GPU hi bottleneck hai" samjha sakta hoon
- [ ] Context window ke liye truncation, summarization aur RAG explain kar sakta hoon
- [ ] Priority queue, admission control aur continuous batching samjha sakta hoon
- [ ] Model routing aur prompt caching se cost control bata sakta hoon
- [ ] Per-tier rate limits aur safety layer explain kar sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] TTFT aur tokens/sec jaise metrics bata sakta hoon
