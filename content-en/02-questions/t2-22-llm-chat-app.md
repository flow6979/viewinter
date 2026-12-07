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

**In one line:** user types a prompt; the LLM **streams the answer token by token** and the conversation is saved to continue later. One fact dominates: **GPUs are expensive and scarce** — so the real work isn't "call the model" but keeping the fleet busy and fair (queueing, admission control, per-tier limits, caching, small-vs-large routing).

**What's being tested:** turning a toy "wrap an API" app into a real inference platform — SSE streaming, context-window management, scheduling a GPU fleet with backpressure instead of crashing, per-tier charging + rate limits, cost control, safety.

---

## Step 1: Clarify with the interviewer (3–5 min)

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Self-host the model or third-party API?" | Self-hosted, GPU fleet | Design inference scheduling |
| "Should the response stream?" | Yes, token by token | SSE, long-lived connections |
| "Save history? How long?" | Yes, unlimited threads | Context window management |
| "Free/paid tiers?" | Yes, free/plus/enterprise | Per-tier rate limits + priority queue |
| "File upload / RAG?" | Basic RAG | Vector DB + retrieval step |

> **Say:** "Focus on 3 things: streaming flow, fair and cheap GPU use, conversation + context management. Plus safety and observability."

## Step 2: Requirements

**Functional**
1. Start a chat, send a message, answer streams
2. List old conversations + continue them
3. Stop a response midway + regenerate
4. Upload documents and ask about them (basic RAG)

**Out of scope:** images, voice, agents/tools, fine-tuning, chat sharing.

**Non-functional (in priority order)**
1. **TTFT (time to first token):** p50 < 1s, p99 < 3s (paid tiers)
2. **Streaming:** ~30+ tokens/sec per user, smooth
3. **Availability:** 99.9%. Overload → degrade gracefully (queue/smaller model/429), no crash
4. **Durability:** completed message history never lost
5. **Cost:** high GPU utilization, low cost per query (the GPU is the bill)
6. **Safety:** block harmful input/output
7. **Scale:** 50M DAU, peak ~20K messages/sec, ~200K concurrent streams

**CAP choice:** history → **availability** + read-your-writes within a conversation (same partition key). Usage/billing + rate-limit counters **eventual/approximate**: rate limiter down → fail open with local limits.

## Step 3: Estimation (only what changes the design)

- **Concurrency is the trap, not request rate.** 50M DAU × ~10 msgs = 500M/day → only **~6K req/sec avg, ~20K peak** (a stateless tier shrugs it off). But each answer is ~500 tokens over ~10s → **~200K streams open at once**. Long-lived connections, not call-and-return — this sizes everything downstream.
- **GPU count is the whole design.** H100-class + continuous batching ≈ 2–3K tokens/sec ≈ 50–100 streams. 200K / that = **~3,000+ GPUs at peak**. The GPU *is* the bill → keep them busy (batching), keep cheap requests off them (small-model routing, caching), shed load gracefully when full (admission control) — not buy headroom.
- **History is a firehose.** 1B msgs/day × ~1.5KB = **~1.5TB/day (~0.5PB/yr)**, ~12K writes/sec + partial checkpoints. Simple "one conversation in order" access → too much for one Postgres → DynamoDB/Cassandra.
- **Usage needs a log, not a call.** ~20K events/sec, 3 independent teams (billing, analytics, abuse) → one durable replayable stream = Kafka.

> **Say:** "Storage and API servers are cheap. The GPU is both the bottleneck and the bill, so I'll spend my design budget on routing, caching, batching and rate limits."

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

> **Say:** "The message POST's response is the SSE stream. The stream is one-way, so no WebSocket; stop is a separate small API."

## Step 6: High-level design

Start simple, then let each requirement break it:

- **v1:** client → SSE to Chat Service → one inference server → stream back; history + usage in one Postgres. Fine for a single-GPU demo.
- **200K streams, ~3,000 GPUs, overload** → **Model Router + scheduler** with a **per-model in-memory priority queue** + **admission control**: wait briefly by tier, degrade (smaller model / 429) when KV-cache full instead of OOM crash.
- **Big model costs 5–10x** → **small-vs-large routing** so "hi" and title-gen go to the cheap pool.
- **1.5TB/day crushes Postgres** → messages to **DynamoDB/Cassandra** (single-key access, horizontal scale).
- **Tiers + abuse need limits** → per-user/tier rate limits at **API Gateway** via shared **Redis** counters.
- **Usage has 3 consumers** → **Kafka** so billing, analytics, abuse each consume independently + replay.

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

**Flow:** client → **API Gateway** (auth + Redis rate-limit check) → SSE to **Chat Service**, which writes the user message, builds the prompt (history + pgvector RAG chunks by `user_id`), runs input through **Moderation**. **Model Router** picks small/large and, by KV-cache capacity, places it in the **per-model in-memory priority queue** (tier priority). GPU pool generates → Chat Service streams over SSE, moderates output chunks, saves the completed message. Cancel → Router → GPU stop. Each request emits a usage event to **Kafka**; Billing + ClickHouse consume independently (replay after a billing bug).

**Design notes:** context builder is a **module inside Chat Service** (no independent scaling, avoids a hot-path hop). Moderation is **separate** (own GPU/CPU footprint, different scale curve). The priority queue is **not Kafka/SQS** — the client is blocked on SSE right now, so durability buys nothing; a node crash just means retry. TTFT-style latency goes to Prometheus (time-series), not Kafka.

**Requirement map:** FR1 (chat+stream) = Gateway → Chat → Router → GPU; FR2 (list/continue) = Messages DB; FR3 (stop) = Chat cancel → Router → GPU; FR4 (RAG) = pgvector + context builder.

**What lives where:** **Messages DB** = history, ~1.5TB/day, source of truth. **Redis** = rate-limit counters, shared. **pgvector** = RAG embeddings by `user_id`. **In-memory queue** = pending requests, tier priority (not persistent). **Kafka** = usage log, 3 consumers + replay. **ClickHouse** = analytics.

## Step 7: Main flow: sending a message and streaming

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

Pick each store from its access pattern.

| Data | Access pattern | Store | Why this store |
|---|---|---|---|
| Conversations list | newest-first list per user | **DynamoDB/Cassandra** (PK `user_id`, SK `updated_at#conv_id`) | one partition per user, naturally ordered, no joins |
| Messages | append per turn, read one conversation in order | **DynamoDB/Cassandra** (PK `conversation_id`, SK ULID `message_id`) | ~1.5TB/day firehose, single key access, time-sortable id |
| Accounts, billing plans, RAG chunks | small, relational, read-heavy | **Postgres** (+ pgvector for chunks) | correctness and joins matter more than write volume |
| Usage events | ~20K/sec, 3 consumers, analytics | **Kafka → ClickHouse/warehouse** | durable replayable log feeding billing + analytics |

```
conversations   PK: user_id, SK: updated_at#conv_id     -- list chats newest first
messages        PK: conversation_id, SK: message_id (time-sortable, ULID)
usage           Kafka → ClickHouse/warehouse (analytics + billing)
doc_chunks      Vector DB (pgvector / Pinecone / Milvus), filter by user_id
```

`message_id` is a time-sortable ULID so the sort key doubles as chronological order; each message carries `token_count` so Kafka usage reconciles against stored history for billing.

**Why not one Postgres?** Messages = 1.5TB/day append stream, dead-simple access, no joins — you'd be sharding and fighting write amplification in weeks. DynamoDB/Cassandra scale writes linearly. Accounts, plans, RAG chunks are small + relational → stay on Postgres where ACID/joins pay off; pgvector rides along (tiny per-user set, SQL has no native nearest-vector query).

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Streaming: SSE and connection handling
**NFR: TTFT + smooth streaming, no lost partial answers.**

- **SSE** (`text/event-stream`, an open HTTP response): proxy/CDN friendly, auto-reconnect. Chat Service ↔ inference: gRPC stream, tokens forwarded + buffered.
- Checkpoint the partial every ~N tokens → shows on reload after a disconnect. Finish in background or stop: product decision.
- **Stop button:** stop API → cancel to inference → GPU slot freed at once (saves cost).

**Trade-off:** ~200K long-lived connections → connection limits + graceful drain on Chat Service nodes.

### 9.2 Context window management
**NFR: cost + TTFT (every input token costs money and latency).**

Context is limited (like 128K tokens):
- **Sliding window / truncation:** system prompt + last K turns that fit the budget.
- **Summarization:** running summary of old turns (small model, async) → `conversation.summary`. Context = system prompt + summary + recent turns.
- **RAG:** chunk docs → embeddings in a vector DB; query fetches top 5 chunks into context, never the whole doc.
- Budget order: system prompt > current message > RAG chunks > recent turns > summary. Overflow → cut from the bottom.
- File upload: S3 + SQS job → embedding worker (retry + DLQ). One consumer, task distribution → no Kafka.

**Trade-off:** summary is cheap but lossy; the model sometimes forgets old details.

### 9.3 GPU fleet, queueing and model routing
**NFR: 99.9% availability under overload + GPU cost.**

- **Continuous batching:** many requests in one batch, new ones join midway → GPU utilization 2–5x.
- **Admission control:** pool capacity (KV cache memory) is limited → wait in queue; too long → free tier gets 429 or a smaller model. Backpressure, not a crash.
- **Priority:** enterprise > plus > free; free tier has a max queue wait.
- **Model routing:** "hi", simple factual, title generation → small (10x cheaper). Coding/reasoning/long → large. User-picked model → use it.
- **Autoscaling:** model load takes minutes → scale on queue depth, pre-warm on the daily pattern, reserved capacity for peak + enterprise.

**Trade-off:** at peak the free tier gets a worse experience (429/small model) to protect paid TTFT.

### 9.4 Caching, rate limits, cost and safety
**NFR: cost, no GPU waste from abuse, safety.**

- **Prompt caching (prefix/KV cache):** system prompt + conversation start repeat every turn → prefix KV cache, compute only new tokens. Hence **sticky-route to the same GPU node**.
- **Response cache:** semantic, only generic queries ("what is GST"), never personal chats.
- **Rate limits:** token bucket per user per tier: requests/min + tokens/day, at the gateway with Redis. Enterprise → org-level quota.
- **Cost control:** max output tokens per tier, small model routing, cancel on stop, prompt caching, batching, per-user cost alerts.
- **Safety:** fast input classifier (jailbreak, harmful). Output chunks checked while streaming; unsafe → stop, send a safe message. Flag/ban abusers, mask PII in logs.

**Trade-off:** output moderation → a bit of latency + cost.

## Step 10: Decision table (what we chose, why, what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **SSE** for streaming | One-way, simple HTTP, auto-reconnect | **WebSocket:** more infra. **Polling:** no token feel. Sacrifice: separate POST for stop |
| **In-memory priority queue + admission control** | Graceful degrade, paid priority | **Straight to GPU:** OOM on spikes. **Kafka/SQS:** useless durability, latency. Sacrifice: client retries on router crash |
| **Model routing small vs large** | 5–10x saving | **All large:** bill + latency. **All small:** poor on hard questions. Sacrifice: wrong route → weak answer |
| **Summary + recent turns** for context | Lower token cost, long chats work | **Full history:** overflow, every turn costly. Sacrifice: summary is lossy |
| **Prefix/KV cache + sticky routing** | Saves prefix compute, lower TTFT | **Random LB:** prefix recomputed per turn. Sacrifice: hot nodes |
| **DynamoDB/Cassandra** for messages | ~1.5TB/day, ~12K writes/sec, simple key access | **Postgres:** heavy sharding, no joins needed. Sacrifice: no ad-hoc queries/joins |
| **Kafka** for usage events | ~20K events/sec, 3 consumers, replay | **SQS:** one consumer, no replay. **Sync billing:** slow billing → slow chat. Sacrifice: Kafka ops cost |
| **Redis** for rate limits | Shared counters across gateways, sub-ms | **Local limits:** bypassed by switching nodes. Sacrifice: fail open when down, approximate |
| **pgvector** for RAG | Small per-user set, Postgres already runs | **Pinecone/Milvus:** right at billions, extra system now. Sacrifice: migrate at large scale |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Inference node crash mid-stream | Answer stops midway | Retry on another node (continue or regenerate), mark `FAILED` |
| Client disconnect | Stream breaks | Partial checkpoint, show on reconnect; configurable cancel → GPU freed |
| Moderation down | Safety risk | Fail closed for high-risk categories, or rule-based fallback |
| Vector DB slow | RAG latency | Timeout, answer without RAG + tell the user |
| Bot spam | GPU waste | Token bucket, CAPTCHA, abuse detection |

## Step 12: How to make it better (say this yourself at the end)

> "If I had more time, I would improve these:"
- **Speculative decoding:** small model drafts, large verifies → tokens/sec 2–3x
- **Multi-region GPU fleet:** region-aware routing, spill to another region when capacity runs out
- **Batch/offline tier:** non-urgent jobs (summaries, evals) on cheaper off-peak GPUs
- **Learned router:** thumbs up/down feedback decides small vs large better
- **Observability:** TTFT p50/p99, tokens/sec, queue wait, GPU utilization, cost per 1K tokens per tier, cache hit rate, quality evals

## Step 13: Likely follow-up questions

- "Traffic 5x, no GPUs?" → admission control, priority queue, small model for free tier, tighter rate limits
- "How to lower TTFT?" → time to first token: less queue wait, prefix cache, shorter prompt, nearby region
- **Senior signal:** raise it yourself that GPU concurrency is limited by **KV-cache memory**, not FLOPs. Admission control should use KV-cache headroom, and hot nodes created by sticky routing need a fallback (send to another node and accept the prefix cache miss)

## 2-minute recap (read this before the interview)

> GPU = cost + bottleneck. POST → SSE stream. Chat Service builds context (system prompt + summary + recent turns + RAG chunks), input moderation, Router picks small/large. In-memory priority queue (by tier, no Kafka) + admission control. Continuous batching + prefix KV cache → sticky routing. Output moderation on chunks, message in DynamoDB/Cassandra. Usage via Kafka → billing + ClickHouse. Redis rate limits: requests/min + tokens/day. Overload → small model, 429 for free tier.

## Checklist

- [ ] I can explain the SSE streaming flow and how the stop button cancels the GPU work
- [ ] I can explain the GPU count estimate and why "the GPU is the bottleneck"
- [ ] I can explain truncation, summarization and RAG for the context window
- [ ] I can explain the priority queue, admission control and continuous batching
- [ ] I can explain cost control with model routing and prompt caching
- [ ] I can explain per-tier rate limits and the safety layer
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can tell metrics like TTFT and tokens/sec
