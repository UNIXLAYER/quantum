import assert from "node:assert/strict";
import type { Server } from "node:http";
import { after, before } from "node:test";
import { encodeAbiParameters, encodeFunctionData, parseAbi, parseEther, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { accountAbi, accountAddress, approve, toWire, type Call } from "../../kit/src/account.ts";
import { DAILY, dailyKey, dailySeed, keyHash, newPhrase, recoveryKey, type KeyKind, type QuantumKey } from "../../kit/src/keys.ts";
import { coinPriceFrom, conditionsAbi } from "../../kit/src/orders.ts";
import { copyLimits, deployQuantum, localCourier, startFork, vouch, type Copy } from "../../scripts/fork.ts";
import { NETWORK, type Limits, type QuantumContracts } from "../src/config.ts";
import { Courier, type Setup } from "../src/courier.ts";
import { serve } from "../src/server.ts";
import { Store, type OrderState } from "../src/store.ts";

/**
 * What the courier's tests share: a copy of X Layer, the quantum contracts and the courier on it, owners with real
 * keys, and the same requests the site makes. Every test file has a copy of its own.
 */

/** Not the block of the contract tests: forge and anvil both keep what they read of a block, in files that exclude each other. */
const FORK_BLOCK = 79_917_100;
export const OKB: Address = `0x${"00".repeat(20)}`;
export let copy: Copy, contracts: QuantumContracts, courier: Courier, api: string;
let node: { kill: () => void }, server: Server;
/** What the courier keeps, to look behind its answers. */
export const store = new Store(":memory:");

export type Owner = { account: Address; daily: QuantumKey; recovery: QuantumKey; keys: { dailyKeyHash: Hex; recoveryKeyHash: Hex }; phrase: string };
export async function owner(funds = "20"): Promise<Owner> {
  const phrase = newPhrase(), daily = dailyKey(dailySeed(phrase)), recovery = recoveryKey(phrase);
  const keys = { dailyKeyHash: keyHash(daily), recoveryKeyHash: keyHash(recovery) };
  const account = accountAddress({ chainId: NETWORK.chainId, ...contracts }, keys);
  await copy.setBalance({ address: account, value: parseEther(funds) });
  return { account, daily, recovery, keys, phrase };
}

export const clock = async () => (await copy.getBlock()).timestamp;
export async function post(path: string, body: unknown, session?: string): Promise<{ status: number; [key: string]: unknown }> {
  const response = await fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, ...(await response.json()) };
}
export const epochOf = (account: Address, key: KeyKind = DAILY) => copy.readContract({ address: account, abi: accountAbi, functionName: "epochOf", args: [key] }).catch(() => 0n);
export async function signed(who: Owner, calls: Call[], more: { key?: QuantumKey; life?: number; courier?: Address; nonce?: bigint } = {}) {
  const deadline = (await clock()) + BigInt(more.life ?? 600), key = more.key ?? who.daily;
  return toWire({ calls, approval: approve(key, { chainId: NETWORK.chainId, account: who.account, calls, deadline, courier: more.courier, nonce: more.nonce, epoch: await epochOf(who.account, key.kind) }) });
}
/** An order only counts from the wallet of the courier that keeps it. */
export const order = (who: Owner, calls: Call[], more: { life?: number; nonce?: bigint } = {}) => signed(who, calls, { ...more, courier: courier.address });
export async function deliver(who: Owner, calls: Call[], more?: { key?: QuantumKey }) {
  const answer = await post("/v1/deliver", { account: who.account, keys: who.keys, signed: await signed(who, calls, more) });
  if (answer.status !== 200) return { error: answer.error as string };
  const receipt = await copy.waitForTransactionReceipt({ hash: answer.hash as Hex });
  assert.equal(receipt.status, "success");
  return { receipt };
}

export const abi = parseAbi([
  "struct LaunchParams { string name; string symbol; string metaURI; address quote; address feeRecipient; uint16 buyTaxBps; uint16 sellTaxBps; uint16 holderShareBps; uint16 burnShareBps; bytes path; uint256 minQuote; }",
  "function launch(LaunchParams params) payable returns (address token, bytes32 poolId)",
  "function allTokens(uint256) view returns (address)",
  "function tokenCount() view returns (uint256)",
  "function poolIdOf(address) view returns (bytes32)",
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
]);

export async function launch(who: Owner): Promise<{ coin: Address; poolId: Hex }> {
  const index = await copy.readContract({ address: NETWORK.pairFactory, abi, functionName: "tokenCount" });
  const params = { name: "Horse", symbol: "HORSE", metaURI: "", quote: OKB, feeRecipient: who.account, buyTaxBps: 200, sellTaxBps: 200, holderShareBps: 0, burnShareBps: 0, path: "0x" as Hex, minQuote: 0n };
  const { error } = await deliver(who, [{ target: NETWORK.pairFactory, value: parseEther("0.5"), data: encodeFunctionData({ abi, functionName: "launch", args: [params] }) }]);
  assert.equal(error, undefined);
  const coin = await copy.readContract({ address: NETWORK.pairFactory, abi, functionName: "allTokens", args: [index] });
  await copy.increaseTime({ seconds: 60 });
  await copy.mine({ blocks: 1 });
  return { coin, poolId: await copy.readContract({ address: NETWORK.pairFactory, abi, functionName: "poolIdOf", args: [coin] }) };
}

const pair = [{ type: "address" }, { type: "uint256" }] as const;
const swapType = [{ type: "tuple", components: [{ type: "tuple", name: "key", components: [{ type: "address", name: "a" }, { type: "address", name: "b" }, { type: "uint24", name: "fee" }, { type: "int24", name: "spacing" }, { type: "address", name: "hooks" }] }, { type: "bool", name: "buy" }, { type: "uint128", name: "amountIn" }, { type: "uint128", name: "minOut" }, { type: "bytes", name: "data" }] }] as const;
export function trade(coin: Address, buy: boolean, amountIn: bigint, minOut = 1n): Call[] {
  const steps = [
    encodeAbiParameters(swapType, [{ key: { a: OKB, b: coin, fee: 0, spacing: 200, hooks: NETWORK.pairHook }, buy, amountIn, minOut, data: "0x" }]),
    encodeAbiParameters(pair, [buy ? OKB : coin, amountIn]), encodeAbiParameters(pair, [buy ? coin : OKB, minOut]),
  ];
  const input = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], ["0x060c0f", steps]);
  const swap: Call = { target: NETWORK.router, value: buy ? amountIn : 0n, data: encodeFunctionData({ abi, functionName: "execute", args: ["0x10", [input], 4_000_000_000n] }) };
  return buy ? [swap] : [
    { target: coin, value: 0n, data: encodeFunctionData({ abi, functionName: "approve", args: [NETWORK.permit2, amountIn] }) },
    { target: NETWORK.permit2, value: 0n, data: encodeFunctionData({ abi, functionName: "approve", args: [coin, NETWORK.router, amountIn, 281_474_976_710_655] }) },
    swap,
  ];
}
export const held = (coin: Address, who: Address) => copy.readContract({ address: coin, abi, functionName: "balanceOf", args: [who] });
export const priceOf = async (poolId: Hex) => coinPriceFrom(await copy.readContract({ address: contracts.conditions, abi: conditionsAbi, functionName: "sqrtPriceOf", args: [poolId] }), 18);

/** Lets blocks pass and the courier look at its orders until one of them is where it should be. */
export async function reaches(account: Address, note: string, state: OrderState) {
  const now = () => store.ordersOf(account).find((order) => order.note === note)?.state;
  for (let round = 0; round < 60 && now() !== state; round++) {
    await copy.mine({ blocks: 1 });
    await courier.tick();
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.equal(now(), state, note);
}

/** Another courier on the same copy, with limits and books of its own. */
export function another(limits: Partial<Limits> = {}, more: Partial<Setup> = {}): { courier: Courier; books: Store } {
  const books = more.store ?? new Store(":memory:");
  return { books, courier: new Courier({ rpc: copy.chain.rpcUrls.default.http[0], wallet: localCourier, contracts, beforeCheck: vouch(copy), pollingInterval: 50, ...more, store: books, limits: { ...copyLimits, ...limits } }) };
}

export const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** An address nobody has seen before. */
export const anywhere = (): Address => privateKeyToAddress(generatePrivateKey());
/** The smallest thing an account can do: hand somebody one wei. */
export const pay = (to = anywhere(), value = 1n): Call[] => [{ target: to, value, data: "0x" }];
/** Leaves an order with a courier directly, and looks it up again. */
export async function leave({ courier: at, books }: { courier: Courier; books: Store }, who: Owner, calls: Call[], { caller = "home", nonce }: { caller?: string; nonce?: bigint } = {}) {
  const id = await at.placeOrder({ account: who.account, keys: who.keys, signed: await order(who, calls, { nonce }), note: "", caller });
  return () => books.ordersOf(who.account).find((one) => one.id === id)!;
}
/** Lets a block and a round of a courier pass until something is so. */
export async function until(at: Courier, so: () => boolean) {
  for (let round = 0; round < 60 && !so(); round++) {
    await copy.mine({ blocks: 1 });
    await at.tick();
    await pause(50);
  }
  assert.ok(so(), "it did not come to that");
}

/** Starts it all before the tests of a file. */
export const begin = (port: number) => {
  before(async () => {
    const fork = await startFork({ port, block: FORK_BLOCK });
    ({ copy, node } = fork);
    // The copy keeps today's date, or every signature would be far in its future.
    await copy.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000)) });
    contracts = await deployQuantum(copy);
    courier = new Courier({ rpc: fork.rpc, wallet: localCourier, contracts, store, beforeCheck: vouch(copy), pollingInterval: 50, limits: copyLimits });
    server = serve(courier, { origins: ["http://localhost:3074"] });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => { server?.close(); node?.kill(); });
};
