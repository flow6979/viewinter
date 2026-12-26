---
title: AI Stack in 2026
order: 34
time: 35
---

# AI Stack in 2026

2026 me agent banane ka stack kaafi badal gaya. Framework se zyada ab **harness** (ready-made agent loop + tools + sandbox) aur **managed runtime** ki baat hoti hai. MCP stateless ho gaya, Agent Skills aur A2A ek neutral foundation me chale gaye, aur OpenAI ne apna visual Agent Builder band kar diya. Interviewer ye page wale sawal isliye poochhte hain ki dekh sakein tum 2024 ke tutorials pe atke ho ya aaj ka stack jaante ho, aur naye tool ko hype se nahi, trade-off se chunte ho.

Ye page **December 2026** ke hisaab se likha hai. Har product ke saath version ya status aur mahina diya hai, kyunki is area me cheezein har kuch mahine me badalti hain. Frameworks ka gehra tour [Agent Frameworks and Tooling](19-agent-frameworks.md) me hai, aur Deep Agents ka apna page [Deep Agents](33-deep-agents.md) hai.

**Is page ke baad tum ye jawab de paoge:**
- "Framework aur harness me kya farak hai, aur 2026 me sab harness kyun bana rahe hain?"
- "MCP 2026-07-28 spec me kya badla, aur purane servers ka kya hoga?"
- "Agent Skill aur MCP tool me kya farak hai? Kab kaunsa?"
- "MCP, A2A aur AG-UI teeno kis layer pe baithte hain?"
- "Agent ko khud banake chalaoge ya AgentCore, Claude Managed Agents ya Agent Runtime pe?"
- "LLM ka likha code kahan chalaoge? E2B, Modal ya container?"
- "Deep research agent ka system design kaise karoge?"
- "Kaunse naam 2026 me badle ya band hue, jo interview me galat bolna mehenga padega?"

## Pehle ye shabd samjho

Agents me naye ho? Pehle [Agent Foundations](01-agent-foundations.md) aur [Tools, MCP & A2A](07-tools-mcp-a2a.md) padho.

| Shabd | Simple matlab |
|---|---|
| Framework | Library jisse tum apna agent loop jodte ho: LangGraph, Google ADK, Strands. Pieces tum chunte ho. |
| Harness | Ready-made agent: loop, file aur shell tools, subagents, context compaction pehle se jude. Tum prompt aur tools do, baaki chalta hai. |
| Managed runtime | Cloud service jo tumhara agent host karti hai: sessions, scaling, sandbox, identity, tracing. |
| Sandbox | Alag-thalag machine ya container jahan agent ka likha code chalta hai, taaki tumhara server safe rahe. |
| MCP | Model Context Protocol: tools aur data ko kisi bhi agent se jodne ka open standard. |
| MRTR | Multi Round-Trip Request: MCP 2026-07-28 ka tareeka jisme server "aur info chahiye" lautata hai aur client jawab ke saath request dobara bhejta hai. |
| Agent Skill | Ek folder jisme `SKILL.md` (instructions) aur scripts hote hain; agent use tabhi poora padhta hai jab kaam me zarurat ho. |
| AGENTS.md | Repo ki root me rakhi file jo coding agents ko batati hai: build kaise karna, tests kaise chalane, kya nahi chhoona. |
| AAIF | Agentic AI Foundation: Linux Foundation ke andar neutral ghar jahan MCP, AGENTS.md, A2A aur Agent Skills rakhe gaye. |
| A2A | Agent2Agent protocol: ek agent ka doosri team ya company ke agent ko kaam saunpne ka standard. |
| AG-UI | Agent backend aur frontend ke beech events ka protocol: text chunks, tool calls, state updates UI tak stream karna. |
| Memory layer | Alag service jo baat-cheet se facts nikaal ke store karti hai aur agle session me relevant facts lautati hai. |
| Computer use | Model screenshots dekh ke mouse aur keyboard actions chalata hai, jaise insaan screen chalata hai. |
| Deep research agent | Lamba chalne wala agent jo plan banata hai, kai sources parallel me padhta hai aur citations ke saath report likhta hai. |

## Big picture

Aaj ke agent stack ko layers me socho. Neeche model aur gateway, beech me harness ya framework, uske aas-paas tools, protocols, sandbox aur memory, aur upar UI. Managed runtime in sab ko ek service me pack karke bechta hai.

```mermaid
flowchart TD
    UI["App UI: chat, dashboard"] -->|AG-UI events| H["Harness ya framework"]
    H --> GW["Model gateway: LiteLLM, OpenRouter"]
    GW --> M["Models: Claude, GPT, Gemini, open models"]
    H -->|MCP| T["Tool servers: GitHub, DB, Jira"]
    H -->|A2A| PA["Doosri team ka agent"]
    H --> SK["Agent Skills: SKILL.md folders"]
    H --> SB["Sandbox: E2B, Modal, Cloudflare"]
    H --> MEM[("Memory layer: Mem0, Zep")]
    H --> OBS["Tracing aur evals: LangSmith, Langfuse"]
    MR["Managed runtime: AgentCore, Agent Runtime, Claude Managed Agents"] -.->|host karta hai| H
    MR -.-> SB
    class H hot
    classDef hot fill:#111,color:#fff
    classDef dim fill:#fff
```

*Diagram:* Beech me harness hai. Tools MCP se, doosre agents A2A se, UI AG-UI se judte hain. Managed runtime harness aur sandbox dono ko host kar sakta hai.

Is page ka order yahi hai: pehle harness wala shift, phir protocols (MCP, Skills, A2A, AG-UI), phir frameworks, runtimes, sandboxes, memory, browser agents, aur end me ek design pattern aur chunne ka tareeka.

## ⭐ Harness hi product hai

**Ek line me:** 2026 me bade players sirf framework nahi, poora **agent harness** de rahe hain: loop, file aur shell tools, subagents, context compaction, permissions aur sandbox ek saath, taaki tum sirf prompt, tools aur policy likho.

**Ye kyun chahiye:** Claude Code aur Codex jaise coding agents ne dikhaya ki achha agent sirf "LLM + tools ka loop" nahi hai. Usme bahut chhoti-chhoti cheezein hoti hain: bade tool output ko file me daalna, context bharne pe summary banana, subagent ko alag context dena, risky command pe approval lena. Har team ye sab khud likhe to mahine lagte hain. Isliye vendors ne apna tested harness library ya service ki tarah khol diya.

**Aise socho:** Framework = kitchen ka saaman (chulha, bartan, masale), khana tum banaoge. Harness = cloud kitchen ka ready setup jahan recipe card (prompt) aur ingredients (tools) do, baaki line chalti hai. Managed runtime = woh poori cloud kitchen kiraye pe, bijli aur safai samet.

```mermaid
flowchart LR
    P["Tumhara prompt, tools, policy"] --> L["Agent loop"]
    L --> BT["Built-in tools: files, shell, search"]
    L --> SA["Subagents: alag context"]
    L --> CC["Compaction aur offload"]
    L --> PM["Permissions aur approvals"]
    BT --> SB["Sandbox"]
    L --> TR["Tracing"]
    class L hot
    classDef hot fill:#111,color:#fff
    classDef dim fill:#fff
```

*Diagram:* Harness me tum sirf baayein wala dibba likhte ho; loop aur uske aas-paas ke saare pieces pehle se jude aate hain.

**Kaise kaam karta hai, step by step:**

1. Tum harness ko model, system prompt, apne custom tools aur permissions dete ho.
2. Harness apne built-in tools jodta hai: file read/write/edit, shell (sandbox me), search, subagent spawn.
3. Loop chalta hai: model tool maangta hai, harness permission check karke chalata hai, result wapas deta hai.
4. Context bharne lage to harness purani history summarize karta hai ya bade outputs file me offload karta hai.
5. Bada kaam ho to harness subagent ko alag context ke saath bhejta hai aur sirf uska final jawab wapas leta hai.
6. Deploy ke liye wahi harness ek managed runtime pe chal sakta hai.

**2026 ke main harnesses:**

| Harness | Kiska | Status (December 2026) | Khaas baat |
|---|---|---|---|
| Deep Agents | LangChain | Python `deepagents` 0.7.x, JS 1.18 | model-agnostic, pluggable file backends, LangGraph pe. [Deep Agents](33-deep-agents.md) |
| Claude Agent SDK | Anthropic | Python 0.2.x, TS 0.3.x | Claude Code wala harness library ki tarah. [Claude Agent SDK](29-claude-agent-sdk.md) |
| Codex SDK | OpenAI | `@openai/codex-sdk` 0.180; Python `openai-codex` | apne code se Codex threads start, continue aur resume karo; JSON-RPC app-server pe |
| Strands Harness | AWS | September 2026 launch, `strands-harness` 0.8 | file, shell, web tools, MCP aur Skills; AgentCore harness ke defaults isi pe |
| `HarnessAgent` | Vercel AI SDK 7 | `ai` 7.1 | TypeScript apps ke liye ready agent class |
| Antigravity SDK | Google | 0.1.x alpha (November 2026) | Google ke products wala harness; hosted version Gemini API me Managed Agents (preview) |
| AgentCore Harness | AWS Bedrock | GA June 2026 | managed harness, AgentCore Runtime pe |

**Visual builders ka sabak:** OpenAI ka Agent Builder (AgentKit ka drag-and-drop part) **30 November 2026** ko band ho gaya; June 2026 me announce hua tha. OpenAI ne Agents SDK ya ChatGPT Workspace Agents pe jaane ko kaha. ChatKit (chat UI kit) abhi available hai. Matlab: jo logic sirf kisi vendor ke visual canvas me rehta hai, woh vendor ke ek faisle se khatam ho sakta hai. Code wale SDK aur open protocols me logic rakhna safe hai.

**Interview tip:** "Framework vs harness?" Bolo: "Framework me main loop aur pieces khud jodta hoon, jaise LangGraph ya ADK. Harness me loop, file tools, subagents aur compaction pehle se tested aate hain, jaise Deep Agents ya Claude Agent SDK. Open-ended lambe kaam, jaise coding ya research, ke liye harness; fixed business flow, jaise refund approval, ke liye framework ya plain workflow."

**Common galti:**
- Har chhote kaam pe harness laga dena. Ek FAQ bot ko file system aur subagents ki zarurat nahi; extra tool schemas har turn tokens khaate hain.
- Business logic sirf kisi vendor ke visual builder me rakhna. Agent Builder band hone se aisi teams ko sab dobara likhna pada.

## ⭐ MCP 2026-07-28: kya badla

**Ek line me:** MCP ka naya spec (28 July 2026) protocol ko **stateless** bana deta hai: `initialize` handshake aur `Mcp-Session-Id` hat gaye, har request apna version aur capabilities khud saath laati hai, aur server ke beech-me sawal ab Multi Round-Trip Requests (MRTR) se aate hain.

**Ye kyun chahiye:** Purane MCP me client aur server ke beech ek session hota tha aur server client se ulta requests bhej sakta tha. Load balancer ke peeche 10 servers hon to "ye session kis server pe hai" sambhalna padta tha, aur long-lived streams tootne pe kaam atak jaata tha. MCP ka use bahut badh gaya (Tier 1 SDKs ke downloads lagbhag aadha billion har mahine) aur zyada servers remote chalne lage, to protocol ko normal HTTP API jaisa banana zaroori tha.

**Aise socho:** Pehle MCP ek phone call jaisa tha: pehle "hello, main kaun hoon" (handshake), phir line khuli rehti thi. Ab ye IRCTC ke form submit jaisa hai: har request apne saath poori pehchaan aur details le jaati hai. Kuch extra chahiye to server form wapas karta hai "ye field bharo", tum bhar ke dobara submit karte ho.

**Kaise kaam karta hai, step by step:**

1. Client chahe to pehle `server/discover` call karta hai (server ke liye ye implement karna zaroori hai). Isse supported versions, capabilities aur server ki identity milti hai.
2. Har request ke `params._meta` me `io.modelcontextprotocol/protocolVersion` aur `io.modelcontextprotocol/clientCapabilities` jaate hain. HTTP pe `MCP-Protocol-Version` aur `Mcp-Method` headers bhi zaroori hain (tool, resource aur prompt calls pe `Mcp-Name` bhi), taaki gateway body khole bina route kar sake.
3. `tools/list` jaise results me `ttlMs` aur `cacheScope` aate hain, taaki client list cache kar sake. Server tools deterministic order me lautaye, isse LLM prompt cache bhi hit hota hai.
4. Server ko user se confirmation ya extra input chahiye to woh `resultType: "input_required"` aur `inputRequests` lautata hai. Client user se poochh ke **nayi request** (naya JSON-RPC `id`) me `inputResponses` aur `requestState` ke saath dobara bhejta hai.
5. Calls ke beech state chahiye to server ek explicit handle (jaise `cart_id`) tool result me deta hai, aur model use agle tool ke argument me wapas bhejta hai.
6. Lambe kaam ke liye **Tasks** extension (`io.modelcontextprotocol/tasks`): task handle milta hai, `tasks/get` se poll, `tasks/update` se beech me input.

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

Refund se pehle server ko merchant ka confirmation chahiye. Woh request ko hold nahi karta, balki `input_required` lautata hai:

```json
{"jsonrpc": "2.0", "id": 7,
 "result": {"resultType": "input_required",
            "inputRequests": {"confirm_refund": {"method": "elicitation/create",
                "params": {"mode": "form", "message": "pay_91 pe Rs 499 refund karein?",
                           "requestedSchema": {"type": "object",
                                               "properties": {"confirm": {"type": "boolean"}},
                                               "required": ["confirm"]}}}},
            "requestState": "eyJvcCI6InJlZnVuZCJ9.c2ln"}}
```

Client merchant se "haan" leta hai aur **nayi** request bhejta hai, same `requestState` ke saath:

```json
{"jsonrpc": "2.0", "id": 8, "method": "tools/call",
 "params": {"name": "create_refund", "arguments": {"payment_id": "pay_91", "amount_paise": 49900},
            "inputResponses": {"confirm_refund": {"action": "accept", "content": {"confirm": true}}},
            "requestState": "eyJvcCI6InJlZnVuZCJ9.c2ln",
            "_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": {"elicitation": {}}}}}
```

Dono requests independent hain: retry kisi bhi server instance pe ja sakti hai, kyunki zaroori context `requestState` me hai.

**Aur kya badla, ek table me:**

| Area | 2026-07-28 me |
|---|---|
| Hata diya | `initialize` handshake, `Mcp-Session-Id`, `ping`, `logging/setLevel`, SSE stream resume (`Last-Event-ID`) |
| Naya | `server/discover`, MRTR (`input_required`), `subscriptions/listen` (list changes ke liye ek stream), cacheable list results, `Mcp-Method` aur `Mcp-Name` headers |
| Extensions framework | official extensions: MCP Apps (stable, chat me interactive UI), Enterprise-Managed Authorization (stable), Tasks (beta, core me jaane wala) |
| Auth | RFC 9207 `iss` validation zaroori; Dynamic Client Registration deprecated, Client ID Metadata Documents (CIMD) prefer karo |
| Deprecated (kam se kam 12 mahine chalenge) | Roots, Sampling, Logging, purana HTTP+SSE transport |
| SDKs | TypeScript, Python, Go, C# Tier 1 SDKs updated; Python `mcp` 2.0.0 isi din aaya |
| Registry | official MCP Registry abhi bhi **preview** me hai |

Poora message-level walk-through [Tools, MCP & A2A](07-tools-mcp-a2a.md) me hai.

**Interview tip:** "Stateless MCP se kya fayda?" Bolo: "Har request self-contained hai, to MCP server normal HTTP service ki tarah load balancer ke peeche scale hota hai, sticky sessions nahi chahiye. Server ke sawal MRTR se aate hain: server `input_required` lautata hai, client jawab ke saath retry karta hai. State chahiye to explicit handle tool argument me ghoomta hai, transport me chhupa nahi."

**Common galti:**
- Ye bolna ki "MCP me pehle `initialize` karte hain" jaise ye aaj ka spec ho. Ye 2025 wala flow hai; bahut servers abhi bhi bolte hain, par naya spec ise hata chuka hai.
- `requestState` pe bharosa karna. Spec kehta hai ise attacker-controlled input maano: agar ye authorization ya business logic badalta hai to HMAC jaise integrity check lagao aur expiry rakho.

## ⭐ Agent Skills aur AGENTS.md

**Ek line me:** Agent Skill ek folder hai jisme `SKILL.md` (naam, description, instructions) aur optional scripts ya reference files hote hain; agent pehle sirf naam aur description dekhta hai aur poora skill tabhi load karta hai jab kaam match kare. AGENTS.md repo-level instruction file hai jo har coding agent padhta hai.

**Ye kyun chahiye:** Company ka "GST invoice kaise banate hain" ya "hamare deploy ke steps" jaisa knowledge har prompt me daaloge to context bhar jaayega. Skills isko **progressive disclosure** se sulajhti hain: 50 skills ho to bhi context me sirf 50 chhoti descriptions jaati hain. Aur kyunki format open hai, ek baar likha skill alag-alag agents me chalta hai.

**Aise socho:** Skill = Swiggy delivery partner ke phone me "how-to" cards. Har card ka title dikhta hai; "naya restaurant onboard karna" wala kaam aaya tabhi woh card khulta hai. AGENTS.md = office ke darwaze pe laga notice: "shoes bahar, server room me bina pass mat jaana", jo har aane wala padhta hai.

**Kaise kaam karta hai, step by step:**

1. Tum `skills/gst-invoice/SKILL.md` likhte ho: frontmatter me `name` aur `description`, neeche steps.
2. Agent start pe sirf frontmatter padhta hai aur system prompt me skills ki chhoti list jodta hai.
3. User bole "is order ka GST invoice banao", to model `gst-invoice` skill chunta hai.
4. Harness poora `SKILL.md` padhta hai, aur zarurat ho to usme bataye scripts sandbox me chalata hai.
5. AGENTS.md alag hai: woh hamesha load hota hai, skill ki tarah on-demand nahi.

```markdown
---
name: gst-invoice
description: Use when the user asks for a GST invoice PDF for an order. Not for refunds.
---
# GST invoice
1. Order details `get_order(order_id)` se lo.
2. CGST/SGST ya IGST state ke hisaab se chuno.
3. `scripts/render_invoice.py` chala ke PDF banao aur path lautao.
```

**Skill vs MCP tool:**

| | Agent Skill | MCP tool |
|---|---|---|
| Kya hai | instructions aur scripts ka folder | ek callable function, server pe |
| Kab load | sirf jab kaam match kare | schema har turn model ko jaata hai |
| Kaun chalata | agent khud, apne sandbox me | MCP server, apni auth ke saath |
| Best for | "kaise karna hai" wala knowledge, multi-step procedures | live data aur actions: DB query, refund, ticket |

**Governance (kaun sambhalta hai):** Linux Foundation ke andar **Agentic AI Foundation (AAIF)** December 2025 me bana, shuruaat me MCP, AGENTS.md aur goose ke saath. A2A August 2026 me juda aur Agent Skills October 2026 me (Anthropic ne donate kiya). 250 se zyada member companies hain. Matlab ye standards ab kisi ek vendor ke nahi.

**Interview tip:** "Skill ya MCP tool?" Bolo: "Procedure aur knowledge ke liye skill, kyunki woh on-demand load hota hai aur context bachata hai. Live system pe action ya data ke liye MCP tool, kyunki uski apni auth aur audit hoti hai. Aksar dono saath: skill batata hai kaunse MCP tools kis order me chalane hain."

**Common galti:**
- Skill ki `description` vague likhna ("helpful invoice skill"). Model description se hi chunta hai; "kab use karo, kab nahi" likho.
- Secrets ya API keys `SKILL.md` ya scripts me daalna. Skills share hote hain; secrets sandbox ke credential injection ya MCP server ki auth me rakho.

## Protocol layers: MCP, A2A, AG-UI aur payments

**Ek line me:** Har protocol ek alag rishta sambhalta hai: MCP agent se tools, A2A agent se agent, AG-UI agent se UI, aur payment protocols agent se paisa.

**Ye kyun chahiye:** Interview me aksar poochha jaata hai "MCP hai to A2A kyun?" Jawab tabhi saaf hota hai jab har protocol ki layer pata ho.

**Aise socho:** Zomato ka restaurant partner. Kitchen ke saaman se baat (MCP), doosre restaurant se order share karna (A2A), customer ki app pe "order ban raha hai" dikhana (AG-UI), aur payment gateway (AP2, ACP, x402).

```mermaid
flowchart LR
    U["User ki app"] <-->|"AG-UI: events stream"| A["Tumhara agent"]
    A -->|"MCP: tools aur data"| T["Tool servers"]
    A -->|"A2A: kaam saunpna"| B["Partner company ka agent"]
    A -->|"AP2, ACP, x402: payment"| P["Payment rails"]
```

*Diagram:* Ek agent chaar taraf baat karta hai, aur har taraf ka alag protocol hai.

**Kaise kaam karta hai, step by step:**

1. **MCP** (AAIF): tools, resources, prompts. 2026-07-28 se stateless.
2. **A2A** (AAIF, August 2026 se): Agent Card se doosre agent ko dhoondo, task bhejo, `submitted → working → completed` track karo. Detail [Tools, MCP & A2A](07-tools-mcp-a2a.md) me.
3. **AG-UI** (CopilotKit ka, 1.0 September 2026 me, frozen JSON Schema spec): backend agent text chunks, tool calls aur state changes ko standard events ki tarah frontend ko stream karta hai. Bade agent frameworks ke adapters milte hain.
4. **Payments** (abhi naya aur bikhra hua): Google ka **AP2** signed payment "mandates" deta hai aur January 2026 se **UCP (Universal Commerce Protocol)** ke neeche authorization layer hai, jisme Shopify aur Walmart partners hain. **ACP** OpenAI aur Stripe ka commerce protocol hai. **x402** Coinbase ka HTTP 402 wala payment protocol hai, ab x402 Foundation ke paas. AWS AgentCore Payments x402, MPP, Stripe aur PayPal support karta hai.

**Interview tip:** "MCP vs A2A vs AG-UI?" Bolo: "MCP vertical hai, agent ko tools aur data deta hai. A2A horizontal hai, ek opaque agent ko doosre agent se kaam dilwata hai. AG-UI agent ko frontend se jodta hai taaki tool calls aur progress UI me live dikhein. Teeno complementary hain."

**Common galti:**
- Ek hi company ke, ek hi framework ke multi-agent system me A2A laga dena. Wahan in-process calls ya subagents kaafi hain; A2A org ya vendor boundary ke liye hai.
- Agent payments ko solved maan lena. Protocols abhi consolidate ho rahe hain; real paise ke flow me human approval aur limits rakho.

## Naye frameworks: Strands, Vercel AI SDK, Mastra

**Ek line me:** 2026 me teen frameworks interview me zyada aane lage: AWS ka **Strands Agents** (Python aur TypeScript), Vercel ka **AI SDK 7** (TypeScript), aur **Mastra** (TypeScript); saath me Agno aur smolagents chhote par alag ideas ke liye.

**Ye kyun chahiye:** LangGraph aur ADK ke alawa bhi teams kaafi kuch use karti hain. AWS shop me Strands aayega, Next.js wali team me Vercel AI SDK. Tumhe har ek ka "core idea" aur "kab" pata hona chahiye.

**Aise socho:** Sab ek hi gaadi ke alag models hain. Strands = AWS ki highway pe best, Vercel AI SDK = web app ke shehar me best, Mastra = TypeScript wali poori family car (agents + workflows + memory + evals).

**Kaise kaam karta hai, step by step:**

| Framework | Core idea | Version (December 2026) | Kab chuno |
|---|---|---|---|
| Strands Agents | model-driven loop: model ko tools do, loop model chalata hai; Strands Harness ready agent hai | Python `strands-agents` 1.71, TS `@strands-agents/sdk` 1.30 | AWS stack, Bedrock aur AgentCore pe deploy |
| Vercel AI SDK 7 | `ToolLoopAgent` core agent class, `WorkflowAgent` durable runs ke liye, tool approvals, `HarnessAgent`; 7.1 me `steer()` aur `queue()` | `ai` 7.1 (7.0 June 2026) | TypeScript, Next.js, streaming UI wale products |
| Mastra | TypeScript framework: agents, workflows, memory aur evals ek jagah | `@mastra/core` 1.91 (1.0 January 2026) | TS backend team jo LangGraph jaisa sab kuch ek jagah chahti hai |
| Agno | Python framework plus AgentOS runtime; v3 me durable job queue, 3.2 me A2A | 3.3 (3.0 August 2026) | Python team jise framework ke saath apna runtime chahiye |
| smolagents | Hugging Face ka chhota library; `CodeAgent` tool call JSON ki jagah Python code likhta hai | 1.26 | "code actions vs JSON tool calls" samajhne aur research ke liye |

**Interview tip:** "TypeScript me agent banana ho to?" Bolo: "Product me streaming UI aur Next.js hai to Vercel AI SDK 7 ka `ToolLoopAgent`, durable kaam ke liye `WorkflowAgent`. Backend me workflows, memory aur evals ek framework me chahiye to Mastra. AWS pe Python ho to Strands, kyunki AgentCore ke saath seedha judta hai."

**Common galti:**
- Framework ka naam popularity se chunna. Pehle poochho: language kya hai, deploy kahan hai, durable execution chahiye ya nahi, aur model provider fixed hai ya nahi.
- smolagents ke `CodeAgent` ko bina sandbox ke chalana. Model ka likha code tumhari machine pe chalega.

## ⭐ Managed agent runtimes

**Ek line me:** Managed runtime ek cloud service hai jo agent loop, sessions, sandbox, identity, memory aur tracing host karti hai, taaki tumhe containers, scaling aur credential handling khud na banana pade.

**Ye kyun chahiye:** Demo agent laptop pe chal jaata hai. Production me 10,000 users ke liye alag sandboxes, user ki taraf se OAuth tokens, lambe chalne wale runs, audit logs aur cost limits chahiye. Ye "agent infra" banana apne aap me ek product hai, isliye har cloud ne bana ke bechna shuru kiya.

**Aise socho:** Apna agent khud host karna = apna generator lagana. Managed runtime = bijli ka connection. Generator pe poora control hai par maintenance tumhara; connection aasan hai par tariff aur rules provider ke.

```mermaid
flowchart LR
    APP["Tumhari app"] --> RT["Runtime: har session ka isolated environment"]
    RT --> AG["Tumhara agent code ya config"]
    AG --> GWY["Gateway: APIs as MCP tools"]
    AG --> ID["Identity: user ke tokens ka vault"]
    ID --> EXT["Third-party APIs: Gmail, Jira"]
    AG --> MEMS[("Memory service")]
    AG --> CI["Code interpreter ya browser sandbox"]
    RT --> OB["Observability aur evals"]
    RT --> POL["Policy: kaun sa tool kab"]
```

*Diagram:* Ye AgentCore jaisa layout hai; doosre runtimes me naam alag hain par pieces lagbhag yahi hain.

**Kaise kaam karta hai, step by step:**

1. Tum agent code (ya sirf config: model, prompt, tools) runtime pe deploy karte ho.
2. Har user ya session ko runtime alag isolated environment deta hai.
3. Identity service user ki taraf se third-party APIs ke tokens rakhti hai; agent ko raw secret nahi milta.
4. Gateway tumhari APIs ko MCP tools me badalta hai.
5. Memory, tracing aur evals built-in services se aate hain.
6. Tum per-session ya per-hour pay karte ho.

| Runtime | Kiska | Status (December 2026) | Khaas baat |
|---|---|---|---|
| Amazon Bedrock AgentCore | AWS | GA October 2025, SDK `bedrock-agentcore` 1.30 | modules: Runtime, Gateway, Identity, Memory, Code Interpreter, Browser, Observability, Policy, Evaluations, Harness, Registry, Payments. Runtime MCP 2026-07-28 support karta hai. Starter Toolkit December 2026 me archive, ab AgentCore CLI |
| Claude Managed Agents | Anthropic | public beta April 2026 | hosted agent loop + sandbox, sessions, credential vaulting, tracing; baad me Cloudflare, Daytona, Modal ya Vercel pe apna sandbox aur MCP tunnels |
| Agent Runtime (Gemini Enterprise Agent Platform) | Google | platform Vertex AI se renamed (April 2026); runtime pehle Agent Engine tha | ADK agents deploy (`agents-cli`, `-d agent_runtime`), Memory Bank, Agent Platform Sandbox; operations 7 din tak chal sakte hain |
| Microsoft Foundry Agent Service | Microsoft | pehle Azure AI Foundry | hosted agents (har session ka sandbox) April 2026 me preview; Ignite (November 2026) me egress controls, A2A tool aur external agents ka registration GA |
| LangSmith Managed Agents | LangChain | public beta August 2026 | Deep Agents ko `mda deploy` se host karo |

**Build vs buy:**

| Khud host karo (Kubernetes, Cloud Run) | Managed runtime lo |
|---|---|
| data residency ya on-prem ki strict zarurat (jaise RBI wale payment data) | team chhoti hai, jaldi ship karna hai |
| model aur cloud dono badalne ki azadi chahiye | already usi cloud pe ho, IAM aur billing wahi hai |
| bahut zyada traffic, per-session pricing mehenga padega | per-user sandbox aur token vault khud banana mushkil lagta hai |

**Interview tip:** "PhonePe jaisi company ke liye agent kahan host karoge?" Bolo: "Pehle data residency aur compliance dekhunga. Payment data India me hi rehna hai to apne VPC me self-host ya us region wala managed runtime. Sandbox aur credential vault build karna mehenga hai, isliye agar compliance allow kare to AgentCore ya Agent Runtime jaisa managed runtime, aur agent code open framework me, taaki lock-in kam ho."

**Common galti:**
- Agent loop aur sandbox ko ek hi process me chalana. Sandbox me model ka code chalta hai; loop aur secrets usse bahar rakho.
- Runtime ke proprietary config me hi agent logic likh dena. Agent Builder ka sabak yaad rakho: logic code me, runtime sirf host.

## ⭐ Sandboxes

**Ek line me:** Sandbox ek isolated environment hai (microVM, container ya isolate) jahan agent ka likha code aur shell commands chalte hain, CPU, memory, time aur network limits ke saath, taaki galat ya malicious code tumhare server ya doosre users ko na chhue.

**Ye kyun chahiye:** Coding aur data agents ab code chala ke hi kaam karte hain. Agar model `rm -rf` ya kisi prompt injection se "env variables kisi URL pe bhejo" likh de aur woh tumhare app server pe chale, to nuksaan bada hai. Har serious harness (Deep Agents, ADK `EnvironmentToolset`, OpenAI Agents SDK sandbox agents, Claude Managed Agents) ab sandbox provider se judta hai.

**Aise socho:** Zerodha ka paper-trading account. Naya strategy wahan chalao: galti hui to asli paisa nahi doobta. Sandbox wahi hai code ke liye.

**Kaise kaam karta hai, step by step:**

1. Agent ko `execute` jaisa tool milta hai, par command sandbox me jaati hai, tumhare server pe nahi.
2. Sandbox provider ek microVM ya container start karta hai.
3. Files sandbox ke andar likhi jaati hain; kaam khatam hone pe snapshot lo ya band karo.
4. Network default band ya allow-list pe; secrets sirf zarurat pe inject hote hain.
5. Har user ya session ka alag sandbox, taaki ek tenant doosre ki files na dekhe.

| Isolation | Kitna strong | Example |
|---|---|---|
| Plain container (Docker) | kam: kernel share hota hai | local dev, trusted code |
| gVisor jaisa user-space kernel | beech ka | multi-tenant containers |
| microVM (Firecracker) | strong: alag kernel | E2B |
| V8 isolate | halka aur fast, par limited runtime | Cloudflare Workers |

| Provider | Status (December 2026) |
|---|---|
| E2B | microVM sandboxes, SDK `e2b` 2.68; Deep Agents aur ADK dono ke integrations |
| Modal | serverless compute ke saath Sandbox API, SDK 1.7 |
| Daytona | June 2026 me open-source repo archive aur core development private; SDK abhi active (2.20) |
| Cloudflare | Sandboxes aur Containers April 2026 me GA (Sandboxes Containers pe chalte hain) |

**Interview tip:** "LLM ka code safely kaise chalaoge?" Bolo: "Har session ka alag microVM sandbox, CPU, memory aur time limits, network default deny ya allow-list, secrets sandbox me nahi balki zarurat pe scoped token, aur kaam ke baad sandbox destroy. Files rakhni hon to snapshot ya alag storage. Loop aur credentials sandbox ke bahar."

**Common galti:**
- Sandbox ko "chalta rehne do" chhod dena. Sandboxes band hone tak paisa lete hain; TTL aur cleanup rakho.
- Sirf file permissions pe bharosa karna. Deep Agents ke filesystem permissions bhi sandbox ke `execute` command pe lagu nahi hote; shell ke liye sandbox hi boundary hai.

## Memory layers: Mem0, Zep aur Letta

**Ek line me:** Memory layer ek alag service hai jo conversations se durable facts ("user veg hai", "Bengaluru me rehta hai") nikaalti, purane facts update karti, aur agle session me relevant facts search karke lautati hai.

**Ye kyun chahiye:** Context window me poori history hamesha nahi rakh sakte. Framework ka basic store bas key-value deta hai; "kaunsa fact nikaalna, kab purana fact badalna, kaunsa relevant hai" ye kaam memory layer karti hai. Detail aur patterns [Memory & Context](05-memory-context.md) me hain.

**Aise socho:** Tumhara purana kirana wala. Use yaad hai ki tum Amul Taaza lete ho, aur jab tumne Akshayakalpa pe switch kiya to usne purani baat bhula ke nayi yaad rakhi.

**Kaise kaam karta hai, step by step:**

1. Har turn ke baad conversation memory service ko jaati hai.
2. Woh LLM se facts nikaalti hai aur dekhti hai kaunsa naya hai, kaunsa purane ko badalta hai.
3. Facts vector index ya knowledge graph me save hote hain.
4. Agle session me agent query ke hisaab se top facts maangta hai aur prompt me jodta hai.

| Tool | Core idea | Status (December 2026) |
|---|---|---|
| Mem0 | facts extract, update aur retrieve karne wali memory layer | `mem0ai` 2.2 (2.0 April 2026) |
| Zep / Graphiti | temporal knowledge graph: har fact kab sach tha, woh bhi yaad | `graphiti-core` 1.0.1 (December 2026, pehla stable API) |
| Letta | MemGPT ka successor; ab Letta Code par focus, git-backed "context repositories" | Letta Code 2026 me |

**Interview tip:** "Long-term memory kaise banaoge?" Bolo: "Raw history save nahi karunga. Har session ke baad facts nikaalunga, purane conflicting facts update karunga, per-user namespace me rakhunga, aur agle session me sirf top-k relevant facts prompt me. Kab kya sach tha ye zaroori ho to Graphiti jaisa temporal graph."

**Common galti:**
- Har message ko memory me daal dena. Memory noise se bhar jaati hai aur galat facts wapas aate hain.
- User delete request bhool jaana. Memory me personal data hai; delete aur export ka raasta rakho.

## Browser aur computer-use agents

**Ek line me:** Browser agents web page ka DOM ya accessibility tree padh ke click aur type karte hain; computer-use agents screenshots dekh ke poori screen chalate hain. Dono tab use karo jab API na ho.

**Ye kyun chahiye:** Bahut saare purane portals (sarkari forms, vendor dashboards) ki koi API nahi hoti. 2026 me ye tools kaafi mature hue: Browser Use 1.0 aur Anthropic computer use GA.

**Aise socho:** API = restaurant ko phone pe order. Browser agent = app khol ke khud order karna. Computer use = kisi ko apni screen de dena ki "tum chala lo".

**Kaise kaam karta hai, step by step:**

1. Agent ko goal milta hai: "IRCTC pe kal ki Tatkal availability dekho" (ToS dhyan me rakh ke).
2. Browser agent page ka DOM ya accessibility tree padhta hai; computer-use agent screenshot leta hai.
3. Model agla action chunta hai: click, type, scroll.
4. Action chalta hai, naya state dekha jaata hai, loop chalta hai.
5. Login, payment ya irreversible step pe human approval.

| Tool | Status (December 2026) |
|---|---|
| Browser Use | 1.0 November 2026 me: rewrite, Chrome ko DevTools protocol pe ek persistent REPL se chalata hai |
| Stagehand (Browserbase) | v4 August 2026 me; `act`, `extract`, `observe` calls; internals browser extension me |
| Anthropic computer use | August 2026 me GA (`computer_toolset_20260801`) |
| OpenAI computer use | Responses API ka `computer` tool, `ComputerToolset` aur `BrowserToolset` helpers ke saath |

Order yaad rakho: **API → script → DOM agent → vision agent**. Detail [Tools, MCP & A2A](07-tools-mcp-a2a.md) ke browser section me hai.

**Interview tip:** Bolo: "Pehle API dhoondunga. Nahi mili aur flow fixed hai to Playwright script. Flow badalta rehta hai to DOM-based agent jaise Browser Use. Vision wala computer use last resort, kyunki slow aur mehenga hai. Login aur payment pe human approval."

**Common galti:**
- Page pe likha text instruction maan lena. Web page prompt injection ka sabse bada source hai.
- Fixed flow ke liye bhi agent lagana. Script sasti, fast aur deterministic hai.

## ⭐ Deep-research agent pattern

**Ek line me:** Deep-research agent ek lamba, async job hai: sawal ko sub-questions me todta hai, user se plan confirm karwata hai, sub-questions parallel researchers ko deta hai, notes files me rakhta hai, aur citations ke saath report likhta hai.

**Ye kyun chahiye:** "Zerodha vs Groww ka 2026 me market share aur product comparison" jaisa sawal ek search se nahi hota. 50 sources padhne padte hain, aur ye sab ek context window me fit nahi hota. Isliye planning, subagents aur file-based notes chahiye. Ye 2026 ka favourite agent system-design sawal hai.

**Aise socho:** McKinsey jaisi team. Partner (planner) sawal todta hai, analysts (subagents) alag topics padhte hain aur notes likhte hain, partner notes padh ke final deck banata hai.

```mermaid
flowchart TD
    Q["User ka sawal"] --> PL["Planner: sub-questions"]
    PL --> AP{"User plan approve kare?"}
    AP -->|haan| SP["Sub-questions queue"]
    AP -->|badlo| PL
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

*Diagram:* Planner aur writer ek hi agent ho sakte hain; researchers subagents hain jo sirf apne notes lautate hain, poora context nahi.

**Kaise kaam karta hai, step by step:**

1. Request async job banti hai (job id lautao); user ko streaming progress dikhao.
2. Planner 5–10 sub-questions banata hai; user approve ya edit karta hai.
3. Har sub-question ek researcher subagent ko: search, page padhna, sirf relevant quotes aur URLs notes file me.
4. Researchers parallel chalte hain, budget (time, tokens, pages) ke saath.
5. Writer notes padh ke report likhta hai; har claim ke saath source.
6. Citation check: har citation ka URL notes me hai ya nahi; nahi to claim hatao.
7. Report save, user ko notification.

**Kahan milta hai:** OpenAI ke deep-research models Responses API ke background mode me chalte hain. Gemini Deep Research aur Deep Research Max Interactions API pe April 2026 se preview me hain. LangChain ka `open_deep_research` repo August 2026 me archive hua; ab ye pattern [Deep Agents](33-deep-agents.md) se banta hai. ADK me `deep-search` recipe hai ([Google ADK](28-google-adk.md)).

**Interview tip:** Bolo: "Async job, plan pe human approval, parallel researcher subagents jinke paas alag context ho, notes files me taaki context na bhare, har claim ke saath citation, aur budget limits: max pages, max tokens, max time. Eval me citation accuracy aur coverage naapunga."

**Common galti:**
- Sab researchers ka poora output main agent ke context me daal dena. Context phat jaata hai; sirf notes ya summary lautao.
- Citation check na karna. LLM bina source ke claims bana deta hai.

## ⭐ Ek request, poore stack se: Razorpay merchant agent

**Ek line me:** Ek merchant ki ek request ko poore 2026 stack se guzarte dekho, taaki har layer ka kaam ek jagah samajh aaye.

**Setup:** Razorpay dashboard me merchant support agent. Harness: Deep Agents ya Claude Agent SDK. Tools: Razorpay ka internal MCP server (stateless, 2026-07-28). Procedures: `settlement-report` skill. Code: per-session sandbox. Memory: Mem0. Tracing: Langfuse. UI streaming: AG-UI events.

Merchant likhta hai: **"Pichhle hafte ke failed payments ka CSV do, aur pay_91 ka Rs 499 refund kar do."**

```mermaid
sequenceDiagram
    participant U as Merchant dashboard
    participant H as Agent harness
    participant M as Memory layer
    participant S as Razorpay MCP server
    participant X as Sandbox
    U->>H: request, AG-UI stream khula
    H->>M: is merchant ke facts do
    M-->>H: CSV pasand, IST timezone
    H->>H: settlement-report skill load
    H->>S: tools/call list_payments status failed
    S-->>H: 132 failed payments
    H->>X: script chala ke CSV banao
    X-->>H: failed_payments.csv
    H->>S: tools/call create_refund pay_91
    S-->>H: input_required, confirm chahiye
    H->>U: confirm card dikhao
    U-->>H: haan
    H->>S: retry with inputResponses
    S-->>H: refund rfnd_77 created
    H->>U: CSV link aur refund id
    H->>M: naya fact save
```

**Kaise kaam karta hai, step by step:**

1. **UI (AG-UI):** dashboard agent se events stream leta hai: "payments dhoond raha hoon", tool call cards, aur final jawab. Merchant ko khali spinner nahi dikhta.
2. **Memory:** harness merchant ke facts laata hai ("CSV pasand", "IST me dates"). Ye facts system prompt me chhote se jaate hain.
3. **Skill:** model ko `settlement-report` skill ki description match lagti hai. Harness poora `SKILL.md` load karta hai: kaunse columns, kaunsa script.
4. **MCP tool:** `list_payments` ka `tools/call` jaata hai, `Mcp-Method` aur `Mcp-Name` headers ke saath. Gateway inhi headers se rate limit aur route karta hai. `tools/list` pehle se cache hai (`ttlMs`).
5. **Sandbox:** 132 rows ko CSV me badalne ka Python script sandbox me chalta hai, app server pe nahi. File sandbox se storage pe jaati hai.
6. **MRTR:** `create_refund` pe server `input_required` lautata hai. UI me confirm card aata hai. Merchant "haan" bolta hai, client nayi request bhejta hai `inputResponses` aur `requestState` ke saath. Refund hota hai.
7. **Tracing:** har step (memory lookup, skill load, do tool calls, sandbox run, retry) Langfuse me span hai. Baad me eval dataset me isi trace ko daal ke regression test bana sakte ho.
8. **Memory update:** "merchant refunds confirm karke karta hai" jaisa fact save hota hai.

**Interview tip:** Is example ko apni "end-to-end agent design" kahani ki tarah use karo. Har layer ek line me: UI streaming, memory, skill, MCP tool, sandbox, human confirmation, tracing.

**Common galti:**
- Refund confirmation ko sirf prompt me likhna ("pehle confirm karna"). Confirmation code-enforced ho: server pe MRTR ya harness me `interrupt_on`, taaki model bhool bhi jaaye to refund bina "haan" ke na ho.

## 2026 ke renames aur shutdowns

Purana naam bolna apne aap me galti nahi, khaaskar jab naya naam bhi pata ho. Galti hai purane naam (Agent Engine, Agent Builder) ko aaj ka product samajhna, ya band ho chuke product ki recommendation dena. Ye table yaad rakho.

| Pehle | Ab | Kab |
|---|---|---|
| Vertex AI | Gemini Enterprise Agent Platform | April 2026 |
| Vertex AI Agent Engine | Agent Runtime | 2026 |
| Agent Starter Pack | Agents CLI (`google-agents-cli`); repo archived | 2026 |
| `google/adk-samples`, google.github.io/adk-docs | `google/adk-recipes`, adk.dev | 2026 |
| ADK Web ka Visual Agent Builder | hata diya gaya (ADK 2.15) | November 2026 |
| Gemini CLI | Google users ko Antigravity CLI pe jaane ko kehta hai | May 2026 |
| Azure AI Foundry | Microsoft Foundry | 2026 |
| OpenAI Agent Builder | band; Agents SDK ya ChatGPT Workspace Agents | 30 November 2026 |
| AgentCore Starter Toolkit | archived; AgentCore CLI | December 2026 |
| Daytona open-source core | repo archived, development private | June 2026 |
| `deepagents-cli` | Deep Agents Code (`dcode`) | April 2026 |
| `deep-agents-ui`, `open_deep_research` | dono repos archived | June, August 2026 |
| LangChain Agent Builder | LangSmith Fleet | March 2026 |
| MCP `initialize` handshake | hata diya (stateless core) | July 2026 |

**Interview tip:** Agar sure nahi ho ki naam abhi chalta hai ya nahi, to bolo "ye earlier X kehlata tha" ya "mere last check tak". Confident galat naam se behtar hai.

## ⭐ Kaise chunein: scenario ke hisaab se stack

**Ek line me:** Stack hamesha teen sawalon se shuru karo: kaam open-ended hai ya fixed, team ki language aur cloud kya hai, aur compliance kya maangta hai.

**Kaise kaam karta hai, step by step:**

1. Fixed business flow (refund, KYC check) → workflow ya graph framework (LangGraph, ADK `Workflow`), harness nahi.
2. Open-ended lamba kaam (coding, research, RCA) → harness (Deep Agents, Claude Agent SDK, Codex SDK, Strands Harness).
3. Language aur cloud → AWS + Python: Strands + AgentCore. GCP: ADK + Agent Runtime. TypeScript web: Vercel AI SDK ya Mastra. Provider-neutral Python: LangGraph ya Deep Agents.
4. Tools ko MCP servers me rakho, procedures ko Skills me, taaki framework badle to bhi kaam bache.
5. Code chalta hai to sandbox provider pehle din se.
6. Tracing aur evals pehle din se (LangSmith, Langfuse, Phoenix).

| Scenario | Stack |
|---|---|
| Swiggy support bot, fixed refund policy | LangGraph ya ADK workflow, MCP tools, guardrails, Langfuse tracing |
| Razorpay internal coding agent | Claude Agent SDK ya Codex SDK, per-session sandbox, Skills, AGENTS.md |
| Fintech research analyst agent | Deep Agents, E2B sandbox, CompositeBackend memory, citation evals |
| AWS-heavy enterprise, 50 internal agents | Strands + AgentCore (Runtime, Gateway, Identity, Registry) |
| GCP enterprise, Gemini built-ins chahiye | ADK + Agent Runtime + Memory Bank |
| Next.js consumer app with chat UI | Vercel AI SDK 7, AG-UI style streaming, MCP tools |

**Interview tip:** Bolo: "Main stack ko teen layers me lock-in se bachata hoon: tools MCP pe, procedures Skills me, aur agent logic open-source framework ya harness me. Runtime aur model badal sakte hain, ye teen bache rehte hain."

**Common galti:**
- "Sabse naya" ko "sabse sahi" samajhna. 0.x versions aur preview products production me risk hain; version aur status dekho.

## Interview ke sawal

**Q: Framework aur harness me kya farak hai?**
A: Framework building blocks deta hai (graph, state, tools), loop tum jodte ho. Harness poora tested agent deta hai: loop, file aur shell tools, subagents, compaction, permissions. Lambe open-ended kaam ke liye harness, fixed flow ke liye framework.

**Q: MCP 2026-07-28 me sabse bada badlaav kya hai?**
A: Stateless core: `initialize` handshake aur `Mcp-Session-Id` hat gaye. Har request `_meta` me apna protocol version aur capabilities laati hai, server-initiated requests ki jagah MRTR aaya, aur `server/discover` se version pata chalta hai.

**Q: MRTR kaise kaam karta hai?**
A: Server `resultType: "input_required"` ke saath `inputRequests` (jaise elicitation) aur optional `requestState` lautata hai. Client user se jawab leke nayi request (naya `id`) me `inputResponses` aur same `requestState` bhejta hai. Server ko beech me koi state nahi rakhni padti.

**Q: Agent Skill aur MCP tool me kya farak hai?**
A: Skill instructions aur scripts ka folder hai jo sirf zarurat pe load hota hai. MCP tool live function hai jiska schema har turn jaata hai aur jo server apni auth se chalata hai. Procedure ke liye skill, live data aur action ke liye tool.

**Q: AAIF kya hai aur kyun matter karta hai?**
A: Linux Foundation ke andar Agentic AI Foundation, jisme MCP, AGENTS.md, goose, A2A (August 2026) aur Agent Skills (October 2026) hain. Isse ye standards kisi ek vendor ke control se bahar aaye, aur companies inhe bina lock-in ke dar ke adopt karti hain.

**Q: AgentCore ke main pieces kya hain?**
A: Runtime (agent host), Gateway (APIs ko MCP tools banana), Identity (user ki taraf se tokens), Memory, Code Interpreter, Browser, Observability, Policy, Evaluations, Harness, Registry aur Payments. Mix and match kar sakte ho.

**Q: OpenAI Agent Builder band hone se kya seekh mili?**
A: Business logic kisi vendor ke visual builder me hi rakhna risky hai. Logic code me rakho (Agents SDK, LangGraph), tools MCP pe, taaki platform badle to rewrite chhota ho.

**Q: LLM ke code ke liye sandbox kaise chunoge?**
A: Untrusted multi-tenant code ke liye microVM (E2B jaisa), trusted internal code ke liye container chal sakta hai. Network default deny, limits, per-session sandbox, secrets bahar, TTL aur cleanup.

**Q: Memory layer kab chahiye, framework store kab kaafi hai?**
A: Agar sirf kuch fixed keys (preferred language) rakhni hain to framework store kaafi hai. Jab conversations se facts nikaalne, update karne aur relevance se dhoondhne hon to Mem0 ya Zep jaisi memory layer.

**Q: Deep research agent ka design 2 minute me batao.**
A: Async job, planner sub-questions banata hai, user plan approve karta hai, parallel researcher subagents notes files me likhte hain, writer citations ke saath report banata hai, citation check, aur pages, tokens aur time ka budget. Eval me citation accuracy aur coverage.

## Aage padho

- [Deep Agents](33-deep-agents.md)
- [Google ADK](28-google-adk.md)
- [Claude Agent SDK](29-claude-agent-sdk.md)
- [OpenAI Agents SDK](27-openai-agents-sdk.md)
- [Agent Frameworks and Tooling](19-agent-frameworks.md)
- [Tools, MCP & A2A](07-tools-mcp-a2a.md)
- [Memory & Context](05-memory-context.md)
- [Agents in Production](12-agents-in-production.md)

## Checklist

- [ ] Framework, harness aur managed runtime ka farak example ke saath bata sakta hoon.
- [ ] 2026 ke main harnesses (Deep Agents, Claude Agent SDK, Codex SDK, Strands Harness, Antigravity) aur unka fit bata sakta hoon.
- [ ] MCP 2026-07-28 ke badlaav samjha sakta hoon: stateless core, `server/discover`, MRTR, extensions aur deprecations.
- [ ] Agent Skill vs MCP tool vs AGENTS.md ka farak, aur AAIF ka role bata sakta hoon.
- [ ] MCP, A2A, AG-UI aur payment protocols ko unki layer ke saath samjha sakta hoon.
- [ ] Strands, Vercel AI SDK 7 aur Mastra ka core idea aur kab chunna hai bata sakta hoon.
- [ ] AgentCore, Claude Managed Agents, Agent Runtime aur Foundry ki tulna karke build vs buy decide kar sakta hoon.
- [ ] Sandbox isolation levels aur safe code execution ka design bata sakta hoon.
- [ ] Deep-research agent ka system design whiteboard pe bana sakta hoon.
- [ ] 2026 ke renames aur shutdowns (Agent Runtime, Microsoft Foundry, Agent Builder) sahi bata sakta hoon.
