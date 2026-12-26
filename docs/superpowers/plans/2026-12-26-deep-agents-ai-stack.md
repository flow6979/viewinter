# Deep Agents and AI Stack 2026 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Deep Agents page and an AI Stack 2026 page, refresh the Google ADK, MCP, LangChain, frameworks and Start Here pages, in Hinglish and English, then push to `main`.

**Architecture:** Content only. Markdown pages in `content/11-agentic/` (Hinglish) and `content-en/11-agentic/` (English) are picked up by `import.meta.glob` in `web/src/content.ts`; quicklook cards in `content/quicklook/` and `content-en/quicklook/`; quiz seeds in `content/quiz/*.json` (section `agents` maps to `ai` pages in `web/src/quizBank.ts`). No web code changes.

**Tech Stack:** Markdown with YAML frontmatter, Mermaid, Python and TypeScript code samples, Vite build, GitHub Pages deploy on push to `main`.

**Spec:** `docs/superpowers/specs/2026-12-26-deep-agents-ai-stack-design.md`

---

## Shared rules for every task

- Read `content/STYLE.md` (framework pages section at the end) and `content-en/TRANSLATE.md` first. Model new pages on `content/11-agentic/28-google-adk.md` and `content/11-agentic/29-claude-agent-sdk.md`: intro paragraph, a "written against version X" line, `## Pehle ye shabd samjho` / `## Words you need first`, `## Big picture`, concept sections in the order In one line → Why it exists → Picture it → How it works, step by step → code → Interview tip → Common mistake, then pitfalls, `## Interview ke sawal` / `## Interview questions`, `## Aage padho` / `## Read next`, `## Checklist` last. Check the exact English heading names in `content-en/11-agentic/28-google-adk.md`.
- Hinglish first, then the English mirror with the same frontmatter (only `title` may differ), same `##` sections and ⭐ marks, same tables, diagrams and code (comments translated), same checklist count and order.
- Facts: versions and dates only from the 2026-12-26 research reports in this session. Leave out anything the research marked unverified. Code samples use the APIs from those reports; model ids `anthropic:claude-sonnet-5-5`, `openai:gpt-5.5`, `gemini-3.5-flash`.
- Mermaid: quote every node label, `flowchart LR` or `flowchart TD`, at most about 14 nodes, no `;` or `#` in sequence messages, no brackets in edge text.
- Links: relative (`28-google-adk.md`, `../09-rag/01-what-is-rag.md`); only to files that exist.
- Indian product examples (Swiggy, Zerodha, Razorpay, Flipkart, PhonePe, IRCTC).
- Do not commit, push or run `npm run build`. Touch only the files your task lists. The lead commits.
- Per-file check after writing: `cd /Users/vaibhavdixit/viewinter/web && node scripts/check-mermaid.mjs` must print no failure for your files.

## Task 1: Content checker (done)

**Files:** Create `/private/tmp/claude-502/s/583554635716/scratchpad/verify_content.py`

- [x] **Step 1:** Write the checker: bilingual parity (frontmatter, `##` and ⭐ counts, code and mermaid fence counts, checklist count, checklist last), relative links resolve, required and stale strings, quicklook files exist, STYLE.md lists new slugs, quiz JSON shape.
- [x] **Step 2:** Run `python3 -I /private/tmp/claude-502/s/583554635716/scratchpad/verify_content.py /Users/vaibhavdixit/viewinter`. Expected now: `FAIL (35)`, all for files or strings this plan adds. Existing pages show no parity failures.

## Task 2: Deep Agents page

**Files:**
- Create: `content/11-agentic/33-deep-agents.md`, `content-en/11-agentic/33-deep-agents.md`
- Create: `content/quicklook/33-deep-agents.md`, `content-en/quicklook/33-deep-agents.md`
- Create: `/private/tmp/claude-502/s/583554635716/scratchpad/quiz_deep_agents.json`

- [x] **Step 1:** Write the Hinglish page. Frontmatter `title: Deep Agents`, `order: 33`, `time: 40`. Version line: Python `deepagents` 0.7.x (0.7.56, 2026-12-23), JS `deepagents` 1.18.0; no 1.0 yet. Sections exactly as listed in the spec, about 850 to 1000 lines. Must cover: the 2025 four-part definition and the 0.7 changes (todos opt-in, empty default prompt, 65% fewer default input tokens, `delete` tool, `write_file` overwrites, `virtual_mode=True` default); `create_deep_agent` parameters; built-in tools; all backends with `CompositeBackend` prefix stripping; the three subagent shapes and the auto `general-purpose` subagent; summarization at 85% and offload over 20k tokens; `memory` (AGENTS.md) and `skills` (SKILL.md); `interrupt_on` with checkpointer and `thread_id`; `permissions`; middleware order and replacing a built-in by `.name`; Deep Agents Code (`dcode`), LangSmith Managed Agents (`mda`), Agent Server `langgraph.json`; production pitfalls; comparison table vs `create_agent`, Claude Agent SDK, Google ADK and Antigravity, OpenAI Agents SDK, linking `23-langchain.md`, `02-langgraph-core.md`, `28-google-adk.md`, `29-claude-agent-sdk.md`, `27-openai-agents-sdk.md`, `34-ai-stack-2026.md`. Worked example: a Razorpay or Zerodha style research or incident-RCA agent with a CompositeBackend, one custom subagent and human approval on writes. Checklist 8 to 10 items.
- [x] **Step 2:** Write the English mirror per `content-en/TRANSLATE.md`.
- [x] **Step 3:** Write both quicklook cards in the format of `content/quicklook/28-google-adk.md` (Ek line, about 10 bullets, Interview me bolo, Galti mat karna; English: In one line, bullets, Say this in the interview, Don't).
- [x] **Step 4:** Write 8 quiz questions to the scratch JSON (shape and rules in `content/quiz/README.md`), section `agents`, topic `33-deep-agents`, ids `agents-33-deep-agents-01` to `-08`, levels 3 easy, 3 medium, 2 hard, answer positions spread over 0 to 3.
- [x] **Step 5:** Run `cd /Users/vaibhavdixit/viewinter/web && node scripts/check-mermaid.mjs`, then the checker; fix every failure that names `33-deep-agents`.

## Task 3: AI Stack 2026 page and MCP update

**Files:**
- Create: `content/11-agentic/34-ai-stack-2026.md`, `content-en/11-agentic/34-ai-stack-2026.md`
- Create: `content/quicklook/34-ai-stack-2026.md`, `content-en/quicklook/34-ai-stack-2026.md`
- Modify: `content/11-agentic/07-tools-mcp-a2a.md`, `content-en/11-agentic/07-tools-mcp-a2a.md`
- Modify: `content/quicklook/07-tools-mcp-a2a.md`, `content-en/quicklook/07-tools-mcp-a2a.md`
- Create: `/private/tmp/claude-502/s/583554635716/scratchpad/quiz_stack.json`

- [x] **Step 1:** Verify the MCP 2026-07-28 changes against the official sources (modelcontextprotocol.io specification changelog for 2026-07-28 and blog.modelcontextprotocol.io/posts/2026-07-28/) through the web-fetch agent: stateless core and the fate of `initialize` and `Mcp-Session-Id`, `server/discover`, `Mcp-Method` and `Mcp-Name` headers, MRTR replacing server-initiated elicitation and sampling, deprecations (sampling, roots, logging) and their window, the extensions framework (Tasks, MCP Apps, Enterprise Managed Authorization), RFC 9207 issuer validation, CIMD replacing Dynamic Client Registration, registry status. Write only what the official source confirms.
- [x] **Step 2:** Write the Hinglish stack page. Frontmatter `title: AI Stack in 2026`, `order: 34`, `time: 35`. Sections exactly as listed in the spec, about 700 to 900 lines. Each product row gets one line on what it is, its version or status with month and year, and when an interviewer brings it up. Include the renames and shutdowns table (Vertex AI → Gemini Enterprise Agent Platform, Agent Engine → Agent Runtime, Azure AI Foundry → Microsoft Foundry, Agent Starter Pack → Agents CLI, OpenAI Agent Builder shut down 2026-11-30, Daytona open-source core archived, `deep-agents-ui` and `open_deep_research` archived, `deepagents-cli` → Deep Agents Code). Deep-research pattern as a small system design with one mermaid diagram. Links to `33-deep-agents.md`, `28-google-adk.md`, `29-claude-agent-sdk.md`, `27-openai-agents-sdk.md`, `19-agent-frameworks.md`, `07-tools-mcp-a2a.md`, `05-memory-context.md`, `12-agents-in-production.md`. Checklist 8 to 10 items.
- [x] **Step 3:** In `07-tools-mcp-a2a.md`, add a ⭐ section on what changed in 2026-07-28, placed right after the handshake and transport walkthrough. Mark the existing `initialize` walkthrough as the 2025-06-18 flow that many servers still speak. Link `34-ai-stack-2026.md`. Append one checklist item at the end of the checklist.
- [x] **Step 4:** English mirrors of the stack page and the `07` edits.
- [x] **Step 5:** Quicklook cards: new `34-ai-stack-2026` in both languages; add one bullet on the 2026-07-28 spec to both `07-tools-mcp-a2a` cards.
- [x] **Step 6:** 8 quiz questions to the scratch JSON, topic `34-ai-stack-2026`, ids `agents-34-ai-stack-2026-01` to `-08`, same level and answer-position rules as Task 2.
- [x] **Step 7:** Run the mermaid check and the checker; fix every failure that names `34-ai-stack-2026` or `07-tools-mcp-a2a`.

## Task 4: ADK, LangChain, frameworks, Start Here, STYLE

**Files:**
- Modify: `content/11-agentic/28-google-adk.md`, `content-en/11-agentic/28-google-adk.md`
- Modify: `content/quicklook/28-google-adk.md`, `content-en/quicklook/28-google-adk.md`
- Modify: `content/11-agentic/23-langchain.md`, `content-en/11-agentic/23-langchain.md`
- Modify: `content/quicklook/23-langchain.md`, `content-en/quicklook/23-langchain.md`
- Modify: `content/11-agentic/19-agent-frameworks.md`, `content-en/11-agentic/19-agent-frameworks.md`
- Modify: `content/11-agentic/00-start-here.md`, `content-en/11-agentic/00-start-here.md`
- Modify: `content/STYLE.md`

- [x] **Step 1:** `28-google-adk`: version line to 2.17.x (2.17.1, 2026-12-17; 1.x still patched, 1.40.0). Replace Agent Engine with Agent Runtime on Gemini Enterprise Agent Platform (renamed April 2026) wherever the page states current names; keep one "earlier called Vertex AI Agent Engine" note. Docs at adk.dev, samples at `google/adk-recipes`, Agents CLI replaced Agent Starter Pack (`-d agent_runtime`), Visual Agent Builder removed from ADK Web in 2.15. Add a ⭐ section before the Zomato example on long, deep-agent-style tasks: task-mode sub-agents (`mode="task"`, `finish_task`, `output_schema`), `EnvironmentToolset` on `LocalEnvironment` or remote sandboxes, artifacts, `BuiltInPlanner` and `PlanReActPlanner`, `App` with `EventsCompactionConfig` and `ResumabilityConfig`, `ManagedAgent` and the Antigravity harness (SDK in alpha; Managed Agents in preview, Gemini only, no subagent delegation yet), the unofficial long-horizon recipe. One Python block from the research snippet with `gemini-3.5-flash`. Add a Deep Agents vs ADK vs Antigravity table in the "when to use" section, linking `33-deep-agents.md`. Add one or two interview questions. Append checklist items at the end.
- [x] **Step 2:** `23-langchain`: fix the Deep Agents row (opinionated harness on `create_agent`: virtual file system, subagents, summarization, skills and memory; planning opt-in since 0.7) and the interview answer; link `33-deep-agents.md` from both and from `## Aage padho`.
- [x] **Step 3:** `19-agent-frameworks`: add Deep Agents next to LangGraph, a short section or rows for AWS Strands (1.71, Strands Harness), Vercel AI SDK 7 (`ToolLoopAgent`, `HarnessAgent`), Mastra 1.x; add the new rows to the big comparison table and the "how to choose" section; link `33-deep-agents.md` and `34-ai-stack-2026.md` from `## Aage padho`.
- [x] **Step 4:** `00-start-here`: rows for both new pages in the reading-order table that lists `19-agent-frameworks.md` and in the topic map.
- [x] **Step 5:** `content/STYLE.md`: add `33-deep-agents (Deep Agents)` and `34-ai-stack-2026 (AI Stack in 2026)` to the framework page list.
- [x] **Step 6:** English mirrors of every edit in Steps 1 to 4, plus the quicklook updates for `28` and `23` in both languages.
- [x] **Step 7:** Run the mermaid check and the checker; fix every failure that names your files.

## Task 5: Quiz merge and full checks (lead)

**Files:** Create `content/quiz/agentic.json`

- [x] **Step 1:** Merge the two scratch JSON files into `content/quiz/agentic.json` (Deep Agents first).
- [x] **Step 2:** `python3 -I /private/tmp/claude-502/s/583554635716/scratchpad/verify_content.py /Users/vaibhavdixit/viewinter` → `PASS: all content checks`.
- [x] **Step 3:** `cd /Users/vaibhavdixit/viewinter/web && npm run check:mermaid && npm run typecheck && npm run build` → all succeed.

## Task 6: Review

- [x] **Step 1:** Spec compliance: every spec bullet maps to content in the diff (`git diff --stat`, read the new sections).
- [x] **Step 2:** Quality and facts: a reviewer reads the new pages against the research facts and the STYLE rules (Hinglish tone, no fluff, sections in order, code that matches the stated APIs). Fix findings, rerun Task 5 checks.

## Task 7: Ship

- [x] **Step 1:** Commit in logical groups (new pages; ADK, MCP and LangChain refresh; frameworks, Start Here, STYLE and quiz; plan doc), each message ending with the co-author line.
- [ ] **Step 2:** `git push origin main`.
- [ ] **Step 3:** Watch the run: `gh run watch --repo flow6979/viewinter $(gh run list --repo flow6979/viewinter --workflow deploy.yml --limit 1 --json databaseId -q '.[0].databaseId')` → success.
- [ ] **Step 4:** Open `https://flow6979.github.io/viewinter/ai/33-deep-agents` and `/ai/34-ai-stack-2026` in a headless browser; confirm the title, glossary table and a mermaid diagram render, in both language modes.

## Execution notes

- Tasks 2, 3 and 4 ran in parallel (disjoint files, no commits by workers); each got a spec-compliance and fact review against the saved research, then a re-review after fixes.
- Deviation, Task 4 Step 3: Strands, Vercel AI SDK and Mastra are not in the big comparison table in `19-agent-frameworks`, because the research has no verified per-column values for them. They have their own four-column table in the new section instead.
- Deviation, Task 3: the stack page is about 645 lines, below the 700 to 900 target, with an extra worked-example section rather than filler. The MCP section corrects two research claims against the official 2026-07-28 changelog: `server/discover` is required, and elicitation is not deprecated (it moves to MRTR).
- The old `28-google-adk` checklist item that says "Agent Engine" is kept as is: checklist ids are hashes of the item text, so rewording would clear users' ticks.
