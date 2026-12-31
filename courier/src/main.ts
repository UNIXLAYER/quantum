// The courier as a service.
//   RPC_URL        an X Layer endpoint
//   COURIER_KEY    private key of the wallet that pays the gas. Keep little in it
//   CONTRACTS      path of the file with the deployed quantum contracts
//   ORIGINS        sites that may call it, separated by commas
//   DATA_DIR       where the orders are kept
//   BEHIND_PROXY   1 when a proxy in front of it says who calls
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { Courier } from "./courier.ts";
import { serve, watchOrders } from "./server.ts";
import { Store } from "./store.ts";

const needed = (name: string) => process.env[name] ?? (() => { throw new Error(`${name} is not set`); })();
const data = resolve(process.env.DATA_DIR ?? "./data");
mkdirSync(data, { recursive: true });

const courier = new Courier({
  rpc: process.env.RPC_URL ?? "https://rpc.xlayer.tech",
  wallet: privateKeyToAccount(needed("COURIER_KEY") as Hex),
  contracts: JSON.parse(readFileSync(needed("CONTRACTS"), "utf8")),
  store: new Store(join(data, "courier.sqlite")),
  log: (text) => console.log(new Date().toISOString().slice(0, 19), text),
});
watchOrders(courier);
const port = Number(process.env.PORT ?? 3073);
serve(courier, { origins: needed("ORIGINS").split(","), behindProxy: process.env.BEHIND_PROXY === "1" }).listen(port, process.env.HOST ?? "127.0.0.1", () => console.log(`Courier ${courier.address} on port ${port}`));
