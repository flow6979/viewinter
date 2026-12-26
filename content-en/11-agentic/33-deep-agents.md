---
title: Deep Agents
order: 33
time: 40
---

# Deep Agents

Deep Agents (`deepagents`) is LangChain's open-source **agent harness**: a ready-made setup on top of `create_agent` that gives an agent a virtual file system, subagents, context summarization, memory files and skills. The idea came from coding agents like Claude Code: a long task works when the agent keeps notes in files, hands small jobs to subagents, and shrinks its context before it fills up. Interviewers ask about it to see if you know the difference between "a loop with tools" and "a full harness for long tasks", and how that harness changed in 2026.

Written against `deepagents` 0.7.x for Python (0.7.56, December 2026). The JS/TS package is also called `deepagents` (1.18); it has the same fields in camelCase (`createDeepAgent`, `systemPrompt`, `interruptOn`). There is no 1.0 yet, and several 0.x minor versions shipped breaking changes, so pin the version.

**After this page you can answer:**
- "What is the difference between a deep agent and a normal (shallow) agent?"
- "How do Deep Agents, `create_agent` and LangGraph relate to each other?"
- "What changed in 0.7, and why do old tutorials look wrong?"
- "Why a virtual file system, and where are the files actually saved?"
- "How do subagents protect the context window?"
- "How do you keep each user's memory separate in a multi-user app?"
- "How do you add human approval before the agent writes a file or posts to Slack?"
- "Deep Agents vs Claude Agent SDK vs Google ADK: which one when?"

## Words you need first

New to agents? Read [Agent Foundations](01-agent-foundations.md) and [LangChain](23-langchain.md) first. A tour of all frameworks is in [Agent Frameworks and Tooling](19-agent-frameworks.md).

| Word | Plain meaning |
|---|---|
| Harness | Everything around the model: the loop, tools, prompt, context handling, approvals. The model is the engine; the harness is the car. |
| Deep agent | An agent that can do long, multi-step work: it keeps notes in files, splits work, and keeps going even when the context fills up. |
| Shallow agent | A simple tool-calling loop: the model asks for a tool, the tool runs, repeat. Fine for small tasks; drifts on long ones. |
| `create_agent` | LangChain's minimal agent loop (on LangGraph). Deep Agents is built on top of it. |
| Middleware | Hooks in the agent loop that run before, after or around a model or tool call. |
| Virtual file system | Tools like `ls`, `read_file`, `write_file` for the agent. The files need not be on a real disk: they can live in state, a store or a sandbox. |
| Backend | The place where the virtual files are really saved: agent state, a LangGraph store, local disk or a sandbox. |
| Subagent | A separate agent the main agent gives work to through the `task` tool. It works in its own fresh context and returns only a final answer. |
| Context window | How many tokens the model can see in one call. When it is full, old content has to go. |
| Summarization | Replacing old conversation with a short summary to make room in the context window. |
| Sandbox | A separate, isolated machine or container where code or shell commands written by the agent run, not on your server. |
| Checkpointer | LangGraph's saver that stores state after every step. Pausing for approval and resuming depend on it. |
| `AGENTS.md` | A markdown file with project rules and memories for the agent. It is loaded into the prompt on every run. |
| Skill (`SKILL.md`) | A folder with instructions and scripts. The agent first sees only its name and one line; it reads the full file when needed. |

## Big picture

Deep Agents sits in three layers. At the bottom is the LangGraph runtime: state, checkpoints, interrupts, streaming. Above it is `create_agent`, a minimal harness: a loop of model, tools and middleware. On top, Deep Agents is an **opinionated** harness: one call to `create_deep_agent` adds a middleware stack with file tools, subagents, summarization, prompt caching and approvals. Around it are Deep Agents Code (a terminal coding agent), LangSmith (tracing, deployment, managed agents) and sandbox providers.

```mermaid
flowchart TD
    APP["Your app or CLI"] --> DA["Deep Agents: create_deep_agent"]
    DA --> CA["LangChain create_agent: model, tools, middleware loop"]
    CA --> LG["LangGraph runtime: state, checkpoints, interrupts"]
    DA --> FS["File tools and backends"]
    DA --> SA["Subagents: task tool"]
    DA --> CTX["Summarization and offloading"]
    DA --> MEM["Memory files and skills"]
    FS --> SB["Sandbox: Daytona, Modal, E2B, Runloop"]
    LG --> LS["LangSmith: tracing, deploy, managed agents"]
    class DA hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* Deep Agents is not a runtime itself; it is a ready harness on top of `create_agent` and LangGraph that adds files, subagents and context management.

## ⭐ What makes an agent "deep", and what changed in 0.7

**In one line:** A deep agent is one that stays focused on long work; in 2025 LangChain named four parts (a planning tool, subagents, a file system and a detailed prompt), and since 0.7 (July 2026) planning and the big prompt are no longer on by default.

**Why it exists:** A simple tool-calling loop works fine for 5 or 10 steps. On a 50-step research or coding task, three things break: tool outputs fill the context, the agent forgets the plan, and doing everything in one context causes more mistakes. Products like Claude Code, Manus and Deep Research solved this with files, subagents and good prompts. Harrison Chase (LangChain) turned that pattern into a library in July 2025.

**Picture it:** A shallow agent is a fresher who tries to remember everything in their head. A deep agent is a senior engineer: they write notes in a notebook (file system), give small jobs to interns who only report the result (subagents), and remember only the summary of old meetings (summarization).

**How it works, step by step:**

1. **The original four parts (2025 blog):** a planning tool (`write_todos`), subagents, file system access, and a detailed system prompt. The blog itself admitted the todo tool is "basically a no-op": it does nothing except keep the plan in context. That is context engineering.
2. **Today's defaults (since 0.7):** file tools, subagents through the `task` tool, summarization and prompt caching. The planning tool is **opt-in**: add `TodoListMiddleware` yourself if you want it.
3. **The default system prompt is now empty.** If you pass no `system_prompt`, the model gets no system message. Lean prompts cut default-turn input tokens by about 65% (5,395 to 1,895), with no quality drop on LangChain's own eval suite.
4. **Other 0.7 changes:** a new `delete` tool, `write_file` now overwrites an existing file, `FilesystemBackend` and `LocalShellBackend` default to `virtual_mode=True`, and a custom middleware with the same `.name` replaces the built-in one.

| | Shallow agent (`create_agent`) | Deep agent (`create_deep_agent`) |
|---|---|---|
| Where notes live | only in messages | in files, on a backend |
| Big job | in one context | split across subagents |
| Context full | error or forgetting | summarization and offloading |
| Planning | write it in the prompt yourself | opt-in via `TodoListMiddleware` |
| Best for | small, clear tasks | long tasks like research, coding, RCA |

**Interview tip:** "What is a deep agent?" Say: "The agent loop is the same; the harness is different. A deep agent keeps notes in files, splits work across subagents so the main context stays clean, and summarizes before the context fills up. LangChain's `deepagents` gives all of this in one call. Since 0.7, the planning tool is opt-in and the default prompt is empty: default-turn input tokens fell 65%, with no quality drop on LangChain's eval suite."

**Common mistake:**
- Describing the 2025 four-part definition as today's default. After 0.7, `write_todos` is not a default tool.
- Thinking Deep Agents is a new runtime. It runs on `create_agent` and LangGraph.

## ⭐ `create_deep_agent`

**In one line:** `create_deep_agent(...)` returns a compiled LangGraph agent that already has the built-in file tools, the `task` tool and the full middleware stack next to your own tools.

**Why it exists:** Every team needed the same things: files, subagents, summarization, approvals. Wiring that middleware by hand each time is error-prone. One function gives sensible defaults, and each part can be changed with a parameter.

**Picture it:** A furnished flat. `create_agent` is an empty flat where you bring your own furniture; `create_deep_agent` is a furnished flat, but you can still swap the sofa.

**How it works, step by step:**

1. Pass a `model`: a `"provider:model"` string or a `BaseChatModel` object. The default model (Anthropic) has been deprecated since 0.5.3 and goes away in 1.0, so always pass one.
2. `tools` are your custom tools. They are **added** to the built-in tools; you cannot remove built-in tools through `tools`.
3. `system_prompt` is your prompt. The final prompt is your prompt, then the profile's base text, then a suffix.
4. The other parameters switch on parts of the harness: `subagents`, `skills`, `memory`, `permissions`, `backend`, `interrupt_on`, `response_format`, plus LangGraph's `checkpointer` and `store`.
5. The result is a normal LangGraph graph: `invoke`, `stream` and `ainvoke` all work.

| Parameter | What it does |
|---|---|
| `model` | The main agent's model. Always pass it explicitly. |
| `tools` | Your tools, added to the built-in tools. |
| `system_prompt` | Your instruction. Without it there is no system message. |
| `middleware` | Your extra middleware; it goes in the middle of the stack. |
| `subagents` | A list of custom subagents (dict, compiled or async). |
| `skills` | Paths to skill folders (with `SKILL.md`). |
| `memory` | Paths to `AGENTS.md` files; loaded into the prompt on every run. |
| `permissions` | Allow, deny or interrupt rules on file operations. |
| `backend` | Where files live. Default is `StateBackend()`. |
| `interrupt_on` | Which tools need human approval first. |
| `response_format` | A structured schema for the final answer. |
| `checkpointer`, `store` | LangGraph saver and long-term store. |
| `context_schema` | Context that comes with every run, such as `user_id`. |

```python
from deepagents import create_deep_agent

def get_order(order_id: str) -> str:
    """Look up a Swiggy order's status."""
    return f"Order {order_id}: out for delivery, ETA 12 min"

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",        # pass it yourself; the default is deprecated
    tools=[get_order],                          # added next to the built-in file tools
    system_prompt="You are a Swiggy support agent. Keep answers short.",
)

result = agent.invoke({"messages": [{"role": "user", "content": "Where is order 8812?"}]})
print(result["messages"][-1].content)
```

**What the code does:**
- `get_order` is a plain Python function; its tool schema comes from the type hints and docstring.
- The agent now has `ls`, `read_file`, `write_file`, `edit_file`, `delete`, `glob`, `grep` and `task` next to `get_order`.
- Files go to the default `StateBackend`, that is, into this run's state.

**Interview tip:** "Why `create_deep_agent` instead of `create_agent`?" Say: "When the task is long and I need files, subagents and summarization. `create_deep_agent` wires that stack for me. For a small, clear task, `create_agent` is cheaper and simpler."

**Common mistake:**
- Not passing `model` and running on the deprecated default. It will break on upgrade.
- Thinking `tools=[...]` removes the built-in file tools. It adds; it does not remove.

## ⭐ Built-in tools and the virtual file system

**In one line:** A deep agent gets the same file tools on every backend (`ls`, `read_file`, `write_file`, `edit_file`, `delete`, `glob`, `grep`), `execute` when there is a sandbox, and `task` for subagents.

**Why it exists:** In long work the agent needs somewhere to keep notes, drafts and big tool results. Keep them all in messages and the context fills up. Keeping them in files lets the agent read only the part it needs, when it needs it.

**Picture it:** An office shared drive. Every intern (subagent) and the manager (main agent) see the same folder. Whether the drive is Google Drive or a local server, "open file, write file" works the same for them.

**How it works, step by step:**

1. The agent calls a tool, such as `write_file("/notes/plan.md", ...)`.
2. `FilesystemMiddleware` sends the call to the configured backend.
3. The backend saves the file in its own place: state, store, disk or sandbox.
4. Later, `read_file` or `grep` read from the same backend.

| Tool | What it does |
|---|---|
| `ls` | Lists files in a folder. |
| `read_file` | Reads a file in pages (default 1,000 lines). Returns images, PDF, audio and video as multimodal blocks. |
| `write_file` | Creates a new file or overwrites an old one. |
| `edit_file` | Finds an exact string in a file and replaces it. |
| `delete` | Removes a file or folder. Hidden if the backend cannot delete. |
| `glob` | Finds files by pattern, such as `**/*.py`. |
| `grep` | Searches text inside files (max 1,000 matches, `ignore_case` option). |
| `execute` | Runs a shell command. Only available with a backend that has a shell (a sandbox or `LocalShellBackend`). |
| `task` | Gives work to a subagent and brings back its final answer. |

There are optional tools too: `write_todos` (via `TodoListMiddleware`), `start_async_task` and friends for async subagents, and an experimental QuickJS `eval`.

**Interview tip:** "Why give an agent a file system when you have a database?" Say: "The file system is the agent's scratchpad. Putting big tool outputs, drafts and the plan there keeps the context small, and subagents can share the same files. The backend decides how long files survive: for the thread, across users, or in a sandbox."

**Common mistake:**
- Thinking `read_file` loads a whole large file at once. It reads in pages.
- Expecting `execute` when the backend has no shell. On `StateBackend` or `StoreBackend` there is no shell tool at all.

## ⭐ Backends: where the files live

**In one line:** The backend decides whether virtual files last until the thread ends (`StateBackend`), across users and threads (`StoreBackend`), on a real disk (`FilesystemBackend`) or in a sandbox; `CompositeBackend` mixes them by path.

**Why it exists:** Storing scratch notes forever is waste, and losing user preferences with one thread is wrong. Different files have different lifetimes. The backend makes that choice explicit in code.

**Picture it:** Three places at home: rough paper on the table (state, thrown away after the job), important documents in the cupboard (store, kept for years), and tools in the garage (sandbox, where messy work happens). `CompositeBackend` is the house rule: "anything under `/memories/` goes in the cupboard."

**How it works, step by step:**

1. `StateBackend` (default): files live in the agent's state and are saved with checkpoints. Lasts for one thread. Shared by the main agent and its subagents.
2. `StoreBackend(namespace=...)`: files live in a LangGraph `BaseStore`, across threads. `namespace` is a function that builds a tuple from the runtime, such as `("memories", user_id)`.
3. `FilesystemBackend(root_dir=...)`: a real disk. For local CLIs or CI; not for web servers.
4. `LocalShellBackend`: disk plus a shell on the host. No isolation.
5. Sandbox backends: `LangSmithSandbox` is built in, and packages like `langchain-daytona`, `langchain-modal`, `langchain-runloop`, `langchain-e2b` and `langchain-vercel-sandbox` exist. These provide `execute`.
6. `CompositeBackend(default=..., routes={...})`: the longest matching prefix wins, and **the prefix is stripped** before forwarding. Offloaded results and history go to the default backend.

```mermaid
flowchart LR
    AG["Agent: write_file /memories/prefs.md"] --> CB{"CompositeBackend: prefix match"}
    CB -->|"/memories/ route"| ST[("StoreBackend: key /prefs.md")]
    CB -->|"all other paths"| SB[("StateBackend: this thread's state")]
    ST --> X["Still there in the next thread"]
    SB --> Y["Thread ends, file is gone"]
    class CB hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* `/memories/prefs.md` goes to the store with the key `/prefs.md` (prefix stripped); every other path stays in the thread's state.

```python
from dataclasses import dataclass
from deepagents import create_deep_agent
from deepagents.backends import CompositeBackend, StateBackend, StoreBackend
from langgraph.store.memory import InMemoryStore

@dataclass
class Ctx:
    user_id: str

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    system_prompt="Save lasting user preferences under /memories/.",
    backend=CompositeBackend(
        default=StateBackend(),                                   # scratch, this thread only
        routes={"/memories/": StoreBackend(
            namespace=lambda rt: ("memories", rt.context.user_id), # a separate namespace per user
        )},
    ),
    context_schema=Ctx,
    store=InMemoryStore(),                                         # a Postgres store in production
)

agent.invoke(
    {"messages": [{"role": "user", "content": "I want answers in Hindi."}]},
    context=Ctx(user_id="u42"),
)
```

**What the code does:**
- Files under `/memories/` go to the store; everything else goes to state.
- `namespace` takes `user_id` from each run's `context`, so every user's memory is separate.
- If you use `StoreBackend`, you must pass a `store`.

**Interview tip:** "How do you stop memory leaking between users in a multi-user app?" Say: "Give `StoreBackend` a namespace function that takes the user or org ID from the runtime context. Without a namespace the store is shared for the whole assistant, so one user's memory can show up for another."

**Common mistake:**
- Seeding the file in the store under the key `/memories/AGENTS.md`. The prefix is stripped, so the key must be `/AGENTS.md`.
- Using `FilesystemBackend` or `LocalShellBackend` on a web server. The agent will touch the server's disk and shell.

## ⭐ Subagents and the `task` tool

**In one line:** The main agent gives work to a subagent through the `task` tool; the subagent works in its own fresh context and returns only one final answer, so the main agent's context stays clean.

**Why it exists:** "Research three competitors" brings back 20 search results per competitor. If all of that lands in the main context, it fills up and the model drifts. A subagent reads everything and returns a 10-line summary. This is called **context isolation**. Different subagents can also get a cheaper model, fewer tools and a focused prompt.

**Picture it:** A manager sends three interns to write a report on one company each. The interns read all day; the manager gets one page from each intern.

```mermaid
flowchart TD
    M["Main agent: small context"] -->|"task: research Zerodha"| S1["Subagent 1: fresh context"]
    M -->|"task: research Groww"| S2["Subagent 2: fresh context"]
    S1 --> T1["Read 20 search results"]
    S2 --> T2["Read 20 search results"]
    T1 --> R1["10-line summary"]
    T2 --> R2["10-line summary"]
    R1 --> M
    R2 --> M
    class M hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* The heavy reading happens in the subagents' contexts; the main agent gets only one short answer from each subagent.

**How it works, step by step:**

1. A `general-purpose` subagent is always added automatically, with the same tools as the main agent.
2. A custom subagent comes in three shapes:
   - **Dict (`SubAgent`):** `name`, `description`, `system_prompt`, optional `tools`, `model`, `middleware`, `interrupt_on`, `skills`, `permissions`, `response_format`.
   - **`CompiledSubAgent`:** `name`, `description` and a `runnable` (any built LangGraph or `create_agent` graph).
   - **`AsyncSubAgent`:** `name`, `description`, `graph_id`, optional `url`. It runs in the background on an Agent Protocol server (such as Agent Server).
3. The main agent reads the `description` to choose who gets the work, and calls the `task` tool.
4. A subagent is stateless: it does the work, returns one result, and ends.
5. If you do not pass `tools`, the subagent takes the parent's custom tools. If you pass `tools`, they replace the inherited custom tools; the built-in file tools are still added. An isolated subagent does not take the parent's prompt, middleware or skills.
6. Several `task` calls can run at the same time (in parallel).

```python
from langchain.agents import create_agent
from deepagents import create_deep_agent, CompiledSubAgent

def web_search(query: str) -> str:
    """Search the web and return top results."""
    ...

def run_sql(query: str) -> str:
    """Run a read-only SQL query on the analytics DB."""
    ...

researcher = {
    "name": "researcher",
    "description": "Researches one company and returns a 10-line summary with sources.",
    "system_prompt": "You are a careful researcher. Return only final findings.",
    "tools": [web_search],                       # replaces the parent's custom tools; file tools still added
    "model": "anthropic:claude-haiku-5-5",       # a cheap model for reading work
}

analyst = CompiledSubAgent(
    name="analyst",
    description="Answers questions using the analytics database.",
    runnable=create_agent(model="anthropic:claude-sonnet-5-5", tools=[run_sql], name="analyst"),
)

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    subagents=[researcher, analyst],             # general-purpose is added automatically
)
```

**Async subagents:** long work (say, 20 minutes of research) does not block the main agent. The main agent starts the work with `start_async_task`, checks status with `check_async_task`, and can change or stop it with `update_async_task` or `cancel_async_task`. These need a server that speaks Agent Protocol.

**Interview tip:** "When would you use subagents, and when not?" Say: "When the sub-job's clutter (search results, logs) should stay out of the main context, or when it needs a different model or tools. Not for small jobs, because every subagent is an extra model loop: more latency and tokens."

**Common mistake:**
- Creating a subagent for every small step. Overhead goes up with no gain.
- Writing a vague `description`. The main agent will pick the wrong subagent.

## Planning: `write_todos` is now opt-in

**In one line:** `write_todos` is a todo-list tool (`pending`, `in_progress`, `completed`) that lets the agent keep its plan in context; since 0.7 it is not on by default, so add it with `TodoListMiddleware`.

**Why it exists:** In a long task the agent can forget halfway what is left. A todo list brings the plan back into context again and again. In 0.7 LangChain removed it from the defaults to keep the default prompt lean: default-turn input tokens down 65% (5,395 to 1,895), with no quality drop on their own eval suite.

**Picture it:** Writing "today's tasks" on a sticky note. The note does no work; it just reminds you.

**How it works, step by step:**

1. Pass `TodoListMiddleware()` in `middleware`.
2. The agent gets the `write_todos` tool and writes a plan.
3. After each step the agent updates the status; the list lives in state.
4. A frontend can show the list as a progress bar.

```python
from langchain.agents.middleware import TodoListMiddleware
from deepagents import create_deep_agent

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    system_prompt="Plan with write_todos before starting multi-step work.",
    middleware=[TodoListMiddleware()],          # since 0.7 you add planning yourself
)
```

**Interview tip:** "The todo tool does nothing, so why use it?" Say: "It is context engineering. The plan stays in the model's view, and the UI gets data to show progress. I switch it on for long, multi-step tasks, where seeing the plan helps."

**Common mistake:**
- Following an old tutorial and expecting the agent to plan on its own. In 0.7+ add both the middleware and a prompt.

## ⭐ Context engineering: summarization and offloading

**In one line:** When the context reaches 85% of `max_input_tokens`, Deep Agents summarizes the old history and keeps only the recent 10%; tool outputs bigger than 20k tokens are written to a file at once and only a short preview and the path stay in context.

**Why it exists:** A long agent run can go on for hours. Without this you either hit the model's limit with an error, pay a lot, or lose quality to "lost in the middle". Details are in [Memory & Context](05-memory-context.md).

**Picture it:** Pinning a summary of a month-long WhatsApp chat, and sharing a drive link instead of pasting a 50-page PDF into the chat.

**How it works, step by step:**

1. `SummarizationMiddleware` checks the token count before every model call.
2. If the model profile gives `max_input_tokens`, it triggers at 85% and keeps the recent 10%.
3. If there is no profile, the fallback is: trigger at 170k tokens, keep the last 6 messages.
4. If the provider returns `ContextOverflowError`, it also summarizes and retries.
5. Any tool output over 20k tokens goes to a file at once (in the default backend), and the message keeps a short preview and the path. The agent calls `read_file` when it needs it. Tool inputs over 20k tokens (such as a big `write_file` content) are truncated only once the context passes 85%.
6. On Anthropic models the prompt caching middleware is always on, so a stable prompt prefix is cheaper.

**Interview tip:** "What if the agent's context fills up?" Say: "Three ways: offload big tool results to files, keep clutter out of the main context with subagents, and summarize history near the limit. Deep Agents does all three by default: summary at 85%, outputs over 20k tokens offloaded at once."

**Common mistake:**
- Expecting exact old details after a summary. Have the agent write anything it needs exactly (IDs, decisions) to a file.

## Memory and skills

**In one line:** `AGENTS.md` files passed in `memory` are loaded into the system prompt on every run; for folders passed in `skills`, only the names and descriptions are shown, and the agent reads the full `SKILL.md` when needed.

**Why it exists:** Copying team rules ("never call the refund API directly") into the prompt every time is hard. A memory file keeps them in one place, and the agent can write new learnings into it. Skills keep many long instructions out of the context until they are needed (progressive disclosure).

**Picture it:** `AGENTS.md` is the new joiner's "must read" doc, read on day one. Skills are the office shelf of manuals: everyone sees the index, and you open a manual when that job comes up.

**How it works, step by step:**

1. Pass `memory=["/memories/AGENTS.md"]`. `MemoryMiddleware` reads that file from the backend and adds it to the prompt.
2. If the file is on the `/memories/` route, it is in the store and survives across threads. The agent can add new things with `edit_file`.
3. Pass `skills=["/skills/"]`. `SkillsMiddleware` puts each skill folder's name and one-line description into the prompt.
4. When the job matches, the agent reads the full `SKILL.md` and scripts with `read_file`.
5. The skill format is the open agentskills.io `SKILL.md` standard, so skills from tools like Claude Code can work too.

**Interview tip:** "Memory vs skills?" Say: "Memory is always loaded, so keep it short and essential. Skills are on demand: only the index is in the prompt and the full content comes when needed. Skills for many procedures, memory for the team's core rules."

**Common mistake:**
- Putting a whole wiki into `AGENTS.md`. Every run pays the tokens; keep long material in skills.

## ⭐ Human-in-the-loop and permissions

**In one line:** The agent stops before tools listed in `interrupt_on`, and a human can approve, edit, reject or respond; `permissions` add allow, deny or interrupt rules on file operations by path.

**Why it exists:** Deep agents write files, post to Slack or run production commands. Some actions need a human yes. Writing "ask first" in the prompt is no guarantee; the stop has to be in code. Details are in [Guardrails & Safety](08-guardrails.md).

**Picture it:** A bank withdrawal above ₹50,000: the cashier prepares the slip, but the cash comes out only after the manager signs.

**How it works, step by step:**

1. Pass `interrupt_on={"post_to_slack": True, "edit_file": {"allowed_decisions": ["approve", "reject"]}}`. `True` means all decisions are allowed.
2. A `checkpointer` is required, because state must be saved during the pause.
3. When the agent calls that tool, `HumanInTheLoopMiddleware` stops the run. The result contains `__interrupt__` with `action_requests`.
4. A human decides. You send `Command(resume={"decisions": [...]})` with the same `thread_id`.
5. On approve the tool runs; on reject the agent is told and thinks again.
6. `permissions` are a separate layer: for example "deny read on `/secrets/`", "interrupt on write to `/prod/`". The first matching rule wins.

```python
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command
from deepagents import create_deep_agent

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    checkpointer=MemorySaver(),                 # required for the pause
    interrupt_on={
        "write_file": True,                     # approve, edit, reject, respond all allowed
        "delete": {"allowed_decisions": ["approve", "reject"]},
    },
)
config = {"configurable": {"thread_id": "t-1"}}
result = agent.invoke({"messages": [{"role": "user", "content": "Delete the old reports."}]}, config=config)

if result.get("__interrupt__"):
    reqs = result["__interrupt__"][0].value["action_requests"]
    result = agent.invoke(
        Command(resume={"decisions": [{"type": "approve"} for _ in reqs]}),
        config=config,                          # resume with the same thread_id
    )
```

**Interview tip:** "How do you stop an agent's risky action?" Say: "`interrupt_on` at the tool level, with a checkpointer, so the run pauses and resumes on the same thread. `permissions` rules on paths. And the real limit in the backend API too, because permissions do not apply to a sandbox's `execute` at all."

**Common mistake:**
- `interrupt_on` without a checkpointer, or a new `thread_id` on resume. The paused work is lost.
- Thinking a `CompiledSubAgent` or async subagent inherits the parent's `interrupt_on`. It does not; set it inside them separately.

## Middleware stack and customization

**In one line:** `create_deep_agent` adds middleware in a fixed order; your `middleware` goes in the middle, and a middleware with the same `.name` replaces the built-in one.

**Why it exists:** To change one part of the harness (logging, caching, a cost limit), you should not have to rewrite the whole harness. Middleware is the same concept as in [LangChain](23-langchain.md).

**Picture it:** An airport security line: ID check first, then your custom check, then the scanner. You can add your own counter to the line, or swap one counter.

**How it works, step by step:**

1. **Base:** `FilesystemMiddleware`, `SubAgentMiddleware` (if there are sync subagents), `SummarizationMiddleware`, `PatchToolCallsMiddleware`, `AsyncSubAgentMiddleware` (if there are async subagents).
2. **Your `middleware`** goes here.
3. **Tail:** `SkillsMiddleware`, Anthropic prompt caching (a no-op on other models), `MemoryMiddleware`, `HumanInTheLoopMiddleware` (if `interrupt_on` is set), and some safety middleware.
4. `FilesystemMiddleware` and `SubAgentMiddleware` cannot be removed. To hide built-in tools, use a harness profile's `excluded_tools`.
5. If your middleware's `.name` matches a built-in one, it replaces the built-in (since 0.7).

```python
from langchain.agents.middleware import wrap_tool_call
from deepagents import create_deep_agent

@wrap_tool_call
def audit_tools(request, handler):
    print("tool:", request.tool_call["name"])   # audit log; auth or timing can go here too
    return handler(request)

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    middleware=[audit_tools],                   # goes between the base stack and the tail
)
```

**Interview tip:** "How do you add a cost limit in Deep Agents?" Say: "Pass LangChain's `ModelCallLimitMiddleware` or my own middleware in `middleware`. It sits in the middle of the stack, so it sees every model and tool call."

**Common mistake:**
- Accidentally giving your middleware a built-in's name, and the built-in (say, summarization) silently disappears.

## ⭐ A complete small app: Razorpay-style incident RCA agent

**In one line:** An on-call RCA agent that has a cheap subagent read the payments service logs, checks recent deploys, writes `/rca/report.md`, takes the team's memory from `AGENTS.md`, and asks for human approval before posting to Slack.

**Why it exists:** This is the shape of real deep agent apps: one main agent, one or two focused subagents, output in files, cross-thread memory, and approval on risky actions.

**Picture it:** At midnight the UPI success rate drops. The on-call engineer sends an intern to read the logs, checks deploys themselves, writes the RCA doc, and gets the lead's OK before posting in the team channel.

```mermaid
flowchart LR
    U["On-call: UPI success rate dropped"] --> M["Main agent: Sonnet"]
    M -->|"task"| LA["log-analyst subagent: Haiku"]
    LA --> SL["search_logs tool"]
    M --> GD["get_recent_deploys tool"]
    M --> WF["write_file /rca/report.md"]
    M --> MEM[("Store: /memories/AGENTS.md per team")]
    M --> PS{"post_incident_update: approval?"}
    PS -->|"approve"| SK["Slack post"]
    PS -->|"reject"| RV["Agent revises the report"]
    class M,PS hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* The heavy log work is in a cheap subagent, the report is in a file, the team's memory is in the store, and the Slack post is behind human approval.

**How it works, step by step:**

1. Write the tools as plain functions (block 1).
2. Build the agent with a subagent, backend, memory and approval (block 2).
3. Run it on the same `thread_id` and handle approvals (block 3).
4. Put the team's `AGENTS.md` in the store beforehand under the key `/AGENTS.md` (the prefix is stripped).

Block 1: tools.

```python
# rca_agent/tools.py
LOGS = {
    "payments-api": [
        "00:02 ERROR upi_collect timeout after 5s bank=HDFC",
        "00:03 ERROR upi_collect timeout after 5s bank=HDFC",
        "00:04 WARN retry storm: 4200 retries/min",
    ],
}
DEPLOYS = {"payments-api": ["23:58 v412 deployed: bank client timeout 30s to 5s"]}

def search_logs(service: str, minutes: int = 30) -> str:
    """Return error logs of a service for the last N minutes."""
    return "\n".join(LOGS.get(service, ["no errors"]))

def get_recent_deploys(service: str) -> str:
    """Return today's deploys of a service."""
    return "\n".join(DEPLOYS.get(service, ["no deploys"]))

def post_incident_update(channel: str, text: str) -> str:
    """Post an update to the Slack incident channel."""
    return f"posted to {channel}"
```

Block 2: the agent.

```python
# rca_agent/agent.py
from dataclasses import dataclass
from deepagents import create_deep_agent
from deepagents.backends import CompositeBackend, StateBackend, StoreBackend
from langgraph.checkpoint.memory import MemorySaver
from langgraph.store.memory import InMemoryStore
from rca_agent.tools import search_logs, get_recent_deploys, post_incident_update

@dataclass
class Ctx:
    team: str                                    # separate memory per team

log_analyst = {
    "name": "log-analyst",
    "description": "Reads error logs of one service and returns the pattern, first error time and count.",
    "system_prompt": "You analyse logs. Return at most 5 lines: pattern, first error time, count.",
    "tools": [search_logs],
    "model": "anthropic:claude-haiku-5-5",       # a cheap model; it only reads logs
}

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    tools=[get_recent_deploys, post_incident_update],
    system_prompt=(
        "You are the on-call RCA assistant for payments. Delegate log reading to log-analyst. "
        "Write the RCA to /rca/report.md. Post to Slack only after the report is written."
    ),
    subagents=[log_analyst],
    memory=["/memories/AGENTS.md"],              # the team's past learnings, in the prompt every run
    backend=CompositeBackend(
        default=StateBackend(),                  # report and scratch, for this incident thread
        routes={"/memories/": StoreBackend(namespace=lambda rt: ("rca", rt.context.team))},
    ),
    context_schema=Ctx,
    store=InMemoryStore(),                       # a Postgres store in production
    checkpointer=MemorySaver(),                  # for the approval pause
    interrupt_on={"post_incident_update": True, "edit_file": True},
)
```

Block 3: run and approvals.

```python
from langgraph.types import Command
from rca_agent.agent import agent, Ctx

config = {"configurable": {"thread_id": "inc-2291"}}
ctx = Ctx(team="payments")

result = agent.invoke(
    {"messages": [{"role": "user", "content": "UPI success rate dropped at 00:00. Do an RCA."}]},
    config=config, context=ctx,
)

while result.get("__interrupt__"):              # while an approval is pending
    reqs = result["__interrupt__"][0].value["action_requests"]
    for r in reqs:
        print("approve?", r["name"], r["args"])
    result = agent.invoke(
        Command(resume={"decisions": [{"type": "approve"} for _ in reqs]}),
        config=config, context=ctx,
    )

print(result["messages"][-1].content)
```

**What the code does:**
- The heavy log reading is in the Haiku `log-analyst`; the main agent gets only 5 lines.
- `/rca/report.md` is in state: it lasts for this incident thread. `/memories/AGENTS.md` is in the store, in the `("rca", "payments")` namespace, so it is there in every incident.
- The run stops before `post_incident_update` and `edit_file`. It resumes with the same `thread_id` and `context`.
- The agent has no `execute`, because no backend with a shell was given. An RCA does not need a shell.

**Interview tip:** "How would you take this agent to production?" Say: "A Postgres checkpointer and store, LangSmith tracing, an idempotency key in the Slack tool, a namespace per team, and deploy on Agent Server or LangSmith Managed Agents. For the approval UI I would connect `__interrupt__` to a Slack button."

**Common mistake:**
- Giving even an RCA agent `LocalShellBackend` "so it can check things itself". A shell with no isolation on a production host is dangerous.

## ⭐ How it works inside: one run, step by step

**In one line:** On each turn the middleware stack prepares the model call (memory, skills, summary, caching), the model asks for tools, file tools go to the backend, `task` runs a subagent, and on a tool that needs approval the graph checkpoints and stops.

**Why it exists:** Knowing this flow lets you debug "why did memory not load?", "where did the subagent's output go?" and "why was state lost after approval?".

**Picture it:** A patient's case in a hospital: reception pulls out the file (memory), the doctor sends tests to specialists (subagents), reports go into the file (backend), and a consent form is signed before the operation (approval).

**How it works, step by step:**

1. The app calls `invoke` with a `thread_id` and `context`. LangGraph loads the thread's previous state from the checkpoint.
2. `MemoryMiddleware` reads `/memories/AGENTS.md`. `CompositeBackend` strips the prefix and looks up the `/AGENTS.md` key in the store's `("rca", "payments")` namespace. The content is added to the system prompt.
3. The model gets the prompt and the tools: file tools, `task`, and your two tools. No `execute` and no `write_todos`, because no backend with a shell and no `TodoListMiddleware` were given.
4. The model asks for two calls at once: `get_recent_deploys` and `task` (for log-analyst).
5. `SubAgentMiddleware` runs log-analyst in a fresh context: only the task description, its own prompt, `search_logs` plus the built-in file tools, and the Haiku model. Its final answer reaches the main agent as one tool message.
6. The model calls `write_file("/rca/report.md", ...)`. The path is not under `/memories/`, so it goes to `StateBackend` and is saved with the checkpoint.
7. The model asks for `post_incident_update`. `HumanInTheLoopMiddleware` stops the graph; state is checkpointed; the app gets `__interrupt__`.
8. A human approves. The app sends `Command(resume=...)` on the same `thread_id`. The tool runs and the model writes the final answer.
9. If the run were long, at 85% context `SummarizationMiddleware` would summarize old history. And any tool output over 20k tokens would be offloaded to a file at once, with a short preview.

**Interview tip:** "Why did the agent start from scratch after approval?" Say: "The `thread_id` probably changed on resume, or the checkpointer was in-memory and the process restarted. You need the same `thread_id` and a durable checkpointer, such as Postgres."

**Common mistake:**
- Looking for a subagent's intermediate messages in the main agent's history. Only its final answer arrives there; see the full trace in LangSmith.

## Ecosystem: CLI, deployment and UI

**In one line:** Around Deep Agents there is a terminal coding agent (Deep Agents Code, `dcode`), deployment paths on LangSmith (Agent Server, Managed Agents), an editor integration, and sandbox packages.

**Why it exists:** Interviews ask "how would you ship this" and "what is the ready-made CLI". Names also changed in 2026, so do not get stuck on the old ones.

**Picture it:** An engine (the library), a car built on it (`dcode`), and a showroom and service center (LangSmith).

**How it works, step by step:**

1. **Deep Agents Code** (`deepagents-code`, binary `dcode`): a terminal coding agent like Claude Code. It used to be called `deepagents-cli`. Slash commands include `/remember`, `/skill:<name>`, `/offload` (alias `/compact`), `/goal`, `/rubric`, `/threads`, `/mcp`, `/trace`. Flags: `-n` (non-interactive), `--sandbox`, `--max-turns`. Memory lives in `~/.deepagents/<agent>/AGENTS.md` and the project's `.deepagents/AGENTS.md`.
2. **Agent Server (self-hosted or LangSmith Deployment):** point `langgraph.json` at the graph. Do not pass a store or checkpointer; the platform provides its own durable ones. So the deployed version of `rca_agent/agent.py` above drops `checkpointer=MemorySaver()` and `store=InMemoryStore()`. Async subagents need an Agent Protocol server, such as this one.
3. **LangSmith Managed Agents:** public beta since August 2026. Define the agent with `define_deep_agent` and ship with `mda deploy`. The old `deepagents-cli` package name was later used for this deploy tooling and is now deprecated.
4. **Editor:** `deepagents-acp` runs the agent in editors through the Agent Client Protocol.
5. **Archived:** the `deep-agents-ui` (June 2026) and `open_deep_research` (August 2026) repos are archived. Do not start new projects on them.
6. **Products built on it:** LangSmith Fleet (formerly Agent Builder) and OpenSWE.

```bash
pip install deepagents-code
dcode                       # interactive coding agent in the current repo
```

```json
{
  "dependencies": ["."],
  "graphs": {"agent": "./rca_agent/agent.py:agent"},
  "env": ".env"
}
```

**Interview tip:** "Where would you run a deep agent in production?" Say: "On Agent Server, self-hosted or on LangSmith Deployment, which gives durable checkpoints, a store, streaming and async subagents. For less ops, LangSmith Managed Agents. If it needs a shell, `execute` only in a managed sandbox."

**Common mistake:**
- Installing `deepagents-cli` from a 2025 tutorial and assuming it is the coding agent. The coding agent is now `deepagents-code` (`dcode`).

## Production concerns

**In one line:** In production watch four things: separate memory per user, a shell only in a sandbox, sandbox and token costs, and 0.x upgrades.

**Why it exists:** This is the gap between a demo and production. These mistakes turn into data leaks, big bills or broken upgrades.

**Picture it:** A new house: locks (isolation), the electricity bill (cost), and renovation rules (upgrades).

**How it works, step by step:**

1. **Multi-tenancy:** always give `StoreBackend` a user or org namespace. Without it the store is shared by all users of the assistant.
2. **Security model:** Deep Agents follows a "trust the LLM" model: the agent can run any tool it has. So put limits in the tools and backend, not in the prompt.
3. **Shell:** give `execute` only through a sandbox backend. `permissions` rules do not apply to a sandbox's `execute`; file rules do not stop an `rm` or `curl` inside a command. That is why in 0.7.56, path `permissions` on a sandbox backend raise `NotImplementedError` when the agent is built; with a sandbox default in a `CompositeBackend`, rules work only on non-sandbox routes (such as `/memories/**`).
4. **Cost:** a sandbox costs money until it is shut down, so manage its lifecycle. Every subagent is an extra model loop. Tool schemas you never use are still sent every turn.
5. **Upgrades:** before 1.0, several minor versions shipped breaking changes (0.7 removed old shims, for example). 0.6's DeltaChannel checkpoints cannot be rolled back once threads persist. Pin the version and test on staging.
6. **Observability:** LangSmith traces show every subagent and tool call. For evals, score both the trajectory and the final output ([Evals for Agents](09-agent-evals.md)).

**Interview tip:** "What would you check before deploying a deep agent in an enterprise?" Say: "Per-tenant store namespaces, a shell only in a sandbox, approvals plus API-level limits, a durable checkpointer, LangSmith tracing, and cost caps. And a pinned version, because the library is still 0.x."

**Common mistake:**
- Treating `permissions` as shell security. For the shell, the sandbox is the boundary.

## ⭐ When to use it, and comparison

**In one line:** Choose Deep Agents when the task is long and multi-step, you want to stay model-neutral, and you want LangGraph's durability and LangSmith; for a Claude-only harness use the Claude Agent SDK, on Google Cloud use ADK or Antigravity, and for an OpenAI-centric app use the OpenAI Agents SDK.

**Why it exists:** "Why Deep Agents and not X?" is a standard 2026 question. Each harness has a different trade-off.

**Picture it:** Buying a car: a ready SUV (Claude Agent SDK, Antigravity), a customizable SUV (Deep Agents), or building one from parts (ADK, `create_agent`).

```mermaid
flowchart TD
    Q1{"Long, multi-step task: research, coding, RCA?"} -->|"no"| CA["create_agent or a simple workflow"]
    Q1 -->|"yes"| Q2{"Claude only, with a Claude Code-like harness?"}
    Q2 -->|"yes"| CS["Claude Agent SDK"]
    Q2 -->|"no"| Q3{"On Google Cloud and Gemini?"}
    Q3 -->|"yes"| GA["Google ADK or Antigravity"]
    Q3 -->|"no"| Q4{"OpenAI-centric app?"}
    Q4 -->|"yes"| OA["OpenAI Agents SDK"]
    Q4 -->|"no, model-neutral"| DA["Deep Agents"]
    class DA hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* First check that the task is really long; then pick the harness from your model and platform needs.

**How it works, step by step:**

1. Use Deep Agents when you need: a long task, freedom to switch models, LangGraph checkpoints and interrupts, LangSmith tracing and deployment, and pluggable backends or sandboxes.
2. Use `create_agent` when the task is small and clear and you do not want the harness overhead.
3. Compare on the axes below.

| | Deep Agents | Claude Agent SDK | Google ADK 2.17 | Antigravity (Google) | OpenAI Agents SDK |
|---|---|---|---|---|---|
| What it is | opinionated harness on `create_agent` | Claude Code's harness as a library | framework you build a harness with | Google's agent harness | agents, handoffs, guardrails |
| Planning | `write_todos` opt-in | `plan` permission mode | planners (thinking or ReAct) | built in | build it yourself |
| Files | virtual FS, pluggable backends | real files and shell | `EnvironmentToolset`, artifacts | workspace file tools | sandbox agents |
| Subagents | `task`, async subagents | subagents | task-mode sub-agents, `AgentTool` | `invoke_subagent`; not yet in Managed | handoffs, agents as tools |
| Approval | `interrupt_on`, permissions | permission modes, hooks | `require_confirmation` | allow, deny, ask policies | HITL, guardrails |
| Models | any LangChain model | Claude only | Gemini-first, others via LiteLLM | Gemini only (local Gemma) | OpenAI-first, adapters |
| Hosting | Agent Server, Managed Agents | host it yourself; hosted: Claude Managed Agents (beta) | Cloud Run, GKE, Agent Runtime | your infra; Managed Agents preview | host it yourself |
| Status (Dec 2026) | 0.7.x | 0.2.x | 2.17 | SDK alpha, Managed preview | 0.30 |

The Google side is detailed on [Google ADK](28-google-adk.md), Claude on [Claude Agent SDK](29-claude-agent-sdk.md), OpenAI on [OpenAI Agents SDK](27-openai-agents-sdk.md), and the whole 2026 landscape on [AI Stack in 2026](34-ai-stack-2026.md).

**Interview tip:** "Deep Agents vs Claude Agent SDK?" Say: "Both are harnesses inspired by Claude Code. The Claude Agent SDK is Claude-only; per LangChain's comparison page it usually runs inside the sandbox and you host the server. Anthropic's hosted option is Claude Managed Agents (public beta since April 2026). Deep Agents is model-neutral, can also use the sandbox as a tool, and gives LangGraph checkpoints, Agent Server and multi-tenancy. If I am staying on Claude and want Claude Code-like behaviour, the Claude SDK; if I want freedom to switch providers, Deep Agents."

**Common mistake:**
- Taking LangChain's benchmark ("on par with Claude Code and Codex, often cheaper") as neutral truth. It is the vendor's own benchmark; run evals on your own task.

## Common mistakes in real projects

**In one line:** Most Deep Agents bugs come from old tutorials, wrong memory keys, approvals without a checkpointer, and misunderstanding what subagents inherit.

**Why it exists:** These come up in code reviews and in "what went wrong" interview questions.

**Picture it:** The same potholes on the same road. If you know them, you avoid them.

**How it works, step by step:**

1. **The agent does not plan:** in 0.7+ `write_todos` is not a default and the default prompt is empty. Fix: `TodoListMiddleware` and your own `system_prompt`.
2. **Memory does not load:** the store key was `/memories/AGENTS.md`. Fix: `CompositeBackend` strips the prefix, so use `/AGENTS.md`.
3. **Work lost after approval:** there was no checkpointer, or the `thread_id` changed. Fix: a durable checkpointer and the same `thread_id`.
4. **Approval bypass:** a tool inside a `CompiledSubAgent` or async subagent ran without approval. Fix: a separate `interrupt_on` inside them.
5. **`InvalidUpdateError`:** parallel `task` calls wrote the same custom state field. Fix: add a reducer on that field.
6. **One user's memory shows up for another:** `StoreBackend` without a namespace function. Fix: `namespace=lambda rt: ("memories", rt.context.user_id)`.
7. **Big bill:** subagents even for small jobs, or a sandbox left running. Fix: subagents only for heavy work, and a sandbox lifecycle.
8. **Broke on upgrade:** a breaking change in a 0.x minor. Fix: pin the version, read the changelog, test on staging.

**Interview tip:** "Your deep agent posted to Slack twice even with approval. How do you debug it?" Say: "Check the LangSmith trace for whether the tool ran twice: a new thread on resume, a retry, or a subagent that also has the tool without approval. Fix: the same `thread_id`, give the tool only to the main agent, and an idempotency key in the Slack tool."

**Common mistake:**
- Treating every bug as a prompt problem. Most fixes are in config or the backend.

## Interview questions

**Q: What is the difference between a deep agent and a shallow agent?**
A: The loop is the same; the harness differs. A deep agent keeps notes in files, hands heavy work to subagents that return only a final answer, and summarizes when the context fills up. That keeps it focused even on 50+ step tasks.

**Q: How do Deep Agents, `create_agent` and LangGraph relate?**
A: LangGraph is the runtime (state, checkpoints, interrupts). `create_agent` is a minimal agent loop on it. Deep Agents is an opinionated harness on top of `create_agent` that adds a middleware stack of file tools, subagents, summarization and approvals.

**Q: What changed in 0.7?**
A: `write_todos` planning became opt-in, the default system prompt became empty (default input tokens down about 65%), a new `delete` tool arrived, `write_file` overwrites, file backends default to `virtual_mode=True`, and a custom middleware with the same name replaces the built-in.

**Q: Why a virtual file system, and where do the files go?**
A: It is the agent's scratchpad: big outputs, drafts and the plan stay out of context, and subagents share them. The backend decides: `StateBackend` (for the thread), `StoreBackend` (across threads), `FilesystemBackend` (disk), or a sandbox. `CompositeBackend` routes by path.

**Q: How does the `/memories/` route in `CompositeBackend` work?**
A: The longest matching prefix wins and the prefix is stripped before forwarding. `/memories/prefs.md` goes to the store under the key `/prefs.md`. Other paths go to the default backend.

**Q: How do subagents protect the context?**
A: A subagent runs in a fresh context with only the task description. It reads 20 search results and returns one short answer, so only that answer lands in the main agent's context. This is called context isolation.

**Q: Sync vs async subagent?**
A: With a sync subagent (`task` tool) the main agent waits for the answer. An async subagent runs in the background on an Agent Protocol server (such as Agent Server); the main agent starts it with `start_async_task`, checks it with `check_async_task`, and does other work meanwhile.

**Q: What happens when the context window fills up?**
A: At 85%, `SummarizationMiddleware` summarizes old history and keeps the recent 10%. Tool outputs over 20k tokens are offloaded to files at once (with a preview); big tool inputs are truncated after 85%. If the provider returns an overflow error, a summary is made too.

**Q: What does an approval flow need?**
A: The tool in `interrupt_on`, a checkpointer, and on resume `Command(resume={"decisions": [...]})` with the same `thread_id`. Decisions can be approve, edit, reject or respond.

**Q: How do you run code written by the agent safely?**
A: Give `execute` through a sandbox backend (Daytona, Modal, E2B, Runloop, Vercel or the LangSmith sandbox). Never `LocalShellBackend` on a web server. Remember that file `permissions` do not apply to a sandbox's `execute`.

**Q: Deep Agents vs Google ADK? What is Google's alternative?**
A: ADK is a framework you assemble a deep agent from: planners, task-mode sub-agents, `EnvironmentToolset`, artifacts, compaction. For a ready harness, Google has the Antigravity SDK (alpha) or Managed Agents in the Gemini API (preview, Gemini only, no subagents yet). Deep Agents is a model-neutral ready harness.

**Q: How do you control a deep agent's cost?**
A: A cheap model in subagents, subagents only for heavy work, remove unused tools, a stable prompt prefix so caching works, model and tool call limit middleware, and a sandbox lifecycle.

## Read next

- [LangChain](23-langchain.md)
- [LangGraph Core](02-langgraph-core.md)
- [Google ADK](28-google-adk.md)
- [Claude Agent SDK](29-claude-agent-sdk.md)
- [AI Stack in 2026](34-ai-stack-2026.md)
- [Memory & Context](05-memory-context.md)

## Checklist

- [ ] I can explain the four parts of a deep agent from 2025 and what changed in 0.7.
- [ ] I can explain the main parameters of `create_deep_agent` and what they do.
- [ ] I can explain the built-in file tools and why the virtual file system exists.
- [ ] I can explain the difference between State, Store, Filesystem and Composite backends, and `/memories/` routing.
- [ ] I can explain context isolation in subagents and sync vs async subagents.
- [ ] I can tell when summarization (85%) and 20k-token offloading happen.
- [ ] I can write an approval flow with `interrupt_on`, including the checkpointer and `thread_id`.
- [ ] I can name the production pitfalls around multi-tenant memory, sandbox security and cost.
- [ ] I can compare Deep Agents with the Claude Agent SDK, Google ADK and the OpenAI Agents SDK and say which one when.
