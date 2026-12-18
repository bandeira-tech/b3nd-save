# URI Templates as locators

Status: a spike on one branch. Nothing in the package imports it, no store was
changed, and it is not exported. It exists to make one idea concrete enough to
decide on.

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

## What comes from the RFC and what does not

| Part                                                  | Source                                         |
| ----------------------------------------------------- | ---------------------------------------------- |
| Template syntax, variable names, what a literal holds | RFC 6570 section 2                             |
| Expansion, Levels 1 to 3 (all eight operators)        | RFC 6570 section 3; its examples are the tests |
| Level 4: `{var:3}`, `{list*}`, list and map values    | refused with an error                          |
| A variable left out means "any value"                 | added here; the RFC only expands               |

The addition is kept narrow. Only two forms can be left out:

- `{var}` stands for one or more characters, none of them `/`.
- `{+var}` stands for one or more characters of any kind.

Every other expression is expanded as the RFC says, with missing variables
dropped. So `…/notes/{id}?fn=ls{&limit,cursor}` works as written: `limit` and
`cursor` appear when given and vanish when not.

Three more rules, each with a test:

- Two variables with nothing between them (`{a}{b}`) cannot both be left out.
- A variable after the `?` must have a value. Only the path is ranged over.
- A `{var}` value read back from a match is percent-decoded, so it equals what
  was given to `expand`, whatever it held (`a/b`, `ü`, `100%`).

## The translations

One plan, six targets. "Exact" means the backend alone selects exactly the URIs
the plan names. Otherwise it selects a superset and the node filters the rows
with the plan's regular expression.

| Target                | Prefix                  | The rest                               | Exact                                 | Run against              |
| --------------------- | ----------------------- | -------------------------------------- | ------------------------------------- | ------------------------ |
| In memory             | `startsWith`            | the regex                              | always                                | the tests                |
| SQLite                | `uri >= ? AND uri < ?`  | `GLOB` on the tail, and a count of `/` | all but "one segment, then any depth" | SQLite, in memory        |
| Postgres              | the same, `COLLATE "C"` | `uri ~ $n`                             | always                                | Postgres 14              |
| MySQL                 | the same                | `REGEXP_LIKE(uri, ?, 'cn')`            | always, on a binary-collated column   | not run; text only       |
| Redis                 | `ZRANGEBYLEX` bounds    | none; also a `SCAN MATCH` glob         | one URI, or everything under a prefix | Redis 8.2                |
| Today's stores (glob) | the literal prefix      | `*` with `ls`, or `**` with `find`     | no; filter with the matcher           | memory and SQLite stores |

Each was checked the same way: 31 URIs chosen to trip a translation (case,
depth, sibling prefixes, `%`, `_`, `*`, `[`, non-ASCII), 15 queries, and for
every query the backend must return what the plan's own regex returns.

Things worth knowing:

- **The prefix is a range, with an upper bound.** `upper` is the smallest string
  above every string that starts with the prefix, so an index seeks to the
  prefix and stops at its end. The SQLite test reads the query plan to confirm
  it (`SEARCH … (uri>? AND uri<?)`), and the Postgres test does the same.
- **The range needs code point order.** SQLite has it by default. Postgres needs
  `COLLATE "C"`, on the clause and on the index. MySQL needs the column itself
  to be `utf8mb4_bin`.
- **SQLite has no regex.** The translation uses `GLOB` on the part after the
  prefix, where each variable is "one or more of anything", plus the number of
  `/` that part must contain. With that number fixed the wildcards are left with
  none, which makes it exact. `GLOB` is case-sensitive, unlike `LIKE`.
- **Durable Object SQLite caps a pattern at 50 bytes.** The pattern here covers
  only the part after the prefix, and `maxPatternBytes` drops it when it would
  not fit; the clause then says it is a superset.
- **Redis cannot say "one segment".** Its range is exact for everything under a
  prefix and a pre-filter for the rest.

## Beside the glob grammar the stores serve today

`src/url.ts` and `src/glob.ts` already push `?`, `*` and `**` down to SQL `LIKE`
and to Mongo and Elasticsearch regex. A template lowers onto that grammar
(`toGlobLocator`), which is how the two store tests here run with no store
change. What a template adds on top:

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

24 tests pass: the RFC's examples for Levels 1 to 3, the planning rules, the
SQLite translation against a real database, and templates answered end to end by
the memory and SQLite stores as they are on `main`. The Postgres and Redis tests
are skipped unless told where the servers are:

```
TEMPLATE_PG_URL=postgres://postgres@127.0.0.1:54329/postgres \
TEMPLATE_REDIS_ADDR=127.0.0.1:63799 \
  deno test --allow-all src/template/engines.integration.test.ts
```

Both passed on 2026-12-18 against Postgres 14.18 and Redis 8.2.2 started for the
purpose. MySQL was not installed; its clause is checked as text only.

## Open, for whoever decides

1. **What travels.** The spike assumes the caller binds what it knows and sends
   the rest as one string (`…/alice/notes/{id}`). Every rig can then route it by
   its literal prefix without knowing what a template is. The alternative is to
   send the template and the values apart.
2. **Whether `?fn=` stays.** A template already says shallow or deep. `fn` would
   only say what to compute over the match: list it, or count it.
3. **How strict a match is.** Here `{var}` matches any run without `/`, so a
   stored segment such as `2026-12-18T10:20` matches. A stricter reading would
   match only what expansion can produce.
4. **What an answer carries.** URIs only, with the caller matching again for the
   values, or the values beside each URI.
5. **Paging.** An exact translation pages correctly. A superset filtered
   afterwards can return a short page. That affects SQLite's one inexact case,
   Redis, and the lowering onto today's grammar.
6. **Level 4.** `{id:2}/{id}` (a prefix of a value) is a natural fit for sharded
   keys and is left out.
7. **Where the matcher lives.** `observe` and `status().resources` match
   patterns in `b3nd-core`. If templates are the locator grammar, the matcher
   belongs there and the translations here.
