---
title: Deep Agents
order: 33
time: 40
---

# Deep Agents

Deep Agents (`deepagents`) LangChain ka open-source **agent harness** hai: `create_agent` ke upar ek ready-made setup jo agent ko virtual file system, subagents, context summarization, memory files aur skills deta hai. Iska idea Claude Code jaise coding agents se aaya: lamba kaam tab chalta hai jab agent notes files me rakhe, chhote kaam subagents ko de, aur context bharne se pehle use chhota kare. Interviewer ye isliye poochhte hain ki dekh sakein tumhe "tools wala loop" aur "lambe task ke liye poora harness" ka farak pata hai, aur 2026 me ye harness kaise badla.

Ye page Python ke `deepagents` 0.7.x ke hisaab se likha hai (0.7.56, December 2026). JS/TS package bhi `deepagents` naam se hai (1.18); usme same fields camelCase me hain (`createDeepAgent`, `systemPrompt`, `interruptOn`). 1.0 abhi nahi aaya, aur kai 0.x minor versions me breaking changes aaye hain, to version pin karo.

**Is page ke baad tum ye jawab de paoge:**
- "Deep agent aur normal (shallow) agent me kya farak hai?"
- "Deep Agents, `create_agent` aur LangGraph ek doosre se kaise jude hain?"
- "0.7 me kya badla, aur purane tutorials kyun galat lagte hain?"
- "Virtual file system kyun, aur files asal me kahan save hoti hain?"
- "Subagents context window ko kaise bachate hain?"
- "Multi-user app me har user ki memory alag kaise rakhoge?"
- "Agent ke file write ya Slack post se pehle human approval kaise lagaoge?"
- "Deep Agents vs Claude Agent SDK vs Google ADK: kab kaunsa?"

## Pehle ye shabd samjho

Agents me naye ho? Pehle [Agent Foundations](01-agent-foundations.md) aur [LangChain](23-langchain.md) padho. Saare frameworks ka tour [Agent Frameworks and Tooling](19-agent-frameworks.md) me hai.

| Shabd | Simple matlab |
|---|---|
| Harness | Model ke aas-paas ka poora setup: loop, tools, prompt, context handling, approvals. Model engine hai, harness gaadi. |
| Deep agent | Agent jo lamba, multi-step kaam kar sake: notes files me rakhe, kaam baante, aur context bhar jaane pe bhi chalta rahe. |
| Shallow agent | Simple tool-calling loop: model tool maange, tool chale, repeat. Chhote tasks ke liye theek, lambe pe bhatak jaata hai. |
| `create_agent` | LangChain ka minimal agent loop (LangGraph pe). Deep Agents isi ke upar bana hai. |
| Middleware | Agent loop me lagne wale hooks jo model ya tool call se pehle, baad ya uske chaaron taraf chalte hain. |
| Virtual file system | Agent ke liye `ls`, `read_file`, `write_file` jaise tools. Files asli disk pe ho zaroori nahi: state, store ya sandbox me bhi reh sakti hain. |
| Backend | Woh jagah jahan virtual files sach me save hoti hain: agent state, LangGraph store, local disk ya sandbox. |
| Subagent | Ek alag agent jise main agent `task` tool se kaam deta hai. Woh apne fresh context me kaam karke sirf final jawab lautata hai. |
| Context window | Ek model call me model kitne tokens dekh sakta hai. Bhar gaya to purani baatein hatani padti hain. |
| Summarization | Purani conversation ko chhote summary se badalna, taaki context window me jagah bane. |
| Sandbox | Alag, isolated machine ya container jahan agent ka likha code ya shell command chalta hai, tumhare server pe nahi. |
| Checkpointer | LangGraph ka saver jo har step ke baad state save karta hai. Approval ke liye pause aur resume isi se hota hai. |
| `AGENTS.md` | Ek markdown file jisme agent ke liye project ke rules aur yaadein hoti hain. Har run me prompt me load hoti hai. |
| Skill (`SKILL.md`) | Ek folder jisme instructions aur scripts hain. Agent ko pehle sirf naam aur ek line dikhti hai; zarurat pe poori file padhta hai. |

## Big picture

Deep Agents teen layers me baitha hai. Sabse neeche LangGraph runtime hai: state, checkpoints, interrupts, streaming. Uske upar `create_agent` minimal harness hai: model, tools aur middleware ka loop. Sabse upar Deep Agents ek **opinionated** harness hai: `create_deep_agent` ek call me file tools, subagents, summarization, prompt caching aur approval wala middleware stack jod deta hai. Iske aas-paas Deep Agents Code (terminal coding agent), LangSmith (tracing, deploy, managed agents) aur sandbox providers hain.

```mermaid
flowchart TD
    APP["Tumhari app ya CLI"] --> DA["Deep Agents: create_deep_agent"]
    DA --> CA["LangChain create_agent: model, tools, middleware loop"]
    CA --> LG["LangGraph runtime: state, checkpoints, interrupts"]
    DA --> FS["File tools aur backends"]
    DA --> SA["Subagents: task tool"]
    DA --> CTX["Summarization aur offloading"]
    DA --> MEM["Memory files aur skills"]
    FS --> SB["Sandbox: Daytona, Modal, E2B, Runloop"]
    LG --> LS["LangSmith: tracing, deploy, managed agents"]
    class DA hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* Deep Agents khud runtime nahi hai; woh `create_agent` aur LangGraph ke upar ek tayyar harness hai jo files, subagents aur context management jodta hai.

## ⭐ "Deep" agent kya hota hai, aur 0.7 me kya badla

**Ek line me:** Deep agent woh agent hai jo lambe kaam me bhi focus na khoye; LangChain ne 2025 me iske chaar hisse bataye the (planning tool, subagents, file system, detailed prompt), aur 0.7 (July 2026) se inme se planning aur bada prompt default se hata diye gaye.

**Ye kyun chahiye:** Simple tool-calling loop 5 ya 10 steps tak theek chalta hai. 50 steps ke research ya coding task me teen cheezein tootti hain: context tool outputs se bhar jaata hai, agent bhool jaata hai plan kya tha, aur ek hi context me sab kuch karne se galtiyan badhti hain. Claude Code, Manus aur Deep Research jaise products ne ye problems files, subagents aur achhe prompts se solve ki. Harrison Chase (LangChain) ne July 2025 me isi pattern ko library bana diya.

**Aise socho:** Shallow agent ek fresher hai jo sab kuch dimaag me yaad rakhne ki koshish karta hai. Deep agent ek senior engineer hai: notebook me notes likhta hai (file system), chhote kaam interns ko deta hai jo sirf result batate hain (subagents), aur purani meetings ka sirf summary yaad rakhta hai (summarization).

**Kaise kaam karta hai, step by step:**

1. **Original chaar hisse (2025 blog):** planning tool (`write_todos`), subagents, file system access, aur ek detailed system prompt. Blog ne khud maana ki todo tool "basically no-op" hai: woh kuch karta nahi, bas plan ko context me rakhta hai. Ye context engineering hai.
2. **Aaj ke default (0.7 se):** file tools, `task` tool se subagents, summarization, aur prompt caching. Planning tool **opt-in** hai: chahiye to `TodoListMiddleware` khud jodo.
3. **Default system prompt ab khaali hai.** `system_prompt` na do to model ko koi system message nahi jaata. Lean prompts se default turn ke input tokens lagbhag 65% kam hue (5,395 se 1,895), aur LangChain ke apne eval suite pe quality nahi giri.
4. **0.7 ke baaki badlav:** naya `delete` tool, `write_file` ab existing file overwrite karta hai, `FilesystemBackend` aur `LocalShellBackend` default me `virtual_mode=True`, aur same `.name` wala custom middleware built-in middleware ki jagah le leta hai.

| | Shallow agent (`create_agent`) | Deep agent (`create_deep_agent`) |
|---|---|---|
| Notes kahan | sirf messages me | files me, backend pe |
| Bada kaam | ek hi context me | subagents ko baant ke |
| Context bhar gaya | error ya bhool | summarization aur offloading |
| Planning | khud prompt me likho | `TodoListMiddleware` se opt-in |
| Best for | chhote, clear tasks | research, coding, RCA jaise lambe tasks |

**Interview tip:** "Deep agent kya hai?" Bolo: "Agent loop wahi hai; farak harness ka hai. Deep agent notes files me rakhta hai, kaam subagents me baant-ta hai taaki main context saaf rahe, aur context bharne se pehle summarize karta hai. LangChain ka `deepagents` ye sab ek call me deta hai. 0.7 se planning tool opt-in hai aur default prompt khaali: default turn ke input tokens 65% kam hue, aur LangChain ke eval suite pe quality nahi giri."

**Common galti:**
- 2025 ka chaar-hisson wala definition aaj ka default bata dena. 0.7 ke baad `write_todos` default tool nahi hai.
- Sochna ki Deep Agents naya runtime hai. Ye `create_agent` aur LangGraph pe hi chalta hai.

## ⭐ `create_deep_agent`

**Ek line me:** `create_deep_agent(...)` ek compiled LangGraph agent lautata hai jisme tumhare tools ke saath built-in file tools, `task` tool aur poora middleware stack pehle se laga hota hai.

**Ye kyun chahiye:** Har team ko yahi cheezein chahiye thi: files, subagents, summarization, approvals. Har baar khud middleware jodna galti wala kaam hai. Ek function me sensible defaults milte hain, aur har hissa parameter se badal sakte ho.

**Aise socho:** Furnished flat. `create_agent` khaali flat hai jisme tum furniture khud laate ho; `create_deep_agent` furnished flat hai, par tum sofa badal sakte ho.

**Kaise kaam karta hai, step by step:**

1. `model` do: `"provider:model"` string ya `BaseChatModel` object. Default model (Anthropic) 0.5.3 se deprecated hai aur 1.0 me hatega, to hamesha khud do.
2. `tools` tumhare custom tools hain. Ye built-in tools me **jodte** hain; built-in tools `tools` se hata nahi sakte.
3. `system_prompt` tumhara prompt hai. Final prompt = tumhara prompt, phir profile ka base text, phir suffix.
4. Baaki parameters harness ke hisse chalu karte hain: `subagents`, `skills`, `memory`, `permissions`, `backend`, `interrupt_on`, `response_format`, plus LangGraph ke `checkpointer` aur `store`.
5. Result ek normal LangGraph graph hai: `invoke`, `stream`, `ainvoke` sab chalte hain.

| Parameter | Kya karta hai |
|---|---|
| `model` | Main agent ka model. Hamesha explicitly do. |
| `tools` | Tumhare tools, built-in tools ke saath jud jaate hain. |
| `system_prompt` | Tumhara instruction. Na do to koi system message nahi. |
| `middleware` | Tumhare extra middleware; stack ke beech me lagte hain. |
| `subagents` | Custom subagents ki list (dict, compiled ya async). |
| `skills` | Skill folders ke paths (`SKILL.md` wale). |
| `memory` | `AGENTS.md` files ke paths; har run me prompt me load. |
| `permissions` | File operations pe allow, deny ya interrupt rules. |
| `backend` | Files kahan rahengi. Default `StateBackend()`. |
| `interrupt_on` | Kin tools se pehle human approval chahiye. |
| `response_format` | Final jawab ka structured schema. |
| `checkpointer`, `store` | LangGraph saver aur long-term store. |
| `context_schema` | Har run ke saath aane wala context, jaise `user_id`. |

```python
from deepagents import create_deep_agent

def get_order(order_id: str) -> str:
    """Look up a Swiggy order's status."""
    return f"Order {order_id}: out for delivery, ETA 12 min"

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",        # khud do; default deprecated hai
    tools=[get_order],                          # built-in file tools ke saath judta hai
    system_prompt="You are a Swiggy support agent. Keep answers short.",
)

result = agent.invoke({"messages": [{"role": "user", "content": "Order 8812 kahan hai?"}]})
print(result["messages"][-1].content)
```

**Code me kya ho raha hai:**
- `get_order` plain Python function hai; type hints aur docstring se uska tool schema banta hai.
- Agent ke paas ab `get_order` ke saath `ls`, `read_file`, `write_file`, `edit_file`, `delete`, `glob`, `grep` aur `task` bhi hain.
- Files default `StateBackend` me jaati hain, yaani is run ki state me.

**Interview tip:** "`create_agent` ki jagah `create_deep_agent` kyun?" Bolo: "Jab task lamba hai aur mujhe files, subagents aur summarization chahiye. `create_deep_agent` ye stack pehle se jodta hai. Chhote, clear task ke liye `create_agent` sasta aur simple hai."

**Common galti:**
- `model` na dena aur deprecated default pe chalna. Upgrade pe toot jaayega.
- Sochna ki `tools=[...]` dene se built-in file tools hat jaayenge. Woh jodta hai, hatata nahi.

## ⭐ Built-in tools aur virtual file system

**Ek line me:** Deep agent ko har backend pe same file tools milte hain (`ls`, `read_file`, `write_file`, `edit_file`, `delete`, `glob`, `grep`), sandbox ho to `execute`, aur subagents ke liye `task`.

**Ye kyun chahiye:** Lambe kaam me agent ko apne notes, drafts aur bade tool results kahin rakhne hain. Sab messages me rakhoge to context bhar jaayega. Files me rakhne se agent zarurat pe sirf woh hissa padhta hai jo chahiye.

**Aise socho:** Office ki shared drive. Har intern (subagent) aur manager (main agent) same folder dekhte hain. Drive Google Drive pe ho ya local server pe, unke liye "file kholo, likho" same hai.

**Kaise kaam karta hai, step by step:**

1. Agent tool call karta hai, jaise `write_file("/notes/plan.md", ...)`.
2. `FilesystemMiddleware` call ko configured backend pe bhejta hai.
3. Backend file ko apni jagah save karta hai: state, store, disk ya sandbox.
4. Baad me `read_file` ya `grep` usi backend se padhte hain.

| Tool | Kya karta hai |
|---|---|
| `ls` | Folder ki files dikhata hai. |
| `read_file` | File padhta hai, pages me (default 1,000 lines). Images, PDF, audio aur video multimodal blocks ki tarah lautata hai. |
| `write_file` | Nayi file banata hai ya purani overwrite karta hai. |
| `edit_file` | File me exact string dhoond ke badalta hai. |
| `delete` | File ya folder hatata hai. Backend delete na kar sake to tool chhup jaata hai. |
| `glob` | Pattern se files dhoondta hai, jaise `**/*.py`. |
| `grep` | Files ke andar text dhoondta hai (max 1,000 matches, `ignore_case` option). |
| `execute` | Shell command chalata hai. Sirf shell wale backend (sandbox ya `LocalShellBackend`) ke saath milta hai. |
| `task` | Subagent ko kaam deta hai aur uska final jawab laata hai. |

Optional tools bhi hain: `write_todos` (`TodoListMiddleware` se), async subagents ke liye `start_async_task` waghera, aur experimental QuickJS `eval`.

**Interview tip:** "Agent ko file system kyun do jab database hai?" Bolo: "File system agent ka scratchpad hai. Bade tool outputs, drafts aur plan wahan rakhne se context chhota rehta hai, aur subagents same files share kar sakte hain. Backend chunta hai ki files kahan bachi rahein: thread tak, users ke paar, ya sandbox me."

**Common galti:**
- Sochna ki `read_file` poori badi file ek baar me laata hai. Woh pages me padhta hai.
- `execute` ki ummeed karna jab backend me shell nahi hai. `StateBackend` ya `StoreBackend` pe shell tool milta hi nahi.

## ⭐ Backends: files kahan rehti hain

**Ek line me:** Backend decide karta hai ki virtual files thread khatam hone tak rahengi (`StateBackend`), users aur threads ke paar (`StoreBackend`), asli disk pe (`FilesystemBackend`), ya sandbox me; `CompositeBackend` path ke hisaab se inhe mila deta hai.

**Ye kyun chahiye:** Scratch notes ko hamesha ke liye store karna bekaar hai, aur user preferences ko ek thread ke saath khona galat. Alag files ki alag umar hai. Backend ye choice code me saaf kar deta hai.

**Aise socho:** Ghar me teen jagah saamaan: rough kaagaz table pe (state, kaam ke baad phenk do), zaroori documents almari me (store, saalon tak), aur auzaar garage me (sandbox, jahan gande kaam hote hain). `CompositeBackend` ghar ka rule hai: "`/memories/` wali cheez almari me jaayegi."

**Kaise kaam karta hai, step by step:**

1. `StateBackend` (default): files agent ki state me, checkpoint ke saath save. Ek thread tak. Main agent aur subagents share karte hain.
2. `StoreBackend(namespace=...)`: files LangGraph `BaseStore` me, threads ke paar. `namespace` ek function hai jo runtime se tuple banata hai, jaise `("memories", user_id)`.
3. `FilesystemBackend(root_dir=...)`: asli disk. Local CLI ya CI ke liye; web server ke liye nahi.
4. `LocalShellBackend`: disk plus host pe shell. Koi isolation nahi.
5. Sandbox backends: `LangSmithSandbox` built-in, aur `langchain-daytona`, `langchain-modal`, `langchain-runloop`, `langchain-e2b`, `langchain-vercel-sandbox` jaise packages. Inse `execute` milta hai.
6. `CompositeBackend(default=..., routes={...})`: sabse lamba matching prefix jeet-ta hai, aur aage bhejne se pehle **prefix hata diya jaata hai**. Offload hue results aur history default backend me jaate hain.

```mermaid
flowchart LR
    AG["Agent: write_file /memories/prefs.md"] --> CB{"CompositeBackend: prefix match"}
    CB -->|"/memories/ route"| ST[("StoreBackend: key /prefs.md")]
    CB -->|"baaki sab paths"| SB[("StateBackend: is thread ki state")]
    ST --> X["Agle thread me bhi milega"]
    SB --> Y["Thread khatam, file khatam"]
    class CB hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* `/memories/prefs.md` store me `/prefs.md` key ke saath jaata hai (prefix hat gaya); baaki har path thread ki state me rehta hai.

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
        default=StateBackend(),                                   # scratch, sirf is thread tak
        routes={"/memories/": StoreBackend(
            namespace=lambda rt: ("memories", rt.context.user_id), # har user ka alag namespace
        )},
    ),
    context_schema=Ctx,
    store=InMemoryStore(),                                         # production me Postgres store
)

agent.invoke(
    {"messages": [{"role": "user", "content": "Mujhe jawab Hindi me chahiye."}]},
    context=Ctx(user_id="u42"),
)
```

**Code me kya ho raha hai:**
- `/memories/` ke neeche ki files store me jaati hain, baaki state me.
- `namespace` har run ke `context` se `user_id` leta hai, to har user ki memory alag hai.
- `StoreBackend` use kiya to `store` dena zaroori hai.

**Interview tip:** "Multi-user app me memory leak kaise rokoge?" Bolo: "`StoreBackend` ko namespace function do jo runtime context se user ya org ID le. Bina namespace ke store poore assistant ke liye shared hai, to ek user ki memory doosre ko dikh sakti hai."

**Common galti:**
- Store me file `/memories/AGENTS.md` key se seed karna. Prefix hat-ta hai, to key `/AGENTS.md` honi chahiye.
- Web server pe `FilesystemBackend` ya `LocalShellBackend` lagana. Agent server ki disk aur shell chhoo lega.

## ⭐ Subagents aur `task` tool

**Ek line me:** Main agent `task` tool se ek subagent ko kaam deta hai; subagent apne fresh context me kaam karta hai aur sirf ek final jawab lautata hai, to main agent ka context saaf rehta hai.

**Ye kyun chahiye:** "Teen competitors pe research karo" me har competitor ke 20 search results aate hain. Ye sab main context me aaye to woh bhar jaayega aur model bhatkega. Subagent sab padhke 10 line ka summary lautata hai. Isse **context isolation** kehte hain. Alag subagents ko alag sasta model, chhote tools aur focused prompt bhi de sakte ho.

**Aise socho:** Manager teen interns ko alag-alag company pe report banane bhejta hai. Interns din bhar padhte hain; manager ko sirf ek page milta hai har intern se.

```mermaid
flowchart TD
    M["Main agent: context chhota"] -->|"task: Zerodha pe research"| S1["Subagent 1: fresh context"]
    M -->|"task: Groww pe research"| S2["Subagent 2: fresh context"]
    S1 --> T1["20 search results padhe"]
    S2 --> T2["20 search results padhe"]
    T1 --> R1["10 line summary"]
    T2 --> R2["10 line summary"]
    R1 --> M
    R2 --> M
    class M hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* Bhaari padhai subagents ke context me hoti hai; main agent ko har subagent se sirf ek chhota jawab milta hai.

**Kaise kaam karta hai, step by step:**

1. Ek `general-purpose` subagent hamesha apne aap judta hai, jo main agent jaise tools rakhta hai.
2. Custom subagent teen shapes me aata hai:
   - **Dict (`SubAgent`):** `name`, `description`, `system_prompt`, optional `tools`, `model`, `middleware`, `interrupt_on`, `skills`, `permissions`, `response_format`.
   - **`CompiledSubAgent`:** `name`, `description`, aur `runnable` (koi bhi bana hua LangGraph ya `create_agent` graph).
   - **`AsyncSubAgent`:** `name`, `description`, `graph_id`, optional `url`. Ye kisi Agent Protocol server (jaise Agent Server) pe background me chalta hai.
3. Main agent `description` padhke chunta hai kise kaam dena hai, aur `task` tool call karta hai.
4. Subagent stateless hai: kaam karta hai, ek result lautata hai, khatam.
5. `tools` na do to subagent parent ke custom tools le leta hai. `tools` do to woh inherited custom tools ki jagah lete hain; built-in file tools phir bhi judte hain. Isolated subagent parent ka prompt, middleware aur skills nahi leta.
6. Kai `task` calls ek saath (parallel) chal sakte hain.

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
    "tools": [web_search],                       # parent ke custom tools ki jagah; file tools phir bhi
    "model": "anthropic:claude-haiku-5-5",       # padhne ke kaam ke liye sasta model
}

analyst = CompiledSubAgent(
    name="analyst",
    description="Answers questions using the analytics database.",
    runnable=create_agent(model="anthropic:claude-sonnet-5-5", tools=[run_sql], name="analyst"),
)

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    subagents=[researcher, analyst],             # general-purpose apne aap judta hai
)
```

**Async subagents:** lamba kaam (jaise 20 minute ki research) main agent ko rokta nahi. Main agent `start_async_task` se kaam shuru karta hai, `check_async_task` se status dekhta hai, aur `update_async_task` ya `cancel_async_task` se badal ya rok sakta hai. Inke liye Agent Protocol wala server chahiye.

**Interview tip:** "Subagents kab use karoge, kab nahi?" Bolo: "Jab sub-kaam ka kachra (search results, logs) main context me nahi chahiye, ya use alag model ya tools chahiye. Chhote kaam ke liye nahi, kyunki har subagent ek extra model loop hai: zyada latency aur tokens."

**Common galti:**
- Har chhote step ke liye subagent bana dena. Overhead badhta hai, faayda nahi.
- `description` vague rakhna. Main agent galat subagent chunega.

## Planning: `write_todos` ab opt-in

**Ek line me:** `write_todos` ek todo list tool hai (`pending`, `in_progress`, `completed`) jo agent ko apna plan context me rakhne deta hai; 0.7 se ye default nahi hai, `TodoListMiddleware` se jodo.

**Ye kyun chahiye:** Lambe task me agent beech me bhool sakta hai ki kya bacha hai. Todo list plan ko baar-baar context me laati hai. 0.7 me LangChain ne ise default se hataya taaki default prompt lean rahe: default turn ke input tokens 65% kam (5,395 se 1,895), aur unke apne eval suite pe quality me koi giravat nahi.

**Aise socho:** Sticky note pe "aaj ke kaam" likhna. Tool khud kaam nahi karta; bas yaad dilata hai.

**Kaise kaam karta hai, step by step:**

1. `TodoListMiddleware()` ko `middleware` me do.
2. Agent ko `write_todos` tool milta hai aur woh plan likhta hai.
3. Har step ke baad agent status update karta hai; list state me rehti hai.
4. Frontend list ko progress bar ki tarah dikha sakta hai.

```python
from langchain.agents.middleware import TodoListMiddleware
from deepagents import create_deep_agent

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    system_prompt="Plan with write_todos before starting multi-step work.",
    middleware=[TodoListMiddleware()],          # 0.7 se planning khud jodni padti hai
)
```

**Interview tip:** "Todo tool kuch karta hi nahi, to kyun?" Bolo: "Ye context engineering hai. Plan model ki nazar me rehta hai, aur UI ko progress dikhane ka data milta hai. Main ise lambe, multi-step tasks pe on karta hoon, jahan plan ka dikhna kaam aata hai."

**Common galti:**
- Purana tutorial follow karke sochna ki agent apne aap plan banayega. 0.7+ me middleware aur prompt dono do.

## ⭐ Context engineering: summarization aur offloading

**Ek line me:** Context `max_input_tokens` ke 85% tak bhare to Deep Agents purani history summarize karke sirf 10% recent rakhta hai, aur 20k tokens se bade tool outputs ko turant file me daal ke context me sirf chhota preview aur path rakhta hai.

**Ye kyun chahiye:** Lamba agent run ghanton tak chal sakta hai. Bina iske ya to model ki limit pe error aayega, ya bahut mehenga hoga, ya "lost in the middle" se quality giregi. Details [Memory & Context](05-memory-context.md) me hain.

**Aise socho:** Mahine bhar ki WhatsApp chat ka summary pin kar dena, aur 50 page ka PDF chat me paste karne ki jagah drive link dena.

**Kaise kaam karta hai, step by step:**

1. `SummarizationMiddleware` har model call se pehle token count dekhta hai.
2. Model profile se `max_input_tokens` pata ho to 85% pe trigger hota hai aur 10% recent rakhta hai.
3. Profile na mile to fallback: 170k tokens pe trigger, last 6 messages rakho.
4. Provider `ContextOverflowError` de to bhi summarize karke dobara try hota hai.
5. Koi tool output 20k tokens se bada ho to turant file me jaata hai (default backend me), aur message me chhota preview aur path rehta hai. Agent zarurat pe `read_file` karta hai. 20k se bade tool inputs (jaise `write_file` ka bada content) tabhi chhote kiye jaate hain jab context 85% paar kare.
6. Anthropic models pe prompt caching middleware hamesha laga hota hai, to stable prompt prefix sasta padta hai.

**Interview tip:** "Agent ka context bhar jaaye to?" Bolo: "Teen tareeke: bade tool results file me offload, subagents se kachra main context se bahar, aur limit ke paas history ka summary. Deep Agents teeno default me karta hai: 85% pe summary, 20k tokens se bade outputs turant offload."

**Common galti:**
- Summary ke baad exact purani detail ki ummeed karna. Jo cheez exact chahiye (IDs, decisions) use agent se file me likhwao.

## Memory aur skills

**Ek line me:** `memory` me diye `AGENTS.md` files har run me system prompt me load hoti hain; `skills` me diye folders ke sirf naam aur description dikhte hain, aur agent zarurat pe poora `SKILL.md` padhta hai.

**Ye kyun chahiye:** Team ke rules ("refund API ko kabhi seedha call mat karo") har baar prompt me copy karna mushkil hai. Memory file ek jagah rakhti hai, aur agent khud usme nayi seekh likh sakta hai. Skills bahut saare lambe instructions ko tab tak context se bahar rakhti hain jab tak kaam na pade (progressive disclosure).

**Aise socho:** `AGENTS.md` naye joiner ki "must read" doc hai, jo pehle din hi padhni hai. Skills office ki manuals ki shelf hai: index sabko dikhta hai, manual tab kholte ho jab woh kaam aaye.

**Kaise kaam karta hai, step by step:**

1. `memory=["/memories/AGENTS.md"]` do. `MemoryMiddleware` ye file backend se padhke prompt me jodta hai.
2. File `/memories/` route pe ho to woh store me hai aur threads ke paar bachti hai. Agent `edit_file` se usme nayi baatein jod sakta hai.
3. `skills=["/skills/"]` do. `SkillsMiddleware` har skill folder ka naam aur ek-line description prompt me daalta hai.
4. Kaam match kare to agent `read_file` se poora `SKILL.md` aur scripts padhta hai.
5. Skill format agentskills.io wala open `SKILL.md` standard hai, to Claude Code jaise tools ki skills bhi chal sakti hain.

**Interview tip:** "Memory vs skills?" Bolo: "Memory hamesha load hoti hai, isliye chhoti aur zaroori rakho. Skills on-demand hain: sirf index prompt me, poora content zarurat pe. Bahut saare procedures ke liye skills, team ke core rules ke liye memory."

**Common galti:**
- `AGENTS.md` me poori wiki daal dena. Har run ke tokens badhenge; lambi cheezein skills me rakho.

## ⭐ Human-in-the-loop aur permissions

**Ek line me:** `interrupt_on` me diye tools se pehle agent ruk jaata hai aur human approve, edit, reject ya respond karta hai; `permissions` file operations pe path ke hisaab se allow, deny ya interrupt rules lagata hai.

**Ye kyun chahiye:** Deep agents files likhte hain, Slack pe post karte hain, ya production commands chalate hain. Kuch actions ke liye human ka haan zaroori hai. Prompt me "pooch ke karna" likhna guarantee nahi; code me rok lagani hai. Details [Guardrails & Safety](08-guardrails.md) me.

**Aise socho:** Bank me ₹50,000 se upar ka withdrawal: cashier slip banata hai, par cash tabhi milta hai jab manager sign kare.

**Kaise kaam karta hai, step by step:**

1. `interrupt_on={"post_to_slack": True, "edit_file": {"allowed_decisions": ["approve", "reject"]}}` do. `True` matlab saare decisions allowed.
2. `checkpointer` zaroori hai, kyunki pause ke waqt state save honi chahiye.
3. Agent us tool ko call kare to `HumanInTheLoopMiddleware` run rok deta hai. Result me `__interrupt__` aata hai jisme `action_requests` hain.
4. Human decide karta hai. Tum same `thread_id` ke saath `Command(resume={"decisions": [...]})` bhejte ho.
5. Approve pe tool chalta hai; reject pe agent ko batate hain aur woh aage sochta hai.
6. `permissions` alag layer hai: jaise "`/secrets/` pe read deny", "`/prod/` pe write interrupt". Pehla matching rule jeet-ta hai.

```python
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command
from deepagents import create_deep_agent

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    checkpointer=MemorySaver(),                 # pause ke liye zaroori
    interrupt_on={
        "write_file": True,                     # approve, edit, reject, respond sab allowed
        "delete": {"allowed_decisions": ["approve", "reject"]},
    },
)
config = {"configurable": {"thread_id": "t-1"}}
result = agent.invoke({"messages": [{"role": "user", "content": "Purani reports delete karo."}]}, config=config)

if result.get("__interrupt__"):
    reqs = result["__interrupt__"][0].value["action_requests"]
    result = agent.invoke(
        Command(resume={"decisions": [{"type": "approve"} for _ in reqs]}),
        config=config,                          # same thread_id se resume
    )
```

**Interview tip:** "Agent ka risky action kaise rokoge?" Bolo: "Tool level pe `interrupt_on`, checkpointer ke saath, taaki run pause hoke same thread pe resume ho. Paths pe `permissions` rules. Aur asli limit backend API me bhi, kyunki permissions sandbox ke `execute` pe lagte hi nahi."

**Common galti:**
- Checkpointer ke bina `interrupt_on`, ya resume pe naya `thread_id`. Pause hua kaam kho jaata hai.
- Sochna ki `CompiledSubAgent` ya async subagent parent ka `interrupt_on` le lega. Nahi leta; unke andar alag lagao.

## Middleware stack aur customization

**Ek line me:** `create_deep_agent` ek fixed order me middleware jodta hai; tumhara `middleware` beech me lagta hai, aur same `.name` wala middleware built-in ki jagah le leta hai.

**Ye kyun chahiye:** Harness ke kisi hisse ka behaviour badalna ho (logging, caching, cost limit) to poora harness dobara nahi likhna chahiye. Middleware [LangChain](23-langchain.md) wala hi concept hai.

**Aise socho:** Airport security ki line: pehle ID check, phir tumhara custom check, phir scanner. Tum line me apna counter jod sakte ho, ya ek counter badal sakte ho.

**Kaise kaam karta hai, step by step:**

1. **Base:** `FilesystemMiddleware`, `SubAgentMiddleware` (sync subagents hon to), `SummarizationMiddleware`, `PatchToolCallsMiddleware`, `AsyncSubAgentMiddleware` (async subagents hon to).
2. **Tumhara `middleware`** yahan lagta hai.
3. **Tail:** `SkillsMiddleware`, Anthropic prompt caching (doosre models pe no-op), `MemoryMiddleware`, `HumanInTheLoopMiddleware` (`interrupt_on` ho to), aur kuch safety middleware.
4. `FilesystemMiddleware` aur `SubAgentMiddleware` hata nahi sakte. Built-in tools chhupane ke liye harness profile ka `excluded_tools` use hota hai.
5. Tumhara middleware ka `.name` kisi built-in se match kare to woh built-in ki jagah le leta hai (0.7 se).

```python
from langchain.agents.middleware import wrap_tool_call
from deepagents import create_deep_agent

@wrap_tool_call
def audit_tools(request, handler):
    print("tool:", request.tool_call["name"])   # audit log; yahan auth ya timing bhi
    return handler(request)

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    middleware=[audit_tools],                   # base stack aur tail ke beech lagta hai
)
```

**Interview tip:** "Deep Agents me cost limit kaise lagaoge?" Bolo: "LangChain ka `ModelCallLimitMiddleware` ya apna middleware `middleware` me do. Stack ke beech lagta hai, to har model aur tool call dekh sakta hai."

**Common galti:**
- Galti se built-in jaisa naam rakh dena aur built-in (jaise summarization) chupchaap hat jaana.

## ⭐ Ek poori chhoti app: Razorpay-style incident RCA agent

**Ek line me:** On-call RCA agent jo payments service ke logs ek sasti subagent se padhwata hai, recent deploys dekhta hai, `/rca/report.md` likhta hai, team ki memory `AGENTS.md` se leta hai, aur Slack post se pehle human approval maangta hai.

**Ye kyun chahiye:** Real deep agent apps ki shape yahi hai: ek main agent, ek ya do focused subagents, files me output, cross-thread memory, aur risky action pe approval.

**Aise socho:** Raat 12 baje UPI success rate gira. On-call engineer ek intern ko logs padhne bhejta hai, khud deploys dekhta hai, RCA doc likhta hai, aur team channel me post karne se pehle lead se ok leta hai.

```mermaid
flowchart LR
    U["On-call: UPI success rate gira"] --> M["Main agent: Sonnet"]
    M -->|"task"| LA["log-analyst subagent: Haiku"]
    LA --> SL["search_logs tool"]
    M --> GD["get_recent_deploys tool"]
    M --> WF["write_file /rca/report.md"]
    M --> MEM[("Store: /memories/AGENTS.md per team")]
    M --> PS{"post_incident_update: approval?"}
    PS -->|"approve"| SK["Slack post"]
    PS -->|"reject"| RV["Agent report sudhaarta hai"]
    class M,PS hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* Logs ka bhaari kaam sasti subagent me, report file me, team ki memory store me, aur Slack post human approval ke peeche.

**Kaise kaam karta hai, step by step:**

1. Tools plain functions ki tarah likho (block 1).
2. Subagent, backend, memory aur approval ke saath agent banao (block 2).
3. Same `thread_id` pe chalao aur approvals handle karo (block 3).
4. Store me team ki `AGENTS.md` pehle se `/AGENTS.md` key pe rakho (prefix strip hota hai).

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

Block 2: agent.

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
    team: str                                    # har team ki memory alag

log_analyst = {
    "name": "log-analyst",
    "description": "Reads error logs of one service and returns the pattern, first error time and count.",
    "system_prompt": "You analyse logs. Return at most 5 lines: pattern, first error time, count.",
    "tools": [search_logs],
    "model": "anthropic:claude-haiku-5-5",       # sasta model, sirf logs padhne hain
}

agent = create_deep_agent(
    model="anthropic:claude-sonnet-5-5",
    tools=[get_recent_deploys, post_incident_update],
    system_prompt=(
        "You are the on-call RCA assistant for payments. Delegate log reading to log-analyst. "
        "Write the RCA to /rca/report.md. Post to Slack only after the report is written."
    ),
    subagents=[log_analyst],
    memory=["/memories/AGENTS.md"],              # team ki purani seekh, har run me prompt me
    backend=CompositeBackend(
        default=StateBackend(),                  # report aur scratch, is incident thread tak
        routes={"/memories/": StoreBackend(namespace=lambda rt: ("rca", rt.context.team))},
    ),
    context_schema=Ctx,
    store=InMemoryStore(),                       # production me Postgres store
    checkpointer=MemorySaver(),                  # approval pause ke liye
    interrupt_on={"post_incident_update": True, "edit_file": True},
)
```

Block 3: run aur approvals.

```python
from langgraph.types import Command
from rca_agent.agent import agent, Ctx

config = {"configurable": {"thread_id": "inc-2291"}}
ctx = Ctx(team="payments")

result = agent.invoke(
    {"messages": [{"role": "user", "content": "UPI success rate 00:00 se gira hai. RCA karo."}]},
    config=config, context=ctx,
)

while result.get("__interrupt__"):              # jab tak approval baaki hai
    reqs = result["__interrupt__"][0].value["action_requests"]
    for r in reqs:
        print("approve?", r["name"], r["args"])
    result = agent.invoke(
        Command(resume={"decisions": [{"type": "approve"} for _ in reqs]}),
        config=config, context=ctx,
    )

print(result["messages"][-1].content)
```

**Code me kya ho raha hai:**
- Logs padhne ka bhaari kaam Haiku wale `log-analyst` me hai; main agent ko sirf 5 line milti hain.
- `/rca/report.md` state me hai: is incident thread tak. `/memories/AGENTS.md` store me hai, `("rca", "payments")` namespace me, to har incident me milti hai.
- `post_incident_update` aur `edit_file` se pehle run rukta hai. Same `thread_id` aur `context` se resume hota hai.
- Agent ke paas `execute` nahi hai, kyunki koi shell wala backend nahi diya. RCA ke liye shell ki zarurat nahi.

**Interview tip:** "Is agent ko production me kaise le jaoge?" Bolo: "Postgres checkpointer aur store, LangSmith tracing, Slack tool me idempotency key, team ke hisaab se namespace, aur Agent Server ya LangSmith Managed Agents pe deploy. Approval UI ke liye `__interrupt__` ko Slack button se jodunga."

**Common galti:**
- RCA ke liye bhi `LocalShellBackend` de dena "taaki agent khud check kare". Production host pe bina isolation shell khatarnak hai.

## ⭐ Andar kaise kaam karta hai: ek run, step by step

**Ek line me:** Har turn me middleware stack model call ko taiyaar karta hai (memory, skills, summary, caching), model tools maangta hai, file tools backend pe jaate hain, `task` subagent chalata hai, aur approval wale tool pe graph checkpoint karke ruk jaata hai.

**Ye kyun chahiye:** Ye flow samajh ke tum debug kar paoge "memory kyun nahi aayi?", "subagent ka output kahan gaya?" aur "approval ke baad state kyun kho gayi?".

**Aise socho:** Hospital me ek patient ka case: reception file nikaalti hai (memory), doctor tests specialists ko bhejta hai (subagents), reports file me lagti hain (backend), aur operation se pehle consent form sign hota hai (approval).

**Kaise kaam karta hai, step by step:**

1. App `invoke` karti hai, `thread_id` aur `context` ke saath. LangGraph checkpoint se thread ki purani state load karta hai.
2. `MemoryMiddleware` `/memories/AGENTS.md` padhta hai. `CompositeBackend` prefix hata ke store me `("rca", "payments")` namespace ki `/AGENTS.md` key dhoondta hai. Content system prompt me judta hai.
3. Model ko prompt aur tools milte hain: file tools, `task`, aur tumhare do tools. `execute` aur `write_todos` nahi, kyunki shell wala backend aur `TodoListMiddleware` nahi diye.
4. Model ek saath do calls maangta hai: `get_recent_deploys` aur `task` (log-analyst ke liye).
5. `SubAgentMiddleware` log-analyst ko fresh context me chalata hai: sirf task description, apna prompt, `search_logs` plus built-in file tools, Haiku model. Uska final jawab main agent ko ek tool message ki tarah milta hai.
6. Model `write_file("/rca/report.md", ...)` call karta hai. Path `/memories/` nahi hai, to `StateBackend` me jaata hai aur checkpoint ke saath save hota hai.
7. Model `post_incident_update` maangta hai. `HumanInTheLoopMiddleware` graph rokta hai; state checkpoint hoti hai; app ko `__interrupt__` milta hai.
8. Human approve karta hai. App same `thread_id` pe `Command(resume=...)` bhejti hai. Tool chalta hai, model final jawab likhta hai.
9. Run lamba hota to context 85% bharne pe `SummarizationMiddleware` purani history ka summary banata. Aur koi tool output 20k tokens se bada hota to turant file me offload hota, chhote preview ke saath.

**Interview tip:** "Approval ke baad agent shuru se kyun chalne laga?" Bolo: "Resume pe `thread_id` badal gaya hoga ya checkpointer in-memory tha aur process restart hua. Same `thread_id` aur durable checkpointer, jaise Postgres, chahiye."

**Common galti:**
- Subagent ke beech ke messages main agent ki history me dhoondna. Wahan sirf uska final jawab aata hai; poora trace LangSmith me dekho.

## Ecosystem: CLI, deploy aur UI

**Ek line me:** Deep Agents ke aas-paas ek terminal coding agent (Deep Agents Code, `dcode`), LangSmith pe deploy ke raaste (Agent Server, Managed Agents), editor integration, aur sandbox packages hain.

**Ye kyun chahiye:** Interview me "isko ship kaise karoge" aur "ready-made CLI kya hai" poochha jaata hai. Naam bhi 2026 me badle, to purane naam pe atakna mat.

**Aise socho:** Ek engine (library), uske upar bani gaadi (`dcode`), aur showroom aur service center (LangSmith).

**Kaise kaam karta hai, step by step:**

1. **Deep Agents Code** (`deepagents-code`, binary `dcode`): Claude Code jaisa terminal coding agent. Pehle iska naam `deepagents-cli` tha. Slash commands `/remember`, `/skill:<name>`, `/offload` (alias `/compact`), `/goal`, `/rubric`, `/threads`, `/mcp`, `/trace`. Flags: `-n` (non-interactive), `--sandbox`, `--max-turns`. Memory `~/.deepagents/<agent>/AGENTS.md` aur project ki `.deepagents/AGENTS.md` me.
2. **Agent Server (self-host ya LangSmith Deployment):** `langgraph.json` me graph do. Store aur checkpointer mat do; platform apna durable checkpointer aur store deta hai. Isliye upar wale `rca_agent/agent.py` ka deploy version `checkpointer=MemorySaver()` aur `store=InMemoryStore()` hata ke banta hai. Async subagents ke liye Agent Protocol server chahiye, jaise yahi.
3. **LangSmith Managed Agents:** August 2026 se public beta. `define_deep_agent` se agent define karo, `mda deploy` se ship. Purana `deepagents-cli` package naam baad me is deploy tooling ke liye use hua, ab deprecated hai.
4. **Editor:** `deepagents-acp` Agent Client Protocol se editors me agent chalata hai.
5. **Archived:** `deep-agents-ui` (June 2026) aur `open_deep_research` (August 2026) repos archived hain. Naye projects inpe mat banao.
6. **Isi pe bane products:** LangSmith Fleet (pehle Agent Builder) aur OpenSWE.

```bash
pip install deepagents-code
dcode                       # current repo me interactive coding agent
```

```json
{
  "dependencies": ["."],
  "graphs": {"agent": "./rca_agent/agent.py:agent"},
  "env": ".env"
}
```

**Interview tip:** "Deep agent ko production me kahan chalaoge?" Bolo: "Agent Server pe, self-hosted ya LangSmith Deployment, jahan durable checkpoints, store, streaming aur async subagents milte hain. Kam ops chahiye to LangSmith Managed Agents. Shell chahiye to `execute` sirf managed sandbox me."

**Common galti:**
- 2025 ke tutorials se `deepagents-cli` install karna aur sochna ki wahi coding agent hai. Ab coding agent `deepagents-code` (`dcode`) hai.

## Production concerns

**Ek line me:** Production me chaar cheezein dekho: har user ki memory alag, shell sirf sandbox me, sandbox aur tokens ka kharcha, aur 0.x upgrades.

**Ye kyun chahiye:** Demo aur production ka farak yahin hai. Ye galtiyan data leak, bada bill ya tooti upgrade banti hain.

**Aise socho:** Ek naya ghar: taale (isolation), bijli ka bill (cost), aur renovation ke rules (upgrades).

**Kaise kaam karta hai, step by step:**

1. **Multi-tenancy:** `StoreBackend` ko hamesha user ya org wala namespace do. Bina iske store poore assistant ke saare users me shared hai.
2. **Security model:** Deep Agents "trust the LLM" model pe chalta hai: agent jo tools hain sab chala sakta hai. Isliye limits tools aur backend me lagao, prompt me nahi.
3. **Shell:** `execute` sirf sandbox backend se do. `permissions` rules sandbox ke `execute` pe lagte hi nahi; command ke andar `rm` ya `curl` ko file rules nahi rokte. Isiliye 0.7.56 me sandbox wale backend pe path `permissions` do to agent banate hi `NotImplementedError` aata hai; sandbox default wale `CompositeBackend` me rules sirf non-sandbox routes (jaise `/memories/**`) pe lagte hain.
4. **Cost:** sandbox band hone tak paisa lagta hai, to lifecycle sambhalo. Har subagent extra model loop hai. Jo tool schemas use nahi hote woh bhi har turn bhejte hain.
5. **Upgrades:** 1.0 se pehle kai minor versions me breaking changes aaye (jaise 0.7 me purane shims hate). 0.6 ke DeltaChannel checkpoints persist hone ke baad rollback nahi hote. Version pin karo aur staging pe test karo.
6. **Observability:** LangSmith traces me har subagent aur tool call dikhta hai. Evals ke liye trajectory aur final output dono score karo ([Evals for Agents](09-agent-evals.md)).

**Interview tip:** "Deep agent ko enterprise me deploy karne se pehle kya check karoge?" Bolo: "Per-tenant store namespace, sandbox me shell, approvals aur API-level limits, durable checkpointer, LangSmith tracing, aur cost caps. Aur version pin, kyunki library abhi 0.x hai."

**Common galti:**
- `permissions` ko shell ka security maan lena. Shell ke liye sandbox hi boundary hai.

## ⭐ Kab use karo, aur comparison

**Ek line me:** Deep Agents tab chuno jab task lamba aur multi-step hai, model-neutral rehna hai, aur LangGraph ki durability aur LangSmith chahiye; Claude-only harness chahiye to Claude Agent SDK, Google Cloud pe ADK ya Antigravity, OpenAI-centric ho to OpenAI Agents SDK.

**Ye kyun chahiye:** "Deep Agents kyun, X kyun nahi?" 2026 ka standard sawal hai. Har harness ka trade-off alag hai.

**Aise socho:** Gaadi kharidna: ready SUV (Claude Agent SDK, Antigravity), customizable SUV (Deep Agents), ya parts se khud banao (ADK, `create_agent`).

```mermaid
flowchart TD
    Q1{"Task lamba aur multi-step: research, coding, RCA?"} -->|"nahi"| CA["create_agent ya simple workflow"]
    Q1 -->|"haan"| Q2{"Sirf Claude, aur Claude Code jaisa harness?"}
    Q2 -->|"haan"| CS["Claude Agent SDK"]
    Q2 -->|"nahi"| Q3{"Google Cloud aur Gemini pe?"}
    Q3 -->|"haan"| GA["Google ADK ya Antigravity"]
    Q3 -->|"nahi"| Q4{"OpenAI-centric app?"}
    Q4 -->|"haan"| OA["OpenAI Agents SDK"]
    Q4 -->|"nahi, model-neutral"| DA["Deep Agents"]
    class DA hot
    classDef hot fill:#111,color:#fff
```

*Diagram:* Pehle dekho task sach me lamba hai ya nahi; phir model aur platform ki zarurat se harness chuno.

**Kaise kaam karta hai, step by step:**

1. Deep Agents use karo jab: lamba task, model badalne ki azaadi, LangGraph checkpoints aur interrupts, LangSmith tracing aur deploy, aur pluggable backends ya sandboxes chahiye.
2. `create_agent` use karo jab: chhota, clear task hai aur harness ka overhead nahi chahiye.
3. Neeche ke axes pe compare karo.

| | Deep Agents | Claude Agent SDK | Google ADK 2.17 | Antigravity (Google) | OpenAI Agents SDK |
|---|---|---|---|---|---|
| Kya hai | `create_agent` pe opinionated harness | Claude Code ka harness, library me | framework jisse harness khud banao | Google ka agent harness | agents, handoffs, guardrails |
| Planning | `write_todos` opt-in | `plan` permission mode | planners (thinking ya ReAct) | built-in | khud banao |
| Files | virtual FS, pluggable backends | asli files aur shell | `EnvironmentToolset`, artifacts | workspace file tools | sandbox agents |
| Subagents | `task`, async subagents | subagents | task-mode sub-agents, `AgentTool` | `invoke_subagent`; Managed me abhi nahi | handoffs, agents as tools |
| Approval | `interrupt_on`, permissions | permission modes, hooks | `require_confirmation` | allow, deny, ask policies | HITL, guardrails |
| Models | koi bhi LangChain model | sirf Claude | Gemini-first, LiteLLM se baaki | sirf Gemini (local Gemma) | OpenAI-first, adapters |
| Hosting | Agent Server, Managed Agents | khud host karo; hosted: Claude Managed Agents (beta) | Cloud Run, GKE, Agent Runtime | apna infra; Managed Agents preview | khud host karo |
| Status (Dec 2026) | 0.7.x | 0.2.x | 2.17 | SDK alpha, Managed preview | 0.30 |

Google side ki details [Google ADK](28-google-adk.md) pe, Claude ki [Claude Agent SDK](29-claude-agent-sdk.md) pe, OpenAI ki [OpenAI Agents SDK](27-openai-agents-sdk.md) pe, aur poora 2026 landscape [AI Stack in 2026](34-ai-stack-2026.md) pe hai.

**Interview tip:** "Deep Agents vs Claude Agent SDK?" Bolo: "Dono Claude Code se inspired harness hain. Claude Agent SDK Claude-only hai; LangChain ki comparison page ke hisaab se woh aam taur pe sandbox ke andar chalta hai aur server tum host karte ho. Anthropic ka hosted option Claude Managed Agents hai (April 2026 se public beta). Deep Agents model-neutral hai, sandbox ko tool ki tarah bhi use kar sakta hai, aur LangGraph checkpoints, Agent Server aur multi-tenancy deta hai. Claude pe hi rehna hai aur Claude Code jaisa behaviour chahiye to Claude SDK; provider badalne ki azaadi chahiye to Deep Agents."

**Common galti:**
- LangChain ke benchmark ("Claude Code aur Codex ke barabar, aksar sasta") ko neutral sach maan lena. Ye vendor ka apna benchmark hai; apne task pe eval karo.

## Real projects ki common galtiyan

**Ek line me:** Zyada tar Deep Agents bugs purane tutorials, galat memory keys, bina checkpointer approvals, aur subagent inheritance ki galat samajh se aate hain.

**Ye kyun chahiye:** Ye code review aur "kya galat hua" interview sawalon me aate hain.

**Aise socho:** Same sadak ke same gaddhe. Pata ho to bach jaate ho.

**Kaise kaam karta hai, step by step:**

1. **Agent plan nahi banata:** 0.7+ me `write_todos` default nahi aur default prompt khaali hai. Fix: `TodoListMiddleware` aur apna `system_prompt`.
2. **Memory nahi milti:** store me key `/memories/AGENTS.md` rakhi. Fix: `CompositeBackend` prefix hata-ta hai, to `/AGENTS.md` rakho.
3. **Approval ke baad kaam kho gaya:** checkpointer nahi tha ya `thread_id` badla. Fix: durable checkpointer, same `thread_id`.
4. **Approval bypass:** `CompiledSubAgent` ya async subagent ke andar ka tool bina approval chala. Fix: unke andar alag `interrupt_on`.
5. **`InvalidUpdateError`:** parallel `task` calls ne same custom state field likha. Fix: us field pe reducer lagao.
6. **Ek user ki memory doosre ko:** `StoreBackend` bina namespace function. Fix: `namespace=lambda rt: ("memories", rt.context.user_id)`.
7. **Bill bada:** chhote kaam pe bhi subagents, ya sandbox chalu chhod diya. Fix: subagents sirf bhaari kaam pe, sandbox lifecycle.
8. **Upgrade pe toota:** 0.x minor me breaking change. Fix: pin version, changelog padho, staging me test.

**Interview tip:** "Tumhara deep agent approval ke baad bhi Slack pe do baar post kar gaya. Debug kaise?" Bolo: "LangSmith trace me dekho tool do baar chala ya nahi: resume pe naya thread, retry, ya subagent ke paas bhi same tool bina approval. Fix: same `thread_id`, tool sirf main agent ko, aur Slack tool me idempotency key."

**Common galti:**
- Har bug ko prompt ki galti samajhna. Zyada tar fix config ya backend me hai.

## Interview ke sawal

**Q: Deep agent aur shallow agent me kya farak hai?**
A: Loop same hai; harness alag. Deep agent notes files me rakhta hai, bhaari kaam subagents ko deta hai jo sirf final jawab lautate hain, aur context bharne pe summarize karta hai. Isse 50+ steps ke task me bhi focus bana rehta hai.

**Q: Deep Agents, `create_agent` aur LangGraph ka rishta?**
A: LangGraph runtime hai (state, checkpoints, interrupts). `create_agent` us pe minimal agent loop hai. Deep Agents `create_agent` ke upar opinionated harness hai jo file tools, subagents, summarization aur approvals ka middleware stack jodta hai.

**Q: 0.7 me kya badla?**
A: `write_todos` planning opt-in ho gaya, default system prompt khaali hua (default input tokens lagbhag 65% kam), naya `delete` tool aaya, `write_file` overwrite karta hai, file backends default `virtual_mode=True`, aur same naam ka custom middleware built-in ko replace karta hai.

**Q: Virtual file system kyun, aur files kahan jaati hain?**
A: Agent ka scratchpad: bade outputs, drafts aur plan context se bahar rehte hain aur subagents share karte hain. Backend decide karta hai: `StateBackend` (thread tak), `StoreBackend` (threads ke paar), `FilesystemBackend` (disk), ya sandbox. `CompositeBackend` path se route karta hai.

**Q: `CompositeBackend` me `/memories/` route kaise kaam karta hai?**
A: Sabse lamba matching prefix jeet-ta hai aur aage bhejne se pehle prefix hat jaata hai. `/memories/prefs.md` store me `/prefs.md` key pe jaata hai. Baaki paths default backend me.

**Q: Subagents context ko kaise bachate hain?**
A: Subagent fresh context me chalta hai, sirf task description ke saath. Woh 20 search results padh ke ek chhota jawab lautata hai, to main agent ke context me sirf woh jawab aata hai. Ise context isolation kehte hain.

**Q: Sync vs async subagent?**
A: Sync subagent (`task` tool) ka jawab aane tak main agent rukta hai. Async subagent Agent Protocol server (jaise Agent Server) pe background me chalta hai; main agent `start_async_task` se shuru karke `check_async_task` se dekhta hai aur beech me doosra kaam karta hai.

**Q: Context window bharne pe kya hota hai?**
A: 85% pe `SummarizationMiddleware` purani history summarize karke 10% recent rakhta hai. 20k tokens se bade tool outputs turant file me offload hote hain (preview ke saath); bade tool inputs 85% ke baad chhote kiye jaate hain. Provider overflow error de to bhi summary banti hai.

**Q: Approval flow ke liye kya chahiye?**
A: `interrupt_on` me tool, ek checkpointer, aur resume pe same `thread_id` ke saath `Command(resume={"decisions": [...]})`. Decisions approve, edit, reject ya respond ho sakte hain.

**Q: Agent ka likha code safely kaise chalaoge?**
A: Sandbox backend (Daytona, Modal, E2B, Runloop, Vercel ya LangSmith sandbox) se `execute` do. Web server pe `LocalShellBackend` kabhi nahi. Yaad rakho ki file `permissions` sandbox ke `execute` pe nahi lagte.

**Q: Deep Agents vs Google ADK? Google ka alternative kya hai?**
A: ADK framework hai jisse tum deep agent khud jodte ho: planners, task-mode sub-agents, `EnvironmentToolset`, artifacts, compaction. Ready harness chahiye to Google ka Antigravity SDK (alpha) ya Gemini API ke Managed Agents (preview, sirf Gemini, subagents abhi nahi). Deep Agents model-neutral ready harness hai.

**Q: Deep agent ka cost kaise control karoge?**
A: Subagents me sasta model, subagents sirf bhaari kaam pe, unused tools hatao, stable prompt prefix taaki caching chale, model aur tool call limit middleware, aur sandbox lifecycle.

## Aage padho

- [LangChain](23-langchain.md)
- [LangGraph Core](02-langgraph-core.md)
- [Google ADK](28-google-adk.md)
- [Claude Agent SDK](29-claude-agent-sdk.md)
- [AI Stack in 2026](34-ai-stack-2026.md)
- [Memory & Context](05-memory-context.md)

## Checklist

- [ ] Deep agent ke 2025 wale chaar hisse aur 0.7 me kya badla, bata sakta hoon.
- [ ] `create_deep_agent` ke main parameters aur unka kaam samjha sakta hoon.
- [ ] Built-in file tools aur virtual file system kyun hai, samjha sakta hoon.
- [ ] State, Store, Filesystem aur Composite backends ka farak aur `/memories/` routing samjha sakta hoon.
- [ ] Subagents ka context isolation aur sync vs async subagent bata sakta hoon.
- [ ] Summarization (85%) aur 20k-token offloading kab hota hai, bata sakta hoon.
- [ ] `interrupt_on` se approval flow likh sakta hoon, checkpointer aur `thread_id` samet.
- [ ] Multi-tenant memory, sandbox security aur cost ke production pitfalls bata sakta hoon.
- [ ] Deep Agents ko Claude Agent SDK, Google ADK aur OpenAI Agents SDK se compare karke bata sakta hoon kab kaunsa.
