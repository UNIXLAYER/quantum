import { PGlite } from "@electric-sql/pglite";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { keccak256, stringToHex, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { wire } from "../../keep/test/wire.ts";
import { Store } from "../src/store.ts";

/**
 * The service itself, main.ts, with a second copy of its books in Postgres. That is PGlite on a port of this computer, set
 * up with keep/setup.sql. X Layer never answers in here, which the books do not mind.
 */

const dir = mkdtempSync(join(tmpdir(), "courier-")), data = join(dir, "data"), file = join(data, "courier.sqlite"), contracts = join(dir, "contracts.json");
const children = new Set<ChildProcess>();
after(() => { for (const child of children) child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); });

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (so: () => unknown, what: string) => { for (const end = Date.now() + 15_000; !(await so()); await pause(20)) assert.ok(Date.now() < end, what); };
const freePort = () => new Promise<number>((done) => { const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address() as AddressInfo; server.close(() => done(port)); }); });
const somebody = () => privateKeyToAddress(generatePrivateKey());

async function start(settings: Record<string, string> = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ["--no-warnings", "courier/src/main.ts"], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH, RPC_URL: "http://127.0.0.1:9", COURIER_KEY: generatePrivateKey(), CONTRACTS: contracts, ORIGINS: "http://localhost:3074", DATA_DIR: data, PORT: String(port), ...settings },
  });
  let said = "";
  children.add(child);
  child.stdout.on("data", (chunk) => { said += chunk; });
  const gone = new Promise((done) => child.on("exit", (code, signal) => { children.delete(child); done(signal ?? code); }));
  return {
    says: (words: RegExp) => until(() => words.test(said), `it never said ${words}, only ${said}`),
    activity: async (account: string) => ((await (await fetch(`http://127.0.0.1:${port}/v1/activity?account=${account}`)).json()) as { activity: unknown[] }).activity,
    stop: (signal: NodeJS.Signals = "SIGTERM") => { child.kill(signal); return gone; },
  };
}

/** Writes from another process, so the file can be taken for a moment. */
async function write(work: () => void) {
  for (; ;) try { return work(); } catch (error) { if (!/locked/.test((error as Error).message)) throw error; await pause(5); }
}
const tables = () => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map(({ name }) => String(name)); } finally { db.close(); } };

test("the books outlive the disk, and an empty disk never starts others", { timeout: 60_000 }, async () => {
  writeFileSync(contracts, JSON.stringify({ factory: somebody(), implementation: somebody(), conditions: somebody() }));
  const pg = await PGlite.create();
  await pg.exec(`CREATE ROLE anon; CREATE ROLE authenticated; ${readFileSync(new URL("../../keep/setup.sql", import.meta.url), "utf8")}; SET ROLE unix_keep`);
  let line = await wire(pg);
  const there = async () => (await line.ask("SELECT id, state FROM unix_courier.orders ORDER BY id")).map(({ id, state }) => `${id} ${state}`).join();
  const { url, port } = line, ana = somebody(), created = Math.floor(Date.now() / 1000);
  const id = (name: string) => keccak256(stringToHex(name));
  const order = (name: string) => ({ id: name, digest: id(name), account: ana, note: "Buy HORSE", signed: "{}", kind: 0 as const, nonce: "7", epoch: "0", condition: "0x" as Hex, deadline: created + 600, created, caller: "home", poor: false });

  // Nothing on the disk and nobody to ask: it says so, waits, and starts nothing.
  await line.close();
  const first = await start({ DATABASE_URL: url });
  await first.says(/unix_courier: there is no book on this disk, and Postgres cannot be asked for it: .*ECONNREFUSED.* Nothing starts without it, trying again/);
  await assert.rejects(first.activity(ana), /fetch failed/);
  assert.deepEqual(tables(), []);
  line = await wire(pg, port);
  await first.says(/this is a new book[^]*Courier 0x\w+ on port/);

  // What it writes down is there a moment later.
  const books = new Store(file);
  await write(() => books.addOrder(order("1")));
  await write(() => books.sent({ hash: id("transaction"), nonce: 0, raw: "0x02", request: "1", order: "1", purse: "order", account: ana, caller: "home", created, fresh: false, signed: true, gas: 2n ** 60n + 1n, spent: 10n ** 18n + 1n, note: "Buy HORSE" }));
  await until(async () => (await there()) === "1 sent", "the order did not arrive");

  // Without Postgres it goes on as before, and what happened meanwhile follows.
  await line.close();
  await write(() => books.addOrder(order("2")));
  await first.says(/changes wait on this disk/);
  const activity = await first.activity(ana);
  assert.equal(activity.length, 1);
  line = await wire(pg, port);
  await until(async () => (await there()) === "1 sent,2 waiting", "the second order did not arrive");

  // Stopped right after a change, it sends that first.
  await write(() => books.addOrder(order("3")));
  const [asked, spent] = [Date.now(), books.since(0)];
  assert.equal(await first.stop(), 0);
  assert.ok(Date.now() - asked < 7_000);
  assert.equal(await there(), "1 sent,2 waiting,3 waiting");
  books.close();

  // The disk is gone, and the orders and the budget are not.
  rmSync(data, { recursive: true });
  const second = await start({ DATABASE_URL: url });
  await second.says(/rows brought back[^]*Courier 0x\w+ on port/);
  assert.deepEqual(await second.activity(ana), activity);
  const again = new Store(file);
  assert.deepEqual([again.waitingOrders().map((one) => one.id), again.since(0)], [["2", "3"], spent]);
  again.close();
  assert.equal(await second.stop(), 0);

  // Without DATABASE_URL there is no copy, and it ends like any other program.
  rmSync(data, { recursive: true });
  const third = await start();
  await third.says(/on port/);
  assert.ok(tables().includes("orders") && !tables().includes("_keep"));
  assert.equal(await third.stop(), "SIGTERM");
  await line.close();
  await pg.close();
});
