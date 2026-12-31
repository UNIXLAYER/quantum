import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, defineChain, getAddress, http, isAddressEqual, parseEther, toHex, type Address, type Hex, type PublicClient } from "viem";
import { NETWORK } from "../courier/src/config.ts";

/** What deploying the accounts and opening a season have in common. */

export const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const say = (text = "") => console.log(text);
export const stop = (why: string): never => { console.error(`\n${why}\nNothing was sent`); process.exit(1); };

export const at = (url: string) => createPublicClient({
  chain: defineChain({ id: NETWORK.chainId, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: [url] } } }),
  transport: http(url, { timeout: 40_000, retryCount: 4, retryDelay: 1_000 }),
});

/** Points that have to hold, said one by one. */
export function checklist() {
  let wrong = 0;
  return {
    hold: (what: string, holds: boolean) => { if (!holds) wrong++; say(`  ${holds ? "yes" : "NO "}  ${what}`); },
    get wrong() { return wrong; },
    get missed() { return `${wrong} of the points above ${wrong === 1 ? "does" : "do"} not hold`; },
  };
}

// ------------------------------------------------------------------ what is built

export type Artifact = { bytecode: { object: Hex }; deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> }; metadata: { compiler: { version: string }; sources: Record<string, unknown>; settings: { evmVersion: string; viaIR?: boolean; optimizer: { enabled: boolean; runs: number } } } };

export function build(...names: string[]): Artifact[] {
  say("Building the contracts");
  execFileSync("forge", ["build", "--silent"], { cwd: here("../contracts"), stdio: "inherit" });
  return names.map((name) => JSON.parse(readFileSync(here(`../contracts/out/${name}.sol/${name}.json`), "utf8")));
}
export const size = ({ deployedBytecode }: Artifact) => (deployedBytecode.object.length - 2) / 2;
export const asReleased = (built: Artifact[]) => built.every(({ metadata: { compiler, settings } }) => compiler.version.startsWith("0.8.35+") && settings.viaIR === true && settings.optimizer.enabled && settings.optimizer.runs === 10_000 && settings.evmVersion === "cancun");

const git = (...args: string[]) => execFileSync("git", args, { cwd: here(".."), encoding: "utf8" }).trim();
/** Every file that these contracts are compiled from, and whether git has it exactly like this. */
export function sourcesOf(built: Artifact[]): { files: string[]; commit: string; committed: boolean } {
  const files = [...new Set(built.flatMap(({ metadata }) => Object.keys(metadata.sources)))].map((path) => `contracts/${path}`);
  return { files, commit: git("rev-parse", "HEAD"), committed: !git("status", "--porcelain", "--ignored", "--", "contracts/foundry.toml", ...files) };
}

/** What the constructor wrote into the code, and the code without it. */
function apart(code: Hex, { deployedBytecode }: Artifact): { plain: Hex; inside: bigint[] } {
  let plain = code.slice(2);
  const inside: bigint[] = [];
  for (const places of Object.values(deployedBytecode.immutableReferences ?? {})) {
    const words = places.map(({ start }) => plain.slice(start * 2, start * 2 + 64));
    if (new Set(words).size !== 1) return { plain: "0x", inside: [] };
    inside.push(BigInt(`0x${words[0]}`));
    for (const { start } of places) plain = `${plain.slice(0, start * 2)}${"0".repeat(64)}${plain.slice(start * 2 + 64)}`;
  }
  return { plain: `0x${plain}`, inside };
}
/** Whether this code is what was built here, with these values and no others from its constructor. */
export function isBuilt(code: Hex | undefined, artifact: Artifact, values: (Address | bigint)[]): boolean {
  if (!code) return false;
  const found = apart(code, artifact), sorted = (list: bigint[]) => [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join();
  return found.plain === artifact.deployedBytecode.object && sorted(found.inside) === sorted(values.map(BigInt));
}

// ------------------------------------------------------------------ rehearsal

export type Result = { status: Hex; returnData: Hex; gasUsed: Hex; error?: { message: string; data?: Hex } };
export type Step = { from?: Address; to?: Address; data: Hex; value?: bigint };
export const said = ({ returnData, error }: Result): Hex => error?.data ?? returnData;

/** Blocks with these transactions in order, on top of what X Layer holds right now. `time` in seconds. Nothing is sent. */
export async function simulate(client: PublicClient, from: Address, blocks: { time?: bigint; steps: Step[] }[], rich: Address): Promise<Result[][]> {
  const blockStateCalls = blocks.map(({ time, steps }, index) => ({
    ...(index === 0 && { stateOverrides: { [rich]: { balance: toHex(parseEther("1")) } } }),
    ...(time !== undefined && { blockOverrides: { time: toHex(time) } }),
    calls: steps.map(({ value = 0n, ...rest }) => ({ from, value: toHex(value), gas: toHex(12_000_000), ...rest })),
  }));
  const answer = await client.request({ method: "eth_simulateV1", params: [{ blockStateCalls }, "latest"] } as never) as { calls: Result[] }[];
  return answer.map(({ calls }) => calls);
}

// ------------------------------------------------------------------ for real

export type Sent = { transactionHash: Hex; contractAddress: Address | null; status: Hex; blockNumber: Hex; gasUsed: Hex; effectiveGasPrice: Hex };
type Signing = { rpc: string; from: Address; unlocked: boolean; account?: string; password?: string };

/** Sends with a Foundry keystore. Its password stays in the file it is in. */
export function sender({ rpc, from, unlocked, account, password }: Signing) {
  if (unlocked && !/^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(rpc)) stop("--unlocked is for a copy on this computer");
  if (!unlocked && !(account && password)) stop("Name the keystore: --account <foundry keystore> --password-file <path>");
  const signer = unlocked ? ["--unlocked", "--from", from] : ["--account", account!, "--password-file", password!];
  if (!unlocked) {
    const owner = execFileSync("cast", ["wallet", "address", ...signer], { encoding: "utf8" }).trim();
    if (!isAddressEqual(owner as Address, from)) stop(`That keystore belongs to ${owner}, not to ${from}`);
  }
  return (what: string, { to, data }: { to?: Address; data: Hex }): Sent => {
    const sent: Sent = JSON.parse(execFileSync("cast", ["send", "--rpc-url", rpc, ...signer, "--json", ...(to ? [to, data] : ["--create", data])], { encoding: "utf8", maxBuffer: 1 << 26 }));
    if (BigInt(sent.status) !== 1n) throw new Error(`${what} did not go through: ${sent.transactionHash}`);
    say(`  ${what}${sent.contractAddress ? ` ${getAddress(sent.contractAddress)}` : ""}, transaction ${sent.transactionHash}`);
    return sent;
  };
}
export const spentOn = (sent: Sent[]) => sent.reduce((sum, { gasUsed, effectiveGasPrice }) => sum + BigInt(gasUsed) * BigInt(effectiveGasPrice), 0n);

/** Nodes behind one address are not all at the same block, so this waits until the one asked has the code. */
export async function codeOf(client: PublicClient, address: Address): Promise<Hex | undefined> {
  for (let tries = 0; tries < 20; tries++) {
    const code = await client.getCode({ address });
    if (code) return code;
    await new Promise((done) => setTimeout(done, 500));
  }
}
