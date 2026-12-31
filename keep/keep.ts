import { isUtf8 } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import postgres from "postgres";

/**
 * Keeps the SQLite file of a service in Postgres as well, and brings it back when
 * the disk is empty.
 *
 *   const book = { file: "data/courier.sqlite", schema: "unix_courier", sql: connect(url) };
 *   await restore(book);          // before the service opens its file
 *   const store = new Store(book.file);
 *   const kept = keep(book);      // after it, in the same process
 *   …
 *   await kept.stop();
 *
 * The service goes on working from its file and never waits for Postgres. Triggers
 * note which rows change, in the same transaction as the change, and a loop
 * carries those rows over. One delivery is one moment of the file in one
 * transaction, so the other side is a state the book was really in, a moment ago.
 * While Postgres is away the notes wait.
 *
 * Both sides know which book it is and the mark of the last delivery, a new one
 * each time. An older copy of the file, another file and a second service are
 * told apart by that, so two books never mix: whatever else is found there is set
 * aside under another name, never written over and never deleted.
 */

/** What is needed of a Postgres client. Values go in as text and come back as text. */
export type Query = (text: string, values?: (string | null)[]) => Promise<Record<string, string | null>[]>;
export type Sql = {
  /** Everything `work` does counts together or not at all. */
  begin<T>(work: (query: Query) => Promise<T>): Promise<T>;
  end(): Promise<void>;
};

export type Book = {
  file: string;
  /** Where it goes on the other side. One schema holds one book. */
  schema: string;
  /** For a schema that sees one book after the other, such as one for every season: a book with another name is not brought back. */
  name?: string;
  sql: Sql;
  /** All tables of the file if left out, also those that come later. */
  tables?: readonly string[];
  log?: (text: string) => void;
};

/**
 * A connection to Supabase, directly or through its pooler. With Supabase's own
 * certificate in `ca` the server has to prove who it is.
 */
export function connect(url: string, ca?: string): Sql {
  // The error of URL itself would carry the password into the log.
  if (!URL.canParse(url)) throw new Error("The address of the database is not a URL");
  const here = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
  const client = postgres(url, {
    ssl: here ? false : ca ? { ca } : "require",
    // The pooler gives every transaction another connection and does not take one query on top of the other.
    prepare: false, max_pipeline: 1, fetch_types: false,
    max: 1, idle_timeout: 60, connect_timeout: 10, queue_timeout: 30, query_timeout: 30, backoff: 1,
    onnotice: false, connection: { application_name: "keep" },
  });
  const TEXT = 25; // a query that says what its values are goes over in one round trip instead of two
  return {
    begin: (work) => client.begin((tx) => work(async (text, values = []) => [...await tx.unsafe(text, values.map((value) => tx.typed(value, TEXT)))])) as ReturnType<typeof work>,
    end: () => client.end({ timeout: 5 }),
  };
}

// ------------------------------------------------------------------ the file

/** Rises when the notes or the tables on the other side are built differently, so that everything is sent again. */
const FORMAT = 1;
/**
 * Rows in one delivery, and the most if they come faster than that. Reading a thousand takes the thread about six
 * milliseconds. Whatever changes in a moment fits in, so a delivery is whole nearly always.
 */
const DELIVERY = 2_000;
const MOST = 10_000;
/** Characters in one delivery, for rows that are long. */
const LENGTH = 8_000_000;
/** Rows and characters in one statement. */
const BATCH = 1_000;
const BATCH_LENGTH = 1_000_000;
/** How often the rows of both sides are counted, next to every start and every outage. */
const COUNT_EVERY = 24 * 3_600_000;

type Kind = "bigint" | "double precision" | "bytea" | "text";
type Column = { name: string; kind: Kind };
type Table = {
  name: string;
  /** What builds it, and its indexes and triggers. */
  sql: string;
  extras: string[];
  columns: Column[];
  /** The key of a table WITHOUT ROWID. Empty for all others: SQLite numbers their rows. */
  key: string[];
};
type Value = null | bigint | number | string | Uint8Array;
/** What a cell holds, to the bit. Text comes as its bytes: node:sqlite ends it at the first NUL. */
type Cell = null | bigint | number | Uint8Array | { text: Buffer };

const q = (name: string) => `"${name.replaceAll('"', '""')}"`;
const open = (file: string) => new DatabaseSync(file, { readBigInts: true, returnArrays: true, enableForeignKeyConstraints: false, timeout: 5_000 });
const all = (db: DatabaseSync, sql: string, ...values: SQLInputValue[]) => db.prepare(sql).all(...values) as unknown as Value[][];
const one = (db: DatabaseSync, sql: string, ...values: SQLInputValue[]) => db.prepare(sql).get(...values) as unknown as Value[] | undefined;

/** What went wrong, in one line. A line that could not be opened at any of its addresses comes without words. */
const why = (error: unknown) => ((error as Error).message || (error as { code?: string }).code || `${error}`).split("\n")[0];

/** Everything `work` writes counts together or not at all. */
function atomic<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** The type that holds what a column declared like this normally holds, by SQLite's own rules. */
const kindOf = (declared: string): Kind =>
  /INT/i.test(declared) ? "bigint" : /CHAR|CLOB|TEXT/i.test(declared) ? "text" : /BLOB/i.test(declared) ? "bytea" : /REAL|FLOA|DOUB/i.test(declared) ? "double precision" : "text";

/** Names that are taken in every table here or there. */
const TAKEN = ["_row", "_odd", "_n", "_since", "tableoid", "xmin", "cmin", "xmax", "cmax", "ctid"];

const among = (only?: readonly string[]) => {
  const names = only && new Set(only.map((name) => name.toLowerCase()));
  return ({ name }: { name: string }) => !names || names.has(name.toLowerCase());
};

function tablesOf(db: DatabaseSync, only?: readonly string[]): Table[] {
  const found = all(db, "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND substr(name, 1, 7) != 'sqlite_' AND name != '_keep' AND substr(name, 1, 6) != '_keep_' ORDER BY name") as [string, bigint][];
  return found.map(([name, withoutRowid]) => ({ name, withoutRowid })).filter(among(only)).map(({ name, withoutRowid }) => {
    const info = all(db, "SELECT name, type, pk FROM pragma_table_info(?)", name) as [string, string, bigint][];
    // Postgres cuts names at 63 bytes, and a table set aside gets 25 more.
    const wrong = Buffer.byteLength(name) > 38 ? name : info.find(([column]) => Buffer.byteLength(column) > 63 || TAKEN.includes(column.toLowerCase()))?.[0];
    if (wrong) throw new Error(`The name ${wrong} cannot be used on the other side`);
    return {
      name,
      sql: one(db, "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?", name)![0] as string,
      extras: all(db, "SELECT sql FROM sqlite_schema WHERE type IN ('index', 'trigger') AND lower(tbl_name) = lower(?) AND sql IS NOT NULL AND substr(name, 1, 6) != '_keep_' ORDER BY type, rowid", name).map(([sql]) => sql as string),
      columns: info.map(([column, declared]) => ({ name: column, kind: kindOf(declared) })),
      key: withoutRowid ? info.filter(([, , place]) => place).sort((a, b) => Number(a[2] - b[2])).map(([column]) => column) : [],
    };
  });
}

/** SQLite's own number of a row goes by three names, and a column can take any of them. */
const rowidOf = ({ name, columns }: Table) => {
  const free = ["rowid", "_rowid_", "oid"].find((word) => !columns.some((column) => column.name.toLowerCase() === word));
  if (!free) throw new Error(`The rows of ${name} cannot be told apart`);
  return free;
};
const notesOf = ({ name }: Table) => q(`_keep_${name}`);
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/** Notes every row of a table, as if all had just changed. */
const noteAll = (table: Table) => {
  const key = table.key.length ? table.key.map(q) : [rowidOf(table)];
  return `INSERT INTO ${notesOf(table)} SELECT ${key}, random(), ${NOW} FROM ${q(table.name)} WHERE true ON CONFLICT (${table.key.length ? key : "_row"}) DO UPDATE SET _n = random()`;
};

/**
 * A table for notes and the triggers that write them. A row has one note however
 * often it changes. `_n` is drawn anew each time, which shows whether it changed
 * again while it was on its way.
 *
 * SQLite does not drop a column that a trigger looks at. A service that gives up a
 * column of a unique index drops `_keep_before_insert_<table>` and
 * `_keep_before_update_<table>` first. They come back by themselves.
 */
function arm(db: DatabaseSync, table: Table) {
  const { name, key } = table;
  const notes = notesOf(table), on = q(name);
  const names = key.length ? key.map(q) : ["_row"], own = key.length ? names : [rowidOf(table)];
  const again = `ON CONFLICT (${names}) DO UPDATE SET _n = random();`;
  const note = (row: "NEW" | "OLD") => `INSERT INTO ${notes} VALUES (${own.map((column) => `${row}.${column}`)}, random(), ${NOW}) ${again}`;
  const trigger = (what: string, when: string, body: string) => db.exec(`CREATE TRIGGER ${q(`_keep_${what}_${name}`)} ${when} BEGIN ${body} END`);

  db.exec(key.length ? `CREATE TABLE ${notes} (${names}, _n INTEGER NOT NULL, _since INTEGER NOT NULL, PRIMARY KEY (${names}))` : `CREATE TABLE ${notes} (_row INTEGER PRIMARY KEY, _n INTEGER NOT NULL, _since INTEGER NOT NULL)`);
  trigger("insert", `AFTER INSERT ON ${on}`, note("NEW"));
  trigger("delete", `AFTER DELETE ON ${on}`, note("OLD"));
  trigger("update", `AFTER UPDATE ON ${on}`, note("NEW"));
  trigger("move", `AFTER UPDATE ON ${on} WHEN ${key.length ? "true" : `OLD.${own} != NEW.${own}`}`, note("OLD"));

  // REPLACE deletes the rows that are in the way of a new one, and no trigger hears of it. They are noted before it comes.
  const parts = all(db, `SELECT l.name, l.origin, x.name, x.coll FROM pragma_index_list(?) l, pragma_index_xinfo(l.name) x WHERE l."unique" AND x.key ORDER BY l.seq, x.seqno`, name) as [string, string, string | null, string][];
  const unique = [...Map.groupBy(parts, ([index]) => index).values()]
    // An index over an expression has no column to look at. What REPLACE deletes because of one is found by counting.
    .filter((index) => index.every(([, , column]) => column !== null))
    // A row with the very same key has the note of the new one.
    .filter((index) => !key.length || index.some(([, origin, , collation]) => origin !== "pk" || collation !== "BINARY"));
  if (!unique.length) return;
  const inTheWay = unique.map((index) => `INSERT INTO ${notes} SELECT ${own}, random(), ${NOW} FROM ${on} WHERE ${index.map(([, , column, collation]) => `${q(column!)} = NEW.${q(column!)} COLLATE ${q(collation)}`).join(" AND ")} ${again}`).join(" ");
  trigger("before_insert", `BEFORE INSERT ON ${on}`, inTheWay);
  trigger("before_update", `BEFORE UPDATE OF ${[...new Set(unique.flat().map(([, , column]) => q(column!)))]} ON ${on}`, inTheWay);
}

/** Another number means that a table was built, changed or dropped, or that VACUUM numbered the rows anew. */
const versionOf = (db: DatabaseSync) => one(db, "PRAGMA schema_version")![0] as bigint;
/** What the notes were made for. */
const builtFor = (db: DatabaseSync, tables: readonly Table[]) => `${FORMAT} ${versionOf(db)} ${tables.map(({ name }) => name).join(" ")}`;

/**
 * `marks` are those the other side may have: that of the last delivery known to
 * have arrived, and those of later ones nobody heard back from. `everything` means
 * that every row still has its note, so nothing on the other side is relied on.
 */
type Meta = { book: string; marks: string[]; built: string; everything: boolean };
const metaOf = (db: DatabaseSync): Meta | null => {
  if (!one(db, "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_keep'")) return null;
  const row = one(db, "SELECT book, marks, built, everything FROM _keep") as [string, string, string, bigint] | undefined;
  return row ? { book: row[0], marks: JSON.parse(row[1]), built: row[2], everything: row[3] === 1n } : null;
};

/** Builds the notes from nothing. Part of a transaction. */
function rebuild(db: DatabaseSync, tables: readonly Table[], from?: { book: string; mark: string }) {
  const { book, marks } = from ? { book: from.book, marks: [from.mark] } : metaOf(db) ?? { book: randomUUID(), marks: [] };
  for (const type of ["trigger", "table"]) {
    for (const [name] of all(db, "SELECT name FROM sqlite_schema WHERE type = ? AND substr(name, 1, 6) = '_keep_'", type)) db.exec(`DROP ${type} ${q(name as string)}`);
  }
  db.exec("CREATE TABLE IF NOT EXISTS _keep (one INTEGER PRIMARY KEY CHECK (one = 1), book TEXT NOT NULL, marks TEXT NOT NULL, built TEXT NOT NULL, everything INTEGER NOT NULL)");
  for (const table of tables) {
    arm(db, table);
    if (!from) db.exec(noteAll(table));
  }
  db.prepare("INSERT INTO _keep VALUES (1, ?, ?, ?, ?) ON CONFLICT (one) DO UPDATE SET book = excluded.book, marks = excluded.marks, built = excluded.built, everything = excluded.everything")
    .run(book, JSON.stringify(marks), builtFor(db, tables), from ? 0 : 1);
}

// ------------------------------------------------------------------ cells

const bytes = (value: Uint8Array) => Buffer.from(value.buffer, value.byteOffset, value.byteLength);
/** SQL for some cells: first which of them are blobs, then what is in them. */
const cellsSql = (from: string, names: readonly string[]) => {
  const at = names.map((name) => `${from}.${name}`);
  return `${at.map((cell) => `iif(typeof(${cell}) = 'blob', 'b', '-')`).join(" || ")}, ${at.map((cell) => `iif(typeof(${cell}) = 'text', CAST(${cell} AS BLOB), ${cell})`)}`;
};
const cellsOf = (blobs: Value, values: Value[]): Cell[] => values.map((value, i) => (value instanceof Uint8Array && (blobs as string)[i] !== "b" ? { text: bytes(value) } : value as Cell));

const clean = (text: Buffer) => isUtf8(text) && !text.includes(0);
const realText = (value: number) => (Object.is(value, -0) ? "-0" : `${value}`);

/**
 * A cell as its column on the other side takes it. SQLite lets any column hold
 * anything, and text hold a NUL, which Postgres does not. What does not fit goes
 * into the column `_odd` exactly, and into its own as well as it can.
 */
function written(cell: Cell, kind: Kind): { plain: string | null; odd?: [type: string, text: string] } {
  if (cell === null) return { plain: null };
  if (typeof cell === "bigint" || typeof cell === "number") {
    const [text, home] = typeof cell === "bigint" ? [`${cell}`, "bigint"] : [realText(cell), "double precision"];
    return kind === home ? { plain: text } : { plain: kind === "text" ? text : null, odd: [home === "bigint" ? "integer" : "real", text] };
  }
  if (cell instanceof Uint8Array) {
    const hex = bytes(cell).toString("hex");
    return kind === "bytea" ? { plain: `\\x${hex}` } : { plain: null, odd: ["blob", hex] };
  }
  if (kind === "text" && clean(cell.text)) return { plain: cell.text.toString() };
  return { plain: kind === "text" ? cell.text.toString().replaceAll("\0", "␀") : null, odd: ["text", cell.text.toString("hex")] };
}

/** The way back. Bytes that stand for text are marked as such. */
function read(plain: string | null, kind: Kind, odd?: [type: string, text: string]): SQLInputValue | { text: Buffer } {
  if (!odd && plain === null) return null;
  const [type, text] = odd ?? [{ bigint: "integer", "double precision": "real", bytea: "blob", text: "string" }[kind], plain!];
  return type === "integer" ? BigInt(text) : type === "real" ? Number(text) : type === "blob" ? Buffer.from(text, "hex") : type === "text" ? { text: Buffer.from(text, "hex") } : text;
}

/** What a row of a table WITHOUT ROWID is called on the other side. Equal keys have equal names. */
function nameOf(key: readonly Cell[]): string {
  const name = `[${key.map((cell) => {
    if (cell === null || typeof cell === "bigint") return `${cell}`;
    if (typeof cell === "number") return Number.isInteger(cell) ? `${BigInt(cell)}` : `${cell}`;
    if (cell instanceof Uint8Array) return `x'${bytes(cell).toString("hex")}'`;
    return clean(cell.text) ? JSON.stringify(cell.text.toString()) : `t'${cell.text.toString("hex")}'`;
  }).join(",")}]`;
  return name.length > 1_000 ? createHash("sha256").update(name).digest("hex") : name;
}

// ------------------------------------------------------------------ the other side

const rowKind = ({ key }: Pick<Table, "key">) => (key.length ? "text" : "bigint");
/** The columns of a table on the other side. */
const columnsOf = (table: Table): Column[] => [{ name: "_row", kind: rowKind(table) }, ...table.columns, { name: "_odd", kind: "text" }];
const exists = async (query: Query, schema: string, name: string) => (await query("SELECT to_regclass($1::text)::text AS name", [`${q(schema)}.${q(name)}`]))[0].name !== null;

/** The rows of one table in order, about four million characters at a time. */
async function* pages(query: Query, schema: string, table: Pick<Table, "name" | "key">, columns: string) {
  for (let after: string | null = null, most = 1_000; ;) {
    const rows: Record<string, string | null>[] = await query(`SELECT _row::text AS name${columns} FROM ${q(schema)}.${q(table.name)} WHERE $1::text IS NULL OR _row > $1::text::${rowKind(table)} ORDER BY _row LIMIT ${most}`, [after]);
    if (rows.length) yield rows;
    if (rows.length < most) return;
    after = rows.at(-1)!.name;
    const length = rows.reduce((sum, row) => Object.values(row).reduce((sum, cell) => sum + (cell?.length ?? 0), sum), 1);
    most = Math.max(100, Math.min(20_000, Math.round((most * 4_000_000) / length)));
  }
}

/** The notes do not cover what is missing on the other side. */
class NotEnough extends Error {}
/** Another service has taken this one's place there. */
class Replaced extends Error {}

type Changes = { table: Table; rows: Record<string, string>[]; gone: string[] };
/** What goes out at once: the file at one moment, as far as it has changed. */
type Cargo = {
  moment: number;
  changes: Changes[];
  /** The notes behind the changes, each as its rowid and its `_n`. */
  notes: Map<Table, Value[]>;
  /** Whether that is everything there was. */
  whole: boolean;
  everything: boolean;
  /** What a file holds besides its rows: the version its service gave it, and the numbers it has given out. */
  extra: string;
  /** How many rows each table has, if they are to be compared. */
  counts: bigint[] | null;
  /** What every row is called, if some may have gone without a note. */
  names: Map<Table, Set<string>> | null;
};

/** Changes that go over in one statement, since every statement is a round trip. */
class Parcel {
  private readonly parts: string[] = [];
  private readonly values: string[] = [];
  private readonly schema: string;
  size = 0;
  constructor(schema: string) { this.schema = schema; }

  /** Stands for a value in the text of the statement. */
  value(text: string) { this.size += text.length; return `$${this.values.push(text)}::text`; }

  put(table: Table, rows: Record<string, string>[]) {
    const columns = columnsOf(table);
    this.parts.push(`INSERT INTO ${q(this.schema)}.${q(table.name)} AS t (${columns.map(({ name }) => q(name))}) SELECT * FROM json_to_recordset(${this.value(JSON.stringify(rows))}::json) AS r(${columns.map(({ kind }, i) => `c${i} ${kind}`)})
      ON CONFLICT (_row) DO UPDATE SET ${columns.slice(1).map(({ name }) => `${q(name)} = excluded.${q(name)}`)} WHERE t.* IS DISTINCT FROM excluded.*`);
  }

  remove(table: Table, names: string[]) {
    this.parts.push(`DELETE FROM ${q(this.schema)}.${q(table.name)} WHERE _row IN (SELECT value::${rowKind(table)} FROM json_array_elements_text(${this.value(JSON.stringify(names))}::json))`);
  }

  send(query: Query, statement = "SELECT 1 AS sent") {
    return query(`${this.parts.length ? `WITH ${this.parts.map((part, i) => `p${i} AS (${part})`)} ` : ""}${statement}`, this.values);
  }
}

class Keeper {
  private readonly db: DatabaseSync;
  private readonly schema: string;
  private readonly name: string | null;
  private readonly sql: Sql;
  private readonly only?: readonly string[];
  private readonly log: (text: string) => void;
  private readonly every: number;
  private readonly loop: Promise<void>;

  private tables: Table[] = [];
  private version = 0n;
  private book = "";
  private marks: string[] = [];
  /** Whether the other side was as it should be a moment ago. If not, it is looked at first. */
  private sure = false;
  private delivered = false;
  private most = DELIVERY;
  private countAt = 0;
  private recounted = false;
  /** Rows sent before both sides were the same for the first time. */
  private start: number | null = 0;
  private problem: string | null = null;
  private wake = () => {};
  private ending = 0;
  private end?: Promise<number>;
  private last?: { waiting: number; since: number | null };

  constructor({ file, schema, name, sql, tables, log = console.log, every = 500 }: Book & { every?: number }) {
    this.schema = schema; this.name = name ?? null; this.sql = sql; this.only = tables; this.every = every;
    this.log = (text) => log(`${schema}: ${text}`);
    if (!existsSync(file)) throw new Error(`There is no ${file} to keep`);
    this.db = open(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
    atomic(this.db, () => this.survey());
    // From here on this thread waits for no lock: whoever holds it may need the thread to let go of it.
    this.db.exec("PRAGMA busy_timeout = 0");
    this.loop = this.run();
  }

  /** How many rows wait to be sent, since when in milliseconds, and what keeps them, if anything does. */
  state(): { waiting: number; since: number | null; problem: string | null } {
    if (this.last) return { ...this.last, problem: this.problem };
    const [waiting, since] = this.tables.length ? one(this.db, `SELECT count(*), min(_since) FROM (${this.tables.map((table) => `SELECT _since FROM ${notesOf(table)}`).join(" UNION ALL ")})`) as [bigint, bigint | null] : [0n, null];
    return { waiting: Number(waiting), since: since === null ? null : Number(since), problem: this.problem };
  }

  /** Sends what is left, for as long as `within` allows. Returns how many rows still wait then: they are sent after the next start. */
  stop(within = 5_000): Promise<number> { return this.end ??= this.finish(within); }

  private async finish(within: number) {
    this.ending = Date.now() + within;
    this.wake();
    let timer: NodeJS.Timeout;
    await Promise.race([this.loop, new Promise<void>((done) => { timer = setTimeout(done, within); })]);
    clearTimeout(timer!);
    const { waiting, since } = this.state();
    this.last = { waiting, since };
    this.db.close();
    return waiting;
  }

  /** Nothing that goes wrong in here reaches the service. */
  private async run() {
    for (let fails = 0; ;) {
      const final = this.ending > 0; // whatever the service has written is there by now
      try {
        await this.pass();
        if (this.problem) this.log("Postgres is back and has everything");
        this.problem = null;
        fails = 0;
      } catch (error) {
        if (this.last) return;
        const text = why(error);
        if (error instanceof Replaced) {
          this.problem = text;
          return this.log(`${text}, so this one sends nothing any more`);
        }
        if (!this.problem) this.log(`changes wait on this disk: ${text}`);
        this.problem = text;
        this.sure = false;
        this.countAt = 0;
        fails++;
      }
      if (this.ending && (Date.now() >= this.ending || (final && !this.problem))) return;
      const pause = this.ending ? (this.problem ? 100 : 0) : this.every * Math.min(20, 2 ** fails);
      await new Promise<void>((done) => { const timer = setTimeout(done, pause); timer.unref(); this.wake = () => { clearTimeout(timer); done(); }; });
      this.wake = () => {};
    }
  }

  private async pass() {
    for (; ;) {
      if (versionOf(this.db) !== this.version) await this.turn(() => atomic(this.db, () => this.survey()));
      try {
        if (!(await this.deliver())) return;
      } catch (error) {
        if (!(error instanceof NotEnough)) throw error;
        await this.turn(() => atomic(this.db, () => {
          for (const table of this.tables) this.db.exec(noteAll(table));
          this.db.exec("UPDATE _keep SET everything = 1");
        }));
      }
    }
  }

  /** Looks at how the file is built. If that has changed, all notes are made anew and everything is sent. */
  private survey() {
    this.tables = tablesOf(this.db, this.only);
    const missing = this.only?.find((name) => !this.tables.some(among([name])));
    if (missing) throw new Error(`There is no table ${missing} to keep`);
    if (metaOf(this.db)?.built !== builtFor(this.db, this.tables)) rebuild(this.db, this.tables);
    ({ book: this.book, marks: this.marks } = metaOf(this.db)!);
    this.version = versionOf(this.db);
    this.sure = false;
  }

  /** Does `work` in one go, once nobody else is writing. */
  private async turn<T>(work: () => T): Promise<T> {
    for (let tries = 1; ; tries++) {
      try {
        return work();
      } catch (error) {
        if (((error as { errcode?: number }).errcode ?? 0) % 256 !== 5 || tries > 1_000) throw error;
        await sleep(5);
      }
    }
  }

  private waiting = () => this.tables.reduce((sum, table) => sum + Number(one(this.db, `SELECT count(*) FROM ${notesOf(table)}`)![0]), 0);

  /** Carries over what has changed. Returns whether there is more. */
  private async deliver(): Promise<boolean> {
    const { db, schema } = this;
    const counting = Date.now() >= this.countAt;
    if (this.sure && !counting && !this.waiting()) return false;

    // The mark is written in the same transaction that reads what goes out under it. So a file that knows a mark has all
    // that went out with it, whatever became of the file since. And nobody reads while it is on its way: SQLite could not
    // empty its log for as long, and every write of the service would get slower.
    const mark = randomUUID();
    const cargo = await this.turn(() => atomic(db, () => {
      db.prepare("UPDATE _keep SET marks = ?").run(JSON.stringify([...this.marks, mark]));
      return versionOf(db) === this.version ? this.load(counting) : null;
    }));
    if (!cargo) return true;

    let sending = false, wrong: string[] | undefined;
    try {
      await this.sql.begin(async (query) => {
        const known = await this.meet(query, mark, cargo.everything);
        if (!this.sure) await this.shape(query);
        if (known && cargo.names) await this.sweep(query, cargo.names);
        sending = true;
        let parcel = new Parcel(schema);
        for (const { table, rows, gone } of cargo.changes) {
          if (rows.length) parcel.put(table, rows);
          if (gone.length) parcel.remove(table, gone);
          if (parcel.size < BATCH_LENGTH) continue;
          await parcel.send(query);
          parcel = new Parcel(schema);
        }
        await parcel.send(query, `UPDATE ${q(schema)}._keep SET mark = ${parcel.value(mark)}, whole = ${parcel.value(`${cargo.whole}`)}::boolean, extra = ${parcel.value(cargo.extra)}, saved = now()`);
        if (cargo.counts) wrong = await this.compare(query, cargo.counts);
        this.marks = [...this.marks, mark]; // from here on it may arrive without us hearing of it
      });
    } catch (error) {
      if (sending) this.most = Math.max(BATCH, this.most >> 1); // it may have been too much at once
      throw error;
    }

    await this.turn(() => atomic(db, () => {
      for (const [table, notes] of cargo.notes) {
        const forget = db.prepare(`DELETE FROM ${notesOf(table)} WHERE rowid = ? AND _n = ?`), later = db.prepare(`UPDATE ${notesOf(table)} SET _since = ? WHERE rowid = ?`);
        for (let i = 0; i < notes.length; i += 2) if (!forget.run(notes[i], notes[i + 1]).changes) later.run(cargo.moment, notes[i]); // it changed again since
      }
      db.prepare("UPDATE _keep SET marks = ?, everything = 0").run(JSON.stringify([mark]));
    }));
    this.marks = [mark];
    this.sure = this.delivered = true;
    this.most = cargo.whole ? Math.max(this.most, DELIVERY) : Math.min(this.most * 2, MOST);
    if (this.start !== null) {
      for (const notes of cargo.notes.values()) this.start += notes.length / 2;
      if (cargo.whole) { this.log(`both sides are the same now, ${this.start.toLocaleString("en-US")} rows were sent`); this.start = null; }
    }
    if (wrong) await this.compared(wrong);
    return !cargo.whole;
  }

  /** Reads what goes out. Part of a transaction. */
  private load(counting: boolean): Cargo {
    const { db, tables } = this;
    const { everything } = metaOf(db)!;
    const changes: Changes[] = [], notes: Cargo["notes"] = new Map();
    let read = 0, size = 0;
    for (const table of tables) {
      if (read >= this.most || size >= LENGTH) break;
      const { key, columns } = table, own = key.map(q), mine: Value[] = [];
      notes.set(table, mine);
      // To a key that takes "A" for "a" both are the same row. A note means one of the two.
      const same = key.length ? own.map((column) => `t.${column} = k.${column} AND t.${column} = k.${column} COLLATE BINARY`).join(" AND ") : `t.${rowidOf(table)} = k._row`;
      const statement = db.prepare(`SELECT k.rowid, k._n, t.${key.length ? own[0] : rowidOf(table)} IS NOT NULL, ${cellsSql("k", key.length ? own : ["_row"])}, ${cellsSql("t", columns.map(({ name }) => q(name)))}
        FROM ${notesOf(table)} k LEFT JOIN ${q(table.name)} t ON ${same} LIMIT ${this.most - read}`);
      const first = 4 + (key.length || 1); // where the cells of the row itself start
      let batch: Changes = { table, rows: [], gone: [] }, length = 0;
      for (const row of statement.iterate() as unknown as Iterable<Value[]>) {
        mine.push(row[0], row[1]);
        read++;
        const name = key.length ? nameOf(cellsOf(row[3], row.slice(4, first))) : `${row[0]}`;
        length += name.length;
        if (!row[2]) batch.gone.push(name);
        else {
          const out: Record<string, string> = { c0: name }, odd: Record<string, [string, string]> = {};
          cellsOf(row[first], row.slice(first + 1)).forEach((cell, i) => {
            const value = written(cell, columns[i].kind);
            if (value.plain !== null) { out[`c${i + 1}`] = value.plain; length += value.plain.length; }
            if (value.odd) { odd[columns[i].name] = value.odd; length += value.odd[1].length; }
          });
          if (Object.keys(odd).length) out[`c${columns.length + 1}`] = JSON.stringify(odd);
          batch.rows.push(out);
        }
        if (batch.rows.length + batch.gone.length < BATCH && length < BATCH_LENGTH) continue;
        changes.push(batch);
        batch = { table, rows: [], gone: [] };
        size += length;
        length = 0;
        if (size >= LENGTH) break;
      }
      if (batch.rows.length || batch.gone.length) changes.push(batch);
      size += length;
    }
    const whole = read === this.waiting();
    const given = one(db, "SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_sequence'") ? all(db, "SELECT name, CAST(seq AS TEXT) FROM sqlite_sequence") : [];
    return {
      moment: Date.now(), changes, notes, whole, everything,
      extra: JSON.stringify({ version: `${one(db, "PRAGMA user_version")![0]}`, numbers: Object.fromEntries(given) }),
      counts: whole && counting ? tables.map(({ name }) => one(db, `SELECT count(*) FROM ${q(name)}`)![0] as bigint) : null,
      // Only a book that was there before can have rows left over from then.
      names: everything && this.marks.length ? new Map(tables.map((table) => [table, this.names(table)])) : null,
    };
  }

  private names(table: Table): Set<string> {
    const own = table.key.length ? table.key.map(q) : [rowidOf(table)], names = new Set<string>();
    for (const row of this.db.prepare(`SELECT ${cellsSql("t", own)} FROM ${q(table.name)} t`).iterate() as unknown as Iterable<Value[]>) names.add(table.key.length ? nameOf(cellsOf(row[0], row.slice(1))) : `${row[1]}`);
    return names;
  }

  /** Finds this book on the other side, or makes room for it. Whatever is there instead keeps all it has, under another name. */
  private async meet(query: Query, mark: string, everything: boolean): Promise<boolean> {
    const at = `${q(this.schema)}._keep`;
    // Whoever writes there next waits until this delivery is over.
    const there = this.sure || (await exists(query, this.schema, "_keep")) ? (await query(`SELECT book, mark, tables FROM ${at} FOR UPDATE`))[0] : undefined;
    if (there?.book === this.book && this.marks.includes(there.mark!)) {
      this.marks = [there.mark!];
      return true;
    }
    if (there && this.delivered) throw new Replaced("another service writes here now");
    if (!everything) throw new NotEnough("everything has to be sent again");

    if (!(await query("SELECT 1 AS yes FROM pg_namespace WHERE nspname = $1::text", [this.schema])).length) await query(`CREATE SCHEMA ${q(this.schema)}`);
    const names = [...JSON.parse(there?.tables ?? "[]") as Table[], ...this.tables].map(({ name }) => name);
    const stamp = await this.aside(query, [...new Set([...names, "_keep"])]);
    if (stamp) this.log(`${there?.book === this.book ? "another state of this book" : "another book"} was here. It is set aside: its tables end in ${stamp} now, and the book on this disk takes the place`);
    await query(`CREATE TABLE ${at} (one boolean PRIMARY KEY DEFAULT true CHECK (one), book text NOT NULL, mark text NOT NULL, whole boolean NOT NULL, saved timestamptz NOT NULL DEFAULT now(), name text, extra text NOT NULL DEFAULT '{}', tables text NOT NULL DEFAULT '[]')`);
    await query(`ALTER TABLE ${at} ENABLE ROW LEVEL SECURITY`);
    await query(`INSERT INTO ${at} (book, mark, whole) VALUES ($1::text, $2::text, false)`, [this.book, mark]);
    this.marks = [];
    this.sure = false;
    return false;
  }

  private async aside(query: Query, names: string[]): Promise<string | null> {
    const stamp = `_until_${new Date().toISOString().replace(/[-:.Z]/g, "").replace("T", "_")}`;
    let any = false;
    for (const name of names) {
      if (!(await exists(query, this.schema, name))) continue;
      await query(`ALTER TABLE ${q(this.schema)}.${q(name)} RENAME TO ${q(name + stamp)}`);
      any = true;
    }
    return any ? stamp : null;
  }

  /** Gives every table a counterpart with all its columns. Nobody reaches it through Supabase's API: row level security is on and lets nobody in. */
  private async shape(query: Query) {
    const there = new Map<string, Map<string, string>>();
    for (const { t, c, kind } of await query("SELECT r.relname::text AS t, a.attname::text AS c, format_type(a.atttypid, a.atttypmod) AS kind FROM pg_class r JOIN pg_namespace n ON n.oid = r.relnamespace JOIN pg_attribute a ON a.attrelid = r.oid WHERE n.nspname = $1::text AND r.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped", [this.schema])) {
      if (!there.has(t!)) there.set(t!, new Map());
      there.get(t!)!.set(c!, kind!);
    }
    for (const table of this.tables) {
      const at = `${q(this.schema)}.${q(table.name)}`, wanted = columnsOf(table);
      let has = there.get(table.name);
      if (has && wanted.some(({ name, kind }) => has!.has(name) && has!.get(name) !== kind)) {
        this.log(`${table.name} is built differently now. Its old rows are set aside in a table that ends in ${await this.aside(query, [table.name])}`);
        has = undefined;
      }
      if (has) for (const { name, kind } of wanted) { if (!has.has(name)) await query(`ALTER TABLE ${at} ADD COLUMN ${q(name)} ${kind}`); }
      else {
        await query(`CREATE TABLE ${at} (${wanted.map(({ name, kind }) => `${q(name)} ${kind}${name === "_row" ? `${kind === "text" ? ' COLLATE "C"' : ""} PRIMARY KEY` : ""}`)})`);
        await query(`ALTER TABLE ${at} ENABLE ROW LEVEL SECURITY`);
      }
    }
    await query(`UPDATE ${q(this.schema)}._keep SET tables = $1::text, name = $2::text`, [JSON.stringify(this.tables), this.name]);
  }

  /** Takes away on the other side what is no longer here. Rows that went while nobody took notes are found like this. */
  private async sweep(query: Query, here: Map<Table, Set<string>>) {
    for (const [table, names] of here) {
      for await (const rows of pages(query, this.schema, table, "")) {
        const gone = rows.map(({ name }) => name!).filter((name) => !names.has(name)), parcel = new Parcel(this.schema);
        if (!gone.length) continue;
        parcel.remove(table, gone);
        await parcel.send(query);
      }
    }
  }

  /** Tables that do not have as many rows on the other side. */
  private async compare(query: Query, here: bigint[]): Promise<string[]> {
    if (!here.length) return [];
    const [there] = await query(`SELECT ${this.tables.map(({ name }, i) => `(SELECT count(*) FROM ${q(this.schema)}.${q(name)})::text AS c${i}`)}`);
    return this.tables.flatMap(({ name }, i) => (`${here[i]}` === there[`c${i}`] ? [] : `${name} (${here[i]} here, ${there[`c${i}`]} there)`));
  }

  /** Both sides differ only if somebody changed the other one by hand. Everything is sent again then, once. */
  private async compared(wrong: string[]) {
    this.countAt = Date.now() + COUNT_EVERY;
    if (!wrong.length) { this.recounted = false; return; }
    this.log(`the two sides differ in ${wrong.join(", ")}${this.recounted ? "" : ". Everything is sent again"}`);
    if (this.recounted) return;
    this.recounted = true;
    this.countAt = 0;
    await this.turn(() => atomic(this.db, () => rebuild(this.db, this.tables)));
  }
}

/** Keeps the file in Postgres from now on. It has to exist, and the service that writes to it runs in this process. */
export const keep = (book: Book & { every?: number }): Keeper => new Keeper(book);
export type Kept = Keeper;

// ------------------------------------------------------------------ the way back

/** Whether the file has a book in it. One that was emptied on purpose still counts: it was kept. */
function holdsABook(file: string, only?: readonly string[]): boolean {
  if (!existsSync(file)) return false;
  const db = open(file);
  try {
    return metaOf(db) !== null || tablesOf(db, only).some(({ name }) => one(db, `SELECT 1 FROM ${q(name)} LIMIT 1`));
  } finally { db.close(); }
}

/** What no second try would change. */
class Refusal extends Error {}

/**
 * Brings the book back when this disk has none. Comes before the service opens
 * its file. A file with rows in it counts, and nothing is asked then. An empty
 * disk needs an answer: a service that went on without its book would start
 * another. So this asks until there is one, or for `patience` milliseconds, and
 * then fails.
 *
 * Returns how many rows came back.
 */
export async function restore({ file, schema, name, sql, tables: only, log = console.log, patience = Infinity }: Book & { patience?: number }): Promise<number> {
  if (holdsABook(file, only)) { log(`${schema}: the book on this disk counts`); return 0; }
  mkdirSync(dirname(file), { recursive: true });
  for (let start = Date.now(), said = 0; ;) {
    const db = open(file);
    try {
      db.exec("BEGIN IMMEDIATE");
      const rows = await sql.begin((query) => bringBack(query, db, schema, name, only));
      db.exec("COMMIT");
      log(`${schema}: ${rows === null ? "nothing to bring back, this is a new book" : `${rows.toLocaleString("en-US")} rows brought back`}`);
      return rows ?? 0;
    } catch (error) {
      if (error instanceof Refusal || Date.now() - start >= patience) throw new Error(`${schema}: the book could not be brought back: ${why(error)}`, { cause: error });
      if (Date.now() - said >= 60_000) { said = Date.now(); log(`${schema}: there is no book on this disk, and Postgres cannot be asked for it: ${why(error)}. Nothing starts without it, trying again`); }
    } finally {
      db.close(); // what was not finished is gone with it
    }
    await sleep(Math.min(2_000, patience / 4));
  }
}

async function bringBack(query: Query, db: DatabaseSync, schema: string, name?: string, only?: readonly string[]): Promise<number | null> {
  await query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"); // one moment of the other side as well
  const there = (await exists(query, schema, "_keep")) ? (await query(`SELECT book, mark, whole::text AS whole, name, extra, tables FROM ${q(schema)}._keep`))[0] : undefined;
  if (!there || (name && there.name && there.name !== name)) return null;
  if (there.whole !== "true") throw new Refusal(`its copy was never finished. If that is good enough, set whole to true in ${schema}._keep`);
  const tables = (JSON.parse(there.tables!) as Table[]).filter(among(only));
  const { version, numbers } = JSON.parse(there.extra!) as { version: string; numbers: Record<string, string> };

  let count = 0;
  for (const table of tables) {
    // Built the way it was when these rows were written. The service brings it up to date, as it does with any older file.
    db.exec(`DROP TABLE IF EXISTS ${q(table.name)}`);
    db.exec(table.sql);
    const { columns, key } = table;
    const names = [...(key.length ? [] : [rowidOf(table)]), ...columns.map(({ name }) => q(name))];
    const inserts = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
    const asText = columns.map(({ name, kind }, i) => `, ${kind === "bytea" ? `encode(${q(name)}, 'hex')` : `${q(name)}::text`} AS c${i}`).join("");
    for await (const rows of pages(query, schema, table, `${asText}, _odd AS odd`)) {
      for (const row of rows) {
        const odd: Record<string, [string, string]> = row.odd ? JSON.parse(row.odd) : {};
        const cells = columns.map(({ name, kind }, i) => read(row[`c${i}`], kind, odd[name]));
        if (!key.length) cells.unshift(BigInt(row.name!));
        const isText = (cell: (typeof cells)[number]) => cell !== null && typeof cell === "object" && "text" in cell;
        const holes = cells.map((cell) => (isText(cell) ? "CAST(? AS TEXT)" : "?")).join(", ");
        if (!inserts.has(holes)) inserts.set(holes, db.prepare(`INSERT INTO ${q(table.name)} (${names}) VALUES (${holes})`));
        inserts.get(holes)!.run(...cells.map((cell) => (isText(cell) ? (cell as { text: Buffer }).text : cell as SQLInputValue)));
      }
      count += rows.length;
    }
  }
  for (const { extras } of tables) for (const sql of extras) db.exec(sql);
  // Numbers that were given out once are not given out again, even if their rows are gone.
  for (const [name, number] of Object.entries(numbers)) {
    if (!tables.some((table) => table.name === name)) continue;
    if (!db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = ?").run(BigInt(number), name).changes) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(name, BigInt(number));
  }
  db.exec(`PRAGMA user_version = ${Number(version)}`);
  rebuild(db, tablesOf(db, only), { book: there.book!, mark: there.mark! });
  return count;
}
