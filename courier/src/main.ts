// The courier as a service.
//   RPC_URL          an X Layer endpoint, or several with commas: the next one is asked while the one before does not answer
//   COURIER_KEY      private key of the wallet that pays the gas. Keep little in it
//   CONTRACTS        path of the file with the deployed quantum contracts
//   ORIGINS          sites that may call it, separated by commas
//   DATA_DIR         where the orders are kept
//   DATABASE_URL     a Postgres that keeps a second copy of the orders, see keep/keep.ts and keep/setup.sql. If DATA_DIR is empty they
//                    come back from there, and the courier does not start before they are here. On Railway it needs
//                    RAILWAY_DEPLOYMENT_DRAINING_SECONDS=10 as well, or it has no time to send the last changes when it is stopped
//   DATABASE_CA      the certificate of that Postgres, so that it has to prove who it is
//   EDGE_KEY         what the Worker in front of it (edge/worker.js) says in x-edge-key. Without it nobody gets further than
//                    /v1/status, and x-visitor-ip counts only next to it. Leave it out where people reach the courier directly
//   QUANTUM_TRUSTED  accounts of our own with an allowance of their own, separated by commas, like the desk of Quantum Perps
//   PORT, HOST       where it listens, 3073 on this machine alone if they are not set
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getAddress, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { connect, keep, restore } from "../../keep/keep.ts";
import { Courier } from "./courier.ts";
import { serve, watchOrders } from "./server.ts";
import { Store } from "./store.ts";

const needed = (name: string) => process.env[name] ?? (() => { throw new Error(`${name} is not set`); })();
const data = resolve(process.env.DATA_DIR ?? "./data");
mkdirSync(data, { recursive: true });

const say = (text: string) => console.log(new Date().toISOString().slice(0, 19), text);
const trusted = (process.env.QUANTUM_TRUSTED ?? "").split(",").filter(Boolean).map((account) => getAddress(account.trim()));
const file = join(data, "courier.sqlite"), database = process.env.DATABASE_URL;
const copy = database ? { file, schema: "unix_courier", sql: connect(database, process.env.DATABASE_CA), log: say } : null;
if (copy) await restore(copy);
const courier = new Courier({
  rpc: process.env.RPC_URL ?? "https://rpc.xlayer.tech",
  wallet: privateKeyToAccount(needed("COURIER_KEY") as Hex),
  contracts: JSON.parse(readFileSync(needed("CONTRACTS"), "utf8")),
  store: new Store(file),
  trusted,
  log: say,
});
const kept = copy && keep(copy);
const stopWatching = watchOrders(courier);
const port = Number(process.env.PORT ?? 3073), edgeKey = process.env.EDGE_KEY || undefined;
const server = serve(courier, { origins: needed("ORIGINS").split(","), edgeKey }).listen(port, process.env.HOST ?? "127.0.0.1", () => {
  say(`Courier ${courier.address} on port ${port}, ${trusted.length} trusted accounts`);
  if (!edgeKey) say("EDGE_KEY is not set: callers count by the address they connect from");
});

if (kept) for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, async () => {
  stopWatching();
  server.close();
  await kept.stop(); // five seconds at most
  process.exit(0);
});
