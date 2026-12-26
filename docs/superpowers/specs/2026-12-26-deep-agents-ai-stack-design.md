# Deep Agents page, AI stack 2026 page, and framework refresh

Date: 2026-12-26. Status: approved.

## Goal

Add LangChain Deep Agents and the late-2026 AI agent stack to the Agentic AI section, show Google ADK (and Google's Antigravity harness) as the alternative to Deep Agents, and fix pages whose facts went stale in 2026. Every change lands in both `content/` (Hinglish) and `content-en/` (English).

## Why

- Deep Agents has one table row and one interview answer in `23-langchain`, and both describe the 2025 defaults. Since `deepagents` 0.7 (July 2026) the `write_todos` planning tool is opt-in and the default system prompt is empty.
- The stack moved: MCP spec 2026-07-28, Agent Skills and A2A under the Agentic AI Foundation, OpenAI Agent Builder shut down (2026-11-30), managed agent runtimes (AgentCore, Claude Managed Agents, Gemini Agent Runtime, Foundry), Strands, Vercel AI SDK 7, Mastra, sandboxes, memory layers, browser agents. None of these are on the site.
- `28-google-adk` uses old names (Vertex AI Agent Engine, adk-samples, Agent Starter Pack, google.github.io/adk-docs) and says 2.14 is current (2.17.1 is).
- `07-tools-mcp-a2a` teaches the `initialize` handshake with protocol `2025-06-18` as the current flow.

## Scope

### New pages (Hinglish + English + quicklook in both languages)

1. `11-agentic/33-deep-agents.md`, title "Deep Agents", order 33 (sidebar group "Frameworks & stack"). Written against Python `deepagents` 0.7.x and JS `deepagents` 1.18 (December 2026). Sections:
   - `## Pehle ye shabd samjho` glossary (8 to 14 rows), `## Big picture` (LangGraph → `create_agent` → Deep Agents, mermaid)
   - ⭐ What makes an agent "deep": the 2025 four-part definition (planning tool, subagents, file system, detailed prompt), inspired by Claude Code, and what 0.7 changed
   - ⭐ `create_deep_agent` and its parameters
   - ⭐ Built-in tools and the virtual file system
   - ⭐ Backends: State, Filesystem, LocalShell, Store, Composite (`/memories/` routing, prefix stripping), sandbox backends
   - ⭐ Subagents: `task` tool, context isolation, auto `general-purpose`, `CompiledSubAgent`, async subagents
   - Planning with `write_todos` (opt-in via `TodoListMiddleware`)
   - ⭐ Context engineering: summarization at 85% of max input tokens, offloading tool results over 20k tokens
   - Memory and skills: `AGENTS.md` memory files, `SKILL.md` skills with progressive disclosure
   - ⭐ Human-in-the-loop (`interrupt_on`, checkpointer, same `thread_id`) and filesystem permissions
   - Middleware stack and customization (same `.name` replaces a built-in)
   - ⭐ Worked example in an Indian product context, then ⭐ one run step by step
   - Ecosystem: Deep Agents Code (`dcode`), LangSmith Managed Agents (`mda`), Agent Server (`langgraph.json`), `deepagents-acp`; archived `deep-agents-ui` and `open_deep_research`
   - Production concerns: multi-tenant `StoreBackend` namespaces, sandbox cost, permissions do not cover `execute`, DeltaChannel checkpoints cannot roll back
   - ⭐ When to use, and comparison with `create_agent`, Claude Agent SDK, Google ADK / Antigravity, OpenAI Agents SDK
   - Common pitfalls, `## Interview ke sawal`, `## Aage padho`, `## Checklist`
2. `11-agentic/34-ai-stack-2026.md`, title "AI Stack in 2026", order 34. Sections:
   - Glossary, ⭐ the stack in layers (mermaid)
   - ⭐ The harness is the product (Deep Agents, Claude Agent SDK, Strands Harness, Vercel `HarnessAgent`, Codex SDK, Antigravity; Agent Builder shutdown as the lock-in lesson)
   - ⭐ MCP 2026-07-28: what changed (verified against the official spec before writing)
   - ⭐ Agent Skills and AGENTS.md; AAIF governance
   - Protocol layers: MCP vs A2A vs AG-UI; agent payments in brief (AP2 under UCP, ACP, x402)
   - New frameworks: AWS Strands, Vercel AI SDK 7, Mastra; Agno and smolagents in brief
   - ⭐ Managed agent runtimes: Bedrock AgentCore, Claude Managed Agents, Gemini Enterprise Agent Platform (Agent Runtime), Microsoft Foundry Agent Service, LangSmith Managed Agents; build vs buy
   - ⭐ Sandboxes: E2B, Modal, Daytona, Cloudflare; isolation levels
   - Memory layers: Mem0, Zep / Graphiti, Letta
   - Browser and computer-use agents: Browser Use 1.0, Stagehand v4, Anthropic computer use GA, OpenAI computer tool
   - ⭐ Deep-research agent pattern (system-design framing)
   - 2026 renames and shutdowns table
   - ⭐ How to choose by scenario, `## Interview ke sawal`, `## Aage padho`, `## Checklist`

### Updates to existing pages (both languages)

- `28-google-adk`: version line to 2.17.x; new ⭐ section on long, deep-agent-style tasks in ADK (task-mode sub-agents with `finish_task`, `EnvironmentToolset`, artifacts, planners, `EventsCompactionConfig` / `ResumabilityConfig`, `ManagedAgent` and Antigravity, the long-horizon recipe) with one code block; a Deep Agents vs ADK vs Antigravity table; renamed products (Agent Runtime, adk.dev, adk-recipes, Agents CLI, Visual Agent Builder removed from ADK Web); one or two interview questions; checklist items appended at the end. Quicklook updated.
- `07-tools-mcp-a2a`: new section on the 2026-07-28 spec; the existing handshake walkthrough stays, labelled as the 2025-06-18 flow. Quicklook updated.
- `23-langchain`: Deep Agents row and interview answer corrected, link to `33-deep-agents`. Quicklook updated.
- `19-agent-frameworks`: Deep Agents, Strands, Vercel AI SDK and Mastra in the comparison and choice sections; links to the new pages.
- `00-start-here`: rows for the two new pages.
- `content/STYLE.md`: add 33 and 34 to the framework page list.
- `content/quiz/agentic.json` (new): about 16 questions, section `agents`, topics `33-deep-agents` and `34-ai-stack-2026`, following `content/quiz/README.md`.

### Out of scope

Separate deep-dive pages for Strands, Mastra, Vercel AI SDK or AgentCore; new agent labs; web code changes.

## Rules

- Format per `content/STYLE.md` (framework pages section) and `content-en/TRANSLATE.md`: same frontmatter, same `##` sections, tables, diagrams and code in both languages; checklist items same count and order; titles without `:`.
- Facts: versions and dates only from the 2026-12-26 research; claims the research marked unverified stay out. Model ids follow the site: `anthropic:claude-sonnet-5-5`, `openai:gpt-5.5`, `gemini-3.5-flash`.
- Mermaid: every node label quoted, `flowchart LR/TD`, at most about 14 nodes.

## Verification

- `cd web && npm run check:mermaid`, `npm run typecheck`, `npm run build`
- Checklist item counts and `##` section counts equal between `content/` and `content-en/` for every touched file
- Every relative `.md` link in touched files resolves to an existing file
- Quiz JSON parses; ids unique; 4 options; answers spread across positions
- After pushing to `main`: the Pages deploy succeeds and `/ai/33-deep-agents` and `/ai/34-ai-stack-2026` render on the live site
