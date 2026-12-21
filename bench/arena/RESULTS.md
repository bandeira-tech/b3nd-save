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
  -p 127.0.0.1:7691:7687 -e NEO4J_AUTH=none \
  -e NEO4J_server_memory_heap_initial__size=2G \
  -e NEO4J_server_memory_heap_max__size=2G \
  -e NEO4J_server_memory_pagecache_size=1G neo4j:5
# Elasticsearch: the shared one at http://127.0.0.1:9200 (indexes arena-*).
deno task arena --port=8790            # dashboard: http://127.0.0.1:8790/
deno task arena --scale=5 --port=8790  # 5× the orgs
deno task arena --suite=strategies --port=8790  # the routing strategies
deno task nested && deno task arena --move=nested --port=8790  # nested bytes
deno task nested-large && deno task arena --move=nested-large --port=8790
deno task arena --suite=reshard --move=nested-large   # live moves (round 4)
deno run -A driver/report.ts results/<run>.json   # tables from a run
deno run -A driver/medians.ts results/round4/reshard-dual-s1-r*.json  # medians
```

Knobs (all flags): `--scale` (orgs = 2 × scale), `--duration` (s live, 240),
`--typists` (8), `--key-ms` (120), `--debounce-ms` (250), `--write-ms` (one op
per app every 250 ms), `--probe-ms`, `--fail-ms` (15000), `--deadline-ms` (2000,
a read's wait on Elasticsearch or Neo4j), `--timeout-ms` (10000),
`--engines=fts5,es,neo4j`, `--es-refresh=true|false|wait_for`, `--b0=on|off`,
`--failures=on|off`, `--fifth=on|off`, `--hold=on` (keep it up after the run),
`--suite=engines|strategies|reshard`, `--move=released|nested|nested-large`,
`--move-mode=dual|catchup`, `--around-ms` (30000, the checker's window before
and after each move), `--move-page` (500 rows per page), `--cleanup=on` (remove
the run's own `/tmp/arena/<run>` once its results are written). A run writes
`results/<run>.json`; the run drops its Elasticsearch indexes when it ends.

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

## Round 5: today's fixes (before → after)

`bench/search-arena` merged `fix/search-deadline-gaps` (be599d6: `deadlineMs`
required on `ftsSearch`, `page` required on scan and postings, an Elasticsearch
`_msearch` item that fails refuses only its own search, Neo4j `status()` bounded
by the deadline) and `fix/search-engine-load` (cfba40e: one Neo4j plan for every
batch size, and `warmNeo4jSearch`). These merges are on the bench branch only;
`feat/search` is untouched. The arena now:

- gives `ftsSearch` its 2 s deadline;
- warms each Neo4j index when its fill ends (the node is not ready until it
  has), and warms every index as soon as the failure drill unpauses Neo4j
  (`POST /arena/warm`);
- runs the Elasticsearch followers with `refresh: false` (`--es-refresh=false`;
  round 3 and the 22:52 run used `true`). That trades up to about a second of
  findability lag for Elasticsearch CPU.

Runs: `results/round5/engines-s1-r{1,2,3}.json` and `engines-s5-r1.json`. Same
suite as round 3 and the 22:52 run
(`results/scale1-2026-12-20T21-52-33-628Z.json`): A1, A2, B0, B-FTS5, B-ES and
B-Neo4j, every failure drill, the fifth app, 240 s, nested-large bytes. Only one
5× run: a second would begin by wiping a 5× Neo4j graph, which ran Neo4j out of
transaction memory in round 2.

**Load.** Round 3 ran at a median of 7, the 22:52 run at 22. Round 5's 1× runs
ran at medians of 13, 20 and 10, and run 2 peaked at 51. A2, the control, was
twice as slow as in round 3 at 1× (16 / 152 against 7.9 / 82 ms), so the 1×
latency columns compare machines more than code. The 5× run (median 10.5) had A2
back at round 3's numbers (7.0 / 78 against 7.7 / 70), and it is the fair before
→ after.

### 5× (round 3 → round 5)

|              | e2e p50 / p95 ms       | node p95 ms | heavy e2e p95 | complete / partial / blank | ack → findable p50 / p95 / max ms    | delete → gone p50 | new app findable s (fill) | received       |
| ------------ | ---------------------- | ----------- | ------------- | -------------------------- | ------------------------------------ | ----------------- | ------------------------- | -------------- |
| A2 (control) | 7.7 / 70 → 7.0 / 78    | 21 → 14     | 139 → 109     | 207/0/0 → 211/0/0          | 0.9 / 7.4 / 24 → 0.7 / 14 / 57       | 1.5 → 1.2         | 0.7 → 0.5                 | 13.7 → 12.5 KB |
| B-FTS5       | 17 / 97 → 13 / 96      | 73 → 71     | 175 → 153     | 207/0/0 → 211/0/0          | 1.6 / 20 / 59 → 1.4 / 14 / 84        | 2.4 → 2.3         | 6.9 → 2.8 (0.01 → 0.00)   | 17.6 → 18.0 KB |
| B-ES         | 23 / 275 → 22 / 211    | 248 → 184   | 383 → 239     | 230/0/0 → 232/0/0          | 43 / 477 / 922 → 645 / 1,064 / 1,501 | 41 → 1,028        | 9.3 → 5.4 (6.9 → 2.9)     | 17.7 → 16.9 KB |
| B-Neo4j      | 36 / 225 → 28 / 242    | 218 → 214   | 353 → 379     | 201/4/6 → 210/0/0          | 43 / 172 / 3,936 → 37 / 274 / 472    | 43 → 38           | 10.5 → 6.3 (8.5 → 3.7)    | 17.2 → 18.0 KB |
| B0           | 213 / 1,388 → 52 / 341 | 476 → 195   | 1,454 → 475   | 230/0/0 → 235/0/0          | 3.9 / 262 / 380 → 1.8 / 76 / 159     | 2.7 → 1.6         | 2.0 → 0.7                 | 8.1 → 1.6 MB   |

### 1× (round 3 → the 22:52 run → round 5, median of 3)

|              | e2e p50 / p95 ms                     | node p95 ms       | heavy e2e p95       | complete / partial / blank (round 5: 3 runs summed) | ack → findable p50 / p95 ms            | new app findable s (fill)             |
| ------------ | ------------------------------------ | ----------------- | ------------------- | --------------------------------------------------- | -------------------------------------- | ------------------------------------- |
| A2 (control) | 7.9 / 82 → 41 / 231 → 16 / 152       | 25 → 43 → 35      | 179 → 266 → 243     | 157/0/0 → 197/0/0 → 589/0/0                         | 0.9 / 20 → 9.6 / 127 → 2.0 / 21        | 0.3 → 1.3 → 2.4                       |
| B-FTS5       | 12 / 103 → 73 / 292 → 23 / 284       | 75 → 213 → 161    | 202 → 377 → 350     | 157/0/0 → 195/0/0 → 578/0/0                         | 1.7 / 24 → 13 / 110 → 4.0 / 98         | 0.7 → 2.0 → 5.6                       |
| B-ES         | 27 / 255 → 317 / 1,826 → 41 / 387    | 205 → 1,742 → 354 | 286 → 1,928 → 387   | 175/0/0 → 184/10/23 → 629/1/8                       | 44 / 493 → 1,084 / 4,965 → 752 / 1,669 | 2.2 → 20.3 → 26.8 (0.8 → 10.0 → 13.5) |
| B-Neo4j      | 37 / 342 → 240 / 1,624 → 59 / 569    | 315 → 1,592 → 525 | 416 → 1,473 → 1,064 | 154/0/0 → 100/6/86 → 562/0/1                        | 44 / 399 → 497 / 3,447 → 48 / 456      | 2.9 → 20.3 → 24.0 (1.7 → 10.9 → 17.6) |
| B0           | 219 / 2,132 → 276 / 1,090 → 79 / 798 | 758 → 607 → 390   | 2,648 → 1,369 → 950 | 177/0/0 → 215/0/0 → 646/0/0                         | 11 / 880 → 40 / 613 → 9.5 / 192        | void → 0.3 → 1.4                      |

### Failure drills

Keystrokes shown in each 15 s window, complete / partial / blank:

| what failed                | round 3, 1× | 22:52 run  | round 5, 1× (r1, r2, r3) | round 3, 5× | round 5, 5× |
| -------------------------- | ----------- | ---------- | ------------------------ | ----------- | ----------- |
| A2's events backend killed | 5 / 14 / 0  | 2 / 14 / 0 | 4/17/0, 4/15/0, 3/15/0   | 4 / 18 / 0  | 3 / 18 / 0  |
| B-FTS5's node killed       | 2 / 0 / 19  | 1 / 0 / 20 | 4/0/18, 3/0/18, 7/0/15   | 4 / 0 / 17  | 6 / 0 / 17  |
| Neo4j paused (B-Neo4j)     | 4 / 0 / 15  | 5 / 2 / 15 | 5/0/16, 6/2/24, 8/0/15   | 6 / 0 / 13  | 7 / 0 / 15  |

- **Neo4j's warm-up after the unpause** took 0.2 to 3.8 s at 1× (0.9 s at 5×),
  most of it the contacts index (0.16 to 2.7 s). The followers drained 0.2 to
  1.0 s after it. While Neo4j is paused every search is still refused at the 2 s
  deadline (B-Neo4j has no other engine to answer from), as in round 3.
- **B-FTS5's restart to ready** was 1.8 to 4.3 s (4.1 s at 5×), against 1.1 and
  3.4 s in round 3, at twice the load.
- **Warm-ups after the fills** took 3 to 1,939 ms per index (contacts the
  slowest in most runs). They ran before the node said it was ready, so no
  reader's search waited for a compile.

### Correctness

Every B engine answered exactly in every run: 6,790 of 6,790 targets, at both
scales, for B-FTS5, B-ES and B-Neo4j, as before. A2 was exact too. A1 and B0
still match substrings (3,413 to 3,493 equal).

### What changed

- **Neo4j stopped refusing in steady state.** At 5× it was 201 complete, 4
  partial and 6 blank in round 3; in round 5 it was 210 / 0 / 0. One plan for
  every batch, compiled once and warmed after the fill, ends the searches that
  spent their deadline compiling. At 1×, under a load of 10 to 51, one blank in
  562. Its p95 did not move (225 → 242 ms at 5×); its freshness tail did: max
  3.9 s → 0.5 s.
- **Elasticsearch on `refresh: false`** is the expected trade. ack → findable
  went from 43 to 645 ms p50 (p95 477 → 1,064 ms) and delete → gone to about 1
  s, and in exchange its tail fell: p95 275 → 211 ms and node p95 248 → 184 at
  5×, heavy reader 383 → 239 ms. At 1× its worst probe took 18 s, in run 2 at
  load 51, where all 8 of its blank keystrokes fell; every probe was found.
- **New apps are findable sooner at 5×**: Elasticsearch 9.3 → 5.4 s, Neo4j 10.5
  → 6.3 s, FTS5 6.9 → 2.8 s. At 1× they were slower than round 3 (24 to 27 s for
  Elasticsearch and Neo4j), as were A's (0.3 → 2.4 s), at a load of 10 to 51.
- **B0 carries 1.6 MB instead of 8 MB** with large listings nested (round 4):
  p50 213 → 52 ms at 5×.
- **What did not change**: a dead node or a paused engine that is the node's
  only engine still blanks the read; FTS5 and A2 are as they were.

## Round 4: moving data between live nodes

Rounds 1 to 3 measured fixed layouts. Round 4 moves a URI prefix from one live
node to another under the arena's full read and write load, so a layout can
change while it serves. **`receive` is fire-and-forget; settlement is confirmed
by `read` or `observe`.** Every step below confirms what it sent by reading it
back.

The move (`b/reshard.ts`, driven by `--suite=reshard` in `driver/arena.ts`),
with node operations only:

1. **Start** the new node, empty but for the declarations.
2. **Dual-write.** The new node's patterns join the rig's routes after the old
   node's. Reads still go to the old node (first match), every write goes to
   both (every match), and a removal goes to both.
3. **Copy.** The prefix is read from the old node in pages
   (`<prefix>**?fn=find&limit=500`, following each page's cursor slot). Each
   page is sent to the new node (`receive`, through a one-route b3nd-core
   `Rig`), then its URIs are read back from the new node before the next page
   goes. A row still absent after 2 s is read again at the source and sent
   again, unless the source no longer holds it. `op.settled` is timed but never
   waited on.
4. **Reconcile.** Both nodes are paged, and every URI where they differ is read
   again on both and set to the old node's version (a send, or a removal in the
   new node's process). Passes repeat until one reads both sides equal.
5. **In step and findable.** The new node's followers have nothing pending, and
   every moved record is found by searching the new node directly: each record
   is searched by a word of its own text, about 400 to 2,300 searches at 1×.
6. **Flip.** The old node's patterns lose the prefix (b3nd patterns have no
   "except", so the shared node now lists the apps it keeps). The rig rereads
   its routes.
7. **Retire.** The old copy is paged and removed in the old node's own process
   (its in-process worker). It never goes over HTTP. A second pass takes any
   write sent under the old routes.

Two moves per run. **Notes off the shared node** (S-shared → a notes node: every
place's `notes/` prefix, 82 places at 1×). **Two shards grow to four**
(S-shard2: places whose hash mod 4 is 2 or 3 move to shard3 and shard4, half of
each shard's places, whole places with every app, leaf and fold). A2 runs beside
them as the machine's control. Each move has 30 s of checking before, the move
itself, then 30 s after.

**Why dual-write and not a catch-up pass after the flip.** Mutable URIs carry no
version. A catch-up from the old node after the flip cannot tell an old write
from a newer one that landed on the new node since, and cannot tell a removal on
the old node from a record written to the new one. With dual-write, the old node
stays a complete source until the flip, and the new node is read against it
until the two are equal, before anything depends on the new node alone. The
arena also runs the catch-up design as a control (`--move-mode=catchup`: copy
with writes on the old node only, flip, then one pass that copies whatever
differs), and measures what it loses.

**What "lost" is.** After each move, and again after the run with writers
stopped, the new owner's whole store under the moved scope is read back and
compared with the driver's truth (every write the apps made). Every record must
be there with the bytes of its last write and every leaf must be present. No
record the truth removed may be there, and the old node must hold no row under
the moved prefixes. This is read-back, not acks. Right after the move, records a
write was still touching are left out (2 to 7 per move); at the end nothing is
left out.

Runs: `results/round4/reshard-dual-s1-r{1,2,3}.json`,
`reshard-catchup-s1-r{1,2,3}.json`, `reshard-dual-s5-r{1,2,3}.json`, on
b3nd-move `fix/nested-bytes-large-lists` (575811f). Load (1-minute average): the
1× runs had medians of 9.5 to 14.6 and peaks of 15 to 19 (another agent was
measuring Elasticsearch and Neo4j). The 5× runs had medians of 12.6, 6.0 and
8.0. Medians over 3 runs, with the range in brackets.

### The moves

|                                    | outputs moved | copy s         | outputs/s           | move start → every record findable on the new node, s | copy end → index in step ms | whole move s  | retire s       | writes during the move (in the moved scope), 3 runs | lost | left on the old node |
| ---------------------------------- | ------------- | -------------- | ------------------- | ----------------------------------------------------- | --------------------------- | ------------- | -------------- | --------------------------------------------------- | ---- | -------------------- |
| 1×, notes off the shared node      | 9,513         | 14 (6.0 – 22)  | 690 (441 – 1,598)   | 17 (8.0 – 25)                                         | 530 (215 – 567)             | 22 (14 – 38)  | 5.3 (4.4 – 12) | 1,003 (250)                                         | 0    | 0                    |
| 1×, two shards grow to four        | 28,332        | 17 (12 – 40)   | 1,635 (716 – 2,439) | 20 (13 – 43)                                          | 681 (165 – 801)             | 32 (22 – 60)  | 11 (7.6 – 16)  | 1,464 (753)                                         | 0    | 0                    |
| 5×, notes off the shared node      | 47,257        | 21 (18 – 45)   | 2,294 (1,049–2,614) | 27 (24 – 56)                                          | 570 (563 – 1,048)           | 39 (39 – 71)  | 14 (11 – 15)   | 2,042 (510)                                         | 0    | 0                    |
| 5×, two shards grow to four        | 95,886        | 62 (31 – 85)   | 1,542 (1,128–3,062) | 71 (39 – 106)                                         | 2,138 (506 – 10,857)        | 92 (55 – 147) | 20 (16 – 38)   | 3,984 (1,997)                                       | 0    | 0                    |
| 1×, notes, catch-up control        | 9,514         | 8.0 (7.9 – 10) | 1,187 (952 – 1,200) | 16 (15 – 17)                                          | 2 (2 – 7)                   | 21 (20 – 22)  | 9.2 (8.1 – 12) | 768 (192)                                           | 13   | 0                    |
| 1×, grow to four, catch-up control | 28,431        | 15 (8.1 – 16)  | 1,856 (1,755–3,478) | 23 (14 – 24)                                          | 5 (4 – 17)                  | 31 (19 – 31)  | 10 (8.9 – 13)  | 1,036 (552)                                         | 25   | 0                    |

- **No write was lost with dual-write**: 0 in 6 runs and 12 moves, read back at
  the end from the new owner. That covers 9,642 to 67,667 records and up to
  27,889 leaves per move, after 3,510 writes into the moved scopes while they
  moved (8,493 in all). The old nodes kept 0 rows.
- **Reconcile did real work at 5×.** In 2 of the 3 grow runs its first pass
  found one URI where a copied page had raced a live write, and set it before
  the flip; the next pass read both sides equal. At 1× every first pass was
  already equal.
- **The catch-up control lost writes every time**: 13 records over 3 runs for
  notes (5 edits overwritten by an older version, 8 removed records brought
  back) and 25 for the grow (11 overwritten, 14 brought back, plus 6 orphaned
  leaves). They stay wrong: the end-of-run correctness check found S-shared
  exact on 5,404 to 5,427 of 5,432 targets and S-shard2 on 5,401 to 5,417. With
  dual-write every architecture was exact, 5,432 of 5,432, in every run.
- **Findable lag.** The new node's index was in step 0.2 to 0.8 s after the
  copy's last page at 1× (0.5 to 2.1 s at 5×; 10.9 s in the most loaded run).
  The check that every moved record is findable on the new node passed on its
  first pass in every dual run. "Move start → findable" is the copy, the
  reconcile, the follow and that one pass.
- **The read-back paces the copy.** No row was ever sent twice in these runs. A
  first version sent page after page without reading back, and flooded the new
  node: `op.settled` p95 13 s, the 1× grow copy 62 s instead of about 11 s, 527
  rows resent. With the read-back, `op.settled` (timed only) was 17 to 54 ms p50
  and 158 to 492 ms p95 for the notes moves, and 269 to 296 ms p50 and 671 to
  1,063 ms p95 for the grows.
- **Rate.** 690 to 2,300 outputs/s per move, from one node to another, while
  both serve the omnibar. The quieter 5× runs (load 6 to 8) reached 2,600 to
  3,100 outputs/s; the 1× runs at load 10 to 15 were the slowest.

### Answers during the move

A checker searched through the rig every 200 ms for one of 16 people, every
match in the moved scope (notes in every place they reach; every app in the
moving places), and compared the answer with the truth. Records a write was
touching are left out. Targets answered exactly, every run summed:

|                     | before        | during          | after         |
| ------------------- | ------------- | --------------- | ------------- |
| 1×, notes, dual     | 2,303 / 2,303 | 1,538 / 1,538   | 2,181 / 2,181 |
| 1×, grow, dual      | 4,116 / 4,116 | 3,868 / 3,868   | 4,156 / 4,156 |
| 5×, notes, dual     | 2,409 / 2,409 | 3,339 / 3,339   | 2,501 / 2,501 |
| 5×, grow, dual      | 4,280 / 4,280 | 11,524 / 11,524 | 4,916 / 4,916 |
| 1×, notes, catch-up | 2,020 / 2,020 | 1,281 / 1,283   | 2,302 / 2,302 |
| 1×, grow, catch-up  | 4,304 / 4,304 | 3,214 / 3,216   | 4,612 / 4,616 |

With dual-write no answer was wrong, missing a row, or held a row twice, before,
during or after: the rig reads each locator from one node, the old one until the
flip. Under catch-up, records brought back after removal showed up as extra rows
from the flip on.

### Latency before, during and after

e2e p50 / p95 ms; node p95 ms. Median over runs of each run's percentile.

|                          | architecture | before        | during          | after         |
| ------------------------ | ------------ | ------------- | --------------- | ------------- |
| 1×, notes off the shared | S-shared     | 24 / 124; 116 | 50 / 360; 321   | 45 / 223; 188 |
|                          | A2 (control) | 6.8 / 46; 11  | 12 / 86; 23     | 9.8 / 66; 13  |
| 1×, grow to four         | S-shard2     | 35 / 187; 117 | 65 / 1,035; 959 | 32 / 176; 149 |
|                          | A2 (control) | 11 / 218; 24  | 16 / 284; 42    | 12 / 114; 26  |
| 5×, notes off the shared | S-shared     | 16 / 64; 50   | 28 / 369; 364   | 19 / 122; 109 |
|                          | A2 (control) | 6.1 / 35; 5.8 | 6.6 / 136; 23   | 6.8 / 49; 9.9 |
| 5×, grow to four         | S-shard2     | 18 / 156; 140 | 62 / 430; 428   | 18 / 107; 78  |
|                          | A2 (control) | 6.7 / 67; 10  | 22 / 157; 28    | 7.2 / 75; 13  |

- **A move costs the tail while it runs.** p95 rose 3 to 6 times (node p95 to
  320 to 960 ms). The source node pages the copy and the reconcile in the same
  process that answers searches, and the new node takes the pages and follows
  them into its index. A2 also slowed (the machine is shared), by much less.
- **Growing to four shards paid off at once**: p95 187 → 176 ms at 1× and 156 →
  107 ms at 5× (node p95 140 → 78), as round 3's S-shard4 showed.
- **Notes off the shared node did not make its readers faster**: p95 124 → 223
  ms at 1×, 64 → 122 ms at 5×. Every read now goes to two nodes instead of one,
  and the rig fails or waits on both. Splitting an app out buys isolation or an
  engine of its own, not speed.

### B0 with large listings nested

B0 is a client that fans out unpaged finds and matches locally. On b3nd-move
`fix/nested-bytes-large-lists` (575811f) an unpaged find of any length crosses
as nested frames; on `fix/nested-bytes-all-transports` (round 3) one past 1,000
rows still crossed as JSON. Both were run in the same session, alternating, 3
runs each: `results/round4/b0-s{1,5}-nested{,-large}-r{1,2,3}.json`,
`--engines=fts5`, no failures and no fifth app, 150 s, load medians 2.9 to 7.5.
Round 3's numbers come from its full engines runs (Elasticsearch, Neo4j,
failures, fifth app, load median 7), so the same-session `nested` column is the
fair control.

|                     | round 3, nested | round 4, nested (control) | round 4, nested-large |
| ------------------- | --------------- | ------------------------- | --------------------- |
| 1× received mean    | 8.0 MB          | 8.23 MB                   | 1.57 MB               |
| 1× received p95     | –               | 16.40 MB                  | 3.33 MB               |
| 1× e2e p50 / p95 ms | 219 / 2,132     | 171 / 468                 | 28 / 75               |
| 1× node p95 ms      | 758             | 186                       | 43                    |
| 1× heavy e2e p95 ms | 2,648           | 552                       | 112                   |
| 5× received mean    | 8.1 MB          | 7.86 MB                   | 1.56 MB               |
| 5× received p95     | –               | 16.36 MB                  | 3.28 MB               |
| 5× e2e p50 / p95 ms | 213 / 1,388     | 131 / 355                 | 28 / 77               |
| 5× node p95 ms      | 476             | 135                       | 46                    |
| 5× heavy e2e p95 ms | 1,454           | 466                       | 85                    |

- **B0's bytes fell by 81 %** (8.2 → 1.57 MB per keystroke), and the wire is now
  within 3 % of the rows it carries (1.53 MB of URIs and payloads). Its latency
  fell 4 to 6 times against the same-session control.
- B0 still reads every record, leaf and listing fold of every place (1.5 MB of
  rows per keystroke against 7 KB for B-FTS5), and its substring match is still
  wrong where it was. The fix makes a full listing cheap to carry, not cheap to
  read.

### Resharding: recommendations

- **Move with dual-write, a read-confirmed copy, reconcile until equal, then
  flip and retire in-process.** It lost nothing in 12 moves, and every answer
  through the rig stayed exact throughout. A catch-up after the flip lost 3 to
  12 records per move and left wrong answers behind; do not use it while b3nd's
  mutable URIs carry no version.
- **Budget about 1.5 to 2.5 thousand outputs per second per leg** on this
  laptop, under load. One app at 1× (9.5 thousand outputs) moves in 15 to 40 s
  end to end, at 5× (47 thousand) in about 40 s. Half of a 5× world (96 thousand
  over two legs) takes 1 to 2.5 min. Retire adds 5 to 20 s.
- **Expect the tail of readers on the moving nodes to rise 3 to 6 times for the
  length of the move.** If the omnibar's budget matters more than the move's
  length, throttle the copy (smaller pages, a pause between them). The read-back
  already keeps it from outrunning the new node.
- **Grow by splitting shards.** With a hash mod 2^k, each shard gives exactly
  half its places to one new shard and keeps the rest. Every move is from one
  node to one node, and the tail improved right after. Split an app out only
  when it needs isolation or its own engine.
- **What a move needs that b3nd does not have yet.** A version on mutable URIs
  would let a catch-up be safe. A change feed that another process can observe
  (`followStore` follows only writes made in its own process) would let a tail
  replace the dual-write window. Patterns with an "except" would mean the shared
  node does not need to list the apps it keeps. The rig rereads its routes
  through an arena endpoint, not a b3nd one.

## Round 3: after the merge (before → after)

`feat/search` at 7141750 brought read deadlines, refusals in a search's own slot
(`{ refused: { code, … } }`, told apart by `isSearchRefusal`), shared batches,
scoped fills and one Neo4j space per index. The arena now gives Elasticsearch
and Neo4j a declaration's `covers`, `page: 256` and `deadlineMs: 2000`, keeps
one Neo4j space per declaration (the shared-graph workaround and its scope check
are gone), and its omnibar shows partial answers: it counts a keystroke
**complete** when every place answered, **partial** when some places answered
and the others were refused or failed, and **blank** when nothing came back.
Nested bytes (`--move=nested`) is the main flavour; 0.21 is kept as a reference
run. Neo4j ran with a 2 GB heap and a 1 GB page cache, recreated empty before
each run.

Load: during round 3 the 1-minute load average had a median of 7 and a maximum
of 14 on 8 cores, most of it the arena itself; round 2 ran at 14 to 17 with
other agents' containers busy. So round 2 → round 3 changes mix the merge and a
quieter machine. A2 is the control: where A2 also got faster, the machine did;
what B gained beyond A2 is the merge. Round 1 (at 5×) ran at a load close to
round 3's, so for the engines at 5× round 1 is the fairer "before".

Runs: `results/round3/engines-s1-nested.json`, `engines-s5-nested.json`,
`engines-s1-released.json` (reference), `strategies-s1.json`,
`strategies-s5.json`, 240 s each, all drills and the fifth app on. In
`engines-s1-nested.json` the fifth-app step waited 600 s for B0 to fill an index
it never has (fixed before the next run): its B0 fifth-app figures are void, and
its steady window is the first 172 s. Every architecture except A1 and B0
(substring matching, as before) answered exactly at both scales.

### Engines

Default scale, nested bytes, round 2 → round 3:

|              | e2e p50 / p95 ms            | node p95 ms | heavy reader e2e p95 | received       |
| ------------ | --------------------------- | ----------- | -------------------- | -------------- |
| A2 (control) | 25 / 129 → 7.9 / 82         | 27 → 25     | 140 → 179            | 10.7 → 12.4 KB |
| B-FTS5       | 61 / 298 → 12 / 103         | 247 → 75    | 387 → 202            | 18.2 → 15.9 KB |
| B-ES         | 142 / 941 → 27 / 255        | 849 → 205   | 1,342 → 286          | 18.1 → 15.5 KB |
| B-Neo4j      | 211 / 1,238 → 37 / 342      | 1,223 → 315 | 1,825 → 416          | 17.3 → 16.0 KB |
| B0           | 1,142 / 5,831 → 219 / 2,132 | 1,667 → 758 | 7,724 → 2,648        | 8.0 → 8.0 MB   |

5×, round 1 (0.21, at a similar load) → round 3 (nested):

|              | e2e p50 / p95 ms          | node p95 ms | heavy reader e2e p95 | received       |
| ------------ | ------------------------- | ----------- | -------------------- | -------------- |
| A2 (control) | 8.5 / 61 → 7.7 / 70       | 14 → 21     | 120 → 139            | 12.4 → 13.7 KB |
| B-FTS5       | 18 / 131 → 17 / 97        | 106 → 73    | 241 → 175            | 57.9 → 17.6 KB |
| B-ES         | 24 / 209 → 23 / 275       | 171 → 248   | 187 → 383            | 53.2 → 17.7 KB |
| B-Neo4j      | 47 / 524 → 36 / 225       | 509 → 218   | 820 → 353            | 51.9 → 17.2 KB |
| B0           | 305 / 2,542 → 213 / 1,388 | 633 → 476   | 3,055 → 1,454        | 12.6 → 8.1 MB  |

- **Neo4j gained most.** Its p95 at 5× fell from 524 to 225 ms against a steady
  A2: batch sharing and its own space per index. Its freshness was 34 to 44 ms
  p50 as before, with a 3.9 s worst case at 5×.
- **FTS5 improved a little at 5×** (p95 131 → 97 ms) and stayed the fastest b3nd
  engine.
- **Elasticsearch did not improve at 5×** (p95 209 → 275 ms); its cluster is
  shared and ran `refresh: true` in both.
- **Bytes**: nested frames keep a search answer at 15 to 18 KB against 52 to 65
  KB on 0.21 (`engines-s1-released.json`: 61.8 KB for B-FTS5). Unpaged finds
  past 1,000 rows still cross as JSON, so B0 stays at 8 MB.
- **A new app's index fills from its own records now.** With scoped fills,
  bookmarks' Elasticsearch and Neo4j indexes served 0.8 and 1.7 s after the
  declaration at 1× (6.9 and 8.5 s at 5×), and the app was findable after 2.2
  and 2.9 s (9.3 and 10.5 s at 5×) against 63.6 and 67.3 s at 5× before.
- **Partial answers.** In steady running B-Neo4j at 5× gave 201 complete, 4
  partial and 6 blank keystrokes: a search past its 2 s deadline is refused in
  its slot and the others answer. Every other engine was complete throughout.

### Routing strategies

Round 2 (0.21, load 14 to 17) → round 3 (nested, load median 7). A2 is the
control.

At 1×:

|              | e2e p50 / p95 ms    | heavy reader e2e p95 | node p95 ms | start: seed and fill | new app findable |
| ------------ | ------------------- | -------------------- | ----------- | -------------------- | ---------------- |
| A2 (control) | 11 / 97 → 5.8 / 38  | 133 → 63             | 25 → 9.8    | –                    | 0.3 → 0.3 s      |
| S-shared     | 32 / 304 → 17 / 100 | 464 → 179            | 287 → 96    | 5.5 → 2.6 s          | 5.7 → 2.7 s      |
| S-app        | 22 / 193 → 13 / 81  | 265 → 217            | 180 → 71    | 3.1 → 1.9 s          | 5.1 → 2.5 s      |
| S-engine     | 47 / 314 → 33 / 174 | 970 → 431            | 296 → 171   | 23.9 → 13.1 s        | 5.4 → 2.5 s      |
| S-shard2     | 25 / 238 → 14 / 71  | 313 → 129            | 208 → 54    | 3.3 → 2.2 s          | 4.7 → 2.3 s      |
| S-shard4     | 20 / 144 → 13 / 71  | 144 → 114            | 126 → 58    | 3.7 → 1.9 s          | 4.5 → 2.1 s      |

At 5×:

|              | e2e p50 / p95 ms     | heavy reader e2e p95 | node p95 ms | start: seed and fill | new app findable |
| ------------ | -------------------- | -------------------- | ----------- | -------------------- | ---------------- |
| A2 (control) | 21 / 270 → 7.5 / 115 | 405 → 175            | 65 → 18     | –                    | 0.6 → 0.5 s      |
| S-shared     | 64 / 668 → 22 / 148  | 1,635 → 235          | 604 → 141   | 22.4 → 13.3 s        | 42.7 → 24.7 s    |
| S-app        | 40 / 308 → 16 / 106  | 1,410 → 166          | 273 → 98    | 10.1 → 8.4 s         | 30.2 → 22.5 s    |
| S-engine     | 92 / 915 → 46 / 416  | 1,017 → 780          | 848 → 383   | 118.7 → 50.3 s       | 38.9 → 23.7 s    |
| S-shard2     | 55 / 394 → 20 / 157  | 523 → 177            | 332 → 144   | 15.0 → 9.4 s         | 34.3 → 23.0 s    |
| S-shard4     | 55 / 237 → 20 / 156  | 458 → 320            | 198 → 150   | 11.9 → 6.2 s         | 28.9 → 20.8 s    |

The rig's fan-out (1 to 4.3 node requests per keystroke), the processes (2 to 6)
and their memory (312 to 642 MB at 1×; 366 MB to 1.1 GB at 5×) are as in
round 2. Freshness was 1.5 to 2.1 ms p50 for every FTS5 strategy. "New app
findable" is dominated by writing its 2,840 (14,200) records through the rig;
its indexes themselves served 1 to 10 ms after the declaration.

### Failure drills: complete, partial, blank

Keystrokes in each 15 s window (nested, round 3):

| what failed                | architecture               | 1× complete / partial / blank      | 5×                    |
| -------------------------- | -------------------------- | ---------------------------------- | --------------------- |
| A2's events backend killed | A2                         | 5 / 14 / 0                         | 4 / 18 / 0            |
| B-FTS5's node killed       | B-FTS5                     | 2 / 0 / 19                         | 4 / 0 / 17            |
| Neo4j paused               | B-Neo4j                    | 4 / 0 / 15, each blank after 2.0 s | 6 / 0 / 13            |
| Neo4j paused               | S-engine (events on Neo4j) | 3 / 16 / 0, after 2.0 s            | 6 / 15 / 0            |
| node holding notes killed  | A2                         | 4 / 17 / 0                         | 10 / 14 / 0           |
| node holding notes killed  | S-shared                   | 4 / 0 / 17                         | 0 / 0 / 23            |
| node holding notes killed  | S-app                      | 2 / 0 / 16                         | 8 / 0 / 17            |
| node holding notes killed  | S-engine                   | 3 / 0 / 15                         | 7 / 0 / 17            |
| node holding notes killed  | S-shard2                   | 3 / 0 / 15                         | 7 / 0 / 19            |
| node holding notes killed  | S-shard4                   | 7 / 0 / 14                         | 9 / 0 / 15            |
| node holding notes stalled | A2                         | 14 / 4 / 0, after up to 10 s       | 12 / 7 / 0            |
| node holding notes stalled | S-shared … S-shard4        | 11 to 14 / 0 / 2 to 5              | 11 to 15 / 0 / 4 to 7 |

- **An engine that stalls no longer stalls the read.** Before the merge a paused
  Neo4j held B-Neo4j's reads until the client's 10 s timeout; now each search
  waiting on it is refused at its 2 s deadline. Alone on one node (B-Neo4j) that
  is a fast blank, since every place is refused; behind a rig that also routes
  to FTS5 and Elasticsearch (S-engine), the omnibar shows every app but events:
  16 of 19 keystrokes partial at 1×, 15 of 21 at 5×, none blank. That is A's
  isolation, in b3nd.
- **A dead node still blanks the whole read behind a rig.** b3nd-core's
  `Rig.read` rejects the read when one node does not answer, so every strategy
  showed blank, not partial, when its notes node died (S-shard4 kept the most
  readers whole: 9 of 24 at 5×, whose places all live on other shards). This
  waits on a `readFailure` in b3nd-core that turns a dead route into refusals in
  its slots; the deadline cannot help, since it runs inside the node that died.
- **A stalled process is not a stalled engine.** `SIGSTOP` on the node itself
  stops its deadline too; those reads wait for the client's timeout on every
  architecture, A included.

### Recommendations, revised

The order holds and the margins moved:

- **One shared node** now kept the heavy reader at 179 ms p95 (1×) and 235 ms
  (5×), against 464 and 1,635 before, and restarts in 2.6 s (13.3 s at 5×). It
  is a fair start for an org of this size.
- **Shard by place** is still the way to grow. Two shards gave the best tail at
  1× (heavy p95 129 ms, node p95 54 ms) and at 5× (177 ms); four shards started
  fastest (6.2 s at 5×) and kept the most readers whole when a shard died.
- **Per engine** became usable for an app that needs it: with deadlines and
  spaces a stalled engine costs its own app's results, not the read. It is still
  the slowest (p95 416 ms at 5×) and the slowest to start (50.3 s).
- **First things to build** are unchanged in kind: a rig that turns a dead route
  into refusals (`readFailure`), and nested bytes released.

## Round 1: headline (before the merge)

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

- `receive` is fire-and-forget, and that is the contract:
  `await
  rig.receive(...)` resolves when the rig's pipeline has accepted the
  write and promises nothing about settlement; the routes to the nodes settle in
  the background, reported as events on the operation handle. A sender that
  needs to know confirms with `read` or `observe`. The arena's first run took
  the pipeline ack as "stored", which it never claimed to be, and 52 targets
  came out wrong after a node was killed. The arena's writers now wait for the
  handle's events and resend what a route refused (`b/rig.ts`): a shortcut of
  the arena's, not something `receive` owes. Round 4's moves confirm by reading
  the destination back.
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

Written after round 1 and 2; each item says what round 3 (after the merge)
changed.

1. **Bytes on the wire, and what the client pays to read them.** b3nd-move 0.21
   carries a search's rows as one JSON slot, so each payload byte arrives as
   `"123":45,`: B answers 49 to 70 KB per keystroke for 6 to 9 KB of rows, where
   A sends 11 to 13 KB for its own five rows per target. B0 carries 1.6 MB of
   rows as 13.2 MB (28.9 MB p95). Part of B's e2e above its node time is this
   decoding. The fix (nested frames) is on b3nd-move branches
   (`fix/listing-bytes-over-http`), not released. Round 3, on the nested branch:
   15 to 18 KB per keystroke; unpaged finds past 1,000 rows still JSON. Round 4,
   on `fix/nested-bytes-large-lists`: they nest too, and B0 falls from 8.2 to
   1.57 MB.
2. **One node is one failure.** Kill it and the omnibar shows nothing for every
   app; A shows four apps of five. Coming back means declaring and filling every
   index again, a sweep of every record (2.1 s at 1×, 4.2 s at 5× for FTS5),
   because no store here keeps a change log. Round 3: unchanged (19 of 21
   keystrokes blank at 1×); behind a rig, a dead node still blanks every read it
   is part of until b3nd-core has `readFailure`.
3. **An engine that stalls stalls the whole read.** With Neo4j paused, the node
   stayed up, kept accepting writes and returned nothing for 10 s per keystroke.
   One locator waiting holds every other locator's answer; nothing marks a
   locator as failed and answers the rest. Round 3: fixed for engines. A search
   waiting on a stalled engine is refused in its slot at its deadline (2 s
   here), and the others answer: behind S-engine's rig, 16 of 19 keystrokes
   showed every app but events.
4. **Latency per keystroke is higher, and it grows with the person's reach.**
   One process answers every locator of the read; `ftsSearch` answers them one
   after another. Without B0, B-FTS5's p50 is about 3 times A's, and its node
   p95 for the heavy typist (20 places × 4 apps) is 56 ms against A's 2.6 ms per
   request, run in parallel over eight processes. At 5× the heavy typist's node
   p95 is 137 ms on B-FTS5 and 244 ms on B-Neo4j, against 5.6 ms for A2. Neo4j
   is the most uneven: 552 ms node p95 for the heavy typist at 1×, and in the
   full 5× run, under B0's load, one- and two-letter searches took 2.2 and 2.7 s
   p95. In the runs without B0 neither A flavour put one keystroke over 50 ms
   node or 150 ms e2e. Round 3: still true, smaller. At 5× B-FTS5 is 17 / 97 ms
   against A2's 7.7 / 70, and B-Neo4j's p95 fell from 524 to 225 ms.
5. **Adding an index costs a sweep of everything.** A follower's fill lists
   every record under the prefix, whatever the declaration covers. Elasticsearch
   then takes a delete for each record its declaration does not cover (in a
   smoke run at the default scale the notes index held 9,340 docs and 28,815
   deleted ones after its first fill), and the fifth app took 63.6 s on B-ES and
   67.3 s on B-Neo4j at 5× against under 1 s for A. Round 3: fixed by scoped
   fills. A new index fills from its own app's records (0.8 s on Elasticsearch,
   1.7 s on Neo4j at 1×) and the fifth app was findable in 9.3 and 10.5 s at 5×.
6. **Neo4j holds every declaration in one graph.** Neo4j Community has one
   database and `neo4jSearch` has no namespace, so the arena keeps one graph,
   gives each record the text of the declaration that covers it, and checks each
   locator against its declaration itself. Two declarations over the same
   records (two apps reading the same notes differently) cannot both be served
   by one Neo4j, and a new declaration re-sweeps the whole graph. Round 3:
   fixed. Each index has its own space in the graph; the arena's workaround is
   gone.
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
    the package's own no-defaults rule (the arena passes it). Round 3: both are
    fixed: a row the index names and the store no longer holds is skipped, and
    `page` is required. Wiping a 5× graph with the test helper (`DETACH DELETE`
    5,000 at a time) ran Neo4j out of transaction memory; the arena's container
    was recreated instead.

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

### Round 3: engines at 1×, nested (`results/round3/engines-s1-nested.json`)

Run `scale1-2026-12-20T17-20-40-125Z`: 26,700 records (37,787 outputs with their
leaves) in 2 orgs, 82 people; 240 s live; 3984 keystrokes typed, 1499 settled.
Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places), o01/u03
(typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4 places),
o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04 (heavy, 20
places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 175     | 5.9        | 79         | 1.4         | 19          | 1%           | 2%           | 31.7     | –                        | 31.7    | 38               | 7.1 KB                    | 4.6 KB | 11.4 KB         | 37.0 KB      | 0      |
| A2      | 157     | 7.9        | 82         | 1.7         | 25          | 1%           | 3%           | 31.5     | –                        | 31.5    | 44               | 8.1 KB                    | 4.5 KB | 12.4 KB         | 40.2 KB      | 0      |
| B0      | 177     | 219        | 2,132      | 87          | 758         | 55%          | 61%          | 1.0      | –                        | 31.9    | 6,724            | 1.5 MB                    | 2.2 KB | 8.0 MB          | 16.4 MB      | 0      |
| B-FTS5  | 157     | 12         | 103        | 8.8         | 75          | 7%           | 3%           | 1.0      | –                        | 31.8    | 42               | 6.8 KB                    | 4.8 KB | 15.9 KB         | 51.3 KB      | 0      |
| B-ES    | 175     | 27         | 255        | 24          | 205         | 33%          | 13%          | 1.0      | –                        | 32.1    | 38               | 6.3 KB                    | 4.8 KB | 15.5 KB         | 49.7 KB      | 0      |
| B-Neo4j | 154     | 37         | 342        | 34          | 315         | 42%          | 22%          | 1.0      | –                        | 32.1    | 42               | 6.8 KB                    | 4.8 KB | 16.0 KB         | 49.3 KB      | 0      |

What the omnibar showed, per settled keystroke (complete: every place answered;
partial: some places answered and the rest were refused or failed; blank:
nothing):

|         | complete | partial | blank |
| ------- | -------- | ------- | ----- |
| A1      | 175      | 0       | 0     |
| A2      | 157      | 0       | 0     |
| B0      | 177      | 0       | 0     |
| B-FTS5  | 157      | 0       | 0     |
| B-ES    | 175      | 0       | 0     |
| B-Neo4j | 154      | 0       | 0     |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places)  | heavy (20 places)     |
| ------- | --------------------- | --------------------- |
| A1      | 4.7 / 52; 15; 15.9    | 23 / 155; 27; 80.0    |
| A2      | 5.7 / 55; 25; 16.1    | 18 / 179; 41; 80.0    |
| B0      | 113 / 1,878; 631; 1.0 | 655 / 2,648; 867; 1.0 |
| B-FTS5  | 9.1 / 72; 45; 1.0     | 29 / 202; 183; 1.0    |
| B-ES    | 21 / 254; 179; 1.0    | 75 / 286; 257; 1.0    |
| B-Neo4j | 31 / 327; 315; 1.0    | 64 / 416; 354; 1.0    |

By letters typed (e2e p95 ms):

|         | 1     | 2     | 3     | 4     | 5     | 6+    |
| ------- | ----- | ----- | ----- | ----- | ----- | ----- |
| A1      | 26    | 54    | 114   | 36    | 72    | 126   |
| A2      | 179   | 42    | 111   | 26    | 24    | 99    |
| B0      | 1,889 | 2,254 | 1,726 | 1,868 | 1,145 | 2,416 |
| B-FTS5  | 304   | 64    | 72    | 136   | 82    | 91    |
| B-ES    | 271   | 560   | 254   | 230   | 331   | 189   |
| B-Neo4j | 376   | 416   | 664   | 153   | 327   | 294   |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 67     | 1.1                   | 9.0    | 29     | 0           | 1.5                  | 17     |
| A2      | 60     | 0.9                   | 20     | 62     | 0           | 1.8                  | 18     |
| B0      | 58     | 11                    | 880    | 900    | 0           | 3.1                  | 1,880  |
| B-FTS5  | 58     | 1.7                   | 24     | 58     | 0           | 4.5                  | 42     |
| B-ES    | 60     | 44                    | 493    | 954    | 0           | 39                   | 781    |
| B-Neo4j | 56     | 44                    | 399    | 615    | 0           | 43                   | 197    |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 3,761  | 0               | 2.1        | 19         |
| A2      | 3,761  | 16              | 2.5        | 25         |
| B0      | 7,078  | 0               | 1.2        | 12         |
| B-FTS5  | 7,078  | 15              | 1.8        | 15         |
| B-ES    | 7,078  | 0               | 1.5        | 12         |
| B-Neo4j | 7,078  | 0               | 1.6        | 13         |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A1 contacts | 442    |
| A2 contacts | 440    |
| A1 tasks    | 436    |
| A2 tasks    | 531    |
| A1 notes    | 546    |
| A1 events   | 645    |
| A2 notes    | 749    |
| A2 events   | 747    |
| B0          | 821    |
| B-FTS5      | 2,384  |
| B-ES        | 5,581  |
| B-Neo4j     | 24,853 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.2        | 2.0       | 57         |
| A2 notes                          | 0.3        | 3.3       | 63         |
| A1 events                         | 0.2        | 2.0       | 56         |
| A2 events                         | 0.2        | 1.9       | 57         |
| A1 contacts                       | 0.2        | 1.8       | 49         |
| A2 contacts                       | 0.2        | 2.3       | 53         |
| A1 tasks                          | 0.2        | 1.6       | 57         |
| A2 tasks                          | 0.2        | 2.5       | 54         |
| B0                                | 4.7        | 35.3      | 365        |
| B-FTS5                            | 1.7        | 20.1      | 139        |
| B-ES                              | 1.8        | 20.4      | 163        |
| B-Neo4j                           | 1.7        | 22.0      | 151        |
| container b3nd-search-es          | 18.1       | 145.4     | 1,465      |
| container b3nd-search-neo4j-arena | 16.1       | 134.1     | 2,987      |
| A1 bookmarks                      | 0.1        | 1.3       | 51         |
| A2 bookmarks                      | 0.0        | 1.6       | 57         |

Each architecture's processes together (containers apart):

|         | processes | CPU % mean (sum) | RSS MB max (sum) |
| ------- | --------- | ---------------- | ---------------- |
| A1      | 5         | 0.8              | 271              |
| A2      | 5         | 1.0              | 284              |
| B0      | 1         | 4.7              | 365              |
| B-FTS5  | 1         | 1.7              | 139              |
| B-ES    | 1         | 1.8              | 163              |
| B-Neo4j | 1         | 1.7              | 151              |

Failure isolation:

- **fail: kill A2 events backend → A2** (A2, 19 settled keystrokes in the
  window): 14× partial: some answered, the rest refused or failed; 5× complete:
  every place answered; e2e p50 22 ms, max 61 ms.
  {"restartToReadyMs":313,"wallMs":315}
  - partial: 60 of 80 answered, the rest refused or failed; 1 results shown;
    first error: events @ o01/u04: TypeError: error sending request for url
    (http://127.0.0.1:62779/api/events/search?place=o01%2Fu04&q=roulnoul%20to&limit=5):
    client error (Connect): tcp con
  - partial: 6 of 8 answered, the rest refused or failed; 10 results shown;
    first error: events @ o01/u02: TypeError: error sending request for url
    (http://127.0.0.1:62779/api/events/search?place=o01%2Fu02&q=2026&limit=5):
    client error (Connect): tcp connect error
- **fail: kill B-FTS5 search node → B-FTS5** (B-FTS5, 21 settled keystrokes in
  the window): 19× blank: the one read failed; 2× complete: every place
  answered; e2e p50 2.7 ms, max 34 ms.
  {"restartToReadyMs":1140,"wallMs":1151,"note":"a restart declares and fills
  every index again: a sweep of every record"}
  - blank: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:62844/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:62844/api/v1/read?u=…
- **fail: pause the Neo4j container → B-Neo4j** (B-Neo4j, 19 settled keystrokes
  in the window): 15× blank: every place refused; 4× complete: every place
  answered; e2e p50 2,007 ms, max 2,033 ms.
  {"pendingPeak":1798,"drainAfterUnpauseMs":415}
  - blank: every place refused; 0 results shown; first error: notes @ o01/u01:
    refused (deadline): neo4jSearch: Neo4j did not answer within the deadline of
    2000 ms
  - blank: every place refused; 0 results shown; first error: notes @ o01/u03:
    refused (deadline): neo4jSearch: Neo4j did not answer within the deadline of
    2000 ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 2840,
    "A1 deploy to findable ms": 209,
    "A2 deploy to findable ms": 316,
    "B-FTS5 fill ms": 0,
    "B-FTS5 records written ms": 655,
    "B-FTS5 deploy to findable ms": 660,
    "B-ES fill ms": 839,
    "B-Neo4j fill ms": 1686,
    "B-ES records written ms": 1822,
    "B-ES deploy to findable ms": 2169,
    "B-Neo4j records written ms": 2258,
    "B-Neo4j deploy to findable ms": 2915,
    "B0 fill ms": 600016,
    "B0 records written ms": 600118,
    "B0 deploy to findable ms": 600124
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 6,790   | 3,485 | 332          | 95,477     | 0            |
| A2      | 6,790   | 6,790 | 0            | 0          | 0            |
| B0      | 6,790   | 3,485 | 332          | 95,477     | 0            |
| B-FTS5  | 6,790   | 6,790 | 0            | 0          | 0            |
| B-ES    | 6,790   | 6,790 | 0            | 0          | 0            |
| B-Neo4j | 6,790   | 6,790 | 0            | 0          | 0            |

- A1: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- A1: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 868 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- A1: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 57 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )
- B0: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- B0: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 868 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- B0: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 57 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )

### Round 3: engines at 5×, nested (`results/round3/engines-s5-nested.json`)

Run `scale5-2026-12-20T17-35-05-212Z`: 133,500 records (188,796 outputs with
their leaves) in 10 orgs, 410 people; 240 s live; 3946 keystrokes typed, 1478
settled. Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places),
o01/u03 (typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4
places), o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04
(heavy, 20 places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 227     | 6.2        | 48         | 1.3         | 14          | 0%           | 0%           | 33.6     | –                        | 33.6    | 49               | 8.5 KB                    | 4.8 KB | 13.1 KB         | 48.4 KB      | 0      |
| A2      | 207     | 7.7        | 70         | 1.9         | 21          | 2%           | 1%           | 34.2     | –                        | 34.2    | 51               | 9.0 KB                    | 4.9 KB | 13.7 KB         | 52.0 KB      | 0      |
| B0      | 230     | 213        | 1,388      | 84          | 476         | 52%          | 55%          | 1.0      | –                        | 33.8    | 6,776            | 1.5 MB                    | 2.3 KB | 8.1 MB          | 16.5 MB      | 0      |
| B-FTS5  | 207     | 17         | 97         | 13          | 73          | 9%           | 2%           | 1.0      | –                        | 34.1    | 47               | 7.6 KB                    | 5.1 KB | 17.6 KB         | 82.2 KB      | 0      |
| B-ES    | 230     | 23         | 275        | 20          | 248         | 22%          | 12%          | 1.0      | –                        | 34.1    | 47               | 7.8 KB                    | 5.1 KB | 17.7 KB         | 63.5 KB      | 0      |
| B-Neo4j | 211     | 36         | 225        | 34          | 218         | 33%          | 8%           | 1.0      | –                        | 34.2    | 45               | 7.3 KB                    | 5.2 KB | 17.2 KB         | 53.9 KB      | 10     |

What the omnibar showed, per settled keystroke (complete: every place answered;
partial: some places answered and the rest were refused or failed; blank:
nothing):

|         | complete | partial | blank |
| ------- | -------- | ------- | ----- |
| A1      | 227      | 0       | 0     |
| A2      | 207      | 0       | 0     |
| B0      | 230      | 0       | 0     |
| B-FTS5  | 207      | 0       | 0     |
| B-ES    | 230      | 0       | 0     |
| B-Neo4j | 201      | 4       | 6     |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places) | heavy (20 places)     |
| ------- | -------------------- | --------------------- |
| A1      | 4.7 / 34; 14; 16.9   | 10 / 80; 12; 84.6     |
| A2      | 4.8 / 66; 21; 17.0   | 23 / 139; 25; 85.4    |
| B0      | 41 / 1,387; 476; 1.0 | 486 / 1,454; 819; 1.0 |
| B-FTS5  | 12 / 62; 43; 1.0     | 42 / 175; 107; 1.0    |
| B-ES    | 17 / 203; 182; 1.0   | 38 / 383; 363; 1.0    |
| B-Neo4j | 34 / 209; 205; 1.0   | 38 / 353; 346; 1.0    |

By letters typed (e2e p95 ms):

|         | 1     | 2     | 3     | 4   | 5     | 6+    |
| ------- | ----- | ----- | ----- | --- | ----- | ----- |
| A1      | 53    | 39    | 124   | 26  | 54    | 48    |
| A2      | 70    | 139   | 34    | 179 | 66    | 69    |
| B0      | 1,561 | 1,572 | 1,627 | 841 | 1,789 | 1,387 |
| B-FTS5  | 99    | 116   | 175   | 252 | 102   | 78    |
| B-ES    | 296   | 180   | 339   | 293 | 275   | 257   |
| B-Neo4j | 225   | 390   | 367   | 90  | 299   | 206   |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 89     | 0.8                   | 8.6    | 22     | 0           | 0.9                  | 11     |
| A2      | 82     | 0.9                   | 7.4    | 24     | 0           | 1.5                  | 26     |
| B0      | 86     | 3.9                   | 262    | 380    | 0           | 2.7                  | 165    |
| B-FTS5  | 80     | 1.6                   | 20     | 59     | 0           | 2.4                  | 34     |
| B-ES    | 83     | 43                    | 477    | 922    | 0           | 41                   | 273    |
| B-Neo4j | 75     | 43                    | 172    | 3,936  | 0           | 43                   | 152    |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 4,015  | 0               | 1.8        | 16         |
| A2      | 4,015  | 16              | 2.2        | 28         |
| B0      | 8,382  | 0               | 1.4        | 12         |
| B-FTS5  | 8,382  | 19              | 1.8        | 16         |
| B-ES    | 8,382  | 0               | 1.6        | 12         |
| B-Neo4j | 8,382  | 0               | 1.7        | 13         |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A1 contacts | 541    |
| A1 tasks    | 752    |
| A2 contacts | 1,281  |
| A2 tasks    | 1,378  |
| A1 notes    | 1,390  |
| A1 events   | 1,830  |
| A2 notes    | 2,518  |
| A2 events   | 2,517  |
| B0          | 3,529  |
| B-FTS5      | 11,998 |
| B-ES        | 26,436 |
| B-Neo4j     | 57,301 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.6        | 1.8       | 60         |
| A2 notes                          | 1.1        | 3.8       | 72         |
| A1 events                         | 0.6        | 1.9       | 60         |
| A2 events                         | 1.1        | 4.0       | 71         |
| A1 contacts                       | 0.5        | 1.8       | 56         |
| A2 contacts                       | 0.7        | 2.3       | 61         |
| A1 tasks                          | 0.5        | 1.5       | 52         |
| A2 tasks                          | 0.9        | 2.6       | 66         |
| B0                                | 13.2       | 33.2      | 443        |
| B-FTS5                            | 7.3        | 50.3      | 199        |
| B-ES                              | 6.4        | 48.1      | 218        |
| B-Neo4j                           | 5.8        | 54.0      | 165        |
| container b3nd-search-es          | 52.3       | 108.0     | 1,466      |
| container b3nd-search-neo4j-arena | 61.8       | 382.7     | 3,089      |
| A1 bookmarks                      | 0.6        | 1.8       | 49         |
| A2 bookmarks                      | 0.8        | 2.1       | 56         |

Each architecture's processes together (containers apart):

|         | processes | CPU % mean (sum) | RSS MB max (sum) |
| ------- | --------- | ---------------- | ---------------- |
| A1      | 5         | 2.7              | 277              |
| A2      | 5         | 4.6              | 325              |
| B0      | 1         | 13.2             | 443              |
| B-FTS5  | 1         | 7.3              | 199              |
| B-ES    | 1         | 6.4              | 218              |
| B-Neo4j | 1         | 5.8              | 165              |

Failure isolation:

- **fail: kill A2 events backend → A2** (A2, 22 settled keystrokes in the
  window): 18× partial: some answered, the rest refused or failed; 4× complete:
  every place answered; e2e p50 15 ms, max 213 ms.
  {"restartToReadyMs":907,"wallMs":914}
  - partial: 6 of 8 answered, the rest refused or failed; 8 results shown; first
    error: events @ o02/u02: TypeError: error sending request for url
    (http://127.0.0.1:61285/api/events/search?place=o02%2Fu02&q=bram&limit=5):
    client error (Connect): tcp connect error:
  - partial: 6 of 8 answered, the rest refused or failed; 8 results shown; first
    error: events @ o01/u02: TypeError: error sending request for url
    (http://127.0.0.1:61285/api/events/search?place=o01%2Fu02&q=Railf&limit=5):
    client error (Connect): tcp connect error
- **fail: kill B-FTS5 search node → B-FTS5** (B-FTS5, 21 settled keystrokes in
  the window): 17× blank: the one read failed; 4× complete: every place
  answered; e2e p50 1.3 ms, max 26 ms.
  {"restartToReadyMs":3408,"wallMs":3410,"note":"a restart declares and fills
  every index again: a sweep of every record"}
  - blank: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:61452/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:61452/api/v1/read?u=…
- **fail: pause the Neo4j container → B-Neo4j** (B-Neo4j, 19 settled keystrokes
  in the window): 13× blank: every place refused; 6× complete: every place
  answered; e2e p50 2,005 ms, max 2,019 ms.
  {"pendingPeak":2052,"drainAfterUnpauseMs":988}
  - blank: every place refused; 0 results shown; first error: notes @ o02/u03:
    refused (deadline): neo4jSearch: Neo4j did not answer within the deadline of
    2000 ms
  - blank: every place refused; 0 results shown; first error: notes @ o01/u04:
    refused (deadline): neo4jSearch: Neo4j did not answer within the deadline of
    2000 ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 14200,
    "A1 deploy to findable ms": 443,
    "A2 deploy to findable ms": 748,
    "B0 fill ms": 0,
    "B-FTS5 fill ms": 10,
    "B0 records written ms": 1967,
    "B0 deploy to findable ms": 1986,
    "B-FTS5 records written ms": 6916,
    "B-FTS5 deploy to findable ms": 6918,
    "B-ES fill ms": 6938,
    "B-Neo4j fill ms": 8475,
    "B-ES records written ms": 9140,
    "B-ES deploy to findable ms": 9254,
    "B-Neo4j records written ms": 10489,
    "B-Neo4j deploy to findable ms": 10510
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 6,790   | 3,567 | 30           | 81,026     | 0            |
| A2      | 6,790   | 6,790 | 0            | 0          | 0            |
| B0      | 6,790   | 3,567 | 30           | 81,026     | 0            |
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

### Round 3: engines at 1×, 0.21 reference (`results/round3/engines-s1-released.json`)

Run `scale1-2026-12-20T17-41-50-182Z`: 26,700 records (37,787 outputs with their
leaves) in 2 orgs, 82 people; 240 s live; 3999 keystrokes typed, 1451 settled.
Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places), o01/u03
(typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4 places),
o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04 (heavy, 20
places).

Per settled keystroke, outside failure and fifth-app windows:

|         | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| ------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A1      | 233     | 6.0        | 64         | 1.3         | 19          | 0%           | 1%           | 34.5     | –                        | 34.5    | 53               | 9.1 KB                    | 4.9 KB | 13.8 KB         | 58.5 KB      | 0      |
| A2      | 218     | 7.1        | 66         | 1.4         | 14          | 0%           | 0%           | 34.8     | –                        | 34.8    | 41               | 7.7 KB                    | 5.0 KB | 12.4 KB         | 41.6 KB      | 0      |
| B0      | 238     | 324        | 2,000      | 125         | 797         | 64%          | 64%          | 1.0      | –                        | 34.6    | 6,934            | 1.6 MB                    | 2.3 KB | 13.3 MB         | 28.9 MB      | 0      |
| B-FTS5  | 216     | 16         | 94         | 12          | 76          | 9%           | 2%           | 1.0      | –                        | 35.2    | 47               | 7.6 KB                    | 5.2 KB | 61.8 KB         | 303.9 KB     | 0      |
| B-ES    | 234     | 20         | 200        | 17          | 153         | 18%          | 7%           | 1.0      | –                        | 35.1    | 46               | 7.6 KB                    | 5.2 KB | 61.8 KB         | 326.3 KB     | 0      |
| B-Neo4j | 212     | 32         | 208        | 28          | 190         | 28%          | 9%           | 1.0      | –                        | 35.2    | 49               | 8.1 KB                    | 5.2 KB | 65.3 KB         | 373.2 KB     | 0      |

What the omnibar showed, per settled keystroke (complete: every place answered;
partial: some places answered and the rest were refused or failed; blank:
nothing):

|         | complete | partial | blank |
| ------- | -------- | ------- | ----- |
| A1      | 233      | 0       | 0     |
| A2      | 218      | 0       | 0     |
| B0      | 238      | 0       | 0     |
| B-FTS5  | 216      | 0       | 0     |
| B-ES    | 234      | 0       | 0     |
| B-Neo4j | 212      | 0       | 0     |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|         | typical (2–6 places)  | heavy (20 places)       |
| ------- | --------------------- | ----------------------- |
| A1      | 3.7 / 40; 12; 17.1    | 14 / 140; 22; 85.8      |
| A2      | 4.9 / 45; 12; 17.4    | 13 / 106; 25; 86.5      |
| B0      | 171 / 1,629; 497; 1.0 | 722 / 2,320; 1,125; 1.0 |
| B-FTS5  | 12 / 78; 46; 1.0      | 28 / 182; 129; 1.0      |
| B-ES    | 15 / 200; 150; 1.0    | 35 / 163; 153; 1.0      |
| B-Neo4j | 23 / 170; 148; 1.0    | 45 / 314; 301; 1.0      |

By letters typed (e2e p95 ms):

|         | 1     | 2   | 3   | 4     | 5     | 6+    |
| ------- | ----- | --- | --- | ----- | ----- | ----- |
| A1      | 59    | 18  | 109 | 33    | 62    | 65    |
| A2      | 144   | 69  | 77  | 146   | 49    | 51    |
| B0      | 2,320 | 596 | 796 | 2,036 | 1,501 | 2,049 |
| B-FTS5  | 281   | 69  | 55  | 378   | 73    | 94    |
| B-ES    | 852   | 447 | 59  | 611   | 75    | 231   |
| B-Neo4j | 190   | 287 | 240 | 170   | 209   | 175   |

Freshness (probe writes a note with a new word, then searches):

|         | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| ------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A1      | 93     | 0.8                   | 6.4    | 65     | 0           | 1.2                  | 13     |
| A2      | 86     | 0.9                   | 12     | 168    | 0           | 1.4                  | 30     |
| B0      | 86     | 2.8                   | 371    | 1,353  | 0           | 2.4                  | 416    |
| B-FTS5  | 85     | 1.5                   | 13     | 42     | 0           | 2.1                  | 20     |
| B-ES    | 86     | 43                    | 330    | 1,430  | 0           | 39                   | 442    |
| B-Neo4j | 80     | 44                    | 144    | 1,403  | 0           | 43                   | 190    |

Writes (every app's writes, applied to each architecture in order):

|         | writes | failed attempts | ack p50 ms | ack p95 ms |
| ------- | ------ | --------------- | ---------- | ---------- |
| A1      | 4,055  | 0               | 1.9        | 14         |
| A2      | 4,055  | 16              | 2.2        | 20         |
| B0      | 7,741  | 0               | 1.2        | 12         |
| B-FTS5  | 7,741  | 18              | 1.8        | 14         |
| B-ES    | 7,741  | 0               | 1.5        | 12         |
| B-Neo4j | 7,741  | 0               | 1.7        | 12         |

Setup (spawn to ready; B includes the followers' first sweep):

| process     | ms     |
| ----------- | ------ |
| A1 contacts | 339    |
| A1 tasks    | 337    |
| A2 contacts | 442    |
| A1 notes    | 449    |
| A2 tasks    | 436    |
| A1 events   | 548    |
| A2 notes    | 651    |
| A2 events   | 656    |
| B0          | 828    |
| B-FTS5      | 2,368  |
| B-ES        | 4,842  |
| B-Neo4j     | 26,710 |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A1 notes                          | 0.6        | 1.3       | 60         |
| A2 notes                          | 0.8        | 1.9       | 63         |
| A1 events                         | 0.5        | 1.6       | 61         |
| A2 events                         | 0.7        | 2.1       | 58         |
| A1 contacts                       | 0.4        | 1.3       | 49         |
| A2 contacts                       | 0.6        | 1.4       | 54         |
| A1 tasks                          | 0.4        | 1.3       | 53         |
| A2 tasks                          | 0.6        | 1.5       | 54         |
| B0                                | 18.6       | 41.6      | 539        |
| B-FTS5                            | 5.0        | 26.4      | 147        |
| B-ES                              | 4.9        | 34.1      | 183        |
| B-Neo4j                           | 4.4        | 28.0      | 150        |
| container b3nd-search-es          | 47.2       | 127.1     | 1,466      |
| container b3nd-search-neo4j-arena | 51.3       | 257.9     | 2,896      |
| A1 bookmarks                      | 0.5        | 1.3       | 51         |
| A2 bookmarks                      | 0.6        | 1.3       | 61         |

Each architecture's processes together (containers apart):

|         | processes | CPU % mean (sum) | RSS MB max (sum) |
| ------- | --------- | ---------------- | ---------------- |
| A1      | 5         | 2.4              | 274              |
| A2      | 5         | 3.2              | 289              |
| B0      | 1         | 18.6             | 539              |
| B-FTS5  | 1         | 5.0              | 147              |
| B-ES    | 1         | 4.9              | 183              |
| B-Neo4j | 1         | 4.4              | 150              |

Failure isolation:

- **fail: kill A2 events backend → A2** (A2, 20 settled keystrokes in the
  window): 14× partial: some answered, the rest refused or failed; 6× complete:
  every place answered; e2e p50 7.6 ms, max 53 ms.
  {"restartToReadyMs":319,"wallMs":320}
  - partial: 12 of 16 answered, the rest refused or failed; 8 results shown;
    first error: events @ o02/u01: TypeError: error sending request for url
    (http://127.0.0.1:64124/api/events/search?place=o02%2Fu01&q=onubu&limit=5):
    client error (Connect): tcp connect err
  - partial: 60 of 80 answered, the rest refused or failed; 15 results shown;
    first error: events @ o02/u04: TypeError: error sending request for url
    (http://127.0.0.1:64124/api/events/search?place=o02%2Fu04&q=binul&limit=5):
    client error (Connect): tcp connect er
- **fail: kill B-FTS5 search node → B-FTS5** (B-FTS5, 18 settled keystrokes in
  the window): 15× blank: the one read failed; 3× complete: every place
  answered; e2e p50 2.2 ms, max 37 ms.
  {"restartToReadyMs":2688,"wallMs":2690,"note":"a restart declares and fills
  every index again: a sweep of every record"}
  - blank: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:64184/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    TransportError: error sending request for url
    (http://127.0.0.1:64184/api/v1/read?u=…
- **fail: pause the Neo4j container → B-Neo4j** (B-Neo4j, 20 settled keystrokes
  in the window): 14× blank: every place refused; 6× complete: every place
  answered; e2e p50 2,017 ms, max 2,085 ms.
  {"pendingPeak":1955,"drainAfterUnpauseMs":2506}
  - blank: every place refused; 0 results shown; first error: notes @ o01/u02:
    refused (deadline): neo4jSearch: Neo4j did not answer within the deadline of
    2000 ms
  - blank: every place refused; 0 results shown; first error: notes @ o01/u03:
    refused (deadline): neo4jSearch: Neo4j did not answer within the deadline of
    2000 ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 2840,
    "A2 deploy to findable ms": 312,
    "A1 deploy to findable ms": 312,
    "B0 fill ms": 0,
    "B-FTS5 fill ms": 0,
    "B0 records written ms": 130,
    "B0 deploy to findable ms": 139,
    "B-FTS5 records written ms": 659,
    "B-FTS5 deploy to findable ms": 664,
    "B-ES fill ms": 806,
    "B-Neo4j fill ms": 1262,
    "B-ES records written ms": 1280,
    "B-ES deploy to findable ms": 1397,
    "B-Neo4j records written ms": 1612,
    "B-Neo4j deploy to findable ms": 1750
  }
}
```

Correctness: 16 people, 224 queries, every (app × place) they reach, all
matches, against the driver's truth read through each declaration and `matches`:

|         | targets | equal | rows missing | rows extra | reads failed |
| ------- | ------- | ----- | ------------ | ---------- | ------------ |
| A1      | 6,790   | 3,426 | 181          | 94,129     | 0            |
| A2      | 6,790   | 6,790 | 0            | 0          | 0            |
| B0      | 6,790   | 3,426 | 181          | 94,129     | 0            |
| B-FTS5  | 6,790   | 6,790 | 0            | 0          | 0            |
| B-ES    | 6,790   | 6,790 | 0            | 0          | 0            |
| B-Neo4j | 6,790   | 6,790 | 0            | 0          | 0            |

- A1: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- A1: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 868 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- A1: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 57 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )
- B0: o01/u01 typed "farpun" in notes @ o01/u01: 1 missing (e.g.
  {"title":"Farpün baifopapes mai","body":"taistoulelbam bainide chemde tourur
  bous stu be mar muntrom gosgascon), 0 extra
- B0: o01/u01 typed "f" in notes @ o01/u01: 0 missing, 868 extra (e.g.
  {"title":"Roulstul somtral toumomurfum","body":"brotun les som brourtrosbro
  pivou trimrerploum ra brourtrosbro)
- B0: o01/u01 typed "f" in notes @ o01/t3: 0 missing, 57 extra (e.g.
  {"title":"Rairfuncoun plostum chor","body":"bous moumgoustraiboun bous chemde
  painplour raistor bous mobrooun )

### Round 3: strategies at 1×, nested (`results/round3/strategies-s1.json`)

Run `scale1-2026-12-20T17-47-50-123Z`: 26,700 records (37,787 outputs with their
leaves) in 2 orgs, 82 people; 240 s live; 4013 keystrokes typed, 1502 settled.
Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places), o01/u03
(typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4 places),
o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04 (heavy, 20
places).

Per settled keystroke, outside failure and fifth-app windows:

|          | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| -------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A2       | 202     | 5.8        | 38         | 1.0         | 9.8         | 0%           | 0%           | 35.8     | –                        | 35.8    | 48               | 8.6 KB                    | 5.2 KB | 13.5 KB         | 41.2 KB      | 0      |
| S-shared | 203     | 17         | 100        | 15          | 96          | 15%          | 2%           | 1.0      | 1.0                      | 35.3    | 46               | 7.4 KB                    | 5.3 KB | 17.6 KB         | 55.6 KB      | 0      |
| S-app    | 205     | 13         | 81         | 11          | 71          | 10%          | 1%           | 1.0      | 4.3                      | 35.4    | 46               | 7.8 KB                    | 5.3 KB | 18.0 KB         | 63.1 KB      | 0      |
| S-engine | 189     | 33         | 174        | 31          | 171         | 34%          | 7%           | 1.0      | 3.0                      | 35.9    | 44               | 7.1 KB                    | 5.4 KB | 17.4 KB         | 54.6 KB      | 3      |
| S-shard2 | 208     | 14         | 71         | 12          | 54          | 6%           | 0%           | 1.0      | 1.9                      | 35.6    | 40               | 6.4 KB                    | 5.4 KB | 16.5 KB         | 49.7 KB      | 0      |
| S-shard4 | 206     | 13         | 71         | 11          | 58          | 6%           | 0%           | 1.0      | 3.0                      | 35.6    | 52               | 8.2 KB                    | 5.3 KB | 18.6 KB         | 55.0 KB      | 0      |

What the omnibar showed, per settled keystroke (complete: every place answered;
partial: some places answered and the rest were refused or failed; blank:
nothing):

|          | complete | partial | blank |
| -------- | -------- | ------- | ----- |
| A2       | 202      | 0       | 0     |
| S-shared | 203      | 0       | 0     |
| S-app    | 205      | 0       | 0     |
| S-engine | 186      | 3       | 0     |
| S-shard2 | 208      | 0       | 0     |
| S-shard4 | 206      | 0       | 0     |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|          | typical (2–6 places) | heavy (20 places)  |
| -------- | -------------------- | ------------------ |
| A2       | 3.4 / 30; 9.2; 17.6  | 14 / 63; 10; 87.2  |
| S-shared | 13 / 65; 60; 1.0     | 42 / 179; 168; 1.0 |
| S-app    | 8.6 / 49; 38; 1.0    | 30 / 217; 178; 1.0 |
| S-engine | 25 / 144; 140; 1.0   | 90 / 431; 417; 1.0 |
| S-shard2 | 9.8 / 45; 43; 1.0    | 27 / 129; 109; 1.0 |
| S-shard4 | 9.3 / 63; 47; 1.0    | 31 / 114; 88; 1.0  |

By letters typed (e2e p95 ms):

|          | 1   | 2   | 3   | 4   | 5   | 6+  |
| -------- | --- | --- | --- | --- | --- | --- |
| A2       | 40  | 15  | 38  | 27  | 43  | 38  |
| S-shared | 179 | 69  | 120 | 168 | 167 | 75  |
| S-app    | 109 | 112 | 73  | 120 | 269 | 80  |
| S-engine | 158 | 222 | 226 | 112 | 231 | 226 |
| S-shard2 | 87  | 113 | 47  | 144 | 129 | 53  |
| S-shard4 | 114 | 93  | 44  | 30  | 52  | 68  |

Freshness (probe writes a note with a new word, then searches):

|          | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| -------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A2       | 79     | 0.8                   | 8.7    | 23     | 0           | 1.2                  | 18     |
| S-shared | 80     | 2.1                   | 19     | 104    | 0           | 1.8                  | 13     |
| S-app    | 77     | 1.5                   | 21     | 106    | 0           | 2.0                  | 25     |
| S-engine | 69     | 1.8                   | 16     | 68     | 0           | 2.2                  | 18     |
| S-shard2 | 76     | 1.7                   | 22     | 56     | 0           | 2.0                  | 25     |
| S-shard4 | 76     | 1.7                   | 14     | 21     | 0           | 2.0                  | 21     |

Writes (every app's writes, applied to each architecture in order):

|          | writes | failed attempts | ack p50 ms | ack p95 ms |
| -------- | ------ | --------------- | ---------- | ---------- |
| A2       | 4,068  | 17              | 1.9        | 13         |
| S-shared | 4,068  | 17              | 2.9        | 19         |
| S-app    | 4,068  | 17              | 3.2        | 19         |
| S-engine | 4,068  | 17              | 3.0        | 17         |
| S-shard2 | 4,068  | 17              | 3.2        | 21         |
| S-shard4 | 4,068  | 16              | 3.2        | 23         |

Setup (spawn to ready; B includes the followers' first sweep):

| process              | ms     |
| -------------------- | ------ |
| A2 tasks             | 318    |
| A2 contacts          | 318    |
| A2 notes             | 532    |
| A2 events            | 526    |
| S-shared all         | 2,493  |
| S-shared rig         | 105    |
| S-shared (all nodes) | 2,605  |
| S-app contacts       | 834    |
| S-app tasks          | 934    |
| S-app notes          | 1,656  |
| S-app events         | 1,759  |
| S-app rig            | 104    |
| S-app (all nodes)    | 1,866  |
| S-engine es          | 1,655  |
| S-engine fts5        | 1,874  |
| S-engine neo4j       | 12,916 |
| S-engine rig         | 210    |
| S-engine (all nodes) | 13,130 |
| S-shard2 shard2      | 2,067  |
| S-shard2 shard1      | 2,067  |
| S-shard2 rig         | 104    |
| S-shard2 (all nodes) | 2,175  |
| S-shard4 shard1      | 938    |
| S-shard4 shard2      | 938    |
| S-shard4 shard4      | 1,764  |
| S-shard4 shard3      | 1,764  |
| S-shard4 rig         | 120    |
| S-shard4 (all nodes) | 1,922  |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A2 notes                          | 0.8        | 3.3       | 65         |
| A2 events                         | 0.7        | 1.8       | 64         |
| A2 contacts                       | 0.6        | 1.4       | 54         |
| A2 tasks                          | 0.6        | 2.0       | 55         |
| S-shared all                      | 5.2        | 40.8      | 156        |
| S-shared rig                      | 2.5        | 17.7      | 156        |
| S-app notes                       | 1.7        | 6.5       | 90         |
| S-app events                      | 1.5        | 4.3       | 83         |
| S-app contacts                    | 1.2        | 3.5       | 69         |
| S-app tasks                       | 1.3        | 3.5       | 70         |
| S-app rig                         | 2.6        | 17.1      | 158        |
| S-engine fts5                     | 3.8        | 40.8      | 146        |
| S-engine neo4j                    | 1.5        | 4.1       | 77         |
| S-engine es                       | 1.5        | 4.2       | 86         |
| S-engine rig                      | 2.7        | 17.1      | 162        |
| S-shard2 shard1                   | 3.2        | 29.9      | 135        |
| S-shard2 shard2                   | 2.8        | 29.9      | 131        |
| S-shard2 rig                      | 2.6        | 19.0      | 168        |
| S-shard4 shard1                   | 1.8        | 12.1      | 91         |
| S-shard4 shard2                   | 1.4        | 13.4      | 95         |
| S-shard4 shard3                   | 1.9        | 19.9      | 140        |
| S-shard4 shard4                   | 1.9        | 20.9      | 144        |
| S-shard4 rig                      | 2.5        | 19.6      | 173        |
| container b3nd-search-es          | 11.6       | 23.1      | 1,465      |
| container b3nd-search-neo4j-arena | 34.1       | 321.8     | 2,821      |
| A2 bookmarks                      | 0.7        | 1.7       | 54         |
| S-app bookmarks                   | 1.6        | 3.5       | 132        |

Each architecture's processes together (containers apart):

|          | processes | CPU % mean (sum) | RSS MB max (sum) |
| -------- | --------- | ---------------- | ---------------- |
| A2       | 5         | 3.4              | 292              |
| S-shared | 2         | 7.7              | 312              |
| S-app    | 6         | 9.9              | 601              |
| S-engine | 4         | 9.6              | 470              |
| S-shard2 | 3         | 8.5              | 433              |
| S-shard4 | 5         | 9.4              | 642              |

Failure isolation:

- **fail: kill the node holding notes → S-shard4** (S-shard4, 21 settled
  keystrokes in the window): 14× blank: the one read failed; 7× complete: every
  place answered; e2e p50 6.9 ms, max 110 ms. {"A2
  notes":{"restartToReadyMs":427,"wallMs":428},"S-shared
  all":{"restartToReadyMs":1138,"wallMs":1139},"S-app
  notes":{"restartToReadyMs":733,"wallMs":733},"S-engine
  fts5":{"restartToReadyMs":837,"wallMs":837},"S-shard2
  shard1":{"restartToReadyMs":835,"wallMs":838},"S-shard4
  shard3":{"restartToReadyMs":727,"wallMs":729}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63812/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63812/api/v1/read?u=…
- **fail: kill the node holding notes → S-shared** (S-shared, 21 settled
  keystrokes in the window): 17× blank: the one read failed; 4× complete: every
  place answered; e2e p50 8.4 ms, max 205 ms. {"A2
  notes":{"restartToReadyMs":427,"wallMs":428},"S-shared
  all":{"restartToReadyMs":1138,"wallMs":1139},"S-app
  notes":{"restartToReadyMs":733,"wallMs":733},"S-engine
  fts5":{"restartToReadyMs":837,"wallMs":837},"S-shard2
  shard1":{"restartToReadyMs":835,"wallMs":838},"S-shard4
  shard3":{"restartToReadyMs":727,"wallMs":729}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63593/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63593/api/v1/read?u=…
- **fail: kill the node holding notes → A2** (A2, 21 settled keystrokes in the
  window): 17× partial: some answered, the rest refused or failed; 4× complete:
  every place answered; e2e p50 6.4 ms, max 56 ms. {"A2
  notes":{"restartToReadyMs":427,"wallMs":428},"S-shared
  all":{"restartToReadyMs":1138,"wallMs":1139},"S-app
  notes":{"restartToReadyMs":733,"wallMs":733},"S-engine
  fts5":{"restartToReadyMs":837,"wallMs":837},"S-shard2
  shard1":{"restartToReadyMs":835,"wallMs":838},"S-shard4
  shard3":{"restartToReadyMs":727,"wallMs":729}}
  - partial: 18 of 24 answered, the rest refused or failed; 0 results shown;
    first error: notes @ o02/u03: TypeError: error sending request for url
    (http://127.0.0.1:63569/api/notes/search?place=o02%2Fu03&q=selnai&limit=5):
    client error (Connect): tcp connect erro
  - partial: 60 of 80 answered, the rest refused or failed; 13 results shown;
    first error: notes @ o02/u04: TypeError: error sending request for url
    (http://127.0.0.1:63569/api/notes/search?place=o02%2Fu04&q=binul&limit=5):
    client error (Connect): tcp connect erro
- **fail: kill the node holding notes → S-engine** (S-engine, 18 settled
  keystrokes in the window): 15× blank: the one read failed; 3× complete: every
  place answered; e2e p50 6.9 ms, max 83 ms. {"A2
  notes":{"restartToReadyMs":427,"wallMs":428},"S-shared
  all":{"restartToReadyMs":1138,"wallMs":1139},"S-app
  notes":{"restartToReadyMs":733,"wallMs":733},"S-engine
  fts5":{"restartToReadyMs":837,"wallMs":837},"S-shard2
  shard1":{"restartToReadyMs":835,"wallMs":838},"S-shard4
  shard3":{"restartToReadyMs":727,"wallMs":729}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63687/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63687/api/v1/read?u=…
- **fail: kill the node holding notes → S-app** (S-app, 18 settled keystrokes in
  the window): 16× blank: the one read failed; 2× complete: every place
  answered; e2e p50 4.8 ms, max 35 ms. {"A2
  notes":{"restartToReadyMs":427,"wallMs":428},"S-shared
  all":{"restartToReadyMs":1138,"wallMs":1139},"S-app
  notes":{"restartToReadyMs":733,"wallMs":733},"S-engine
  fts5":{"restartToReadyMs":837,"wallMs":837},"S-shard2
  shard1":{"restartToReadyMs":835,"wallMs":838},"S-shard4
  shard3":{"restartToReadyMs":727,"wallMs":729}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63625/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63625/api/v1/read?u=…
- **fail: kill the node holding notes → S-shard2** (S-shard2, 18 settled
  keystrokes in the window): 15× blank: the one read failed; 3× complete: every
  place answered; e2e p50 8.6 ms, max 21 ms. {"A2
  notes":{"restartToReadyMs":427,"wallMs":428},"S-shared
  all":{"restartToReadyMs":1138,"wallMs":1139},"S-app
  notes":{"restartToReadyMs":733,"wallMs":733},"S-engine
  fts5":{"restartToReadyMs":837,"wallMs":837},"S-shard2
  shard1":{"restartToReadyMs":835,"wallMs":838},"S-shard4
  shard3":{"restartToReadyMs":727,"wallMs":729}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63762/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:63762/api/v1/read?u=…
- **fail: stall the node holding notes → S-shard4** (S-shard4, 16 settled
  keystrokes in the window): 14× complete: every place answered; 2× blank: the
  one read failed; e2e p50 2,506 ms, max 10,004 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → A2** (A2, 18 settled keystrokes in the
  window): 4× partial: some answered, the rest refused or failed; 14× complete:
  every place answered; e2e p50 6,696 ms, max 10,004 ms. {"A2
  notes":{},"S-shared all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2
  shard1":{},"S-shard4 shard3":{}}
  - partial: 18 of 24 answered, the rest refused or failed; 21 results shown;
    first error: notes @ o01/u03: TimeoutError: The operation was aborted due to
    timeout
  - partial: 6 of 8 answered, the rest refused or failed; 18 results shown;
    first error: notes @ o02/u02: TimeoutError: The operation was aborted due to
    timeout
- **fail: stall the node holding notes → S-engine** (S-engine, 17 settled
  keystrokes in the window): 5× blank: the one read failed; 12× complete: every
  place answered; e2e p50 5,434 ms, max 10,007 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-shared** (S-shared, 18 settled
  keystrokes in the window): 5× blank: the one read failed; 13× complete: every
  place answered; e2e p50 6,584 ms, max 10,009 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-shard2** (S-shard2, 16 settled
  keystrokes in the window): 5× blank: the one read failed; 11× complete: every
  place answered; e2e p50 7,369 ms, max 10,012 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-app** (S-app, 18 settled keystrokes
  in the window): 4× blank: the one read failed; 14× complete: every place
  answered; e2e p50 5,208 ms, max 10,004 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: pause the Neo4j container → S-engine** (S-engine, 19 settled
  keystrokes in the window): 16× partial: some answered, the rest refused or
  failed; 3× complete: every place answered; e2e p50 2,008 ms, max 2,027 ms.
  {"pendingPeak":102,"drainAfterUnpauseMs":659}
  - partial: 60 of 80 answered, the rest refused or failed; 0 results shown;
    first error: events @ o02/u04: refused (deadline): neo4jSearch: Neo4j did
    not answer within the deadline of 2000 ms
  - partial: 60 of 80 answered, the rest refused or failed; 100 results shown;
    first error: events @ o01/u04: refused (deadline): neo4jSearch: Neo4j did
    not answer within the deadline of 2000 ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 2840,
    "A2 deploy to findable ms": 312,
    "S-engine fill ms": 1,
    "S-shared fill ms": 9,
    "S-shard2 fill ms": 9,
    "S-shard4 fill ms": 9,
    "S-app fill ms": 2,
    "S-shard4 records written ms": 2109,
    "S-shard4 deploy to findable ms": 2112,
    "S-shard2 records written ms": 2291,
    "S-shard2 deploy to findable ms": 2299,
    "S-engine records written ms": 2497,
    "S-engine deploy to findable ms": 2501,
    "S-app records written ms": 2504,
    "S-app deploy to findable ms": 2512,
    "S-shared records written ms": 2716,
    "S-shared deploy to findable ms": 2719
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

### Round 3: strategies at 5×, nested (`results/round3/strategies-s5.json`)

Run `scale5-2026-12-20T17-53-01-372Z`: 133,500 records (188,796 outputs with
their leaves) in 10 orgs, 410 people; 240 s live; 3920 keystrokes typed, 1478
settled. Typists: o01/u01 (typical, 4 places), o01/u02 (typical, 2 places),
o01/u03 (typical, 6 places), o01/u04 (heavy, 20 places), o02/u01 (typical, 4
places), o02/u02 (typical, 2 places), o02/u03 (typical, 6 places), o02/u04
(heavy, 20 places).

Per settled keystroke, outside failure and fifth-app windows:

|          | settled | e2e p50 ms | e2e p95 ms | node p50 ms | node p95 ms | > 50 ms node | > 150 ms e2e | requests | node requests in the rig | targets | rows on the wire | row bytes before encoding | sent   | received (mean) | received p95 | failed |
| -------- | ------- | ---------- | ---------- | ----------- | ----------- | ------------ | ------------ | -------- | ------------------------ | ------- | ---------------- | ------------------------- | ------ | --------------- | ------------ | ------ |
| A2       | 174     | 7.5        | 115        | 1.5         | 18          | 0%           | 2%           | 34.0     | –                        | 34.0    | 50               | 8.6 KB                    | 4.9 KB | 13.3 KB         | 47.0 KB      | 0      |
| S-shared | 178     | 22         | 148        | 20          | 141         | 24%          | 4%           | 1.0      | 1.0                      | 34.0    | 45               | 7.0 KB                    | 5.1 KB | 16.8 KB         | 52.2 KB      | 0      |
| S-app    | 176     | 16         | 106        | 14          | 98          | 13%          | 3%           | 1.0      | 4.2                      | 33.9    | 40               | 6.4 KB                    | 5.1 KB | 16.1 KB         | 52.2 KB      | 0      |
| S-engine | 154     | 46         | 416        | 44          | 383         | 43%          | 15%          | 1.0      | 3.0                      | 34.1    | 50               | 8.1 KB                    | 5.1 KB | 18.1 KB         | 70.5 KB      | 4      |
| S-shard2 | 175     | 20         | 157        | 17          | 144         | 18%          | 7%           | 1.0      | 1.9                      | 34.3    | 43               | 6.9 KB                    | 5.2 KB | 16.8 KB         | 63.7 KB      | 0      |
| S-shard4 | 171     | 20         | 156        | 18          | 150         | 18%          | 5%           | 1.0      | 3.0                      | 33.8    | 43               | 6.8 KB                    | 5.1 KB | 16.5 KB         | 52.2 KB      | 0      |

What the omnibar showed, per settled keystroke (complete: every place answered;
partial: some places answered and the rest were refused or failed; blank:
nothing):

|          | complete | partial | blank |
| -------- | -------- | ------- | ----- |
| A2       | 174      | 0       | 0     |
| S-shared | 178      | 0       | 0     |
| S-app    | 176      | 0       | 0     |
| S-engine | 150      | 4       | 0     |
| S-shard2 | 175      | 0       | 0     |
| S-shard4 | 171      | 0       | 0     |

By typist (e2e p50 / p95 ms; node p95 ms; requests):

|          | typical (2–6 places) | heavy (20 places)  |
| -------- | -------------------- | ------------------ |
| A2       | 4.4 / 63; 18; 17.1   | 14 / 175; 17; 85.6 |
| S-shared | 16 / 106; 97; 1.0    | 53 / 235; 231; 1.0 |
| S-app    | 10 / 72; 66; 1.0     | 33 / 166; 147; 1.0 |
| S-engine | 31 / 229; 225; 1.0   | 87 / 780; 769; 1.0 |
| S-shard2 | 15 / 153; 132; 1.0   | 39 / 177; 155; 1.0 |
| S-shard4 | 15 / 130; 109; 1.0   | 32 / 320; 257; 1.0 |

By letters typed (e2e p95 ms):

|          | 1     | 2   | 3   | 4     | 5   | 6+  |
| -------- | ----- | --- | --- | ----- | --- | --- |
| A2       | 122   | 57  | 133 | 99    | 246 | 113 |
| S-shared | 215   | 228 | 490 | 235   | 125 | 145 |
| S-app    | 134   | 206 | 33  | 119   | 166 | 91  |
| S-engine | 1,223 | 360 | 416 | 1,516 | 503 | 307 |
| S-shard2 | 152   | 199 | 182 | 195   | 190 | 148 |
| S-shard4 | 450   | 328 | 79  | 156   | 156 | 141 |

Freshness (probe writes a note with a new word, then searches):

|          | probes | ack → findable p50 ms | p95 ms | max ms | never found | delete → gone p50 ms | p95 ms |
| -------- | ------ | --------------------- | ------ | ------ | ----------- | -------------------- | ------ |
| A2       | 67     | 0.9                   | 18     | 26     | 0           | 1.1                  | 32     |
| S-shared | 68     | 1.7                   | 23     | 168    | 0           | 1.8                  | 32     |
| S-app    | 68     | 1.7                   | 31     | 41     | 0           | 2.2                  | 28     |
| S-engine | 59     | 1.7                   | 17     | 26     | 0           | 2.1                  | 69     |
| S-shard2 | 66     | 2.0                   | 37     | 174    | 0           | 2.3                  | 34     |
| S-shard4 | 67     | 1.7                   | 23     | 174    | 0           | 1.9                  | 23     |

Writes (every app's writes, applied to each architecture in order):

|          | writes | failed attempts | ack p50 ms | ack p95 ms |
| -------- | ------ | --------------- | ---------- | ---------- |
| A2       | 3,963  | 17              | 2.3        | 33         |
| S-shared | 3,963  | 21              | 2.9        | 30         |
| S-app    | 3,963  | 18              | 3.7        | 37         |
| S-engine | 3,963  | 19              | 3.4        | 28         |
| S-shard2 | 3,963  | 19              | 3.6        | 33         |
| S-shard4 | 3,963  | 18              | 3.8        | 39         |

Setup (spawn to ready; B includes the followers' first sweep):

| process              | ms     |
| -------------------- | ------ |
| A2 contacts          | 839    |
| A2 tasks             | 941    |
| A2 notes             | 2,085  |
| A2 events            | 2,238  |
| S-shared all         | 13,110 |
| S-shared rig         | 215    |
| S-shared (all nodes) | 13,334 |
| S-app contacts       | 2,990  |
| S-app tasks          | 3,291  |
| S-app notes          | 7,972  |
| S-app events         | 8,187  |
| S-app rig            | 206    |
| S-app (all nodes)    | 8,399  |
| S-engine es          | 6,701  |
| S-engine fts5        | 11,544 |
| S-engine neo4j       | 50,095 |
| S-engine rig         | 208    |
| S-engine (all nodes) | 50,312 |
| S-shard2 shard2      | 7,277  |
| S-shard2 shard1      | 9,128  |
| S-shard2 rig         | 310    |
| S-shard2 (all nodes) | 9,443  |
| S-shard4 shard2      | 5,524  |
| S-shard4 shard4      | 5,524  |
| S-shard4 shard1      | 6,041  |
| S-shard4 shard3      | 6,141  |
| S-shard4 rig         | 103    |
| S-shard4 (all nodes) | 6,249  |

CPU and memory (sampled every 3 s while live):

| process                           | CPU % mean | CPU % max | RSS MB max |
| --------------------------------- | ---------- | --------- | ---------- |
| A2 notes                          | 1.1        | 5.2       | 70         |
| A2 events                         | 1.1        | 3.3       | 71         |
| A2 contacts                       | 0.7        | 2.0       | 64         |
| A2 tasks                          | 0.9        | 2.6       | 68         |
| S-shared all                      | 8.3        | 60.9      | 195        |
| S-shared rig                      | 3.0        | 20.0      | 171        |
| S-app notes                       | 2.3        | 24.4      | 92         |
| S-app events                      | 1.7        | 4.8       | 83         |
| S-app contacts                    | 1.4        | 4.5       | 76         |
| S-app tasks                       | 1.6        | 4.2       | 79         |
| S-app rig                         | 3.2        | 23.5      | 164        |
| S-engine fts5                     | 7.0        | 51.8      | 187        |
| S-engine neo4j                    | 1.6        | 4.7       | 75         |
| S-engine es                       | 1.5        | 3.9       | 80         |
| S-engine rig                      | 3.4        | 21.5      | 161        |
| S-shard2 shard1                   | 5.5        | 47.2      | 185        |
| S-shard2 shard2                   | 4.5        | 37.3      | 172        |
| S-shard2 rig                      | 3.8        | 25.7      | 164        |
| S-shard4 shard1                   | 3.0        | 27.6      | 243        |
| S-shard4 shard2                   | 2.5        | 18.7      | 230        |
| S-shard4 shard3                   | 3.3        | 20.1      | 242        |
| S-shard4 shard4                   | 2.9        | 29.8      | 229        |
| S-shard4 rig                      | 3.8        | 32.3      | 173        |
| container b3nd-search-es          | 16.0       | 48.3      | 1,465      |
| container b3nd-search-neo4j-arena | 43.4       | 358.7     | 2,913      |
| A2 bookmarks                      | 1.1        | 9.6       | 118        |
| S-app bookmarks                   | 7.4        | 47.4      | 164        |

Each architecture's processes together (containers apart):

|          | processes | CPU % mean (sum) | RSS MB max (sum) |
| -------- | --------- | ---------------- | ---------------- |
| A2       | 5         | 4.9              | 391              |
| S-shared | 2         | 11.4             | 366              |
| S-app    | 6         | 17.6             | 657              |
| S-engine | 4         | 13.6             | 503              |
| S-shard2 | 3         | 13.9             | 521              |
| S-shard4 | 5         | 15.4             | 1,117            |

Failure isolation:

- **fail: kill the node holding notes → S-app** (S-app, 25 settled keystrokes in
  the window): 17× blank: the one read failed; 8× complete: every place
  answered; e2e p50 7.6 ms, max 116 ms. {"A2
  notes":{"restartToReadyMs":320,"wallMs":322},"S-shared
  all":{"restartToReadyMs":4541,"wallMs":4542},"S-app
  notes":{"restartToReadyMs":1966,"wallMs":1967},"S-engine
  fts5":{"restartToReadyMs":2287,"wallMs":2287},"S-shard2
  shard1":{"restartToReadyMs":2582,"wallMs":2582},"S-shard4
  shard3":{"restartToReadyMs":1658,"wallMs":1658}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:54696/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:54696/api/v1/read?u=…
- **fail: kill the node holding notes → S-shard4** (S-shard4, 24 settled
  keystrokes in the window): 15× blank: the one read failed; 9× complete: every
  place answered; e2e p50 11 ms, max 81 ms. {"A2
  notes":{"restartToReadyMs":320,"wallMs":322},"S-shared
  all":{"restartToReadyMs":4541,"wallMs":4542},"S-app
  notes":{"restartToReadyMs":1966,"wallMs":1967},"S-engine
  fts5":{"restartToReadyMs":2287,"wallMs":2287},"S-shard2
  shard1":{"restartToReadyMs":2582,"wallMs":2582},"S-shard4
  shard3":{"restartToReadyMs":1658,"wallMs":1658}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:55312/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:55312/api/v1/read?u=…
- **fail: kill the node holding notes → S-shard2** (S-shard2, 26 settled
  keystrokes in the window): 19× blank: the one read failed; 7× complete: every
  place answered; e2e p50 9.9 ms, max 53 ms. {"A2
  notes":{"restartToReadyMs":320,"wallMs":322},"S-shared
  all":{"restartToReadyMs":4541,"wallMs":4542},"S-app
  notes":{"restartToReadyMs":1966,"wallMs":1967},"S-engine
  fts5":{"restartToReadyMs":2287,"wallMs":2287},"S-shard2
  shard1":{"restartToReadyMs":2582,"wallMs":2582},"S-shard4
  shard3":{"restartToReadyMs":1658,"wallMs":1658}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:55140/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:55140/api/v1/read?u=…
- **fail: kill the node holding notes → A2** (A2, 24 settled keystrokes in the
  window): 14× partial: some answered, the rest refused or failed; 10× complete:
  every place answered; e2e p50 7.2 ms, max 132 ms. {"A2
  notes":{"restartToReadyMs":320,"wallMs":322},"S-shared
  all":{"restartToReadyMs":4541,"wallMs":4542},"S-app
  notes":{"restartToReadyMs":1966,"wallMs":1967},"S-engine
  fts5":{"restartToReadyMs":2287,"wallMs":2287},"S-shard2
  shard1":{"restartToReadyMs":2582,"wallMs":2582},"S-shard4
  shard3":{"restartToReadyMs":1658,"wallMs":1658}}
  - partial: 12 of 16 answered, the rest refused or failed; 40 results shown;
    first error: notes @ o01/u01: TypeError: error sending request for url
    (http://127.0.0.1:54490/api/notes/search?place=o01%2Fu01&q=2026-04&limit=5):
    client error (Connect): tcp connect er
  - partial: 12 of 16 answered, the rest refused or failed; 60 results shown;
    first error: notes @ o02/u01: TypeError: error sending request for url
    (http://127.0.0.1:54490/api/notes/search?place=o02%2Fu01&q=2&limit=5):
    client error (Connect): tcp connect error: C
- **fail: kill the node holding notes → S-shared** (S-shared, 23 settled
  keystrokes in the window): 23× blank: the one read failed; e2e p50 6.7 ms, max
  71 ms. {"A2 notes":{"restartToReadyMs":320,"wallMs":322},"S-shared
  all":{"restartToReadyMs":4541,"wallMs":4542},"S-app
  notes":{"restartToReadyMs":1966,"wallMs":1967},"S-engine
  fts5":{"restartToReadyMs":2287,"wallMs":2287},"S-shard2
  shard1":{"restartToReadyMs":2582,"wallMs":2582},"S-shard4
  shard3":{"restartToReadyMs":1658,"wallMs":1658}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:54556/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:54556/api/v1/read?u=…
- **fail: kill the node holding notes → S-engine** (S-engine, 24 settled
  keystrokes in the window): 17× blank: the one read failed; 7× complete: every
  place answered; e2e p50 13 ms, max 45 ms. {"A2
  notes":{"restartToReadyMs":320,"wallMs":322},"S-shared
  all":{"restartToReadyMs":4541,"wallMs":4542},"S-app
  notes":{"restartToReadyMs":1966,"wallMs":1967},"S-engine
  fts5":{"restartToReadyMs":2287,"wallMs":2287},"S-shard2
  shard1":{"restartToReadyMs":2582,"wallMs":2582},"S-shard4
  shard3":{"restartToReadyMs":1658,"wallMs":1658}}
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:54924/api/v1/read?u=…
  - blank: the one read failed; 0 results shown; first error: the read:
    RequestError: read failed: HTTP 500 Internal Server Error: error sending
    request for url (http://127.0.0.1:54924/api/v1/read?u=…
- **fail: stall the node holding notes → S-engine** (S-engine, 18 settled
  keystrokes in the window): 12× complete: every place answered; 6× blank: the
  one read failed; e2e p50 6,937 ms, max 10,004 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-shard4** (S-shard4, 19 settled
  keystrokes in the window): 15× complete: every place answered; 4× blank: the
  one read failed; e2e p50 2,121 ms, max 10,007 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → A2** (A2, 19 settled keystrokes in the
  window): 7× partial: some answered, the rest refused or failed; 12× complete:
  every place answered; e2e p50 7,827 ms, max 10,007 ms. {"A2
  notes":{},"S-shared all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2
  shard1":{},"S-shard4 shard3":{}}
  - partial: 12 of 16 answered, the rest refused or failed; 2 results shown;
    first error: notes @ o01/u01: TimeoutError: The operation was aborted due to
    timeout
  - partial: 60 of 80 answered, the rest refused or failed; 13 results shown;
    first error: notes @ o02/u04: TimeoutError: The operation was aborted due to
    timeout
- **fail: stall the node holding notes → S-app** (S-app, 18 settled keystrokes
  in the window): 6× blank: the one read failed; 12× complete: every place
  answered; e2e p50 6,870 ms, max 10,004 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-shard2** (S-shard2, 18 settled
  keystrokes in the window): 5× blank: the one read failed; 13× complete: every
  place answered; e2e p50 7,438 ms, max 10,003 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: stall the node holding notes → S-shared** (S-shared, 18 settled
  keystrokes in the window): 7× blank: the one read failed; 11× complete: every
  place answered; e2e p50 7,761 ms, max 10,026 ms. {"A2 notes":{},"S-shared
  all":{},"S-app notes":{},"S-engine fts5":{},"S-shard2 shard1":{},"S-shard4
  shard3":{}}
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
  - blank: the one read failed; 0 results shown; first error: the read:
    TimeoutError: read timed out after 10000ms
- **fail: pause the Neo4j container → S-engine** (S-engine, 21 settled
  keystrokes in the window): 6× complete: every place answered; 15× partial:
  some answered, the rest refused or failed; e2e p50 2,006 ms, max 2,043 ms.
  {"pendingPeak":101,"drainAfterUnpauseMs":425}
  - partial: 18 of 24 answered, the rest refused or failed; 30 results shown;
    first error: events @ o02/u03: refused (deadline): neo4jSearch: Neo4j did
    not answer within the deadline of 2000 ms
  - partial: 6 of 8 answered, the rest refused or failed; 2 results shown; first
    error: events @ o01/u02: refused (deadline): neo4jSearch: Neo4j did not
    answer within the deadline of 2000 ms

Fifth app:

```json
{
  "bookmarks": {
    "records": 14200,
    "A2 deploy to findable ms": 526,
    "S-shard4 fill ms": 9,
    "S-engine fill ms": 1,
    "S-shard2 fill ms": 10,
    "S-shared fill ms": 2,
    "S-app fill ms": 2,
    "S-shard4 records written ms": 20814,
    "S-shard4 deploy to findable ms": 20849,
    "S-app records written ms": 22469,
    "S-app deploy to findable ms": 22479,
    "S-shard2 records written ms": 22982,
    "S-shard2 deploy to findable ms": 23005,
    "S-engine records written ms": 23735,
    "S-engine deploy to findable ms": 23739,
    "S-shared records written ms": 24665,
    "S-shared deploy to findable ms": 24668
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
