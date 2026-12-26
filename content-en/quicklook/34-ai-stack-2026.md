**In one line:** The December 2026 agent stack: a harness in the middle (ready loop + file and shell tools + subagents + compaction), tools through MCP, procedures in Skills, code in a sandbox, and hosting on managed runtimes.

- **The harness is the product:** Deep Agents (0.7.x), Claude Agent SDK, Codex SDK, Strands Harness (Sep 2026), Vercel `HarnessAgent`, Antigravity SDK (alpha), AgentCore Harness (GA Jun 2026). Long open-ended work = harness; fixed flow = framework or workflow.
- **MCP 2026-07-28:** stateless core; `initialize` and `Mcp-Session-Id` are gone; every request carries version and capabilities in `_meta`; `server/discover` (required on servers); headers `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`; cacheable lists with `ttlMs`.
- **MRTR:** the server returns `resultType: "input_required"` + `inputRequests` + `requestState`; the client retries under a new `id` with `inputResponses`. Treat `requestState` as attacker-controlled.
- **MCP extensions and deprecations:** MCP Apps and Enterprise-Managed Auth are stable, Tasks is beta; Roots, Sampling, Logging and HTTP+SSE are deprecated (12 months minimum); CIMD replaces DCR; the Registry is still in preview.
- **Agent Skills:** a `SKILL.md` folder with progressive disclosure (only name + description at first). Procedure = skill, live action = MCP tool. AGENTS.md is always loaded.
- **AAIF (Linux Foundation):** MCP, AGENTS.md, goose (Dec 2025), A2A (Aug 2026), Agent Skills (Oct 2026); 250+ members.
- **Protocol layers:** MCP agent-tools, A2A agent-agent, AG-UI agent-UI (1.0 Sep 2026), payments: AP2 (under UCP), ACP, x402.
- **New frameworks:** Strands 1.71 (AWS), Vercel AI SDK 7 (`ToolLoopAgent`, `WorkflowAgent`), Mastra 1.x (TS), Agno 3.x, smolagents (`CodeAgent`).
- **Managed runtimes:** Bedrock AgentCore (Runtime, Gateway, Identity, Memory, Code Interpreter, Browser, Policy, Registry, Payments), Claude Managed Agents (beta), Agent Runtime on Gemini Enterprise Agent Platform, Microsoft Foundry Agent Service, LangSmith Managed Agents.
- **Sandboxes:** microVM (E2B) > gVisor > plain container; Modal, Cloudflare (GA Apr 2026); Daytona's open-source core archived Jun 2026. Per session, network deny, secrets outside, TTL.
- **Memory and browsers:** Mem0 2.x, Graphiti 1.0 (temporal graph), Letta Code; Browser Use 1.0 (Nov 2026), Stagehand v4, Anthropic computer use GA (Aug 2026).
- **Deep research pattern:** async job → plan approval → parallel researcher subagents → notes files → writer → citation check, with budget limits.
- **Renames:** Vertex AI → Gemini Enterprise Agent Platform, Agent Engine → Agent Runtime, Azure AI Foundry → Microsoft Foundry; OpenAI Agent Builder shut down (30 Nov 2026).

**Say in the interview:** "I block lock-in in three layers: tools on MCP, procedures in Skills, agent logic in an open framework or harness. MCP is now stateless, so a server scales like a normal HTTP service and confirmations come through MRTR. Code always runs in a per-session sandbox."

**Avoid:** Presenting MCP's `initialize` flow as today's spec; treating old names (Agent Engine, Agent Builder) as today's products; a harness on every small bot; running agent code on the app server; a refund confirmation that lives only in the prompt.
