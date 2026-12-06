---
title: Design Google Docs (Collaborative Editing)
order: 19
tier: 2
time: 20
patterns: [Real-time sync, OT vs CRDT, Single owner per document, Event log + snapshot]
topics: [08-real-time-communication, 04-sharding-consistent-hashing, 07-message-queues-kafka, 05-caching, 06-cap-consistency]
askedAt: [Google, Microsoft, Atlassian, Notion, Zoho]
---

# Design Google Docs (Collaborative Editing)

**Ek line me:** kai log ek document ek saath edit karein, har keystroke ~100ms me sabko pahunche, aur concurrent edits kisi bhi order me aayein, **end me sabke paas bilkul same document** ho. Poora interview do waadon pe tika hai: **edits ek state pe converge karein, aur acknowledged edit kabhi lose na ho.**

**Interviewer asal me kya dekhta hai:** kya tum concurrent-edit conflict resolution (OT vs CRDT) pe soch sakte ho, ek doc ke saare editors ko ek jagah route kar sakte ho taaki ordering simple ho, aur saalon ki edit history sasti store kar sakte ho — phir hard failure, ek server crash, bina doc diverge kiye sambhal sakte ho.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Google Docs" bahut bada hai — Sheets, Slides, comments, offline, aur bhi — isliye pehle kuch min me ise core tak chhota karo: real-time concurrent text editing. Neeche har jawab architecture badalta hai, isliye draw karne se pehle poochho:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Sirf text docs? Sheets/Slides?" | Sirf rich text | Ek data model: characters + formatting |
| "Ek doc pe max kitne editors?" | ~100 editors, 1000 viewers | Ek doc ek server pe fit |
| "Edits kitni jaldi dikhein?" | < 200ms | WebSocket, polling nahi |
| "Offline editing?" | Haan, basic | Client pending ops queue + reconnect pe rebase |
| "Version history, cursors/presence?" | Haan | Op log + snapshots, presence alag ephemeral channel |

> **Bolo:** "Focus real-time concurrent editing pe: changes jaldi dikhein, sab ek state pe converge karein. Saath me presence, history, permissions."

## Step 2: Requirements

**Functional**
1. Doc create, open, edit, share (owner / editor / viewer)
2. Ek doc ko ek saath edit karna, changes live dikhna
3. Doosron ke cursors aur "kaun online hai"
4. Version history dekhna aur purana version restore karna

**Out of scope:** comments, suggestions mode, PDF export, Sheets/Slides.

**Non-functional — priority order me.** Ye order har aage ke choice ko justify karta hai, isliye soch-samajh ke bolo:
1. **Convergence sabse upar.** Sab clients byte-for-byte same honi chahiye. Ek collaborative editor jahan do log alag text dekhein wo bas tootha hua hai — isiliye conflict resolution (OT/CRDT) design ka dil hai, latency nahi.
2. **Durability.** Jaise hi edit acknowledge hui, wo kabhi lose nahi (0 acked-op loss). Ye hum op ko ack *se pehle* log me likh ke paate hain — to crash bhi acked keystroke nigal nahi sakta.
3. **Latency.** p99 edit propagation < 200ms in-region, doc open p99 < 1s. ~200ms se neeche saath type karna live lagta hai; isiliye WebSockets, polling nahi.
4. **Availability.** 99.9% doc open, aur owning server mare to failover < 5s me. Hum isko jaan-boojh ke convergence ke *neeche* rakhte hain: failover me doc diverge hone dene se achha edits kuch second rok dein.
5. **Scale.** 100M DAU, ~10M concurrent WebSockets, par ek doc pe sirf ≤ 100 editors + 1000 viewers — ek fact jo poori sharding strategy banata hai.

**CAP choice:** document edits ke liye hum **consistency** chunte hain — ek owner har op ko order deta hai; partition me purane owner ke writes reject hote hain, to edits rukte hain par doc diverge kabhi nahi. Presence aur offline local edits ke liye **availability** — wo eventual hain aur thodi staleness chalegi.

## Step 3: Estimation — sirf woh numbers jo design badlein

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Connection count ek fleet force karta hai, ek box nahi.** 100M DAU, peak ~10M docs open → **~10M concurrent WebSockets** open rehte hain. ~50K long-lived connections per server pe wo **~200+ WebSocket servers** hain — to turant ek routing tier chahiye jo kisi doc ke har editor ko *usi* server pe bheje.
- **Total ops bahut, par per-doc load chhota — aur yahi key insight hai.** Ek active editor ~2–5 ops/sec; 10M editors = **~20–50M ops/sec** total, jise koi ek DB nahi sambhalta. Par koi bhi ek doc sirf kuch hundred ops/sec dekhta hai. To natural unit of sharding **document** hi hai: ek doc ka poora traffic ek server pe, jise wo memory me bina cross-server coordination ke order kar le.
- **Log bina rukke badhta hai, isliye snapshots chahiye.** Op ~100 bytes; busy doc ka op log mahine me megabytes. Har open pe poora log replay load ko slow banata hai aur hamesha slow hi karta rehta — isliye periodic **snapshots** lo aur sirf last snapshot ke baad wale ops replay karo.

> **Bolo:** "Total ops bahut par per-doc load chhota, isliye document mera unit of sharding hai — ek doc ka traffic ek owner server pe, memory me order."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Document | doc_id, title, owner_id, latest_snapshot_version, created_at |
| Operation | doc_id, version (monotonic), user_id, op (insert/delete/format at position), timestamp |
| Snapshot | doc_id, version, full content (blob) |
| Permission | doc_id, user_id, role (OWNER/EDITOR/VIEWER) |
| Presence (ephemeral) | doc_id, user_id, cursor position, color |

```mermaid
erDiagram
  DOCUMENT ||--o{ OPERATION : has
  DOCUMENT ||--o{ SNAPSHOT : has
  DOCUMENT ||--o{ PERMISSION : grants
  DOCUMENT ||--o{ PRESENCE : tracks
```

## Step 5: APIs

```http
POST /docs                               → {docId}
GET  /docs/{docId}                        → {snapshot, version}
GET  /docs/{docId}/history?before=v500    → list of versions
POST /docs/{docId}/restore {version}      → new version
POST /docs/{docId}/share {userId, role}

WS   /docs/{docId}/live
  client → server: {type: "op", baseVersion: 120, op: {insert "a" at 15}}
  server → client: {type: "ack", version: 121}
  server → client: {type: "op", version: 122, op: {...}, userId}
  client ↔ server: {type: "cursor", pos: 40}
```

> **Bolo:** "Har op ke saath client `baseVersion` bhejta hai. Isse server jaanta hai beech ke kaunse ops miss hue aur kis ke against transform karna hai."

## Step 6: High-level design

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har requirement se use todo.

**v1 — strawman.** Ek Doc Service har editor ka WebSocket rakhta hai, har op ek Postgres `operations` table me append karta hai, aur baaki ko broadcast karta hai. Ek chhote doc ke liye ye sach me functional requirements pura karta hai, aur ye bolna plus point hai. Ab ise ek-ek number se todo:

1. **10M WebSockets ek server pe nahi aate.** → ~200 WebSocket servers ke aage ek **WS Router** lagao aur `doc_id` se route karo taaki ek doc ke saare editors **same** server pe aayein — yahi ek single owner ko bina distributed consensus ops order karne deta hai.
2. **Par "same server" ko ek stable, fail-overable mapping chahiye.** Static config server mare to doc move nahi kar sakta. → Ring membership aur per-doc **owner lease/epoch** **ZooKeeper/etcd** me rakho, taaki "ek doc = ek owner" crash me bhi bacha rahe.
3. **20–50M ops/sec ek Postgres ke liye bahut hai.** → Op log **Cassandra** me append karo, `doc_id` partition + `version` clustering key — linear write scaling, koi manual sharding nahi.
4. **Har open pe mahine-bhar ka log replay slow hai.** → Owner har 500 ops pe ek **S3 snapshot** likhta hai, to loading "latest snapshot + kuch ops" hai, poori history nahi.

Isi reasoning se ye architecture banta hai:

```mermaid
flowchart LR
  C["Browser editor"] --> LB["Load Balancer"]
  LB --> API["Doc API Service"]
  LB --> R["WS Router"]
  R -- "hash of doc_id" --> DS["Document Server - owner of doc"]
  R --> ZK[("Ring membership - ZooKeeper")]
  DS --> OL[("Op log - Cassandra")]
  DS -- "snapshot every 500 ops" --> S3[("Snapshots - S3")]
  API --> MD[("Postgres - docs + permissions")]
  API --> S3
  DS -- "snapshot_version" --> MD
  API -- "permission change RPC" --> DS
```

Requirements se map: FR1 (create/share) → Doc API + Postgres; FR2 (live co-edit) → WS Router + Document Server + Cassandra; FR3 (cursors/presence) → Document Server memory; FR4 (history/restore) → S3 snapshots + Cassandra op log.

**Ek request ko diagram me chalao:**
1. **Open / load (read).** Browser → LB → Doc API. API Postgres me permission check karta hai, latest S3 snapshot + Cassandra se uske baad wale kuch ops leke client ko bhejta hai — to bada doc bhi ek snapshot read + chhoti tail me khulta hai.
2. **Connect.** WebSocket LB → WS Router → `hash(doc_id)` se us doc ke Document Server (uske single owner) pe. Editor presence usi owner ki memory me judta hai — alag presence store nahi, kyunki har editor already isi ek server pe hai.
3. **Edit (write).** Client op apne `baseVersion` ke saath bhejta hai. Owner use order karta hai, OT transform karta hai un ops ke against jo client ne nahi dekhe, naya monotonic `version` deta hai, Cassandra op log me append karta hai, aur *phir* ack + broadcast karta hai. Ack se pehle append hi acked edit ko lose hona impossible banata hai.
4. **Snapshot (background).** Har 500 ops pe owner — jiske paas already pura doc memory me hai — current state async S3 me likhta hai aur Postgres me `snapshot_version` badhata hai, agle open ka replay chhota rakhta hai.
5. **Permission change.** Doc API Postgres update karta hai aur owner ko RPC karta hai taaki live editors turant downgrade/upgrade ho; miss hua RPC 60s cache TTL se pakda jaata hai.

**Kya kahan rehta hai, aur kyun:**
- **WS Router** — consistent hashing `doc_id` → ek Document Server map karta hai taaki saare editors ek server share karein. Round-robin cross-server pub/sub + distributed ordering force karta — bilkul wahi complexity jo hum bacha rahe hain.
- **Document Server (owner)** — doc ka single orderer: version deta, OT transform, broadcast, aur live state **aur presence** memory me rakhta hai. Ek owner hi concurrent editing ko ek simple sequential problem bana deta hai.
- **ZooKeeper/etcd** — ring membership + owner lease/epoch jo "ek doc = ek owner" ko crash me bhi sach rakhta hai; static config failover nahi kar sakta.
- **Cassandra op log** — source of truth: har op append-only, `doc_id` partition, `version` clustering key. Ye **20–50M appends/sec** absorb karta hai; Postgres yahan matlab endless manual sharding.
- **S3 snapshots** — periodic full-state snapshots taaki poora log kabhi replay na karna pade. Owner khud likhta hai (state already memory me), isliye **Kafka nahi** — ek producer, ek consumer, replay ki zaroorat nahi.
- **Postgres** — doc metadata, permissions, `snapshot_version`: chhota, relational, strongly consistent config jaha joins aur constraints maayne rakhte hain.

## Step 7: Main flow: do log ek saath type karte hain

```mermaid
sequenceDiagram
  participant A as Alice
  participant B as Bob
  participant DS as Document Server
  participant L as Op Log
  A->>DS: op insert X at 5, baseVersion 10
  B->>DS: op delete at 2, baseVersion 10
  DS->>DS: Alice op becomes v11
  DS->>L: append v11
  DS-->>A: ack v11
  DS-->>B: op v11 from Alice
  DS->>DS: transform Bob op against v11
  DS->>L: append v12
  DS-->>B: ack v12
  DS-->>A: op v12 from Bob, transformed
```

Client bhi incoming ops pe same transform karta hai.

## Step 8: Data model & DB choice

Pehle access patterns likho aur har ek se sahi store niklega. Op log append-only writes ka firehose hai jo per-doc range se read hota hai; metadata chhota relational config hai; snapshots bade immutable blobs hain.

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Op log | ~20–50M append-only writes/sec, `doc_id` + `version >` range se read | **Cassandra** (PK `doc_id`, CK `version`) | linear write scaling, partition+clustering key se exact range read, koi join nahi |
| Doc metadata, permissions | chhota, relational, open pe read, consistency maayne rakhti | **Postgres** | joins (doc + permissions), constraints, share check pe strong read |
| Snapshots | bade immutable blobs, har 500 ops pe likhe, per open ek baar read | **S3** | sasta durable object storage; multi-MB blobs kisi DB me nahi |

```sql
-- Cassandra
operations(doc_id, version, user_id, op_blob, ts, PRIMARY KEY (doc_id, version))

-- Postgres
documents(doc_id PK, title, owner_id, snapshot_version, snapshot_url, updated_at)
permissions(doc_id, user_id, role, PRIMARY KEY (doc_id, user_id))
```

Doc load phir sirf itna: S3 se latest snapshot + Cassandra se `WHERE doc_id = ? AND version > snapshot_version` → sirf kuch hundred ops replay, poori history kabhi nahi.

**Sab kuch ek database me kyun nahi?** Akela op log hi karoron appends/sec hai — use Postgres pe daalo to kuch hafton me sharding aur write amplification se ladoge, us data ke liye jise sirf per-doc range read chahiye, joins nahi. Cassandra wo linear write scaling aur range read muft deta hai. Par Cassandra open pe permission check ka bura ghar hai (real joins nahi, kamzor multi-row transactions), isliye chhota relational metadata Postgres pe rehta hai jaha uski guarantees kaam aati hain. Aur multi-megabyte snapshots dono me se kisi me nahi — S3 per byte ek order sasta hai. Teen stores, har ek ek access shape se match.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 OT vs CRDT: conflict kaise resolve karoge?
**NFR: convergence.**

Problem: doc "CAT". Alice position 0 pe "S" daale ("SCAT"), Bob ek saath position 2 ("T") delete kare. As-is apply → "SCT" (galat). Sahi: "SCA".
- **OT (Operational Transformation):** server order kare, late op ko pehle ke ops ke against shift kare: "delete at 2" → "delete at 3". Idea: **position adjust karo**.
- **CRDT:** har char ka unique ID (`userId + counter`), position ID se, index se nahi. Kisi bhi order me merge → same result, central server nahi.

**OT chunte hain:** central owner ordering deta hai, data chhota (text + ops). CRDT → per-char metadata + tombstones, memory 2–10x.

> **Bolo:** "Google Docs OT + central server use karta hai. Central server se OT ka hard part simple ho jaata hai: sirf client-server transform chahiye."

**Trade-off:** OT light par central server pe depend. Heavy P2P/offline-first (Figma, Notion jaise kuch cases) → CRDT.

### 9.2 Document server ownership aur failover
**NFR: durability (acked op lose nahi) + failover < 5s.**

- Owner (`hash(doc_id)`, ring ZooKeeper/etcd me) memory me doc state + version rakhta hai.
- Server down → naya owner snapshot + op log se rebuild (kuch hundred ms); clients un-acked ops `baseVersion` ke saath resend.
- Op log write **ack se pehle** → acked op kabhi lose nahi.
- Op log write me owner **epoch** check (Cassandra LWT / conditional write) → purana owner zinda ho to bhi writes reject.

**Trade-off:** failover me kuch second edits rukte hain (consistency > availability), doc diverge nahi hota.

### 9.3 Offline edits
**NFR: availability (offline bhi edit) + convergence.**

- Client pending ops ki local queue (IndexedDB); offline me local apply.
- Reconnect: `baseVersion` ke baad ke ops lo → pending ops transform → bhejo. Bahut purane edits (1 hafta) → "conflicting changes" dikhao.

**Trade-off:** offline jitna lamba, rebase utna mehenga aur result utna surprising.

### 9.4 Cursors, presence aur version history
**NFR: p99 < 200ms bina op log bhare.**

- **Cursors:** same WebSocket, **op log me nahi**, throttle ~50ms. "Online users" = owner pe open connections. Crash → reconnect pe presence resend.
- **Version history:** snapshots + ops se koi bhi version. UI me 5-min edit groups, har op nahi. Restore = purana content naye ops ke roop me (history delete nahi).
- **Permissions:** connect pe check + server cache; viewer ops reject. Change → Doc API owner ko RPC → connection downgrade. RPC miss → cache 60s TTL pe refresh.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **OT + central server** | Server ordering, data chhota, proven | **CRDT:** memory 2–10x. Sacrifice: owner dependency, true P2P nahi |
| **WebSocket** | Bi-directional, low latency | **Polling:** bahut requests. **SSE:** sirf server → client. Sacrifice: sticky connections, deploy pe reconnect storm |
| **Ek doc = ek owner (hashing + ZooKeeper lease)** | Simple ordering, in-memory state, no lock | **Koi bhi server:** har op pe lock/DB ordering. Sacrifice: failover me kuch second edit-unavailable, ZooKeeper chalana |
| **Cassandra** for op log | 20–50M appends/sec, doc_id partition, linear scale | **Postgres:** manual sharding. **Kafka as store:** per-doc range read awkward. Sacrifice: no joins, epoch check LWT (slower write) |
| **Snapshots S3 me, owner khud likhe** | State memory me, ek hop kam | **Kafka + Snapshot Worker:** extra infra. Sacrifice: owner pe thoda CPU |
| **Presence owner memory me** | Editors same server, cursors temporary | **Redis:** hop + cost. **Op log me:** history ganda. Sacrifice: crash pe reconnect tak gayab |
| **Postgres** for metadata + permissions | Chhota, relational, strong consistent | **Cassandra/DynamoDB:** sharing queries, transactions mushkil. Sacrifice: single-primary, read replicas |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Crash / split brain | Editors disconnect, do owners | 9.2 dekho: rebuild + resend, epoch fencing |
| Viral doc (10K viewers) | Ek server pe broadcast load | Viewers read-only fan-out tier pe, editors owner pe |
| Op log lamba | Load slow | 500-op snapshots, purane ops cold storage |
| S3 snapshot write fail | Load thoda slow, data safe | Op log source of truth; agle 500 ops pe retry, tab tak purana snapshot + zyada ops replay |
| Client bug, galat transform | Client doc diverge | Periodic checksum; mismatch pe fresh snapshot reload |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

> "Agar aur time ho to main ye improve karunga:"
- **Multi-region:** owner us region me jahan zyada editors; editors shift ho to migrate
- **Op compaction:** "a", "b", "c" inserts ko ek op me merge, log chhota
- **Comments/suggestions:** text-range anchor, OT ke saath shift
- **End-to-end checksum** har N ops pe, silent divergence turant pakdo

## Step 13: Interviewer ke likely follow-up sawal

- "Do log same jagah ek saath type karein?" → server pe pehle aaya op pehle; tie pe userId se deterministic order
- "Crash pe edits lose?" → acked log me; un-acked client resend
- "10 lakh log ek doc dekhein?" → viewers ke liye read-only fan-out + CDN snapshot, editors limited
- "Undo?" → apne last op ka inverse naye op ki tarah bhejo (transform ke saath)
- "Kafka kyun nahi?" → ek consumer, replay nahi. Kai consumers (analytics, search) aayein tab Kafka
- **Senior signal:** khud bolo ki single owner hi bottleneck aur risk hai: failover me split brain (epoch fencing on Cassandra writes) aur deploy/ring rebalance pe lakhon WebSockets ka reconnect storm (graceful drain + jittered reconnect)

## 2-minute recap (interview se pehle ye padho)

> `hash(doc_id)` se har doc ka ek owner Document Server; editors WebSocket se wahin. Op `baseVersion` ke saath aata hai; server order + OT transform, Cassandra append (20–50M ops/sec), ack, broadcast. OT kyunki central ordering hai, CRDT ka memory overhead nahi. Owner har 500 ops pe S3 snapshot (Kafka nahi). History = snapshot + ops. Presence owner memory me (Redis nahi). Offline → client queue, reconnect pe rebase. Crash → naya owner log se rebuild; fencing token split brain roke.

## Checklist

- [ ] OT ka "CAT" wala example position adjust karke samjha sakta hoon
- [ ] OT vs CRDT ka farak aur OT kyun chuna bata sakta hoon
- [ ] Doc_id se owner server ka routing (consistent hashing) explain kar sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Op log + snapshot se doc load aur version history samjha sakta hoon
- [ ] Server crash aur offline edits ka recovery flow bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
