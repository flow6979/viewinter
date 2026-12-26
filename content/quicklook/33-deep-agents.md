**Ek line:** LangChain ka open-source agent harness (`deepagents` 0.7.x ke hisaab se): `create_deep_agent` ek call me `create_agent` ke upar file tools, subagents, summarization, memory, skills aur approvals ka middleware stack jodta hai, LangGraph pe chalta hai.

- **Deep kyun:** notes files me, bhaari kaam subagents me (context isolation), context bharne pe summary. 2025 ke chaar hisse: planning tool, subagents, file system, detailed prompt.
- **0.7 (July 2026) badlav:** `write_todos` opt-in (`TodoListMiddleware`), default system prompt khaali (input tokens ~65% kam), naya `delete` tool, `write_file` overwrite, file backends `virtual_mode=True`, same `.name` wala middleware built-in replace karta.
- **`create_deep_agent`:** `model` (hamesha khud do, default deprecated), `tools` (built-ins me judte), `system_prompt`, `middleware`, `subagents`, `skills`, `memory`, `permissions`, `backend`, `interrupt_on`, `response_format`, `checkpointer`, `store`, `context_schema`.
- **Built-in tools:** `ls`, `read_file` (pages, multimodal), `write_file`, `edit_file`, `delete`, `glob`, `grep`, `execute` (sirf sandbox ya `LocalShellBackend`), `task`.
- **Backends:** `StateBackend` (default, thread tak), `StoreBackend` (threads ke paar, `namespace` function), `FilesystemBackend` aur `LocalShellBackend` (local, isolation nahi), sandboxes (Daytona, Modal, E2B, Runloop, Vercel, LangSmith). `CompositeBackend`: longest prefix jeet-ta, prefix strip hota (`/memories/x` → store key `/x`).
- **Subagents:** `task` tool, fresh context, ek final jawab. Dict, `CompiledSubAgent`, `AsyncSubAgent` (Agent Protocol server, `start_async_task`). `general-purpose` apne aap. `tools` na do to parent ke tools.
- **Context:** 85% `max_input_tokens` pe summary (10% recent), 20k tokens se bade tool outputs turant file me (preview ke saath), bade inputs 85% ke baad chhote, Anthropic prompt caching.
- **Memory aur skills:** `memory` = `AGENTS.md` har run prompt me; `skills` = `SKILL.md` folders, progressive disclosure.
- **Approval:** `interrupt_on` + checkpointer + same `thread_id`, `Command(resume={"decisions": [...]})`; decisions approve, edit, reject, respond. `permissions` file paths pe allow, deny, interrupt.
- **Ecosystem:** Deep Agents Code (`dcode`, pehle `deepagents-cli`), Agent Server (`langgraph.json`), LangSmith Managed Agents (`mda deploy`), `deepagents-acp`. `deep-agents-ui` aur `open_deep_research` archived.

**Interview me bolo:** "Loop wahi, harness alag. Deep Agents files, subagents aur summarization se lamba kaam focused rakhta hai, model-neutral hai, aur LangGraph checkpoints aur LangSmith deta hai. Claude-only harness chahiye to Claude Agent SDK, Google Cloud pe ADK ya Antigravity."

**Galti mat karna:** 0.7+ me agent ke apne aap plan karne ki ummeed; store me `/memories/AGENTS.md` key; checkpointer ke bina `interrupt_on`; `StoreBackend` bina user namespace; web server pe `LocalShellBackend`; `permissions` ko shell security samajhna; `CompiledSubAgent` ka parent ka `interrupt_on` lena maan lena.
