---
title: Design Uber / Ola
order: 6
tier: 1
time: 25
patterns: [Geospatial index, Write-heavy, Distributed lock, State machine, Real-time push]
topics: [13-geospatial, 09-locks-and-contention, 08-real-time-communication, 05-caching, 07-message-queues-kafka, 04-sharding-consistent-hashing]
askedAt: [Uber, Ola, Amazon, Google, Meta, Swiggy]
---

# Design Uber / Ola

**Ek line me:** rider pickup/drop daalta hai, system paas ka free driver match karta hai, aur rider us driver ko real time me apni taraf aate dekhta hai. Do forces ulti disha me: **lakhon drivers har ~4s location push karte hain (write firehose), par ek driver ek time pe theek ek rider ko offer hona chahiye (strict consistency).**

**Interviewer kya dekhta hai:** do ulte workloads saath chalana — ek write-heavy, lossy, in-memory geo stream (no durability) aur ek chhota strictly-consistent matching/ride path jo driver ko kabhi double-assign na kare — aur dono ke liye sahi store + coordination primitive chunna. Saath me geo basics: location index karna taaki "nearby drivers" fast ho, aur rider ko live updates push karna.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Uber design karo" bahut bada hai — ise un flows tak tango jo design weight uthate hain (location, matching, tracking). Har jawab koi decision palatta hai:

| Tum poochho | Typical jawab | Design pe asar |
|---|---|---|
| "Scope: request, matching, tracking, fare? Payment third-party?" | Haan | Matching aur tracking humara; payment black box, isliye charging internals design nahi karte |
| "Driver kitni der me location bhejta hai?" | Har ~4 sec | Yahi dominant workload — write firehose jo in-memory geo store force karta hai, disk DB nahi |
| "Kitne active drivers aur riders?" | ~1M online drivers peak, 10M rides/day | 1M × har 4s = ~250K location writes/sec — wahi number jo location ke liye Postgres hata deta |
| "Ek driver ko ek time pe ek hi ride, strict?" | Haan | Driver ek contended resource hai, to matching ko distributed lock + DB conditional update chahiye |
| "Pool/shared, scheduled rides scope me?" | Nahi | Out of scope — matching + geo story pe tike rehte hain |
| "ETA/route ke liye Google Maps jaisa service?" | Haan | Maps black box; candidates ko straight-line distance ki jagah uski road ETA se rank karte hain |

> **Bolo:** "Teen flows: location updates, request + matching, aur live tracking. Location throughput problem hai; matching consistency problem — aur yahi split poora design chalaata hai."

## Step 2: Requirements

**Functional**
1. Rider pickup/drop daal ke fare estimate + ETA dekhe
2. Rider ride request kare, system paas ka driver match kare
3. Driver offer accept/decline kare, ride start/end kare
4. Ride ke dauraan rider driver ki live location dekhe

**Out of scope:** payment internals, pool/shared rides, scheduled rides, ratings.

**Non-functional — priority order me:**
1. **Matching consistency sabse pehle** — ek driver ek time pe theek ek rider ko offer ho; double-assign matlab do riders samjhte hain wahi car aa rahi hai — visible, trust-todne wali failure. Isliye assignment strongly consistent, bhale low volume.
2. **Location ka scale, doosre pe** — 1M online drivers, ~250K location writes/sec, peak ~1K ride requests/sec. Firehose hi naive designs todta hai, storage isi ke aas-paas mudhti hai.
3. **Latency, teesre pe** — match p95 < 10s, live location < 2s, nearby search p99 < 100 ms; frozen map ya lamba spinner rider ko churn karta hai.
4. **Availability, ek chhoot ke saath** — location aur matching 99.99%, par location *eventually* consistent: 4s stale driver dot theek hai, isliye fast lossy in-memory store use kar sakte hain.

**CAP stance:** assignment **CP** — lock + DB conditional update, to partition me double-assign se behtar match fail. Location/tracking **AP** — block ki jagah thoda stale positions serve karte rehte hain.

## Step 3: Estimation (sirf jo design badle)

Har number tabhi tak jab tak wo koi decision force na kare:

- **Location write rate hi poori kahani hai.** 1M drivers × har 4s = **~250K writes/sec**. Koi disk DB 250K sustained writes/sec nahi chahta jo har write pe geo index bhi chhue → location Postgres me *nahi* reh sakti; ye **in-memory geo store (Redis GEO)** me jaati hai jaha single-key overwrite sasta hai.
- **Data chhota, sirf latest maayne rakhta hai.** ~100 bytes/update ≈ 25 MB/sec — mamooli. Humein sirf *current* position chahiye, to har update pichli ko **overwrite** karta hai. Historical breadcrumbs (replay/disputes) **async** sasti storage me, hot path se hat ke.
- **Booking volume mamooli.** 10M rides/day ≈ **120/sec** avg, ~1K/sec peak — ek SQL DB ke liye rounding error. Isiliye rides (ACID transitions chahiye) **Postgres** me rehti hain, location nahi.

> **Bolo:** "Asli load ~250K writes/sec location updates hai, bookings nahi. Location ek in-memory geo index me jo sirf latest rakhta hai; rides low-volume hain aur SQL me jaati hain jaha mujhe ACID transitions milti hain."

## Step 4: Core entities

| Entity | Key fields |
|---|---|
| Rider | id, name, phone, rating |
| Driver | id, vehicle, city, status (`OFFLINE`, `AVAILABLE`, `ON_TRIP`), rating |
| DriverLocation | driver_id, lat, lng, updated_at (sirf latest, Redis me) |
| Ride | id, rider_id, driver_id, pickup, drop, status, fare, surge_multiplier, created_at |
| FareEstimate | id, rider_id, pickup, drop, price, expires_at |

```mermaid
erDiagram
  RIDER {
    string id PK
    string name
  }
  DRIVER {
    string id PK
    string status
  }
  DRIVER_LOCATION {
    string driver_id FK
    float lat
    float lng
  }
  RIDE {
    string id PK
    string rider_id FK
    string driver_id FK
    string status
  }
  FARE_ESTIMATE {
    string id PK
    string rider_id FK
    float price
  }
  DRIVER ||--|| DRIVER_LOCATION : "reports (driver_id)"
  RIDER ||--o{ RIDE : "requests (rider_id)"
  DRIVER ||--o{ RIDE : "serves (driver_id)"
  RIDER ||--o{ FARE_ESTIMATE : "requests (rider_id)"
```

## Step 5: APIs

```http
POST  /fare-estimate   {pickup, drop}                 → {estimateId, price, eta, expiresAt}
POST  /rides           {estimateId}                   → {rideId, status: REQUESTED}
      Header: Idempotency-Key: <uuid>
POST  /drivers/location {lat, lng}                    → 200   (har 4 sec)
POST  /rides/{rideId}/accept                          → {status: ACCEPTED}
PATCH /rides/{rideId}  {status: STARTED | COMPLETED}  → ride
WS    /rides/{rideId}/track                           → driver location stream
```

> **Bolo:** "Fare estimate alag API hai; ride usi estimateId se request hoti hai taaki surge price lock rahe."

## Step 6: High-level design

Sabse simple cheez se shuru karo, phir Step 3 ka har number use todo:

**v1 — strawman.** Ek Ride Service ek Postgres ke aage. Drivers location ek `lat/lng` column me POST karte hain; ride request bounding-box query se paas ke drivers dhoondhti hai aur ek row update karke assign karti hai. ~1K drivers pe chalta hai — ye bolo, dikhta hai tum over-build nahi karte. Ab ise todo:

1. **250K location writes/sec Postgres ko tabah kar dete hain** (har update row write + geo index + WAL) → ek alag **Location Service** jo **Redis GEO** pe tiki ho, jaha har update ek `GEOADD` hai jo pichli position memory me overwrite karta hai. Sirf latest rakhte hain, aur durability maayne nahi rakhti (lost position 4s me dobara).
2. **Do matcher instances same driver utha sakte hain** → Redis me ek **distributed lock** (`SET lock:driver NX PX 15s`) taaki sirf ek matcher kisi driver ko offer kare, aur ek **DB conditional update** final guard.
3. **Rider ko server-initiated live updates chahiye** — har second poll waste aur laggy → ek **WebSocket Gateway** taaki server drivers ko offers aur riders ko locations < 2s budget me *push* kare.
4. **Ek location stream bahut consumers ko feed karta hai** (tracking, surge, history) — direct fan-out sab couple kar deta hai → har location event ek baar **Kafka** me publish; tracking, surge, aur S3 writer teen independent consumer groups, retention replay deti hai.

```mermaid
flowchart LR
  R["Rider app"] --> G["API Gateway"]
  D["Driver app"] --> G
  G --> RS["Ride Service"]
  G --> LS["Location Service"]
  G --> WS["WebSocket Gateway"]
  LS --> GEO[("Redis GEO")]
  RS --> M["Matching Service"]
  M --> GEO
  M --> LK[("Redis locks")]
  RS --> DB[("Postgres rides")]
  RS --> MAP["Maps / ETA Service"]
  LS --> K[["Kafka"]]
  K --> WS
  K --> SP["Surge Pricing"]
  K --> H[("S3 location history")]
```

**Flow:** Location (write-heavy, async) → har ~4s driver app → gateway → Location Service → Redis GEO me `GEOADD`, pichli position overwrite; wahi update ek baar Kafka me tracking/surge/history ke liye. Match → rider request → Ride Service → Matching Service `GEOSEARCH` se paas ke available drivers leta hai, **Maps road ETA** se rank (straight-line nahi), best pe `SET lock:driver NX PX 15s`, WebSocket se offer; 15s me accept nahi → lock expire → agla candidate. Assign → accept pe ek Postgres **conditional update** driver `AVAILABLE → ON_TRIP` aur ride `ACCEPTED` ek transaction me — final guard: lost Redis lock tab bhi saaf fail (0 rows). Live tracking (async) → location Kafka → WS Gateway consumer → rider ka connection hold karne wale node (Redis registry se) → rider app, < 2s.

**Kya kahan rehta hai:** **Redis GEO** = sirf latest driver position, city-sharded — 250K writes/sec absorb, radius search sub-100 ms (geohash = sorted-set score), durability nahi chahiye. **Redis locks** = `lock:driver:{id}` 15s TTL — ek driver, ek active offer; crashed matcher TTL pe auto-release. **Postgres (rides)** = ride state machine + fare ka source of truth; conditional transitions double-assign aur illegal jumps rokti hain. **Kafka** = ek location stream, teen independent consumer groups (tracking, surge, history) + replay. **S3** = replay/disputes ke liye append-only location history, sasta, hot path se hat ke. **Maps/ETA** = road- aur traffic-aware ETA candidates rank karne ko (nadi ke us paar wale ko nahi).

## Step 7: Main flow: ride request aur matching

```mermaid
sequenceDiagram
  participant R as Rider
  participant RS as Ride Service
  participant M as Matching Service
  participant GEO as Redis GEO
  participant L as Redis Lock
  participant D as Driver
  R->>RS: POST /rides with estimateId
  RS->>M: find driver for ride 77
  M->>GEO: GEOSEARCH 2 km radius, available only
  GEO-->>M: 10 nearest drivers
  M->>M: rank by ETA from Maps
  M->>L: SET lock:driver:d1 ride77 NX PX 15000
  L-->>M: OK
  M->>D: ride offer via WebSocket
  D-->>M: accept
  M->>RS: assign d1 to ride 77
  RS->>RS: status REQUESTED to ACCEPTED, driver ON_TRIP
  RS-->>R: driver assigned, ETA 4 min
```

15 sec me accept nahi / decline → lock chhodo, list ka agla driver.

## Step 8: Data model & DB choice

Har data ka access pattern likho, aur usse sahi store apne aap niklega:

| Data | Access pattern | Store | Ye store kyun |
|---|---|---|---|
| Driver live location | 250K overwrites/sec, radius search, sirf latest, lossy OK | **Redis GEO** (city-sharded) | in-memory `GEOADD`/`GEOSEARCH`, geohash as score; durability nahi chahiye |
| Driver lock | per driver ek atomic claim, crash pe auto-release | **Redis** `SET NX PX 15s` | millisecond atomic set + native TTL — theek ek holder |
| Rides + drivers | ~1K writes/sec, strict state-machine transitions, fare | **Postgres** (scale pe city se shard) | ACID conditional updates hi safe tareeka hai transition aur double-assign rokne ka |
| Location history | append-only firehose, kabhi-kabhi read (replay/disputes) | **S3** via Kafka (batched) | sabse sasta durable store; rare reads Athena-style scan sah lete hain |
| Location event fan-out | ek stream, bahut independent readers, replay | **Kafka** | ek write se 3 consumer groups, retention replay deta hai |

```sql
rides(id PK, rider_id, driver_id, status, pickup_lat, pickup_lng, drop_lat, drop_lng,
      fare, surge_multiplier, idempotency_key UNIQUE, created_at, updated_at)
drivers(id PK, city, vehicle_type, status, rating)
```

```text
Redis GEO:   GEOADD drivers:pune:available <lng> <lat> d1
Redis hash:  driver:d1 → {status, lastSeen, rideId}
Redis lock:  lock:driver:d1 → ride77  (TTL 15s)
```

**Ek database me sab kuch kyun nahi?** Ulti zarooratein. Location ek lossy 250K/sec overwrite stream hai jaha durability bekaar aur sirf latest maayne rakhta hai — Postgres index churn aur WAL me doob jaayega, Redis GEO ise memory me free sambhal leta hai. Rides ulta: chhota volume, par har transition ACID conditional update honi chahiye — wahi cheez jo double-assign rokti hai, jo in-memory store ya wide-column NoSQL (multi-row txns kamzor) guarantee nahi kar sakte. Location speed ke liye Redis, matching correctness ke liye Postgres; kisi ek ko doosre me daalna us aadhe ko todta hai jisme wo kharab hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 250K location writes/sec kahan rakhoge?
**Kaunsi requirement:** firehose absorb karna, saath me nearby search p99 < 100 ms.

1M drivers × har 4s koi bhi store jo per location row write + B-tree update + WAL append kare (Postgres) gir jaata hai. Use **Redis GEO**, jaha driver ka geohash hi sorted-set score hai: `GEOADD` O(log N) aur jagah pe overwrite, `GEOSEARCH` radius fast lauta deta hai. **City-wise shard** (`drivers:pune`, `drivers:mumbai`) taaki koi city hotspot na bane. Do saste cuts: **ruka hua driver** har 10–15s throttle, aur **30 sec se update nahi** aaya to driver available set se hata do taaki dead phone match na ho.

*Trade-off:* Redis crash pe pichle kuch second lost — par drivers 4s me dobara bhejte hain, index khud theek ho jaata hai; durability khona throughput deta hai.

### 9.2 Nearby drivers kaise dhoondhoge?
**Kaunsi requirement:** match p95 < 10s, *road-nearest* driver ke saath, straight-line nahi.

Har driver se distance = per request 1M-row scan, bekaar. **Geohash se index karo**: lat/lng ek chhoti string (`tdr1v`) me encode hoti hai jaha shared prefix matlab nazdeeki, to radius search prefix lookup. Subtlety: **boundary case** — cell edge ke us paar ka driver paas par hash alag — isliye apna cell *aur uske 8 neighbours* search karo. (Range dikhane ko alternatives: **Quadtree** dense areas me chhote cells; Uber ka **H3** hexagons to neighbours equidistant.) Index sasta me 10–20 candidates deta hai; phir **Maps road ETA se rank**, kyunki nadi ke us paar wala driver 200 m door par road se 20 min ho sakta hai.

*Trade-off:* Maps call latency aur paisa lagta hai, isliye sirf top 10–20 rank karte ho, har paas ke driver ko nahi.

### 9.3 Ek driver ko do rides na mile
**Kaunsi requirement:** top NFR — double assign zero.

Independent matcher instances ek hi pal same driver chun sakte hain. Do guards: pehla, ek **distributed lock** — `SET lock:driver:d1 ride77 NX PX 15000` — sirf key jeetne wala instance offer kare; doosra agle candidate pe jaata hai, aur 15s TTL matcher crash ya driver na-jawab pe auto-release. Doosra, kyunki failover pe Redis lock chupchaap lost ho sakta hai, **DB conditional update final hai**: `UPDATE drivers SET status='ON_TRIP' WHERE id=d1 AND status='AVAILABLE'` — 0 rows matlab kisi aur ne driver le liya aur assign saaf fail.

*Trade-off:* Redis lock failover-safe nahi, isliye extra DB check ki keemat dete ho jo guarantee pakka karta hai.

### 9.4 Ride state machine
**Kaunsi requirement:** ride state hamesha correct, kabhi illegal jump na kare (ACID).

Ride ek defined lifecycle se guzarti hai; problem hai illegal ya out-of-order transitions rokna (ek retry `COMPLETED` ko wapas `STARTED` kar de).

```mermaid
flowchart LR
  A["REQUESTED"] --> B["MATCHING"]
  B --> C["ACCEPTED"]
  C --> D["ARRIVED"]
  D --> E["STARTED"]
  E --> F["COMPLETED"]
  B --> X["CANCELLED"]
  C --> X
  B --> N["NO_DRIVER"]
```

Har transition ko ek **guarded update** banao: `UPDATE rides SET status=? WHERE id=? AND status=<expected>`, to galat transition 0 rows chhuti aur reject ho jaati hai. Har success ek event bhi likhti hai (outbox se usi Kafka me) jo notifications aur billing chalati hai — ~1K/sec pe SQS bhi kaafi tha.

*Trade-off:* clients stale retry pe 409 handle karte hain, success maan lene ki jagah — ride state kabhi corrupt na hone ki keemat.

### 9.5 Live tracking aur surge
**Kaunsi requirement:** rider driver ko < 2s lag ke saath chalte dekhe; surge asli demand dikhaye.

Tracking ko ek position *us specific* node tak pahuchana hai jo us rider ka connection hold kiye hai: location **Kafka → WS Gateway** se behti hai, gateway rider ka node ek **Redis registry** (`conn:rider1 → node7`) me dekh ke deliver karta hai. **Surge** per geohash cell har minute demand/supply se compute hota hai; threshold se upar multiplier (jaise 1.5x) lagta hai, aur ye **fare estimate pe lock** hota hai (~2 min valid) taaki price dekhne aur book karne ke beech na badle.

*Trade-off:* Kafka hop kuch sau ms jodta hai, 2s budget me aaram se fit, aur ek stream se fully decoupled consumers deta hai.

## Step 10: Decision table (kya chuna, kyun, kya nahi)

| Decision | Kyun chuna | Kya nahi chuna, kyun |
|---|---|---|
| **Redis GEO** for live location | In-memory, 250K writes/sec, built-in radius search | **PostGIS:** itne row + index updates nahi. **Sacrifice:** durability, RAM cost |
| **Geohash / H3 cells** | Simple prefix match, easy sharding | **Har driver se distance:** 1M scan. **Quadtree:** update pe rebalance. **Sacrifice:** 8 neighbour cells bhi dekhne |
| **Redis lock with TTL** on driver | Fast, atomic `NX`, crash pe auto release | **`SELECT FOR UPDATE`:** 15 sec DB connection block. **ZooKeeper:** safe par slow. **Sacrifice:** failover pe lock loss, DB check |
| **Postgres** for rides | ACID for state machine + fare, ~1K writes/sec | **Cassandra/DynamoDB:** conditional transitions kamzor. **Sacrifice:** bade scale pe city-wise sharding khud |
| **WebSocket** for offers + tracking | Server push, < 2 sec | **Polling:** faltu requests, battery. **Sacrifice:** stateful conns, reconnect |
| **Kafka** for location stream | 250K events/sec, 3 consumer groups, replay | **SQS/RabbitMQ:** 3 queues. **Direct calls:** coupling. **Sacrifice:** cluster ops, ~100 ms hop |
| **S3** for location history | Append-only, sasta, route replay | **Cassandra:** fast reads par ek aur cluster. **Sacrifice:** slow history query (Athena) |
| **Maps service se ETA** | Road + traffic aware | **Haversine:** nadi/flyover ignore. **Sacrifice:** external call latency + cost |

## Step 11: Failures & bottlenecks

| Kya fail hua | Kya hoga | Handle kaise |
|---|---|---|
| Redis GEO node down | City ke drivers search me nahi | Replica + failover; 4 sec me drivers index rebuild |
| Driver ka network gaya | Stale location, galat match | `lastSeen` > 30 sec → available set se hatao |
| Matching crash after lock | Driver locked | Lock TTL 15 sec, auto release |
| WebSocket gateway down | Live location nahi | Reconnect doosre node, last location REST |
| Hot area (stadium ke baad) | Ek cell pe bahut requests | Surge + cell ko chhote cells me todo |
| Rider ne 2 baar tap kiya | Do rides | Idempotency-Key, `UNIQUE` constraint |

## Step 12: "Isko aur better kaise karein" (end me khud bolo)

- **Batch matching:** 2 sec window me global optimal match, greedy nearest-first ki jagah
- **Next location predict** (speed + direction) → stale location ka asar kam
- **Multi-region, city-wise stack:** ek city ka outage doosri ko na chhue
- **Trip chaining:** trip khatam hone se pehle next offer, idle time kam
- **Fraud:** GPS spoofing (impossible speed jumps)

## Step 13: Interviewer ke likely follow-up sawal

- "Location Postgres me kyun nahi?" → 250K writes/sec, sirf latest chahiye → Redis GEO (9.1)
- "Geohash boundary pe driver miss?" → apna cell + 8 neighbours
- "Do instances ne same driver chuna?" → Redis lock `NX` + DB conditional update (9.3)
- "Driver ne accept nahi kiya?" → 15 sec timeout, lock release, next driver; 3 fail ke baad radius badhao
- "Kafka kyun, SQS kyun nahi?" → 250K events/sec, 3 independent consumers + replay
- **Senior signal:** khud bolo ki hot city (Mumbai peak) ka Redis GEO shard aur matching hotspot banega; city ko geohash cells me split karke shard karo, aur Redis failover pe lock lost hone ka risk DB conditional update se cover hai.

## 2-minute recap (interview se pehle ye padho)

> Load = driver location: 1M × har 4 sec = 250K writes/sec → Redis GEO (geohash, city shards). Matching: `GEOSEARCH` 10–20 drivers → Maps ETA rank → Redis lock (`SET NX PX 15s`) → WebSocket offer. Lock + DB conditional update = ek driver ek ride. Ride = Postgres state machine. Location → Kafka (tracking, surge, S3) → WS → rider. Surge = cell demand/supply, estimate pe lock.

## Checklist

- [ ] 250K writes/sec ka estimate nikaal ke bata sakta hoon ki Postgres kyun nahi
- [ ] Redis GEO aur geohash ka nearby search (neighbour cells ke saath) samjha sakta hoon
- [ ] Driver pe distributed lock + DB conditional update se double assign rokna bata sakta hoon
- [ ] Ride state machine draw kar sakta hoon
- [ ] Live location ka path (driver → Kafka → WS → rider) explain kar sakta hoon
- [ ] Surge pricing aur ETA ka basic logic bata sakta hoon
- [ ] HLD diagram 5 min me bana sakta hoon
- [ ] Decision table ke 3 trade-offs bina dekhe bol sakta hoon
