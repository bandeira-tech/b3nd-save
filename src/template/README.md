# URI Templates as locators

Status: a spike on one branch. Nothing else in the package imports it, no store
was changed, and it is not exported. It exists to make one idea concrete enough
to decide on.

## The idea

A protocol on b3nd already writes its address space as templates:

```
mutable://app/users/{user}/notes/{id}
```

[RFC 6570](https://www.rfc-editor.org/rfc/rfc6570) defines how such a template
and a set of values become a URI. This module uses the same template and the
same values as a query. Give the values you know; the variables you leave out
are what the query ranges over.

```ts
import { matcher, plan } from "./template.ts";

const p = plan("mutable://app/users/{user}/notes/{id}", { user: "alice" });
// p.prefix  "mutable://app/users/alice/notes/"
// p.upper   "mutable://app/users/alice/notes0"
// p.regex   "^mutable://app/users/alice/notes/([^/]+)$"
// p.names   ["id"]

matcher(p)("mutable://app/users/alice/notes/7"); // { id: "7" }
```

A node that only routes passes such a locator along as it is. A node that stores
turns the plan into what its backend speaks:

```ts
toSql(p, "sqlite"); // uri >= ? AND uri < ? AND substr(…) GLOB ? AND …
toSql(p, "postgres"); // uri COLLATE "C" >= $1 AND uri COLLATE "C" < $2 AND uri ~ $3
toSql(p, "mysql"); // uri >= ? AND uri < ? AND REGEXP_LIKE(uri, ?, 'cn')
toRedis(p); // { lex: { min: "(…/notes/", max: "(…/notes0" }, match: "…/notes/*" }
toGlobLocator(p); // "mutable://app/users/alice/notes/*?fn=ls&format=uris"
```

`{` and `}` cannot appear in a real URI, so a template is never mistaken for
one. The glob grammar the stores serve today uses `*` and `?`, which can.

## A node that takes templates today

`templates(node)` in `./node.ts` wraps any node that answers the glob grammar
and makes it answer template locators too, with the four operations and nothing
else:

```ts
const node = templates(new SaveClient(mapToBytes, BYTES_ENTITY, store));
await node.read(["mutable://app/users/alice/notes/{id}"]); // the URIs that match
await node.read(["mutable://app/users/{user}/notes/1?fn=count"]); // how many
```

It lowers the template onto the glob grammar, reads from the node behind it and
filters the answer with the template's own matcher, so the answer is exact
whatever the store pushed down. Plain locators and `receive` pass through. It
does not page.

`observe` takes a template too: `…/users/alice/logs/{day}.json` is lowered to
the segment pattern `…/users/alice/logs/*`, and each batch is filtered with the
matcher. A template with a `{+var}` is observed by its literal start and a final
`**`. One call takes templates or plain locators, not both.

A template locator passes through the reference stack as it is. With
`templates(…)` as the connection of a `Rig` (`b3nd-core` 0.26) served by
`httpApi` (`b3nd-move`, the protocol branch), `HttpClient.read` on
`…/users/{user}/notes/1` answered the matching URIs, `?fn=count` answered the
number, and a template with two variables in one segment came back as `400`.
Nothing in core, in the transport or in a store changed. That was a scratch
check across repositories, not a test kept here: `b3nd-save` does not depend on
`b3nd-move`.

## What comes from the RFC and what does not

| Part                                                  | Source                           |
| ----------------------------------------------------- | -------------------------------- |
| Template syntax, variable names, what a literal holds | RFC 6570 section 2               |
| Expansion, Levels 1 to 3 (all eight operators)        | RFC 6570 section 3               |
| Level 4: `{var:3}`, `{list*}`, list and map values    | refused with an error            |
| A variable left out means "any value"                 | added here; the RFC only expands |

The tests hold the RFC's own examples: those of section 1.2, and every Level 1
to 3 example of sections 3.2.2 to 3.2.9, 61 of them. An independent review ran
the same sections before those tests existed and found one defect, literal text
beyond ASCII not being percent-encoded; it is fixed.

The addition is kept narrow. Only two forms can be left out:

- `{var}` stands for one or more characters, none of them `/`.
- `{+var}` stands for one or more characters of any kind.

Every other expression is expanded as the RFC says, with missing variables
dropped. So `…/notes/{id}?fn=ls{&limit,cursor}` works as written: `limit` and
`cursor` appear when given and vanish when not.

The rules for what can be left out, each with a test:

- **One per path segment.** `{name}.{ext}` cannot have both left out: `a.tar.gz`
  could be read two ways. Give one a value, or put a `/` between them.
- **One that spans segments.** `{+x}/{+y}` cannot have both left out, for the
  same reason.
- **Each name once.** `{a}/{a}` with `a` left out is refused.
- **Only in the path.** A variable after the `?` must have a value.
- **Never empty.** A value of `""` expands to an empty segment, and a variable
  left out never matches one. Any other `{var}` value read back from a match
  equals what was given to `expand`, whatever it held (`a/b`, `ü`, `100%`).

## The translations

One plan, six targets. "Exact" means the backend alone selects exactly the URIs
the plan names. Otherwise it selects a superset and the node filters the rows
with the plan's regular expression.

| Target                | Prefix                  | The rest                               | Exact                                                                      | Run against              |
| --------------------- | ----------------------- | -------------------------------------- | -------------------------------------------------------------------------- | ------------------------ |
| In memory             | `startsWith`            | the regex                              | always                                                                     | the tests                |
| SQLite                | `uri >= ? AND uri < ?`  | `GLOB` on the tail, and a count of `/` | unless a `{+var}` shares the tail, or the pattern is over the engine's cap | SQLite, in memory        |
| Postgres              | the same, `COLLATE "C"` | `uri ~ $n`                             | always                                                                     | Postgres 14.18           |
| MySQL                 | the same                | `REGEXP_LIKE(uri, ?, 'cn')`            | always, on a `utf8mb4_0900_bin` column                                     | MySQL 8.4.8              |
| Redis                 | `ZRANGEBYLEX` bounds    | none; also a `SCAN MATCH` glob         | one URI, or everything under a prefix                                      | Redis 8.2.2              |
| Today's stores (glob) | the literal prefix      | `*` with `ls`, or `**` with `find`     | no; filter with the matcher                                                | memory and SQLite stores |

Each was checked the same way: 31 URIs chosen to trip a translation (case,
depth, sibling prefixes, `%`, `_`, `*`, `[`, non-ASCII), 16 queries, and for
every query the backend must return what the plan's own regex returns. The
review then ran about 55,000 random plans against SQLite, 18,300 against
Postgres and 8,500 against Redis; what it found is in the next section.

Things worth knowing:

- **The prefix is a range, with an upper bound.** `upper` is the smallest string
  above every string that starts with the prefix, so an index seeks to the
  prefix and stops at its end. The SQLite, Postgres and MySQL tests each read
  the query plan to confirm it.
- **The range needs code point order.** SQLite has it by default in a UTF-8
  database. Postgres needs `COLLATE "C"`, on the clause and on the index. MySQL
  needs the column to be `utf8mb4_0900_bin`.
- **MySQL has two traps, both seen on a real server.** `utf8mb4_bin` pads with
  spaces, so `'a '` equals `'a'` there. And in its regular expressions `$` also
  matches before a final line break, so the clause ends in `\z`. On the default
  collation one of the 16 queries answers wrongly: everything under a prefix
  also returns the same prefix in another case.
- **SQLite has no regex.** The translation uses `GLOB` on the part after the
  prefix, where each variable is "one or more of anything", plus the number of
  `/` that part must contain. With that number fixed the wildcards are left with
  none, which makes it exact. `GLOB` is case-sensitive, unlike `LIKE`.
- **Durable Object SQLite and D1 cap a pattern at 50 bytes.** The pattern here
  covers only the part after the prefix, and `maxPatternBytes` drops it when it
  would not fit; the clause then says it is a superset. Run on D1 through the
  b3nd.org demo node on both sides of the cap: patterns of 43 to 50 bytes were
  taken and exact, longer ones were dropped and filtered, and the answer was
  right each time.
- **Redis cannot say "one segment".** Its range is exact for everything under a
  prefix and a pre-filter for the rest.

## Answering by seeking

`toSql` is one clause: a range under the literal prefix and a pattern for the
rest. That reads every row under the prefix. When the first hole is near the
root, the prefix is most of the store.

`./seek.ts` answers the same plan another way. It asks the store one kind of
question, "the next keys at or after here, below there", and steps through the
tree with it: at a `{var}` it takes the first key, reads off the directory that
key is in, goes in if the template continues there, then asks for the first key
past the whole directory. It reads one key per directory stepped over and the
keys under the last one. The answer is exact and comes out in ascending order,
so `after` and `limit` page through it.

A walk can also be stopped by what it has read and taken up again. Between two
answers it may read many keys, and only the walk knows how far it got, so it
reports a mark before each question (`onMark`): every answer before the mark has
been yielded. A caller that counts keys in its own `keys` function and refuses
when a budget is spent resumes from the last mark (`resume`), losing nothing and
repeating nothing. Each run moves forward, however small the budget. The budget
itself is the caller's; the walk has none.

```ts
import { nodeKeys, seekAll, toSeekSql } from "./seek.ts";

const p = plan("mutable://app/tenants/{tenant}/inbox/{message}");
// Any b3nd node, through read and the listing grammar it already serves:
await seekAll(p, nodeKeys(node), { limit: 50 });
// A table of URIs, with the SQL written for the dialect:
await seekAll(
  p,
  (range) => rows(`SELECT uri FROM t ${toSeekSql(range, "sqlite").tail}`),
);
```

What a store supplies is one function, `OrderedKeys`. `toSeekSql` writes it for
SQLite, Postgres and MySQL, `toSeekRedis` for `ZRANGEBYLEX`, `arrayKeys` for a
sorted array, and `nodeKeys` asks any node through `read`, as a deep listing by
URI from a cursor with a limit. Nothing is added to a store or to the four
operations.

Measured on a made-up tree of 12,480 keys (40 tenants, each with 300 unrelated
keys and 3 agents holding 2 requests), on SQLite:

| template                                                    | answers | one clause reads | seeking reads | statements |
| ----------------------------------------------------------- | ------: | ---------------: | ------------: | ---------: |
| `…/tenants/{tenant}/apps/inbox/agents/{agent}/requests/{r}` |     240 |           12,480 |           480 |        401 |
| the same, ending `/receipt`                                 |     120 |           12,480 |           600 |        641 |
| `…/tenants/t07/apps/inbox/agents/{agent}/requests/{r}`      |       6 |               12 |            12 |         10 |
| `…/tenants/{tenant}/files/{file}/body`                      |  12,000 |           12,480 |        12,040 |     12,081 |

Two things to read off it. Seeking wins when the template picks a little out of
a lot, here 26 times fewer rows. And it does not win when the answer is most of
what is under the prefix: the last row reads as many keys as the clause and
takes twelve thousand statements to do it. Seeking costs a statement per
directory, which is nothing in an embedded database and a round trip in a
networked one. So this module offers both and does not choose: which is cheaper
depends on how much of the prefix matches, and only the caller or the store's
own statistics know that.

## What an independent review found

A reviewer with no part in writing this was asked to break it, with Postgres and
Redis to run against. It confirmed ten defects and raised two suspicions about
MySQL, which the server then confirmed. Postgres and the upper bound held. The
table lists them one finding to a row, so it is longer than ten.

| Found                                                                                                                                             | State                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| SQLite: an empty clause (invalid SQL) with no prefix and a pattern over the cap                                                                   | fixed, with a test                                                                      |
| Redis: "everything" claimed exact and returned an empty member                                                                                    | fixed, run on Redis                                                                     |
| `expand` left literal text beyond ASCII unencoded, against RFC section 3.1                                                                        | fixed, with a test                                                                      |
| A variable named `constructor` or `toString` threw                                                                                                | fixed, with a test                                                                      |
| Literal text the RFC forbids was accepted (controls, noncharacters, half a surrogate)                                                             | fixed, with a test                                                                      |
| Two variables in one segment did not come back as given (`a.tar.gz`)                                                                              | now refused at planning, with a test                                                    |
| A URI ending in `/` was listed, not read, when lowered onto the glob grammar                                                                      | fixed, with a test                                                                      |
| A literal `*` with no variable left reached the store unchecked                                                                                   | fixed, with a test                                                                      |
| MySQL: `$` matches before a final line break; `utf8mb4_bin` pads spaces (both suspected)                                                          | both confirmed on MySQL 8.4.8 and fixed                                                 |
| SQLite: literal U+FFFD, U+FFFE and U+FFFF are one character to `GLOB`                                                                             | gone: the RFC forbids all three in literal text, and that is now enforced               |
| SQLite: text functions stop at U+0000 in a stored URI                                                                                             | a limit, stated in `sql.ts`                                                             |
| SQLite: the range is wrong in a UTF-16 database                                                                                                   | a limit, stated in `sql.ts`                                                             |
| An empty value expands and is never found by ranging                                                                                              | a rule, stated above, with a test                                                       |
| The memory store drops URIs that contain a line break under `**`, which is how every template with more than one segment to range over is lowered | a defect in `src/glob.ts` on `main` (its `.*` lacks the dot-all flag); not touched here |

A second, shorter review then read `node.ts` and those fixes. It confirmed six
more, none of them a wrong answer from `read`:

| Found                                                                              | State                                                   |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `observe` lost URIs with a line break when a `{var}` came before a `{+var}`        | fixed: a deep template is observed by its literal start |
| `observe` threw a plain error for literal text the pattern grammar reads as syntax | fixed: refused as the caller's mistake, with a test     |
| Two `{+var}` left out (`{+x}/{+y}`) did not come back as given                     | now refused at planning, with a test                    |
| A variable only in the query string reached the store and failed obscurely         | fixed, with a test                                      |
| `observe` refused a template with no variable left, which `read` takes             | fixed, with a test                                      |
| A variable in the query string was refused for the wrong reason                    | fixed, with a test                                      |

It also checked all 1,114,112 code points against the RFC's rules for literal
text and ran about 4,000 random templates through `templates(node)` on the
memory and SQLite stores, with no difference from the matcher.

After the first round of fixes the first reviewer's own random tests were run
again with new seeds: 14,239 SQLite queries with no wrong answer, 17,644 round
trips with no wrong value (1,542 came back empty-handed because a value was
empty, as the rule says), and all 75 RFC examples. Its lowering test still
reports URIs dropped by the memory store, every one of them a URI with a line
break in it. Postgres and Redis were not run again at that scale; the
integration tests passed on both after the fixes.

## Beside the glob grammar the stores serve today

`src/url.ts` and `src/glob.ts` already push `?`, `*` and `**` down to SQL `LIKE`
and to Mongo and Elasticsearch regex. A template lowers onto that grammar
(`toGlobLocator`), which is how `templates(node)` and the store tests here run
with no store change. What a template adds on top:

- **Names.** A match gives `{ user: "alice", id: "7" }`, not a position.
- **Queries the glob has no exact form for.** "Every user's note 1" is
  `…/{user}/notes/1`. In the glob, `ls` is shallow (`…/*/notes/1?fn=ls` answers
  nothing) and `find` insists on `**`, so the nearest form is a superset.
- **No clash with real URIs.** `?` is both a wildcard and the start of the query
  string there, and `*` is a legal URI character.
- **One string for writing and reading.** The template that builds a URI on
  `receive` is the one that queries it on `read`.
- **A specification someone else maintains.**

Three queries in the test set do not lower: a literal `*` in the template, and
two with a variable where the scheme and host should be. The second is a real
limit and probably a rule: a rig routes a locator by its scheme and host, so a
template has to spell them out.

## What was run

```
deno test --allow-all src/template/
```

39 tests pass: the RFC's examples, the planning rules, the SQLite translation
against a real database, templates answered end to end by the memory and SQLite
stores as they are on `main`, and `templates(node)`. Three more are skipped
unless told where the servers are:

```
TEMPLATE_PG_URL=postgres://postgres@127.0.0.1:54329/postgres \
TEMPLATE_REDIS_ADDR=127.0.0.1:63799 \
TEMPLATE_MYSQL="mysql --host=127.0.0.1 --port=33069 --user=root" \
  deno test --allow-all src/template/engines.integration.test.ts
```

All three passed on 2026-12-18 against Postgres 14.18, MySQL 8.4.8 and Redis
8.2.2, each started for the purpose. The MySQL test drives the server's own
command line client, so it needs no driver.

The seek walk: 27 tests. It yields what the matcher accepts, in order, for about
3,000 random templates over random trees, with random page sizes, cursors and
limits; it is checked on real SQLite through `toSeekSql` and through a node's
own `read`; and it refuses a source that answers out of order or outside the
stretch it asked for. Walks cut into runs by a budget of 1 to 257 keys, and by
random budgets over random trees, add up to the whole answer. Not run: Postgres,
MySQL and Redis with the seek clauses; their text is asserted, not executed.

## Open, for whoever decides

1. **What travels.** The spike assumes the caller binds what it knows and sends
   the rest as one string (`…/alice/notes/{id}`). Every rig can then route it by
   its literal prefix without knowing what a template is. The alternative is to
   send the template and the values apart.
2. **Whether `?fn=` stays.** A template already says shallow or deep. `fn` would
   only say what to compute over the match: list it, or count it. That is what
   `templates(node)` does.
3. **How strict a match is.** Here `{var}` matches any run without `/`, so a
   stored segment such as `2026-12-18T10:20` matches. A stricter reading would
   match only what expansion can produce.
4. **What an answer carries.** URIs only, with the caller matching again for the
   values, or the values beside each URI.
5. **Paging.** An exact translation pages correctly. A superset filtered
   afterwards can return a short page. That affects SQLite's inexact cases,
   Redis, and the lowering onto today's grammar.
6. **Level 4.** `{id:2}/{id}` (a prefix of a value) is a natural fit for sharded
   keys and is left out.
7. **Where the matcher lives.** `observe` and `status().resources` match
   patterns in `b3nd-core`. If templates are the locator grammar, the matcher
   belongs there and the translations here.
