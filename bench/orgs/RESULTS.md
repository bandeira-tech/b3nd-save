# Orgs bench: a search node per org, or shared nodes

The question: route each org's search to the node that holds its data, chosen by
URL, and keep the search nodes abstract enough to shard as needed. Measured here
at 100, 1,000 and 5,000 orgs (most tiny, a few large): one node per org (the
natural shard where each org-like unit is one SQLite-backed Durable Object),
shared nodes holding many orgs, and a hybrid; and what promoting a grown org
from a shared node to its own costs, live.

## Run it

```sh
cd bench/orgs
deno task vendor                     # b3nd-core feat/rig-read-failure, b3nd-move nested-large → .cache/
deno run -A driver.ts --orgs=1000 --layout=a --run=r1      # one layout, one run
deno run -A driver.ts --orgs=1000 --layout=b16 --run=m1 --move
bash run-all.sh 5000 1000 100        # every layout × 3 runs, interleaved
bash run-moves.sh                    # the promote move, 3 runs at 1,000 and 5,000
deno run -A ceiling.ts --step=2500 --max=20000 --run=r1
deno run -A report.ts                # the tables below, medians over runs
```

Every run removes its own SQLite files (each host deletes its scratch directory
in its own process at exit; the driver checks it is gone). Only `results/*.json`
is kept.

## The model

- **A node** is one SQLite file (WAL) holding a journalled `SqliteStore`, an
  FTS5 index (`ftsSearch`, prefixes 1–3) and a follower (`followStore`) on the
  journal (`observeJournal`), woken by an in-process nudge from the writers'
  `SaveClient` (`observeNudge`), with a 1 s poll as a safety. Its position is
  kept in its own file, so a node that wakes resumes from the journal without a
  sweep. Node reads have `deadlineMs: 1000`.
- **A host** is one Deno process holding many nodes, as one runtime holds many
  Durable Objects. A node opens on the first request naming it and closes when
  evicted (a hibernating object): close = stop the follower, checkpoint the WAL
  (`TRUNCATE`), close the file. Up to 8 hosts (one per core); nodes are placed
  by hash. Each node answers b3nd-move's `httpApi` (nested-large branch).
- **The rig** is b3nd-core's `Rig` (branch `feat/rig-read-failure`) in the
  driver process: one connection per node, one pattern per org it holds
  (`mutable://orgs/<org>/**`), `readFailure` filling a failed route's slots with
  `{ refused: { code: "route" } }`, `readDeadlineMs` 300 or 500 ms (or none).
- **Layouts.** `a`: one node per org. `b4`/`b16`/`b64`: orgs hashed onto 4, 16,
  64 shared nodes. `c`: the large orgs (1 %) on their own nodes, the rest hashed
  onto 16 shared nodes. A shared node and a per-org node run the same code.
- **Fixtures** (`world.ts`): notes, tasks, contacts, events, bookmarks; syllable
  words and made-up names (the arena's generator). Skew, as share of orgs and
  records each (jittered 0.5× to 1.5×):

  | tier   | orgs | records |
  | ------ | ---- | ------- |
  | large  | 1 %  | 20,000  |
  | medium | 4 %  | 2,000   |
  | small  | 20 % | 200     |
  | tiny   | 75 % | 20      |

  100 orgs hold 41,759 records, 1,000 hold 340,265, 5,000 hold 1,672,624; the
  large 1 % hold about 60 % of them.

### What each number is

- **Resources**: every node open and idle, 10 s. Memory is the processes'
  physical footprint (`footprint`; `ps rss` read low under this machine's memory
  pressure); "less hosts" subtracts the hosts measured before any node opened.
  Idle CPU from `ps` CPU time; journal tails counted at each node.
- **Disk**: SQLite files of every node, open (with WAL and shm) and at rest
  (every node closed).
- **Cold wake**: close a node, then time a search through the rig to an org on
  it (open, provision check, follower resume, answer). 20 nodes per run, by tier
  for `a`.
- **Warm search**: 8 orgs per tier × 25 searches through the rig, one at a time.
- **Writes**: 16 writers, 10 records per write, orgs chosen by size, 10 s;
  through the rig (waiting for its routes to settle) and **direct** to the org's
  node client (no rig). 500 written URIs read back each time: every one present.
- **New org → findable**: a new org's route added, one record written, searched
  through the rig every 2 ms until found.
- **Hot org**: the largest org written by 4 loops of 50-record batches, back to
  back, 15 s, against a 10 s baseline. Neighbours: orgs on the hot org's node
  (`sameNode`), on another node in its host process (`sameHost`), on another
  host (`otherHost`); each group searched in a loop (5 ms pause) and probed for
  freshness (write a new word, search until found).
- **Fan-out**: one search word to 10, 100 or every org at once, one locator per
  org: **complete** (every slot answered), **partial**, **blank** (every slot
  refused). `node`: the rig with a connection per node. `host` (layout `a`
  only): a connection per host, the host routing each locator to its org's node
  in its process. `rig only`: the same read with in-memory nodes that answer at
  once: the rig's own cost. `cold`: every node closed first.

Machine: one laptop, 8 cores (arm64), 16 GB, Deno 2.9.1, shared with other
agents and desktop apps. **The arena did not run during any timed measurement**
(checked before every phase; never waited). The 1-minute load average ran 4 to
19 for most runs, with spikes to 35–61 in a few 1,000- and 5,000-org runs; the
machine had 7–8 GB in swap throughout. Every figure is the median of 3 runs
(range in brackets where shown). Read absolute numbers as this laptop's; the
comparisons between layouts were run interleaved, run by run, so drift fell on
every layout alike.

## Findings

### 1. One node per org is cheap to keep and fast to wake

Per open node, at 5,000 orgs: **0.9 MB** of memory, **4 open files**, **0.15 ms
of CPU per second** idle (the 1 s journal poll; linear in nodes ÷ poll), 1
journal tail per second. At rest a tiny org's node is **66 KB** (an empty node's
tables are most of it; 189 KB open, with its WAL). 5,000 per-org nodes: 4.8 GB
and 20,264 files open, 0.77 cores idle, 2.4 GB of disk open and 1.45 GB at rest,
against 1.0–1.8 GB, 330–530 files, 0.01–0.03 cores and 0.9–1.0 GB at rest for
16–66 shared nodes. Per record at rest: 869 B per-org, 526–619 B shared.

Cold wake is not the problem: the first search after a node was closed was
**3.4–4.9 ms p50, 22–41 ms p95** across org counts (a tiny org 2.7–3.9 ms p50; a
large one 7–22 ms). Shared nodes woke in 3–5 ms p50 too. Warm searches within
one org were 0.6–2 ms p50 everywhere; at 5,000 per-org nodes the p95 rose to
24–25 ms (against 4–5 ms shared), the noise of 5,000 polling followers in 8
event loops.

### 2. Searching across orgs is where one node per org breaks

Every org at once, deadlines 300 / 500 ms (complete / partial / blank summed
over runs; p50 ms):

| orgs  | layout `a`, per node          | `a`, via hosts              | `b4`                        | `b16`                       | `b64`                       | `c`                         |
| ----- | ----------------------------- | --------------------------- | --------------------------- | --------------------------- | --------------------------- | --------------------------- |
| 100   | 60/0/0, 24 ms · 60/0/0, 20 ms | 60/0/0 · 60/0/0, 12–13 ms   | 60/0/0 · 60/0/0, 12–15 ms   | all complete, 12–14 ms      | all complete, 20–21 ms      | all complete, 15–17 ms      |
| 1,000 | 5/3/1, 389 ms · 9/0/0, 331 ms | 24/5/1 · 29/0/1, 155–185 ms | 25/2/3 · 23/3/4, 200–230 ms | 25/5/0 · 29/1/0, 130–161 ms | 28/2/0 · 30/0/0, 146–175 ms | 29/1/0 · 30/0/0, 113–116 ms |
| 5,000 | **0/0/9 · 0/1/8**, 2.8–3.1 s  | 6/2/22 · 7/9/14, 2.4–2.9 s  | 9/1/20 · 11/14/5, 1.5 s     | 15/14/1 · 24/6/0, 1.5–1.6 s | 13/13/4 · 24/6/0, 1.3–1.4 s | 19/10/1 · 26/4/0, 1.5 s     |

Without a deadline every layout answered every org: at 1,000 orgs in 326 ms (per
node), 148 ms (via hosts) and 105–219 ms shared; at 5,000 in 6.0 s (per node),
2.6 s (via hosts) and 1.45–1.64 s shared.

Why per-org fan-out fails:

- **One request per org.** At 5,000 orgs, 5,000 HTTP requests leave one rig
  process at once; the rig spends seconds sending and decoding them, and its
  deadline timers fire while it is still busy, so a 300 ms deadline refuses
  everything, and the read still takes 3 s. Routed through the 8 hosts (one
  request each) it is faster, but each host then answers 625 orgs' searches one
  node at a time (no shared work across nodes), past 300 ms.
- **The rig's routing is linear in routes.** `Rig.read` finds each locator's
  connection with `routes.find(c => c.accepts(l))`, and each connection tests
  its org patterns one by one: O(locators × orgs). With nodes that answer
  instantly from memory, an every-org read cost **0.5–0.8 ms at 100 orgs, 52–59
  ms at 1,000 and 1.0–2.0 s at 5,000**, the same in every layout (the patterns
  are per org either way). `readDeadlineMs` starts after this routing, so it
  does not bound it: shared layouts are "complete within 300 ms" while the read
  takes 1.5 s, two thirds of it routing. `Rig.receive` filters every route per
  output the same way: at 5,000 orgs writes through the rig reached **714–1,470
  outputs/s against 7,600–11,300 direct** to the nodes (at 1,000: 3,600–4,700
  against 8,200–11,900; at 100 the two are equal).
- **The HTTP read carries its locators in the URL.** b3nd-move's `HttpClient`
  packs a read's locators into `?u=<b64>`; a read of 800 search locators to one
  node crossed (57 KB) and one of 1,000 failed with
  `TransportError: Invalid URL` (71 KB). The bench splits reads into chunks of
  at most 500 (`hosts.ts`, `chunked`); without that, `b4` at 5,000 orgs (1,250
  orgs per node) answered nothing.
- **Sockets.** One request per node over HTTP/1.1 opens one socket per node: an
  every-org read at 5,000 left ~4,900 sockets open and ~8,700 in `TIME_WAIT`,
  against 16,384 ephemeral ports. Wide per-node fan-outs were run 3 times, 35 s
  apart, to leave the machine's ports to others.

### 3. Isolation is per process, not per node

A hot org (4 × 50-record batches, back to back) slowed every neighbour sharing
its **host process** about as much as neighbours sharing its **node**:

| orgs  | own node (`a`, `c`): same-host neighbours, search p50 / p95 ms | shared node (`b16`): same-node neighbours | other hosts |
| ----- | -------------------------------------------------------------- | ----------------------------------------- | ----------- |
| 100   | 1.1 / 2.5 → 20 / 50 (`a`), 0.96 / 3.3 → 17 / 36 (`c`)          | 1.4 / 3.3 → 19 / 48                       | 1.2–1.9 p50 |
| 1,000 | 0.96 / 2.7 → 40 / 67 (`a`), 0.95 / 2.8 → 25 / 52 (`c`)         | 1.3 / 3.1 → 29 / 69                       | 7.6–23 p50  |
| 5,000 | 1.5 / 8.2 → 117 / 288 (`a`), 1.5 / 3.7 → 75 / 124 (`c`)        | 1.7 / 4.3 → 76 / 134                      | 35–64 p50   |

Freshness (write → found) for those neighbours went from 2–4 ms to 40–270 ms. A
node of its own isolates an org's data, its file lock and its index merges, not
its CPU: an org's own node in a shared event loop is no better a neighbour than
an org on a shared node. (The "other hosts" rise at 1,000 and 5,000 is the
machine and the one rig process all writes went through, not the hot node.)

### 4. Promoting a grown org is cheap, and loses nothing

A medium org on a 16-way shared node grew to 20,000 records, then moved to a
node of its own while it was written every 20 ms (put 50 %, edit 35 %, remove 15
%; removals in the owning nodes' own processes), its neighbours written too, and
it and a neighbour searched every 100 ms: the method of the arena's round 4,
unchanged (`../arena/b/reshard.ts`). Dual-write (the new node joins the rig's
receive routes; reads stay on the shared node), a paged copy with each page read
back from the new node before the next, reconcile until a pass reads both sides
equal, then the follower in step and **every live-written record plus 300 others
found by searching the new node** (up to 8 of each record's own words), flip,
retire in the shared node's own process (twice).

| setting           | runs | outputs moved | copy                      | start → findable on the new node | whole move      | writes during | lost (missing / wrong / extra) | left on the old node | probed, not found |
| ----------------- | ---- | ------------- | ------------------------- | -------------------------------- | --------------- | ------------- | ------------------------------ | -------------------- | ----------------- |
| 1,000 orgs, `b16` | 3    | 20,136        | 1.7 s, 11,657/s           | 2.5 s                            | 5.4 s           | 586           | **0 / 0 / 0**                  | 0                    | 0 of 1,542        |
| 5,000 orgs, `b16` | 3    | 20,144        | 1.8 s (1.8–3.1), 11,191/s | 2.7 s (2.6–4.4)                  | 5.8 s (5.7–7.8) | 639           | **0 / 0 / 0**                  | 0                    | 0 of 1,555        |

Proof by read-back, after writers stopped: the new node's whole org scope
against the driver's own record of every write (bytes compared), and the old
node's scope (empty). Searches through the rig before, during and after: none
refused, none failed; the org's p95 stayed 6–19 ms during the move. The follower
was in step 87–146 ms after the copy's last page. One reconcile pass (5,000,
run 2) found one URI a live write had raced, and the next read both sides equal.

### 5. The ceiling

5,000 open per-org nodes fit (above). Pushed further with tiny orgs on 8 hosts
(`ceiling.ts`, `results/ceiling-r1.json`):

| open nodes | memory  | files  | idle CPU | open 2,500 more |
| ---------- | ------- | ------ | -------- | --------------- |
| 2,500      | 1.7 GB  | 10,264 | 0.27     | 4.5 s           |
| 5,000      | 2.6 GB  | 20,264 | 0.41     | 4.9 s           |
| 10,000     | 4.7 GB  | 40,264 | 1.19     | 6.0 s           |
| 15,000     | 6.8 GB  | 60,264 | 1.66     | 8.8 s           |
| 17,500     | 9.1 GB  | 70,264 | 4.04     | **194 s**       |
| 20,000     | 10.3 GB | 80,264 | 4.54     | **494 s**       |

**About 15,000 open nodes on this 16 GB laptop**: past that the machine swaps,
opening nodes takes minutes, idle CPU jumps from 1.7 to 4.5 cores and the
journal polls fall behind (16,200 tails/s for 20,000 nodes). It is memory, at
0.43 MB per tiny node (0.9 MB with the realistic mix), not files: 80,264 open
files stayed well under the per-process (61,440) and system (122,880) limits,
spread over 8 hosts. A Durable Object platform evicts idle objects; the bench
has the knob (`--max-open`, least recently used) but did not measure it.

## Recommendation

- **Route by URL to a node per org-like unit for the org's own work.** A per-org
  node wakes in 3–5 ms p50 (≤41 ms p95), searches in about a millisecond, and
  costs 66 KB at rest; a new org is findable 5–15 ms after its first write. At
  any count measured, nothing in an org's own search argues against it.
- **Do not answer cross-org searches by fanning out per org past about 1,000
  orgs.** At 1,000 per-org nodes an every-org search held a 500 ms budget (9 of
  9 complete, ~330 ms) but not 300 ms (5 complete, 3 partial, 1 blank of 9);
  routed by host it took 150–185 ms. At 5,000 it is blank at 300 and 500 ms
  either way, and the rig's own routing alone costs 1–2 s. If the product needs
  searches across many orgs, keep a shared index for them (shared nodes answered
  all 5,000 orgs complete without a deadline in 1.3–1.6 s, most of it the rig's
  routing), or route the fan-out by host, not by org.
- **For a layout that also serves cross-org reads, use the hybrid (`c`)**: the
  large 1 % on their own nodes, the rest packed onto 16 shared nodes. At 5,000
  orgs it held 66 nodes, 1.8 GB, 1.0 GB at rest, and answered every-org searches
  26/30 complete at 500 ms; its per-org search and wake figures match `a`. Among
  pure shared layouts 16–64 nodes beat 4 (4 nodes at 5,000 orgs carry 1,250 orgs
  each and answered 5 of 30 every-org searches blank at 500 ms).
- **When to move an org**: when it writes enough to hurt whoever shares its
  process. On every layout a sustained writer of 1–9 thousand outputs/s raised
  its process neighbours' search p50 from about 1 ms to 17–117 ms, so move a
  heavy writer **to another process** (another host, or its own object), not
  just to another file in the same process. Size alone is not a reason at these
  sizes: a 20–30 thousand-record org searched in 1.7–3.5 ms p50 on a shared
  node. Moving is cheap: 20,000 records promoted in 5.4–5.8 s end to end, 0 lost
  in 6 moves, with reads exact throughout; plan on ~11,000 outputs/s per leg on
  an idle machine.
- **Before thousands of per-org routes, b3nd needs** an indexed router in
  b3nd-core's `Rig` (a map from the URI's org segment to its connection, not a
  scan of glob patterns: 1–2 s per 5,000-locator read and 5–10× fewer writes per
  second at 5,000 routes), a read binding that carries locators in the body (the
  URL fails near 1,000 locators), and a per-host or multiplexed transport for
  fan-out (one HTTP/1.1 socket per org per read does not scale).

## What is not proven

- **Durable Objects themselves.** The model is Deno processes holding SQLite
  files, on one laptop, over HTTP on 127.0.0.1, with one rig process. DO
  isolates, storage, placement, cold starts across machines, subrequest limits
  and network latency are not measured; nor is the DO adapter another agent is
  writing.
- **Hibernation at scale.** Nodes were all open (or all closed for the cold
  fan-out); an LRU cap on open nodes is built (`--max-open`) but not measured.
- **The moves were short.** Each took about 5.5 s and saw about 200 writes into
  the moving org; the reconcile had real work once in 6 moves. The arena's round
  4 moves (up to 96,000 outputs, 4,000 writes) remain the stronger evidence for
  the method. Answers during the move were checked for refusals and failures,
  not compared with the truth row by row.
- **The hot org's limit is this machine's.** Neighbours on other hosts also
  slowed at 1,000 and 5,000 orgs, because every write and search went through
  one rig process on a loaded laptop.
- **Doors and grants** are not modelled: every read is trusted.
- **Load.** Load averages of 4–19, with spikes to 61 in a few runs, and 7–8 GB
  of swap throughout. Medians of 3 runs; ranges are in the tables.
- **Four first runs were measured again** (5,000 `a`, `b4`, `b16` and 1,000 `a`
  run 1) after the bench gained direct writes, chunked reads and paced fan-outs;
  the earlier versions are not in `results/`.
- **The arena on this branch.** The merge of `feat/observe-strategies` changed
  `followStore`'s options (`mark`/`saveMark` became `position`/`savePosition`);
  `bench/arena/b/node.ts` still passes the old ones and was not updated here.

## Tables

Medians over 3 runs (`deno run -A report.ts`). p50 / p95 in ms unless named.

### Per org count

#### 100 orgs

| layout | runs | nodes | hosts | load (1 min)  | records |
| ------ | ---- | ----- | ----- | ------------- | ------- |
| a      | 3    | 100   | 8.0   | 12 (9.2–16)   | 41,759  |
| b4     | 3    | 4.0   | 4.0   | 8.2 (6.3–9.7) | 41,759  |
| b16    | 3    | 16    | 8.0   | 8.1 (5.4–13)  | 41,759  |
| b64    | 3    | 59    | 8.0   | 9.3 (4.4–12)  | 41,759  |
| c      | 3    | 17    | 8.0   | 8.0 (4.5–10)  | 41,759  |

Resources, every node open and idle (memory: physical footprint):

| layout | memory MB     | MB per node, less hosts | open files | files per node | idle CPU, cores  | idle CPU ms per node per s | journal tails/s | disk open MB | disk at rest MB | tiny node at rest KB | bytes per record at rest |
| ------ | ------------- | ----------------------- | ---------- | -------------- | ---------------- | -------------------------- | --------------- | ------------ | --------------- | -------------------- | ------------------------ |
| a      | 639 (627–647) | 2.7                     | 664        | 4.1            | 0.03 (0.03–0.03) | 0.31                       | 100             | 50           | 33              | 66                   | 793                      |
| b4     | 437 (431–440) | 64                      | 148        | 5.0            | 0.00 (0.00–0.00) | 0.50                       | 4.0             | 34           | 27              | –                    | 644                      |
| b16    | 657 (656–662) | 18                      | 328        | 4.5            | 0.01 (0.01–0.01) | 0.50                       | 16              | 44           | 29              | –                    | 686                      |
| b64    | 638 (623–644) | 4.6                     | 500        | 4.1            | 0.02 (0.02–0.02) | 0.27                       | 59              | 46           | 31              | –                    | 741                      |
| c      | 646 (638–647) | 17                      | 332        | 4.5            | 0.01 (0.01–0.01) | 0.59                       | 17              | 44           | 29              | –                    | 684                      |

Latency and throughput (ms, p50 / p95; median over runs):

| layout | cold wake, first search | warm search, all tiers | warm, large org | warm, tiny org | new org → findable | writes/s through the rig (16 writers × 10) | write batch p95 | writes/s direct to the node | seed indexed/s      | evict all ms |
| ------ | ----------------------- | ---------------------- | --------------- | -------------- | ------------------ | ------------------------------------------ | --------------- | --------------------------- | ------------------- | ------------ |
| a      | 3.4 / 22                | 0.77 / 2.4             | 2.6 / 10        | 0.66 / 0.98    | 4.7 / 6.0          | 5,445 (5,331–7,323)                        | 65              | 5,959 (5,899–6,933)         | 8,111 (7,809–8,349) | 91           |
| b4     | 3.3 / 8.3               | 0.74 / 2.0             | 1.7 / 11        | 0.62 / 1.1     | 1.8 / 3.1          | 7,142 (6,215–8,187)                        | 42              | 7,345 (6,498–7,771)         | 8,067 (7,702–9,137) | 6.4          |
| b16    | 3.1 / 13                | 0.76 / 2.0             | 2.3 / 8.7       | 0.64 / 1.1     | 2.5 / 11           | 6,386 (3,126–8,240)                        | 46              | 6,719 (2,130–7,656)         | 7,740 (6,930–9,094) | 47           |
| b64    | 2.9 / 8.8               | 0.63 / 1.8             | 2.1 / 7.4       | 0.55 / 0.84    | 2.0 / 3.9          | 7,571 (6,656–8,695)                        | 38              | 8,039 (6,998–8,669)         | 8,579 (7,645–9,367) | 56           |
| c      | 4.1 / 10                | 0.66 / 1.7             | 2.2 / 6.3       | 0.57 / 1.0     | 1.6 / 3.0          | 8,246 (7,795–9,541)                        | 36              | 8,166 (7,074–9,508)         | 8,824 (8,326–9,715) | 21           |

Cold wake by tier, layout a (first search after the node was closed, p50 / p95
ms):

| large   | medium   | small     | tiny      |
| ------- | -------- | --------- | --------- |
| 22 / 22 | 8.1 / 13 | 3.3 / 5.4 | 2.7 / 3.6 |

The hot org: one large org writing 4 × 50-record batches back to back.
Neighbours' searches and freshness (write → found), p50 / p95 ms, before →
during:

| layout | neighbours | search                 | freshness            | hot org writes/s | orgs on the hot node |
| ------ | ---------- | ---------------------- | -------------------- | ---------------- | -------------------- |
| a      | sameHost   | 1.1 / 2.5 → 20 / 50    | 2.5 / 9.5 → 46 / 98  | 8,138            | 1.0                  |
| a      | otherHost  | 1.1 / 2.5 → 1.6 / 4.2  | 2.5 / 11 → 2.7 / 20  | 8,138            | 1.0                  |
| b4     | sameNode   | 1.2 / 2.7 → 17 / 38    | 2.6 / 7.1 → 41 / 83  | 9,135            | 28                   |
| b4     | otherHost  | 1.2 / 2.6 → 1.2 / 2.8  | 2.6 / 5.9 → 2.2 / 11 | 9,135            | 28                   |
| b16    | sameNode   | 1.4 / 3.3 → 19 / 48    | 2.9 / 9.6 → 42 / 74  | 8,751            | 8.0                  |
| b16    | sameHost   | 1.2 / 3.2 → 20 / 40    | 2.8 / 9.4 → 43 / 74  | 8,751            | 8.0                  |
| b16    | otherHost  | 1.3 / 2.9 → 1.5 / 3.6  | 2.6 / 9.3 → 2.3 / 15 | 8,751            | 8.0                  |
| b64    | sameHost   | 0.95 / 2.4 → 18 / 41   | 2.0 / 11 → 43 / 91   | 8,637            | 1.0                  |
| b64    | otherHost  | 1.00 / 2.0 → 1.9 / 4.3 | 2.1 / 5.7 → 3.3 / 15 | 8,637            | 1.0                  |
| c      | sameHost   | 0.96 / 3.3 → 17 / 36   | 1.9 / 7.6 → 38 / 83  | 9,305            | 1.0                  |
| c      | otherHost  | 1.1 / 3.5 → 1.4 / 3.5  | 2.3 / 8.3 → 2.4 / 17 | 9,305            | 1.0                  |

#### 1,000 orgs

| layout | runs | nodes | hosts | load (1 min) | records |
| ------ | ---- | ----- | ----- | ------------ | ------- |
| a      | 3    | 1,000 | 8.0   | 10 (5.2–46)  | 340,265 |
| b4     | 3    | 4.0   | 4.0   | 12 (6.5–47)  | 340,265 |
| b16    | 3    | 16    | 8.0   | 18 (6.8–60)  | 340,265 |
| b64    | 3    | 64    | 8.0   | 13 (8.0–61)  | 340,265 |
| c      | 3    | 26    | 8.0   | 15 (8.0–28)  | 340,265 |

Resources, every node open and idle (memory: physical footprint):

| layout | memory MB           | MB per node, less hosts | open files | files per node | idle CPU, cores  | idle CPU ms per node per s | journal tails/s | disk open MB | disk at rest MB | tiny node at rest KB | bytes per record at rest |
| ------ | ------------------- | ----------------------- | ---------- | -------------- | ---------------- | -------------------------- | --------------- | ------------ | --------------- | -------------------- | ------------------------ |
| a      | 1,237 (1,124–1,793) | 0.87                    | 4,264      | 4.0            | 0.15 (0.13–0.17) | 0.15                       | 1,002           | 484          | 294             | 66                   | 864                      |
| b4     | 372 (369–397)       | 47                      | 148        | 5.0            | 0.02 (0.01–0.02) | 5.0                        | 4.0             | 194          | 188             | –                    | 551                      |
| b16    | 744 (721–784)       | 24                      | 328        | 4.5            | 0.06 (0.01–0.06) | 3.6                        | 16              | 242          | 213             | –                    | 625                      |
| b64    | 826 (764–1,657)     | 7.2                     | 520        | 4.1            | 0.03 (0.03–0.07) | 0.48                       | 64              | 349          | 233             | –                    | 685                      |
| c      | 837 (747–847)       | 18                      | 368        | 4.3            | 0.06 (0.04–0.07) | 2.3                        | 26              | 277          | 231             | –                    | 679                      |

Latency and throughput (ms, p50 / p95; median over runs):

| layout | cold wake, first search | warm search, all tiers | warm, large org | warm, tiny org | new org → findable | writes/s through the rig (16 writers × 10) | write batch p95 | writes/s direct to the node | seed indexed/s         | evict all ms |
| ------ | ----------------------- | ---------------------- | --------------- | -------------- | ------------------ | ------------------------------------------ | --------------- | --------------------------- | ---------------------- | ------------ |
| a      | 4.5 / 35                | 0.79 / 3.7             | 2.2 / 8.8       | 0.59 / 0.91    | 5.6 / 7.1          | 3,792 (3,222–5,014)                        | 79              | 11,913 (10,534–14,886)      | 22,571 (19,703–27,616) | 570          |
| b4     | 4.9 / 37                | 2.2 / 6.0              | 3.5 / 13        | 1.6 / 4.2      | 5.5 / 37           | 3,620 (671–4,242)                          | 79              | 8,185 (1,896–8,450)         | 17,466 (3,098–19,806)  | 22           |
| b16    | 4.4 / 23                | 1.1 / 3.9              | 2.0 / 6.0       | 0.79 / 1.6     | 7.7 / 42           | 4,546 (482–4,632)                          | 63              | 11,320 (2,098–11,506)       | 14,023 (3,782–22,375)  | 95           |
| b64    | 3.2 / 12                | 1.5 / 5.3              | 2.7 / 10.0      | 1.0 / 2.0      | 5.3 / 9.5          | 4,427 (3,311–4,739)                        | 68              | 11,806 (7,963–12,729)       | 18,949 (3,730–27,284)  | 290          |
| c      | 4.3 / 12                | 1.2 / 4.5              | 2.4 / 8.4       | 0.93 / 1.6     | 4.3 / 7.7          | 4,678 (4,645–5,806)                        | 62              | 9,339 (8,411–12,914)        | 20,887 (20,298–21,514) | 124          |

Cold wake by tier, layout a (first search after the node was closed, p50 / p95
ms):

| large    | medium    | small     | tiny      |
| -------- | --------- | --------- | --------- |
| 7.7 / 35 | 5.4 / 9.2 | 3.2 / 8.2 | 3.0 / 3.7 |

The hot org: one large org writing 4 × 50-record batches back to back.
Neighbours' searches and freshness (write → found), p50 / p95 ms, before →
during:

| layout | neighbours | search                | freshness            | hot org writes/s | orgs on the hot node |
| ------ | ---------- | --------------------- | -------------------- | ---------------- | -------------------- |
| a      | sameHost   | 0.96 / 2.7 → 40 / 67  | 2.2 / 7.9 → 96 / 141 | 3,423            | 1.0                  |
| a      | otherHost  | 0.96 / 2.7 → 23 / 39  | 2.3 / 6.2 → 58 / 102 | 3,423            | 1.0                  |
| b4     | sameNode   | 1.5 / 5.3 → 40 / 101  | 3.0 / 14 → 93 / 192  | 2,923            | 253                  |
| b4     | otherHost  | 1.4 / 5.6 → 19 / 49   | 2.9 / 15 → 53 / 249  | 2,923            | 253                  |
| b16    | sameNode   | 1.3 / 3.1 → 29 / 69   | 2.7 / 11 → 70 / 138  | 4,573            | 64                   |
| b16    | sameHost   | 1.2 / 3.2 → 30 / 64   | 2.6 / 11 → 70 / 138  | 4,573            | 64                   |
| b16    | otherHost  | 1.2 / 2.7 → 13 / 31   | 2.4 / 9.3 → 39 / 67  | 4,573            | 64                   |
| b64    | sameNode   | 1.1 / 3.6 → 29 / 58   | 2.7 / 12 → 66 / 111  | 4,893            | 19                   |
| b64    | sameHost   | 1.1 / 3.3 → 29 / 54   | 3.0 / 11 → 65 / 110  | 4,893            | 19                   |
| b64    | otherHost  | 1.0 / 3.3 → 10 / 22   | 2.2 / 12 → 37 / 62   | 4,893            | 19                   |
| c      | sameHost   | 0.95 / 2.8 → 25 / 52  | 2.4 / 9.3 → 48 / 108 | 5,879            | 1.0                  |
| c      | otherHost  | 0.98 / 2.9 → 7.6 / 16 | 2.3 / 11 → 22 / 37   | 5,879            | 1.0                  |

#### 5,000 orgs

| layout | runs | nodes | hosts | load (1 min) | records   |
| ------ | ---- | ----- | ----- | ------------ | --------- |
| a      | 3    | 5,000 | 8.0   | 14 (6.2–19)  | 1,672,624 |
| b4     | 3    | 4.0   | 4.0   | 13 (7.2–18)  | 1,672,624 |
| b16    | 3    | 16    | 8.0   | 11 (6.9–15)  | 1,672,624 |
| b64    | 3    | 64    | 8.0   | 13 (7.6–35)  | 1,672,624 |
| c      | 3    | 66    | 8.0   | 13 (6.5–36)  | 1,672,624 |

Resources, every node open and idle (memory: physical footprint):

| layout | memory MB           | MB per node, less hosts | open files | files per node | idle CPU, cores  | idle CPU ms per node per s | journal tails/s | disk open MB | disk at rest MB | tiny node at rest KB | bytes per record at rest |
| ------ | ------------------- | ----------------------- | ---------- | -------------- | ---------------- | -------------------------- | --------------- | ------------ | --------------- | -------------------- | ------------------------ |
| a      | 4,838 (4,836–4,936) | 0.89                    | 20,264     | 4.0            | 0.77 (0.61–0.92) | 0.15                       | 4,997           | 2,370        | 1,454           | 66                   | 869                      |
| b4     | 365 (348–422)       | 46                      | 148        | 5.0            | 0.01 (0.00–0.01) | 1.7                        | 4.0             | 888          | 879             | –                    | 526                      |
| b16    | 993 (944–1,029)     | 39                      | 328        | 4.5            | 0.02 (0.01–0.02) | 1.1                        | 16              | 939          | 914             | –                    | 546                      |
| b64    | 1,671 (1,603–1,678) | 20                      | 520        | 4.1            | 0.03 (0.02–0.03) | 0.47                       | 64              | 1,152        | 1,020           | –                    | 610                      |
| c      | 1,829 (1,697–1,830) | 22                      | 528        | 4.1            | 0.03 (0.02–0.03) | 0.41                       | 66              | 1,154        | 1,035           | –                    | 619                      |

Latency and throughput (ms, p50 / p95; median over runs):

| layout | cold wake, first search | warm search, all tiers | warm, large org | warm, tiny org | new org → findable | writes/s through the rig (16 writers × 10) | write batch p95 | writes/s direct to the node | seed indexed/s         | evict all ms |
| ------ | ----------------------- | ---------------------- | --------------- | -------------- | ------------------ | ------------------------------------------ | --------------- | --------------------------- | ---------------------- | ------------ |
| a      | 4.9 / 41                | 2.1 / 25               | 4.2 / 25        | 1.1 / 24       | 15 / 20            | 714 (700–731)                              | 365             | 7,610 (5,903–7,629)         | 25,846 (20,162–28,055) | 6,306        |
| b4     | 4.0 / 20                | 1.2 / 3.8              | 1.9 / 6.7       | 0.93 / 1.8     | 4.7 / 6.7          | 1,397 (1,190–1,496)                        | 177             | 9,712 (9,573–11,545)        | 17,939 (16,908–24,921) | 33           |
| b16    | 4.6 / 19                | 1.5 / 4.3              | 2.5 / 7.6       | 1.1 / 2.3      | 4.8 / 7.7          | 1,401 (1,128–1,548)                        | 170             | 11,344 (10,781–14,151)      | 30,133 (24,813–35,659) | 62           |
| b64    | 4.4 / 32                | 1.4 / 4.7              | 2.5 / 10        | 1.2 / 2.0      | 8.1 / 11           | 1,214 (210–1,343)                          | 196             | 10,452 (2,924–11,804)       | 26,265 (20,897–31,382) | 327          |
| c      | 4.8 / 29                | 1.6 / 4.7              | 2.5 / 8.8       | 1.2 / 2.3      | 8.9 / 11           | 1,470 (1,256–1,624)                        | 171             | 8,836 (7,002–12,875)        | 27,494 (11,682–29,367) | 468          |

Cold wake by tier, layout a (first search after the node was closed, p50 / p95
ms):

| large    | medium   | small     | tiny     |
| -------- | -------- | --------- | -------- |
| 7.2 / 22 | 4.4 / 11 | 3.9 / 9.0 | 3.9 / 28 |

The hot org: one large org writing 4 × 50-record batches back to back.
Neighbours' searches and freshness (write → found), p50 / p95 ms, before →
during:

| layout | neighbours | search                | freshness            | hot org writes/s | orgs on the hot node |
| ------ | ---------- | --------------------- | -------------------- | ---------------- | -------------------- |
| a      | sameHost   | 1.5 / 8.2 → 117 / 288 | 4.4 / 91 → 267 / 774 | 964              | 1.0                  |
| a      | otherHost  | 1.4 / 8.9 → 64 / 148  | 4.0 / 98 → 196 / 530 | 964              | 1.0                  |
| b4     | sameNode   | 1.2 / 3.5 → 59 / 96   | 3.1 / 17 → 127 / 179 | 2,424            | 1,253                |
| b4     | otherHost  | 1.3 / 3.6 → 35 / 73   | 2.9 / 17 → 88 / 142  | 2,424            | 1,253                |
| b16    | sameNode   | 1.7 / 4.3 → 76 / 134  | 3.8 / 15 → 177 / 312 | 1,660            | 310                  |
| b16    | sameHost   | 1.7 / 4.8 → 77 / 140  | 3.9 / 15 → 178 / 311 | 1,660            | 310                  |
| b16    | otherHost  | 1.6 / 3.9 → 51 / 108  | 4.2 / 11 → 133 / 214 | 1,660            | 310                  |
| b64    | sameNode   | 1.2 / 3.2 → 78 / 136  | 3.4 / 25 → 173 / 261 | 1,746            | 78                   |
| b64    | sameHost   | 1.3 / 3.3 → 74 / 133  | 3.8 / 26 → 173 / 250 | 1,746            | 78                   |
| b64    | otherHost  | 1.3 / 3.2 → 55 / 104  | 3.4 / 16 → 131 / 216 | 1,746            | 78                   |
| c      | sameHost   | 1.5 / 3.7 → 75 / 124  | 4.0 / 15 → 156 / 212 | 1,879            | 1.0                  |
| c      | otherHost  | 1.5 / 3.9 → 49 / 105  | 4.1 / 12 → 100 / 176 | 1,879            | 1.0                  |

### Fan-out across orgs

One search word to `size` orgs at once through a rig with `readFailure`;
complete / partial / blank summed over runs, then p50 / p95 ms (median over
runs). `rig only`: the same read against in-memory nodes, the rig's own cost.

#### 100 orgs

| layout | nodes were | via  | orgs asked | deadline ms | complete / partial / blank | share answered p50 / p95 | ms p50 / p95 | rig only ms |
| ------ | ---------- | ---- | ---------- | ----------- | -------------------------- | ------------------------ | ------------ | ----------- |
| a      | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.2 / 18     |             |
| a      | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.2 / 26     |             |
| a      | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 3.9 / 15     | 0.15        |
| a      | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 24 / 50      |             |
| a      | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 20 / 62      |             |
| a      | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 20 / 38      | 0.83        |
| a      | warm       | host | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 2.9 / 17     |             |
| a      | warm       | host | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 2.9 / 12     |             |
| a      | warm       | host | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 2.8 / 13     |             |
| a      | warm       | host | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 13 / 42      |             |
| a      | warm       | host | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 12 / 34      |             |
| a      | warm       | host | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 14 / 41      |             |
| a      | cold       | node | 100        | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 88 / 88      |             |
| a      | cold       | node | 100        | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 66 / 66      |             |
| a      | cold       | node | 100        | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 68 / 68      |             |
| a      | cold       | host | 100        | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 57 / 57      |             |
| a      | cold       | host | 100        | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 57 / 57      |             |
| a      | cold       | host | 100        | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 64 / 64      |             |
| b4     | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.6 / 28     |             |
| b4     | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.4 / 17     |             |
| b4     | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 3.6 / 16     | 0.18        |
| b4     | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 15 / 60      |             |
| b4     | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 12 / 38      |             |
| b4     | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 16 / 51      | 0.54        |
| b4     | cold       | node | 100        | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 21 / 21      |             |
| b4     | cold       | node | 100        | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 16 / 16      |             |
| b4     | cold       | node | 100        | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 21 / 21      |             |
| b16    | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.9 / 26     |             |
| b16    | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.3 / 22     |             |
| b16    | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 4.5 / 17     | 0.10        |
| b16    | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 14 / 73      |             |
| b16    | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 12 / 38      |             |
| b16    | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 13 / 39      | 0.68        |
| b16    | cold       | node | 100        | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 28 / 28      |             |
| b16    | cold       | node | 100        | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 25 / 25      |             |
| b16    | cold       | node | 100        | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 23 / 23      |             |
| b64    | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.5 / 23     |             |
| b64    | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 3.9 / 27     |             |
| b64    | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 6.7 / 22     | 0.11        |
| b64    | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 20 / 57      |             |
| b64    | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 21 / 57      |             |
| b64    | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 17 / 46      | 0.82        |
| b64    | cold       | node | 100        | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 44 / 44      |             |
| b64    | cold       | node | 100        | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 41 / 41      |             |
| b64    | cold       | node | 100        | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 58 / 58      |             |
| c      | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 5.3 / 44     |             |
| c      | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 5.3 / 24     |             |
| c      | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 4.8 / 18     | 0.09        |
| c      | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 15 / 54      |             |
| c      | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 17 / 37      |             |
| c      | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 16 / 38      | 0.60        |
| c      | cold       | node | 100        | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 29 / 29      |             |
| c      | cold       | node | 100        | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 28 / 28      |             |
| c      | cold       | node | 100        | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 23 / 23      |             |

#### 1,000 orgs

| layout | nodes were | via  | orgs asked | deadline ms | complete / partial / blank | share answered p50 / p95 | ms p50 / p95  | rig only ms |
| ------ | ---------- | ---- | ---------- | ----------- | -------------------------- | ------------------------ | ------------- | ----------- |
| a      | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 5.6 / 25      |             |
| a      | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.6 / 19      |             |
| a      | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 4.5 / 15      | 0.65        |
| a      | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 27 / 50       |             |
| a      | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 23 / 53       |             |
| a      | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 25 / 55       | 5.1         |
| a      | warm       | node | 1000       | 300         | 5 / 3 / 1                  | 0.96 / 1.0               | 389 / 391     |             |
| a      | warm       | node | 1000       | 500         | 9 / 0 / 0                  | 1.0 / 1.0                | 331 / 337     |             |
| a      | warm       | node | 1000       | none        | 9 / 0 / 0                  | 1.0 / 1.0                | 326 / 597     | 52          |
| a      | warm       | host | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 8.1 / 65      |             |
| a      | warm       | host | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 5.9 / 34      |             |
| a      | warm       | host | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 6.9 / 26      |             |
| a      | warm       | host | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 26 / 47       |             |
| a      | warm       | host | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 32 / 107      |             |
| a      | warm       | host | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 38 / 90       |             |
| a      | warm       | host | 1000       | 300         | 24 / 5 / 1                 | 1.0 / 1.0                | 185 / 267     |             |
| a      | warm       | host | 1000       | 500         | 29 / 0 / 1                 | 1.0 / 1.0                | 155 / 356     |             |
| a      | warm       | host | 1000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 148 / 219     |             |
| a      | cold       | node | 1000       | 300         | 0 / 3 / 0                  | 0.21 / 0.21              | 414 / 414     |             |
| a      | cold       | node | 1000       | 500         | 1 / 2 / 0                  | 0.41 / 0.41              | 608 / 608     |             |
| a      | cold       | node | 1000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 1,220 / 1,220 |             |
| a      | cold       | host | 1000       | 300         | 0 / 0 / 3                  | 0.00 / 0.00              | 357 / 357     |             |
| a      | cold       | host | 1000       | 500         | 1 / 0 / 2                  | 0.00 / 0.00              | 562 / 562     |             |
| a      | cold       | host | 1000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 835 / 835     |             |
| b4     | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 5.1 / 23      |             |
| b4     | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 3.8 / 15      |             |
| b4     | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 6.1 / 29      | 0.62        |
| b4     | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 36 / 225      |             |
| b4     | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 38 / 138      |             |
| b4     | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 31 / 124      | 6.2         |
| b4     | warm       | node | 1000       | 300         | 25 / 2 / 3                 | 1.0 / 1.0                | 200 / 404     |             |
| b4     | warm       | node | 1000       | 500         | 23 / 3 / 4                 | 1.0 / 1.0                | 230 / 492     |             |
| b4     | warm       | node | 1000       | none        | 28 / 2 / 0                 | 1.0 / 1.0                | 219 / 573     | 59          |
| b4     | cold       | node | 1000       | 300         | 2 / 1 / 0                  | 1.0 / 1.0                | 239 / 239     |             |
| b4     | cold       | node | 1000       | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 232 / 232     |             |
| b4     | cold       | node | 1000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 185 / 185     |             |
| b16    | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 7.5 / 37      |             |
| b16    | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.9 / 24      |             |
| b16    | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 5.4 / 36      | 0.66        |
| b16    | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 23 / 44       |             |
| b16    | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 16 / 63       |             |
| b16    | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 20 / 59       | 5.6         |
| b16    | warm       | node | 1000       | 300         | 25 / 5 / 0                 | 1.0 / 1.0                | 130 / 195     |             |
| b16    | warm       | node | 1000       | 500         | 29 / 1 / 0                 | 1.0 / 1.0                | 161 / 211     |             |
| b16    | warm       | node | 1000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 143 / 230     | 54          |
| b16    | cold       | node | 1000       | 300         | 2 / 1 / 0                  | 1.0 / 1.0                | 182 / 182     |             |
| b16    | cold       | node | 1000       | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 161 / 161     |             |
| b16    | cold       | node | 1000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 168 / 168     |             |
| b64    | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 8.1 / 17      |             |
| b64    | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 6.5 / 20      |             |
| b64    | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 6.3 / 29      | 0.50        |
| b64    | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 36 / 101      |             |
| b64    | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 31 / 87       |             |
| b64    | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 29 / 64       | 5.6         |
| b64    | warm       | node | 1000       | 300         | 28 / 2 / 0                 | 1.0 / 1.0                | 175 / 307     |             |
| b64    | warm       | node | 1000       | 500         | 30 / 0 / 0                 | 1.0 / 1.0                | 146 / 230     |             |
| b64    | warm       | node | 1000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 132 / 251     | 54          |
| b64    | cold       | node | 1000       | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 231 / 231     |             |
| b64    | cold       | node | 1000       | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 297 / 297     |             |
| b64    | cold       | node | 1000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 226 / 226     |             |
| c      | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 6.6 / 24      |             |
| c      | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 4.5 / 16      |             |
| c      | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 4.7 / 29      | 0.53        |
| c      | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 16 / 59       |             |
| c      | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 16 / 60       |             |
| c      | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 15 / 55       | 4.7         |
| c      | warm       | node | 1000       | 300         | 29 / 1 / 0                 | 1.0 / 1.0                | 116 / 166     |             |
| c      | warm       | node | 1000       | 500         | 30 / 0 / 0                 | 1.0 / 1.0                | 113 / 152     |             |
| c      | warm       | node | 1000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 105 / 192     | 57          |
| c      | cold       | node | 1000       | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 133 / 133     |             |
| c      | cold       | node | 1000       | 500         | 3 / 0 / 0                  | 1.0 / 1.0                | 197 / 197     |             |
| c      | cold       | node | 1000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 119 / 119     |             |

#### 5,000 orgs

| layout | nodes were | via  | orgs asked | deadline ms | complete / partial / blank | share answered p50 / p95 | ms p50 / p95  | rig only ms |
| ------ | ---------- | ---- | ---------- | ----------- | -------------------------- | ------------------------ | ------------- | ----------- |
| a      | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 10 / 94       |             |
| a      | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 7.8 / 38      |             |
| a      | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 7.9 / 34      | 3.3         |
| a      | warm       | node | 100        | 300         | 58 / 2 / 0                 | 1.0 / 1.0                | 89 / 611      |             |
| a      | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 58 / 103      |             |
| a      | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 56 / 123      | 37          |
| a      | warm       | node | 5000       | 300         | 0 / 0 / 9                  | 0.00 / 0.00              | 2,833 / 4,276 |             |
| a      | warm       | node | 5000       | 500         | 0 / 1 / 8                  | 0.00 / 0.00              | 3,068 / 4,496 |             |
| a      | warm       | node | 5000       | none        | 9 / 0 / 0                  | 1.0 / 1.0                | 6,018 / 7,995 | 2,015       |
| a      | warm       | host | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 15 / 107      |             |
| a      | warm       | host | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 13 / 32       |             |
| a      | warm       | host | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 8.0 / 53      |             |
| a      | warm       | host | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 51 / 92       |             |
| a      | warm       | host | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 54 / 156      |             |
| a      | warm       | host | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 75 / 436      |             |
| a      | warm       | host | 5000       | 300         | 6 / 2 / 22                 | 0.00 / 1.0               | 2,389 / 4,298 |             |
| a      | warm       | host | 5000       | 500         | 7 / 9 / 14                 | 0.13 / 1.0               | 2,853 / 5,781 |             |
| a      | warm       | host | 5000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 2,620 / 5,529 |             |
| a      | cold       | node | 5000       | 300         | 0 / 0 / 3                  | 0.00 / 0.00              | 2,913 / 2,913 |             |
| a      | cold       | node | 5000       | 500         | 0 / 1 / 2                  | 0.00 / 0.00              | 3,229 / 3,229 |             |
| a      | cold       | node | 5000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 6,639 / 6,639 |             |
| a      | cold       | host | 5000       | 300         | 0 / 0 / 3                  | 0.00 / 0.00              | 1,613 / 1,613 |             |
| a      | cold       | host | 5000       | 500         | 0 / 0 / 3                  | 0.00 / 0.00              | 1,913 / 1,913 |             |
| a      | cold       | host | 5000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 5,030 / 5,030 |             |
| b4     | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 8.6 / 15      |             |
| b4     | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 8.4 / 23      |             |
| b4     | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 7.9 / 28      | 2.2         |
| b4     | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 33 / 63       |             |
| b4     | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 33 / 61       |             |
| b4     | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 30 / 67       | 18          |
| b4     | warm       | node | 5000       | 300         | 9 / 1 / 20                 | 0.00 / 1.0               | 1,536 / 1,751 |             |
| b4     | warm       | node | 5000       | 500         | 11 / 14 / 5                | 0.50 / 1.0               | 1,555 / 2,229 |             |
| b4     | warm       | node | 5000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 1,518 / 1,922 | 1,012       |
| b4     | cold       | node | 5000       | 300         | 1 / 0 / 2                  | 0.00 / 0.00              | 1,360 / 1,360 |             |
| b4     | cold       | node | 5000       | 500         | 1 / 0 / 2                  | 0.00 / 0.00              | 1,743 / 1,743 |             |
| b4     | cold       | node | 5000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 1,395 / 1,395 |             |
| b16    | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 9.8 / 28      |             |
| b16    | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 11 / 22       |             |
| b16    | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 8.4 / 18      | 2.3         |
| b16    | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 32 / 69       |             |
| b16    | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 33 / 67       |             |
| b16    | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 41 / 96       | 23          |
| b16    | warm       | node | 5000       | 300         | 15 / 14 / 1                | 1.0 / 1.0                | 1,599 / 2,312 |             |
| b16    | warm       | node | 5000       | 500         | 24 / 6 / 0                 | 1.0 / 1.0                | 1,456 / 1,598 |             |
| b16    | warm       | node | 5000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 1,636 / 2,158 | 1,101       |
| b16    | cold       | node | 5000       | 300         | 2 / 1 / 0                  | 1.0 / 1.0                | 1,529 / 1,529 |             |
| b16    | cold       | node | 5000       | 500         | 2 / 1 / 0                  | 1.0 / 1.0                | 1,387 / 1,387 |             |
| b16    | cold       | node | 5000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 1,463 / 1,463 |             |
| b64    | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 11 / 29       |             |
| b64    | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 13 / 24       |             |
| b64    | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 11 / 36       | 2.8         |
| b64    | warm       | node | 100        | 300         | 55 / 4 / 1                 | 1.0 / 1.0                | 38 / 74       |             |
| b64    | warm       | node | 100        | 500         | 57 / 3 / 0                 | 1.0 / 1.0                | 41 / 92       |             |
| b64    | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 35 / 102      | 21          |
| b64    | warm       | node | 5000       | 300         | 13 / 13 / 4                | 1.0 / 1.0                | 1,307 / 1,838 |             |
| b64    | warm       | node | 5000       | 500         | 24 / 6 / 0                 | 1.0 / 1.0                | 1,426 / 1,943 |             |
| b64    | warm       | node | 5000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 1,452 / 2,030 | 1,134       |
| b64    | cold       | node | 5000       | 300         | 0 / 3 / 0                  | 0.39 / 0.39              | 1,581 / 1,581 |             |
| b64    | cold       | node | 5000       | 500         | 2 / 0 / 1                  | 1.0 / 1.0                | 1,299 / 1,299 |             |
| b64    | cold       | node | 5000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 1,288 / 1,288 |             |
| c      | warm       | node | 10         | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 10 / 55       |             |
| c      | warm       | node | 10         | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 8.1 / 27      |             |
| c      | warm       | node | 10         | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 8.4 / 24      | 2.2         |
| c      | warm       | node | 100        | 300         | 60 / 0 / 0                 | 1.0 / 1.0                | 32 / 59       |             |
| c      | warm       | node | 100        | 500         | 60 / 0 / 0                 | 1.0 / 1.0                | 41 / 83       |             |
| c      | warm       | node | 100        | none        | 60 / 0 / 0                 | 1.0 / 1.0                | 35 / 89       | 27          |
| c      | warm       | node | 5000       | 300         | 19 / 10 / 1                | 1.0 / 1.0                | 1,556 / 1,704 |             |
| c      | warm       | node | 5000       | 500         | 26 / 4 / 0                 | 1.0 / 1.0                | 1,477 / 1,791 |             |
| c      | warm       | node | 5000       | none        | 30 / 0 / 0                 | 1.0 / 1.0                | 1,589 / 1,799 | 1,043       |
| c      | cold       | node | 5000       | 300         | 3 / 0 / 0                  | 1.0 / 1.0                | 1,665 / 1,665 |             |
| c      | cold       | node | 5000       | 500         | 1 / 2 / 0                  | 1.00 / 1.00              | 1,801 / 1,801 |             |
| c      | cold       | node | 5000       | none        | 3 / 0 / 0                  | 1.0 / 1.0                | 1,719 / 1,719 |             |

### Promote: an org that grew, from a shared node to its own

| orgs-layout | runs | outputs moved | copy ms             | outputs/s | start → findable ms | copy end → in step ms | whole move ms       | writes during (all runs) | lost: missing / wrong / extra | left on old | findable misses |
| ----------- | ---- | ------------- | ------------------- | --------- | ------------------- | --------------------- | ------------------- | ------------------------ | ----------------------------- | ----------- | --------------- |
| 1000-b16    | 3    | 20,136        | 1,729 (1,717–1,749) | 11,657    | 2,454 (2,396–2,456) | 87                    | 5,445 (5,424–5,476) | 586                      | 0 / 0 / 0                     | 0           | 0               |
| 5000-b16    | 3    | 20,144        | 1,800 (1,800–3,141) | 11,191    | 2,665 (2,558–4,363) | 146                   | 5,804 (5,732–7,831) | 639                      | 0 / 0 / 0                     | 0           | 0               |
