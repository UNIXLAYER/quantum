// Puts the quantum contracts on X Layer: the factory, which brings the account
// code and the fallback check of the recovery key with it, and the conditions
// that waiting orders start with. None of them has an owner or a setting.
//
//   npm run deploy                       a rehearsal on the state X Layer has right now, nothing is sent
//   npm run deploy -- --broadcast --account <foundry keystore> --password-file <path>
//
//   --rpc <url>           where it reads and sends, https://rpc.xlayer.tech by default
//   --check-rpc <url>     who answers for X Layer's signature checks, the same by default
//   --simulate-rpc <url>  a node with eth_simulateV1 for the rehearsal
//   --from <address>      the wallet that pays, UNIX's platform wallet by default. It gets no power over anything
//   --out <file>          deployments/196.json by default
//   --unlocked            instead of a keystore, for a practice run on a local copy
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  createPublicClient, defineChain, encodeAbiParameters, encodeFunctionData, formatEther, getAddress, getContractAddress, http, isAddressEqual, parseAbi, parseEther, toFunctionSelector, toHex,
  type Address, type Hex,
} from "viem";
import { NETWORK } from "../courier/src/config.ts";
import { accountAbi, accountAddress, approve, delivery, factoryAbi, type Call } from "../kit/src/account.ts";
import { DAILY, dailyKey, dailySeed, isSigned, keyHash, networkCheck, newPhrase, recoveryKey, signDigest } from "../kit/src/keys.ts";

const { values: options } = parseArgs({
  options: {
    broadcast: { type: "boolean", default: false }, unlocked: { type: "boolean", default: false }, account: { type: "string" }, "password-file": { type: "string" },
    rpc: { type: "string", default: "https://rpc.xlayer.tech" }, "check-rpc": { type: "string" }, "simulate-rpc": { type: "string", default: "https://xlayer.drpc.org" },
    from: { type: "string", default: "0x64900b69E56583C12900F3458525a3fdB6f274D7" }, out: { type: "string" },
  },
});
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const out = options.out ? resolve(options.out) : here("../deployments/196.json");
const from = getAddress(options.from);
const at = (url: string) => createPublicClient({
  chain: defineChain({ id: NETWORK.chainId, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: [url] } } }),
  transport: http(url, { timeout: 40_000, retryCount: 4, retryDelay: 1_000 }),
});
const chain = at(options.rpc), checks = at(options["check-rpc"] ?? options.rpc), rehearsal = at(options["simulate-rpc"]);

const say = (text = "") => console.log(text);
const stop = (why: string): never => { console.error(`\n${why}\nNothing was sent`); process.exit(1); };
let wrong = 0;
const hold = (what: string, holds: boolean) => { if (!holds) wrong++; say(`  ${holds ? "yes" : "NO "}  ${what}`); };

// ------------------------------------------------------------------ what is built

type Artifact = { bytecode: { object: Hex }; deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> }; metadata: { compiler: { version: string }; sources: Record<string, unknown>; settings: { evmVersion: string; viaIR?: boolean; optimizer: { enabled: boolean; runs: number } } } };
say("Building the contracts");
execFileSync("forge", ["build", "--silent"], { cwd: here("../contracts"), stdio: "inherit" });
const read = (name: string): Artifact => JSON.parse(readFileSync(here(`../contracts/out/${name}.sol/${name}.json`), "utf8"));
const built = { factory: read("QuantumFactory"), implementation: read("QuantumAccount"), verifier: read("SlhDsaVerifier"), conditions: read("OrderConditions") };
const compiler = built.factory.metadata.compiler.version;
const size = ({ deployedBytecode }: Artifact) => (deployedBytecode.object.length - 2) / 2;

/** The addresses that the constructor wrote into the code, and the code without them. */
function apart(code: Hex, { deployedBytecode }: Artifact): { plain: Hex; inside: Address[] } {
  let plain = code.slice(2);
  const inside: Address[] = [];
  for (const [first, ...more] of Object.values(deployedBytecode.immutableReferences ?? {})) {
    const words = [first, ...more].map(({ start }) => plain.slice(start * 2, start * 2 + 64));
    if (new Set(words).size !== 1) return { plain: "0x", inside: [] };
    inside.push(getAddress(`0x${words[0].slice(24)}`));
    for (const { start } of [first, ...more]) plain = `${plain.slice(0, start * 2)}${"0".repeat(64)}${plain.slice(start * 2 + 64)}`;
  }
  return { plain: `0x${plain}`, inside };
}
const isBuilt = (code: Hex | undefined, artifact: Artifact, inside: Address[]) => {
  if (!code) return false;
  const found = apart(code, artifact);
  return found.plain === artifact.deployedBytecode.object && found.inside.length === inside.length && inside.every((address) => found.inside.some((other) => isAddressEqual(address, other)));
};

const git = (...args: string[]) => execFileSync("git", args, { cwd: here(".."), encoding: "utf8" }).trim();
/** Every file that these four contracts are compiled from, and whether git has it exactly like this. */
const sources = [...new Set(Object.values(built).flatMap(({ metadata }) => Object.keys(metadata.sources)))].map((path) => `contracts/${path}`);
const commit = git("rev-parse", "HEAD"), open = git("status", "--porcelain", "--ignored", "--", "contracts/foundry.toml", ...sources);

// ------------------------------------------------------------------ before

const poolManagerAbi = parseAbi(["function poolManager() view returns (address)"]);
const switchesAbi = parseAbi(["function getFeatureEnabled(uint256 bit) view returns (bool enabled, bytes32[] configValues)"]);
const SWITCHES: Address = "0x786C617965720000000000000000000000000000";

say(`\nBefore (${options.rpc})`);
const [chainId, balance, nonce, gasPrice, onPairHook, poolManagerCode, ...switches] = await Promise.all([
  chain.getChainId(), chain.getBalance({ address: from }), chain.getTransactionCount({ address: from }), chain.getGasPrice(),
  chain.readContract({ address: NETWORK.pairHook, abi: poolManagerAbi, functionName: "poolManager" }), chain.getCode({ address: NETWORK.poolManager }),
  ...[3n, 4n].map((bit) => checks.readContract({ address: SWITCHES, abi: switchesAbi, functionName: "getFeatureEnabled", args: [bit] })),
] as const);
hold(`This is X Layer, chain ${chainId}`, chainId === NETWORK.chainId);
hold("X Layer's two signature checks are switched on", switches.every((answer) => (answer as readonly [boolean, unknown])[0]));

const phrase = newPhrase(), daily = dailyKey(dailySeed(phrase)), recovery = recoveryKey(phrase);
await Promise.all([daily, recovery].map(async (key) => {
  const digest = toHex(crypto.getRandomValues(new Uint8Array(32))), publicKey = toHex(key.publicKey), signature = signDigest(key, digest);
  const ask = async (signed: Uint8Array) => BigInt((await checks.call(networkCheck(key.kind, publicKey, digest, toHex(signed)))).data ?? "0x02");
  const bent = Uint8Array.from(signature);
  bent[Math.floor(Math.random() * bent.length)] ^= 1 << Math.floor(Math.random() * 8);
  const [valid, broken] = await Promise.all([ask(signature), ask(bent)]);
  hold(`${key.kind === DAILY ? "ML-DSA-65" : "SLH-DSA-SHA2-128s"}: X Layer accepts a fresh signature and refuses it with one bit changed`, valid === 1n && broken === 0n && isSigned(key.kind, publicKey, digest, toHex(signature)));
}));

const launchpad = here("../../deployments/196.json");
const named = existsSync(launchpad) ? JSON.parse(readFileSync(launchpad, "utf8")).poolManager as Address : onPairHook;
hold(`The conditions will read the pool manager that UNIX's coins trade in, ${NETWORK.poolManager}`, isAddressEqual(onPairHook, NETWORK.poolManager) && isAddressEqual(named, NETWORK.poolManager) && Boolean(poolManagerCode));
hold(`Built with solc ${compiler}, optimizer 10,000 runs through IR, for ${built.factory.metadata.settings.evmVersion}`, Object.values(built).every(({ metadata: { compiler, settings } }) => compiler.version.startsWith("0.8.35+") && settings.viaIR === true && settings.optimizer.enabled && settings.optimizer.runs === 10_000 && settings.evmVersion === "cancun"));
hold(`Their ${sources.length} source files are committed as they are (${commit.slice(0, 7)})`, !open);
hold(`Nothing was deployed before (${out.replace(here(".."), "")})`, !existsSync(out));

// ------------------------------------------------------------------ rehearsal

const create = { factory: built.factory.bytecode.object, conditions: `${built.conditions.bytecode.object}${encodeAbiParameters([{ type: "address" }], [NETWORK.poolManager]).slice(2)}` as Hex };
const factory = getContractAddress({ from, nonce: BigInt(nonce) }), conditions = getContractAddress({ from, nonce: BigInt(nonce) + 1n });
const verifier = getContractAddress({ from: factory, nonce: 1n }), implementation = getContractAddress({ from: factory, nonce: 2n });

type Result = { status: Hex; returnData: Hex; gasUsed: Hex; error?: { message: string; data?: Hex } };
type Step = { from?: Address; to?: Address; data: Hex; value?: bigint };
/** One block with these transactions in order, on top of what X Layer holds right now. */
async function simulate(steps: Step[], rich: Address): Promise<Result[]> {
  const calls = steps.map(({ value = 0n, ...rest }) => ({ from, value: toHex(value), gas: toHex(12_000_000), ...rest }));
  const [block] = await rehearsal.request({ method: "eth_simulateV1", params: [{ blockStateCalls: [{ stateOverrides: { [rich]: { balance: toHex(parseEther("1")) } }, calls }] }, "latest"] } as never) as { calls: Result[] }[];
  return block.calls;
}
const said = ({ returnData, error }: Result) => error?.data ?? returnData;

say(`\nRehearsal on the state X Layer has right now (${options["simulate-rpc"]})`);
const deployment = { chainId: NETWORK.chainId, factory, implementation }, keys = { dailyKeyHash: keyHash(daily), recoveryKeyHash: keyHash(recovery) };
const account = accountAddress(deployment, keys), stranger: Address = "0x00000000000000000000000000000000c0c0c0c0";
const terms = { chainId: NETWORK.chainId, account, deadline: BigInt(Math.floor(Date.now() / 1000) + 3_600), epoch: 0n };
const pay: Call = { target: stranger, value: parseEther("0.1"), data: "0x" }, first = approve(daily, { ...terms, calls: [pay] });
const reset: Call = { target: account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "voidSignatures" }) };
const ask = (to: Address, signature: string): Step => ({ to, data: toFunctionSelector(signature) });
const [madeFactory, madeConditions, hasImplementation, hasPoolManager, paid, again, voided] = await simulate([
  { data: create.factory }, { data: create.conditions }, ask(factory, "implementation()"), ask(conditions, "poolManager()"),
  { from: stranger, value: parseEther("0.5"), ...delivery([pay], first, account, { factory, keys }) },
  { from: stranger, ...delivery([pay], first, account) },
  { from: stranger, ...delivery([reset], approve(recovery, { ...terms, calls: [reset] }), account) },
], stranger);
const word = (result: Result) => (result.status === "0x1" && result.returnData.length === 66 ? getAddress(`0x${result.returnData.slice(26)}`) : stranger);
hold("Both deployments go through", madeFactory.status === "0x1" && madeConditions.status === "0x1");
hold("The factory made the account code where it was expected", isAddressEqual(word(hasImplementation), implementation) && isAddressEqual(word(hasPoolManager), NETWORK.poolManager));
hold("A new account pays with its daily key, checked by X Layer", paid.status === "0x1");
hold("The same signature is refused the second time", again.status === "0x0" && said(again).startsWith(toFunctionSelector("NonceUsed(uint256)")));
hold("The recovery key acts too, checked by X Layer", voided.status === "0x1");

const gas = BigInt(madeFactory.gasUsed) + BigInt(madeConditions.gasUsed), cost = (used: bigint) => `${used.toLocaleString("en-US")} gas, ${formatEther(used * gasPrice)} OKB`;
hold(`The wallet ${from} can pay for it, it holds ${formatEther(balance)} OKB`, balance > gas * gasPrice * 3n);
say(`\n  Factory, account code and fallback check   ${cost(BigInt(madeFactory.gasUsed))}`);
say(`  Conditions                                 ${cost(BigInt(madeConditions.gasUsed))}`);
say(`  Together                                   ${cost(gas)}`);
say(`  Creating an account and paying with it     ${cost(BigInt(paid.gasUsed))}`);
say(`\n  Factory            ${factory}  ${size(built.factory).toLocaleString("en-US")} bytes`);
say(`  Account code       ${implementation}  ${size(built.implementation).toLocaleString("en-US")} bytes`);
say(`  Fallback check     ${verifier}  ${size(built.verifier).toLocaleString("en-US")} bytes`);
say(`  Conditions         ${conditions}  ${size(built.conditions).toLocaleString("en-US")} bytes`);
say(`  These addresses hold as long as the wallet sends nothing else first, its next transaction is number ${nonce}`);

const missed = () => `${wrong} of the points above ${wrong === 1 ? "does" : "do"} not hold`;
if (!options.broadcast) { say(wrong ? `\nRehearsal: ${missed()}` : "\nRehearsal: everything holds. Nothing was sent"); process.exit(wrong ? 1 : 0); }
if (wrong) stop(missed());

// ------------------------------------------------------------------ for real

const local = /^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(options.rpc);
if (options.unlocked && !local) stop("--unlocked is for a copy on this computer");
if (!options.unlocked && !(options.account && options["password-file"])) stop("Name the keystore: --account <foundry keystore> --password-file <path>");
const signer = options.unlocked ? ["--unlocked", "--from", from] : ["--account", options.account!, "--password-file", options["password-file"]!];
if (!options.unlocked) {
  const owner = execFileSync("cast", ["wallet", "address", ...signer], { encoding: "utf8" }).trim();
  if (!isAddressEqual(owner as Address, from)) stop(`That keystore belongs to ${owner}, not to ${from}`);
}

type Sent = { transactionHash: Hex; contractAddress: Address; status: Hex; blockNumber: Hex; gasUsed: Hex; effectiveGasPrice: Hex };
const send = (what: string, code: Hex): Sent => {
  const sent: Sent = JSON.parse(execFileSync("cast", ["send", "--rpc-url", options.rpc, ...signer, "--json", "--create", code], { encoding: "utf8", maxBuffer: 1 << 26 }));
  if (BigInt(sent.status) !== 1n) throw new Error(`${what} was not deployed: ${sent.transactionHash}`);
  say(`  ${what} ${getAddress(sent.contractAddress)}, transaction ${sent.transactionHash}`);
  return sent;
};
say("\nDeploying");
const sentFactory = send("Factory", create.factory), sentConditions = send("Conditions", create.conditions);
const made = { factory: getAddress(sentFactory.contractAddress), conditions: getAddress(sentConditions.contractAddress) };
const inside = { verifier: getContractAddress({ from: made.factory, nonce: 1n }), implementation: getContractAddress({ from: made.factory, nonce: 2n }) };

say("\nRead back from X Layer");
/** Nodes behind one address are not all at the same block. */
const settled = async (address: Address): Promise<Hex | undefined> => {
  for (let tries = 0; tries < 20; tries++) { const code = await chain.getCode({ address }); if (code) return code; await new Promise((done) => setTimeout(done, 500)); }
};
const codes = await Promise.all([made.factory, inside.implementation, inside.verifier, made.conditions].map(settled));
hold("The factory's code is the one built here", isBuilt(codes[0], built.factory, [inside.implementation]));
hold("The account code is the one built here", isBuilt(codes[1], built.implementation, [made.factory, inside.verifier]));
hold("The fallback check's code is the one built here", isBuilt(codes[2], built.verifier, []));
hold("The conditions' code is the one built here", isBuilt(codes[3], built.conditions, [NETWORK.poolManager]));
const [named2, count, manager] = await Promise.all([
  chain.readContract({ address: made.factory, abi: factoryAbi, functionName: "implementation" }), chain.readContract({ address: made.factory, abi: factoryAbi, functionName: "accountCount" }),
  chain.readContract({ address: made.conditions, abi: poolManagerAbi, functionName: "poolManager" }),
]);
hold("The factory names its account code, and has made no account yet", isAddressEqual(named2, inside.implementation) && count === 0n);
hold("The conditions read the right pool manager", isAddressEqual(manager, NETWORK.poolManager));

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify({
  chainId: NETWORK.chainId, network: "X Layer mainnet", factory: made.factory, implementation: inside.implementation, verifier: inside.verifier, conditions: made.conditions,
  block: Number(BigInt(sentFactory.blockNumber)), transactions: { factory: sentFactory.transactionHash, conditions: sentConditions.transactionHash }, compiler, commit, courier: "",
}, null, 2)}\n`);
const spent = [sentFactory, sentConditions].reduce((sum, { gasUsed, effectiveGasPrice }) => sum + BigInt(gasUsed) * BigInt(effectiveGasPrice), 0n);
say(`\nPaid ${formatEther(spent)} OKB. Written to ${out}`);
say(wrong ? `${missed()}: do not use these contracts` : "Next: the courier's address goes into that file, and the sources to the explorer");
process.exit(wrong ? 1 : 0);
