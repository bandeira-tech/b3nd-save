# Research drills

How this repository answers an engineering question with numbers. The search
work in `bench/arena` (five rounds) was run this way; this file is the method,
so the next question costs less to ask.

A drill is not a benchmark of a technology. It starts from a question an
application has, fixes what a right answer is, and then measures candidates
that all give that answer.

## The order of work

1. **A question with a unit in it.** "What does one keystroke cost, in rows
   read and bytes?" not "is engine X fast?". The unit is the one the operator
   pays in: rows read, rows written, bytes on the wire, requests, memory,
   seconds of lag. Latency is one unit among them.
2. **A driver.** One real need shapes the fixture: how many places a person
   searches, how often records change, how many tenants, how they are skewed.
   The driver's own words stay out of this repository; its shape comes in as
   generic records (notes, tasks, contacts, events, bookmarks).
3. **The contract before the candidates.** Write down what a right answer is,
   small enough to test, and write its conformance suite. Every candidate is
   then "the same contract, a different node". A faster wrong answer is not a
   result, and round 1 found one: the conventional substring backend answered
   half the targets wrong.
4. **Controls in every run.** The conventional way (a custom backend for one
   application) and the naive way (pull everything, match locally) run beside
   the candidates, on the same data and the same load, in the same minutes.
   The control also tells you when the machine was noisy: if the control
   moved, the run is weather, not evidence.
5. **The truth is kept by the driver.** The driver records every write it
   makes. Correctness is the candidate's answer compared with that record, for
   every target, at the end of the run with writers stopped. Never an ack: a
   `receive` promises nothing about settlement, so a drill confirms by reading
   back.
6. **Failure is part of the round.** Kill a node, pause an engine, stall a
   shard, add an application while it runs, move data between live nodes. A
   candidate that is fast and blank under a pause has a finding, not a score.
7. **Scale in steps that mean something.** 1x, then 5x, then the shape the
   driver will really have (many small tenants, a few large). A number that
   holds at 1x and breaks at 5x is the most useful kind.
8. **The runtime that will run it, early.** The engine that won on a laptop
   process was then run inside the runtime the driver deploys to, and that
   run found a statement limit no laptop test could.
9. **Before and after, against the last round.** Each round is written up as a
   table against the previous one, with what changed in the code between
   them, and a list headed "not proven".

## What a finding becomes

Every finding ends as exactly one of:

- **a fix**, on its own branch, with a test that failed before it and passes
  after it, and the before and after numbers;
- **a documented limit**, in the operating notes, with the number;
- **a decision for the owner**, stated as a choice with a recommendation.

A finding left as a sentence in a chat is lost.

## Measuring honestly

- Three runs, the median, and the range. A single run is labelled as one.
- The load average is recorded with every measurement.
- One timed measurement at a time on a machine. Building and unit tests may
  run beside it; another timed run may not. Agents check for the other's
  processes and wait.
- Row counts and byte counts are exact and can be taken under any load.
  Times cannot; say which a number is.
- What a local runtime cannot prove about the deployed one is listed, not
  assumed.

## Running several agents

One agent per independent question, each with:

- its own worktree and branch, so nothing collides;
- its own containers, on loopback, under its own names, removed when done;
- a brief that states the goal, what is already ruled out, the files to read,
  the rules below, and what to report;
- no permission to merge. A bench branch may merge fix branches to measure
  them together; the product branch is merged by a person.

The coordinator sequences the timed runs, and checks every report against the
artifact before repeating it: is the branch pushed, do the tests pass when
rerun, does the diff hold what the report says. Keep the exact command beside
a result; "the tests pass" once failed to reproduce because the same test was
given a wrapper script instead of a binary.

## Rules a drill follows (each was learned by breaking it)

- **Disk.** A run removes its own scratch when its results are written
  (`--cleanup=on` in the arena). Free space is checked before each run and
  the queue stops below a floor. Runs that kept a gigabyte each filled a disk
  and stopped every agent on the machine.
- **Ports.** A fan-out to thousands of local nodes can use up the machine's
  ephemeral ports. Wide fan-outs are paced.
- **Containers.** Loopback only. A fresh container per run only when the
  measure needs a cold engine; otherwise one is reused. Volumes left behind
  are removed by the run that made them.
- **Processes.** A run stops only the processes it started. A broad kill
  once took down another run's dashboard.
- **Long hooks.** A pre-push hook that runs the whole suite can outlive an
  idle SSH connection; push with keepalives rather than skipping the hook.
- **Skipped tests.** A test that needs an outside binary is skipped by the
  hook. The write-up names such tests and how to run them.
- **No deletes over the wire.** A drill that needs to remove records does it
  inside the node's own process.

## Starting the next one

`bench/arena` is the place to begin from, not to copy blindly:

- `world.ts` and `fixture.ts` make a seeded world: tenants, people, places,
  records, and the stream of writes.
- `driver/arena.ts` runs the typists and writers, keeps the truth, injects the
  failures, and writes one results file per run.
- `driver/report.ts` and `driver/medians.ts` turn results into the tables.
- `RESULTS.md` is the round-by-round record.

A new question (sharing, timelines, sync between devices, replication) keeps
the world, the truth-keeping and the reports, and replaces what the typists
do and what a right answer is.
