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

**Ek line me:** rider pickup aur drop daalta hai, system paas ka free driver match karta hai, aur rider us driver ki location ko real time me apni taraf aate dekhta hai. Do forces ulti disha me kheenchti hain aur poori problem define karti hain: **lakhon drivers har ~4 second apni location push karte hain (writes ka firehose), jabki ek driver ek time pe theek ek hi rider ko offer hona chahiye (strict consistency).**

**Interviewer asal me kya dekhta hai:** kya tum do bilkul alag workloads saath chala sakte ho — ek write-heavy, lossy, in-memory geospatial stream jise durability nahi chahiye, aur ek chhota par strictly-consistent matching/ride path jo driver ko kabhi double-assign na kare — aur dono ke liye sahi storage aur coordination primitive chun sako. Saath me geo basics: location ko kaise index karo ki "nearby drivers dhoondho" fast ho, aur rider ko live updates kaise push karo.

---

## Step 1: Interviewer se ye confirm karo (3–5 min)

"Uber design karo" bahut bada hai. Pehle 3-4 min me ise un flows tak tango jo asli design weight uthate hain — location, matching, tracking — aur baaki chhodo. Neeche har jawab koi decision palatta hai, isliye draw karne se pehle poochho:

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

**Non-functional — priority order me.** Order random nahi hai; ye batata hai ki tootne pe business ko sach me kya chubhta hai:
1. **Matching consistency sabse pehle.** Ek driver ek time pe theek ek rider ko offer ho — double-assign matlab do riders samjhte hain ki wahi car aa rahi hai, jo ek visible, trust-todne wali failure hai. Isliye assignment strongly consistent hai, bhale low volume ho.
2. **Location ka scale, doosre number pe.** 1M online drivers, ~250K location writes/sec, peak ~1K ride requests/sec. Location firehose hi naive designs ko todta hai, isliye storage choice isi ke aas-paas mudhti hai.
3. **Latency, teesre pe.** Match p95 < 10 sec, live location < 2 sec, nearby search p99 < 100 ms — frozen map ya lamba "finding driver" spinner dekh ke rider churn karta hai, to ye tight hain par consistency jitni life-or-death nahi.
4. **Availability, ek jaan-boojh ki chhoot ke saath.** Location aur matching ke liye 99.99%, par location *eventually* consistent allowed — 4 second stale driver dot bilkul theek hai, aur yahi tolerance ek fast, lossy in-memory store use karne deti hai.

**CAP stance:** assignment **CP** hai — lock + DB conditional update se backed, to partition me double-assign se behtar match fail karo. Location aur tracking **AP** hain — block karne ki jagah thoda stale positions serve karte rehte hain, kyunki 4-second purana dot kabhi kisi ko nuksan nahi karta.

## Step 3: Estimation (sirf jo design badle)

Har number tabhi tak nikalo jab tak wo koi decision force na kare, phir aage badho.

- **Location write rate hi poori kahani hai.** 1M drivers har 4 second = **~250K writes/sec**. Koi disk-based database 250K sustained writes/sec nahi chahta jaha har write geospatial index bhi chhue — to location Postgres me *nahi* reh sakti. Ye ek **in-memory geo store (Redis GEO)** me jaati hai, jaha ek key ka overwrite sasta hai.
- **Data chhota hai par sirf latest maayne rakhta hai.** ~100 bytes per update = ~25 MB/sec — mamooli. Asli insight: matching ke liye humein hamesha driver ki *current* position chahiye, to har update pichli ko **overwrite** karta hai; accumulate nahi karte. Historical breadcrumbs (route replay aur disputes ke liye) **asynchronously** sasti storage me likhte hain, hot path se hat ke.
- **Booking volume location ke saamne mamooli hai.** 10M rides/day = **~120/sec** average, ~1K/sec peak. Ek SQL database ke liye ye rounding error hai, isiliye rides — jis data ko ACID transitions chahiye — aaram se **Postgres** me rehti hain jabki location nahi.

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
  DRIVER ||--|| DRIVER_LOCATION : reports
  RIDER ||--o{ RIDE : requests
  DRIVER ||--o{ RIDE : serves
  RIDER ||--o{ FARE_ESTIMATE : requests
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

Sabse simple cheez pehle banao, phir Step 3 ka har number use todo. Isse interviewer ko dikhta hai ki tum Redis GEO aur Kafka isliye uthate ho kyunki koi asli requirement ne force kiya, reflex se nahi.

**v1 — strawman.** Ek Ride Service ek Postgres ke aage. Drivers apni location ek `lat/lng` column me POST karte hain; ride request ek bounding-box query se paas ke drivers dhoondhti hai aur ek row update karke assign karti hai. Ye ~1K drivers pe sach me chalta hai — aur ye bolna dikhata hai ki tum over-build nahi karte. Ab ise ek-ek requirement se todo:

1. **250K location writes/sec Postgres ko tabah kar dete hain.** Har update ek row write + geospatial index update + WAL — Postgres 250K/sec se bahut pehle gir jaata hai. → Location ko apni **Location Service** me nikaalo jo **Redis GEO** pe tiki ho, jaha har update ek single `GEOADD` hai jo driver ki pichli position memory me overwrite karta hai. Hum sirf latest rakhte hain, to accumulate kuch nahi hota, aur durability maayne nahi rakhti kyunki lost position 4 second me dobara aa jaati hai.
2. **Do matching instances same driver utha sakte hain.** Multiple matcher instances chalte hue, do riders ki searches ek hi pal me driver `d1` chun sakti hain aur dono use offer kar sakti hain. → Redis me ek **distributed lock** (`SET lock:driver NX PX 15s`) daalo taaki sirf ek matcher kisi driver ko offer kare, aur use ek **DB conditional update** se final guard do. Ye design ka consistency-wala aadha hissa theek do jagah reh raha hai jo use enforce kar sakti hain.
3. **Rider ko aisi live updates chahiye jo server shuru kare.** Har second driver ka dot poll karna waste aur laggy hai. → Ek **WebSocket Gateway** jodo taaki server drivers ko offers aur riders ko location updates < 2 sec budget me *push* kar sake.
4. **Ek location stream bahut consumers ko feed karta hai.** Tracking ko chahiye, surge pricing ko chahiye, history ko chahiye — direct calls se fan-out sab couple kar deta hai aur write path teen-guna. → Har location event ek baar **Kafka** me publish karo; tracking, surge, aur S3 history writer teen independent consumer groups hain, aur Kafka ki retention replay deti hai.

Isi reasoning se ye architecture banta hai:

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

**Ek ride ko diagram me chalao:**
1. **Location (write-heavy, async).** Har ~4 second driver app gateway → Location Service → Redis GEO me `GEOADD` karta hai, pichli position overwrite. Wahi update ek baar Kafka me emit hota hai, jaha tracking, surge, aur history har ek use independently consume karte hain.
2. **Match.** Rider request Ride Service ko jaata hai, jo Matching Service ko call karta hai. Matching Redis GEO pe `GEOSEARCH` chala ke paas ke available drivers leta hai, unhe **Maps ki road ETA** se rank karta hai (straight-line distance se nahi), phir best driver pe `SET lock:driver NX PX 15s` leta hai. Lock ke saath wo WebSocket Gateway se offer bhejta hai. Driver 15 second me accept na kare to lock expire hota hai aur matching agle candidate pe jaata hai.
3. **Assign.** Accept pe Ride Service Postgres me ek **conditional update** karta hai — ek transaction me driver `AVAILABLE → ON_TRIP` aur ride `ACCEPTED`. Ye final, authoritative guard hai: failover pe Redis lock lost ho jaye tab bhi DB update zero rows matlab assign saaf-saaf fail.
4. **Live tracking (async).** Driver location Kafka → WS Gateway consumer → rider ka connection hold karne wale node (Redis registry se) → rider app, 2 second ke andar. Surge aur S3 history writer bas isi stream ke doosre consumers hain.

**Kya kahan rehta hai, aur kyun:**
- **Redis GEO** — sirf latest driver position, city-wise sharded. Ye 250K writes/sec absorb karta hai aur radius search sub-100 ms me deta hai kyunki geohash hi sorted-set score hai; ise durability nahi chahiye kyunki positions lagataar dobara aati hain.
- **Redis locks** — `lock:driver:{id}` 15s TTL ke saath, to ek driver saare matcher instances ke paar ek active offer se map hota hai, aur crashed matcher TTL khatam pe driver auto-release kar deta hai.
- **Postgres (rides)** — ride state machine aur fare ka source of truth. Yahin ACID maayne rakhta hai: conditional transitions hi asal me double-assign aur illegal state jumps rokti hain.
- **Kafka** — ek location stream, teen independent consumer groups (tracking, surge, history) + replay. Ye direct calls ya SQS se karna matlab firehose ko teen alag write paths me baantna.
- **S3** — route replay aur disputes ke liye append-only location history; sasta, hot path se hat ke.
- **Maps / ETA** — external road- aur traffic-aware ETA, candidates rank karne ko taaki hum us driver ko na bhejein jo physically paas hai par nadi ke us paar.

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

**Sab kuch ek database me kyun nahi?** Dono workloads ki ulti zarooratein hain. Location ek lossy, 250K/sec overwrite stream hai jaha durability bekaar hai aur sirf latest value maayne rakhti hai — Postgres index churn aur WAL me doob jaayega, jabki Redis GEO ise memory me free me sambhal leta hai. Rides bilkul ulta hain: chhota volume, par har transition ek ACID conditional update honi chahiye, kyunki wahi cheez driver ko do baar assign hone se rokti hai — aur yahi wo cheez hai jo ek in-memory store ya wide-column NoSQL (multi-row transactions kamzor) guarantee nahi kar sakte. To location speed ke liye Redis me aur matching correctness ke liye Postgres me; kisi ek ko doosre ke store me daalna us aadhe ko todta hai jisme wo kharab hai.

## Step 9: Deep dives (interviewer yahin pressure dalega)

### 9.1 250K location writes/sec kahan rakhoge?
**Kaunsi requirement:** write firehose absorb karna, saath me nearby search p99 100 ms ke neeche.

Problem volume ka hai: 1M drivers har 4 second update karein matlab koi bhi store jo per location ek row write, ek B-tree index update, aur ek WAL append kare — yaani Postgres — gir jaata hai. Approach hai **Redis GEO**, jaha driver ka geohash hi sorted-set score hai: `GEOADD` O(log N) aur jagah pe overwrite, aur `GEOSEARCH` radius fast lauta deta hai. Ek city ko hotspot banne se rokne ko hum **city-wise shard** karte hain (`drivers:pune`, `drivers:mumbai` alag keys/nodes). Do saste optimisations load aur ghataati hain: **ruka hua driver** har 10–15 sec pe throttle, aur jis driver ka **30 sec se update nahi** aaya use available set se hata do taaki hum kabhi aise phone ko match na karein jo network se gir gaya.

*Trade-off:* Redis crash pe pichle kuch second ki positions lost — par drivers 4 second me dobara bhejte hain, to index khud theek ho jaata hai, isliye yahan durability khona throughput ke liye acceptable keemat hai.

### 9.2 Nearby drivers kaise dhoondhoge?
**Kaunsi requirement:** match p95 < 10 sec, wo bhi *road-nearest* driver ke saath, straight-line-nearest nahi.

Naive approach — har driver se distance nikaalo — per request 1M-row scan hai aur bekaar. Approach hai **geohash se index karna**: lat/lng ek chhoti string (`tdr1v`) me encode hoti hai jaha shared prefix matlab physical nazdeeki, to radius search ek prefix lookup ban jaata hai. Ek subtlety jo bolni chahiye wo hai **boundary case** — cell edge ke theek us paar ka driver paas hai par uska hash alag — isliye apna cell *aur uske 8 neighbours* search karo. (Range dikhane ko alternatives bolo: ek **Quadtree** dense areas me chhote cells use karta hai; Uber ka **H3** hexagons use karta hai to saare neighbours equidistant.) Geo index sasta me 10–20 candidates deta hai; phir unhe **Maps road ETA se rank** karo, kyunki nadi ke us paar wala driver 200 m door par road se 20 minute ho sakta hai.

*Trade-off:* Maps call latency aur paisa lagta hai, isliye sirf top 10–20 candidates rank karte ho, har paas ke driver ko nahi.

### 9.3 Ek driver ko do rides na mile
**Kaunsi requirement:** top NFR — double assign zero.

Problem ye hai ki independent matcher instances ek hi pal me same driver chun sakte hain. Approach hai do layers pe do guards. Pehla, ek **distributed lock**: `SET lock:driver:d1 ride77 NX PX 15000` — sirf wahi instance jo key jeete us driver ko offer kare; doosra instance key liya hua dekh ke agle candidate pe jaata hai, aur 15s TTL matcher crash ya driver na-jawab pe driver auto-release kar deta hai. Doosra, kyunki failover pe Redis lock chupchaap lost ho sakta hai, **DB conditional update final truth hai**: `UPDATE drivers SET status='ON_TRIP' WHERE id=d1 AND status='AVAILABLE'` — 0 rows matlab kisi aur ne driver pehle le liya aur assign saaf-saaf fail.

*Trade-off:* Redis lock failover pe perfectly safe nahi, isliye tum jaan-boojh ke extra DB check ki keemat dete ho jo guarantee ko pakka karta hai.

### 9.4 Ride state machine
**Kaunsi requirement:** ride ka state hamesha correct aur kabhi illegal jump na kare (ACID).

Ride ek single row flip nahi hai; ye ek defined lifecycle se guzarti hai, aur problem hai illegal ya out-of-order transitions rokna (ek retry `COMPLETED` ride ko wapas `STARTED` kar de).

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

Approach hai har transition ko ek **guarded update** banana: `UPDATE rides SET status=? WHERE id=? AND status=<expected>`, to galat transition bas koi row nahi chhuti aur reject ho jaati hai. Har successful transition ek event bhi likhti hai (outbox se usi Kafka me) jo notifications aur billing chalati hai — ~1K/sec pe ye volume itna chhota hai ki SQS bhi kaafi tha.

*Trade-off:* clients ko stale retry pe 409 handle karna padta hai, success maan lene ki jagah — yahi ride state kabhi corrupt na hone ki keemat hai.

### 9.5 Live tracking aur surge
**Kaunsi requirement:** rider driver ko < 2 sec lag ke saath chalte dekhe; surge asli demand dikhaye.

Tracking ki problem hai ek position ko driver se *us specific* node tak pahuchana jo us rider ka connection hold kiye hai. Approach: location **Kafka → WS Gateway** se behti hai, aur gateway rider ka node ek **Redis registry** (`conn:rider1 → node7`) me dekh ke deliver karta hai. **Surge** per geohash cell har minute demand/supply ratio se compute hota hai; threshold se upar multiplier (jaise 1.5x) lagta hai, aur zaroori baat — ye **fare estimate pe lock** hota hai (~2 min valid) taaki price dekhne aur book karne ke beech na badle.

*Trade-off:* Kafka hop kuch sau millisecond jodta hai, jo 2-second budget me aaram se fit baithta hai aur ek stream se fully decoupled consumers (tracking, surge, history) deta hai.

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
