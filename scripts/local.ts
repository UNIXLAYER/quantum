// Everything on this computer: a copy of X Layer with the quantum contracts on
// it, the courier, the market feed, a season of Quantum Perps and the site.
// Nothing here reaches the real network except to read it. Prices are live.
//
//   npm run local               then open http://localhost:3070
//   npm run local -- --apart    a second one beside it at http://localhost:3074, for the browser tests. It keeps nothing
//
// The copy starts over every time, so an account made in the browser is empty
// again after a restart, and the season begins anew. Its address stays the same.
// The ordinary paper accounts of the first one stay.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { getAddress, isAddress, parseEther } from "viem";
import { Courier, Refusal } from "../courier/src/courier.ts";
import { serve, watchOrders } from "../courier/src/server.ts";
import { Store } from "../courier/src/store.ts";
import { fillFeed } from "./feed.ts";
import { copyLimits, deployQuantum, localCourier, openSeason, startFork, vouch } from "./fork.ts";

const { values: { apart } } = parseArgs({ options: { apart: { type: "boolean" } } });
const PORTS = apart ? { copy: 8596, courier: 3073, site: 3074, feed: 3075, perps: 3076 } : { copy: 8595, courier: 3071, site: 3070, feed: 3069, perps: 3072 };
const SITE = apart ? "../../web-quantum" : "../../web", PAPER = "../../perps/data";
/** The last second of the tournament: 6 January 2027 in UTC+7, like the season on X Layer. */
const SEASON_END = Date.parse("2027-01-06T23:59:59+07:00") / 1000;
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const say = (text: string) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${text}`);

const free = (port: number) => new Promise<boolean>((done) => {
  const probe = createServer().once("error", () => done(false)).once("listening", () => probe.close(() => done(true)));
  probe.listen(port, "127.0.0.1");
});
for (const [what, port] of Object.entries(PORTS)) {
  if (!(await free(port))) { console.error(`Port ${port} (${what}) is taken. Is this already running in another tab?`); process.exit(1); }
}
if (!existsSync(here("../contracts/out/Base.sol/StandIn.json"))) {
  console.error("The contracts are not built yet. Run this first: npm run test:contracts");
  process.exit(1);
}

const children: ChildProcess[] = [];
let ending = false;
const stop = (code = 0) => { ending = true; for (const child of children) child.kill(); process.exit(code); };
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

await fillFeed(here("../data/feed-base"), 3 * 3_600_000, say);

say("starting a copy of X Layer, this takes a minute or two");
const { rpc, copy, node } = await startFork({ port: PORTS.copy, blockTime: 1, from: process.env.FORK_RPC });
children.push(node);
node.on("exit", () => { say("the copy of X Layer stopped"); stop(1); });
const data = here(apart ? "../data/apart" : "../data/local");
rmSync(data, { recursive: true, force: true });
mkdirSync(data, { recursive: true });
const accounts = await deployQuantum(copy), season = await openSeason(copy, accounts, { end: SEASON_END, seedFile: `${data}/desk-seed.txt` });
const contracts = { ...accounts, perps: season.ledger };
say(`on the copy: accounts ${contracts.factory}, season ${season.ledger}, its desk ${season.desk}`);
writeFileSync(`${data}/contracts.json`, JSON.stringify({ ...contracts, desk: season.desk }, null, 2));
writeFileSync(`${data}/season.json`, JSON.stringify({ rpc, ledger: season.ledger, block: season.block, courier: `http://127.0.0.1:${PORTS.courier}`, deskSeed: `${data}/desk-seed.txt`, copy: true }, null, 2));
cpSync(here("../data/feed-base"), `${data}/feed`, { recursive: true });

const courier = new Courier({ rpc, wallet: localCourier, contracts, store: new Store(`${data}/courier.sqlite`), log: (text) => say(`courier: ${text}`), beforeCheck: vouch(copy), pollingInterval: 300, limits: copyLimits, trusted: [season.desk] });
watchOrders(courier, 1_000);
serve(courier, {
  origins: [`http://localhost:${PORTS.site}`, `http://127.0.0.1:${PORTS.site}`],
  // Only here: OKB out of thin air, on the copy.
  extra: async (path, body) => {
    if (path !== "/v1/local/fund") return undefined;
    const account = String(body.account ?? "");
    if (!isAddress(account)) throw new Refusal("The account is missing");
    const balance = await copy.getBalance({ address: account });
    await copy.setBalance({ address: getAddress(account), value: balance + parseEther(String(Number(body.okb ?? 5))) });
    return { balance: (balance + parseEther(String(Number(body.okb ?? 5)))).toString() };
  },
}).listen(PORTS.courier, "127.0.0.1", () => say(`courier on port ${PORTS.courier}`));

/** With `again` it comes back when it stops, so a change to the rules of the perps only takes ending that one. */
const run = (name: string, folder: string, command: string, args: string[], env: Record<string, string>, again = false) => {
  if (!existsSync(here(folder))) return say(`${name}: not part of this repository, goes on without it`);
  const began = Date.now();
  const child = spawn(command, args, { cwd: here(folder), env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => { for (const line of String(part).split("\n")) if (line.trim()) say(`${name}: ${line.trim()}`); });
  child.on("exit", (code) => {
    if (ending) return;
    say(`${name} stopped (${code})${again ? ", starting it again" : ""}`);
    if (!again) return stop(1);
    // One that cannot start waits longer, so it does not spin.
    setTimeout(() => { if (!ending) run(name, folder, command, args, env, again); }, Date.now() - began > 10_000 ? 300 : 5_000);
  });
};
run("feed", "../../indexer", process.execPath, ["--no-warnings", "index.mjs"], { RPC_URLS: rpc, DATA_DIR: `${data}/feed`, PORT: String(PORTS.feed), POLL_MS: "500", HEAD_LAG: "0", QUANTUM_FACTORY: contracts.factory });
const books = apart ? `${data}/perps` : here(PAPER);
// Seasons of earlier copies: the same ledger, and nobody can go on with them.
if (existsSync(books)) for (const name of readdirSync(books)) if (name.startsWith(`season-${season.ledger.slice(2, 10).toLowerCase()}-`)) rmSync(`${books}/${name}`);
run("perps", "../../perps", process.execPath, ["--no-warnings", "server.mjs"], { PORT: String(PORTS.perps), HOST: "127.0.0.1", DATA_DIR: books, SEASON_FILE: `${data}/season.json`, ORIGINS: `http://localhost:${PORTS.site},http://127.0.0.1:${PORTS.site}`, BOTS: apart ? "" : "1" }, true);
if (!apart) run("bots", "../../perps", process.execPath, ["--no-warnings", "bots.mjs"], { API: `http://127.0.0.1:${PORTS.perps}` }, true);
run("site", SITE, "npx", ["vinext", "dev", "--port", String(PORTS.site)], {
  NEXT_PUBLIC_XLAYER_RPC: rpc,
  NEXT_PUBLIC_UNIX_API: `http://127.0.0.1:${PORTS.feed}`,
  NEXT_PUBLIC_QUANTUM_FACTORY: contracts.factory,
  NEXT_PUBLIC_QUANTUM_ACCOUNT: contracts.implementation,
  NEXT_PUBLIC_QUANTUM_CONDITIONS: contracts.conditions,
  NEXT_PUBLIC_QUANTUM_COURIER: `http://127.0.0.1:${PORTS.courier}`,
  NEXT_PUBLIC_QUANTUM_COURIER_WALLET: courier.address,
  NEXT_PUBLIC_QUANTUM_PERPS: season.ledger,
  NEXT_PUBLIC_UNIX_PERPS: `http://127.0.0.1:${PORTS.perps}`,
});
if (existsSync(here(SITE))) say(`open http://localhost:${PORTS.site}`);
