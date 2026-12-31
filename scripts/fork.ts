import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  concatHex, createTestClient, createWalletClient, defineChain, encodeAbiParameters, encodeFunctionData, getAddress, getContractAddress, http, keccak256, parseEther, publicActions, stringToHex, walletActions,
  type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ML_DSA_65, NETWORK, type QuantumContracts } from "../courier/src/config.ts";
import { accountAddress, factoryAbi } from "../kit/src/account.ts";
import { dailyKey, dailySeed, keyHash, newPhrase, recoveryKey } from "../kit/src/keys.ts";

/**
 * A copy of X Layer on this computer, with the quantum contracts deployed on it.
 *
 * The copy runs an ordinary EVM without X Layer's signature checks, so two
 * stand-ins sit at their addresses. They say yes only to what was checked here
 * first, with X Layer's own SDK. The real checks are asked in kit/test/network.test.ts.
 */

const SLH_DSA_128S: Address = "0x786c617965720000000000000000000000000101";
/** Exists on the copy only, and pays for nothing real. */
export const localCourier = privateKeyToAccount(keccak256(stringToHex("UNIX courier on a local copy of X Layer")));
/** Gas on the copy costs fifty times what it does on X Layer, and everybody here is one caller. */
export const copyLimits = {
  perCallerDay: parseEther("2"), perDay: parseEther("2"), dailyOrderWei: parseEther("1"), dailyRecoveryWei: parseEther("2"), dailyTrustedWei: parseEther("1"),
  perCaller: 2_000, newPerCaller: 500, recoveriesPerCaller: 500, triesPerCaller: 500, ordersPerCaller: 2_000, poorOrders: 500,
};
const DEPLOYER: Address = "0x000000000000000000000000000000005afe0001";

const artifact = (file: string, name = file): { bytecode: Hex; code: Hex } => {
  const { bytecode, deployedBytecode } = JSON.parse(readFileSync(new URL(`../contracts/out/${file}.sol/${name}.json`, import.meta.url), "utf8"));
  return { bytecode: bytecode.object, code: deployedBytecode.object };
};

export function connect(rpc: string) {
  const chain = defineChain({ id: NETWORK.chainId, name: "X Layer copy", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: [rpc] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } });
  return createTestClient({ chain, mode: "anvil", transport: http(rpc, { timeout: 60_000 }), pollingInterval: 200 }).extend(publicActions).extend(walletActions);
}
export type Copy = ReturnType<typeof connect>;

export async function startFork({ port, from = "https://xlayerrpc.okx.com", block, blockTime }: { port: number; from?: string; block?: number; blockTime?: number }): Promise<{ rpc: string; copy: Copy; node: ChildProcess }> {
  const rpc = `http://127.0.0.1:${port}`;
  const node = spawn("anvil", ["--fork-url", from, "--port", String(port), "--chain-id", String(NETWORK.chainId), "--silent", "--retries", "8", "--fork-retry-backoff", "500", ...(block ? ["--fork-block-number", String(block)] : []), ...(blockTime ? ["--block-time", String(blockTime)] : [])], { stdio: ["ignore", "ignore", "inherit"] });
  const copy = connect(rpc);
  for (let tries = 0; !(await copy.getChainId().catch(() => 0)); tries++) {
    if (tries > 300 || node.exitCode !== null) throw new Error("The copy of X Layer did not start");
    await new Promise((done) => setTimeout(done, 100));
  }
  return { rpc, copy, node };
}

/** Puts the stand-ins and our contracts on the copy. Their addresses are the same every time. */
export async function deployQuantum(copy: Copy): Promise<QuantumContracts> {
  const { code } = artifact("Base", "StandIn");
  for (const address of [ML_DSA_65, SLH_DSA_128S]) await copy.setCode({ address, bytecode: code });
  await copy.setBalance({ address: DEPLOYER, value: parseEther("10") });
  await copy.setBalance({ address: localCourier.address, value: parseEther("10") });
  await copy.impersonateAccount({ address: DEPLOYER });
  const poolManager = encodeAbiParameters([{ type: "address" }], [NETWORK.poolManager]);
  for (const data of [artifact("QuantumFactory").bytecode, `${artifact("OrderConditions").bytecode}${poolManager.slice(2)}` as Hex]) {
    await byDeployer(copy, { data });
  }
  const factory = getContractAddress({ from: DEPLOYER, nonce: 0n });
  return { factory: getAddress(factory), implementation: getContractAddress({ from: factory, nonce: 2n }), conditions: getContractAddress({ from: DEPLOYER, nonce: 1n }) };
}

async function byDeployer(copy: Copy, transaction: { to?: Address; data: Hex }) {
  const wallet = createWalletClient({ chain: copy.chain, account: DEPLOYER, transport: http(copy.chain.rpcUrls.default.http[0]) });
  const receipt = await copy.waitForTransactionReceipt({ hash: await wallet.sendTransaction({ account: DEPLOYER, gas: 8_000_000n, ...transaction }) });
  if (receipt.status !== "success") throw new Error("Our contracts could not be set up on the copy");
  return receipt;
}

export type LocalSeason = { ledger: Address; desk: Address; block: number };
/** Opens a season of Quantum Perps on the copy. Its desk is made for this copy alone, and the seed goes into a file for the service. */
export async function openSeason(copy: Copy, contracts: QuantumContracts, { end, seedFile }: { end: number; seedFile: string }): Promise<LocalSeason> {
  const phrase = newPhrase(), seed = dailySeed(phrase), keys = { dailyKeyHash: keyHash(dailyKey(seed)), recoveryKeyHash: keyHash(recoveryKey(phrase)) };
  const desk = accountAddress({ chainId: NETWORK.chainId, ...contracts }, keys);
  await byDeployer(copy, { to: contracts.factory, data: encodeFunctionData({ abi: factoryAbi, functionName: "create", args: [keys.dailyKeyHash, keys.recoveryKeyHash] }) });
  const start = (await copy.getBlock()).timestamp;
  const terms = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }], [contracts.factory, desk, start, BigInt(end)]);
  const { contractAddress, blockNumber } = await byDeployer(copy, { data: concatHex([artifact("QuantumPerps").bytecode, terms]) });
  writeFileSync(seedFile, Buffer.from(seed).toString("hex"), { mode: 0o600 });
  return { ledger: getAddress(contractAddress!), desk, block: Number(blockNumber) };
}

/** Tells a stand-in that a signature was checked and holds. */
export const vouch = (copy: Copy) => async ({ to, data }: { to: Hex; data: Hex }) => {
  const index = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [keccak256(data), 0n]));
  await copy.setStorageAt({ address: to, index, value: `0x${"00".repeat(31)}01` });
};
