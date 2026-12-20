/**
 * The shared framework of architecture A: what a team writing custom
 * backends ends up with. Each app is its own Deno HTTP service with its own
 * SQLite database, its own membership table and its own search endpoint:
 *
 *     GET  /api/<app>/search?place=&q=&limit=   (Authorization: Bearer)
 *     POST /api/<app>/put      { place, id, fields, siblings? }
 *     POST /api/<app>/delete   { place, id }
 *     GET  /healthz
 *
 * Two flavours, chosen per process:
 *
 *   - `like` (A1): `LIKE '%q%'` over the stored columns, the whole query
 *     as one substring;
 *   - `fts` (A2): an FTS5 table the app keeps in the same transaction as
 *     every write, each query word a prefix, with the place as a token so
 *     a search reads only that place's postings.
 *
 * Results come in id order, so a page compares with B's URI order.
 */

import { Database } from "@db/sqlite";
import type { Fields } from "../apps/model.ts";
import type { SeedRecord } from "../world.ts";

export interface AppSchema {
  app: string;
  /** Text columns, in the order the app stores them. */
  columns: string[];
  /** A record's fields as the app stores them in those columns. */
  toColumns(fields: Fields): string[];
  /** Tables of the app's own beyond `records` (statuses, links). */
  extraTables?: string[];
  /** Write what sits beside a record (the app's own tables). */
  putExtra?(db: Database, place: string, id: string, body: PutBody): void;
  deleteExtra?(db: Database, place: string, id: string): void;
}

export interface PutBody {
  place: string;
  id: string;
  fields: Fields;
  siblings?: { suffix: string; json: string }[];
}

interface Args {
  flavour: "like" | "fts";
  port: number;
  db: string;
  seed: string;
  members: string;
}

function args(): Args {
  const get = (name: string) => {
    const hit = Deno.args.find((a) => a.startsWith(`--${name}=`));
    if (!hit) throw new Error(`--${name}= is required`);
    return hit.slice(name.length + 3);
  };
  const flavour = get("flavour");
  if (flavour !== "like" && flavour !== "fts") {
    throw new Error("--flavour= is like or fts");
  }
  return {
    flavour,
    port: Number(get("port")),
    db: get("db"),
    seed: get("seed"),
    members: get("members"),
  };
}

/** Words of a query as the FTS flavour asks for them. */
export function queryWords(q: string): string[] {
  return (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 8);
}

/** A place as one FTS token: letters and digits only. */
const placeToken = (place: string) => `p${place.replace(/[^a-z0-9]/gi, "")}`;

export async function serveApp(schema: AppSchema): Promise<void> {
  const a = args();
  const fresh = !(await exists(a.db));
  const db = new Database(a.db);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  const cols = schema.columns;
  const t0 = performance.now();
  if (fresh) {
    db.exec(
      `CREATE TABLE records (place TEXT NOT NULL, id TEXT NOT NULL, ${
        cols.map((c) => `${c} TEXT`).join(", ")
      }, data TEXT NOT NULL, PRIMARY KEY (place, id))`,
    );
    db.exec(
      "CREATE TABLE members (token TEXT NOT NULL, place TEXT NOT NULL, PRIMARY KEY (token, place))",
    );
    if (a.flavour === "fts") {
      db.exec(
        `CREATE VIRTUAL TABLE records_fts USING fts5(place, ${
          cols.join(", ")
        }, tokenize='unicode61 remove_diacritics 2', prefix='1 2 3')`,
      );
    }
    for (const sql of schema.extraTables ?? []) db.exec(sql);
  }

  const upsert = db.prepare(
    `INSERT INTO records (place, id, ${cols.join(", ")}, data) VALUES (?, ?, ${
      cols.map(() => "?").join(", ")
    }, ?) ON CONFLICT (place, id) DO UPDATE SET ${
      cols.map((c) => `${c} = excluded.${c}`).join(", ")
    }, data = excluded.data`,
  );
  const rowidOf = db.prepare(
    "SELECT rowid FROM records WHERE place = ? AND id = ?",
  );
  const remove = db.prepare("DELETE FROM records WHERE place = ? AND id = ?");
  const ftsDelete = a.flavour === "fts"
    ? db.prepare("DELETE FROM records_fts WHERE rowid = ?")
    : null;
  const ftsInsert = a.flavour === "fts"
    ? db.prepare(
      `INSERT INTO records_fts (rowid, place, ${
        cols.join(", ")
      }) VALUES (?, ?, ${cols.map(() => "?").join(", ")})`,
    )
    : null;
  const member = db.prepare(
    "SELECT 1 AS ok FROM members WHERE token = ? AND place = ?",
  );
  const likeSearch = db.prepare(
    `SELECT id, data FROM records WHERE place = ? AND (${
      cols.map((c) => `${c} LIKE ?`).join(" OR ")
    }) ORDER BY id LIMIT ?`,
  );
  const ftsSearch = a.flavour === "fts"
    ? db.prepare(
      `SELECT r.id AS id, r.data AS data FROM records_fts f JOIN records r ON r.rowid = f.rowid WHERE records_fts MATCH ? ORDER BY r.id LIMIT ?`,
    )
    : null;

  const put = (body: PutBody) => {
    const values = schema.toColumns(body.fields);
    upsert.run(
      body.place,
      body.id,
      ...values,
      JSON.stringify(body.fields),
    );
    if (ftsInsert) {
      const { rowid } = rowidOf.get(body.place, body.id) as { rowid: number };
      ftsDelete!.run(rowid);
      ftsInsert.run(rowid, placeToken(body.place), ...values);
    }
    schema.putExtra?.(db, body.place, body.id, body);
  };
  const del = (place: string, id: string) => {
    const had = rowidOf.get(place, id) as { rowid: number } | undefined;
    if (had && ftsDelete) ftsDelete.run(had.rowid);
    remove.run(place, id);
    schema.deleteExtra?.(db, place, id);
  };

  if (fresh) {
    const members = JSON.parse(await Deno.readTextFile(a.members)) as {
      token: string;
      places: string[];
    }[];
    const addMember = db.prepare("INSERT INTO members VALUES (?, ?)");
    const records = (await Deno.readTextFile(a.seed)).split("\n")
      .filter((l) => l.length > 0).map((l) => JSON.parse(l) as SeedRecord);
    db.transaction(() => {
      for (const m of members) {
        for (const p of m.places) addMember.run(m.token, p);
      }
      for (const r of records) put(r);
    })();
  }
  console.log(
    `${schema.app} (${a.flavour}) ready on ${a.port} in ${
      (performance.now() - t0).toFixed(0)
    } ms${fresh ? ", seeded" : ""}`,
  );

  const allowed = (req: Request, place: string) => {
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "");
    return token !== undefined && member.get(token, place) !== undefined;
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const base = `/api/${schema.app}/`;

  Deno.serve(
    { hostname: "127.0.0.1", port: a.port, onListen: () => {} },
    async (req) => {
      const t = performance.now();
      const url = new URL(req.url);
      let res: Response;
      if (url.pathname === "/healthz") res = json(200, { ok: true });
      else if (url.pathname === `${base}search` && req.method === "GET") {
        const place = url.searchParams.get("place") ?? "";
        const q = url.searchParams.get("q") ?? "";
        const limit = Math.min(
          100000,
          Number(url.searchParams.get("limit")) || 20,
        );
        if (!allowed(req, place)) res = json(403, { error: "not a member" });
        else {
          let rows: { id: string; data: string }[];
          if (a.flavour === "like") {
            rows = likeSearch.all(
              place,
              ...cols.map(() => `%${q}%`),
              limit,
            ) as typeof rows;
          } else {
            const words = queryWords(q);
            rows = words.length === 0 ? [] : ftsSearch!.all(
              `place : "${placeToken(place)}" AND {${cols.join(" ")}} : (${
                words.map((w) => `"${w}"*`).join(" AND ")
              })`,
              limit,
            ) as typeof rows;
          }
          res = json(200, {
            app: schema.app,
            place,
            results: rows.map((r) => ({ id: r.id, ...JSON.parse(r.data) })),
          });
        }
      } else if (url.pathname === `${base}put` && req.method === "POST") {
        const body = await req.json() as PutBody;
        if (!allowed(req, body.place)) {
          res = json(403, { error: "not a member" });
        } else {
          db.transaction(() => put(body))();
          res = json(200, { ok: true });
        }
      } else if (url.pathname === `${base}delete` && req.method === "POST") {
        const body = await req.json() as { place: string; id: string };
        if (!allowed(req, body.place)) {
          res = json(403, { error: "not a member" });
        } else {
          db.transaction(() => del(body.place, body.id))();
          res = json(200, { ok: true });
        }
      } else res = json(404, { error: "no such route" });
      res.headers.set(
        "server-timing",
        `app;dur=${(performance.now() - t).toFixed(2)}`,
      );
      return res;
    },
  );
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}
