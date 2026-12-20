# Search arena: results

Two architectures for search over a person's data, run side by side on timers on
one machine, over real HTTP on 127.0.0.1.

- **A1, A2: one custom backend per app.** Each app (notes, events, contacts,
  tasks, later bookmarks) is its own Deno HTTP service with its own SQLite
  database, its own membership table and its own
  `GET /api/<app>/search?place=&q=&limit=`. A1 matches `LIKE '%q%'` over the
  stored columns; A2 keeps an FTS5 table in the same transaction as every write
  (each word a prefix, the place as a token). The omnibar sends one request per
  (app × place) the person reaches, in parallel, and merges.
- **B-FTS5, B-ES, B-Neo4j: one b3nd node.** b3nd-move 0.21's `httpApi` and
  `HttpClient` (JSR), one SQLite store, `declaredSearch` over FTS5,
  Elasticsearch 8.15 or Neo4j 5. Each app ships a declaration
  (`apps/<app>/declaration.json`); events are bytes in their own schema, read
  through a registered decoder. `followStore` keeps each index in step. A door
  checks every locator's `literalScope` against the key's roots and the index it
  names against the key's grants. The omnibar sends one `read` per settled
  keystroke, one locator per grant. B writes records over HTTP; B deletes in the
  node's own process (see "How B deletes" below; round 1's tables were measured
  with an earlier workaround and are to be rerun).
- **B0: a client that fans out unpaged finds and matches locally.** One `read`
  of one unpaged `<place>/<app>/**?fn=find` per target against a b3nd node with
  no search, then a case-insensitive substring match over the decoded records.
  Each collection also holds a listing fold that repeats its children at the
  parent (`<app>/_fold`); every declaration leaves it out, and a B0 read carries
  it.

## Run it

```sh
cd bench/arena
# Neo4j for B-Neo4j (the arena never touches any other container):
podman run -d --name b3nd-search-neo4j-arena -p 127.0.0.1:7478:7474 \
  -p 127.0.0.1:7691:7687 -e NEO4J_AUTH=none neo4j:5
# Elasticsearch: the shared one at http://127.0.0.1:9200 (indexes arena-*).
deno task arena --port=8790            # dashboard: http://127.0.0.1:8790/
deno task arena --scale=5 --port=8790  # 5× the orgs
deno task arena --suite=strategies --port=8790  # the routing strategies
deno task nested && deno task arena --move=nested --port=8790  # nested bytes
deno run -A driver/report.ts results/<run>.json   # tables from a run
```

Knobs (all flags): `--scale` (orgs = 2 × scale), `--duration` (s live, 240),
`--typists` (8), `--key-ms` (120), `--debounce-ms` (250), `--write-ms` (one op
per app every 250 ms), `--probe-ms`, `--fail-ms` (15000), `--timeout-ms`
(10000), `--engines=fts5,es,neo4j`, `--es-refresh=true|false|wait_for`,
`--b0=on|off`, `--failures=on|off`, `--fifth=on|off`, `--hold=on` (keep it up
after the run), `--suite=engines|strategies`, `--move=released|nested`. A run
writes `results/<run>.json`; the run drops its Elasticsearch indexes when it
ends.

## The world

Per org: 40 people, 6 team spaces. Person 1 of each org holds 2,000 notes, 3,000
events (each with a `{id}.status` leaf, one in ten with a link: 3,300 leaves),
300 contacts and 400 tasks; the 39 others hold about 150 records each; each team
holds 300. A typical person reaches 2 to 6 places (their own and 1 to 5 teams);
person 4 reaches 20 (own, all 6 teams, 13 colleagues). Default scale: 2 orgs,
26,700 records, 37,787 outputs with leaves. 5×: 10 orgs, 133,500 records,
188,796 outputs. Scale adds orgs, so a person's own data stays the same size and
every shared index grows five times.

Timers: 8 typists (3 typical and 1 heavy per org for the first two orgs) type
names (half of them typed without their accent), topic words, dates and "topic
na", a key every 120 ms, now and then a pause; a search goes out 250 ms after
the last key. Each settled keystroke goes to one architecture, in rotation. A
stale answer is dropped by a flag; its read still runs and is counted. Writers:
each app puts, edits or deletes (50/35/15) a record every 250 ms for a random
person, applied to every architecture, in order, retried until accepted.
Freshness probes: per architecture, write a note holding a new word, search
every 25 ms until it is found, delete it, search until it is gone.

Machine: one laptop (8 cores, arm64), Deno 2.9.1. Every process, the shared
Elasticsearch container, the Neo4j container and the driver share it, so the
numbers are relative, not deployment numbers. Elasticsearch is shared with other
agents' work.

## What each number is

- **e2e**: wall ms from the settled keystroke's search going out to every answer
  merged in the client, including the client's decoding. p50/p95 over settled
  keystrokes that every target answered, outside failure and fifth-app windows.
- **node**: the `server-timing` ms of the slowest server that answered (for A,
  the slowest of the fan-out).
- **requests**: HTTP requests per settled keystroke. **targets**: (app × place)
  pairs asked.
- **sent / received**: request line, headers and body; response status line,
  headers and body. TCP framing not counted.
- **row bytes before encoding**: URI plus payload bytes of the rows answered (A:
  the JSON body).
- **freshness**: ms from a write's acknowledgement to the first search that
  finds it (and from a delete's to the first that does not).
- **correctness**: after the run, writers stopped and followers in step, 16
  people × 14 queries, every match in every (app × place), compared with the
  driver's own record of every write, read through each declaration and
  `matches` (the b3nd definition: every search word starts a word of the record,
  folded).

## Headline

B0 is run beside the others in the full runs, and its load (13 MB answers, 18 %
of a core in its node, its parsing) slows every process on the machine. So the
A-against-B comparison is taken from runs without B0
(`results/scale1-no-b0.json`, `results/scale5-no-b0.json`: same world, same
typists, 180 s, no failures, no fifth app). B0's own numbers come from the full
runs (`results/scale1.json`, `results/scale5.json`), where everything ran.

Per settled keystroke, default scale (2 orgs):

|                     | e2e p50 / p95 ms | node p50 / p95 ms | heavy typist e2e p95 ms | requests        | received              | freshness p50 / p95 ms |
| ------------------- | ---------------- | ----------------- | ----------------------- | --------------- | --------------------- | ---------------------- |
| A1 (LIKE)           | 2.3 / 9.2        | 0.4 / 2.0         | 16                      | 32.0 (80 heavy) | 13.2 KB               | 0.5 / 1.7              |
| A2 (FTS5 per app)   | 2.7 / 15         | 0.5 / 1.6         | 22                      | 31.9 (80 heavy) | 11.2 KB               | 0.5 / 1.7              |
| B-FTS5              | 8.3 / 42         | 6.6 / 35          | 59                      | 1               | 67.0 KB               | 0.8 / 2.3              |
| B-ES (refresh true) | 9.2 / 37         | 7.5 / 30          | 55                      | 1               | 70.2 KB               | 33 / 63                |
| B-Neo4j             | 14 / 79          | 13 / 74           | 555                     | 1               | 65.6 KB               | 36 / 52                |
| B0 (full run)       | 322 / 1,948      | 133 / 675         | 2,677                   | 1               | 13.2 MB (p95 28.9 MB) | 7.1 / 491              |

Per settled keystroke, 5× scale (10 orgs):

|                     | e2e p50 / p95 ms | node p50 / p95 ms | heavy typist e2e p95 ms | requests        | received              | freshness p50 / p95 ms |
| ------------------- | ---------------- | ----------------- | ----------------------- | --------------- | --------------------- | ---------------------- |
| A1 (LIKE)           | 3.0 / 15         | 0.6 / 3.1         | 19                      | 32.0 (80 heavy) | 11.4 KB               | 0.6 / 2.0              |
| A2 (FTS5 per app)   | 4.4 / 22         | 1.0 / 5.3         | 46                      | 31.8 (80 heavy) | 10.9 KB               | 0.6 / 3.3              |
| B-FTS5              | 10 / 61          | 8.4 / 56          | 138                     | 1               | 51.1 KB               | 0.7 / 3.1              |
| B-ES (refresh true) | 11 / 51          | 9.6 / 44          | 91                      | 1               | 64.4 KB               | 34 / 66                |
| B-Neo4j             | 19 / 94          | 17 / 91           | 249                     | 1               | 49.0 KB               | 34 / 49                |
| B0 (full run)       | 305 / 2,542      | 113 / 633         | 3,055                   | 1               | 12.6 MB (p95 26.9 MB) | 6.4 / 760              |

Share of settled keystrokes over the proposed budgets (node > 50 ms; e2e > 150
ms), runs without B0: A1 and A2 0 % and 0 % at both scales; B-FTS5 3 % and 0 %
(1×), 6 % and 0 % (5×); B-ES 0 % and 0 %, 3 % and 0 %; B-Neo4j 8 % and 4 %, 10 %
and 3 %. In the full runs, with B0's load on the machine, B-FTS5 was 12 % and 3
% (1×) and B-Neo4j 44 % and 20 % (5×).

Every B answer was exact (6,790 of 6,790 targets at both scales, and 5,432 of
5,432 in the runs without B0), and so was A2. A1 and B0, which match a
substring, differed on half the targets: 83,705 to 93,921 rows too many (a
one-letter search finds the letter anywhere) and 59 to 198 too few (`farpun`
does not find `Farpün`, since SQLite's `LIKE` folds ASCII only, and a
case-insensitive substring does not fold accents).

What B0 carries that no search reads, from the seeded world (default scale,
before any write): for person 1 (4 places) one keystroke reads 10,213 rows,
1,037 KB of records, 240 KB of status and link leaves (3,300 of the rows), and
950 KB of listing folds in 16 rows, each repeating its collection. Folds are 43
% of the row bytes for every typist (44 % for the smaller reaches), and the
wire's JSON encoding multiplies all of it by about eight. The B nodes never read
a fold or a leaf: each declaration's `except` and `covers` leave them out, and a
search reads its index.

The full runs, with B0, failures and the fifth app, are in full at the end.

## The fifth app

Bookmarks (title, url) was added to both architectures in one commit, `3e67de7`:

| file                              | lines | for                                                   |
| --------------------------------- | ----- | ----------------------------------------------------- |
| `apps/bookmarks/model.ts`         | 14    | both: the record shape and its codec (the app itself) |
| `apps/bookmarks/a-service.ts`     | 8     | A: the new backend service                            |
| `apps/bookmarks/declaration.json` | 7     | B: the declaration                                    |
| `apps/registry.ts`                | +2 −1 | both: the app is listed                               |

The A service is 8 lines only because A's apps share a 268-line kit (`a/kit.ts`:
HTTP, SQLite, FTS5 upkeep, membership, auth, search) that a team with several
custom backends ends up writing. Without it, the fifth app is a copy of that
kit.

Deploy steps, mid-run (the arena does each of them, timed):

- **A**: start two new processes (one per flavour), each with a new port and a
  new SQLite database; copy the membership table into each (every app keeps its
  own); add the new endpoint to the omnibar, whose fan-out grows by one request
  per place: 4 → 5 per place, so the heavy typist goes from 80 to 100 requests
  per keystroke. Deploy to findable: 0.3 s (1×), 0.5 to 0.9 s (5×).
- **B**: no new process and no restart. The app writes its declaration (one
  output under `mutable://arena/apps/bookmarks/`) and its records; the operator
  grants `arena.bookmarks@1` to the keys (a reloaded grants file). The node sees
  the declaration, `declare`s it and starts a follower whose sweep is the
  `fill`; until the fill ends, a search naming it is refused, never answered
  part-filled. The omnibar adds one locator per place to the same single read.
  Deploy to findable: B-FTS5 1.3 s, B-ES 9.6 s, B-Neo4j 11.3 s at 1×; 6.8 s,
  63.6 s and 67.3 s at 5×. The fill reads every record under the prefix, not
  only bookmarks; Neo4j sweeps its whole graph again (see below).

## Failure isolation

Each failure lasted 15 s, then the process was restarted (or the container
unpaused).

| what failed                      | what the omnibar showed (1×)                                                                                            | (5×)                       | coming back                                                                                                             |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| A2's events backend killed       | 16 of 19 keystrokes: every other app's results, events missing ("tcp connect error: Connection refused"); e2e p50 15 ms | 13 of 18 partial, same     | restart to ready 0.3 s (0.5 s at 5×)                                                                                    |
| B-FTS5 node killed               | 17 of 19 keystrokes: nothing at all, for every app ("TransportError"); fails fast (p50 1.3 ms)                          | 22 of 23 nothing           | restart to serving 2.1 s (4.2 s at 5×): every index is declared and filled again, a sweep of every record               |
| Neo4j container paused (node up) | 6 of 18 keystrokes: nothing after a 10 s timeout; 12 answered once it was unpaused, after up to 10 s; e2e p50 6.2 s     | 7 of 20 nothing, p50 6.8 s | writes went on being accepted; 496 changes waited in the follower and drained 1.2 s after unpause (499 and 0.4 s at 5×) |

A loses one app at a time and the others answer. B loses everything at once when
its node goes, and when the engine behind it stalls, the one read hangs until
the client gives up: no partial answer, no "events are missing".

## Elasticsearch `refresh`, behind a follower

`results/es-refresh-*.json`, default scale, 60 s each (B0 running):

| `refresh`  | write acknowledged → findable p50 / p95 ms | delete → gone p50 ms | first fill (4 indexes) | ES CPU mean |
| ---------- | ------------------------------------------ | -------------------- | ---------------------- | ----------- |
| `false`    | 577 / 707                                  | 1,022                | 3.6 s                  | 23 %        |
| `true`     | 36 / 91                                    | 42                   | 6.0 s                  | 51 %        |
| `wait_for` | 1,585 / 1,690                              | 2,049                | 235 s                  | 19 %        |

`true` is the arena's choice: tens of milliseconds, paid in Elasticsearch CPU
(89 % mean in the full run against 23 % with `false`). `wait_for` behind a
follower waits about a second per round, and a sweep is hundreds of rounds.

## Round 2: deletes, bytes, routing

Round 2's runs (`results/round2/`) shared the machine with other agents' Neo4j
containers: the load average stayed between 14 and 17 on 8 cores throughout.
Every number in this section is slower than it would be on a quiet machine.
Compare rows within one table; each table is one run, with the architectures
interleaved keystroke by keystroke.

### How B deletes

b3nd-move's HTTP binding carries no delete, on purpose: a payload is always
bytes, and a sender cannot make a node forget. So a delete does not leave the
client. In the arena each b3nd node runs the app's server-side worker in its own
process, beside the store, and that worker removes records on the same
`SaveClient` every write goes through, so the followers see the delete as they
see a write (`b/node.ts`, `removals()`). The driver hands the worker its jobs on
the process's stdin (one JSON line per removal, one acknowledgement line back):
that pipe stands in for the app's own job queue and is not a b3nd binding.
Records are still written over HTTP `receive`, as a client writes them. Under a
rig, the driver sends the removal to the node whose URI pattern owns the record,
using the same patterns the rig routes by.

What this means against A: A deletes over its own HTTP API (`POST /delete`), one
request from the client; B deletes without a network hop, so B's delete
acknowledgement and its delete freshness (delete → gone) start from a cheaper
point than A's. Writes and searches are comparable as before. In a real
deployment the worker's queue would be a hop of its own (a queue, an internal
call), so the cost moves, it does not vanish.

### Bytes: b3nd-move 0.21 against the nested-bytes branch

`results/round2/engines-s1-released.json` and `engines-s1-nested.json`: the same
world at 1×, B0 and all three engines, 240 s each. `--move=nested` runs every
node and client on branch `fix/nested-bytes-all-transports` (9f18cd9), whose
client asks for nested frames
(`Accept: application/octet-stream;
outputs-frame=2`). Received per settled
keystroke:

|                | rows before encoding | 0.21 mean / p95 | nested mean / p95 | e2e p50 / p95 ms, 0.21 | nested        |
| -------------- | -------------------- | --------------- | ----------------- | ---------------------- | ------------- |
| B-FTS5         | 7.0 – 8.6 KB         | 56.6 / 178.2 KB | 18.2 / 72.8 KB    | 37 / 219               | 61 / 298      |
| B-ES           | 6.8 – 8.6 KB         | 54.9 / 166.5 KB | 18.1 / 69.9 KB    | 93 / 535               | 142 / 941     |
| B-Neo4j        | 7.7 – 7.9 KB         | 60.9 / 251.9 KB | 17.3 / 62.7 KB    | 129 / 2,303            | 211 / 1,238   |
| B0             | 1.5 MB               | 12.8 / 27.2 MB  | 8.0 / 16.4 MB     | 1,094 / 4,075          | 1,142 / 5,831 |
| A2 (reference) | 7.7 / 6.4 KB         | 11.9 KB         | 10.7 KB           | 17 / 143               | 25 / 129      |

- **Bytes fall by two thirds for search answers.** A search's rows now cross as
  bytes; what is left over A's size is the frame and HTTP overhead of one
  response against A's JSON. B0's node time halves (280 → 138 ms p50): it no
  longer stringifies megabytes.
- **Latency did not improve in this run.** Every architecture, A included, was
  slower in the second run than in the first (A2 p50 17 → 25 ms); the machine's
  load moved more than the encoding saved.
- **Large listings still cross as JSON.** An unpaged find past the store's page
  of 1,000 rows (a person's 2,001 notes, 6,335 event rows) came back as
  `{"0":…}` rows even with the ask; 303 contacts and 402 tasks came back as
  bytes. A find with `limit=1000` nests, `limit=1500` does not. That is why B0
  keeps 8 MB. Worth a look on the branch before it is released.
- **One trap, fixed in the arena.** A local folder whose `deno.json` names
  `@bandeira-tech/b3nd-move@0.21.0` replaced the JSR package itself, so a first
  attempt ran the branch for both flavours. `deno task nested` copies the
  branch's `src/` into `.cache/` without its `deno.json`.

### Routing strategies

Each strategy is a b3nd rig in front of search nodes, and the routing rule is
only URI patterns given to b3nd-core's `Rig` (`driver/strategies.ts`,
`b/rig.ts`); no strategy has code per app. The client sends one read to the rig;
the rig sends each locator to the node whose pattern accepts it and each write
to every node whose pattern accepts it.

- **S-shared**: one node, `mutable://arena/orgs/**` and
  `mutable://arena/apps/**`.
- **S-app**: a node per app, `mutable://arena/orgs/*/*/<app>/**` (and the app's
  declarations).
- **S-engine**: a node per engine: notes, tasks and bookmarks on FTS5, contacts
  on Elasticsearch, events on Neo4j. A declaration cannot say its engine
  (`parseDeclaration` refuses keys it does not know), so the placement sits
  beside it, in the strategy.
- **S-shard2, S-shard4**: places spread over 2 or 4 nodes by a hash of the
  place, one pattern per place (`mutable://arena/orgs/o01/u07/**`); declarations
  go to every shard. b3nd's patterns have whole segments and `**`, so a hash
  cannot be a pattern: the rule is computed once and written out as one pattern
  per place (82 at 1×, 410 at 5×).
- **Co-located** is not a separate row: in every strategy each node holds the
  records of its range and their index together, so a shard's follower and fills
  see only its range. A search node apart from the store it indexes would need
  to follow writes made in another process, and `followStore` follows only
  writes made through a client in its own process.

The suite runs A2 and the five strategies side by side, every write applied to
each (`results/round2/strategies-s1.json`, `strategies-s5.json`, 240 s each).

At 1× (2 orgs):

|          | e2e p50 / p95 ms | typical p95 | heavy p95 (node p95) | node requests in the rig | processes     | CPU % (sum) | RSS MB (sum) | freshness p50 / p95 ms | start: seed and fill |
| -------- | ---------------- | ----------- | -------------------- | ------------------------ | ------------- | ----------- | ------------ | ---------------------- | -------------------- |
| A2       | 11 / 97          | 95          | 133 (14)             | – (34.7 requests)        | 5             | 3.6         | 313          | 1.1 / 20               | 0.9 s                |
| S-shared | 32 / 304         | 188         | 464 (424)            | 1.0                      | 2             | 8.7         | 274          | 2.6 / 34               | 5.5 s                |
| S-app    | 22 / 193         | 131         | 265 (234)            | 4.3                      | 6             | 11.2        | 501          | 2.8 / 15               | 3.1 s                |
| S-engine | 47 / 314         | 278         | 970 (947)            | 3.0                      | 4 + ES, Neo4j | 9.8         | 406          | 3.2 / 39               | 23.9 s               |
| S-shard2 | 25 / 238         | 121         | 313 (268)            | 1.9                      | 3             | 9.5         | 344          | 2.7 / 24               | 3.3 s                |
| S-shard4 | 20 / 144         | 135         | 144 (137)            | 3.0                      | 5             | 10.4        | 558          | 2.8 / 54               | 3.7 s                |

At 5× (10 orgs, 133,500 records):

|          | e2e p50 / p95 ms | typical p95 | heavy p95 (node p95) | node requests in the rig | processes     | CPU % (sum) | RSS MB (sum) | freshness p50 / p95 ms | start: seed and fill |
| -------- | ---------------- | ----------- | -------------------- | ------------------------ | ------------- | ----------- | ------------ | ---------------------- | -------------------- |
| A2       | 21 / 270         | 255         | 405 (74)             | – (31.7 requests)        | 5             | 5.9         | 300          | 2.9 / 57               | 2.5 s                |
| S-shared | 64 / 668         | 311         | 1,635 (1,510)        | 1.0                      | 2             | 16.0        | 347          | 5.7 / 84               | 22.4 s               |
| S-app    | 40 / 308         | 235         | 1,410 (1,369)        | 4.2                      | 6             | 20.4        | 590          | 6.0 / 135              | 10.1 s               |
| S-engine | 92 / 915         | 758         | 1,017 (915)          | 3.0                      | 4 + ES, Neo4j | 15.7        | 480          | 4.7 / 63               | 118.7 s              |
| S-shard2 | 55 / 394         | 286         | 523 (455)            | 1.9                      | 3             | 16.6        | 418          | 5.4 / 50               | 15.0 s               |
| S-shard4 | 55 / 237         | 224         | 458 (350)            | 3.0                      | 5             | 18.8        | 1,025        | 5.3 / 43               | 11.9 s               |

Every strategy answered exactly (6,790 of 6,790 targets at both scales). "Start"
is spawn to serving for the strategy's slowest node: seeding its records and
filling its indexes. S-engine's is Neo4j's fill. If the client sent one read per
node instead of the rig fanning out, its requests per keystroke would be the
rig's fan-out column (1 to 4.3), against A's 32.

A new app (bookmarks) while running: the declaration is acknowledged and every
node that declared it serves it within 1 to 56 ms at 1× and 18 to 230 ms at 5×,
since the app has no records yet and an FTS5 fill reads only the app's own
collections. Writing its 2,840 records (14,200 at 5×) through the rig then took
4.4 to 5.7 s (28.9 to 42.7 s at 5×), fastest on S-shard4 and slowest on
S-shared. A2's new backend was findable in 0.3 s (0.6 s), loading its rows from
a file.

Failure drills, every strategy at once, 15 s each: the node holding the first
org's notes was killed, then stalled (`SIGSTOP`), then the Neo4j container was
paused under S-engine. Keystrokes that showed nothing, of those in the window:

|          | kill, 1×             | kill, 5×             | stall, 1×                      | stall, 5×           |
| -------- | -------------------- | -------------------- | ------------------------------ | ------------------- |
| A2       | 0 of 21 (16 partial) | 0 of 31 (16 partial) | 0 of 20 (7 partial after 10 s) | 0 of 19 (7 partial) |
| S-shared | 18 of 20             | 26 of 29             | 7 of 19                        | 10 of 18            |
| S-app    | 17 of 20             | 18 of 26             | 3 of 18                        | 6 of 19             |
| S-engine | 16 of 21             | 20 of 28             | 7 of 19                        | 4 of 17             |
| S-shard2 | 15 of 21             | 21 of 29             | 7 of 20                        | 6 of 19             |
| S-shard4 | 12 of 21             | 14 of 28             | 5 of 20                        | 4 of 20             |

Pausing Neo4j emptied 5 of 19 (1×) and 12 of 26 (5×) of S-engine's keystrokes
after a 10 s wait. Routing does not isolate a failure by itself: b3nd-core's
`Rig.read` sends each node its locators and fails the whole read when any node
fails, so a person whose places touch the dead node sees nothing, as under one
node. Sharding shrinks how many people that is: with 4 shards half of the
keystrokes still answered in full. A rig that answered per locator, as
`fix/search-partial` does for a node, would turn "nothing" into "everything but
notes", as A shows. Two more things the rig taught:

- `await rig.receive(...)` is an unsettled ack, by design in b3nd-core: it
  resolves when the rig's pipeline has accepted the write, and the routes to the
  nodes settle in the background, their outcomes reported as events on the
  operation handle. A writer that takes that ack as "stored" loses a write to a
  dead node without knowing (52 targets came out wrong in a first run that did).
  The arena's rig uses the core API for the settled outcome: it awaits
  `op.settled`, listens for `route:error` on the handle, and refuses what a
  route refused, so the writer tries again (`b/rig.ts`).
- A stalled node holds every read that reaches it until the client's 10 s
  timeout, on A as on B; A still shows the other apps when the timeout fires.

### Recommendations

From the two tables above, on this machine:

- **One shared node** is the simplest and cheapest (2 processes, 274 to 347 MB),
  but it serves the widest reader worst: a person reaching 20 places took 464 ms
  p95 at 1× and 1,635 ms at 5×, and a restart refills everything (5.5 s, 22.4
  s). Use it while the widest reader's node p95 stays inside the budget, which
  on this machine was already not the case at 1×.
- **Shard by place** is the strategy to grow into. Four shards kept the heavy
  reader at 144 ms (1×) and 458 ms (5×) p95, the best of the five; a dead shard
  emptied half as many keystrokes as a dead shared node; each shard's start is
  its own range (11.9 s at 5× against 22.4 s). It costs nodes: 5 processes and 1
  GB at 5× against 347 MB. Going from 2 to 4 shards helped the tail (p95 394 →
  237 ms at 5×) and not the median, which the rig's fan-out (1.9 → 3.0) offsets.
- **Per app** helps typical readers (p95 131 to 235 ms) and costs a process per
  app, but a heavy reader's notes and events still land on one node each, so its
  tail at 5× (1,410 ms) is close to the shared node's. It also does not survive
  a dead app node any better than one node does, until the rig answers per
  locator.
- **Per engine** only when an app needs an engine's own strength. It was the
  slowest on every measure here, it starts as slow as its slowest engine (Neo4j:
  118.7 s at 5×), and it adds that engine's failure modes (a paused Neo4j
  emptied 12 of 26 keystrokes).
- **When to reshard.** Watch the node p95 of the widest readers and the time a
  node takes to start (seed and fill). Reshard when either passes what the
  omnibar can bear: here, the budget of 50 ms node p95 was passed by every
  strategy under this load, and every strategy took more than 10 s to start at
  5×. Since the rule is URI patterns, a new layout is a new routes file and the
  new nodes' fills; the arena did not measure moving a place's records from one
  shard's store to another, which a reshard of existing data needs and b3nd-save
  has no tool for.
- **Before any of it**: answer per locator in the rig, so that routing buys the
  isolation A has, and ship nested bytes, which cut B's answers by two thirds.

### Dashboard

Event times are seconds since the run started (they were relative to the live
phase, so setup showed negative). The process table spans the full width, and on
a phone (390 px) the cards stack, the port column is dropped and every other
column shows. The palette now has 8 slots, validated light and dark (all checks
pass; light-mode contrast relief is the table view and the direct labels). A
series takes its slot from its place in the run, so a strategies run and an
engines run each keep their colors fixed.

## Where b3nd loses, worst first

1. **Bytes on the wire, and what the client pays to read them.** b3nd-move 0.21
   carries a search's rows as one JSON slot, so each payload byte arrives as
   `"123":45,`: B answers 49 to 70 KB per keystroke for 6 to 9 KB of rows, where
   A sends 11 to 13 KB for its own five rows per target. B0 carries 1.6 MB of
   rows as 13.2 MB (28.9 MB p95). Part of B's e2e above its node time is this
   decoding. The fix (nested frames) is on b3nd-move branches
   (`fix/listing-bytes-over-http`), not released.
2. **One node is one failure.** Kill it and the omnibar shows nothing for every
   app; A shows four apps of five. Coming back means declaring and filling every
   index again, a sweep of every record (2.1 s at 1×, 4.2 s at 5× for FTS5),
   because no store here keeps a change log.
3. **An engine that stalls stalls the whole read.** With Neo4j paused, the node
   stayed up, kept accepting writes and returned nothing for 10 s per keystroke.
   One locator waiting holds every other locator's answer; nothing marks a
   locator as failed and answers the rest.
4. **Latency per keystroke is higher, and it grows with the person's reach.**
   One process answers every locator of the read; `ftsSearch` answers them one
   after another. Without B0, B-FTS5's p50 is about 3 times A's, and its node
   p95 for the heavy typist (20 places × 4 apps) is 56 ms against A's 2.6 ms per
   request, run in parallel over eight processes. At 5× the heavy typist's node
   p95 is 137 ms on B-FTS5 and 244 ms on B-Neo4j, against 5.6 ms for A2. Neo4j
   is the most uneven: 552 ms node p95 for the heavy typist at 1×, and in the
   full 5× run, under B0's load, one- and two-letter searches took 2.2 and 2.7 s
   p95. In the runs without B0 neither A flavour put one keystroke over 50 ms
   node or 150 ms e2e.
5. **Adding an index costs a sweep of everything.** A follower's fill lists
   every record under the prefix, whatever the declaration covers. Elasticsearch
   then takes a delete for each record its declaration does not cover (in a
   smoke run at the default scale the notes index held 9,340 docs and 28,815
   deleted ones after its first fill), and the fifth app took 63.6 s on B-ES and
   67.3 s on B-Neo4j at 5× against under 1 s for A.
6. **Neo4j holds every declaration in one graph.** Neo4j Community has one
   database and `neo4jSearch` has no namespace, so the arena keeps one graph,
   gives each record the text of the declaration that covers it, and checks each
   locator against its declaration itself. Two declarations over the same
   records (two apps reading the same notes differently) cannot both be served
   by one Neo4j, and a new declaration re-sweeps the whole graph.
7. **Freshness depends on the engine and its knob.** A finds its own write at
   once (0.5 ms p50). B-FTS5 is as fast (0.8 ms). B-ES with `refresh: true` is
   33 to 72 ms p50 and costs Elasticsearch CPU; with `false` 0.6 s, with
   `wait_for` 1.6 s. B-Neo4j is 34 to 44 ms p50, with a 1.2 s worst case.
8. **Deletes do not travel over HTTP.** `HttpClient` refuses a payload that is
   not bytes and the binding has no delete, on purpose. A client cannot remove
   its own record from a b3nd node over the wire; the app's server-side worker
   in the node's process does it (see "How B deletes"). A custom backend has
   `POST /delete`.
9. **Weight.** The search engines are 1.4 GB (Elasticsearch, shared) and 1.2 to
   2.6 GB (Neo4j) resident and 30 to 90 % of a core under this load; A's eight
   processes are about 55 MB and under 1 % each.
10. **Smaller things.** `ftsSearch` and `neo4jSearch` refuse a whole read with
    "the index is out of step" when a row they found has been deleted and not
    yet followed (Elasticsearch skips such a row); it did not happen in these
    runs. `neo4jSearch` and `elasticsearchSearch` default `page` to 256, against
    the package's own no-defaults rule (the arena passes it). Wiping a 5× graph
    with the test helper (`DETACH DELETE` 5,000 at a time) ran Neo4j out of
    transaction memory; the arena's container was recreated instead.

## Where it wins

- **One request per keystroke**, whatever the reach: 1 against 32 (16 for a
  typical person, 80 for the heavy one, 100 once bookmarks are in). Bytes sent
  are the same (about 5 KB): A's are 32 requests' headers, B's one URL of base64
  locators.
- **One door and one grant table.** A keeps a membership table in every app's
  database, copied in for each new app. B checks every locator in one place by
  its literal prefix, and a search must name a granted index or is refused
  (`403`; checked by hand in a smoke run, never hit by the typists).
- **A new app is data.** A declaration, a grant, and a fill; no process, port or
  database, no endpoint for the omnibar to learn.
- **The same answers from three engines.** FTS5, Elasticsearch and Neo4j gave
  identical result sets, equal to the definition, and so did A2: the difference
  between architectures is cost, not answers.
- **Against B0**, the search node answers 51 rows instead of 6,900 and sends 65
  KB instead of 13.2 MB: 10 to 20 times faster at p50 in the same run, and right
  where B0's substring match is wrong. B0 also pays for the listing folds: every
  read carries each collection's fold, which repeats the collection.

## Full runs

### Round 2: engines at 1×, b3nd-move 0.21 (`results/round2/engines-s1-released.json`)

Run `scale1-2026-12-20T15-48-38-594Z`: 26,700 records (37,787 outputs with their
leaves) in 2 orgs, 82 people; 240 s live; 3933 keystrokes typed, 1468 settled.
Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places), o01/u03
(typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4 places),
o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04 (heavy, 20
places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 172     | 16         | 103        | 4.5         | 29          | 0%           | 2%           | 30.9     | –                        | 30.9    | 49               | 8.7 KB                    | 4.4 KB | 12.8 KB         | 48.7 KB      | 0      |
| A2      | 153     | 17         | 143        | 3.5         | 25          | 1%           | 4%           | 31.0     | –                        | 31.0    | 40               | 7.7 KB                    | 4.4 KB | 11.9 KB         | 48.2 KB      | 0      |
| B0      | 168     | 1,094      | 4,075      | 280         | 1,370       | 80%          | 85%          | 1.0      | –                        | 30.9    | 6,664            | 1.5 MB                    | 2.1 KB | 12.8 MB         | 27.2 MB      | 0      |
| B-FTS5  | 149     | 37         | 219        | 24          | 163         | 27%          | 11%          | 1.0      | –                        | 31.1    | 43               | 7.0 KB                    | 4.6 KB | 56.6 KB         | 178.2 KB     | 0      |
| B-ES    | 170     | 93         | 535        | 82          | 475         | 68%          | 35%          | 1.0      | –                        | 31.1    | 42               | 6.8 KB                    | 4.7 KB | 54.9 KB         | 166.5 KB     | 0      |
| B-Neo4j | 150     | 129        | 2,303      | 112         | 2,282       | 80%          | 46%          | 1.0      | –                        | 30.9    | 48               | 7.7 KB                    | 4.5 KB | 60.9 KB         | 251.9 KB     | 1      |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places)    | heavy (20 places)         |
| ------- | ----------------------- | ------------------------- |
| A1      | 12 / 64; 31; 16.1       | 57 / 215; 25; 80.0        |
| A2      | 14 / 86; 23; 15.9       | 53 / 232; 26; 80.0        |
| B0      | 792 / 3,790; 1,008; 1.0 | 2,676 / 5,490; 1,908; 1.0 |
| B-FTS5  | 27 / 152; 96; 1.0       | 88 / 420; 313; 1.0        |
| B-ES    | 73 / 475; 441; 1.0      | 200 / 1,855; 1,772; 1.0   |
| B-Neo4j | 101 / 2,731; 2,717; 1.0 | 256 / 2,130; 2,108; 1.0   |

By letters typed (e2e p95 ms):

|         | 1     | 2     | 3     | 4     | 5     | 6+    |
| ------- | ----- | ----- | ----- | ----- | ----- | ----- |
| A1      | 164   | 215   | 122   | 70    | 223   | 82    |
| A2      | 120   | 81    | 184   | 279   | 143   | 139   |
| B0      | 3,617 | 5,226 | 4,804 | 3,840 | 4,010 | 4,075 |
| B-FTS5  | 280   | 229   | 219   | 81    | 180   | 241   |
| B-ES    | 322   | 140   | 962   | 501   | 465   | 686   |
| B-Neo4j | 8,166 | 2,130 | 1,236 | 3,955 | 1,364 | 2,303 |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 67     | 3.6                   | 22     | 74     | 0           | 5.5                  | 50     |
| A2      | 58     | 4.9                   | 29     | 78     | 0           | 7.1                  | 58     |
| B0      | 46     | 122                   | 1,185  | 1,757  | 0           | 70                   | 2,098  |
| B-FTS5  | 58     | 5.7                   | 63     | 108    | 0           | 7.8                  | 123    |
| B-ES    | 43     | 711                   | 2,582  | 3,361  | 0           | 325                  | 1,895  |
| B-Neo4j | 46     | 177                   | 920    | 6,738  | 0           | 117                  | 610    |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 3,692  | 0               | 4.8        | 30         |
| A2      | 3,692  | 15              | 5.2        | 44         |
| B0      | 6,973  | 0               | 2.7        | 33         |
| B-FTS5  | 6,973  | 18              | 5.0        | 39         |
| B-ES    | 6,973  | 0               | 4.5        | 38         |
| B-Neo4j | 6,973  | 0               | 4.1        | 31         |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A1 contacts | 524    |
| A1 tasks    | 591    |
| A1 notes    | 728    |
| A2 tasks    | 794    |
| A2 contacts | 929    |
| A1 events   | 1,133  |
| A2 notes    | 1,241  |
| A2 events   | 1,338  |
| B0          | 2,730  |
| B-FTS5      | 6,380  |
| B-ES        | 21,372 |
| B-Neo4j     | 71,609 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.6        | 1.3       | 55         |
| A2 notes                          | 0.9        | 2.9       | 63         |
| A1 events                         | 0.6        | 1.4       | 53         |
| A2 events                         | 0.8        | 1.9       | 57         |
| A1 contacts                       | 0.4        | 1.3       | 57         |
| A2 contacts                       | 0.6        | 1.9       | 52         |
| A1 tasks                          | 0.5        | 1.6       | 58         |
| A2 tasks                          | 0.6        | 1.9       | 53         |
| B0                                | 22.0       | 46.7      | 507        |
| B-FTS5                            | 6.2        | 29.0      | 143        |
| B-ES                              | 6.7        | 29.5      | 180        |
| B-Neo4j                           | 4.3        | 9.3       | 148        |
| container b3nd-search-es          | 103.7      | 154.3     | 1,456      |
| container b3nd-search-neo4j-arena | 59.1       | 193.2     | 1,525      |
| A1 bookmarks                      | 0.3        | 1.0       | 51         |
| A2 bookmarks                      | 0.3        | 0.9       | 61         |

Each architecture's processes together (containers apart):

|         | processes | CPU % mean (sum) | RSS MB max (sum) |
| ------- | --------- | ---------------- | ---------------- |
| A1      | 5         | 2.4              | 274              |
| A2      | 5         | 3.2              | 286              |
| B0      | 1         | 22.0             | 507              |
| B-FTS5  | 1         | 6.2              | 143              |
| B-ES    | 1         | 6.7              | 180              |
| B-Neo4j | 1         | 4.3              | 148              |

Failure isolation:

- **fail: kill A2 events backend → A2** (A2, 20 settled keystrokes in the
  window): 16× partial: some targets answered; 4× every target answered; e2e p50
  35 ms, max 217 ms. {"restartToReadyMs":426,"wallMs":432}
  - partial: 6 of 8 targets answered; 9 results shown; first error: events @
    o02/t1: TypeError: error sending request for url
    (http://127.0.0.1:63751/api/events/search?place=o02%2Ft1&q=vumsa&limit=5):
    client error (Connect): tcp connect error: Connection refused (
  - partial: 6 of 8 targets answered; 19 results shown; first error: events @
    o01/u02: TypeError: error sending request for url
    (http://127.0.0.1:63751/api/events/search?place=o01%2Fu02&q=chum&limit=5):
    client error (Connect): tcp connect error: Connection refused
- **fail: kill B-FTS5 search node → B-FTS5** (B-FTS5, 22 settled keystrokes in
  the window): 18× nothing: the one read failed; 4× every target answered; e2e
  p50 2.4 ms, max 279 ms. {"restartToReadyMs":2799,"wallMs":2804,"note":"a
  restart declares and fills every index again: a sweep of every record"}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:63860/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:63860/api/v1/read?u=…
- **fail: pause the Neo4j container → B-Neo4j** (B-Neo4j, 21 settled keystrokes
  in the window): 13× every target answered; 8× nothing: the one read failed;
  e2e p50 6,859 ms, max 10,065 ms.
  {"pendingPeak":498,"drainAfterUnpauseMs":3093}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 2840,
    "A1 deploy to findable ms": 566,
    "A2 deploy to findable ms": 881,
    "B0 records written ms": 1083,
    "B0 deploy to findable ms": 1464,
    "B-FTS5 records written ms": 2568,
    "B-FTS5 deploy to findable ms": 2593,
    "B-Neo4j records written ms": 255,
    "B-Neo4j deploy to findable ms": 64802,
    "B-ES records written ms": 1331,
    "B-ES deploy to findable ms": 81209
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 6,790   | 3,545 | 171          | 93,395     | 0            |
| A2      | 6,790   | 6,790 | 0            | 0          | 0            |
| B0      | 6,790   | 3,545 | 171          | 93,395     | 0            |
| B-FTS5  | 6,790   | 6,790 | 0            | 0          | 0            |
| B-ES    | 6,790   | 6,790 | 0            | 0          | 0            |
| B-Neo4j | 6,790   | 6,790 | 0            | 0          | 0            |

- A1: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- A1: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 870 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- A1: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 59 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )
- B0: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- B0: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 870 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- B0: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 59 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )

### Round 2: engines at 1×, nested bytes (`results/round2/engines-s1-nested.json`)

Run `scale1-2026-12-20T15-56-19-427Z`: 26,700 records (37,787 outputs with their
leaves) in 2 orgs, 82 people; 240 s live; 3950 keystrokes typed, 1499 settled.
Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places), o01/u03
(typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4 places),
o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04 (heavy, 20
places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 173     | 27         | 125        | 6.5         | 28          | 0%           | 3%           | 32.0     | –                        | 32.0    | 53               | 9.3 KB                    | 4.6 KB | 13.6 KB         | 58.1 KB      | 0      |
| A2      | 154     | 25         | 129        | 5.7         | 27          | 1%           | 3%           | 31.8     | –                        | 31.8    | 31               | 6.4 KB                    | 4.6 KB | 10.7 KB         | 21.6 KB      | 0      |
| B0      | 171     | 1,142      | 5,831      | 138         | 1,667       | 66%          | 75%          | 1.0      | –                        | 31.8    | 6,692            | 1.5 MB                    | 2.2 KB | 8.0 MB          | 16.4 MB      | 0      |
| B-FTS5  | 154     | 61         | 298        | 34          | 247         | 36%          | 23%          | 1.0      | –                        | 32.5    | 51               | 8.6 KB                    | 4.9 KB | 18.2 KB         | 72.8 KB      | 0      |
| B-ES    | 175     | 142        | 941        | 123         | 849         | 74%          | 47%          | 1.0      | –                        | 32.2    | 52               | 8.6 KB                    | 4.8 KB | 18.1 KB         | 69.9 KB      | 0      |
| B-Neo4j | 147     | 211        | 1,238      | 186         | 1,223       | 79%          | 60%          | 1.0      | –                        | 32.2    | 47               | 7.9 KB                    | 4.8 KB | 17.3 KB         | 62.7 KB      | 1      |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places)    | heavy (20 places)         |
| ------- | ----------------------- | ------------------------- |
| A1      | 23 / 97; 28; 16.1       | 54 / 187; 25; 80.0        |
| A2      | 20 / 105; 31; 16.0      | 60 / 140; 27; 80.0        |
| B0      | 900 / 4,576; 1,318; 1.0 | 2,359 / 7,724; 2,064; 1.0 |
| B-FTS5  | 44 / 187; 111; 1.0      | 133 / 387; 356; 1.0       |
| B-ES    | 106 / 629; 473; 1.0     | 399 / 1,342; 1,192; 1.0   |
| B-Neo4j | 202 / 1,204; 1,189; 1.0 | 285 / 1,825; 1,808; 1.0   |

By letters typed (e2e p95 ms):

|         | 1     | 2     | 3     | 4     | 5     | 6+    |
| ------- | ----- | ----- | ----- | ----- | ----- | ----- |
| A1      | 100   | 74    | 238   | 97    | 140   | 116   |
| A2      | 101   | 159   | 352   | 232   | 95    | 117   |
| B0      | 8,526 | 7,732 | 4,428 | 7,376 | 5,831 | 5,708 |
| B-FTS5  | 501   | 272   | 246   | 298   | 272   | 290   |
| B-ES    | 941   | 1,370 | 941   | 2,562 | 559   | 945   |
| B-Neo4j | 7,766 | 1,204 | 1,825 | 1,600 | 885   | 1,343 |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 67     | 5.0                   | 28     | 58     | 0           | 6.0                  | 30     |
| A2      | 58     | 3.8                   | 18     | 42     | 0           | 9.8                  | 168    |
| B0      | 43     | 92                    | 1,988  | 3,402  | 0           | 34                   | 2,337  |
| B-FTS5  | 57     | 6.4                   | 52     | 93     | 0           | 14                   | 129    |
| B-ES    | 41     | 519                   | 3,903  | 4,076  | 0           | 347                  | 2,792  |
| B-Neo4j | 43     | 263                   | 1,232  | 6,859  | 0           | 141                  | 1,049  |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 3,685  | 0               | 6.0        | 43         |
| A2      | 3,685  | 16              | 6.9        | 56         |
| B0      | 7,045  | 0               | 3.4        | 32         |
| B-FTS5  | 7,045  | 19              | 6.9        | 53         |
| B-ES    | 7,045  | 0               | 6.1        | 48         |
| B-Neo4j | 7,045  | 0               | 5.5        | 42         |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A1 contacts | 877    |
| A1 tasks    | 894    |
| A2 tasks    | 1,069  |
| A2 contacts | 1,075  |
| A1 notes    | 1,087  |
| A1 events   | 1,285  |
| A2 events   | 1,487  |
| A2 notes    | 1,592  |
| B0          | 1,354  |
| B-FTS5      | 4,938  |
| B-ES        | 17,446 |
| B-Neo4j     | 53,021 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.7        | 1.7       | 55         |
| A2 notes                          | 1.1        | 2.5       | 63         |
| A1 events                         | 0.7        | 1.4       | 60         |
| A2 events                         | 0.9        | 3.4       | 56         |
| A1 contacts                       | 0.5        | 1.7       | 48         |
| A2 contacts                       | 0.7        | 1.5       | 50         |
| A1 tasks                          | 0.5        | 1.3       | 49         |
| A2 tasks                          | 0.8        | 1.7       | 51         |
| B0                                | 15.3       | 30.7      | 333        |
| B-FTS5                            | 6.5        | 25.0      | 143        |
| B-ES                              | 7.1        | 27.0      | 166        |
| B-Neo4j                           | 4.4        | 10.6      | 121        |
| container b3nd-search-es          | 118.7      | 175.2     | 1,469      |
| container b3nd-search-neo4j-arena | 69.7       | 178.0     | 2,362      |
| A1 bookmarks                      | 0.3        | 1.1       | 47         |
| A2 bookmarks                      | 0.3        | 1.2       | 50         |

Each architecture's processes together (containers apart):

|         | processes | CPU % mean (sum) | RSS MB max (sum) |
| ------- | --------- | ---------------- | ---------------- |
| A1      | 5         | 2.8              | 260              |
| A2      | 5         | 3.8              | 271              |
| B0      | 1         | 15.3             | 333              |
| B-FTS5  | 1         | 6.5              | 143              |
| B-ES    | 1         | 7.1              | 166              |
| B-Neo4j | 1         | 4.4              | 121              |

Failure isolation:

- **fail: kill A2 events backend → A2** (A2, 20 settled keystrokes in the
  window): 17× partial: some targets answered; 3× every target answered; e2e p50
  99 ms, max 267 ms. {"restartToReadyMs":1346,"wallMs":1356}
  - partial: 60 of 80 targets answered; 227 results shown; first error: events @
    o02/u04: TypeError: error sending request for url
    (http://127.0.0.1:61996/api/events/search?place=o02%2Fu04&q=F&limit=5):
    client error (Connect): tcp connect error: Connection refused
  - partial: 6 of 8 targets answered; 0 results shown; first error: events @
    o01/u02: TypeError: error sending request for url
    (http://127.0.0.1:61996/api/events/search?place=o01%2Fu02&q=vesgaisnuni%20se&limit=5):
    client error (Connect): tcp connect error: Connect
- **fail: kill B-FTS5 search node → B-FTS5** (B-FTS5, 23 settled keystrokes in
  the window): 20× nothing: the one read failed; 3× every target answered; e2e
  p50 4.2 ms, max 166 ms. {"restartToReadyMs":3651,"wallMs":3665,"note":"a
  restart declares and fills every index again: a sweep of every record"}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:62112/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:62112/api/v1/read?u=…
- **fail: pause the Neo4j container → B-Neo4j** (B-Neo4j, 24 settled keystrokes
  in the window): 11× nothing: the one read failed; 13× every target answered;
  e2e p50 8,338 ms, max 10,097 ms.
  {"pendingPeak":512,"drainAfterUnpauseMs":2464}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 2840,
    "A1 deploy to findable ms": 1287,
    "A2 deploy to findable ms": 1505,
    "B0 records written ms": 976,
    "B0 deploy to findable ms": 2637,
    "B-FTS5 records written ms": 3882,
    "B-FTS5 deploy to findable ms": 3888,
    "B-Neo4j records written ms": 1649,
    "B-Neo4j deploy to findable ms": 54414,
    "B-ES records written ms": 3745,
    "B-ES deploy to findable ms": 65365
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 6,790   | 3,502 | 277          | 93,529     | 0            |
| A2      | 6,790   | 6,790 | 0            | 0          | 0            |
| B0      | 6,790   | 3,502 | 277          | 93,529     | 0            |
| B-FTS5  | 6,790   | 6,790 | 0            | 0          | 0            |
| B-ES    | 6,790   | 6,790 | 0            | 0          | 0            |
| B-Neo4j | 6,790   | 6,790 | 0            | 0          | 0            |

- A1: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- A1: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 870 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- A1: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 59 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )
- B0: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- B0: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 870 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- B0: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 59 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )

### Round 2: strategies at 1× (`results/round2/strategies-s1.json`)

Run `scale1-2026-12-20T16-10-57-940Z`: 26,700 records (37,787 outputs with their
leaves) in 2 orgs, 82 people; 240 s live; 4028 keystrokes typed, 1473 settled.
Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places), o01/u03
(typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4 places),
o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04 (heavy, 20
places).

Per settled keystroke, outside failure and fifth-app windows:

|          | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| -------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A2       | 196     | 11         | 97         | 1.6         | 25          | 2%           | 1%           | 34.7     | –                        | 34.7    | 41               | 7.4 KB                    | 5.0 KB | 12.1 KB         | 41.0 KB      | 0      |
| S-shared | 197     | 32         | 304        | 26          | 287         | 30%          | 13%          | 1.0      | 1.0                      | 34.3    | 44               | 6.9 KB                    | 5.1 KB | 56.2 KB         | 197.1 KB     | 0      |
| S-app    | 194     | 22         | 193        | 18          | 180         | 19%          | 8%           | 1.0      | 4.3                      | 35.0    | 47               | 7.4 KB                    | 5.2 KB | 59.2 KB         | 150.9 KB     | 0      |
| S-engine | 175     | 47         | 314        | 44          | 296         | 47%          | 16%          | 1.0      | 3.0                      | 35.9    | 43               | 7.1 KB                    | 5.4 KB | 58.2 KB         | 211.4 KB     | 0      |
| S-shard2 | 194     | 25         | 238        | 20          | 208         | 24%          | 8%           | 1.0      | 1.9                      | 35.3    | 45               | 7.4 KB                    | 5.2 KB | 60.2 KB         | 215.9 KB     | 0      |
| S-shard4 | 195     | 20         | 144        | 17          | 126         | 21%          | 4%           | 1.0      | 3.0                      | 35.3    | 41               | 6.5 KB                    | 5.3 KB | 53.3 KB         | 174.6 KB     | 0      |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|          | typical (2–6 places) | heavy (20 places)   |
| -------- | -------------------- | ------------------- |
| A2       | 7.0 / 95; 26; 17.3   | 20 / 133; 14; 86.9  |
| S-shared | 25 / 188; 164; 1.0   | 76 / 464; 424; 1.0  |
| S-app    | 17 / 131; 99; 1.0    | 48 / 265; 234; 1.0  |
| S-engine | 31 / 278; 275; 1.0   | 107 / 970; 947; 1.0 |
| S-shard2 | 16 / 121; 99; 1.0    | 80 / 313; 268; 1.0  |
| S-shard4 | 15 / 135; 105; 1.0   | 47 / 144; 137; 1.0  |

By letters typed (e2e p95 ms):

|          | 1     | 2   | 3   | 4   | 5   | 6+  |
| -------- | ----- | --- | --- | --- | --- | --- |
| A2       | 258   | 98  | 97  | 63  | 37  | 78  |
| S-shared | 257   | 583 | 295 | 527 | 251 | 304 |
| S-app    | 238   | 131 | 93  | 305 | 265 | 193 |
| S-engine | 2,640 | 169 | 96  | 235 | 235 | 425 |
| S-shard2 | 204   | 287 | 255 | 178 | 146 | 238 |
| S-shard4 | 333   | 144 | 85  | 143 | 310 | 148 |

Freshness (probe writes a note with a new word, then searches):

|          | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| -------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A2       | 77     | 1.1                   | 20     | 28     | 0           | 1.8                  | 30     |
| S-shared | 75     | 2.6                   | 34     | 45     | 0           | 3.4                  | 45     |
| S-app    | 75     | 2.8                   | 15     | 52     | 0           | 4.3                  | 50     |
| S-engine | 67     | 3.2                   | 39     | 181    | 0           | 4.1                  | 29     |
| S-shard2 | 76     | 2.7                   | 24     | 36     | 0           | 3.9                  | 26     |
| S-shard4 | 75     | 2.8                   | 54     | 180    | 0           | 4.5                  | 28     |

Writes (every app's writes, applied to each architecture in order):

|          | writes | failed attempts | ack p50 ms | ack p95 ms |
| -------- | ------ | --------------- | ---------- | ---------- |
| A2       | 4,027  | 17              | 2.9        | 27         |
| S-shared | 4,027  | 18              | 4.5        | 36         |
| S-app    | 4,027  | 17              | 5.0        | 38         |
| S-engine | 4,027  | 17              | 4.6        | 37         |
| S-shard2 | 4,027  | 17              | 5.0        | 40         |
| S-shard4 | 4,027  | 17              | 5.3        | 42         |

Setup (spawn to ready; B includes the followers' first sweep):

| process              | ms     |
| -------------------- | ------ |
| A2 tasks             | 436    |
| A2 contacts          | 437    |
| A2 notes             | 749    |
| A2 events            | 859    |
| S-shared all         | 5,127  |
| S-shared rig         | 312    |
| S-shared (all nodes) | 5,464  |
| S-app tasks          | 1,273  |
| S-app contacts       | 1,279  |
| S-app notes          | 2,854  |
| S-app events         | 2,958  |
| S-app rig            | 117    |
| S-app (all nodes)    | 3,084  |
| S-engine fts5        | 5,205  |
| S-engine es          | 5,191  |
| S-engine neo4j       | 23,661 |
| S-engine rig         | 208    |
| S-engine (all nodes) | 23,889 |
| S-shard2 shard2      | 2,946  |
| S-shard2 shard1      | 3,053  |
| S-shard2 rig         | 206    |
| S-shard2 (all nodes) | 3,267  |
| S-shard4 shard1      | 2,388  |
| S-shard4 shard2      | 2,563  |
| S-shard4 shard3      | 3,494  |
| S-shard4 shard4      | 3,490  |
| S-shard4 rig         | 221    |
| S-shard4 (all nodes) | 3,737  |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A2 notes                          | 0.9        | 3.6       | 69         |
| A2 events                         | 0.8        | 2.3       | 64         |
| A2 contacts                       | 0.6        | 1.6       | 52         |
| A2 tasks                          | 0.7        | 1.6       | 54         |
| S-shared all                      | 6.0        | 35.9      | 142        |
| S-shared rig                      | 2.8        | 11.6      | 131        |
| S-app notes                       | 1.8        | 4.9       | 86         |
| S-app events                      | 1.7        | 4.1       | 72         |
| S-app contacts                    | 1.2        | 2.8       | 61         |
| S-app tasks                       | 1.4        | 3.1       | 63         |
| S-app rig                         | 2.6        | 13.4      | 127        |
| S-engine fts5                     | 4.0        | 31.9      | 114        |
| S-engine neo4j                    | 1.6        | 3.3       | 73         |
| S-engine es                       | 1.4        | 3.5       | 81         |
| S-engine rig                      | 2.8        | 10.9      | 139        |
| S-shard2 shard1                   | 3.5        | 24.0      | 106        |
| S-shard2 shard2                   | 3.2        | 25.5      | 111        |
| S-shard2 rig                      | 2.8        | 14.6      | 127        |
| S-shard4 shard1                   | 1.9        | 8.8       | 83         |
| S-shard4 shard2                   | 1.5        | 8.8       | 90         |
| S-shard4 shard3                   | 2.2        | 19.2      | 130        |
| S-shard4 shard4                   | 2.0        | 18.5      | 125        |
| S-shard4 rig                      | 2.9        | 15.2      | 130        |
| container b3nd-search-es          | 19.0       | 54.5      | 1,459      |
| container b3nd-search-neo4j-arena | 22.4       | 65.6      | 1,488      |
| A2 bookmarks                      | 0.6        | 1.6       | 74         |
| S-app bookmarks                   | 2.5        | 32.2      | 93         |

Each architecture's processes together (containers apart):

|          | processes | CPU % mean (sum) | RSS MB max (sum) |
| -------- | --------- | ---------------- | ---------------- |
| A2       | 5         | 3.6              | 313              |
| S-shared | 2         | 8.7              | 274              |
| S-app    | 6         | 11.2             | 501              |
| S-engine | 4         | 9.8              | 406              |
| S-shard2 | 3         | 9.5              | 344              |
| S-shard4 | 5         | 10.4             | 558              |

Failure isolation:

- **fail: kill the node holding notes → A2** (A2, 21 settled keystrokes in the
  window): 16× partial: some targets answered; 5× every target answered; e2e p50
  12 ms, max 61 ms. {"A2 notes":{"restartToReadyMs":329,"wallMs":330},"S-shared
  all":{"restartToReadyMs":1754,"wallMs":1755},"S-app
  notes":{"restartToReadyMs":739,"wallMs":740},"S-engine
  fts5":{"restartToReadyMs":941,"wallMs":942},"S-shard2
  shard1":{"restartToReadyMs":1145,"wallMs":1145},"S-shard4
  shard3":{"restartToReadyMs":1040,"wallMs":1042}}
  - partial: 18 of 24 targets answered; 70 results shown; first error: notes @
    o02/u03: TypeError: error sending request for url
    (http://127.0.0.1:53303/api/notes/search?place=o02%2Fu03&q=sta&limit=5):
    client error (Connect): tcp connect error: Connection refused
  - partial: 60 of 80 targets answered; 3 results shown; first error: notes @
    o02/u04: TypeError: error sending request for url
    (http://127.0.0.1:53303/api/notes/search?place=o02%2Fu04&q=trousbanmaipa&limit=5):
    client error (Connect): tcp connect error: Connection
- **fail: kill the node holding notes → S-shard4** (S-shard4, 21 settled
  keystrokes in the window): 9× every target answered; 12× nothing: the one read
  failed; e2e p50 23 ms, max 162 ms. {"A2
  notes":{"restartToReadyMs":329,"wallMs":330},"S-shared
  all":{"restartToReadyMs":1754,"wallMs":1755},"S-app
  notes":{"restartToReadyMs":739,"wallMs":740},"S-engine
  fts5":{"restartToReadyMs":941,"wallMs":942},"S-shard2
  shard1":{"restartToReadyMs":1145,"wallMs":1145},"S-shard4
  shard3":{"restartToReadyMs":1040,"wallMs":1042}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53719/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53719/api/v1/read?u=…
- **fail: kill the node holding notes → S-app** (S-app, 20 settled keystrokes in
  the window): 17× nothing: the one read failed; 3× every target answered; e2e
  p50 13 ms, max 59 ms. {"A2
  notes":{"restartToReadyMs":329,"wallMs":330},"S-shared
  all":{"restartToReadyMs":1754,"wallMs":1755},"S-app
  notes":{"restartToReadyMs":739,"wallMs":740},"S-engine
  fts5":{"restartToReadyMs":941,"wallMs":942},"S-shard2
  shard1":{"restartToReadyMs":1145,"wallMs":1145},"S-shard4
  shard3":{"restartToReadyMs":1040,"wallMs":1042}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53394/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53394/api/v1/read?u=…
- **fail: kill the node holding notes → S-shard2** (S-shard2, 21 settled
  keystrokes in the window): 15× nothing: the one read failed; 6× every target
  answered; e2e p50 12 ms, max 226 ms. {"A2
  notes":{"restartToReadyMs":329,"wallMs":330},"S-shared
  all":{"restartToReadyMs":1754,"wallMs":1755},"S-app
  notes":{"restartToReadyMs":739,"wallMs":740},"S-engine
  fts5":{"restartToReadyMs":941,"wallMs":942},"S-shard2
  shard1":{"restartToReadyMs":1145,"wallMs":1145},"S-shard4
  shard3":{"restartToReadyMs":1040,"wallMs":1042}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53649/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53649/api/v1/read?u=…
- **fail: kill the node holding notes → S-shared** (S-shared, 20 settled
  keystrokes in the window): 18× nothing: the one read failed; 2× every target
  answered; e2e p50 14 ms, max 99 ms. {"A2
  notes":{"restartToReadyMs":329,"wallMs":330},"S-shared
  all":{"restartToReadyMs":1754,"wallMs":1755},"S-app
  notes":{"restartToReadyMs":739,"wallMs":740},"S-engine
  fts5":{"restartToReadyMs":941,"wallMs":942},"S-shard2
  shard1":{"restartToReadyMs":1145,"wallMs":1145},"S-shard4
  shard3":{"restartToReadyMs":1040,"wallMs":1042}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53335/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53335/api/v1/read?u=…
- **fail: kill the node holding notes → S-engine** (S-engine, 21 settled
  keystrokes in the window): 16× nothing: the one read failed; 5× every target
  answered; e2e p50 16 ms, max 225 ms. {"A2
  notes":{"restartToReadyMs":329,"wallMs":330},"S-shared
  all":{"restartToReadyMs":1754,"wallMs":1755},"S-app
  notes":{"restartToReadyMs":739,"wallMs":740},"S-engine
  fts5":{"restartToReadyMs":941,"wallMs":942},"S-shard2
  shard1":{"restartToReadyMs":1145,"wallMs":1145},"S-shard4
  shard3":{"restartToReadyMs":1040,"wallMs":1042}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53485/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53485/api/v1/read?u=…
- **fail: stall the node holding notes → S-shard4** (S-shard4, 20 settled
  keystrokes in the window): 15× every target answered; 5× nothing: the one read
  failed; e2e p50 3,376 ms, max 10,018 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-engine** (S-engine, 19 settled
  keystrokes in the window): 7× nothing: the one read failed; 12× every target
  answered; e2e p50 8,357 ms, max 10,020 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-shard2** (S-shard2, 20 settled
  keystrokes in the window): 7× nothing: the one read failed; 13× every target
  answered; e2e p50 8,964 ms, max 10,020 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → A2** (A2, 20 settled keystrokes in the
  window): 7× partial: some targets answered; 13× every target answered; e2e p50
  5,139 ms, max 10,020 ms. {"A2 notes":{},"S-shared all":{},"S-app
  notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4 shard3":{}}
  - partial: 18 of 24 targets answered; 3 results shown; first error: notes @
    o02/u03: TimeoutError: The operation was aborted due to timeout
  - partial: 12 of 16 targets answered; 40 results shown; first error: notes @
    o02/u01: TimeoutError: The operation was aborted due to timeout
- **fail: stall the node holding notes → S-shared** (S-shared, 19 settled
  keystrokes in the window): 7× nothing: the one read failed; 12× every target
  answered; e2e p50 5,459 ms, max 10,038 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:53335/api/v1/read?u=…
- **fail: stall the node holding notes → S-app** (S-app, 18 settled keystrokes
  in the window): 3× nothing: the one read failed; 15× every target answered;
  e2e p50 5,454 ms, max 10,007 ms. {"A2 notes":{},"S-shared all":{},"S-app
  notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4 shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: pause the Neo4j container → S-engine** (S-engine, 19 settled
  keystrokes in the window): 14× every target answered; 5× nothing: the one read
  failed; e2e p50 5,206 ms, max 10,002 ms.
  {"pendingPeak":100,"drainAfterUnpauseMs":491}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 2840,
    "A2 deploy to findable ms": 318,
    "S-engine fill ms": 1,
    "S-shard4 fill ms": 2,
    "S-shard2 fill ms": 9,
    "S-app fill ms": 8,
    "S-shared fill ms": 56,
    "S-shard4 records written ms": 4443,
    "S-shard4 deploy to findable ms": 4460,
    "S-shard2 records written ms": 4731,
    "S-shard2 deploy to findable ms": 4743,
    "S-app records written ms": 5076,
    "S-app deploy to findable ms": 5091,
    "S-engine records written ms": 5443,
    "S-engine deploy to findable ms": 5446,
    "S-shared records written ms": 5661,
    "S-shared deploy to findable ms": 5683
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|          | targets | equal | rows missing | rows extra | reads failed |
| -------- | ------- | ----- | ------------ | ---------- | ------------ |
| A2       | 6,790   | 6,790 | 0            | 0          | 0            |
| S-shared | 6,790   | 6,790 | 0            | 0          | 0            |
| S-app    | 6,790   | 6,790 | 0            | 0          | 0            |
| S-engine | 6,790   | 6,790 | 0            | 0          | 0            |
| S-shard2 | 6,790   | 6,790 | 0            | 0          | 0            |
| S-shard4 | 6,790   | 6,790 | 0            | 0          | 0            |

### Round 2: strategies at 5× (`results/round2/strategies-s5.json`)

Run `scale5-2026-12-20T16-16-43-467Z`: 133,500 records (188,796 outputs with
their leaves) in 10 orgs, 410 people; 240 s live; 3975 keystrokes typed, 1442
settled. Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places),
o01/u03 (typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4
places), o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04
(heavy, 20 places).

Per settled keystroke, outside failure and fifth-app windows:

|          | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| -------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A2       | 142     | 21         | 270        | 4.7         | 65          | 6%           | 13%          | 31.7     | –                        | 31.7    | 46               | 8.0 KB                    | 4.5 KB | 12.3 KB         | 41.4 KB      | 0      |
| S-shared | 146     | 64         | 668        | 53          | 604         | 53%          | 32%          | 1.0      | 1.0                      | 32.1    | 46               | 7.6 KB                    | 4.8 KB | 60.6 KB         | 274.3 KB     | 0      |
| S-app    | 149     | 40         | 308        | 31          | 273         | 38%          | 22%          | 1.0      | 4.2                      | 31.5    | 35               | 5.8 KB                    | 4.7 KB | 48.6 KB         | 170.4 KB     | 0      |
| S-engine | 121     | 92         | 915        | 86          | 848         | 69%          | 36%          | 1.0      | 3.0                      | 32.3    | 46               | 7.5 KB                    | 4.8 KB | 60.0 KB         | 360.4 KB     | 0      |
| S-shard2 | 142     | 55         | 394        | 47          | 332         | 47%          | 19%          | 1.0      | 1.9                      | 31.7    | 38               | 6.1 KB                    | 4.7 KB | 50.2 KB         | 185.2 KB     | 0      |
| S-shard4 | 145     | 55         | 237        | 45          | 198         | 48%          | 20%          | 1.0      | 3.0                      | 32.2    | 44               | 7.1 KB                    | 4.8 KB | 57.2 KB         | 212.9 KB     | 0      |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|          | typical (2–6 places) | heavy (20 places)       |
| -------- | -------------------- | ----------------------- |
| A2       | 14 / 255; 49; 16.5   | 66 / 405; 74; 83.8      |
| S-shared | 48 / 311; 284; 1.0   | 305 / 1,635; 1,510; 1.0 |
| S-app    | 33 / 235; 200; 1.0   | 171 / 1,410; 1,369; 1.0 |
| S-engine | 71 / 758; 751; 1.0   | 211 / 1,017; 915; 1.0   |
| S-shard2 | 44 / 286; 212; 1.0   | 91 / 523; 455; 1.0      |
| S-shard4 | 52 / 224; 177; 1.0   | 74 / 458; 350; 1.0      |

By letters typed (e2e p95 ms):

|          | 1     | 2     | 3     | 4     | 5   | 6+  |
| -------- | ----- | ----- | ----- | ----- | --- | --- |
| A2       | 369   | 143   | 276   | 409   | 202 | 281 |
| S-shared | 853   | 1,199 | 218   | 1,310 | 848 | 662 |
| S-app    | 309   | 308   | 158   | 1,705 | 190 | 318 |
| S-engine | 1,017 | 1,285 | 1,690 | 169   | 437 | 915 |
| S-shard2 | 574   | 222   | 523   | 258   | 468 | 418 |
| S-shard4 | 237   | 226   | 687   | 182   | 165 | 301 |

Freshness (probe writes a note with a new word, then searches):

|          | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| -------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A2       | 57     | 2.9                   | 57     | 112    | 0           | 5.4                  | 139    |
| S-shared | 55     | 5.7                   | 84     | 1,416  | 0           | 5.9                  | 214    |
| S-app    | 55     | 6.0                   | 135    | 215    | 0           | 7.6                  | 128    |
| S-engine | 47     | 4.7                   | 63     | 215    | 0           | 7.0                  | 73     |
| S-shard2 | 56     | 5.4                   | 50     | 132    | 0           | 9.6                  | 155    |
| S-shard4 | 56     | 5.3                   | 43     | 70     | 0           | 9.5                  | 163    |

Writes (every app's writes, applied to each architecture in order):

|          | writes | failed attempts | ack p50 ms | ack p95 ms |
| -------- | ------ | --------------- | ---------- | ---------- |
| A2       | 3,842  | 17              | 4.8        | 74         |
| S-shared | 3,842  | 16              | 4.8        | 61         |
| S-app    | 3,842  | 16              | 8.5        | 89         |
| S-engine | 3,842  | 21              | 6.2        | 69         |
| S-shard2 | 3,842  | 23              | 6.2        | 76         |
| S-shard4 | 3,842  | 21              | 7.6        | 96         |

Setup (spawn to ready; B includes the followers' first sweep):

| process              | ms      |
| -------------------- | ------- |
| A2 contacts          | 973     |
| A2 tasks             | 972     |
| A2 notes             | 2,223   |
| A2 events            | 2,466   |
| S-shared all         | 22,225  |
| S-shared rig         | 209     |
| S-shared (all nodes) | 22,443  |
| S-app contacts       | 4,175   |
| S-app tasks          | 4,481   |
| S-app notes          | 9,183   |
| S-app events         | 9,899   |
| S-app rig            | 205     |
| S-app (all nodes)    | 10,111  |
| S-engine es          | 15,092  |
| S-engine fts5        | 19,827  |
| S-engine neo4j       | 118,415 |
| S-engine rig         | 321     |
| S-engine (all nodes) | 118,745 |
| S-shard2 shard2      | 13,044  |
| S-shard2 shard1      | 14,494  |
| S-shard2 rig         | 520     |
| S-shard2 (all nodes) | 15,034  |
| S-shard4 shard2      | 10,961  |
| S-shard4 shard4      | 10,959  |
| S-shard4 shard1      | 11,576  |
| S-shard4 shard3      | 11,675  |
| S-shard4 rig         | 220     |
| S-shard4 (all nodes) | 11,903  |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A2 notes                          | 1.4        | 3.6       | 70         |
| A2 events                         | 1.5        | 3.7       | 62         |
| A2 contacts                       | 0.9        | 2.0       | 52         |
| A2 tasks                          | 1.1        | 3.0       | 58         |
| S-shared all                      | 12.2       | 78.9      | 190        |
| S-shared rig                      | 3.8        | 23.1      | 157        |
| S-app notes                       | 2.7        | 24.8      | 98         |
| S-app events                      | 2.5        | 6.8       | 71         |
| S-app contacts                    | 1.6        | 3.5       | 63         |
| S-app tasks                       | 2.0        | 4.4       | 67         |
| S-app rig                         | 3.6        | 18.8      | 147        |
| S-engine fts5                     | 8.3        | 47.7      | 179        |
| S-engine neo4j                    | 1.9        | 4.4       | 68         |
| S-engine es                       | 1.8        | 3.4       | 76         |
| S-engine rig                      | 3.8        | 15.4      | 157        |
| S-shard2 shard1                   | 6.7        | 33.9      | 141        |
| S-shard2 shard2                   | 5.5        | 35.7      | 135        |
| S-shard2 rig                      | 4.4        | 25.6      | 142        |
| S-shard4 shard1                   | 3.7        | 24.0      | 230        |
| S-shard4 shard2                   | 3.0        | 24.0      | 203        |
| S-shard4 shard3                   | 4.2        | 37.1      | 235        |
| S-shard4 shard4                   | 3.5        | 21.8      | 187        |
| S-shard4 rig                      | 4.5        | 28.6      | 170        |
| container b3nd-search-es          | 29.1       | 79.1      | 1,459      |
| container b3nd-search-neo4j-arena | 41.8       | 151.9     | 1,491      |
| A2 bookmarks                      | 0.9        | 12.6      | 58         |
| S-app bookmarks                   | 7.9        | 43.4      | 144        |

Each architecture's processes together (containers apart):

|          | processes | CPU % mean (sum) | RSS MB max (sum) |
| -------- | --------- | ---------------- | ---------------- |
| A2       | 5         | 5.9              | 300              |
| S-shared | 2         | 16.0             | 347              |
| S-app    | 6         | 20.4             | 590              |
| S-engine | 4         | 15.7             | 480              |
| S-shard2 | 3         | 16.6             | 418              |
| S-shard4 | 5         | 18.8             | 1,025            |

Failure isolation:

- **fail: kill the node holding notes → S-shard4** (S-shard4, 28 settled
  keystrokes in the window): 14× every target answered; 14× nothing: the one
  read failed; e2e p50 17 ms, max 244 ms. {"A2
  notes":{"restartToReadyMs":471,"wallMs":478},"S-shared
  all":{"restartToReadyMs":9708,"wallMs":9710},"S-app
  notes":{"restartToReadyMs":3928,"wallMs":3934},"S-engine
  fts5":{"restartToReadyMs":5049,"wallMs":5051},"S-shard2
  shard1":{"restartToReadyMs":7201,"wallMs":7204},"S-shard4
  shard3":{"restartToReadyMs":4734,"wallMs":4737}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:62038/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:62038/api/v1/read?u=…
- **fail: kill the node holding notes → S-shared** (S-shared, 29 settled
  keystrokes in the window): 26× nothing: the one read failed; 3× every target
  answered; e2e p50 14 ms, max 200 ms. {"A2
  notes":{"restartToReadyMs":471,"wallMs":478},"S-shared
  all":{"restartToReadyMs":9708,"wallMs":9710},"S-app
  notes":{"restartToReadyMs":3928,"wallMs":3934},"S-engine
  fts5":{"restartToReadyMs":5049,"wallMs":5051},"S-shard2
  shard1":{"restartToReadyMs":7201,"wallMs":7204},"S-shard4
  shard3":{"restartToReadyMs":4734,"wallMs":4737}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:60856/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:60856/api/v1/read?u=…
- **fail: kill the node holding notes → S-app** (S-app, 26 settled keystrokes in
  the window): 18× nothing: the one read failed; 8× every target answered; e2e
  p50 10 ms, max 92 ms. {"A2
  notes":{"restartToReadyMs":471,"wallMs":478},"S-shared
  all":{"restartToReadyMs":9708,"wallMs":9710},"S-app
  notes":{"restartToReadyMs":3928,"wallMs":3934},"S-engine
  fts5":{"restartToReadyMs":5049,"wallMs":5051},"S-shard2
  shard1":{"restartToReadyMs":7201,"wallMs":7204},"S-shard4
  shard3":{"restartToReadyMs":4734,"wallMs":4737}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:61088/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:61088/api/v1/read?u=…
- **fail: kill the node holding notes → S-engine** (S-engine, 28 settled
  keystrokes in the window): 20× nothing: the one read failed; 8× every target
  answered; e2e p50 16 ms, max 356 ms. {"A2
  notes":{"restartToReadyMs":471,"wallMs":478},"S-shared
  all":{"restartToReadyMs":9708,"wallMs":9710},"S-app
  notes":{"restartToReadyMs":3928,"wallMs":3934},"S-engine
  fts5":{"restartToReadyMs":5049,"wallMs":5051},"S-shard2
  shard1":{"restartToReadyMs":7201,"wallMs":7204},"S-shard4
  shard3":{"restartToReadyMs":4734,"wallMs":4737}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:61368/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:61368/api/v1/read?u=…
- **fail: kill the node holding notes → A2** (A2, 31 settled keystrokes in the
  window): 16× partial: some targets answered; 15× every target answered; e2e
  p50 40 ms, max 107 ms. {"A2
  notes":{"restartToReadyMs":471,"wallMs":478},"S-shared
  all":{"restartToReadyMs":9708,"wallMs":9710},"S-app
  notes":{"restartToReadyMs":3928,"wallMs":3934},"S-engine
  fts5":{"restartToReadyMs":5049,"wallMs":5051},"S-shard2
  shard1":{"restartToReadyMs":7201,"wallMs":7204},"S-shard4
  shard3":{"restartToReadyMs":4734,"wallMs":4737}}
  - partial: 12 of 16 targets answered; 36 results shown; first error: notes @
    o02/u01: TypeError: error sending request for url
    (http://127.0.0.1:60785/api/notes/search?place=o02%2Fu01&q=2026-11&limit=5):
    client error (Connect): tcp connect error: Connection refu
  - partial: 60 of 80 targets answered; 151 results shown; first error: notes @
    o01/u04: TypeError: error sending request for url
    (http://127.0.0.1:60785/api/notes/search?place=o01%2Fu04&q=chemde&limit=5):
    client error (Connect): tcp connect error: Connection refu
- **fail: kill the node holding notes → S-shard2** (S-shard2, 29 settled
  keystrokes in the window): 21× nothing: the one read failed; 8× every target
  answered; e2e p50 12 ms, max 188 ms. {"A2
  notes":{"restartToReadyMs":471,"wallMs":478},"S-shared
  all":{"restartToReadyMs":9708,"wallMs":9710},"S-app
  notes":{"restartToReadyMs":3928,"wallMs":3934},"S-engine
  fts5":{"restartToReadyMs":5049,"wallMs":5051},"S-shard2
  shard1":{"restartToReadyMs":7201,"wallMs":7204},"S-shard4
  shard3":{"restartToReadyMs":4734,"wallMs":4737}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:61758/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:61758/api/v1/read?u=…
- **fail: stall the node holding notes → S-shard4** (S-shard4, 20 settled
  keystrokes in the window): 16× every target answered; 4× nothing: the one read
  failed; e2e p50 1,713 ms, max 10,004 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-shard2** (S-shard2, 19 settled
  keystrokes in the window): 6× nothing: the one read failed; 13× every target
  answered; e2e p50 7,234 ms, max 10,007 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-shared** (S-shared, 18 settled
  keystrokes in the window): 10× nothing: the one read failed; 8× every target
  answered; e2e p50 7,803 ms, max 10,007 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → A2** (A2, 19 settled keystrokes in the
  window): 7× partial: some targets answered; 12× every target answered; e2e p50
  5,775 ms, max 10,017 ms. {"A2 notes":{},"S-shared all":{},"S-app
  notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4 shard3":{}}
  - partial: 12 of 16 targets answered; 2 results shown; first error: notes @
    o01/u01: TimeoutError: The operation was aborted due to timeout
  - partial: 60 of 80 targets answered; 30 results shown; first error: notes @
    o02/u04: TimeoutError: The operation was aborted due to timeout
- **fail: stall the node holding notes → S-engine** (S-engine, 17 settled
  keystrokes in the window): 4× nothing: the one read failed; 13× every target
  answered; e2e p50 6,069 ms, max 10,005 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-app** (S-app, 19 settled keystrokes
  in the window): 6× nothing: the one read failed; 13× every target answered;
  e2e p50 5,539 ms, max 10,039 ms. {"A2 notes":{},"S-shared all":{},"S-app
  notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4 shard3":{}}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: pause the Neo4j container → S-engine** (S-engine, 26 settled
  keystrokes in the window): 14× every target answered; 12× nothing: the one
  read failed; e2e p50 9,553 ms, max 10,064 ms.
  {"pendingPeak":148,"drainAfterUnpauseMs":4295}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 14200,
    "A2 deploy to findable ms": 622,
    "S-app fill ms": 18,
    "S-shard4 fill ms": 43,
    "S-engine fill ms": 230,
    "S-shard2 fill ms": 43,
    "S-shared fill ms": 135,
    "S-shard4 records written ms": 28849,
    "S-shard4 deploy to findable ms": 28861,
    "S-app records written ms": 30180,
    "S-app deploy to findable ms": 30188,
    "S-shard2 records written ms": 34305,
    "S-shard2 deploy to findable ms": 34318,
    "S-engine records written ms": 38915,
    "S-engine deploy to findable ms": 38925,
    "S-shared records written ms": 42631,
    "S-shared deploy to findable ms": 42655
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|          | targets | equal | rows missing | rows extra | reads failed |
| -------- | ------- | ----- | ------------ | ---------- | ------------ |
| A2       | 6,790   | 6,790 | 0            | 0          | 0            |
| S-shared | 6,790   | 6,790 | 0            | 0          | 0            |
| S-app    | 6,790   | 6,790 | 0            | 0          | 0            |
| S-engine | 6,790   | 6,790 | 0            | 0          | 0            |
| S-shard2 | 6,790   | 6,790 | 0            | 0          | 0            |
| S-shard4 | 6,790   | 6,790 | 0            | 0          | 0            |

### Default scale, full run (`results/scale1.json`)

Run `scale1-2026-12-20T13-56-02-255Z`: 26,700 records (37,787 outputs with their
leaves) in 2 orgs, 82 people; 240 s live; 3967 keystrokes typed, 1498 settled.
Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places), o01/u03
(typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4 places),
o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04 (heavy, 20
places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 232     | 7.3        | 52         | 1.7         | 11          | 0%           | 0%           | 34.1     | 34.1    | 44               | 7.9 KB                    | 4.9 KB | 12.5 KB         | 41.9 KB      | 0      |
| A2      | 214     | 7.6        | 50         | 1.4         | 12          | 0%           | 0%           | 34.0     | 34.0    | 49               | 8.6 KB                    | 4.9 KB | 13.2 KB         | 46.7 KB      | 0      |
| B0      | 234     | 322        | 1,948      | 133         | 675         | 67%          | 67%          | 1.0      | 34.1    | 6,901            | 1.6 MB                    | 2.3 KB | 13.2 MB         | 28.9 MB      | 0      |
| B-FTS5  | 215     | 17         | 96         | 13          | 69          | 12%          | 3%           | 1.0      | 34.5    | 51               | 8.2 KB                    | 5.1 KB | 64.7 KB         | 403.9 KB     | 0      |
| B-ES    | 230     | 28         | 185        | 24          | 164         | 28%          | 8%           | 1.0      | 34.2    | 44               | 7.1 KB                    | 5.1 KB | 57.8 KB         | 242.3 KB     | 0      |
| B-Neo4j | 214     | 33         | 200        | 28          | 178         | 34%          | 7%           | 1.0      | 34.3    | 48               | 7.6 KB                    | 5.1 KB | 60.8 KB         | 240.5 KB     | 0      |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places)  | heavy (20 places)     |
| ------- | --------------------- | --------------------- |
| A1      | 5.4 / 34; 10; 17.0    | 18 / 62; 15; 85.5     |
| A2      | 5.4 / 27; 12; 17.0    | 16 / 84; 20; 85.7     |
| B0      | 208 / 1,783; 541; 1.0 | 770 / 2,677; 943; 1.0 |
| B-FTS5  | 12 / 53; 36; 1.0      | 44 / 175; 145; 1.0    |
| B-ES    | 20 / 166; 120; 1.0    | 58 / 240; 214; 1.0    |
| B-Neo4j | 25 / 180; 164; 1.0    | 58 / 345; 316; 1.0    |

By letters typed (e2e p95 ms):

|         | 1     | 2     | 3     | 4     | 5     | 6+    |
| ------- | ----- | ----- | ----- | ----- | ----- | ----- |
| A1      | 55    | 44    | 54    | 16    | 32    | 55    |
| A2      | 35    | 123   | 111   | 32    | 54    | 45    |
| B0      | 1,948 | 2,175 | 2,526 | 2,126 | 3,042 | 1,738 |
| B-FTS5  | 370   | 165   | 85    | 101   | 90    | 72    |
| B-ES    | 339   | 381   | 232   | 95    | 165   | 173   |
| B-Neo4j | 226   | 180   | 107   | 345   | 83    | 192   |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 89     | 1.2                   | 6.4    | 16     | 0           | 1.4                  | 16     |
| A2      | 81     | 1.1                   | 6.8    | 20     | 0           | 2.2                  | 27     |
| B0      | 82     | 7.1                   | 491    | 1,529  | 0           | 2.5                  | 254    |
| B-FTS5  | 81     | 1.2                   | 7.0    | 21     | 0           | 1.9                  | 38     |
| B-ES    | 81     | 68                    | 676    | 924    | 0           | 48                   | 422    |
| B-Neo4j | 76     | 44                    | 158    | 444    | 0           | 43                   | 188    |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 4,040  | 0               | 1.9        | 12         |
| A2      | 4,040  | 16              | 2.1        | 18         |
| B0      | 7,721  | 0               | 1.3        | 12         |
| B-FTS5  | 7,721  | 18              | 1.9        | 14         |
| B-ES    | 7,721  | 0               | 1.7        | 12         |
| B-Neo4j | 7,721  | 0               | 1.6        | 11         |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A1 tasks    | 346    |
| A2 contacts | 347    |
| A1 contacts | 349    |
| A2 tasks    | 343    |
| A1 events   | 451    |
| A1 notes    | 456    |
| A2 notes    | 552    |
| A2 events   | 559    |
| B0          | 720    |
| B-FTS5      | 2,576  |
| B-ES        | 5,944  |
| B-Neo4j     | 13,191 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.6        | 1.7       | 54         |
| A2 notes                          | 0.9        | 2.1       | 61         |
| A1 events                         | 0.6        | 1.2       | 51         |
| A2 events                         | 0.8        | 1.9       | 55         |
| A1 contacts                       | 0.4        | 1.5       | 51         |
| A2 contacts                       | 0.6        | 1.2       | 51         |
| A1 tasks                          | 0.4        | 1.0       | 48         |
| A2 tasks                          | 0.6        | 1.8       | 51         |
| B0                                | 18.3       | 38.9      | 505        |
| B-FTS5                            | 5.7        | 39.5      | 149        |
| B-ES                              | 6.3        | 29.7      | 162        |
| B-Neo4j                           | 4.0        | 11.9      | 134        |
| container b3nd-search-es          | 88.9       | 186.6     | 1,452      |
| container b3nd-search-neo4j-arena | 42.6       | 191.2     | 1,449      |
| A1 bookmarks                      | 0.5        | 1.3       | 50         |
| A2 bookmarks                      | 0.6        | 1.3       | 57         |

Failure isolation:

- **fail: kill A2 events backend** (A2, 19 settled keystrokes in the window):
  16× partial: some targets answered; 3× every target answered; e2e p50 15 ms,
  max 164 ms. {"restartToReadyMs":309,"wallMs":312}
  - partial: 12 of 16 targets answered; 3 results shown; first error: events @
    o01/u01: TypeError: error sending request for url
    (http://127.0.0.1:60894/api/events/search?place=o01%2Fu01&q=chelpuma&limit=5):
    client error (Connect): tcp connect error: Connection re
  - partial: 18 of 24 targets answered; 2 results shown; first error: events @
    o02/u03: TypeError: error sending request for url
    (http://127.0.0.1:60894/api/events/search?place=o02%2Fu03&q=stairstalis%20pl&limit=5):
    client error (Connect): tcp connect error: Conne
- **fail: kill B-FTS5 search node** (B-FTS5, 19 settled keystrokes in the
  window): 17× nothing: the one read failed; 2× every target answered; e2e p50
  1.3 ms, max 13 ms. {"restartToReadyMs":2148,"note":"a restart sweeps every
  record under the prefix before the indexes count as in step"}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:60946/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:60946/api/v1/read?u=…
- **fail: pause the Neo4j container** (B-Neo4j, 18 settled keystrokes in the
  window): 6× nothing: the one read failed; 12× every target answered; e2e p50
  6,188 ms, max 10,013 ms. {"pendingPeak":496,"drainAfterUnpauseMs":1216}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 2840,
    "A1 deploy to findable ms": 322,
    "A2 deploy to findable ms": 322,
    "B-FTS5 records written ms": 1337,
    "B-FTS5 deploy to findable ms": 1342,
    "B0 records written ms": 1128,
    "B0 deploy to findable ms": 1373,
    "B-ES records written ms": 956,
    "B-ES deploy to findable ms": 9634,
    "B-Neo4j records written ms": 433,
    "B-Neo4j deploy to findable ms": 11278
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 6,790   | 3,440 | 185          | 93,921     | 0            |
| A2      | 6,790   | 6,790 | 0            | 0          | 0            |
| B0      | 6,790   | 3,440 | 185          | 93,921     | 0            |
| B-FTS5  | 6,790   | 6,790 | 0            | 0          | 0            |
| B-ES    | 6,790   | 6,790 | 0            | 0          | 0            |
| B-Neo4j | 6,790   | 6,790 | 0            | 0          | 0            |

- A1: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 869 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- A1: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 56 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )
- B0: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 869 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- B0: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 56 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )

### 5× scale, full run (`results/scale5.json`)

Run `scale5-2026-12-20T14-03-28-547Z`: 133,500 records (188,796 outputs with
their leaves) in 10 orgs, 410 people; 240 s live; 3963 keystrokes typed, 1464
settled. Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places),
o01/u03 (typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4
places), o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04
(heavy, 20 places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 172     | 5.9        | 50         | 1.5         | 12          | 0%           | 1%           | 31.1     | 31.1    | 51               | 8.7 KB                    | 4.4 KB | 12.9 KB         | 66.9 KB      | 0      |
| A2      | 155     | 8.5        | 61         | 2.1         | 14          | 0%           | 1%           | 32.0     | 32.0    | 44               | 8.0 KB                    | 4.6 KB | 12.4 KB         | 49.0 KB      | 0      |
| B0      | 173     | 305        | 2,542      | 113         | 633         | 64%          | 65%          | 1.0      | 31.4    | 6,554            | 1.5 MB                    | 2.1 KB | 12.6 MB         | 26.9 MB      | 0      |
| B-FTS5  | 149     | 18         | 131        | 13          | 106         | 13%          | 5%           | 1.0      | 32.2    | 44               | 7.2 KB                    | 4.8 KB | 57.9 KB         | 316.6 KB     | 0      |
| B-ES    | 172     | 24         | 209        | 21          | 171         | 25%          | 7%           | 1.0      | 31.5    | 37               | 6.4 KB                    | 4.7 KB | 53.2 KB         | 215.3 KB     | 0      |
| B-Neo4j | 150     | 47         | 524        | 41          | 509         | 44%          | 20%          | 1.0      | 31.2    | 38               | 6.3 KB                    | 4.6 KB | 51.9 KB         | 216.2 KB     | 0      |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places)  | heavy (20 places)     |
| ------- | --------------------- | --------------------- |
| A1      | 4.4 / 31; 11; 16.3    | 15 / 89; 22; 80.0     |
| A2      | 6.3 / 43; 14; 16.0    | 22 / 120; 17; 81.1    |
| B0      | 210 / 2,020; 555; 1.0 | 742 / 3,055; 652; 1.0 |
| B-FTS5  | 13 / 88; 68; 1.0      | 46 / 241; 233; 1.0    |
| B-ES    | 18 / 209; 139; 1.0    | 45 / 187; 171; 1.0    |
| B-Neo4j | 37 / 483; 479; 1.0    | 99 / 820; 819; 1.0    |

By letters typed (e2e p95 ms):

|         | 1     | 2     | 3     | 4     | 5     | 6+    |
| ------- | ----- | ----- | ----- | ----- | ----- | ----- |
| A1      | 35    | 33    | 31    | 44    | 315   | 53    |
| A2      | 73    | 29    | 45    | 55    | 67    | 64    |
| B0      | 3,289 | 1,798 | 1,305 | 3,243 | 1,283 | 3,043 |
| B-FTS5  | 224   | 117   | 55    | 63    | 220   | 183   |
| B-ES    | 237   | 437   | 90    | 989   | 78    | 275   |
| B-Neo4j | 2,238 | 2,671 | 160   | 153   | 166   | 583   |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 67     | 0.9                   | 10     | 146    | 0           | 1.4                  | 15     |
| A2      | 59     | 0.9                   | 7.7    | 20     | 0           | 1.7                  | 50     |
| B0      | 60     | 6.4                   | 760    | 2,132  | 0           | 3.9                  | 843    |
| B-FTS5  | 57     | 1.4                   | 11     | 32     | 0           | 2.5                  | 44     |
| B-ES    | 60     | 72                    | 577    | 1,543  | 0           | 66                   | 416    |
| B-Neo4j | 56     | 44                    | 160    | 1,112  | 0           | 40                   | 132    |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 3,826  | 0               | 1.9        | 12         |
| A2      | 3,826  | 16              | 2.2        | 27         |
| B0      | 7,990  | 0               | 1.6        | 9.8        |
| B-FTS5  | 7,990  | 20              | 1.9        | 12         |
| B-ES    | 7,990  | 0               | 1.8        | 11         |
| B-Neo4j | 7,990  | 0               | 1.7        | 8.6        |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A1 contacts | 559    |
| A1 tasks    | 558    |
| A2 tasks    | 1,186  |
| A2 contacts | 1,191  |
| A1 notes    | 1,399  |
| A1 events   | 1,611  |
| A2 events   | 2,446  |
| A2 notes    | 2,630  |
| B0          | 3,510  |
| B-FTS5      | 11,835 |
| B-ES        | 33,206 |
| B-Neo4j     | 49,942 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.6        | 1.6       | 57         |
| A2 notes                          | 1.0        | 2.9       | 68         |
| A1 events                         | 0.5        | 1.4       | 53         |
| A2 events                         | 1.1        | 7.9       | 70         |
| A1 contacts                       | 0.4        | 1.3       | 47         |
| A2 contacts                       | 0.7        | 2.5       | 61         |
| A1 tasks                          | 0.4        | 1.3       | 56         |
| A2 tasks                          | 0.8        | 3.1       | 63         |
| B0                                | 16.8       | 38.6      | 548        |
| B-FTS5                            | 7.2        | 71.3      | 181        |
| B-ES                              | 9.2        | 60.3      | 218        |
| B-Neo4j                           | 4.9        | 19.7      | 176        |
| container b3nd-search-es          | 86.2       | 169.1     | 1,442      |
| container b3nd-search-neo4j-arena | 79.2       | 211.4     | 2,571      |
| A1 bookmarks                      | 0.3        | 1.1       | 49         |
| A2 bookmarks                      | 0.3        | 1.1       | 53         |

Failure isolation:

- **fail: kill A2 events backend** (A2, 18 settled keystrokes in the window):
  13× partial: some targets answered; 5× every target answered; e2e p50 30 ms,
  max 231 ms. {"restartToReadyMs":519,"wallMs":523}
  - partial: 18 of 24 targets answered; 3 results shown; first error: events @
    o01/u03: TypeError: error sending request for url
    (http://127.0.0.1:60361/api/events/search?place=o01%2Fu03&q=chairtobris&limit=5):
    client error (Connect): tcp connect error: Connection
  - partial: 60 of 80 targets answered; 298 results shown; first error: events @
    o02/u04: TypeError: error sending request for url
    (http://127.0.0.1:60361/api/events/search?place=o02%2Fu04&q=s&limit=5):
    client error (Connect): tcp connect error: Connection refused
- **fail: kill B-FTS5 search node** (B-FTS5, 23 settled keystrokes in the
  window): 22× nothing: the one read failed; 1× every target answered; e2e p50
  0.7 ms, max 35 ms. {"restartToReadyMs":4179,"note":"a restart sweeps every
  record under the prefix before the indexes count as in step"}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:60523/api/v1/read?u=…
  - nothing: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:60523/api/v1/read?u=…
- **fail: pause the Neo4j container** (B-Neo4j, 20 settled keystrokes in the
  window): 7× nothing: the one read failed; 13× every target answered; e2e p50
  6,818 ms, max 10,012 ms. {"pendingPeak":499,"drainAfterUnpauseMs":443}
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - nothing: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 14200,
    "A1 deploy to findable ms": 536,
    "A2 deploy to findable ms": 944,
    "B0 records written ms": 1540,
    "B0 deploy to findable ms": 1554,
    "B-FTS5 records written ms": 6830,
    "B-FTS5 deploy to findable ms": 6833,
    "B-ES records written ms": 2027,
    "B-ES deploy to findable ms": 63590,
    "B-Neo4j records written ms": 1458,
    "B-Neo4j deploy to findable ms": 67303
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 6,790   | 3,507 | 59           | 83,705     | 0            |
| A2      | 6,790   | 6,790 | 0            | 0          | 0            |
| B0      | 6,790   | 3,507 | 59           | 83,705     | 0            |
| B-FTS5  | 6,790   | 6,790 | 0            | 0          | 0            |
| B-ES    | 6,790   | 6,790 | 0            | 0          | 0            |
| B-Neo4j | 6,790   | 6,790 | 0            | 0          | 0            |

- A1: o01/u03 typed "tasen" in notes @ o01/t2: 2 missing (e.g. {"title":"Tasén
  sti stusli","body":"fourisbrussu trou lailsivo stari cisbetoumen gourchainnum
  bremerrobres gou), 0 extra
- A1: o01/u01 typed "T" in notes @ o01/u01: 0 missing, 500 extra (e.g.
  {"title":"Pimpai stusstomoum moraicair","body":"pis brin nelrir chemde
  voufasstail bailchirpamma statalstu bri)
- A1: o01/u01 typed "T" in notes @ o01/t3: 0 missing, 37 extra (e.g.
  {"title":"Pousgomvor rusbimvos raifail","body":"chemde chor cailchaissem bous
  sarsaimgoustrul chemde bous bous)
- B0: o01/u03 typed "tasen" in notes @ o01/t2: 2 missing (e.g. {"title":"Tasén
  sti stusli","body":"fourisbrussu trou lailsivo stari cisbetoumen gourchainnum
  bremerrobres gou), 0 extra
- B0: o01/u01 typed "T" in notes @ o01/u01: 0 missing, 500 extra (e.g.
  {"title":"Pimpai stusstomoum moraicair","body":"pis brin nelrir chemde
  voufasstail bailchirpamma statalstu bri)
- B0: o01/u01 typed "T" in notes @ o01/t3: 0 missing, 37 extra (e.g.
  {"title":"Pousgomvor rusbimvos raifail","body":"chemde chor cailchaissem bous
  sarsaimgoustrul chemde bous bous)

### Default scale without B0 (`results/scale1-no-b0.json`)

Run `scale1-2026-12-20T14-13-47-458Z`: 26,700 records (37,787 outputs with their
leaves) in 2 orgs, 82 people; 180 s live; 3016 keystrokes typed, 1165 settled.
Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places), o01/u03
(typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4 places),
o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04 (heavy, 20
places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 233     | 2.3        | 9.2        | 0.4         | 2.0         | 0%           | 0%           | 32.0     | 32.0    | 50               | 8.8 KB                    | 4.6 KB | 13.2 KB         | 50.2 KB      | 0      |
| A2      | 234     | 2.7        | 15         | 0.5         | 1.6         | 0%           | 0%           | 31.9     | 31.9    | 36               | 6.9 KB                    | 4.6 KB | 11.2 KB         | 35.6 KB      | 0      |
| B-FTS5  | 232     | 8.3        | 42         | 6.6         | 35          | 3%           | 0%           | 1.0      | 32.1    | 52               | 8.5 KB                    | 4.8 KB | 67.0 KB         | 331.4 KB     | 0      |
| B-ES    | 233     | 9.2        | 37         | 7.5         | 30          | 0%           | 0%           | 1.0      | 32.3    | 55               | 9.0 KB                    | 4.8 KB | 70.2 KB         | 335.5 KB     | 0      |
| B-Neo4j | 233     | 14         | 79         | 13          | 74          | 8%           | 4%           | 1.0      | 32.3    | 51               | 8.3 KB                    | 4.8 KB | 65.6 KB         | 301.5 KB     | 0      |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places) | heavy (20 places)   |
| ------- | -------------------- | ------------------- |
| A1      | 2.1 / 5.1; 1.9; 16.0 | 6.3 / 16; 2.4; 80.0 |
| A2      | 2.2 / 6.7; 1.5; 16.1 | 7.2 / 22; 2.6; 80.0 |
| B-FTS5  | 6.7 / 20; 15; 1.0    | 21 / 59; 56; 1.0    |
| B-ES    | 8.0 / 19; 17; 1.0    | 20 / 55; 49; 1.0    |
| B-Neo4j | 12 / 42; 41; 1.0     | 31 / 555; 552; 1.0  |

By letters typed (e2e p95 ms):

|         | 1  | 2   | 3   | 4   | 5   | 6+  |
| ------- | -- | --- | --- | --- | --- | --- |
| A1      | 25 | 8.2 | 8.4 | 15  | 7.3 | 8.0 |
| A2      | 26 | 10  | 15  | 9.4 | 8.8 | 18  |
| B-FTS5  | 43 | 26  | 34  | 27  | 24  | 55  |
| B-ES    | 37 | 55  | 31  | 25  | 19  | 22  |
| B-Neo4j | 84 | 40  | 233 | 35  | 182 | 161 |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 72     | 0.5                   | 1.7    | 3.5    | 0           | 0.7                  | 3.5    |
| A2      | 72     | 0.5                   | 1.7    | 5.6    | 0           | 0.9                  | 2.8    |
| B-FTS5  | 72     | 0.8                   | 2.3    | 3.0    | 0           | 1.4                  | 6.1    |
| B-ES    | 70     | 33                    | 63     | 76     | 0           | 32                   | 58     |
| B-Neo4j | 69     | 36                    | 52     | 1,192  | 0           | 36                   | 42     |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 2,852  | 0               | 1.2        | 3.5        |
| A2      | 2,852  | 0               | 1.4        | 4.4        |
| B-FTS5  | 5,388  | 0               | 1.2        | 4.3        |
| B-ES    | 5,388  | 0               | 1.0        | 4.1        |
| B-Neo4j | 5,388  | 0               | 1.0        | 3.4        |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A2 tasks    | 334    |
| A1 tasks    | 335    |
| A1 contacts | 340    |
| A2 contacts | 338    |
| A1 notes    | 448    |
| A1 events   | 443    |
| A2 notes    | 545    |
| A2 events   | 648    |
| B-FTS5      | 2,366  |
| B-ES        | 5,329  |
| B-Neo4j     | 12,567 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.5        | 3.1       | 72         |
| A2 notes                          | 0.7        | 3.1       | 74         |
| A1 events                         | 0.5        | 2.8       | 68         |
| A2 events                         | 0.7        | 1.9       | 65         |
| A1 contacts                       | 0.4        | 1.3       | 52         |
| A2 contacts                       | 0.5        | 1.6       | 55         |
| A1 tasks                          | 0.4        | 1.6       | 55         |
| A2 tasks                          | 0.6        | 1.6       | 56         |
| B-FTS5                            | 4.3        | 8.2       | 162        |
| B-ES                              | 4.5        | 7.6       | 186        |
| B-Neo4j                           | 3.1        | 5.3       | 171        |
| container b3nd-search-es          | 41.3       | 61.3      | 1,437      |
| container b3nd-search-neo4j-arena | 31.6       | 164.5     | 1,205      |

Failure isolation:

Fifth app:

```json
{}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 5,432   | 2,715 | 198          | 81,684     | 0            |
| A2      | 5,432   | 5,432 | 0            | 0          | 0            |
| B-FTS5  | 5,432   | 5,432 | 0            | 0          | 0            |
| B-ES    | 5,432   | 5,432 | 0            | 0          | 0            |
| B-Neo4j | 5,432   | 5,432 | 0            | 0          | 0            |

- A1: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- A1: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 869 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- A1: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 58 extra (e.g.
  {"title":"Gonpusain mucoulcer rirbrisnena","body":"selvan plorvainbucor toul
  bous stilrairmousstam velroun air)

### 5× scale without B0 (`results/scale5-no-b0.json`)

Run `scale5-2026-12-20T14-18-57-687Z`: 133,500 records (188,796 outputs with
their leaves) in 10 orgs, 410 people; 180 s live; 2961 keystrokes typed, 1134
settled. Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places),
o01/u03 (typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4
places), o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04
(heavy, 20 places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 228     | 3.0        | 15         | 0.6         | 3.1         | 0%           | 0%           | 32.0     | 32.0    | 38               | 7.1 KB                    | 4.6 KB | 11.4 KB         | 37.7 KB      | 0      |
| A2      | 227     | 4.4        | 22         | 1.0         | 5.3         | 0%           | 0%           | 31.8     | 31.8    | 34               | 6.6 KB                    | 4.6 KB | 10.9 KB         | 32.6 KB      | 0      |
| B-FTS5  | 227     | 10         | 61         | 8.4         | 56          | 6%           | 0%           | 1.0      | 32.1    | 37               | 6.1 KB                    | 4.8 KB | 51.1 KB         | 203.5 KB     | 0      |
| B-ES    | 226     | 11         | 51         | 9.6         | 44          | 3%           | 0%           | 1.0      | 32.5    | 49               | 8.1 KB                    | 4.8 KB | 64.4 KB         | 379.3 KB     | 0      |
| B-Neo4j | 226     | 19         | 94         | 17          | 91          | 10%          | 3%           | 1.0      | 32.2    | 34               | 5.8 KB                    | 4.8 KB | 49.0 KB         | 168.2 KB     | 0      |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places) | heavy (20 places)   |
| ------- | -------------------- | ------------------- |
| A1      | 2.3 / 10; 2.7; 16.0  | 7.3 / 19; 4.7; 80.0 |
| A2      | 3.1 / 17; 5.3; 16.0  | 8.8 / 46; 5.6; 80.0 |
| B-FTS5  | 7.9 / 46; 43; 1.0    | 22 / 138; 137; 1.0  |
| B-ES    | 9.1 / 37; 29; 1.0    | 25 / 91; 58; 1.0    |
| B-Neo4j | 15 / 81; 65; 1.0     | 35 / 249; 244; 1.0  |

By letters typed (e2e p95 ms):

|         | 1  | 2   | 3   | 4  | 5   | 6+ |
| ------- | -- | --- | --- | -- | --- | -- |
| A1      | 25 | 53  | 9.6 | 12 | 23  | 13 |
| A2      | 27 | 22  | 12  | 47 | 22  | 18 |
| B-FTS5  | 47 | 41  | 60  | 83 | 43  | 87 |
| B-ES    | 52 | 79  | 54  | 30 | 24  | 49 |
| B-Neo4j | 73 | 307 | 57  | 92 | 106 | 91 |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 72     | 0.6                   | 2.0    | 6.8    | 0           | 0.7                  | 2.8    |
| A2      | 72     | 0.6                   | 3.3    | 23     | 0           | 1.0                  | 16     |
| B-FTS5  | 72     | 0.7                   | 3.1    | 180    | 0           | 1.3                  | 6.9    |
| B-ES    | 70     | 34                    | 66     | 102    | 0           | 33                   | 67     |
| B-Neo4j | 70     | 34                    | 49     | 415    | 0           | 33                   | 48     |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 2,852  | 0               | 1.2        | 4.2        |
| A2      | 2,852  | 0               | 1.5        | 7.6        |
| B-FTS5  | 5,633  | 0               | 1.3        | 5.2        |
| B-ES    | 5,633  | 0               | 1.1        | 5.0        |
| B-Neo4j | 5,633  | 0               | 1.1        | 4.0        |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A1 tasks    | 549    |
| A1 contacts | 552    |
| A2 contacts | 964    |
| A1 notes    | 1,071  |
| A2 tasks    | 1,062  |
| A1 events   | 1,389  |
| A2 notes    | 1,995  |
| A2 events   | 2,096  |
| B-FTS5      | 11,610 |
| B-ES        | 30,749 |
| B-Neo4j     | 51,529 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.6        | 1.8       | 61         |
| A2 notes                          | 0.9        | 2.0       | 71         |
| A1 events                         | 0.5        | 1.5       | 61         |
| A2 events                         | 0.9        | 2.3       | 72         |
| A1 contacts                       | 0.4        | 0.9       | 54         |
| A2 contacts                       | 0.6        | 1.2       | 63         |
| A1 tasks                          | 0.4        | 0.9       | 54         |
| A2 tasks                          | 0.7        | 1.3       | 67         |
| B-FTS5                            | 4.8        | 10.3      | 120        |
| B-ES                              | 5.2        | 9.7       | 198        |
| B-Neo4j                           | 2.9        | 4.9       | 143        |
| container b3nd-search-es          | 45.4       | 84.9      | 1,438      |
| container b3nd-search-neo4j-arena | 41.5       | 237.2     | 1,942      |

Failure isolation:

Fifth app:

```json
{}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 5,432   | 2,737 | 10           | 76,338     | 0            |
| A2      | 5,432   | 5,432 | 0            | 0          | 0            |
| B-FTS5  | 5,432   | 5,432 | 0            | 0          | 0            |
| B-ES    | 5,432   | 5,432 | 0            | 0          | 0            |
| B-Neo4j | 5,432   | 5,432 | 0            | 0          | 0            |

- A1: o01/u03 typed "tasen" in notes @ o01/t2: 2 missing (e.g. {"title":"Tasén
  sti stusli","body":"fourisbrussu trou lailsivo stari cisbetoumen gourchainnum
  bremerrobres gou), 0 extra
- A1: o01/u01 typed "T" in notes @ o01/u01: 0 missing, 500 extra (e.g.
  {"title":"Pimpai stusstomoum moraicair","body":"pis brin nelrir chemde
  voufasstail bailchirpamma statalstu bri)
- A1: o01/u01 typed "T" in notes @ o01/t3: 0 missing, 37 extra (e.g.
  {"title":"Pousgomvor rusbimvos raifail","body":"chemde chor cailchaissem bous
  sarsaimgoustrul chemde bous bous)
