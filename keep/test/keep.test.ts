import { PGlite, type Transaction } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, keep, restore, type Kept, type Sql } from "../keep.ts";
import { wire } from "./wire.ts";

// Nothing in here leaves this computer: Postgres is PGlite, which runs in this process.

// ---- a service with a book

/** What is in the purses and in the safe never changes in all, so a state that was never one of the book's gives itself away. */
const TOTAL = 1_000;
const TABLES = `
  CREATE TABLE IF NOT EXISTS plain (id INTEGER PRIMARY KEY, a TEXT UNIQUE, b REAL, c BLOB, d);
  CREATE INDEX IF NOT EXISTS plain_b ON plain (b);
  CREATE TABLE IF NOT EXISTS loose (x, y TEXT);
  CREATE TABLE IF NOT EXISTS pair (a TEXT, b INTEGER, v, PRIMARY KEY (a, b)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS fold (k TEXT COLLATE NOCASE PRIMARY KEY, v) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS counted (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT);
  CREATE TABLE IF NOT EXISTS named (name TEXT COLLATE NOCASE PRIMARY KEY, other INTEGER, part TEXT, v NUMERIC, UNIQUE (other, part));
  CREATE TABLE IF NOT EXISTS "it's ""odd""" ("from" TEXT, "rowid" INTEGER, "a b" DATETIME);
  CREATE TABLE IF NOT EXISTS purses (id INTEGER PRIMARY KEY, amount INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS safe (id INTEGER PRIMARY KEY CHECK (id = 1), amount INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS own AFTER DELETE ON counted BEGIN INSERT INTO loose VALUES (OLD.id, 'gone'); END;
  INSERT OR IGNORE INTO safe VALUES (1, ${TOTAL});`;

function service(file: string) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; ${TABLES}`);
  return db;
}

const VALUES: SQLInputValue[] = [null, 0, 1, -1, 0.1, -0, 5e-324, 1.7976931348623157e308, Infinity, -Infinity, 1e20, 12.5, 2 ** 53, 7n, 2n ** 53n + 1n, 2n ** 63n - 1n, -(2n ** 63n),
  "", " ", "a", "A", "12", "1.50", "1e3", "a\0b", "\0", "\\x00", "\u2028 \"quoted\" 'it''s' \\ \n\t", "😀 ünï", "null", new Uint8Array(0), new Uint8Array([0, 255, 128, 10]), Buffer.from("text")];

const dice = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/** One transaction of random writes, some of them given up again. What breaks a rule of a table is refused by SQLite, as in any service. */
function scribble(db: DatabaseSync, random: () => number) {
  const int = (n: number) => Math.floor(random() * n), pick = <T>(from: readonly T[]) => from[int(from.length)];
  const run = (sql: string, ...values: SQLInputValue[]) => { try { db.prepare(sql).run(...values); } catch (error) { if (!/constraint/.test((error as Error).message)) throw error; } };
  const any = () => pick(VALUES), word = () => pick(["a", "A", "b", "B", "c", "ä", "Ä", "", "a\0b", "x".repeat(1_200), "1", null]), or = pick(["", "OR REPLACE", "OR IGNORE", "OR FAIL"]), row = int(40);
  const some = "(SELECT rowid FROM loose ORDER BY random() LIMIT 1)";
  const writes = [
    () => run(`INSERT ${or} INTO plain (a, b, c, d) VALUES (?, ?, ?, ?)`, word(), any(), any(), any()),
    () => run(`INSERT ${or} INTO plain (id, a, b, c, d) VALUES (?, ?, ?, ?, ?)`, row, word(), any(), any(), any()),
    () => run("INSERT INTO plain (a, d) VALUES (?, ?) ON CONFLICT (a) DO UPDATE SET d = excluded.d", word(), any()),
    () => run(`UPDATE ${or} plain SET a = ?, c = ? WHERE id = ?`, word(), any(), row),
    () => run(`UPDATE ${or} plain SET id = ? WHERE id = ?`, int(40), row),
    () => run("UPDATE plain SET b = ? WHERE id % 7 = ?", any(), int(7)),
    () => run("DELETE FROM plain WHERE id = ?", row),
    () => run("INSERT INTO loose VALUES (?, ?)", any(), any()),
    () => run("INSERT INTO loose VALUES (CAST(? AS TEXT), CAST(? AS TEXT))", new Uint8Array([97, 255, 0, 98]), new Uint8Array([0xed, 0xa0, 0x80])),
    () => run(`UPDATE loose SET x = ? WHERE rowid = ${some}`, any()),
    () => run(`DELETE FROM loose WHERE rowid = ${some}`),
    () => run(`INSERT ${or} INTO pair VALUES (?, ?, ?)`, word(), pick([1, 2, 3, "x", 1.5]), any()),
    () => run(`UPDATE ${or} pair SET a = ?, v = ? WHERE b = ?`, word(), any(), int(4)),
    () => run("DELETE FROM pair WHERE a IS ?", word()),
    () => run(`INSERT ${or} INTO fold (k, v) VALUES (?, ?)`, word(), any()),
    () => run(`UPDATE ${or} fold SET k = ? WHERE k = ?`, word(), word()),
    () => run("DELETE FROM fold WHERE k = ?", word()),
    () => run("INSERT INTO counted (v) VALUES (?)", word()),
    () => run("DELETE FROM counted WHERE id = (SELECT max(id) FROM counted)"),
    () => run(`INSERT ${or} INTO named VALUES (?, ?, ?, ?)`, word(), int(4), pick(["p", "q", null]), any()),
    () => run(`UPDATE ${or} named SET other = ?, part = ? WHERE name = ?`, int(4), pick(["p", "q"]), word()),
    () => run(`INSERT INTO "it's ""odd""" VALUES (?, ?, ?)`, any(), int(9), any()),
    () => run(`DELETE FROM "it's ""odd""" WHERE "rowid" = ?`, int(9)),
    () => { // money goes from the safe into a purse or back, or a purse is emptied and thrown away
      const amount = int(100) - 50;
      run("INSERT OR IGNORE INTO purses VALUES (?, 0)", row);
      run("UPDATE purses SET amount = amount + ? WHERE id = ?", amount, row);
      run("UPDATE safe SET amount = amount - ?", amount);
      if (random() > 0.3) return;
      run("UPDATE safe SET amount = amount + (SELECT amount FROM purses WHERE id = ?)", row);
      run("DELETE FROM purses WHERE id = ?", row);
    },
  ];
  db.exec(pick(["BEGIN", "BEGIN IMMEDIATE"]));
  for (let i = 1 + int(5); i > 0; i--) pick(writes)();
  if (random() < 0.02) pick([() => run("DELETE FROM plain"), () => run("DELETE FROM pair"), () => run("DELETE FROM loose")])();
  db.exec(random() < 0.1 ? "ROLLBACK" : "COMMIT");
}

/** What a service does to its tables when it gets a new version. */
function alter(db: DatabaseSync, random: () => number, n: number) {
  const changes = [
    `ALTER TABLE plain ADD COLUMN extra_${n} TEXT DEFAULT 'as before'`,
    "VACUUM",
    `CREATE TABLE later_${n} (id INTEGER PRIMARY KEY, v); INSERT INTO later_${n} VALUES (${n}, 'new')`,
    `CREATE INDEX plain_${n} ON plain (d); DROP INDEX plain_b; CREATE INDEX plain_b ON plain (b)`,
    `PRAGMA user_version = ${n}; CREATE TABLE fold_${n} (k TEXT COLLATE NOCASE PRIMARY KEY, v, w INTEGER DEFAULT ${n}) WITHOUT ROWID; INSERT INTO fold_${n} (k, v) SELECT k, v FROM fold; DROP TABLE fold; ALTER TABLE fold_${n} RENAME TO fold; INSERT OR IGNORE INTO fold VALUES ('moved', ${n}, 0)`,
  ];
  db.exec(changes[Math.floor(random() * changes.length)]);
}

// ---- both sides, cell by cell

/** All a file holds: tables, indexes and triggers, every cell to the bit, the numbers of the rows and those given out next. Knows nothing of keep.ts. */
function dump(file: string) {
  const db = new DatabaseSync(file, { readBigInts: true });
  const bits = (value: unknown, type: string) => (type === "real" ? Buffer.from(new Float64Array([value as number]).buffer).toString("hex") : value instanceof Uint8Array ? Buffer.from(value).toString("hex") : `${value}`);
  const all = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).all(...values) as Record<string, any>[];
  const built = all("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE substr(name, 1, 5) != '_keep' AND substr(name, 1, 7) != 'sqlite_' ORDER BY type, name").map((row) => ({ ...row }));
  const rows = Object.fromEntries(built.filter(({ type }) => type === "table").map(({ name }) => {
    const columns = all("SELECT name FROM pragma_table_info(?)", name).map((column) => `"${column.name.replaceAll('"', '""')}"`);
    const own = all("SELECT wr FROM pragma_table_list WHERE name = ?", name)[0].wr ? "''" : columns.includes('"rowid"') ? "_rowid_" : "rowid";
    return [name, all(`SELECT ${own} AS own, ${columns.map((column, i) => `typeof(${column}) AS t${i}, iif(typeof(${column}) = 'text', CAST(${column} AS BLOB), ${column}) AS v${i}`)} FROM "${name.replaceAll('"', '""')}"`)
      .map((row) => `${row.own}: ${columns.map((_, i) => `${row[`t${i}`]} ${bits(row[`v${i}`], row[`t${i}`])}`).join(", ")}`).sort()];
  }));
  const numbers = one(db, "SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_sequence'") ? all("SELECT name, seq FROM sqlite_sequence ORDER BY name").map(({ name, seq }) => `${name} ${seq}`) : [];
  const version = one(db, "PRAGMA user_version")!.user_version;
  db.close();
  return { built, rows, numbers, version };
}
const one = (db: DatabaseSync, sql: string) => db.prepare(sql).get() as Record<string, any> | undefined;

const dir = mkdtempSync(join(tmpdir(), "keep-"));
let files = 0;
const fresh = () => join(dir, `${++files}.sqlite`);
const copy = (from: string, to = fresh()) => { for (const end of ["", "-wal"]) if (existsSync(from + end)) copyFileSync(from + end, to + end); return to; };

/** Brings the book back on an empty disk and compares it with the file. */
async function same(file: string, schema: string, sql: Sql = over(pg)) {
  const again = fresh();
  await restore({ file: again, schema, sql, log: quiet });
  assert.deepEqual(dump(again), dump(file));
  return again;
}

// ---- a Postgres that does as it is told

const pg = process.env.KEEP_LIFE ? undefined! : await PGlite.create();
after(async () => { await pg.close(); rmSync(dir, { recursive: true, force: true }); });
const quiet = () => {};
const STEPS = ["connect", "before", "after", "commit", "committed"] as const;
type Step = (typeof STEPS)[number];

/** `at` hears of every step and can delay it or break off there. After "committed" all is done, and nobody hears of it. */
const over = (pg: PGlite, at: (step: Step, tx?: Transaction) => unknown = quiet): Sql => ({
  async begin(work) {
    await at("connect");
    const result = await pg.transaction(async (tx) => {
      const result = await work(async (text, values = []) => {
        await at("before", tx);
        const { rows } = await tx.query<Record<string, string | null>>(text, values);
        await at("after", tx);
        return rows;
      });
      await at("commit", tx);
      return result;
    });
    await at("committed");
    return result;
  },
  end: async () => {},
});

const breath = () => new Promise<void>((done) => { setImmediate(done); });
const until = async (what: () => unknown, ms = 5_000) => { for (const end = Date.now() + ms; !(await what()); await sleep(2)) assert.ok(Date.now() < end, "took too long"); };
const settled = (kept: Kept) => until(() => { const { waiting, problem } = kept.state(); return !waiting && !problem; });
const money = (schema: string, stamp = "") => `SELECT ((SELECT coalesce(sum(amount), 0) FROM ${schema}."purses${stamp}") + (SELECT amount FROM ${schema}."safe${stamp}"))::int AS sum`;
const asks = async (sql: string) => (await pg.query<Record<string, any>>(sql)).rows;

if (process.env.KEEP_LIFE) await live(JSON.parse(process.env.KEEP_LIFE));

// ---- the tests

test("every kind of value comes back to the bit, and can be read on the other side", async () => {
  const file = fresh(), db = service(file);
  for (const [i, value] of VALUES.entries()) {
    db.prepare("INSERT INTO plain (b, c, d) VALUES (?, ?, ?)").run(value, value, value);
    db.prepare("INSERT INTO loose VALUES (?, ?)").run(value, value);
    db.prepare("INSERT INTO pair VALUES (?, ?, ?)").run(`k${i}`, value ?? 0, value);
    db.prepare("INSERT INTO counted (v) VALUES (?)").run(value);
    db.prepare("INSERT INTO named VALUES (?, ?, ?, ?)").run(`n${i}`, i, value, value);
    db.prepare(`INSERT INTO "it's ""odd""" VALUES (?, ?, ?)`).run(value, 1, value);
  }
  db.exec("DELETE FROM counted WHERE id > 20; DELETE FROM loose WHERE rowid % 3 = 0; PRAGMA user_version = 7; INSERT INTO plain (id, a) VALUES (9007199254740993, 'far'), (-5, 'below')");
  const kept = keep({ file, schema: "values", sql: over(pg), log: quiet });
  assert.equal(await kept.stop(), 0);
  const again = await same(file, "values");

  const [far] = await asks("SELECT id::text, a FROM values.plain WHERE a = 'far'");
  assert.deepEqual(far, { id: "9007199254740993", a: "far" });
  assert.deepEqual(await asks(money("values")), [{ sum: TOTAL }]);
  assert.deepEqual(await asks("SELECT DISTINCT pg_typeof(id)::text i, pg_typeof(a)::text a, pg_typeof(b)::text b, pg_typeof(c)::text c FROM values.plain"), [{ i: "bigint", a: "text", b: "double precision", c: "bytea" }]);

  // A number that was given out and taken back is not given out again.
  const back = new DatabaseSync(again);
  assert.equal(back.prepare("INSERT INTO counted (v) VALUES ('next')").run().lastInsertRowid, db.prepare("INSERT INTO counted (v) VALUES ('next')").run().lastInsertRowid);
  back.close(); db.close();
});

for (const seed of [1, 2]) test(`random writes from another connection and a Postgres that fails at random (${seed})`, { timeout: 30_000 }, async () => {
  const file = fresh(), db = service(file), random = dice(seed), schema = `random_${seed}`, log: string[] = [];
  let fails = 0, good = 0, odds = 0.02;
  const kept = keep({ file, schema, every: 1, log: (text) => log.push(text), sql: over(pg, async (step) => {
    if (random() < 0.3) await (random() < 0.1 ? sleep(2) : breath());
    if (random() < (step === "committed" ? 8 * odds : odds)) { fails++; throw new Error(`gone at ${step}`); }
    if (step === "committed") good++;
  }) });
  for (let i = 0; good < 40 || fails < 14; i++) {
    scribble(db, random);
    if (i % 300 === 299) alter(db, random, i);
    if (i % 4 === 0) await (random() < 0.2 ? sleep(1) : breath());
    if (i % 40 === 0) { // a transaction that stays open for a while: nobody may stand still for it
      db.exec("BEGIN IMMEDIATE; INSERT INTO loose VALUES ('held', 1)");
      await sleep(1);
      db.exec("COMMIT");
    }
    if (i % 20 === 10 && good) assert.equal((await asks(money(schema)))[0].sum, TOTAL, "a state the book was never in");
  }
  odds = 0;
  assert.equal(await kept.stop(), 0);
  await same(file, schema);
  // The notes alone have to be enough: neither counting nor starting over helped out.
  assert.deepEqual(log.filter((text) => !/gone at|Postgres is back|both sides are the same/.test(text)), []);
  db.close();
});

test("a kill between any two steps loses nothing, and after a power cut nothing is mixed", { timeout: 40_000 }, async () => {
  const random = dice(4), hit = new Map<Step, number>(), log: string[] = [];
  let file = fresh(), cuts = 0;
  for (let life = 1; life <= 100; life++) {
    const db = service(file), end = STEPS.at(-1 - (life % 8)); // most lives end at one kind of step, the others anywhere
    let left = end ? 1 + (life % 5) : 1 + ((life * 7) % 53), disk = "", earlier = "";
    // What is on the disk at this very step is all the next life has. Postgres gives up what was not committed.
    const kept = keep({ file, schema: "killed", every: 1, log: (text) => log.push(text), sql: over(pg, async (step) => {
      if (disk) throw new Error("dead");
      if (random() < 0.4) await breath();
      if (life % 4 === 0 && !earlier && random() < 0.05) earlier = copy(file);
      if ((!end || step === end) && !--left) {
        hit.set(step, (hit.get(step) ?? 0) + 1);
        disk = copy(file);
        throw new Error("killed");
      }
      if (step === "committed" && random() < 0.3) throw new Error("nobody heard of it");
    }) });
    while (!disk) { scribble(db, random); await breath(); }
    await kept.stop(0);
    db.close();
    // A power cut can take the last writes along, even some that the other side has already.
    if (earlier) cuts++;
    file = earlier || disk;
    const alone = service(file); // for a while nobody keeps it
    if (life % 10 === 1) alter(alone, random, life);
    for (let i = 0; i < 3; i++) scribble(alone, random);
    alone.close();
  }
  assert.deepEqual([...hit.keys()].sort(), [...STEPS].sort(), "a kill at every kind of step");
  assert.equal(await keep({ file, schema: "killed", sql: over(pg), log: (text) => log.push(text) }).stop(), 0);
  await same(file, "killed");
  assert.ok(!log.join().includes("differ"), "counting had to help out");
  // Only a power cut makes another state of the book, and each one that was set aside is one the book was really in.
  const aside = await asks("SELECT substr(relname::text, 7) AS stamp FROM pg_class WHERE relnamespace = 'killed'::regnamespace AND relname LIKE 'purses_until%' AND relkind = 'r'");
  assert.ok(cuts > 5 && aside.length > 2 && aside.length <= cuts, `${cuts} power cuts, ${aside.length} set aside`);
  for (const { stamp } of aside) assert.equal((await asks(money("killed", stamp)))[0].sum, TOTAL, stamp);
});

test("killed for real, with the real driver, sometimes with the disk lost as well", { timeout: 30_000 }, async () => {
  const own = await PGlite.create(), { url, close } = await wire(own);
  const file = fresh(), random = dice(5);
  for (let life = 1; life <= 12; life++) {
    const child = spawn(process.execPath, ["--no-warnings", import.meta.filename], { env: { ...process.env, NODE_TEST_CONTEXT: "", KEEP_LIFE: JSON.stringify({ file, url, seed: life }) }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const gone = new Promise((done) => child.on("exit", (code, signal) => done(signal ?? code)));
    await Promise.race([new Promise((done) => child.on("message", done)), gone]);
    await sleep(10 + random() * 150);
    child.kill("SIGKILL");
    assert.equal(await gone, "SIGKILL");
    if (life % 5 === 0) for (const end of ["", "-wal", "-shm"]) rmSync(file + end, { force: true });
  }
  const sql = connect(url), log: string[] = [];
  await restore({ file, schema: "lives", sql, log: quiet });
  assert.equal(await keep({ file, schema: "lives", sql, log: (text) => log.push(text) }).stop(), 0);
  assert.ok(!log.join().includes("aside"), log.join("\n"));
  const again = await same(file, "lives", sql), db = new DatabaseSync(again);
  assert.equal(one(db, "SELECT (SELECT total(amount) FROM purses) + (SELECT amount FROM safe) AS sum")!.sum, TOTAL);
  assert.ok(one(db, "SELECT count(*) AS n FROM later")!.n >= 12, "every life left something");
  db.close();
  await sql.end();
  await close();
  await own.close();
});

test("two books never mix: the one on this disk counts, the other one is set aside whole", async () => {
  const schema = "books", log: string[] = [], random = dice(6);
  const start = async (file: string, at?: (step: Step) => unknown) => keep({ file, schema, every: 1, sql: over(pg, at), log: (text) => log.push(text) });
  const aside = async () => (await asks("SELECT relname::text AS name FROM pg_class WHERE relnamespace = 'books'::regnamespace AND relkind = 'r' AND relname LIKE 'purses_until%' ORDER BY 1")).map(({ name }) => name);

  // Another file with rows in it.
  const first = fresh(), a = service(first);
  a.exec("INSERT INTO loose VALUES ('first', 1)");
  await (await start(first)).stop();
  const second = fresh(), b = service(second);
  b.exec("INSERT INTO loose VALUES ('second', 2)");
  let kept = await start(second);
  await settled(kept);
  assert.match(log.join("\n"), /another book was here.*set aside/);
  assert.equal((await aside()).length, 1);
  assert.deepEqual(await asks("SELECT y FROM books.loose"), [{ y: "2" }]);
  const [{ name }] = await asks("SELECT relname::text AS name FROM pg_class WHERE relnamespace = 'books'::regnamespace AND relname LIKE 'loose_until%'");
  assert.deepEqual(await asks(`SELECT y FROM books."${name}"`), [{ y: "1" }]);

  // An older state of the same file. The other side has had more since, and that must not stay there under its name.
  for (const moment of ["before the last start", "between two deliveries", "during a delivery", "after one that nobody heard of"]) {
    let old = "";
    const take = () => { old = copy(second); b.exec("INSERT INTO loose VALUES ('newer', 3); INSERT INTO purses VALUES (NULL, 5)"); };
    if (/^be/.test(moment)) take();
    if (moment !== "between two deliveries") {
      await kept.stop();
      for (let i = 0; i < 20; i++) scribble(b, random);
      kept = await start(second, (step) => {
        if (old || step !== (moment === "during a delivery" ? "after" : "committed")) return;
        take();
        if (step === "committed") throw new Error("nobody heard of it");
      });
    }
    await until(() => old);
    await settled(kept);
    const older = service(old);
    older.exec("INSERT INTO loose VALUES ('older', 4)");
    log.length = 0;
    const back = await start(old);
    await settled(back);
    assert.match(log.join("\n"), /another state of this book was here.*set aside/, moment);
    await same(old, schema);
    // The other one notices and sends nothing any more.
    b.exec("INSERT INTO loose VALUES ('late', 5)");
    await until(() => kept.state().problem === "another service writes here now");
    b.exec("INSERT INTO loose VALUES ('later', 6)");
    await sleep(20);
    await same(old, schema);
    await back.stop();
    await kept.stop();
    // From here on the older one is the book.
    kept = await start(second);
    await settled(kept);
    await same(second, schema);
  }
  assert.equal((await aside()).length, 9);
  await kept.stop();
  a.close(); b.close();
});

test("an empty disk gets the book back, and never starts another one by mistake", async () => {
  const file = fresh(), db = service(file), schema = "back", good = over(pg), log: string[] = [];
  for (let i = 0, random = dice(7); i < 100; i++) scribble(db, random);
  const never: Sql = { begin: () => { throw new Error("nobody asked for this"); }, end: async () => {} };
  assert.equal(await restore({ file, schema, sql: never, log: (text) => log.push(text) }), 0);
  assert.match(log.join(), /the book on this disk counts/);
  assert.equal(await restore({ file: fresh(), schema, sql: good, log: (text) => log.push(text) }), 0);
  assert.match(log.join(), /this is a new book/);
  await keep({ file, schema, sql: good, log: quiet }).stop();

  // No answer at all: an error, and still no book.
  const empty = fresh();
  await assert.rejects(restore({ file: empty, schema, sql: over(pg, () => { throw new Error("no way there"); }), patience: 50, log: quiet }), /could not be brought back: no way there/);
  // Broken off at every step, with tables that a service has made but nothing is in: all or nothing, and the next try has it all.
  service(empty).exec("DELETE FROM safe");
  const breaks = (left: number) => over(pg, () => { if (!--left) throw new Error("gone"); });
  for (let step = 1; !(await restore({ file: empty, schema, sql: breaks(step), patience: 0, log: quiet }).catch(() => 0)); step++) {
    const half = new DatabaseSync(empty);
    assert.equal(one(half, "SELECT (SELECT count(*) FROM plain) + (SELECT count(*) FROM safe) AS n")!.n, 0);
    half.close();
  }
  assert.deepEqual(dump(empty), dump(file));
  const second = fresh();
  assert.ok(await restore({ file: second, schema, sql: breaks(9), patience: 1_000, log: quiet }));
  assert.deepEqual(dump(second), dump(file));

  // What came back is the same book: only what changes from here on is sent, nothing is set aside.
  log.length = 0;
  const back = service(empty);
  back.exec("INSERT INTO loose VALUES ('after', 1)");
  assert.equal(await keep({ file: empty, schema, sql: good, log: (text) => log.push(text) }).stop(), 0);
  assert.deepEqual(log, ["back: both sides are the same now, 1 rows were sent"]);
  await same(empty, schema);

  back.close(); db.close();
});

test("a schema for one season after the other: only the one that goes by the name is brought back", async () => {
  const schema = "seasons", sql = over(pg), log: string[] = [], one = { file: fresh(), schema, name: "season-1", sql, log: quiet }, two = { ...one, file: fresh(), name: "season-2" };
  const first = service(one.file);
  first.exec("INSERT INTO loose VALUES ('first season', 1)");
  await keep(one).stop();
  // The next season starts on a disk without a file of its own, and must not be given the last one's.
  assert.equal(await restore(two), 0);
  const second = service(two.file);
  second.exec("INSERT INTO loose VALUES ('second season', 2)");
  await keep({ ...two, log: (text) => log.push(text) }).stop();
  assert.match(log.join(), /another book was here.*set aside/);
  const again = fresh();
  assert.ok(await restore({ ...two, file: again }));
  assert.deepEqual(dump(again), dump(two.file));
  assert.equal(await restore({ ...one, file: fresh() }), 0);
  first.close(); second.close();
});

test("a book of many deliveries, broken off in the middle", async () => {
  const file = fresh(), db = service(file), schema = "large";
  db.exec("WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 45000) INSERT INTO loose SELECT i, 'row ' || i FROM n");
  let deliveries = 0;
  const kept = keep({ file, schema, every: 1, log: quiet, sql: over(pg, (step) => { if (deliveries) throw new Error("gone"); if (step === "committed") deliveries++; }) });
  await until(() => kept.state().problem);
  assert.ok(kept.state().waiting > 30_000 && kept.state().waiting < 45_000);
  await kept.stop(0);
  // What the other side has is not the book yet, so nobody gets it for the book.
  await assert.rejects(restore({ file: fresh(), schema, sql: over(pg), log: quiet }), /never finished/);
  assert.equal(await keep({ file, schema, sql: over(pg), log: quiet }).stop(20_000), 0);
  await same(file, schema);
  // A few long rows are as much as many short ones.
  db.exec("WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12) INSERT INTO loose SELECT printf('%.*c', 900000, 'x'), i FROM n");
  deliveries = 0;
  assert.equal(await keep({ file, schema, sql: over(pg, (step) => { if (step === "committed") deliveries++; }), log: quiet }).stop(20_000), 0);
  assert.ok(deliveries > 1);
  await same(file, schema);
  db.close();
});

test("new tables and columns appear by themselves, also those that came while nobody was there", async () => {
  const file = fresh(), schema = "shapes", log: string[] = [];
  let db = service(file);
  for (let i = 0, random = dice(8); i < 100; i++) scribble(db, random);
  const start = async () => keep({ file, schema, every: 1, sql: over(pg), log: (text) => log.push(text) });
  let kept = await start();
  await settled(kept);
  db.exec("ALTER TABLE counted ADD COLUMN more REAL DEFAULT 2.5; CREATE TABLE late (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO late VALUES (1, 'x')");
  await until(async () => (await asks("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'shapes' AND column_name = 'more'"))[0].n);
  await settled(kept);
  assert.deepEqual(await asks("SELECT DISTINCT more FROM shapes.counted"), [{ more: 2.5 }]);
  await same(file, schema);
  await kept.stop();
  db.close();

  // Without triggers: a table that was built anew, rows that went with the old one, VACUUM.
  db = service(file);
  db.exec("DROP TABLE late; CREATE TABLE late (id INTEGER PRIMARY KEY, v TEXT, w BLOB); INSERT INTO late VALUES (2, 'y', x'00'); DELETE FROM loose WHERE rowid % 2; VACUUM");
  kept = await start();
  await settled(kept);
  await same(file, schema);
  assert.ok(!log.join().includes("aside"));
  // Another type for a column: the rows it had are set aside.
  db.exec("ALTER TABLE late DROP COLUMN w; ALTER TABLE late ADD COLUMN w INTEGER");
  await until(() => log.some((text) => /late is built differently now/.test(text)));
  await settled(kept);
  await same(file, schema);
  // Somebody empties a table on the other side by hand, or drops one.
  await kept.stop();
  await asks("DELETE FROM shapes.loose");
  await asks("DROP TABLE shapes.plain");
  kept = await start();
  await until(() => log.some((text) => /the two sides differ in loose .*Everything is sent again/.test(text)));
  await settled(kept);
  await kept.stop();
  await same(file, schema);
  db.close();
});

test("the service never waits: Postgres hangs, the notes stay, and stop() gives up in time", async () => {
  const file = fresh(), db = service(file), random = dice(9), schema = "hung";
  let refuses = true;
  const kept = keep({ file, schema, every: 1, log: quiet, sql: { begin: () => { if (refuses) throw new Error("not now"); return new Promise(() => {}); }, end: async () => {} } });
  const start = Date.now(), busy: number[] = [];
  // Trying again leaves the thread to the service. On a busy computer anybody is held up now and then, but not all the time.
  for (let i = 0; i < 6; i++) { const idle = performance.eventLoopUtilization(); await sleep(50); busy.push(performance.eventLoopUtilization(idle).utilization); }
  assert.ok(Math.min(...busy) < 0.4, `the thread was busy for ${busy.map((share) => `${(100 * share).toFixed(0)} %`)} of the time`);
  refuses = false;
  let longest = 0;
  for (let i = 0; i < 300; i++) { const t = performance.now(); scribble(db, random); longest = Math.max(longest, performance.now() - t); if (i % 10 === 0) await sleep(1); }
  const { waiting, since } = kept.state();
  assert.ok(waiting > 20 && since! >= start - 1_000 && since! <= Date.now());
  // Nobody reads while a delivery hangs, so SQLite can empty its log. Otherwise every write would try to, and take longer and longer.
  assert.equal(one(db, "PRAGMA wal_checkpoint(TRUNCATE)")!.busy, 0);
  assert.ok(longest < 1_000, `a write took ${longest} ms`);
  const stopping = Date.now();
  assert.ok(await kept.stop(100) >= 20);
  assert.ok(Date.now() - stopping < 1_000);
  assert.ok(kept.state().waiting >= 20);
  // It is all still there for the next one, which also has what was written just before stop().
  const next = keep({ file, schema, log: quiet, sql: over(pg, () => sleep(1)) });
  await sleep(5);
  scribble(db, random);
  db.exec("INSERT INTO loose VALUES ('last', 1)");
  assert.equal(await next.stop(), 0);
  await same(file, schema);
  db.close();
});

test("a row that never rests is not taken for one that was never sent", async () => {
  const file = fresh(), db = service(file), starts: number[] = [];
  const kept = keep({ file, schema: "restless", every: 1, log: quiet, sql: over(pg, (step) => {
    if (step === "connect") starts.push(Date.now());
    if (step === "before") db.exec("UPDATE safe SET amount = amount");
  }) });
  await until(() => starts.length > 30);
  const { waiting, since } = kept.state();
  assert.equal(waiting, 1);
  assert.ok(since! >= starts.at(-3)! && since! > starts[5], `waits since ${since}, and the deliveries started at ${starts}`);
  await kept.stop();
  db.close();
});

test("the role of setup.sql can do its work and nothing else, and the public API reaches nothing", async () => {
  const own = await PGlite.create();
  await own.exec("CREATE ROLE anon; CREATE ROLE authenticated; CREATE TABLE public.private (v text); INSERT INTO public.private VALUES ('not yours')");
  // Supabase's postgres is no superuser: one that is allowed as much, and no more, runs the file.
  await own.exec("CREATE ROLE boss CREATEROLE; GRANT CREATE ON DATABASE postgres TO boss; SET ROLE boss");
  await own.exec(readFileSync(new URL("../setup.sql", import.meta.url), "utf8").replace("to postgres", "to boss"));
  await own.exec("RESET ROLE");

  const file = fresh(), db = service(file), schema = "unix_perps";
  for (let i = 0, random = dice(10); i < 50; i++) scribble(db, random);
  const sql = over(own, async (step, tx) => { if (step === "before") await tx!.exec("SET LOCAL ROLE unix_keep"); });
  assert.equal(await keep({ file, schema, sql, log: quiet }).stop(), 0);
  await same(file, schema, sql);
  const as = (role: string, text: string) => own.transaction(async (tx) => { await tx.exec(`SET LOCAL ROLE ${role}`); return (await tx.query(text)).rows; });
  await assert.rejects(as("unix_keep", "SELECT * FROM public.private"), /permission denied/);
  await assert.rejects(as("unix_keep", "CREATE TABLE public.mine (v text)"), /permission denied/);
  await assert.rejects(as("unix_keep", "CREATE SCHEMA another"), /permission denied/);
  for (const role of ["anon", "authenticated"]) await assert.rejects(as(role, "SELECT * FROM unix_perps.safe"), /permission denied/);
  // Even if somebody opened the schema by mistake.
  await own.exec("GRANT USAGE ON SCHEMA unix_perps TO anon; GRANT SELECT ON ALL TABLES IN SCHEMA unix_perps TO anon");
  const names = (await own.query<{ name: string }>("SELECT relname::text AS name FROM pg_class WHERE relnamespace = 'unix_perps'::regnamespace AND relkind = 'r'")).rows;
  assert.ok(names.length > 8);
  for (const { name } of names) assert.deepEqual(await as("anon", `SELECT * FROM unix_perps."${name.replaceAll('"', '""')}"`), [], name);
  await own.close();
  db.close();
});

const PERPS = new URL("../../../perps/data/perps.sqlite", import.meta.url).pathname;
test("the real book of the perps", { skip: !existsSync(PERPS) }, async (t) => {
  // The service may be writing to it right now, so a copy is taken until one is whole. Nothing is ever written to the original.
  let file = "";
  for (let tries = 0; !file; tries++) {
    const taken = copy(PERPS), check = new DatabaseSync(taken);
    if (one(check, "PRAGMA integrity_check")!.integrity_check === "ok") file = taken;
    check.close();
    assert.ok(file || tries < 10);
  }
  const plain = copy(file), schema = "perps", sql = over(pg);
  const db = new DatabaseSync(file);
  db.exec("PRAGMA synchronous = NORMAL");
  const start = performance.now();
  const kept = keep({ file, schema, sql, log: (text) => t.diagnostic(text) });
  const blocked = performance.now() - start;
  await settled(kept);
  t.diagnostic(`first copy in ${(performance.now() - start).toFixed(0)} ms, ${blocked.toFixed(0)} ms of it at once`);
  await same(file, schema);

  // What a finished trade writes.
  const trade = (db: DatabaseSync) => {
    const account = one(db, "SELECT id FROM accounts LIMIT 1")!.id;
    const [open, close, balance, vault] = ["INSERT INTO positions (account, market, side, leverage, ceiling, collateral, locked, status, ordered, ordered_index, due) VALUES (?, 'BTC', 'long', 1000, 10, 5000000, 0, 'open', 1, 100000.5, 2)",
      "UPDATE positions SET status = 'done', closed = 3, exit_index = 100001.25, paid = 5100000 WHERE id = ?", "UPDATE accounts SET balance = balance + ? WHERE id = ?", "UPDATE vault SET balance = balance + 1"].map((sql) => db.prepare(sql));
    return () => {
      db.exec("BEGIN IMMEDIATE"); const { lastInsertRowid } = open.run(account); balance.run(-5_000_000, account); db.exec("COMMIT");
      db.exec("BEGIN IMMEDIATE"); close.run(lastInsertRowid); balance.run(5_100_000, account); vault.run(); db.exec("COMMIT");
    };
  };
  const lags: number[] = [], one_ = trade(db);
  for (let i = 0; i < 4; i++) {
    await sleep(130 * i);
    one_();
    const at = performance.now();
    await settled(kept);
    lags.push(performance.now() - at);
  }
  t.diagnostic(`lag ${lags.map((ms) => ms.toFixed(0)).join(", ")} ms`);
  assert.ok(Math.max(...lags) < 3_000);
  await kept.stop();
  await same(file, schema);

  const other = new DatabaseSync(plain);
  other.exec("PRAGMA synchronous = NORMAL");
  const cost = (work: () => void) => { const t = performance.now(); for (let i = 0; i < 500; i++) work(); return ((performance.now() - t) / 500) * 1_000; };
  const [before, now] = [trade(other), trade(db)], runs = Array.from({ length: 5 }, () => [cost(before), cost(now)]);
  const [without, noted] = [0, 1].map((i) => runs.map((run) => run[i]).sort((a, b) => a - b)[2]);
  t.diagnostic(`a trade, two transactions with five writes: ${without.toFixed(1)} µs alone, ${noted.toFixed(1)} µs with the notes`);
  assert.ok(noted - without < 250, "the notes cost a trade more than 0.25 ms");
  other.close(); db.close();
});

// ---- a service to kill

/** What a killed service does: gets its book, writes, keeps. */
async function live({ file, url, seed }: { file: string; url: string; seed: number }): Promise<never> {
  const book = { file, schema: "lives", sql: connect(url), every: 3, log: quiet }, random = dice(seed);
  await restore(book);
  const db = service(file);
  db.exec("CREATE TABLE IF NOT EXISTS later (life INTEGER)");
  db.prepare("INSERT INTO later VALUES (?)").run(seed);
  const kept = keep(book);
  await settled(kept);
  process.send!("alive");
  for (; ;) { scribble(db, random); await sleep(random() * 3); }
}
