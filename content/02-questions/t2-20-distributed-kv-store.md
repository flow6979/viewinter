---
title: Design a Distributed Key-Value Store / Distributed Cache
order: 20
tier: 2
time: 22
patterns: [Consistent hashing, Quorum, Replication, Gossip, Anti-entropy]
topics: [04-sharding-consistent-hashing, 06-cap-consistency, 03-indexing-replication, 05-caching, 20-reliability-observability]
askedAt: [Amazon, Google, Microsoft, Uber, LinkedIn]
---

# Design a Distributed Key-Value Store / Distributed Cache

**Ek line me:** `put(key, value)` / `get(key)` hazaaron machines pe faila (DynamoDB / Cassandra / Redis Cluster), jahan **data kabhi lose na ho, machine gire to bhi system serve karta rahe, aur reads/writes single-digit-ms rahein**. Poora interview teen tension me tike forces pe hai: **data even faelao, failures jhelne ke liye kaafi copies rakho, aur decide karo ki availability ke liye kitni consistency chhodoge.**

**Interviewer asal me kya dekhta hai:** kya tum consistent hashing se partitioning pe soch sakte ho, replication + quorum maths (R + W > N) kar sakte ho, ek CAP trade-off bol aur defend kar sakte ho, aur cluster ko self-heal bana sakte ho — kyunki is scale pe roz koi na koi node kahin gir raha hai aur uske liye koi insaan page nahi ho raha.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

Ek "KV store" ek durable Dynamo-style database ho sakta hai ya ek Redis-style cache, aur dono bahut alag ho jaate hain, isliye pehle ye pin karo. Neeche har jawab architecture badalta hai, isliye draw karne se pehle poochho:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Store (DynamoDB) ya cache (Redis)?" | Store pehle, cache variant bhi | Store: durability + replication. Cache: eviction + TTL |
| "Strong ya eventual consistency?" | Tunable, default eventual | Quorum N/R/W configurable |
| "Key/value size?" | Key < 256B, value < 1MB | Simple KV, no query/index |
| "Scale?" | ~100TB, 1M QPS, read:write 4:1 | Sharding + bahut nodes |
| "Multi-datacenter?" | Haan, ek DC fail ho to bhi chale | Replicas alag racks/DCs |
| "Range scans, transactions?" | Nahi | Hash partitioning chalega |

> **Bolo:** "Dynamo-style leaderless design: consistent hashing, N replicas, tunable R/W quorum. Availability high, consistency client choose kare."

## Step 2: Requirements

**Functional**
1. `put(key, value)`, `get(key)`, `delete(key)`
2. Har key pe optional TTL
3. Har request pe consistency level (ONE, QUORUM, ALL)

**Out of scope:** range scans, transactions, secondary indexes, multi-key ops.

**Non-functional — priority order me.** Ye order hi CAP stance ko concrete banata hai, isliye soch-samajh ke bolo:
1. **Availability pehle.** 99.99% reads aur writes, node/rack/AZ down ho tab bhi. Dynamo-style store ka poora point hai kisi bhi live replica pe write lena — yahi humein AP rank karta hai aur leaderless design chalata hai.
2. **Durability.** Acked write kabhi lose na ho. Ye hum N=3 copies alag AZs me rakh ke paate hain, to ek fire/outage last copy nahi le jaata.
3. **Latency.** p99 < 10ms in-DC. Isiliye storage ek LSM tree hai (sequential writes) memory cache + bloom filters ke saath, B-tree nahi jise random writes hammer karein.
4. **Scale + auto-rebalance.** 100TB, 1M QPS, read:write 4:1, aur nodes add karne pe automatic rebalance — bilkul isiliye consistent hashing, `hash mod N` nahi.
5. **Self-healing.** Failure roz hoti hai, isliye detection, hinted handoff, aur repair built-in hone chahiye, koi insaan script chalaata nahi.

**CAP choice:** **default AP** (Dynamo): partition me hum dono taraf writes lete hain aur baad me converge karte hain, always-on writes ke liye consistency trade karke. Zyada chahiye to client QUORUM ya ALL tak dial kar le (W=ALL / R=ALL CP ki taraf jhukta hai), latency aur availability ki keemat pe. Point ye hai ki trade-off *per request tunable* hai, fixed nahi.

## Step 3: Estimation — sirf woh numbers jo design badlein

Estimation apne aap me matlab nahi rakhta. Number tabhi tak nikalo jab tak wo koi decision force na kare, phir ruk jao.

- **Data size node count set karti hai, jo failure rate set karti hai.** 100TB at RF 3 = **300TB raw**; ~2TB SSD per node pe wo **~150 nodes**. Ye number capacity se zyada iske liye maayne rakhta hai ki aage kya imply karta hai.
- **Per-node load modest hai — mushkil cheez throughput nahi.** 1M QPS = 800K reads + 200K writes. QUORUM me read 2 replicas aur write saare 3 chhuta hai, to ~2.2M replica ops/sec 150 nodes pe ≈ **~15K ops/sec/node** — SSD + memory cache ke liye aaraam se. To design pressure raw throughput *nahi* hai; failures aur consistency hai.
- **150 nodes pe failure normal case hai, exception nahi.** Itni machines pe roz lagbhag kuch na kuch down hai. Yahi ek fact hai jiski wajah se detection (gossip), temporary-failure handling (hinted handoff), aur drift repair (read repair + Merkle anti-entropy) design ke first-class hisse hain, baad ki soch nahi — koi human loop me nahi hai.

> **Bolo:** "Per-node throughput easy hai; asli design problem ye hai ki 150 nodes pe failure daily hai, isliye detection, hinted handoff aur repair bina manual step ke built-in hone chahiye."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Key / Value | key, value bytes, version (vector clock ya timestamp), TTL, tombstone flag |
| Node | node_id, address, tokens (vnodes), status (UP/DOWN/JOINING) |
| Ring | token → node mapping, sabke paas same copy (gossip se) |
| Hint | target_node, key, value, version (jab replica down ho) |

```mermaid
erDiagram
  RING ||--o{ NODE : maps
  NODE ||--o{ KEY_VALUE : stores
  NODE ||--o{ HINT : holds
  HINT }o--|| NODE : targets
```

## Step 5: APIs

```http
PUT    /kv/{key}   {value, ttl?}   Header: Consistency: QUORUM   → {version}
GET    /kv/{key}                   Header: Consistency: ONE      → {value, version} or conflicting versions
DELETE /kv/{key}                                                 → tombstone written
```

> **Bolo:** "Vector clocks se `get` conflicting versions de sakta hai; client merge karke agle `put` me context ke saath likhe."

## Step 6: High-level design

Live design ka sabse saaf tareeka: sabse simple cheez banao, phir har requirement se use todo.

**v1 — strawman.** Ek node, memory me hash map aur disk pe WAL. Chhote data ke liye ye `put`/`get`/`delete` sahi aur durable deta hai — theek shuruaat. Ab ise ek-ek requirement se todo:

1. **100TB ek machine me nahi aata.** → Keyspace ko **consistent hashing** se partition karo taaki har node ek slice own kare, aur node add karne pe sirf ~1/N data move ho (`hash mod N` ke near-total reshuffle ke bajaye).
2. **Node gira to uska data + availability gayab.** → Har key ko **N=3 nodes pe alag racks/AZs me** replicate karo, taaki ek machine (ya ek rack) gayab ho tab bhi key serve ho.
3. **150 nodes ki membership ek master se coordinate karna bottleneck aur SPOF hai.** → Nodes **gossip** se peer-to-peer ek dusre ki health seekhein; koi bhi node request coordinate kar le, to koi special master nahi.
4. **Failures me replicas drift karte hain.** → Chhote outages ke liye **hinted handoff** aur lambe ke liye **Merkle-tree anti-entropy + read repair** jodo, taaki copies automatic reconverge ho.

Isi reasoning se ye architecture banta hai:

```mermaid
flowchart LR
  C["Client SDK - ring aware"] --> CO["Coordinator node"]
  CO -- "replica 1" --> N1["Node A"]
  CO -- "replica 2" --> N2["Node B"]
  CO -- "replica 3" --> N3["Node C"]
  N1 --> M1[("Memtable + WAL + SSTables")]
  N2 --> M2[("Memtable + WAL + SSTables")]
  N3 --> M3[("Memtable + WAL + SSTables")]
  N1 -. "gossip" .-> N2
  N2 -. "gossip" .-> N3
  N1 -. "Merkle tree sync" .-> N3
```

Requirements se map: FR1 (put/get/delete) → coordinator + ring + LSM; FR2 (TTL) → TTL value ke saath store, read pe check aur compaction me purge; FR3 (per-request consistency) → coordinator quorum logic.

**Ek request ko diagram me chalao:**
1. **Route.** Client SDK key hash karke ring se N=3 owner nodes nikalta hai aur kisi ek ko request bhejta hai, jo us request ka **coordinator** banta hai. Koi bhi node coordinate kar sakta hai — yahi availability 99.99% pe rakhta hai, bina router tier ke.
2. **Write path.** Coordinator write ko saare 3 replicas pe fan karta hai; har ek pehle **WAL** append karta hai (durability) phir memtable update, aur **W replicas** ke ack milte hi coordinator success deta hai. Replica down ho to write phir bhi success, uske liye ek **hinted handoff** park, jo wapas aane pe deliver.
3. **Read path.** Coordinator **R replicas** se maangta hai, vector clock / timestamp se latest version chunta hai, deta hai, aur jo stale replica dikhe use **read-repair** karta hai. R + W > N se read aur write sets overlap karte hain, to QUORUM read latest write dekhta hai.
4. **Membership (background).** Nodes heartbeats gossip karke ek dusre ki health aur ring seekhte hain — koi master jo bottleneck ya lose ho.
5. **Anti-entropy (background).** Replicas lambe drift ko **Merkle-tree sync** se reconcile karte hain (sirf alag ranges compare), aur TTL-expired keys compaction me purge hoti hain.

**Kya kahan rehta hai, aur kyun:**
- **Client SDK / coordinator** — key ko owner nodes pe hash karta hai aur quorum chalaata hai. Koi bhi node coordinator (dedicated router tier nahi) ek hop aur ek fleet hata deta hai, aur matlab koi ek box availability gate nahi karta.
- **Consistent hashing ring + vnodes** — keys ko ~150 nodes pe map karta hai, har ek ~256 tokens ke saath. Plain `hash mod N` node join pe lagbhag sab reshuffle karta; ring sirf ~1/N move karta hai, aur vnodes gire node ka load *saare* survivors me faelate hain, ek padosi pe dump nahi.
- **LSM tree per node (WAL + memtable + SSTables)** — 600K replica writes/sec ko sequential appends me badalta hai jise wo sach me sustain kare; reads bloom filters ("pakka yahan nahi → disk skip") aur row cache se fast. B-tree is write rate pe random writes + page splits se tadapta.
- **Gossip** — 150+ nodes ki decentralized membership/health. ZooKeeper heartbeat path is node count pe bottleneck aur SPOF ban jaata.
- **Merkle-tree anti-entropy** — do replicas ko bina terabytes bheje exactly ye dhoondhne deta hai ki kaunse key ranges alag hain, to self-healing itna sasta ki routinely chale.

## Step 7: Main flow: quorum write aur read

```mermaid
sequenceDiagram
  participant C as Client
  participant CO as Coordinator
  participant A as Node A
  participant B as Node B
  participant D as Node C
  C->>CO: PUT k1 v2, QUORUM
  CO->>A: write k1
  CO->>B: write k1
  CO->>D: write k1
  A-->>CO: ok
  B-->>CO: ok
  CO-->>C: success, W equals 2 reached
  C->>CO: GET k1, QUORUM
  CO->>A: read k1
  CO->>D: read k1
  A-->>CO: v2
  D-->>CO: v1 stale
  CO-->>C: v2
  CO->>D: read repair, write v2
```

N=3, W=2, R=2 → **R + W > N** (2+2 > 3) → read/write sets me kam se kam ek common node, latest value ke saath.

## Step 8: Data model & DB choice

Yahan hum *khud* database hain, to sawaal asal me on-node storage engine ka hai. Access pattern ek write-heavy mix hai (600K replica writes/sec) point reads/writes by key ka, koi range scans nahi — jo seedha B-tree ke bajaye LSM tree ki taraf ishaara karta hai.

Har node pe LSM-tree storage:
```
WAL (append-only log on disk)   → crash recovery
Memtable (sorted, in memory)    → recent writes
SSTables (immutable, on disk)   → flush hone ke baad, bloom filter + index ke saath
Compaction                      → purane SSTables merge, tombstones hatao
```

Write pehle WAL par (to crash lose na kare) phir in-memory memtable par lagti hai, to write path ek sequential append hai — koi in-place page update nahi. Memtable bhar jaaye to wo ek immutable SSTable me flush ho jaati hai. Read memtable check karta hai, phir har SSTable ke **bloom filter** se un SSTables ko skip karta hai jinme key pakka nahi, aur tabhi disk chhuta hai.

**LSM kyun aur B-tree kyun nahi, aur ready-made DB kyun nahi?** B-tree har `put` pe in-place random write aur page splits ka risk leta hai; 600K writes/sec pe random I/O aur write amplification haavi ho jaayenge, aur jo ek cheez B-tree achhi karta hai — ordered range scans — wo yahan chahiye hi nahi kyunki API pure point access hai. LSM thodi read amplification (per lookup kai SSTables, bloom filters se kam) aur background compaction I/O ke badle write throughput deta hai jo scale karta hai. Off-the-shelf DB use karne ki baat: poora exercise storage engine ke *aas-paas* ka partitioning + quorum + self-healing layer hai, isliye engine per-node LSM (RocksDB-jaisa) rehta hai aur distributed behavior hi hum banate hain.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 Consistent hashing + vnodes + replication
**NFR: scale (auto rebalance) + availability (rack/AZ loss).**

- `hash(key)` → clockwise pehla node = owner, agle **N-1 distinct physical nodes** = replicas (preference list).
- **Vnodes:** bina vnodes, gire node ka load ek padosi pe. Vnodes → sab nodes me bikhre; bada node zyada tokens le.
- **Rack-aware placement:** replicas alag racks/AZs, ek rack se saare na jaayein.

**Trade-off:** rebalancing smooth, par ring metadata bada aur repair me zyada ranges compare.

### 9.2 Quorum aur tunable consistency
**NFR: p99 < 10ms vs consistency, per request.**

| Setting | Matlab | Use case |
|---|---|---|
| W=1, R=1 | Sabse fast, stale reads possible | Cache, analytics counters |
| W=2, R=2 (N=3) | R+W>N, latest read (normal case) | Default |
| W=3, R=1 | Fast reads, slow/fragile writes | Read-heavy config data |
| W=1, R=3 | Fast writes | Write-heavy logs |

> **Bolo:** "Quorum strong jaisa dikhta hai, par sloppy quorum + concurrent writes me linearizable nahi. Linearizable chahiye to per-shard Raft leader (etcd, Spanner)."

**Trade-off:** QUORUM pe p99 = do replicas me slowest.

### 9.3 Conflicts: vector clocks vs last-write-wins
**NFR: durability (concurrent writes me valid write chupchap lose na ho).**

- **LWW (timestamp, Cassandra):** bada timestamp jeete. Simple, par clock skew → valid write silently lose.
- **Vector clocks (Dynamo paper):** write ke saath `{nodeA: 3, nodeB: 1}`. Ek bada → naya. Incomparable → **conflict**: client dono versions merge kare (cart union).
- **Choice:** default LWW; jahan loss bilkul nahi chahiye (cart) → vector clocks ya CRDT counters/sets.

### 9.4 Failures: hinted handoff, read repair, anti-entropy, gossip
**NFR: availability + self-healing (150 nodes, daily failure).**

- **Gossip detection:** heartbeat counters gossip; ~10s na badhe → SUSPECT/DOWN. Phi-accrual → kam false alarms.
- **Hinted handoff (temporary failure):** C down → write D pe "hint" ke saath (sloppy quorum); C wapas → D hint deliver kare.
- **Read repair:** read pe stale replica → coordinator latest likh de (Step 7).
- **Merkle anti-entropy (long failure):** leaf = keys ka hash, parent = children ka hash. Roots compare → alag subtree me hi neeche → sirf diff ranges sync.
- **Delete:** tombstone likho, warna repair purani value "zinda" kar de. `gc_grace` (jaise 10 din) ke baad compaction me hatao.

**Trade-off:** sloppy quorum → availability up, par R+W>N overlap tootta hai (stale read possible).

### 9.5 Cache variant (Redis/Memcached jaisa) aur hot keys
**NFR: sub-ms latency, ek hot key se node na gire.**

- Memory me, disk optional, replication 1 ya nahi.
- **Eviction:** **LRU** (Redis: approximate sampling); always-hot keys → LFU. TTL expiry lazy (access pe) + periodic sampling.
- **Hot key** (IPL final score) → ek node pe load. Fix: client cache (1–2 sec), `score#1..score#10` me replicate + random read, ya read replicas badhao.

**Trade-off:** durability chhod ke speed. Node gaya → cold misses DB pe.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Consistent hashing + vnodes** | ~1/N data move, even load | **hash mod N:** saara reshuffle. **Range partitioning:** hotspots. Sacrifice: range scans impossible |
| **Leaderless, N=3** | Koi bhi replica write le, 99.99% | **Raft leader per shard:** failover tak writes band. Sacrifice: no linearizability, conflicts resolve karo |
| **Tunable quorum R/W** | Har use case apna latency vs consistency | **ALL:** ek slow → sab slow. **ONE:** stale. Sacrifice: clients ko trade-off samajhna |
| **LWW default, vector clocks optional** | Simple, cheap; critical data pe vector clocks | **Sirf vector clocks:** har client merge likhe. Sacrifice: skew pe rare silent loss |
| **Gossip membership** | Decentralized, 150+ nodes scale | **ZooKeeper per heartbeat:** bottleneck, SPOF. Sacrifice: membership change seconds me pahunche |
| **Merkle tree anti-entropy** | Sirf alag ranges sync, kam network | **Full compare:** TBs transfer. Sacrifice: tree CPU/IO, periodic repair chalana |
| **LSM tree storage** | 600K replica writes/sec sequential, bloom filter reads | **B-tree:** reads 4:1 pe valid, par random writes + page splits. Sacrifice: compaction IO, read amplification |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Node hamesha ke liye gaya | Replicas 3 → 2 | Naya node join, ranges stream, Merkle verify |
| Compaction storm | Latency spike | Throttle, off-peak schedule |
| Clock skew | LWW me galat write jeete | NTP monitoring, critical keys pe vector clocks |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

> "Agar aur time ho to main ye improve karunga:"
- **Strong consistency mode:** linearizable keys (locks, counters) ke liye per-shard Raft group
- **Multi-DC:** `LOCAL_QUORUM`: sirf local DC quorum ka wait, remote async
- **Speculative reads:** slow replica → doosre ko bhi bhejo (p99)
- **Tiered storage:** cold keys S3, hot SSD/memory, cost kam
- **Observability:** per-node p99, hint queue size, repair lag, hot key detection

## Step 13: Interviewer ke likely follow-up sawal

- "Naya node join?" → gossip announce → tokens → padosiyon se ranges stream → reads
- "Delete ke baad data wapas kyun?" → tombstone nahi rakha ya gc_grace se pehle hataya; repair ne purani value copy kar di
- "Redis Cluster vs Dynamo?" → Redis: 16384 hash slots, har slot ka ek master (leader-based). Dynamo: leaderless quorum
- **Senior signal:** khud bolo ki QUORUM "strong" nahi hai: sloppy quorum + LWW me stale/lost writes possible. Aur repair debt: agar anti-entropy `gc_grace` ke andar har replica pe nahi chala to deleted data wapas aa jaata hai, isliye repair lag ko alert pe rakho

## 2-minute recap (interview se pehle ye padho)

> Ring + ~256 vnodes/node, N=3 replicas alag racks, leaderless coordinator. R + W > N → latest read (sloppy quorum me nahi), W=1/R=1 → speed. Default AP. Conflicts: LWW, cart pe vector clocks. Failures: gossip, hinted handoff, read repair, Merkle anti-entropy. LSM: WAL, memtable, SSTables, bloom filter. Deletes = tombstones. Cache: LRU + TTL; hot keys → client cache / key splitting.

## Checklist

- [ ] Consistent hashing + vnodes aur replica placement samjha sakta hoon
- [ ] R + W > N ka logic example ke saath bata sakta hoon
- [ ] LWW vs vector clocks ka trade-off bata sakta hoon
- [ ] Hinted handoff, read repair aur Merkle tree anti-entropy ka farak bata sakta hoon
- [ ] Gossip se failure detection explain kar sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Cache variant me eviction aur hot key handling bata sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
