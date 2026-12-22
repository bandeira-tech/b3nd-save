/**
 * A node over each backend, built the way an operator would: a
 * `SaveClient` of bytes over the store, provisioned. The embedded ones
 * need nothing; a server's is there when its variable names one, and
 * writes only below a name of this run's own, removed by `close`.
 */

// deno-lint-ignore-file no-explicit-any
import { type BindValue, Database } from "@db/sqlite";
import { ensureDir } from "@std/fs/ensure-dir";
import { walk } from "@std/fs/walk";
import { dirname, relative } from "@std/path";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { MongoClient } from "mongodb";
import { mapToBytes, SaveClient } from "../../src/clients/save-client.ts";
import { BYTES_ENTITY } from "../../src/entity.ts";
import type { EntityStore } from "../../src/entity-store.ts";
import { toBytes } from "../../src/payload.ts";
import type { StorePayload } from "../../src/types.ts";
import { MemoryStore } from "../../src/memory/store.ts";
import { SqliteStore } from "../../src/sqlite/store.ts";
import type { SqliteExecutor } from "../../src/sqlite/mod.ts";
import { FsStore } from "../../src/fs/store.ts";
import { LocalStorageStore } from "../../src/localstorage/store.ts";
import { IndexedDBStore } from "../../src/indexeddb/store.ts";
import { PostgresStore } from "../../src/postgres/store.ts";
import { MongoStore } from "../../src/mongo/store.ts";
import { ElasticsearchStore } from "../../src/elasticsearch/store.ts";
import { S3Store } from "../../src/s3/store.ts";
import { IpfsStore } from "../../src/ipfs/store.ts";
import { pgExecutor } from "./pg.ts";

export interface BuiltNode {
  node: SaveClient<StorePayload, StorePayload>;
  /** Every later call of the medium throws; null: it has none. */
  fail: (() => void) | null;
  close: () => Promise<void> | void;
}

const run = `n${Date.now().toString(36)}`;
let built = 0;
const name = () => `${run}_${++built}`;

/** A medium that works until `fail` is called. */
class Medium {
  #failing = false;
  readonly fail = () => void (this.#failing = true);
  check(): void {
    if (this.#failing) throw new Error("the medium is failing");
  }
  /** `on`, each method of which (and of what `also` returns) may fail. */
  over<T extends object>(on: T, also: readonly string[] = []): T {
    return new Proxy(on, {
      get: (target, key) => {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") {
          this.check();
          return value;
        }
        return (...args: unknown[]) => {
          this.check();
          const out = value.apply(target, args);
          return also.includes(String(key)) ? this.over(out) : out;
        };
      },
    });
  }
}

async function over(
  medium: Medium,
  store: EntityStore,
  close: BuiltNode["close"],
): Promise<BuiltNode> {
  await store.provisionEntity(store.entitySupport(BYTES_ENTITY));
  return {
    node: new SaveClient(mapToBytes, BYTES_ENTITY, store),
    fail: medium.fail,
    close,
  };
}

/** `indexedDB`, whose databases refuse transactions once `medium` fails. */
function failingIndexedDB(medium: Medium) {
  return {
    open(name: string, version?: number) {
      const request = indexedDB.open(name, version);
      request.addEventListener("success", () => {
        const db = request.result as any;
        const transaction = db.transaction.bind(db);
        db.transaction = (...args: unknown[]) => {
          medium.check();
          return transaction(...args);
        };
      });
      return request;
    },
  } as any;
}

export function sqliteExecutor(db: Database): SqliteExecutor {
  const query: SqliteExecutor["query"] = (sql, args) => {
    using stmt = db.prepare(sql);
    const bound = (args ?? []) as BindValue[];
    if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql)) {
      const rows = stmt.all(...bound) as Record<string, unknown>[];
      return { rows, rowCount: rows.length };
    }
    stmt.run(...bound);
    return { rows: [], rowCount: db.changes };
  };
  return {
    query,
    transaction(fn) {
      db.exec("BEGIN");
      try {
        const out = fn({
          query,
          transaction: () => {
            throw new Error("nested transactions are not supported");
          },
        });
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

function storage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k: string) => data.get(k) ?? null,
    key: (i: number) => [...data.keys()][i] ?? null,
    removeItem: (k: string) => void data.delete(k),
    setItem: (k: string, v: string) => void data.set(k, v),
  } as Storage;
}

async function ok(res: Response, ...also: number[]): Promise<Response> {
  if (res.ok || also.includes(res.status)) return res;
  throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
}

const EMBEDDED: Record<string, () => Promise<BuiltNode>> = {
  memory: async () => ({
    ...await over(new Medium(), new MemoryStore(), () => {}),
    // Nothing under it that could fail.
    fail: null,
  }),
  sqlite: () => {
    const db = new Database(":memory:");
    const medium = new Medium();
    const executor = medium.over(sqliteExecutor(db));
    return over(medium, new SqliteStore("t", executor), () => db.close());
  },
  localstorage: () => {
    const medium = new Medium();
    return over(
      medium,
      new LocalStorageStore({
        keyPrefix: "t:",
        storage: medium.over(storage()),
      }),
      () => {},
    );
  },
  indexeddb: () => {
    const medium = new Medium();
    return over(
      medium,
      new IndexedDBStore({
        databaseName: name(),
        indexedDB: failingIndexedDB(medium),
        IDBKeyRange,
      }),
      () => {},
    );
  },
  fs: async () => {
    const dir = await Deno.makeTempDir({ prefix: "b3nd_node_" });
    const medium = new Medium();
    const store = new FsStore(
      dir,
      medium.over({
        readFile: async (p) => (await Deno.open(p)).readable,
        writeFile: async (p, content) => {
          await ensureDir(dirname(p));
          await Deno.writeFile(p, content);
        },
        removeFile: (p) => Deno.remove(p),
        exists: (p) => Deno.stat(p).then(() => true, () => false),
        listFiles: async (d) => {
          const out: string[] = [];
          try {
            for await (const e of Deno.readDir(d)) {
              if (e.isFile) out.push(e.name);
            }
          } catch (e) {
            if (!(e instanceof Deno.errors.NotFound)) throw e;
          }
          return out;
        },
        walkFiles: async function* (d) {
          try {
            for await (const e of walk(d, { includeDirs: false })) {
              yield relative(d, e.path);
            }
          } catch (e) {
            if (!/NotFound|No such file/.test(String(e))) throw e;
          }
        },
      }),
    );
    return over(medium, store, () => Deno.remove(dir, { recursive: true }));
  },
};

const SERVED: Record<string, [string, (at: string) => Promise<BuiltNode>]> = {
  postgres: ["POSTGRES_URL", async (at) => {
    const { executor, close } = pgExecutor(at, 10);
    const prefix = name();
    const medium = new Medium();
    const store = new PostgresStore(prefix, medium.over(executor));
    return await over(medium, store, async () => {
      await executor.query(`DROP TABLE IF EXISTS ${prefix}_bytes_data CASCADE`);
      await close();
    });
  }],
  mongo: ["MONGODB_URL", async (at) => {
    const client = new MongoClient(at);
    const db = client.db();
    const prefix = name();
    const medium = new Medium();
    const store = new MongoStore(
      prefix,
      medium.over({
        collection: (n) => {
          const c = db.collection(n);
          return {
            insertOne: (doc) => c.insertOne(doc),
            updateOne: (f, u, o) => c.updateOne(f, u, o),
            findOne: (f) => c.findOne(f) as any,
            findMany: (f, o) => c.find(f, o as any).toArray() as any,
            countDocuments: (f) => c.countDocuments(f),
            deleteOne: (f) => c.deleteOne(f),
            createIndex: async (spec) => void await c.createIndex(spec),
          };
        },
        createCollection: async (n) => void await db.createCollection(n),
        listCollectionNames: async () =>
          (await db.listCollections({}, { nameOnly: true }).toArray())
            .map((i) => i.name),
        ping: async () => (await db.command({ ping: 1 }), true),
      }, ["collection"]),
    );
    return await over(medium, store, async () => {
      for (const { name } of await db.listCollections().toArray()) {
        if (name.startsWith(`${prefix}_`)) await db.collection(name).drop();
      }
      await client.close();
    });
  }],
  elasticsearch: ["ES_ENDPOINT", async (at) => {
    const prefix = name();
    const ask = (method: string, path: string, body?: unknown) =>
      fetch(`${at}/${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const doc = (index: string, id: string) =>
      `${encodeURIComponent(index)}/_doc/${encodeURIComponent(id)}`;
    const medium = new Medium();
    const store = new ElasticsearchStore(
      prefix,
      medium.over({
        index: async (i, id, body) => {
          const at = `${doc(i, id)}?refresh=true`;
          await (await ok(await ask("PUT", at, body))).text();
        },
        get: async (i, id) => {
          const got = await (await ok(await ask("GET", doc(i, id)), 404))
            .json();
          return got.found ? got._source : null;
        },
        search: async (i, body) => {
          const res = await ok(await ask("POST", `${i}/_search`, body), 404);
          const got = await res.json();
          return { hits: res.status === 404 ? [] : got.hits.hits };
        },
        count: async (i, body) => {
          const res = await ok(await ask("POST", `${i}/_count`, body), 404);
          return (await res.json()).count ?? 0;
        },
        delete: async (i, id) => {
          const at = `${doc(i, id)}?refresh=true`;
          await (await ok(await ask("DELETE", at), 404)).text();
        },
        ping: async () => (await fetch(at)).ok,
      }),
    );
    return await over(medium, store, async () => {
      // By name: a cluster may refuse a wildcard deletion.
      const all = await (await ok(await ask("GET", "_cat/indices?format=json")))
        .json() as { index: string }[];
      for (const { index } of all) {
        if (index.startsWith(prefix)) {
          await (await ok(await ask("DELETE", index))).text();
        }
      }
    });
  }],
  s3: ["S3_BUCKET_URL", (at) => {
    const prefix = `${name()}/`;
    const key = (k: string) =>
      `${at}/${k.split("/").map(encodeURIComponent).join("/")}`;
    const plain = (xml: string) =>
      xml.replace(
        /&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi,
        (_, d, h, n) =>
          n
            ? ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as any)[n]
            : String.fromCodePoint(d ? Number(d) : parseInt(h, 16)),
      );
    const list = async (under: string): Promise<string[]> => {
      const out: string[] = [];
      for (let token: string | undefined, more = true; more;) {
        const q = new URLSearchParams({ "list-type": "2", prefix: under });
        if (token) q.set("continuation-token", token);
        const xml = await (await ok(await fetch(`${at}?${q}`))).text();
        for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) {
          out.push(plain(m[1]));
        }
        token = xml.match(/<NextContinuationToken>([^<]*)</)?.[1];
        more = token !== undefined;
      }
      return out;
    };
    const drop = async (k: string) =>
      void await (await ok(await fetch(key(k), { method: "DELETE" }), 404))
        .text();
    const medium = new Medium();
    const store = new S3Store(
      "bucket",
      medium.over({
        putObject: async (k, body, type) => {
          await (await ok(
            await fetch(key(k), {
              method: "PUT",
              headers: { "Content-Type": type },
              body: await toBytes(body) as BodyInit,
            }),
          )).text();
        },
        getObject: async (k) => {
          const res = await ok(await fetch(key(k)), 404);
          if (res.status !== 404) return res.body ?? new Response("").body;
          await res.text();
          return null;
        },
        deleteObject: drop,
        listObjects: list,
        headBucket: async () => (await fetch(at, { method: "HEAD" })).ok,
      }),
      prefix,
    );
    return over(medium, store, async () => {
      await Promise.all((await list(prefix)).map(drop));
    });
  }],
  ipfs: ["IPFS_API_URL", (at) => {
    const ask = async (path: string, body?: FormData) =>
      await fetch(`${at}/api/v0/${path}`, { method: "POST", body });
    const medium = new Medium();
    return over(
      medium,
      new IpfsStore(medium.over({
        add: async (content) => {
          const form = new FormData();
          form.append("file", new Blob([await toBytes(content) as BlobPart]));
          return (await (await ok(await ask("add?pin=false&quiet=true", form)))
            .json()).Hash;
        },
        cat: async (cid) => (await ok(await ask(`cat?arg=${cid}`))).body!,
        pin: async (cid) =>
          void await (await ok(await ask(`pin/add?arg=${cid}`))).text(),
        unpin: async (cid) =>
          void await (await ok(await ask(`pin/rm?arg=${cid}`), 500)).text(),
        listPins: async () =>
          Object.keys(
            (await (await ok(await ask("pin/ls?type=recursive"))).json()).Keys,
          ),
        isOnline: async () => (await ask("id")).ok,
      })),
      () => {},
    );
  }],
};

/** What builds each node that can be built here. */
export function nodeBuilders(): Record<string, () => Promise<BuiltNode>> {
  const out = { ...EMBEDDED };
  for (const [backend, [variable, build]] of Object.entries(SERVED)) {
    const at = Deno.env.get(variable);
    if (at) out[backend] = () => build(at);
  }
  return out;
}

export const servedBackends = Object.keys(SERVED);
