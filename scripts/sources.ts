// The source of every contract in deployments/196.json, in the form an explorer takes. First it holds each one next to
// what runs on X Layer: a file is only written for code that was built from exactly these sources.
//
//   npm run sources -- <folder>             one file per contract for "Standard JSON Input", and its constructor arguments
//   npm run sources -- <folder> --publish   also hands them to Sourcify, where everybody can read and rebuild them
//
//   --contracts <file>   the deployed contracts, deployments/196.json by default
//   --rpc <url>          where it reads, https://rpc.xlayer.tech by default
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { encodeAbiParameters, getAddress, type Address, type Hex } from "viem";
import { NETWORK } from "../courier/src/config.ts";
import { asReleased, at, build, checklist, codeOf, here, isBuilt, say, sourcesOf, stop } from "./release.ts";

const { values: options, positionals: [folder] } = parseArgs({
  allowPositionals: true,
  options: { publish: { type: "boolean", default: false }, contracts: { type: "string" }, rpc: { type: "string", default: "https://rpc.xlayer.tech" } },
});
if (!folder) stop("Say where the files go: npm run sources -- <folder>");
const file = options.contracts ? resolve(options.contracts) : here("../deployments/196.json");
if (!existsSync(file)) stop(`There is no ${file}: nothing is deployed yet`);
const known = JSON.parse(readFileSync(file, "utf8")) as {
  factory: Address; implementation: Address; verifier: Address; conditions: Address; perps?: Address; desk?: Address;
  transactions: { factory: Hex; conditions: Hex }; season?: { start: number; end: number; transactions: { season: Hex } };
};

const SOLC = "0.8.35+commit.47b9dedd", SOURCIFY = "https://sourcify.dev/server/v2";
type Deployed = { name: string; address: Address; transaction: Hex; types: string[]; values: (Address | bigint)[]; inside: (Address | bigint)[] };
const deployed: Deployed[] = [
  { name: "QuantumFactory", address: known.factory, transaction: known.transactions.factory, types: [], values: [], inside: [known.implementation] },
  { name: "QuantumAccount", address: known.implementation, transaction: known.transactions.factory, types: ["address"], values: [known.verifier], inside: [known.factory, known.verifier] },
  { name: "SlhDsaVerifier", address: known.verifier, transaction: known.transactions.factory, types: [], values: [], inside: [] },
  { name: "OrderConditions", address: known.conditions, transaction: known.transactions.conditions, types: ["address"], values: [NETWORK.poolManager], inside: [NETWORK.poolManager] },
];
if (known.perps && known.desk && known.season) {
  const terms = [known.factory, known.desk, BigInt(known.season.start), BigInt(known.season.end)];
  deployed.push({ name: "QuantumPerps", address: known.perps, transaction: known.season.transactions.season, types: ["address", "address", "uint256", "uint256"], values: terms, inside: terms });
}

const chain = at(options.rpc), points = checklist(), { hold } = points;
const built = build(...deployed.map(({ name }) => name));
hold(`Built with solc ${SOLC}, optimizer 10,000 runs through IR, for cancun`, asReleased(built) && built.every(({ metadata }) => metadata.compiler.version === SOLC));
hold("The source files are committed as they are", sourcesOf(built).committed);
mkdirSync(resolve(folder!), { recursive: true });
const ready = await Promise.all(deployed.map(async (one, index) => {
  const holds = isBuilt(await codeOf(chain, one.address), built[index], one.inside);
  hold(`${one.name} at ${one.address} is the one built here`, holds);
  if (!holds) return null;
  const input = execFileSync("forge", ["verify-contract", getAddress(one.address), `src/${one.name}.sol:${one.name}`, "--show-standard-json-input"], { cwd: here("../contracts"), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  // Without the 0x, the way the explorers want them.
  const args = one.types.length ? encodeAbiParameters(one.types.map((type) => ({ type })), one.values).slice(2) : "";
  writeFileSync(join(resolve(folder!), `${one.name}.json`), input);
  return { ...one, input: JSON.parse(input) as object, args };
}));
if (points.wrong) stop(points.missed);
const files = ready.filter((one) => one !== null);
writeFileSync(join(resolve(folder!), "contracts.txt"), files.map(({ name, address, args }) => `${name}\n  address    ${address}\n  compiler   v${SOLC}, Solidity (Standard JSON Input)\n  file       ${name}.json\n  arguments  ${args || "none"}\n`).join("\n"));
say(`\n${files.length} contracts are ready in ${resolve(folder!)}`);

if (options.publish) {
  say("\nSourcify");
  const wait = (ms: number) => new Promise((next) => setTimeout(next, ms));
  for (const { name, address, transaction, input } of files) {
    const asked = await fetch(`${SOURCIFY}/verify/${NETWORK.chainId}/${address}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ stdJsonInput: input, compilerVersion: SOLC, contractIdentifier: `src/${name}.sol:${name}`, creationTransactionHash: transaction }) });
    const job = await asked.json() as { verificationId?: string; message?: string };
    // Somebody may have handed it in before.
    if (asked.status !== 202 && asked.status !== 409) { hold(`${name}: ${job.message ?? asked.status}`, false); continue; }
    for (let tries = 0; job.verificationId && tries < 40; tries++) {
      const { isJobCompleted } = await fetch(`${SOURCIFY}/verify/${job.verificationId}`).then((response) => response.json()) as { isJobCompleted?: boolean };
      if (isJobCompleted) break;
      await wait(3_000);
    }
    const { match, runtimeMatch } = await fetch(`${SOURCIFY}/contract/${NETWORK.chainId}/${address}`).then((response) => response.json()) as { match?: string | null; runtimeMatch?: string | null };
    hold(`${name} is there, and its code matches: ${runtimeMatch ?? match ?? "no"}`, Boolean(match ?? runtimeMatch));
  }
}
process.exit(points.wrong ? 1 : 0);
