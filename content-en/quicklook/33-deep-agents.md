**In one line:** LangChain's open-source agent harness (written against `deepagents` 0.7.x): one call to `create_deep_agent` adds a middleware stack of file tools, subagents, summarization, memory, skills and approvals on top of `create_agent`, running on LangGraph.

- **Why "deep":** notes in files, heavy work in subagents (context isolation), a summary when the context fills up. The four parts from 2025: planning tool, subagents, file system, detailed prompt.
- **0.7 (July 2026) changes:** `write_todos` is opt-in (`TodoListMiddleware`), the default system prompt is empty (~65% fewer input tokens), a new `delete` tool, `write_file` overwrites, file backends default to `virtual_mode=True`, a middleware with the same `.name` replaces the built-in.
- **`create_deep_agent`:** `model` (always pass it; the default is deprecated), `tools` (added to the built-ins), `system_prompt`, `middleware`, `subagents`, `skills`, `memory`, `permissions`, `backend`, `interrupt_on`, `response_format`, `checkpointer`, `store`, `context_schema`.
- **Built-in tools:** `ls`, `read_file` (paged, multimodal), `write_file`, `edit_file`, `delete`, `glob`, `grep`, `execute` (only with a sandbox or `LocalShellBackend`), `task`.
- **Backends:** `StateBackend` (default, for the thread), `StoreBackend` (across threads, `namespace` function), `FilesystemBackend` and `LocalShellBackend` (local, no isolation), sandboxes (Daytona, Modal, E2B, Runloop, Vercel, LangSmith). `CompositeBackend`: longest prefix wins, prefix is stripped (`/memories/x` → store key `/x`).
- **Subagents:** `task` tool, fresh context, one final answer. Dict, `CompiledSubAgent`, `AsyncSubAgent` (Agent Protocol server, `start_async_task`). `general-purpose` is added automatically. Without `tools`, a subagent gets the parent's tools.
- **Context:** summary at 85% of `max_input_tokens` (keeps the recent 10%), tool outputs over 20k tokens offloaded at once with a preview, big inputs truncated after 85%, Anthropic prompt caching.
- **Memory and skills:** `memory` = `AGENTS.md` in the prompt every run; `skills` = `SKILL.md` folders, progressive disclosure.
- **Approval:** `interrupt_on` + checkpointer + the same `thread_id`, `Command(resume={"decisions": [...]})`; decisions are approve, edit, reject, respond. `permissions` = allow, deny, interrupt on file paths.
- **Ecosystem:** Deep Agents Code (`dcode`, formerly `deepagents-cli`), Agent Server (`langgraph.json`), LangSmith Managed Agents (`mda deploy`), `deepagents-acp`. `deep-agents-ui` and `open_deep_research` are archived.

**Say in the interview:** "Same loop, different harness. Deep Agents keeps long work focused with files, subagents and summarization, is model-neutral, and gives LangGraph checkpoints and LangSmith. For a Claude-only harness, the Claude Agent SDK; on Google Cloud, ADK or Antigravity."

**Avoid:** expecting the agent to plan on its own in 0.7+; a `/memories/AGENTS.md` store key; `interrupt_on` without a checkpointer; `StoreBackend` without a user namespace; `LocalShellBackend` on a web server; treating `permissions` as shell security; assuming a `CompiledSubAgent` inherits the parent's `interrupt_on`.
