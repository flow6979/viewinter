---
title: AI Stack in 2026
order: 34
time: 35
---

# AI Stack in 2026

The stack for building agents changed a lot in 2026. People now talk less about frameworks and more about **harnesses** (a ready-made agent loop with tools and a sandbox) and **managed runtimes**. MCP became stateless, Agent Skills and A2A moved into a neutral foundation, and OpenAI shut down its visual Agent Builder. Interviewers ask about this to see whether you are stuck on 2024 tutorials or know today's stack, and whether you pick a new tool by its trade-offs rather than its hype.

This page is written **as of December 2026**. Every product comes with its version or status and the month, because this area changes every few months. The deep tour of frameworks is in [Agent Frameworks and Tooling](19-agent-frameworks.md), and Deep Agents has its own page, [Deep Agents](33-deep-agents.md).

**After this page you can answer:**
- "What is the difference between a framework and a harness, and why is everyone building harnesses in 2026?"
- "What changed in the MCP 2026-07-28 spec, and what happens to older servers?"
- "What is the difference between an Agent Skill and an MCP tool? When do you use each?"
- "Which layer do MCP, A2A and AG-UI each sit at?"
- "Would you build and run the agent yourself, or put it on AgentCore, Claude Managed Agents or Agent Runtime?"
- "Where do you run code the LLM wrote? E2B, Modal or a container?"
- "How would you system-design a deep research agent?"
- "Which names changed or shut down in 2026, so you do not get them wrong in an interview?"

## Words you need first

New to agents? Read [Agent Foundations](01-agent-foundations.md) and [Tools, MCP & A2A](07-tools-mcp-a2a.md) first.

| Word | Plain meaning |
|---|---|
| Framework | A library you use to assemble your own agent loop: LangGraph, Google ADK, Strands. You choose the pieces. |
| Harness | A ready-made agent: the loop, file and shell tools, subagents and context compaction come wired together. You give the prompt and tools; the rest runs. |
| Managed runtime | A cloud service that hosts your agent: sessions, scaling, sandbox, identity, tracing. |
| Sandbox | An isolated machine or container where code the agent wrote runs, so your server stays safe. |
| MCP | Model Context Protocol: an open standard for connecting tools and data to any agent. |
| MRTR | Multi Round-Trip Request: the MCP 2026-07-28 way for a server to return "I need more info", after which the client resends the request with the answers. |
| Agent Skill | A folder with a `SKILL.md` (instructions) and scripts; the agent reads it in full only when the task needs it. |
| AGENTS.md | A file at the repo root that tells coding agents how to build, how to run tests, and what not to touch. |
| AAIF | Agentic AI Foundation: a neutral home inside the Linux Foundation for MCP, AGENTS.md, A2A and Agent Skills. |
| A2A | Agent2Agent protocol: a standard for one agent to hand work to an agent from another team or company. |
| AG-UI | A protocol for events between an agent backend and a frontend: streaming text chunks, tool calls and state updates to the UI. |
| Memory layer | A separate service that pulls facts out of conversations, stores them, and returns the relevant ones in the next session. |
| Computer use | The model looks at screenshots and drives the mouse and keyboard, the way a person uses a screen. |
| Deep research agent | A long-running agent that makes a plan, reads many sources in parallel and writes a report with citations. |

## Big picture

Think of today's agent stack in layers. The model and gateway are at the bottom, the harness or framework is in the middle, tools, protocols, sandbox and memory sit around it, and the UI is on top. A managed runtime packs all of this into one service and sells it.

```mermaid
flowchart TD
    UI["App UI: chat, dashboard"] -->|AG-UI events| H["Harness or framework"]
    H --> GW["Model gateway: LiteLLM, OpenRouter"]
    GW --> M["Models: Claude, GPT, Gemini, open models"]
    H -->|MCP| T["Tool servers: GitHub, DB, Jira"]
    H -->|A2A| PA["Another team's agent"]
    H --> SK["Agent Skills: SKILL.md folders"]
    H --> SB["Sandbox: E2B, Modal, Cloudflare"]
    H --> MEM[("Memory layer: Mem0, Zep")]
    H --> OBS["Tracing and evals: LangSmith, Langfuse"]
    MR["Managed runtime: AgentCore, Agent Runtime, Claude Managed Agents"] -.->|hosts| H
    MR -.-> SB
    class H hot
    classDef hot fill:#111,color:#fff
    classDef dim fill:#fff
```

*Diagram:* The harness is in the middle. Tools connect through MCP, other agents through A2A, the UI through AG-UI. A managed runtime can host both the harness and the sandbox.

This page follows that order: first the shift to harnesses, then the protocols (MCP, Skills, A2A, AG-UI), then frameworks, runtimes, sandboxes, memory, browser agents, and at the end a design pattern and a way to choose.

## ⭐ The harness is the product

**In one line:** In 2026 the big players ship a full **agent harness**, not just a framework: the loop, file and shell tools, subagents, context compaction, permissions and a sandbox together, so you only write the prompt, tools and policy.

**Why it exists:** Coding agents like Claude Code and Codex showed that a good agent is not just "an LLM plus a tool loop". It has many small parts: putting big tool outputs in a file, summarizing when the context fills up, giving a subagent its own context, asking for approval before a risky command. If every team writes all of this itself, it takes months. So vendors opened up their tested harness as a library or a service.

**Picture it:** A framework is the kitchen equipment (stove, pots, spices); you cook. A harness is a cloud kitchen's ready setup: hand over the recipe card (prompt) and ingredients (tools), and the line runs. A managed runtime is that whole cloud kitchen on rent, electricity and cleaning included.

```mermaid
flowchart LR
    P["Your prompt, tools, policy"] --> L["Agent loop"]
    L --> BT["Built-in tools: files, shell, search"]
    L --> SA["Subagents: own context"]
    L --> CC["Compaction and offload"]
    L --> PM["Permissions and approvals"]
    BT --> SB["Sandbox"]
    L --> TR["Tracing"]
    class L hot
    classDef hot fill:#111,color:#fff
    classDef dim fill:#fff
```

*Diagram:* With a harness you write only the box on the left; the loop and all the pieces around it come wired together.

**How it works, step by step:**

1. You give the harness a model, a system prompt, your custom tools and permissions.
2. The harness adds its built-in tools: file read/write/edit, shell (in a sandbox), search, spawning subagents.
3. The loop runs: the model asks for a tool, the harness checks permissions, runs it and returns the result.
4. When the context starts to fill up, the harness summarizes older history or offloads big outputs to files.
5. For a big job, the harness sends a subagent off with its own context and takes back only its final answer.
6. To deploy, the same harness can run on a managed runtime.

**The main harnesses in 2026:**

| Harness | From | Status (December 2026) | What stands out |
|---|---|---|---|
| Deep Agents | LangChain | Python `deepagents` 0.7.x, JS 1.18 | model-agnostic, pluggable file backends, built on LangGraph. [Deep Agents](33-deep-agents.md) |
| Claude Agent SDK | Anthropic | Python 0.2.x, TS 0.3.x | the Claude Code harness as a library. [Claude Agent SDK](29-claude-agent-sdk.md) |
| Codex SDK | OpenAI | `@openai/codex-sdk` 0.180; Python `openai-codex` | start, continue and resume Codex threads from your code; built on the JSON-RPC app-server |
| Strands Harness | AWS | launched September 2026, `strands-harness` 0.8 | file, shell and web tools, MCP and Skills; AgentCore harness defaults are built on it |
| `HarnessAgent` | Vercel AI SDK 7 | `ai` 7.1 | a ready agent class for TypeScript apps |
| Antigravity SDK | Google | 0.1.x alpha (November 2026) | the harness behind Google's products; the hosted version is Managed Agents in the Gemini API (preview) |
| AgentCore Harness | AWS Bedrock | GA June 2026 | a managed harness on AgentCore Runtime |

**The lesson of visual builders:** OpenAI's Agent Builder (the drag-and-drop part of AgentKit) shut down on **30 November 2026**; it was announced in June 2026. OpenAI pointed users to the Agents SDK or ChatGPT Workspace Agents. ChatKit (the chat UI kit) is still available. The point: logic that lives only on a vendor's visual canvas can disappear with one decision by that vendor. Keeping logic in code SDKs and open protocols is safer.

**Interview tip:** "Framework vs harness?" Say: "In a framework I assemble the loop and the pieces myself, like LangGraph or ADK. In a harness the loop, file tools, subagents and compaction come tested, like Deep Agents or the Claude Agent SDK. For long open-ended work such as coding or research I use a harness; for a fixed business flow such as refund approval I use a framework or a plain workflow."

**Common mistake:**
- Putting a harness on every small job. An FAQ bot does not need a file system and subagents; the extra tool schemas eat tokens on every turn.
- Keeping business logic only in a vendor's visual builder. When Agent Builder shut down, such teams had to rewrite everything.

## ⭐ MCP 2026-07-28: what changed

**In one line:** The new MCP spec (28 July 2026) makes the protocol **stateless**: the `initialize` handshake and `Mcp-Session-Id` are gone, every request brings its own version and capabilities, and the server's mid-call questions now come through Multi Round-Trip Requests (MRTR).

**Why it exists:** In the old MCP there was a session between client and server, and the server could send requests back to the client. With 10 servers behind a load balancer you had to track "which server holds this session", and when a long-lived stream broke the work got stuck. MCP use grew a lot (close to half a billion Tier 1 SDK downloads a month) and more servers started running remotely, so the protocol had to behave like a normal HTTP API.

**Picture it:** MCP used to be like a phone call: first "hello, this is me" (the handshake), then the line stayed open. Now it is like submitting an IRCTC form: every request carries the full identity and details. If something is missing, the server sends the form back saying "fill in this field", and you fill it in and submit again.

**How it works, step by step:**

1. The client may first call `server/discover` (servers are required to implement it). This returns the supported versions, capabilities and the server's identity.
2. Every request carries `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in `params._meta`. Over HTTP, the `MCP-Protocol-Version` and `Mcp-Method` headers are also required (plus `Mcp-Name` on tool, resource and prompt calls), so a gateway can route without opening the body.
3. Results such as `tools/list` carry `ttlMs` and `cacheScope`, so the client can cache the list. The server should return tools in a deterministic order, which also helps the LLM prompt cache hit.
4. If the server needs a confirmation or extra input from the user, it returns `resultType: "input_required"` with `inputRequests`. The client asks the user and sends a **new request** (a new JSON-RPC `id`) with `inputResponses` and `requestState`.
5. If state is needed across calls, the server returns an explicit handle (such as `cart_id`) in the tool result, and the model passes it back as an argument to the next tool.
6. For long-running work there is the **Tasks** extension (`io.modelcontextprotocol/tasks`): you get a task handle, poll with `tasks/get`, and send input mid-way with `tasks/update`.

```http
POST /mcp HTTP/1.1
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2026-07-28
Mcp-Method: tools/call
Mcp-Name: create_refund

{"jsonrpc": "2.0", "id": 7, "method": "tools/call",
 "params": {"name": "create_refund", "arguments": {"payment_id": "pay_91", "amount_paise": 49900},
            "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {"elicitation": {}}}}}
```

Before the refund, the server needs the merchant's confirmation. It does not hold the request open; it returns `input_required`:

```json
{"jsonrpc": "2.0", "id": 7,
 "result": {"resultType": "input_required",
            "inputRequests": {"confirm_refund": {"method": "elicitation/create",
                "params": {"mode": "form", "message": "Refund Rs 499 on pay_91?",
                           "requestedSchema": {"type": "object",
                                               "properties": {"confirm": {"type": "boolean"}},
                                               "required": ["confirm"]}}}},
            "requestState": "eyJvcCI6InJlZnVuZCJ9.c2ln"}}
```

The client gets a "yes" from the merchant and sends a **new** request with the same `requestState`:

```json
{"jsonrpc": "2.0", "id": 8, "method": "tools/call",
 "params": {"name": "create_refund", "arguments": {"payment_id": "pay_91", "amount_paise": 49900},
            "inputResponses": {"confirm_refund": {"action": "accept", "content": {"confirm": true}}},
            "requestState": "eyJvcCI6InJlZnVuZCJ9.c2ln",
            "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {"elicitation": {}}}}}
```

The two requests are independent: the retry can land on any server instance, because the context it needs is in `requestState`.

**What else changed, in one table:**

| Area | In 2026-07-28 |
|---|---|
| Removed | the `initialize` handshake, `Mcp-Session-Id`, `ping`, `logging/setLevel`, SSE stream resume (`Last-Event-ID`) |
| New | `server/discover`, MRTR (`input_required`), `subscriptions/listen` (one stream for list changes), cacheable list results, `Mcp-Method` and `Mcp-Name` headers |
| Extensions framework | official extensions: MCP Apps (stable, interactive UI in the chat), Enterprise-Managed Authorization (stable), Tasks (beta, heading for core) |
| Auth | RFC 9207 `iss` validation is required; Dynamic Client Registration is deprecated, prefer Client ID Metadata Documents (CIMD) |
| Deprecated (keep working for at least 12 months) | Roots, Sampling, Logging, the old HTTP+SSE transport |
| SDKs | the TypeScript, Python, Go and C# Tier 1 SDKs were updated; Python `mcp` 2.0.0 shipped the same day |
| Registry | the official MCP Registry is still in **preview** |

The full message-level walk-through is in [Tools, MCP & A2A](07-tools-mcp-a2a.md).

**Interview tip:** "What does stateless MCP buy you?" Say: "Every request is self-contained, so an MCP server scales behind a load balancer like a normal HTTP service, with no sticky sessions. Server questions come through MRTR: the server returns `input_required` and the client retries with the answers. If you need state, an explicit handle travels in the tool arguments instead of hiding in the transport."

**Common mistake:**
- Saying "MCP starts with `initialize`" as if that were today's spec. That is the 2025 flow; many servers still speak it, but the new spec removed it.
- Trusting `requestState`. The spec says to treat it as attacker-controlled input: if it affects authorization or business logic, add an integrity check such as an HMAC and an expiry.

## ⭐ Agent Skills and AGENTS.md

**In one line:** An Agent Skill is a folder with a `SKILL.md` (name, description, instructions) and optional scripts or reference files; the agent first sees only the name and description and loads the full skill only when the task matches. AGENTS.md is a repo-level instruction file that every coding agent reads.

**Why it exists:** If you put company knowledge like "how we make a GST invoice" or "our deploy steps" into every prompt, the context fills up. Skills solve this with **progressive disclosure**: even with 50 skills, only 50 short descriptions go into the context. And because the format is open, a skill written once works across different agents.

**Picture it:** A skill is like the "how-to" cards on a Swiggy delivery partner's phone. Every card's title is visible; the "onboard a new restaurant" card opens only when that job comes up. AGENTS.md is the notice on the office door: "shoes outside, no entry to the server room without a pass", which everyone who walks in reads.

**How it works, step by step:**

1. You write `skills/gst-invoice/SKILL.md`: `name` and `description` in the frontmatter, steps below.
2. At start-up the agent reads only the frontmatter and adds a short list of skills to the system prompt.
3. When the user says "make a GST invoice for this order", the model picks the `gst-invoice` skill.
4. The harness reads the full `SKILL.md` and, if needed, runs the scripts it mentions in the sandbox.
5. AGENTS.md is different: it is always loaded, not on demand like a skill.

```markdown
---
name: gst-invoice
description: Use when the user asks for a GST invoice PDF for an order. Not for refunds.
---
# GST invoice
1. Get the order details with `get_order(order_id)`.
2. Pick CGST/SGST or IGST based on the state.
3. Run `scripts/render_invoice.py` to build the PDF and return its path.
```

**Skill vs MCP tool:**

| | Agent Skill | MCP tool |
|---|---|---|
| What it is | a folder of instructions and scripts | a callable function on a server |
| When it loads | only when the task matches | its schema goes to the model every turn |
| Who runs it | the agent itself, in its sandbox | the MCP server, with its own auth |
| Best for | "how to do it" knowledge, multi-step procedures | live data and actions: DB query, refund, ticket |

**Governance (who looks after it):** The **Agentic AI Foundation (AAIF)** was set up inside the Linux Foundation in December 2025, starting with MCP, AGENTS.md and goose. A2A joined in August 2026 and Agent Skills in October 2026 (donated by Anthropic). It has more than 250 member companies. So these standards no longer belong to one vendor.

**Interview tip:** "Skill or MCP tool?" Say: "A skill for procedures and knowledge, because it loads on demand and saves context. An MCP tool for actions or data on a live system, because it has its own auth and audit. Often both together: the skill says which MCP tools to run in which order."

**Common mistake:**
- Writing a vague skill `description` ("helpful invoice skill"). The model picks by description; write when to use it and when not.
- Putting secrets or API keys in `SKILL.md` or its scripts. Skills get shared; keep secrets in the sandbox's credential injection or the MCP server's auth.

## Protocol layers: MCP, A2A, AG-UI and payments

**In one line:** Each protocol handles a different relationship: MCP is agent to tools, A2A is agent to agent, AG-UI is agent to UI, and payment protocols are agent to money.

**Why it exists:** Interviews often ask "if we have MCP, why A2A?" The answer is clear only when you know each protocol's layer.

**Picture it:** A Zomato restaurant partner. Talking to kitchen equipment (MCP), sharing an order with another restaurant (A2A), showing "your order is being prepared" in the customer's app (AG-UI), and the payment gateway (AP2, ACP, x402).

```mermaid
flowchart LR
    U["User's app"] <-->|"AG-UI: event stream"| A["Your agent"]
    A -->|"MCP: tools and data"| T["Tool servers"]
    A -->|"A2A: hand off work"| B["Partner company's agent"]
    A -->|"AP2, ACP, x402: payment"| P["Payment rails"]
```

*Diagram:* One agent talks in four directions, and each direction has its own protocol.

**How it works, step by step:**

1. **MCP** (AAIF): tools, resources, prompts. Stateless since 2026-07-28.
2. **A2A** (AAIF since August 2026): find another agent through its Agent Card, send a task, track `submitted → working → completed`. Details in [Tools, MCP & A2A](07-tools-mcp-a2a.md).
3. **AG-UI** (from CopilotKit, 1.0 in September 2026 with a frozen JSON Schema spec): the backend agent streams text chunks, tool calls and state changes to the frontend as standard events. Adapters exist for the major agent frameworks.
4. **Payments** (still new and fragmented): Google's **AP2** provides signed payment "mandates" and, since January 2026, is the authorization layer under **UCP (Universal Commerce Protocol)**, with Shopify and Walmart among the partners. **ACP** is OpenAI and Stripe's commerce protocol. **x402** is Coinbase's HTTP 402 payment protocol, now under an x402 Foundation. AWS AgentCore Payments supports x402, MPP, Stripe and PayPal.

**Interview tip:** "MCP vs A2A vs AG-UI?" Say: "MCP is vertical: it gives an agent tools and data. A2A is horizontal: it gets an opaque agent to do work for another agent. AG-UI connects the agent to the frontend so tool calls and progress show up live in the UI. The three are complementary."

**Common mistake:**
- Adding A2A to a multi-agent system inside one company and one framework. In-process calls or subagents are enough there; A2A is for org or vendor boundaries.
- Treating agent payments as solved. The protocols are still consolidating; keep human approval and limits on flows that move real money.

## New frameworks: Strands, Vercel AI SDK, Mastra

**In one line:** Three frameworks started showing up in interviews more in 2026: AWS's **Strands Agents** (Python and TypeScript), Vercel's **AI SDK 7** (TypeScript) and **Mastra** (TypeScript); plus Agno and smolagents for smaller but distinct ideas.

**Why it exists:** Teams use plenty beyond LangGraph and ADK. An AWS shop will bring up Strands, a Next.js team the Vercel AI SDK. You should know each one's core idea and when to pick it.

**Picture it:** They are different models of the same car. Strands is best on the AWS highway, the Vercel AI SDK is best in the web-app city, and Mastra is the TypeScript family car (agents + workflows + memory + evals).

**How it works, step by step:**

| Framework | Core idea | Version (December 2026) | When to pick it |
|---|---|---|---|
| Strands Agents | model-driven loop: give the model tools and it runs the loop; Strands Harness is the ready agent | Python `strands-agents` 1.71, TS `@strands-agents/sdk` 1.30 | AWS stack, deploying on Bedrock and AgentCore |
| Vercel AI SDK 7 | `ToolLoopAgent` as the core agent class, `WorkflowAgent` for durable runs, tool approvals, `HarnessAgent`; 7.1 adds `steer()` and `queue()` | `ai` 7.1 (7.0 in June 2026) | TypeScript, Next.js, products with streaming UI |
| Mastra | a TypeScript framework with agents, workflows, memory and evals in one place | `@mastra/core` 1.91 (1.0 in January 2026) | a TS backend team that wants everything in one place, LangGraph-style |
| Agno | a Python framework plus the AgentOS runtime; v3 added a durable job queue, 3.2 added A2A | 3.3 (3.0 in August 2026) | a Python team that wants its own runtime with the framework |
| smolagents | Hugging Face's small library; `CodeAgent` writes Python code instead of JSON tool calls | 1.26 | for understanding "code actions vs JSON tool calls" and for research |

**Interview tip:** "What if you have to build an agent in TypeScript?" Say: "If the product has a streaming UI and Next.js, the Vercel AI SDK 7 `ToolLoopAgent`, and `WorkflowAgent` for durable work. If the backend needs workflows, memory and evals in one framework, Mastra. For Python on AWS, Strands, because it connects straight to AgentCore."

**Common mistake:**
- Picking a framework by popularity. First ask: what language, where does it deploy, do you need durable execution, and is the model provider fixed?
- Running smolagents' `CodeAgent` without a sandbox. The code the model writes will run on your machine.

## ⭐ Managed agent runtimes

**In one line:** A managed runtime is a cloud service that hosts the agent loop, sessions, sandbox, identity, memory and tracing, so you do not have to build containers, scaling and credential handling yourself.

**Why it exists:** A demo agent runs on a laptop. In production, 10,000 users need separate sandboxes, OAuth tokens on the user's behalf, long-running runs, audit logs and cost limits. Building that "agent infra" is a product in itself, so every cloud started building it and selling it.

**Picture it:** Hosting your own agent is like running your own generator. A managed runtime is a grid connection. With the generator you have full control but the maintenance is yours; the connection is easy, but the tariff and rules are the provider's.

```mermaid
flowchart LR
    APP["Your app"] --> RT["Runtime: an isolated environment per session"]
    RT --> AG["Your agent code or config"]
    AG --> GWY["Gateway: APIs as MCP tools"]
    AG --> ID["Identity: a vault for the user's tokens"]
    ID --> EXT["Third-party APIs: Gmail, Jira"]
    AG --> MEMS[("Memory service")]
    AG --> CI["Code interpreter or browser sandbox"]
    RT --> OB["Observability and evals"]
    RT --> POL["Policy: which tool when"]
```

*Diagram:* This is an AgentCore-like layout; other runtimes use different names, but the pieces are about the same.

**How it works, step by step:**

1. You deploy agent code (or just config: model, prompt, tools) to the runtime.
2. The runtime gives each user or session its own isolated environment.
3. An identity service holds tokens for third-party APIs on the user's behalf; the agent never gets the raw secret.
4. A gateway turns your APIs into MCP tools.
5. Memory, tracing and evals come from built-in services.
6. You pay per session or per hour.

| Runtime | From | Status (December 2026) | What stands out |
|---|---|---|---|
| Amazon Bedrock AgentCore | AWS | GA October 2025, SDK `bedrock-agentcore` 1.30 | modules: Runtime, Gateway, Identity, Memory, Code Interpreter, Browser, Observability, Policy, Evaluations, Harness, Registry, Payments. Runtime supports MCP 2026-07-28. Starter Toolkit archived in December 2026, now the AgentCore CLI |
| Claude Managed Agents | Anthropic | public beta April 2026 | hosted agent loop + sandbox, sessions, credential vaulting, tracing; later your own sandbox on Cloudflare, Daytona, Modal or Vercel, and MCP tunnels |
| Agent Runtime (Gemini Enterprise Agent Platform) | Google | platform renamed from Vertex AI (April 2026); the runtime was formerly Agent Engine | deploy ADK agents (`agents-cli`, `-d agent_runtime`), Memory Bank, Agent Platform Sandbox; operations can run up to 7 days |
| Microsoft Foundry Agent Service | Microsoft | formerly Azure AI Foundry | hosted agents (a sandbox per session) in preview in April 2026; at Ignite (November 2026) egress controls, the A2A tool and external-agent registration went GA |
| LangSmith Managed Agents | LangChain | public beta August 2026 | host Deep Agents with `mda deploy` |

**Build vs buy:**

| Host it yourself (Kubernetes, Cloud Run) | Use a managed runtime |
|---|---|
| strict data-residency or on-prem needs (such as payment data under RBI rules) | small team, need to ship fast |
| freedom to change both model and cloud | already on that cloud, with IAM and billing there |
| very high traffic, where per-session pricing gets expensive | building a per-user sandbox and token vault yourself looks hard |

**Interview tip:** "Where would you host an agent for a company like PhonePe?" Say: "First I check data residency and compliance. If payment data must stay in India, I self-host in our VPC or use a managed runtime in that region. Building a sandbox and a credential vault is expensive, so if compliance allows, a managed runtime like AgentCore or Agent Runtime, with the agent code in an open framework to keep lock-in low."

**Common mistake:**
- Running the agent loop and the sandbox in the same process. The model's code runs in the sandbox; keep the loop and the secrets outside it.
- Writing agent logic only in the runtime's proprietary config. Remember the Agent Builder lesson: logic in code, the runtime only hosts.

## ⭐ Sandboxes

**In one line:** A sandbox is an isolated environment (a microVM, a container or an isolate) where the agent's code and shell commands run with CPU, memory, time and network limits, so wrong or malicious code cannot touch your server or other users.

**Why it exists:** Coding and data agents now get work done by running code. If the model writes `rm -rf`, or a prompt injection makes it "send the env variables to some URL", and that runs on your app server, the damage is big. Every serious harness (Deep Agents, ADK `EnvironmentToolset`, OpenAI Agents SDK sandbox agents, Claude Managed Agents) now connects to a sandbox provider.

**Picture it:** A Zerodha paper-trading account. Try a new strategy there: if it goes wrong, no real money is lost. A sandbox is the same thing for code.

**How it works, step by step:**

1. The agent gets a tool like `execute`, but the command goes to the sandbox, not your server.
2. The sandbox provider starts a microVM or container.
3. Files are written inside the sandbox; when the work is done, take a snapshot or shut it down.
4. The network is off by default or on an allow-list; secrets are injected only when needed.
5. Every user or session gets its own sandbox, so one tenant cannot see another's files.

| Isolation | How strong | Example |
|---|---|---|
| Plain container (Docker) | weak: shares the kernel | local dev, trusted code |
| A user-space kernel like gVisor | in between | multi-tenant containers |
| microVM (Firecracker) | strong: its own kernel | E2B |
| V8 isolate | light and fast, but a limited runtime | Cloudflare Workers |

| Provider | Status (December 2026) |
|---|---|
| E2B | microVM sandboxes, SDK `e2b` 2.68; integrations for both Deep Agents and ADK |
| Modal | serverless compute with a Sandbox API, SDK 1.7 |
| Daytona | open-source repo archived and core development moved private in June 2026; the SDK is still active (2.20) |
| Cloudflare | Sandboxes and Containers GA in April 2026 (Sandboxes run on Containers) |

**Interview tip:** "How would you run LLM code safely?" Say: "A separate microVM sandbox per session, CPU, memory and time limits, network deny-by-default or an allow-list, no secrets inside the sandbox but a scoped token when needed, and the sandbox destroyed after the work. If files must be kept, a snapshot or separate storage. The loop and credentials stay outside the sandbox."

**Common mistake:**
- Leaving sandboxes running. Sandboxes cost money until shut down; set a TTL and clean up.
- Relying only on file permissions. Even Deep Agents' filesystem permissions do not apply to the sandbox's `execute` command; for the shell, the sandbox is the boundary.

## Memory layers: Mem0, Zep and Letta

**In one line:** A memory layer is a separate service that pulls durable facts out of conversations ("the user is vegetarian", "lives in Bengaluru"), updates old facts, and searches and returns the relevant ones in the next session.

**Why it exists:** You cannot always keep the whole history in the context window. A framework's basic store gives you key-value storage; deciding which facts to extract, when to replace an old fact and which ones are relevant is the memory layer's job. Details and patterns are in [Memory & Context](05-memory-context.md).

**Picture it:** Your neighbourhood kirana shop owner. He remembers that you buy Amul Taaza, and when you switched to Akshayakalpa he dropped the old fact and remembered the new one.

**How it works, step by step:**

1. After each turn the conversation goes to the memory service.
2. It uses an LLM to extract facts and checks which are new and which replace old ones.
3. Facts are saved in a vector index or a knowledge graph.
4. In the next session the agent asks for the top facts for its query and adds them to the prompt.

| Tool | Core idea | Status (December 2026) |
|---|---|---|
| Mem0 | a memory layer that extracts, updates and retrieves facts | `mem0ai` 2.2 (2.0 in April 2026) |
| Zep / Graphiti | a temporal knowledge graph: it also remembers when each fact was true | `graphiti-core` 1.0.1 (December 2026, the first stable API) |
| Letta | the successor to MemGPT; now focused on Letta Code, with git-backed "context repositories" | Letta Code in 2026 |

**Interview tip:** "How would you build long-term memory?" Say: "I would not save the raw history. After each session I extract facts, update older conflicting facts, keep them in a per-user namespace, and put only the top-k relevant facts into the prompt in the next session. If it matters when something was true, a temporal graph like Graphiti."

**Common mistake:**
- Putting every message into memory. Memory fills with noise and wrong facts come back.
- Forgetting user delete requests. Memory holds personal data; provide a way to delete and export it.

## Browser and computer-use agents

**In one line:** Browser agents read a web page's DOM or accessibility tree and click and type; computer-use agents look at screenshots and drive the whole screen. Use both only when there is no API.

**Why it exists:** Many old portals (government forms, vendor dashboards) have no API. These tools matured a lot in 2026: Browser Use 1.0 shipped and Anthropic computer use went GA.

**Picture it:** An API is ordering from a restaurant by phone. A browser agent is opening the app and ordering yourself. Computer use is handing your screen to someone and saying "you drive".

**How it works, step by step:**

1. The agent gets a goal: "check tomorrow's Tatkal availability on IRCTC" (keeping the terms of service in mind).
2. A browser agent reads the page's DOM or accessibility tree; a computer-use agent takes a screenshot.
3. The model picks the next action: click, type, scroll.
4. The action runs, the new state is observed, and the loop continues.
5. Human approval on login, payment or any irreversible step.

| Tool | Status (December 2026) |
|---|---|
| Browser Use | 1.0 in November 2026: a rewrite that drives Chrome through a persistent REPL over the DevTools protocol |
| Stagehand (Browserbase) | v4 in August 2026; `act`, `extract` and `observe` calls; internals moved into a browser extension |
| Anthropic computer use | GA in August 2026 (`computer_toolset_20260801`) |
| OpenAI computer use | the Responses API `computer` tool, with `ComputerToolset` and `BrowserToolset` helpers |

Remember the order: **API → script → DOM agent → vision agent**. Details are in the browser section of [Tools, MCP & A2A](07-tools-mcp-a2a.md).

**Interview tip:** Say: "First I look for an API. If there is none and the flow is fixed, a Playwright script. If the flow keeps changing, a DOM-based agent like Browser Use. Vision-based computer use is the last resort, because it is slow and expensive. Human approval on login and payment."

**Common mistake:**
- Treating text on the page as instructions. Web pages are the biggest source of prompt injection.
- Using an agent even for a fixed flow. A script is cheaper, faster and deterministic.

## ⭐ Deep-research agent pattern

**In one line:** A deep-research agent is a long, async job: it breaks the question into sub-questions, gets the user to confirm the plan, hands the sub-questions to parallel researchers, keeps notes in files, and writes a report with citations.

**Why it exists:** A question like "Zerodha vs Groww: market share and product comparison in 2026" cannot be answered by one search. You have to read 50 sources, and that does not fit in one context window. So you need planning, subagents and file-based notes. This is the favourite agent system-design question of 2026.

**Picture it:** A McKinsey-style team. The partner (planner) breaks the question down, analysts (subagents) read different topics and write notes, and the partner reads the notes and builds the final deck.

```mermaid
flowchart TD
    Q["User's question"] --> PL["Planner: sub-questions"]
    PL --> AP{"User approves the plan?"}
    AP -->|yes| SP["Sub-questions queue"]
    AP -->|change it| PL
    SP --> R1["Researcher 1"]
    SP --> R2["Researcher 2"]
    SP --> R3["Researcher 3"]
    R1 --> N[("Notes files with sources")]
    R2 --> N
    R3 --> N
    N --> W["Writer: report draft"]
    W --> CC["Citation check"]
    CC --> OUT["Report with citations"]
```

*Diagram:* The planner and the writer can be the same agent; the researchers are subagents that return only their notes, not their whole context.

**How it works, step by step:**

1. The request becomes an async job (return a job id); show the user streaming progress.
2. The planner writes 5–10 sub-questions; the user approves or edits them.
3. Each sub-question goes to a researcher subagent: search, read pages, write only the relevant quotes and URLs to a notes file.
4. Researchers run in parallel, each with a budget (time, tokens, pages).
5. The writer reads the notes and writes the report, with a source next to every claim.
6. Citation check: is every cited URL in the notes? If not, drop the claim.
7. Save the report and notify the user.

**Where you find it:** OpenAI's deep-research models run in the Responses API's background mode. Gemini Deep Research and Deep Research Max have been in preview on the Interactions API since April 2026. LangChain's `open_deep_research` repo was archived in August 2026; this pattern is now built with [Deep Agents](33-deep-agents.md). ADK has a `deep-search` recipe ([Google ADK](28-google-adk.md)).

**Interview tip:** Say: "An async job, human approval on the plan, parallel researcher subagents with their own context, notes in files so the context does not fill up, a citation for every claim, and budget limits: max pages, max tokens, max time. For evals I would measure citation accuracy and coverage."

**Common mistake:**
- Putting every researcher's full output into the main agent's context. The context blows up; return only notes or a summary.
- Skipping the citation check. LLMs make up claims with no source.

## ⭐ One request through the whole stack: a Razorpay merchant agent

**In one line:** Follow one merchant request through the whole 2026 stack, so every layer's job makes sense in one place.

**Setup:** A merchant support agent in the Razorpay dashboard. Harness: Deep Agents or the Claude Agent SDK. Tools: Razorpay's internal MCP server (stateless, 2026-07-28). Procedures: a `settlement-report` skill. Code: a per-session sandbox. Memory: Mem0. Tracing: Langfuse. UI streaming: AG-UI events.

The merchant writes: **"Give me a CSV of last week's failed payments, and refund Rs 499 on pay_91."**

```mermaid
sequenceDiagram
    participant U as Merchant dashboard
    participant H as Agent harness
    participant M as Memory layer
    participant S as Razorpay MCP server
    participant X as Sandbox
    U->>H: request, AG-UI stream open
    H->>M: give me this merchant's facts
    M-->>H: likes CSV, IST timezone
    H->>H: load settlement-report skill
    H->>S: tools/call list_payments status failed
    S-->>H: 132 failed payments
    H->>X: run script to build the CSV
    X-->>H: failed_payments.csv
    H->>S: tools/call create_refund pay_91
    S-->>H: input_required, needs confirmation
    H->>U: show a confirm card
    U-->>H: yes
    H->>S: retry with inputResponses
    S-->>H: refund rfnd_77 created
    H->>U: CSV link and refund id
    H->>M: save the new fact
```

**How it works, step by step:**

1. **UI (AG-UI):** the dashboard takes an event stream from the agent: "looking up payments", tool-call cards and the final answer. The merchant never stares at an empty spinner.
2. **Memory:** the harness fetches the merchant's facts ("likes CSV", "dates in IST"). These go into the system prompt in a few short lines.
3. **Skill:** the model finds that the `settlement-report` skill's description matches. The harness loads the full `SKILL.md`: which columns, which script.
4. **MCP tool:** a `tools/call` for `list_payments` goes out with the `Mcp-Method` and `Mcp-Name` headers. The gateway uses those headers for rate limits and routing. `tools/list` is already cached (`ttlMs`).
5. **Sandbox:** the Python script that turns 132 rows into a CSV runs in the sandbox, not on the app server. The file goes from the sandbox to storage.
6. **MRTR:** on `create_refund` the server returns `input_required`. A confirm card shows up in the UI. The merchant says "yes", and the client sends a new request with `inputResponses` and `requestState`. The refund goes through.
7. **Tracing:** every step (memory lookup, skill load, two tool calls, sandbox run, retry) is a span in Langfuse. Later you can put this trace into an eval dataset and turn it into a regression test.
8. **Memory update:** a fact like "the merchant confirms refunds before they run" gets saved.

**Interview tip:** Use this example as your "end-to-end agent design" story. One line per layer: UI streaming, memory, skill, MCP tool, sandbox, human confirmation, tracing.

**Common mistake:**
- Writing the refund confirmation only in the prompt ("confirm first"). Make the confirmation code-enforced: MRTR on the server or `interrupt_on` in the harness, so even if the model forgets, no refund happens without a "yes".

## Renames and shutdowns in 2026

Using an old name is not a mistake in itself, especially if you also know the new one. The mistake is treating old names (Agent Engine, Agent Builder) as today's products, or recommending a product that has shut down. Remember this table.

| Before | Now | When |
|---|---|---|
| Vertex AI | Gemini Enterprise Agent Platform | April 2026 |
| Vertex AI Agent Engine | Agent Runtime | 2026 |
| Agent Starter Pack | Agents CLI (`google-agents-cli`); repo archived | 2026 |
| `google/adk-samples`, google.github.io/adk-docs | `google/adk-recipes`, adk.dev | 2026 |
| ADK Web's Visual Agent Builder | removed (ADK 2.15) | November 2026 |
| Gemini CLI | Google asks users to move to the Antigravity CLI | May 2026 |
| Azure AI Foundry | Microsoft Foundry | 2026 |
| OpenAI Agent Builder | shut down; Agents SDK or ChatGPT Workspace Agents | 30 November 2026 |
| AgentCore Starter Toolkit | archived; AgentCore CLI | December 2026 |
| Daytona open-source core | repo archived, development private | June 2026 |
| `deepagents-cli` | Deep Agents Code (`dcode`) | April 2026 |
| `deep-agents-ui`, `open_deep_research` | both repos archived | June, August 2026 |
| LangChain Agent Builder | LangSmith Fleet | March 2026 |
| MCP `initialize` handshake | removed (stateless core) | July 2026 |

**Interview tip:** If you are not sure a name is still current, say "this was earlier called X" or "as of my last check". That beats a confidently wrong name.

## ⭐ How to choose: a stack per scenario

**In one line:** Always start the stack from three questions: is the work open-ended or fixed, what are the team's language and cloud, and what does compliance require?

**How it works, step by step:**

1. Fixed business flow (refund, KYC check) → a workflow or graph framework (LangGraph, ADK `Workflow`), not a harness.
2. Long open-ended work (coding, research, RCA) → a harness (Deep Agents, Claude Agent SDK, Codex SDK, Strands Harness).
3. Language and cloud → AWS + Python: Strands + AgentCore. GCP: ADK + Agent Runtime. TypeScript web: Vercel AI SDK or Mastra. Provider-neutral Python: LangGraph or Deep Agents.
4. Keep tools in MCP servers and procedures in Skills, so the work survives a framework change.
5. If code runs, a sandbox provider from day one.
6. Tracing and evals from day one (LangSmith, Langfuse, Phoenix).

| Scenario | Stack |
|---|---|
| Swiggy support bot, fixed refund policy | LangGraph or ADK workflow, MCP tools, guardrails, Langfuse tracing |
| Razorpay internal coding agent | Claude Agent SDK or Codex SDK, per-session sandbox, Skills, AGENTS.md |
| Fintech research analyst agent | Deep Agents, E2B sandbox, CompositeBackend memory, citation evals |
| AWS-heavy enterprise, 50 internal agents | Strands + AgentCore (Runtime, Gateway, Identity, Registry) |
| GCP enterprise that needs Gemini built-ins | ADK + Agent Runtime + Memory Bank |
| Next.js consumer app with a chat UI | Vercel AI SDK 7, AG-UI-style streaming, MCP tools |

**Interview tip:** Say: "I protect the stack from lock-in in three layers: tools on MCP, procedures in Skills, and agent logic in an open-source framework or harness. The runtime and the model can change; these three survive."

**Common mistake:**
- Treating "newest" as "best". 0.x versions and preview products are a risk in production; check the version and status.

## Interview questions

**Q: What is the difference between a framework and a harness?**
A: A framework gives building blocks (graph, state, tools) and you assemble the loop. A harness gives a full tested agent: loop, file and shell tools, subagents, compaction, permissions. A harness for long open-ended work, a framework for a fixed flow.

**Q: What is the biggest change in MCP 2026-07-28?**
A: The stateless core: the `initialize` handshake and `Mcp-Session-Id` are gone. Every request carries its protocol version and capabilities in `_meta`, MRTR replaced server-initiated requests, and `server/discover` tells you the version.

**Q: How does MRTR work?**
A: The server returns `resultType: "input_required"` with `inputRequests` (such as an elicitation) and an optional `requestState`. The client gets the answer from the user and sends a new request (new `id`) with `inputResponses` and the same `requestState`. The server keeps no state in between.

**Q: What is the difference between an Agent Skill and an MCP tool?**
A: A skill is a folder of instructions and scripts that loads only when needed. An MCP tool is a live function whose schema goes out every turn and which the server runs with its own auth. A skill for procedures, a tool for live data and actions.

**Q: What is the AAIF and why does it matter?**
A: The Agentic AI Foundation inside the Linux Foundation, holding MCP, AGENTS.md, goose, A2A (August 2026) and Agent Skills (October 2026). It took these standards out of any single vendor's control, so companies adopt them without fear of lock-in.

**Q: What are the main pieces of AgentCore?**
A: Runtime (hosts the agent), Gateway (turns APIs into MCP tools), Identity (tokens on the user's behalf), Memory, Code Interpreter, Browser, Observability, Policy, Evaluations, Harness, Registry and Payments. You can mix and match.

**Q: What did OpenAI shutting down Agent Builder teach us?**
A: Keeping business logic only in a vendor's visual builder is risky. Keep logic in code (Agents SDK, LangGraph) and tools on MCP, so a platform change means a small rewrite.

**Q: How would you choose a sandbox for LLM code?**
A: A microVM (like E2B) for untrusted multi-tenant code; a container can do for trusted internal code. Network deny-by-default, limits, a sandbox per session, secrets outside, a TTL and cleanup.

**Q: When do you need a memory layer, and when is the framework store enough?**
A: If you only keep a few fixed keys (preferred language), the framework store is enough. When you need to extract facts from conversations, update them and find them by relevance, a memory layer like Mem0 or Zep.

**Q: Describe a deep research agent design in 2 minutes.**
A: An async job, a planner that writes sub-questions, user approval of the plan, parallel researcher subagents writing to notes files, a writer that builds the report with citations, a citation check, and a budget of pages, tokens and time. For evals, citation accuracy and coverage.

## Read next

- [Deep Agents](33-deep-agents.md)
- [Google ADK](28-google-adk.md)
- [Claude Agent SDK](29-claude-agent-sdk.md)
- [OpenAI Agents SDK](27-openai-agents-sdk.md)
- [Agent Frameworks and Tooling](19-agent-frameworks.md)
- [Tools, MCP & A2A](07-tools-mcp-a2a.md)
- [Memory & Context](05-memory-context.md)
- [Agents in Production](12-agents-in-production.md)

## Checklist

- [ ] I can explain the difference between a framework, a harness and a managed runtime, with an example.
- [ ] I can name the main 2026 harnesses (Deep Agents, Claude Agent SDK, Codex SDK, Strands Harness, Antigravity) and what each fits.
- [ ] I can explain what changed in MCP 2026-07-28: stateless core, `server/discover`, MRTR, extensions and deprecations.
- [ ] I can explain Agent Skill vs MCP tool vs AGENTS.md, and the role of the AAIF.
- [ ] I can explain MCP, A2A, AG-UI and the payment protocols along with their layers.
- [ ] I can explain the core idea of Strands, Vercel AI SDK 7 and Mastra and when to pick each.
- [ ] I can compare AgentCore, Claude Managed Agents, Agent Runtime and Foundry and make a build vs buy call.
- [ ] I can explain sandbox isolation levels and design safe code execution.
- [ ] I can draw the system design of a deep-research agent on a whiteboard.
- [ ] I can correctly name the 2026 renames and shutdowns (Agent Runtime, Microsoft Foundry, Agent Builder).
