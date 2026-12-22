# What an app may count on from any node

An app keeps its URIs, its payloads and its workflows when it changes backend.
For that to be true the node behind them must behave the same, and "the same"
has to be something that can be checked. `nodeConformance` checks it from where
the app stands: through `receive`, `read` and `observe`, and nothing below.

```ts
import {
  type NodeClause,
  nodeConformance,
  unmet,
} from "@bandeira-tech/b3nd-save/node/conformance";

// What this app's protocol relies on, said once.
const NEEDS: NodeClause[] = [
  "point.write",
  "point.delete",
  "batch.order",
  "list.moving",
  "fail.list",
];

const report = await nodeConformance({
  node, // any node: over a store, a rig, a client of a node elsewhere
  root: "store://check/", // everything is written below this
  pack: (bytes) => bytes,
  unpack: (payload) => payload as Uint8Array,
  stepMs: 3000,
  fail: null, // or what makes the medium fail, to check the `fail.*` clauses
}, NEEDS);

const lacks = unmet(report, NEEDS); // the reasons not to deploy on this one
```

It reports and does not judge. A backend is free not to hold a clause; an app is
free not to need it. Run it against a scratch node: it leaves what it wrote, and
the `fail.*` clauses leave the node of no further use.

**It never reads what `receive` returns.** A node promises nothing there about
settlement, so each write is confirmed by reading it, for up to `stepMs`. A node
that settles late holds the clause.

## Profiles

A blank is held. Every other cell is pinned in `conformance.test.ts`, except
those marked _by the machine_ or _by timing_, which can go either way.

| clause            | sqlite, localstorage | memory | postgres, mongo, s3, ipfs, indexeddb | elasticsearch     | fs             |
| ----------------- | -------------------- | ------ | ------------------------------------ | ----------------- | -------------- |
| `batch.whole`     |                      |        | no: by timing                        | no: by timing     | no: by timing  |
| `address.long`    |                      |        |                                      | no: 512-byte ids  | by the machine |
| `list.long`       |                      |        |                                      | no: 256 character |                |
| `address.nested`  |                      |        |                                      |                   | no             |
| `address.case`    |                      |        |                                      |                   | by the machine |
| `address.unicode` |                      |        |                                      |                   | by the machine |
| `fail.*`          |                      | n/a    |                                      |                   |                |

The other clauses of `NODE_CLAUSES` are held by all ten.

What the rows mean for a protocol:

- **`batch.whole`**: do not rely on a reader seeing a whole batch or none of it.
  Write what makes the rest visible last, in a `receive` of its own, or have the
  reader check that the parts belong together.
- **`address.nested`**: give a record that has records below it a name of its
  own (`orders/7/order`, not `orders/7`), and the protocol runs on a filesystem.
- **`address.case`, `address.unicode`**: names that differ only in case, or only
  in how a letter is composed, are one file on some machines. Use generated ids,
  or fold names before they become URIs.
- **`address.long`, `list.long`**: keep a URI's path under 256 characters.

## Following pages

With `limit=`, the last row of a listing is its cursor slot,
`[locator, { next
}]`: know it by having asked for a page, not by what it holds.
`next: null` says there is no more. A `next` that is not null says only that
there may be: when the last page is exactly full, some backends name a page that
turns out empty. Follow it to the end, or show "more" once the next page has a
row.

## Not checked

That two writers on one URI cannot lose an update (no node offers a precondition
today), that a record outlives the process, speed, and access.

## Print them

    deno run -A tests/node-profile.ts [backend …]

A server's backend is there when its variable is set: `POSTGRES_URL`,
`MONGODB_URL`, `ES_ENDPOINT`, `S3_BUCKET_URL`, `IPFS_API_URL`.
