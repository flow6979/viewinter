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

**Ek line me:** user prompt type karta hai aur LLM jawab **token by token stream** karke wapas bhejta hai, aur conversation save ho jaati hai taaki baad me continue ho sake. Poora problem ek hi baat pe tika hai: **GPU mehenga aur kam hai**, isliye asli kaam "model call karo" nahi, balki us GPU fleet ko busy aur fair rakhna hai — queueing, admission control, per-tier rate limits, caching aur small-vs-large routing.

**Interviewer asal me kya dekhta hai:** kya tum ek toy "API wrap" app ko ek asli inference platform me badal sakte ho — SSE pe streaming, limited context window manage karna, GPU fleet ko backpressure ke saath schedule karna (crash nahi), per-tier charge aur rate limit, cost control, aur sab safe rakhna.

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

Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao. Yahan har number ghoom ke GPU pe aata hai.

- **Request rate chhoti hai; asli trap concurrency hai.** 50M DAU × ~10 messages = 500M/day, yaani sirf **~6K req/sec average aur peak ~20K** — ek stateless API tier ise aaram se le le. Par har jawab ~500 output tokens hai jo ~10 second me stream hota hai, isliye peak pe hum **ek saath ~2 lakh streams khule** rakhte hain. Chat request ek chhoti call-and-return nahi hai, ye ek long-lived connection hai — aur yahi downstream sab kuch size karta hai.
- **GPU count hi poora design hai.** Ek H100-class GPU continuous batching ke saath ~2–3K output tokens/sec deta hai, yaani ~50–100 concurrent streams. 2 lakh streams ko isse divide karo to peak pe **~3,000+ GPUs** chahiye. In daamon pe GPU *hi* bill hai, isliye design ko unhe busy rakhna hai (batching), saste requests unse door rakhne hain (small-model routing, caching), aur bharne pe graceful shed karna hai (admission control) — na ki extra GPU khareedna.
- **History ek firehose hai, table nahi.** 500M user + 500M assistant messages/day × ~1.5KB = **~1.5TB/day (~0.5PB/saal)**, lagbhag 12K writes/sec + jawab stream hote waqt partial checkpoints. Ye volume aur simple access pattern ("ek conversation ke messages, order me") ek single Postgres ke bas ka nahi — ye DynamoDB ya Cassandra jaise horizontally-scaling store ki taraf ishaara karta hai.
- **Usage ko log chahiye, call nahi.** Har request ek usage event banata hai (~20K/sec peak) jise teen alag teams chahiye — billing, analytics aur abuse detection. Ek durable, replayable stream pe 3 consumers — bilkul Kafka ka shape.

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
  USER ||--o{ CONVERSATION : owns
  CONVERSATION ||--o{ MESSAGE : contains
  USER ||--o{ DOCUMENT_CHUNK : uploads
  USER ||--o{ USAGE_RECORD : accrues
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

Sabse simple cheez banao jo chale, phir har requirement se use todo — isse dikhta hai ki tum complexity tabhi lete ho jab koi asli number maange.

**v1 — strawman.** Client ek SSE connection Chat Service se kholta hai, jo prompt ek inference server ko forward karti hai aur tokens wapas stream karti hai; history aur usage dono ek Postgres me. Saare functional requirements technically chal jaate hain, aur single-GPU demo ke liye ye sach me theek hai. Ab ise ek-ek requirement se todo:

1. **2 lakh concurrent streams ko ~3,000 GPUs chahiye, aur wo overload honge.** Ek inference server fleet nahi sambhal sakta, aur har request seedha GPU pe bhejne ka matlab spike aate hi out-of-memory crash. → Aage **Model Router + scheduler** lagao, ek **per-model in-memory priority queue** aur **admission control** ke saath: requests tier wise thodi der wait karti hain, aur jab pool ki KV-cache bhar jaye to hum degrade karte hain (chhota model ya 429), crash nahi.
2. **Har sawal bade model pe 5–10x mehenga.** "hi" ya title-generation bade model pe bhejna paisa aur latency bekar me jalata hai. → **Small-vs-large routing** lagao taaki saste requests saste pool pe jaayein.
3. **1.5TB/day history ek Postgres ko mar degi.** → Messages **DynamoDB/Cassandra** me daalo, jinka ek hi access pattern ("ek conversation ke messages, order me") aur horizontal scaling is firehose ke liye sahi hai.
4. **Free aur paid tiers, aur abuse, ko limits chahiye.** → **API Gateway** pe per-user/per-tier rate limits lagao, shared **Redis** counters se.
5. **Usage data ke teen independent consumers hain.** → Usage **Kafka** me daalo taaki billing, analytics aur abuse detection independently consume karein, aur billing bug ke baad replay ho.

Isi reasoning se ye architecture banta hai:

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

**Har component kyun hai:**
- **API Gateway + Redis:** gateway auth karta hai aur per-user/per-tier limits (requests/min, tokens/day) lagata hai; counters Redis me isliye hain kyunki bahut saare gateway nodes ko shared chahiye aur har request pe sub-millisecond me padhne padte hain.
- **Chat Service:** SSE connection hold karta hai, tokens aate hi forward karta hai, aur final message save karta hai. **Context builder iske andar ka module hai, alag service nahi** — uski koi independent scaling zaroorat nahi, aur alag karne se sirf hot path pe ek network hop badhta.
- **Safety / Moderation:** input aur output dono pe ek chhota classifier chalta hai. Ye alag service hai kyunki iska apna GPU/CPU footprint hai aur ye chat tier se alag curve pe scale karta hai.
- **Model Router + scheduler:** small vs large decide karta hai aur har pool ki KV-cache capacity dekh ke requests admit karta hai. Ye ek saath do NFRs ke liye hai — cost (do models ke beech 5–10x gap) aur overload me availability.
- **In-memory priority queue (per model):** waiting requests ko tier wise order karta hai, aur request sirf seconds wait karti hai. Ye jaan-boojh ke **Kafka ya SQS nahi** hai: client abhi SSE stream pe atka hai, isliye durable queue kuch nahi deti — node crash ho to client bas retry kar deta hai.
- **Vector DB (pgvector):** RAG chunks `user_id` se filter karke rakhta hai, taaki retrieval poore corpus ki jagah ek chhote per-user set me search kare.
- **Kafka → Billing + ClickHouse:** ek durable usage log teen independent consumers ko feed karta hai aur billing bug ke baad **replay** deta hai. TTFT jaisi latency metrics Prometheus se jaati hain, kyunki wo time-series hain, event log nahi.

**Requirements ko components se map karo:** FR1 (chat + stream) Gateway → Chat Service → Router → GPU pools; FR2 (list/continue) Messages DB; FR3 (stop/regenerate) Chat Service cancel → Router → GPU; FR4 (RAG) pgvector + context builder.

**Flow (kaise behta hai):**
1. **Gate:** client → API Gateway; auth + Redis counters se per-user/tier rate limit check. Pass hua to Chat Service SSE connection khulta hai.
2. **Context build (read):** Chat Service user ka message Messages DB me likhta hai, history + pgvector se RAG chunks (`user_id` filter) le ke prompt banata hai, Safety/Moderation se input check karata hai.
3. **Route + admit:** Model Router small vs large model chunta hai aur pool ki KV-cache capacity dekh ke per-model in-memory priority queue me daalta hai (tier priority).
4. **Stream (write-back):** GPU pool tokens generate karta hai → Chat Service SSE pe client ko stream karta hai, output Moderation se pass karta hai, aur complete message Messages DB me save karta hai. Cancel pe Chat Service → Router → GPU stop.
5. **Usage (background):** Chat Service har request ka usage event Kafka me daalta hai; Billing aur ClickHouse Analytics independently consume karte hain (billing bug pe replay).

**Kya kahan rehta hai:**
- **Messages DB (DynamoDB/Cassandra):** conversation history, ~1.5TB/day; source of truth.
- **Redis:** per-user/tier rate-limit counters, saare gateway nodes me shared.
- **Vector DB (pgvector):** RAG embeddings, `user_id` se filter.
- **In-memory priority queue (per model):** pending inference requests, tier priority (persistent nahi, client SSE pe wait).
- **Kafka:** usage events ka durable log, 3 consumers + replay.
- **ClickHouse:** analytics ke liye usage events.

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

Har store ko data ke asli read/write pattern se chuno, pasandeeda database se nahi.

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

`message_id` ek time-sortable ULID hai taaki sort key hi chronological order ban jaye, aur har message pe ek `token_count` hai taaki Kafka usage ko stored history se billing ke liye reconcile kiya ja sake.

**Sab kuch ek Postgres me kyun nahi?** Messages ek 1.5TB/day append stream hai bilkul simple access pattern ke saath — Postgres pe tum kuch hafton me sharding aur write amplification se ladoge, aur us data pe joins ya ad-hoc queries chahiye hi nahi. DynamoDB/Cassandra us firehose ko linear write scaling dete hain. Accounts, plans aur RAG chunks chhote aur relational hain, isliye wo Postgres pe rehte hain jaha ACID aur joins sach me kaam aate hain; pgvector wahin saath chalta hai kyunki per-user chunk set chhota hai aur SQL me waise bhi native nearest-vector query nahi hoti.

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
