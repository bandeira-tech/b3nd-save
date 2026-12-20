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
  keystroke, one locator per grant.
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
deno run -A driver/report.ts results/<run>.json   # tables from a run
```

Knobs (all flags): `--scale` (orgs = 2 × scale), `--duration` (s live, 240),
`--typists` (8), `--key-ms` (120), `--debounce-ms` (250), `--write-ms` (one op
per app every 250 ms), `--probe-ms`, `--fail-ms` (15000), `--timeout-ms`
(10000), `--engines=fts5,es,neo4j`, `--es-refresh=true|false|wait_for`,
`--b0=on|off`, `--failures=on|off`, `--fifth=on|off`, `--hold=on` (keep it up
after the run). A run writes `results/<run>.json`; the run drops its
Elasticsearch indexes when it ends.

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
8. **Deletes do not travel over the released HTTP binding.** `HttpClient`
   refuses a payload that is not bytes, and the binding has no delete; removal
   is an agreement between the parties. The arena's node takes the JSON `null`
   as a delete (`b/node.ts`). A custom backend has `POST /delete`.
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
