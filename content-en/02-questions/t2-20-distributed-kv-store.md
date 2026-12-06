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

**In one line:** `put(key, value)` / `get(key)` spread across thousands of machines (DynamoDB / Cassandra / Redis Cluster), where **data is never lost, the system keeps serving when a machine dies, and reads/writes stay single-digit-ms**. The whole interview comes down to three forces in tension: **spread data evenly, keep enough copies to survive failures, and decide how much consistency you'll trade for availability.**

**What the interviewer is really testing:** can you reason about partitioning with consistent hashing, do the replication + quorum math (R + W > N), state and defend a CAP trade-off, and make the cluster self-heal — because at this scale a node is failing somewhere every day and nobody is paging a human for it.

---

## Step 1: Clarify with the interviewer (3–5 min)

A "KV store" can be a durable Dynamo-style database or a Redis-style cache, and the two diverge sharply, so pin down which first. Each answer below changes the architecture, so ask before you draw:

| You ask | Typical answer | Effect on design |
|---|---|---|
| "Store (DynamoDB) or cache (Redis)?" | Store first, cache variant too | Store: durability + replication. Cache: eviction + TTL |
| "Strong or eventual consistency?" | Tunable, eventual by default | Quorum N/R/W configurable |
| "Key/value size?" | Key < 256B, value < 1MB | Simple KV, no queries/indexes |
| "Scale?" | ~100TB, 1M QPS, read:write 4:1 | Sharding + many nodes |
| "Multi-datacenter?" | Yes, must survive one DC failing | Replicas in different racks/DCs |
| "Range scans, transactions?" | No | Hash partitioning is fine |

> **Say:** "Dynamo-style leaderless design: consistent hashing, N replicas, tunable R/W quorum. High availability, client picks consistency."

## Step 2: Requirements

**Functional**
1. `put(key, value)`, `get(key)`, `delete(key)`
2. Optional TTL per key
3. Consistency level per request (ONE, QUORUM, ALL)

**Out of scope:** range scans, transactions, secondary indexes, multi-key ops.

**Non-functional — in priority order.** This order *is* the CAP stance made concrete, so state it deliberately:
1. **Availability first.** 99.99% reads and writes, even with a node, rack, or AZ down. For a Dynamo-style store the whole point is to take a write on any live replica — this is what ranks us AP and drives leaderless design.
2. **Durability.** An acked write is never lost. We get this by keeping N=3 copies in different AZs, so no single fire/outage takes the last copy.
3. **Latency.** p99 < 10ms in-DC. This is why storage is an LSM tree (sequential writes) with a memory cache and bloom filters, not a B-tree hammered by random writes.
4. **Scale with auto-rebalance.** 100TB, 1M QPS, read:write 4:1, and adding nodes must rebalance automatically — which is exactly why it's consistent hashing, not `hash mod N`.
5. **Self-healing.** Failures happen daily, so detection, hinted handoff, and repair must be built-in, not a human running a script.

**CAP choice:** **AP by default** (Dynamo): during a partition we accept writes on both sides and converge later, trading consistency for always-on writes. A client that needs more can dial up to QUORUM or ALL (W=ALL / R=ALL leans toward CP), paying for it in latency and availability. The point is the trade-off is *tunable per request*, not fixed.

## Step 3: Estimation — only the numbers that change the design

Don't estimate for its own sake. Compute a number only until it forces a decision, then move on.

- **The data size sets the node count, which sets the failure rate.** 100TB at RF 3 is **300TB raw**; at ~2TB SSD per node that's **~150 nodes**. This number matters less for capacity than for what it implies next.
- **Per-node load is modest — the hard part isn't throughput.** 1M QPS = 800K reads + 200K writes. Under QUORUM a read touches 2 replicas and a write all 3, so ~2.2M replica ops/sec across 150 nodes ≈ **~15K ops/sec/node** — comfortable for an SSD + memory cache. So the design pressure is *not* raw throughput; it's failures and consistency.
- **At 150 nodes, failure is the normal case, not the exception.** With that many machines something is down almost every day. That single fact is why detection (gossip), temporary-failure handling (hinted handoff), and drift repair (read repair + Merkle anti-entropy) are first-class parts of the design, not afterthoughts — there is no human in the loop.

> **Say:** "Per-node throughput is easy; the real design problem is that at 150 nodes failures are daily, so detection, hinted handoff, and repair have to be built in with no manual steps."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Key / Value | key, value bytes, version (vector clock or timestamp), TTL, tombstone flag |
| Node | node_id, address, tokens (vnodes), status (UP/DOWN/JOINING) |
| Ring | token → node mapping, every node has the same copy (via gossip) |
| Hint | target_node, key, value, version (when a replica is down) |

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

> **Say:** "With vector clocks, `get` can return conflicting versions; the client merges them and writes back with the context in the next `put`."

## Step 6: High-level design

The clearest way to design this live is to build the simplest thing that works, then let each requirement knock it over.

**v1 — the strawman.** One node with an in-memory hash map and a WAL on disk. It answers `put`/`get`/`delete` correctly and durably for small data — a fine starting point. Now break it, one requirement at a time:

1. **100TB doesn't fit on one machine.** → Partition the keyspace with **consistent hashing** so each node owns a slice, and adding a node moves only ~1/N of the data (not the near-total reshuffle of `hash mod N`).
2. **A node dies and its data + availability vanish.** → Replicate each key to **N=3 nodes in different racks/AZs**, so one machine (or one rack) can disappear and the key is still served.
3. **Coordinating membership for 150 nodes through one master is a bottleneck and SPOF.** → Let nodes learn each other's health peer-to-peer via **gossip**; any node can coordinate a request, so there's no special master.
4. **Replicas drift during failures.** → Add **hinted handoff** for short outages and **Merkle-tree anti-entropy + read repair** for longer ones, so copies reconverge automatically.

That reasoning produces this architecture:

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

Mapped to requirements: FR1 (put/get/delete) → coordinator + ring + LSM; FR2 (TTL) → TTL stored with the value, checked on read and purged in compaction; FR3 (per-request consistency) → coordinator quorum logic.

**Walk one request through it:**
1. **Route.** The Client SDK hashes the key, finds the N=3 owner nodes on the ring, and sends the request to one of them, which acts as **coordinator** for that request. Any node can coordinate — that's what keeps availability at 99.99% with no router tier.
2. **Write path.** The coordinator fans the write to all 3 replicas; each appends to its **WAL** (durability) then updates its memtable, and the coordinator returns success once **W replicas** ack. If a replica is down, the write still succeeds and a **hinted handoff** is parked for it, delivered when it returns.
3. **Read path.** The coordinator asks **R replicas**, picks the newest version by vector clock / timestamp, returns it, and **read-repairs** any stale replica it saw. With R + W > N the read and write sets overlap, so a QUORUM read sees the latest write.
4. **Membership (background).** Nodes gossip heartbeats to learn each other's health and the ring — no master to bottleneck or lose.
5. **Anti-entropy (background).** Replicas reconcile long-lived drift via **Merkle-tree sync** (comparing only differing ranges), and TTL-expired keys are purged during compaction.

**What lives where, and why:**
- **Client SDK / coordinator** — hashes the key to owner nodes and drives the quorum. Making any node a coordinator (no dedicated router tier) removes a hop and a fleet to operate, and means no single box gates availability.
- **Consistent hashing ring + vnodes** — maps keys to the ~150 nodes with ~256 tokens each. Plain `hash mod N` would reshuffle almost everything when a node joins; the ring moves only ~1/N, and vnodes spread a dead node's load across *all* survivors instead of dumping it on one neighbour.
- **LSM tree per node (WAL + memtable + SSTables)** — turns 600K replica writes/sec into sequential appends it can actually sustain; reads stay fast via bloom filters ("definitely not here → skip the disk") and a row cache. A B-tree would suffer random writes and page splits under this write rate.
- **Gossip** — decentralized membership/health for 150+ nodes. A ZooKeeper heartbeat path would become a bottleneck and a SPOF at this node count.
- **Merkle-tree anti-entropy** — lets two replicas find exactly which key ranges differ without shipping terabytes, so self-healing is cheap enough to run routinely.

## Step 7: Main flow: quorum write and read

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

N=3, W=2, R=2 → **R + W > N** (2+2 > 3) → read and write sets share at least one node, which has the latest value.

## Step 8: Data model & DB choice

Here we *are* the database, so the question is really the on-node storage engine. The access pattern is a write-heavy mix (600K replica writes/sec) of point reads/writes by key, with no range scans — which is what points straight at an LSM tree rather than a B-tree.

LSM-tree storage on every node:
```
WAL (append-only log on disk)   → crash recovery
Memtable (sorted, in memory)    → recent writes
SSTables (immutable, on disk)   → after flush, with bloom filter + index
Compaction                      → merge old SSTables, remove tombstones
```

A write hits the WAL (so a crash can't lose it) then the in-memory memtable, so the write path is a sequential append — no in-place page updates. When the memtable fills it flushes to an immutable SSTable. A read checks the memtable, then uses each SSTable's **bloom filter** to skip the ones that definitely don't hold the key, and only then touches disk.

**Why LSM and not a B-tree, and why not a ready-made DB?** A B-tree does an in-place random write and risks page splits on every `put`; at 600K writes/sec the random I/O and write amplification would dominate, and we don't need the one thing a B-tree is good at here — ordered range scans — because the API is pure point access. The LSM trades a little read amplification (several SSTables per lookup, mitigated by bloom filters) and background compaction I/O for write throughput that scales. As for using an off-the-shelf DB: the whole exercise is the partitioning + quorum + self-healing layer *around* the storage engine, so the engine stays a per-node LSM (RocksDB-like) and the distributed behavior is what we build.

## Step 9: Deep dives (where the interviewer will push)

### 9.1 Consistent hashing + vnodes + replication
**NFR: scale (auto rebalance) + availability (rack/AZ loss).**

- `hash(key)` → first node clockwise = owner, next **N-1 distinct physical nodes** = replicas (preference list).
- **Vnodes:** without them, a dead node's load lands on one neighbour. With vnodes it spreads across all; bigger nodes take more tokens.
- **Rack-aware placement:** replicas in different racks/AZs, so one rack cannot take all of them.

**Trade-off:** smooth rebalancing, but bigger ring metadata and more ranges to compare during repair.

### 9.2 Quorum and tunable consistency
**NFR: p99 < 10ms vs consistency, per request.**

| Setting | Meaning | Use case |
|---|---|---|
| W=1, R=1 | Fastest, stale reads possible | Cache, analytics counters |
| W=2, R=2 (N=3) | R+W>N, latest read (normal case) | Default |
| W=3, R=1 | Fast reads, slow/fragile writes | Read-heavy config data |
| W=1, R=3 | Fast writes | Write-heavy logs |

> **Say:** "Quorum looks strong, but with sloppy quorum + concurrent writes it is not linearizable. For that we need a per-shard Raft leader (etcd, Spanner)."

**Trade-off:** at QUORUM, p99 = the slower of two replicas.

### 9.3 Conflicts: vector clocks vs last-write-wins
**NFR: durability (a valid write must not be silently lost under concurrent writes).**

- **LWW (timestamp, Cassandra):** bigger timestamp wins. Simple, but clock skew → a valid write silently lost.
- **Vector clocks (Dynamo paper):** each write carries `{nodeA: 3, nodeB: 1}`. One bigger → newer. Incomparable → **conflict**: client merges both versions (cart union).
- **Choice:** LWW by default; where loss is unacceptable (cart) → vector clocks or CRDT counters/sets.

### 9.4 Failures: hinted handoff, read repair, anti-entropy, gossip
**NFR: availability + self-healing (150 nodes, daily failures).**

- **Gossip detection:** nodes gossip heartbeat counters; no increase for ~10s → SUSPECT/DOWN. Phi-accrual → fewer false alarms.
- **Hinted handoff (temporary failure):** C down → write goes to D with a "hint" (sloppy quorum); C returns → D delivers the hint.
- **Read repair:** stale replica found on read → coordinator writes the latest value (Step 7).
- **Merkle anti-entropy (long failure):** leaf = hash of keys, parent = hash of children. Compare roots → descend only into differing subtrees → sync only diff ranges.
- **Delete:** write a tombstone, or repair brings the old value "back to life". Remove it in compaction after `gc_grace` (like 10 days).

**Trade-off:** sloppy quorum → higher availability, but the R+W>N overlap breaks (stale reads possible).

### 9.5 Cache variant (like Redis/Memcached) and hot keys
**NFR: sub-ms latency, one hot key must not take down a node.**

- In memory, disk optional, replication 1 or none.
- **Eviction:** **LRU** (Redis: approximate sampling); always-hot keys → LFU. TTL expiry lazy (on access) + periodic sampling.
- **Hot key** (IPL final score) → all load on one node. Fix: client cache (1–2 sec), replicate as `score#1..score#10` + random read, or more read replicas.

**Trade-off:** durability traded for speed. Node lost → cold misses hit the DB.

## Step 10: Decision table (what we chose, why, what we did not)

| Decision | Why we chose it | What we did not choose, and why |
|---|---|---|
| **Consistent hashing + vnodes** | ~1/N data moves, even load | **hash mod N:** full reshuffle. **Range partitioning:** hotspots. Sacrifice: no range scans |
| **Leaderless, N=3** | Any replica takes writes, 99.99% | **Raft leader per shard:** writes stop until failover. Sacrifice: no linearizability, resolve conflicts |
| **Tunable quorum R/W** | Each use case picks latency vs consistency | **ALL:** one slow → all slow. **ONE:** stale. Sacrifice: clients must understand trade-off |
| **LWW default, vector clocks optional** | Simple, cheap; vector clocks for critical data | **Only vector clocks:** every client writes merge logic. Sacrifice: rare silent loss on skew |
| **Gossip membership** | Decentralized, scales to 150+ nodes | **ZooKeeper per heartbeat:** bottleneck, SPOF. Sacrifice: changes take seconds to spread |
| **Merkle tree anti-entropy** | Syncs only differing ranges, less network | **Full compare:** TBs transferred. Sacrifice: tree CPU/IO, periodic repair |
| **LSM tree storage** | 600K replica writes/sec sequential, bloom filter reads | **B-tree:** valid for 4:1 reads, but random writes + page splits. Sacrifice: compaction IO, read amplification |

## Step 11: Failures & bottlenecks

| What failed | What happens | How to handle it |
|---|---|---|
| Node gone forever | Replicas 3 → 2 | New node joins, ranges stream, Merkle verify |
| Compaction storm | Latency spike | Throttle, schedule off-peak |
| Clock skew | Wrong write wins under LWW | NTP monitoring, vector clocks on critical keys |

## Step 12: How to make it better (say this yourself at the end)

> "If I had more time, I would improve these:"
- **Strong consistency mode:** per-shard Raft group for linearizable keys (locks, counters)
- **Multi-DC:** `LOCAL_QUORUM`: wait only for the local DC quorum, remote async
- **Speculative reads:** slow replica → also ask another (p99)
- **Tiered storage:** cold keys on S3, hot on SSD/memory, lower cost
- **Observability:** per-node p99, hint queue size, repair lag, hot key detection

## Step 13: Likely follow-up questions

- "How does a new node join?" → gossip announce → tokens → stream ranges from neighbours → serve reads
- "Why does data come back after a delete?" → no tombstone, or removed before gc_grace; repair copied the old value back
- "Redis Cluster vs Dynamo?" → Redis: 16384 hash slots, one master per slot (leader-based). Dynamo: leaderless quorum
- **Senior signal:** say it yourself that QUORUM is not "strong": with sloppy quorum + LWW, stale or lost writes are possible. And repair debt: if anti-entropy does not run on every replica within `gc_grace`, deleted data comes back, so put repair lag on an alert

## 2-minute recap (read this before the interview)

> Ring + ~256 vnodes/node, N=3 replicas in different racks, leaderless coordinator. R + W > N → latest read (not under sloppy quorum), W=1/R=1 → speed. AP by default. Conflicts: LWW, vector clocks for a cart. Failures: gossip, hinted handoff, read repair, Merkle anti-entropy. LSM: WAL, memtable, SSTables, bloom filter. Deletes = tombstones. Cache: LRU + TTL; hot keys → client cache / key splitting.

## Checklist

- [ ] I can explain consistent hashing + vnodes and replica placement
- [ ] I can explain the R + W > N logic with an example
- [ ] I can tell the trade-off between LWW and vector clocks
- [ ] I can tell the difference between hinted handoff, read repair and Merkle tree anti-entropy
- [ ] I can explain failure detection with gossip
- [ ] I can draw the HLD diagram in 5 min
- [ ] I can explain eviction and hot key handling in the cache variant
- [ ] I can say 3 trade-offs from the decision table without looking
