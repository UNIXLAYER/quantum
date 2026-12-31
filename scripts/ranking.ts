// The ranking of the season, read from the contract on X Layer. No server of
// ours has a part in the answer, and nobody can write into what it reads.
//
//   npm run ranking
//
//   --rpc <url>          where it reads, https://rpc.xlayer.tech by default
//   --contracts <file>   the deployed contracts, deployments/196.json by default
//   --most <number>      how many rows, 100 by default
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPublicClient, defineChain, http, isAddressEqual } from "viem";
import { NETWORK, type QuantumContracts } from "../courier/src/config.ts";
import { readEntrants, readTerms } from "../kit/src/ledger.ts";

const { values: options } = parseArgs({ options: { rpc: { type: "string", default: "https://rpc.xlayer.tech" }, contracts: { type: "string" }, most: { type: "string", default: "100" } } });
const file = options.contracts ? resolve(options.contracts) : fileURLToPath(new URL("../deployments/196.json", import.meta.url));
const contracts: QuantumContracts = JSON.parse(readFileSync(file, "utf8"));
if (!contracts.perps) { console.error(`${file} names no season`); process.exit(1); }

const chain = createPublicClient({
  chain: defineChain({ id: NETWORK.chainId, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: [options.rpc] } } }),
  transport: http(options.rpc, { timeout: 30_000, retryCount: 5, retryDelay: 800 }),
});
const ledger = { chainId: NETWORK.chainId, address: contracts.perps };
const [terms, everybody, block] = await Promise.all([readTerms(chain, ledger), readEntrants(chain, ledger), chain.getBlock()]);

/** UNSDT has six decimals, and here none of them is left out. */
const dollars = (units: bigint) => `${units < 0n ? "-" : ""}${(units < 0n ? -units : units) / 1_000_000n}.${String((units < 0n ? -units : units) % 1_000_000n).padStart(6, "0")}`;
const time = (seconds: number) => `${new Date(seconds * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC`;

// Whoever has finished a position comes first, by net PnL. The earlier entrant wins a tie.
const ranking = [...everybody].sort((a, b) => Number(b.trades > 0) - Number(a.trades > 0) || (a.net === b.net ? a.number - b.number : a.net > b.net ? -1 : 1));
const finished = everybody.reduce((sum, { trades }) => sum + trades, 0), over = Number(block.timestamp) > terms.end;

console.log(`\nQuantum Perps, ${ledger.address} on X Layer, as of block ${block.number.toLocaleString("en-US")}`);
console.log(`${over ? "Ended" : "Open until"} ${time(terms.end)}, ${everybody.length} ${everybody.length === 1 ? "account" : "accounts"}, ${finished} finished ${finished === 1 ? "position" : "positions"}\n`);
console.log(`  ${"rank".padStart(4)}  ${"account".padEnd(42)}  ${"closed".padStart(6)}  ${"net PnL, UNSDT".padStart(16)}  ${"balance".padStart(16)}`);
for (const [i, { account, trades, net, balance }] of ranking.slice(0, Number(options.most)).entries())
  console.log(`  ${String(i + 1).padStart(4)}  ${account.padEnd(42)}  ${String(trades).padStart(6)}  ${`${net > 0n ? "+" : ""}${dollars(net)}`.padStart(16)}  ${dollars(balance).padStart(16)}${isAddressEqual(account, terms.desk) ? "  the desk" : ""}`);
console.log("");
