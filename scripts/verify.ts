// Checks from the outside what a quantum account signed. It asks X Layer and X
// Layer's own SDK, and nobody else: no server of ours has a part in the answer.
//
//   npm run verify -- 0x<transaction>
//   npm run verify -- --account 0x<account> [--nonce <number>]
//
//   --rpc <url>          where it reads, https://rpc.xlayer.tech by default
//   --contracts <file>   the deployed contracts, deployments/196.json by default
//   --check-rpc <url>    who answers for X Layer's signature checks. A local copy has none, so there it is X Layer itself
//
// Ends with exit code 1 if anything does not hold.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  concatHex, createPublicClient, decodeFunctionData, defineChain, formatEther, formatUnits, getAddress, hexToBytes, http, isAddress, isAddressEqual, isHash, keccak256, parseAbi, parseEventLogs, toHex, zeroAddress, zeroHash,
  type Address, type Hex,
} from "viem";
import { NETWORK, type QuantumContracts } from "../courier/src/config.ts";
import { accountAbi, accountAddress, executeDigest, factoryAbi, type Approval, type Call, type FirstKeys } from "../kit/src/account.ts";
import { DAILY, RECOVERY, isSigned, networkCheck, type KeyKind } from "../kit/src/keys.ts";
import { readTradingKeys } from "../kit/src/ledger.ts";
import { closeDigest, payoutOf, perpsAbi, positionOf, priceDecimals, resultsIn, type Ledger } from "../kit/src/perps.ts";

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { rpc: { type: "string", default: "https://rpc.xlayer.tech" }, "check-rpc": { type: "string" }, contracts: { type: "string" }, account: { type: "string" }, nonce: { type: "string" } },
});
const stop = (why: string): never => { console.error(why); process.exit(1); };
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const PUBLIC = "https://rpc.xlayer.tech";
const isLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(options.rpc);
const checkRpc = options["check-rpc"] ?? (isLocal ? PUBLIC : options.rpc);
const at = (url: string) => createPublicClient({
  chain: defineChain({ id: NETWORK.chainId, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: [url] } } }),
  transport: http(url, { timeout: 30_000, retryCount: 5, retryDelay: 800 }),
});
const chain = at(options.rpc), xlayer = at(checkRpc);

const file = options.contracts ? resolve(options.contracts) : here("../deployments/196.json");
if (!existsSync(file)) stop(`There is no ${file}. Name the file with the deployed contracts: --contracts <file>`);
const contracts: QuantumContracts = JSON.parse(readFileSync(file, "utf8"));

const say = (text = "") => console.log(text);
const row = (name: string, value: string) => say(`  ${name.padEnd(15)} ${value}`);
let wrong = 0;
const hold = (what: string, holds: boolean) => { if (!holds) wrong++; say(`  ${holds ? "yes" : "NO "}  ${what}`); };
const count = (value: number | bigint) => value.toLocaleString("en-US");
const time = (seconds: bigint) => `${new Date(Number(seconds) * 1000).toISOString().replace("T", " ").slice(0, 19)} UTC`;
const KEY = {
  [DAILY]: { name: "daily key", scheme: "ML-DSA-65 (FIPS 204)", hash: "dailyKeyHash", precompile: "0x786c617965720000000000000000000000000100" },
  [RECOVERY]: { name: "recovery key", scheme: "SLH-DSA-SHA2-128s (FIPS 205)", hash: "recoveryKeyHash", precompile: "0x786c617965720000000000000000000000000101" },
} as const;

/** Whether X Layer says 1 to a signature. */
const accepts = async (kind: KeyKind, publicKey: Hex, digest: Hex, signature: Hex) => BigInt((await xlayer.call(networkCheck(kind, publicKey, digest, signature))).data ?? "0x0") === 1n;
/** The same bytes with one bit the other way round, somewhere. */
function bend(signature: Hex): { bent: Hex; place: number } {
  const bytes = hexToBytes(signature), place = Math.floor(Math.random() * bytes.length);
  bytes[place] ^= 1 << Math.floor(Math.random() * 8);
  return { bent: toHex(bytes), place };
}

type Signed = { account: Address; calls: Call[]; approval: Approval; first?: FirstKeys };
/** The signed batch as it went over the wire. */
function signedIn(to: Address | null, input: Hex): Signed | null {
  if (!to) return null;
  try {
    if (isAddressEqual(to, contracts.factory)) {
      const { functionName, args } = decodeFunctionData({ abi: factoryAbi, data: input });
      if (functionName !== "createAndExecute") return null;
      const first = { dailyKeyHash: args[0], recoveryKeyHash: args[1] };
      return { account: accountAddress({ chainId: NETWORK.chainId, ...contracts }, first), calls: [...args[2]], approval: args[3] as Approval, first };
    }
    const { functionName, args } = decodeFunctionData({ abi: accountAbi, data: input });
    return functionName === "execute" ? { account: getAddress(to), calls: [...args[0]], approval: args[1] as Approval } : null;
  } catch { return null; }
}

/** What the account held when a transaction reached it: the state of the block before, and what earlier transactions in the same block changed. */
async function heldBefore(account: Address, key: KeyKind, block: bigint, index: number): Promise<{ keyHash: Hex; epoch: bigint }> {
  const own = { address: account, abi: accountAbi, blockNumber: block - 1n } as const;
  const [before, epochBefore, logs] = await Promise.all([
    chain.readContract({ ...own, functionName: KEY[key].hash }), chain.readContract({ ...own, functionName: "epochOf", args: [key] }),
    chain.getContractEvents({ address: account, abi: accountAbi, fromBlock: block, toBlock: block }),
  ]);
  let [keyHash, epoch] = [before, epochBefore];
  for (const { eventName, args, transactionIndex } of logs) {
    if (transactionIndex >= index) continue;
    if (eventName === (key === DAILY ? "DailyKeyReplaced" : "RecoveryKeyReplaced")) keyHash = (args as { keyHash: Hex }).keyHash;
    if (eventName === "SignaturesVoided" && (args as { key: number }).key === key) epoch = (args as { epoch: bigint }).epoch;
  }
  return { keyHash, epoch };
}

async function checkTransaction(hash: Hex) {
  const [transaction, result] = await Promise.all([chain.getTransaction({ hash }), chain.getTransactionReceipt({ hash })]).catch(() => stop(`${options.rpc} does not know the transaction ${hash}`));
  const signed = signedIn(transaction.to, transaction.input);
  if (!signed) {
    const inside = parseEventLogs({ abi: accountAbi, eventName: "Executed", logs: result.logs })[0];
    if (inside) stop(`An account at ${inside.address} acted in this transaction, but inside a call of another contract. This script reads batches that were delivered directly`);
    stop("This transaction carries nothing that a quantum account signed");
  }
  const { account, calls, approval, first } = signed!, { key, publicKey, signature } = approval, kind = KEY[key], block = result.blockNumber;
  const number = await chain.readContract({ address: contracts.factory, abi: factoryAbi, functionName: "numberOf", args: [account] });
  if (!number) stop(`${account} was not made by the factory ${contracts.factory}`);

  const made = parseEventLogs({ abi: factoryAbi, eventName: "AccountCreated", logs: result.logs }).some(({ args }) => isAddressEqual(args.account, account));
  const [{ timestamp }, held, crossedOff] = await Promise.all([
    chain.getBlock({ blockNumber: block }),
    // An account that was made in this very transaction starts with the keys its address was worked out from.
    made && first ? { keyHash: first[kind.hash], epoch: 0n } : heldBefore(account, key, block, result.transactionIndex),
    chain.readContract({ address: account, abi: accountAbi, functionName: "isNonceUsed", args: [key, approval.nonce] }),
  ]);
  const digest = executeDigest({ chainId: NETWORK.chainId, account, calls, nonce: approval.nonce, deadline: approval.deadline, courier: approval.courier, epoch: held.epoch });
  const noted = parseEventLogs({ abi: accountAbi, eventName: "Executed", logs: result.logs }).find(({ address, args }) => isAddressEqual(address, account) && args.nonce === approval.nonce)?.args.digest;

  say(`Transaction ${hash}\n`);
  row("Carried out", `${time(timestamp)}, block ${count(block)}`);
  row("Account", `${account}, number ${count(number)}${made ? ", created in this transaction" : ""}`);
  row("Delivered by", `${getAddress(result.from)}, who paid ${formatEther(result.gasUsed * result.effectiveGasPrice)} OKB for ${count(result.gasUsed)} gas`);
  row("Signed with", `the ${kind.name}, ${kind.scheme}`);
  row("Signature", `${count((signature.length - 2) / 2)} bytes, public key ${count((publicKey.length - 2) / 2)} bytes`);
  row("Good for", `${approval.courier === zeroAddress ? "anybody" : `${approval.courier} alone`} to deliver, until ${time(approval.deadline)}`);
  calls.forEach(({ target, value, data }, i) => row(i ? "" : "Signed calls", `${target}  ${data === "0x" ? "no data" : `${data.slice(0, 10)} and ${count((data.length - 10) / 2)} bytes`}${value ? `, ${formatEther(value)} OKB` : ""}`));
  row("Digest", `${digest}  (EIP-712, epoch ${held.epoch})`);
  say();

  const { bent, place } = bend(signature);
  const [accepted, bentAccepted] = await Promise.all([accepts(key, publicKey, digest, signature), accepts(key, publicKey, digest, bent)]);
  hold("The transaction went through", result.status === "success");
  hold(`The public key is the one the account held for its ${kind.name} (keccak256 ${held.keyHash})`, keccak256(publicKey) === held.keyHash);
  hold("The signed calls give the digest that the account wrote down when it carried them out", noted === digest);
  hold("X Layer's SDK accepts the signature, worked out on this computer", isSigned(key, publicKey, digest, signature));
  hold(`X Layer accepts it too (eth_call to ${kind.precompile} at ${checkRpc})`, accepted);
  hold(`With one bit changed, in byte ${count(place)}, the SDK refuses it`, !isSigned(key, publicKey, digest, bent));
  hold("With the same bit changed X Layer refuses it", !bentAccepted);
  hold("The account has crossed off the nonce, so nobody can use the signature again", crossedOff);
  if (contracts.perps) for (const call of calls) await checkSettled(call, result.logs, { chainId: NETWORK.chainId, address: contracts.perps });
}

const ENDS = ["closed by the trader", "liquidated", "hit the ceiling", "closed with the season"];
/** The finished positions in a call of the desk: each one is held against its trader's own signatures and worked out once more. */
async function checkSettled(call: Call, logs: Parameters<typeof parseEventLogs>[0]["logs"], ledger: Ledger) {
  const results = resultsIn(call, ledger);
  if (!results) return;
  const settled = parseEventLogs({ abi: perpsAbi, eventName: "Settled", logs }).filter(({ address }) => isAddressEqual(address, ledger.address));
  const keys = new Map(await Promise.all([...new Set(results.map(({ order }) => order.account))].map(async (account) => [account, await readTradingKeys(chain, ledger, account)] as const)));
  say(`\n${count(results.length)} finished ${results.length === 1 ? "position" : "positions"} of Quantum Perps in it, in UNSDT, which is paper`);
  const dollars = (units: bigint) => Number(formatUnits(units, 6)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  for (const { order, orderKey, orderSignature, close, entry, exit, end } of results) {
    const position = positionOf(order, ledger), known = keys.get(order.account)!, noted = settled.find(({ args }) => args.position === position)?.args;
    say();
    row("Position", position);
    row("Trader", order.account);
    row("Order", `${order.long ? "long" : "short"} ${order.market} ${order.leverage}x with ${dollars(order.collateral)}, ceiling ${order.ceiling}x`);
    row("Result", `from ${formatUnits(entry, priceDecimals(order.market))} to ${formatUnits(exit, priceDecimals(order.market))}, ${ENDS[end]}, paid ${dollars(noted?.payout ?? 0n)}`);
    const signed = [{ what: "order", key: orderKey, digest: position, signature: orderSignature }, ...(close ? [{ what: "close", key: close.key, digest: closeDigest(position, close.signedAt, ledger), signature: close.signature }] : [])];
    for (const { what, key, digest, signature } of signed) {
      const { publicKey } = known[key];
      hold(`The ${what} is signed with trading key ${key + 1} of this account, says the SDK, and X Layer says so too`, isSigned(DAILY, publicKey, digest, signature) && await accepts(DAILY, publicKey, digest, signature));
    }
    hold("These prices give the payout that the ledger wrote down, to the last digit", noted !== undefined && payoutOf(order, entry, exit).payout === noted.payout);
  }
}

type Artifact = { deployedBytecode: { object: Hex; immutableReferences?: Record<string, { start: number; length: number }[]> } };
/** Whether code on chain is what was built here, apart from the addresses its constructor wrote into it. */
function isBuilt(code: Hex | undefined, name: string): boolean | null {
  const path = here(`../contracts/out/${name}.sol/${name}.json`);
  if (!existsSync(path)) return null;
  const { object, immutableReferences = {} } = (JSON.parse(readFileSync(path, "utf8")) as Artifact).deployedBytecode;
  let plain = code ?? "0x";
  for (const { start, length } of Object.values(immutableReferences).flat()) plain = `${plain.slice(0, 2 + start * 2)}${"0".repeat(length * 2)}${plain.slice(2 + (start + length) * 2)}` as Hex;
  return plain === object;
}

async function checkAccount(account: Address) {
  const own = { address: account, abi: accountAbi } as const;
  const [number, all, code, accountCode, factoryCode, named] = await Promise.all([
    chain.readContract({ address: contracts.factory, abi: factoryAbi, functionName: "numberOf", args: [account] }), chain.readContract({ address: contracts.factory, abi: factoryAbi, functionName: "accountCount" }),
    chain.getCode({ address: account }), chain.getCode({ address: contracts.implementation }), chain.getCode({ address: contracts.factory }),
    chain.readContract({ address: contracts.factory, abi: factoryAbi, functionName: "implementation" }),
  ]);
  if (!number) stop(`${account} was not made by the factory ${contracts.factory}. An account that has not acted yet does not exist on X Layer, it can only receive`);
  const [dailyKeyHash, recoveryKeyHash, daily, recovery, nextAt, window, balance, { timestamp }] = await Promise.all([
    chain.readContract({ ...own, functionName: "dailyKeyHash" }), chain.readContract({ ...own, functionName: "recoveryKeyHash" }),
    chain.readContract({ ...own, functionName: "epochOf", args: [DAILY] }), chain.readContract({ ...own, functionName: "epochOf", args: [RECOVERY] }),
    chain.readContract({ ...own, functionName: "nextKeysAt" }), chain.readContract({ ...own, functionName: "NEW_KEYS_WINDOW" }), chain.getBalance({ address: account }), chain.getBlock(),
  ]);
  const epoch = (value: bigint) => (value ? value.toString() : "0, nothing was ever voided");
  say(`Account ${account}\n`);
  row("Number", `${count(number)} of ${count(all)} made by ${contracts.factory}`);
  row("Balance", `${formatEther(balance)} OKB`);
  row("Daily key", dailyKeyHash === zeroHash ? "switched off" : `${dailyKeyHash}  (keccak256 of the ${KEY[DAILY].scheme} public key)`);
  row("Recovery key", `${recoveryKeyHash}  (keccak256 of the ${KEY[RECOVERY].scheme} public key)`);
  row("Epochs", `daily ${epoch(daily)}`);
  row("", `recovery ${epoch(recovery)}`);
  row("New keys", !nextAt || timestamp > nextAt + window ? "none asked for" : `asked for, they can take over ${timestamp < nextAt ? `from ${time(nextAt)}` : `now, until ${time(nextAt + window)}`}`);
  if (options.nonce) {
    const nonce = BigInt(options.nonce);
    const used = await Promise.all([DAILY, RECOVERY].map((key) => chain.readContract({ ...own, functionName: "isNonceUsed", args: [key, nonce] })));
    row("Nonce", `${used[0] ? "used or voided" : "free"} for the daily key, ${used[1] ? "used or voided" : "free"} for the recovery key`);
  }
  say();

  hold(`Its code is a plain proxy to ${contracts.implementation} (ERC-1167), which nobody can change`, code?.toLowerCase() === concatHex(["0x363d3d373d3d3d363d73", contracts.implementation, "0x5af43d82803e903d91602b57fd5bf3"]).toLowerCase());
  hold("The factory names the same account code", isAddressEqual(named, contracts.implementation));
  const same = [isBuilt(accountCode, "QuantumAccount"), isBuilt(factoryCode, "QuantumFactory")];
  if (same.includes(null)) say("  --   Build the contracts to compare the code with the sources: npm run test:contracts");
  else hold("The account code and the factory are what contracts/src compiles to", same.every(Boolean));
  if (isAddressEqual(accountAddress({ chainId: NETWORK.chainId, ...contracts }, { dailyKeyHash, recoveryKeyHash }), account)) hold("The address follows from these two keys", true);
  else say("  --   Its keys were replaced since it was created, the address follows from its first two");
  const switches = await Promise.all([3n, 4n].map((bit) => xlayer.readContract({ address: "0x786C617965720000000000000000000000000000", abi: parseAbi(["function getFeatureEnabled(uint256 bit) view returns (bool enabled, bytes32[] configValues)"]), functionName: "getFeatureEnabled", args: [bit] })));
  hold("X Layer's checks for both kinds of signature are switched on", switches.every(([enabled]) => enabled));
}

if (options.account) {
  if (!isAddress(options.account, { strict: false })) stop(`${options.account} is not an address`);
  await checkAccount(getAddress(options.account));
} else {
  if (!isHash(positionals[0] ?? "")) stop("Name a transaction: npm run verify -- 0x<transaction>\nOr an account:       npm run verify -- --account 0x<account>");
  await checkTransaction(positionals[0] as Hex);
}
say(wrong ? `\n${wrong} of the points above ${wrong === 1 ? "does" : "do"} not hold` : "\nEverything holds");
process.exit(wrong ? 1 : 0);
