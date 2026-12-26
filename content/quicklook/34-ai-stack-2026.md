**Ek line:** December 2026 ka agent stack: beech me harness (ready loop + file aur shell tools + subagents + compaction), tools MCP se, procedures Skills me, code sandbox me, aur hosting managed runtimes pe.

- **Harness hi product:** Deep Agents (0.7.x), Claude Agent SDK, Codex SDK, Strands Harness (Sep 2026), Vercel `HarnessAgent`, Antigravity SDK (alpha), AgentCore Harness (GA Jun 2026). Lamba open-ended kaam = harness; fixed flow = framework ya workflow.
- **MCP 2026-07-28:** stateless core; `initialize` aur `Mcp-Session-Id` gaye; har request `_meta` me version aur capabilities; `server/discover` (server pe zaroori); headers `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`; `ttlMs` se cacheable lists.
- **MRTR:** server `resultType: "input_required"` + `inputRequests` + `requestState` lautata hai; client naye `id` pe `inputResponses` ke saath retry. `requestState` attacker-controlled maano.
- **MCP extensions aur deprecations:** MCP Apps aur Enterprise-Managed Auth stable, Tasks beta; Roots, Sampling, Logging, HTTP+SSE deprecated (12 mahine min); DCR ki jagah CIMD; Registry abhi preview.
- **Agent Skills:** `SKILL.md` folder, progressive disclosure (pehle sirf name + description). Procedure = skill, live action = MCP tool. AGENTS.md hamesha load hota hai.
- **AAIF (Linux Foundation):** MCP, AGENTS.md, goose (Dec 2025), A2A (Aug 2026), Agent Skills (Oct 2026); 250+ members.
- **Protocol layers:** MCP agent-tools, A2A agent-agent, AG-UI agent-UI (1.0 Sep 2026), payments: AP2 (UCP ke neeche), ACP, x402.
- **Naye frameworks:** Strands 1.71 (AWS), Vercel AI SDK 7 (`ToolLoopAgent`, `WorkflowAgent`), Mastra 1.x (TS), Agno 3.x, smolagents (`CodeAgent`).
- **Managed runtimes:** Bedrock AgentCore (Runtime, Gateway, Identity, Memory, Code Interpreter, Browser, Policy, Registry, Payments), Claude Managed Agents (beta), Agent Runtime on Gemini Enterprise Agent Platform, Microsoft Foundry Agent Service, LangSmith Managed Agents.
- **Sandboxes:** microVM (E2B) > gVisor > plain container; Modal, Cloudflare (GA Apr 2026); Daytona OSS archived Jun 2026. Per-session, network deny, secrets bahar, TTL.
- **Memory aur browser:** Mem0 2.x, Graphiti 1.0 (temporal graph), Letta Code; Browser Use 1.0 (Nov 2026), Stagehand v4, Anthropic computer use GA (Aug 2026).
- **Deep research pattern:** async job → plan approve → parallel researcher subagents → notes files → writer → citation check, budget limits ke saath.
- **Renames:** Vertex AI → Gemini Enterprise Agent Platform, Agent Engine → Agent Runtime, Azure AI Foundry → Microsoft Foundry; OpenAI Agent Builder band (30 Nov 2026).

**Interview me bolo:** "Lock-in teen layers se rokta hoon: tools MCP pe, procedures Skills me, agent logic open framework ya harness me. MCP ab stateless hai, to server normal HTTP service ki tarah scale hota hai aur confirmation MRTR se aata hai. Code hamesha per-session sandbox me."

**Galti mat karna:** MCP ka `initialize` flow aaj ka spec batana; purane naam (Agent Engine, Agent Builder) ko aaj ka product samajhna; har chhote bot pe harness; agent ka code app server pe chalana; refund confirmation sirf prompt me.
