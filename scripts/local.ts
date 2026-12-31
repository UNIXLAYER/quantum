// Everything on this computer: a copy of X Layer with the quantum contracts on
// it, the courier, the market feed and the site. Nothing here reaches the real
// network except to read it.
//
//   npm run local      then open http://localhost:3074
//
// The copy starts over every time, so an account made in the browser is empty
// again after a restart. Its address stays the same.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { getAddress, isAddress, parseEther } from "viem";
import { Courier, Refusal } from "../courier/src/courier.ts";
import { serve, watchOrders } from "../courier/src/server.ts";
import { Store } from "../courier/src/store.ts";
import { fillFeed } from "./feed.ts";
import { copyLimits, deployQuantum, localCourier, startFork, vouch } from "./fork.ts";

const PORTS = { copy: 8596, courier: 3073, site: 3074, feed: 3075 };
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
const stop = (code = 0) => { for (const child of children) child.kill(); process.exit(code); };
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

await fillFeed(here("../data/feed-base"), 3 * 3_600_000, say);

say("starting a copy of X Layer");
const { rpc, copy, node } = await startFork({ port: PORTS.copy, blockTime: 1 });
children.push(node);
node.on("exit", () => { say("the copy of X Layer stopped"); stop(1); });
const contracts = await deployQuantum(copy);
say(`quantum contracts on the copy: factory ${contracts.factory}`);

const data = here("../data/local");
rmSync(data, { recursive: true, force: true });
mkdirSync(data, { recursive: true });
writeFileSync(`${data}/contracts.json`, JSON.stringify(contracts, null, 2));
cpSync(here("../data/feed-base"), `${data}/feed`, { recursive: true });

const courier = new Courier({ rpc, wallet: localCourier, contracts, store: new Store(`${data}/courier.sqlite`), log: (text) => say(`courier: ${text}`), beforeCheck: vouch(copy), pollingInterval: 300, limits: copyLimits });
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

const run = (name: string, folder: string, command: string, args: string[], env: Record<string, string>, quiet?: RegExp) => {
  const child = spawn(command, args, { cwd: here(folder), env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => { for (const line of String(part).split("\n")) if (line.trim() && !quiet?.test(line)) say(`${name}: ${line.trim()}`); });
  child.on("exit", (code) => { say(`${name} stopped (${code})`); stop(1); });
};
run("feed", "../../indexer", process.execPath, ["--no-warnings", "index.mjs"], { RPC_URLS: rpc, DATA_DIR: `${data}/feed`, PORT: String(PORTS.feed), POLL_MS: "500", HEAD_LAG: "0", QUANTUM_FACTORY: contracts.factory });
run("site", "../../web-quantum", "npx", ["vinext", "dev", "--port", String(PORTS.site)], {
  NEXT_PUBLIC_XLAYER_RPC: rpc,
  NEXT_PUBLIC_UNIX_API: `http://127.0.0.1:${PORTS.feed}`,
  NEXT_PUBLIC_QUANTUM_FACTORY: contracts.factory,
  NEXT_PUBLIC_QUANTUM_ACCOUNT: contracts.implementation,
  NEXT_PUBLIC_QUANTUM_CONDITIONS: contracts.conditions,
  NEXT_PUBLIC_QUANTUM_COURIER: `http://127.0.0.1:${PORTS.courier}`,
});
say(`open http://localhost:${PORTS.site}`);
