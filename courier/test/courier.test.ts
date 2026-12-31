import assert from "node:assert/strict";
import type { Server } from "node:http";
import { after, before, test } from "node:test";
import { encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, parseEther, toHex, type Address, type Hex } from "viem";
import { accountAbi, accountAddress, approve, messageDigest, sessionHash, toWire, type Call } from "../../kit/src/account.ts";
import { DAILY, dailyKey, dailySeed, keyHash, newPhrase, recoveryKey, signDigest, type KeyKind, type QuantumKey } from "../../kit/src/keys.ts";
import { coinPriceFrom, conditionsAbi, whenAfter, whenAtLeast, whenAtMost } from "../../kit/src/orders.ts";
import { copyLimits, deployQuantum, localCourier, startFork, vouch, type Copy } from "../../scripts/fork.ts";
import { NETWORK, type QuantumContracts } from "../src/config.ts";
import { Courier } from "../src/courier.ts";
import { serve } from "../src/server.ts";
import { Store } from "../src/store.ts";

/** The courier against a copy of X Layer, through the same requests the site makes. */

const FORK_BLOCK = 79_917_000;
const OKB: Address = `0x${"00".repeat(20)}`;
let copy: Copy, node: { kill: () => void }, contracts: QuantumContracts, courier: Courier, server: Server, api: string;

type Owner = { account: Address; daily: QuantumKey; recovery: QuantumKey; keys: { dailyKeyHash: Hex; recoveryKeyHash: Hex }; phrase: string };
async function owner(funds = "20"): Promise<Owner> {
  const phrase = newPhrase(), daily = dailyKey(dailySeed(phrase)), recovery = recoveryKey(phrase);
  const keys = { dailyKeyHash: keyHash(daily), recoveryKeyHash: keyHash(recovery) };
  const account = accountAddress({ chainId: NETWORK.chainId, ...contracts }, keys);
  await copy.setBalance({ address: account, value: parseEther(funds) });
  return { account, daily, recovery, keys, phrase };
}

const clock = async () => (await copy.getBlock()).timestamp;
async function post(path: string, body: unknown, session?: string): Promise<{ status: number; [key: string]: unknown }> {
  const response = await fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) }, body: JSON.stringify(body) });
  return { status: response.status, ...(await response.json()) };
}
const epochOf = (account: Address, key: KeyKind = DAILY) => copy.readContract({ address: account, abi: accountAbi, functionName: "epochOf", args: [key] }).catch(() => 0n);
async function signed(who: Owner, calls: Call[], more: { key?: QuantumKey; life?: number; courier?: Address; nonce?: bigint } = {}) {
  const deadline = (await clock()) + BigInt(more.life ?? 600), key = more.key ?? who.daily;
  return toWire({ calls, approval: approve(key, { chainId: NETWORK.chainId, account: who.account, calls, deadline, courier: more.courier, nonce: more.nonce, epoch: await epochOf(who.account, key.kind) }) });
}
/** An order only counts from the wallet of the courier that keeps it. */
const order = (who: Owner, calls: Call[], more: { life?: number; nonce?: bigint } = {}) => signed(who, calls, { ...more, courier: courier.address });
async function deliver(who: Owner, calls: Call[], more?: { key?: QuantumKey }) {
  const answer = await post("/v1/deliver", { account: who.account, keys: who.keys, signed: await signed(who, calls, more) });
  if (answer.status !== 200) return { error: answer.error as string };
  const receipt = await copy.waitForTransactionReceipt({ hash: answer.hash as Hex });
  assert.equal(receipt.status, "success");
  return { receipt };
}

const abi = parseAbi([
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

async function launch(who: Owner): Promise<{ coin: Address; poolId: Hex }> {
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
function trade(coin: Address, buy: boolean, amountIn: bigint, minOut = 1n): Call[] {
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
const held = (coin: Address, who: Address) => copy.readContract({ address: coin, abi, functionName: "balanceOf", args: [who] });
const priceOf = async (poolId: Hex) => coinPriceFrom(await copy.readContract({ address: contracts.conditions, abi: conditionsAbi, functionName: "sqrtPriceOf", args: [poolId] }), 18);

before(async () => {
  const fork = await startFork({ port: 8558, block: FORK_BLOCK });
  ({ copy, node } = fork);
  // The copy keeps today's date, or every signature would be far in its future.
  await copy.setNextBlockTimestamp({ timestamp: BigInt(Math.floor(Date.now() / 1000)) });
  contracts = await deployQuantum(copy);
  courier = new Courier({ rpc: fork.rpc, wallet: localCourier, contracts, store: new Store(":memory:"), beforeCheck: vouch(copy), pollingInterval: 50, limits: copyLimits });
  server = serve(courier, { origins: ["http://localhost:3074"] });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => { server?.close(); node?.kill(); });

test("creates an account, launches, buys, sells", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const { coin } = await launch(ana);
  assert.ok((await held(coin, ana.account)) > 0n);
  assert.equal((await deliver(budi, trade(coin, true, parseEther("1")))).error, undefined);
  const bought = await held(coin, budi.account);
  assert.equal((await deliver(budi, trade(coin, false, bought))).error, undefined);
  assert.equal(await held(coin, budi.account), 0n);
  const status = await courier.status();
  assert.equal(status.accounts, 2);
  assert.ok(status.ready);
});

test("refuses what an owner did not sign, and says why", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const pay = (value: string): Call[] => [{ target: budi.account, value: parseEther(value), data: "0x" }];
  const good = await signed(ana, pay("1"));
  const attempts: [string, unknown, RegExp][] = [
    ["a changed amount", { account: ana.account, keys: ana.keys, signed: { ...good, calls: [{ ...good.calls[0], value: "2" }] } }, /does not belong/],
    ["somebody else's account", { account: budi.account, keys: budi.keys, signed: good }, /does not belong/],
    ["keys of another account", { account: ana.account, keys: budi.keys, signed: good }, /no quantum account/],
    ["no keys for an account that does not exist", { account: ana.account, signed: good }, /no quantum account/],
    ["a contract nobody knows", { account: ana.account, keys: ana.keys, signed: await signed(ana, [{ target: getAddress("0x000000000000000000000000000000000000beef"), value: 0n, data: "0x12345678" }]) }, /only carries/],
    ["more than there is", { account: ana.account, keys: ana.keys, signed: await signed(ana, pay("21")) }, /enough OKB|would fail/],
    ["calls for another courier", { account: ana.account, keys: ana.keys, signed: await signed(ana, pay("1"), { courier: budi.account }) }, /another courier/],
    ["nonsense", { account: ana.account, signed: { calls: 1 } }, /could not be read/],
    ["no account", { signed: good }, /account is missing/],
  ];
  for (const [what, body, reason] of attempts) {
    const answer = await post("/v1/deliver", body);
    assert.equal(answer.status, 400, what);
    assert.match(String(answer.error), reason, what);
  }
  assert.equal((await post("/v1/deliver", { account: ana.account, keys: ana.keys, signed: good })).status, 200);
  await copy.mine({ blocks: 1 });
  assert.match(String((await post("/v1/deliver", { account: ana.account, signed: good })).error), /already carried out/);
});

test("only the recovery key hands on the fees of a coin", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const { poolId } = await launch(ana);
  const hand: Call[] = [{ target: NETWORK.pairHook, value: 0n, data: encodeFunctionData({ abi: parseAbi(["function setFeeRecipient(bytes32 poolId, address to)"]), args: [poolId, budi.account] }) }];
  assert.match((await deliver(ana, hand)).error ?? "", /recovery key/);
  assert.equal((await deliver(ana, hand, { key: ana.recovery })).error, undefined);
});

test("orders wait for their price, and nobody else can see them", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const { coin, poolId } = await launch(ana);
  const price = await priceOf(poolId);
  const amount = await held(coin, ana.account);
  const place = async (calls: Call[], note: string) => post("/v1/orders", { account: ana.account, keys: ana.keys, signed: await order(ana, calls, { life: 7 * 86_400 }), note });

  const profit = await place([whenAtLeast(contracts.conditions, poolId, price * 1.2, 18), ...trade(coin, false, amount / 2n)], "take profit");
  const loss = await place([whenAtMost(contracts.conditions, poolId, price * 0.5, 18), ...trade(coin, false, amount / 2n)], "stop loss");
  const later = await place([whenAfter(contracts.conditions, Number(await clock()) + 3_600), ...trade(coin, true, parseEther("0.1"))], "in an hour");
  assert.deepEqual([profit.status, loss.status, later.status], [200, 200, 200]);
  assert.match(String((await place(trade(coin, true, 1n), "no condition")).error), /starts with the condition/);
  // One that anybody could deliver is not kept: whoever delivers an order can also make its price.
  const open = await signed(ana, [whenAtMost(contracts.conditions, poolId, price * 0.5, 18), ...trade(coin, false, amount)]);
  assert.match(String((await post("/v1/orders", { account: ana.account, signed: open, note: "for anybody" })).error), /names the courier/);

  const until = Math.floor(Date.now() / 1000) + 3_600;
  const proof = async (who: Owner) => ({ account: ana.account, until, kind: 0, publicKey: toHex(who.daily.publicKey), signature: toHex(signDigest(who.daily, messageDigest({ chainId: 196, account: ana.account, hash: sessionHash(until), epoch: await epochOf(ana.account) }))) });
  assert.equal((await post("/v1/session", await proof(budi))).status, 400);
  const { session } = await post("/v1/session", await proof(ana)) as unknown as { session: string };
  const list = async (token: string) => fetch(`${api}/v1/orders`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await list("made up")).status, 400);
  const states = async () => Object.fromEntries(((await (await list(session)).json()) as { orders: { note: string; state: string; signed?: string }[] }).orders.map(({ note, state, signed }) => { assert.equal(signed, undefined); return [note, state]; }));

  await courier.tick();
  assert.deepEqual(await states(), { "take profit": "waiting", "stop loss": "waiting", "in an hour": "waiting" });

  // The coin gains more than a fifth: the profit is taken, the rest goes on waiting.
  assert.equal((await deliver(budi, trade(coin, true, parseEther("12")))).error, undefined);
  await copy.mine({ blocks: 1 });
  assert.ok((await priceOf(poolId)) > price * 1.2);
  await courier.tick();
  await copy.mine({ blocks: 1 });
  await courier.tick();
  assert.deepEqual(await states(), { "take profit": "done", "stop loss": "waiting", "in an hour": "waiting" });
  assert.equal(await held(coin, ana.account), amount - amount / 2n);

  // The owner takes one back on X Layer itself: no trust in the courier needed.
  const signedLoss = (courier as unknown as { setup: { store: Store } }).setup.store.ordersOf(ana.account).find(({ note }) => note === "stop loss")!;
  assert.equal((await deliver(ana, [{ target: ana.account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "voidNonce", args: [DAILY, BigInt(signedLoss.nonce)] }) }])).error, undefined);
  await copy.mine({ blocks: 1 });
  await courier.tick();
  assert.equal((await states())["stop loss"], "cancelled");

  await copy.increaseTime({ seconds: 3_601 });
  await copy.mine({ blocks: 1 });
  await courier.tick();
  await copy.mine({ blocks: 1 });
  await courier.tick();
  assert.equal((await states())["in an hour"], "done");
});

test("of two orders under one nonce only one goes through", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const { coin, poolId } = await launch(ana);
  const price = await priceOf(poolId), amount = await held(coin, ana.account), nonce = 4_711n;
  const place = async (calls: Call[], note: string) => post("/v1/orders", { account: ana.account, signed: await order(ana, calls, { nonce }), note });
  assert.equal((await place([whenAtLeast(contracts.conditions, poolId, price * 1.2, 18), ...trade(coin, false, amount)], "profit")).status, 200);
  assert.equal((await place([whenAtMost(contracts.conditions, poolId, price * 0.5, 18), ...trade(coin, false, amount)], "stop")).status, 200);
  assert.equal((await deliver(budi, trade(coin, true, parseEther("12")))).error, undefined);
  for (let round = 0; round < 3; round++) { await copy.mine({ blocks: 1 }); await courier.tick(); }
  assert.equal(await held(coin, ana.account), 0n);
  const kept = (courier as unknown as { setup: { store: Store } }).setup.store.ordersOf(ana.account);
  assert.deepEqual(Object.fromEntries(kept.map(({ note, state }) => [note, state])), { profit: "done", stop: "cancelled" });
});

test("the first thing an account ever does can be an order", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const { coin, poolId } = await launch(ana);
  const price = await priceOf(poolId);
  const placed = await post("/v1/orders", { account: budi.account, keys: budi.keys, signed: await order(budi, [whenAtLeast(contracts.conditions, poolId, price * 1.2, 18), ...trade(coin, true, parseEther("1"))]), note: "breakout" });
  assert.equal(placed.status, 200, String(placed.error));
  // The order can only come from the courier's own wallet, so the account is there before it.
  assert.ok(await copy.getCode({ address: budi.account }));
  assert.equal(await held(coin, budi.account), 0n);
  assert.equal((await deliver(ana, trade(coin, true, parseEther("12")))).error, undefined);
  await copy.mine({ blocks: 1 });
  await courier.tick();
  await copy.mine({ blocks: 1 });
  await courier.tick();
  assert.ok((await held(coin, budi.account)) > 0n);
  const { activity } = await (await fetch(`${api}/v1/activity?account=${budi.account}`)).json() as { activity: { note: string; state: string }[] };
  assert.deepEqual(activity.map(({ note, state }) => [note, state]), [["breakout", "done"], ["Account created on X Layer", "done"]]);
  assert.equal((await courier.status()).latest?.hash, (activity[0] as unknown as { hash: Hex }).hash);
});

test("orders die with the key that signed them", async () => {
  const ana = await owner();
  const { coin, poolId } = await launch(ana);
  const placed = await post("/v1/orders", { account: ana.account, signed: await order(ana, [whenAtMost(contracts.conditions, poolId, (await priceOf(poolId)) * 2, 18), ...trade(coin, true, parseEther("0.1"))]), note: "dip" });
  assert.equal(placed.status, 200);
  const next = dailyKey(dailySeed(ana.phrase, 1));
  assert.equal((await deliver(ana, [{ target: ana.account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "replaceDailyKey", args: [keyHash(next)] }) }], { key: ana.recovery })).error, undefined);
  await copy.mine({ blocks: 1 });
  await courier.tick();
  assert.equal((courier as unknown as { setup: { store: Store } }).setup.store.ordersOf(ana.account)[0].state, "cancelled");
});

test("keeps to its limits", async () => {
  const ana = await owner();
  const tight = new Courier({ rpc: copy.chain.rpcUrls.default.http[0], wallet: localCourier, contracts, store: new Store(":memory:"), beforeCheck: vouch(copy), pollingInterval: 50, limits: { ...copyLimits, perAccount: 2, gas: 900_000n } });
  const poor = new Courier({ rpc: copy.chain.rpcUrls.default.http[0], wallet: localCourier, contracts, store: new Store(":memory:"), beforeCheck: vouch(copy), pollingInterval: 50, limits: { ...copyLimits, perCallerDay: 1n } });
  const pay: Call[] = [{ target: localCourier.address, value: 1n, data: "0x" }];
  const once = async () => tight.deliver({ account: ana.account, keys: ana.keys, signed: await signed(ana, pay), note: "", caller: "somebody" });
  await copy.waitForTransactionReceipt({ hash: await once() });
  await copy.waitForTransactionReceipt({ hash: await once() });
  await assert.rejects(once, /Too many at once/);
  const cheap = async () => poor.deliver({ account: ana.account, keys: ana.keys, signed: await signed(ana, pay), note: "", caller: "somebody" });
  await copy.waitForTransactionReceipt({ hash: await cheap() });
  await assert.rejects(cheap, /paid enough gas from here/);
  const budi = await owner();
  const heavy: Call[] = [{ target: NETWORK.pairFactory, value: 0n, data: encodeFunctionData({ abi, functionName: "launch", args: [{ name: "Horse", symbol: "HORSE", metaURI: "x".repeat(2_000), quote: OKB, feeRecipient: budi.account, buyTaxBps: 200, sellTaxBps: 200, holderShareBps: 0, burnShareBps: 0, path: "0x", minQuote: 0n }] }) }];
  const signedHeavy = await signed(budi, heavy);
  await assert.rejects(tight.deliver({ account: budi.account, keys: budi.keys, signed: signedHeavy, note: "", caller: "else" }), /more gas than the courier pays for/);
});

test("takes orders only from accounts that can pay, and only so many", async () => {
  const ana = await owner(), poor = await owner("0");
  const { coin, poolId } = await launch(ana);
  const small = new Courier({ rpc: copy.chain.rpcUrls.default.http[0], wallet: localCourier, contracts, store: new Store(":memory:"), beforeCheck: vouch(copy), pollingInterval: 50, limits: { ...copyLimits, orders: 2, ordersPerCaller: 3 } });
  const dip = [whenAtMost(contracts.conditions, poolId, (await priceOf(poolId)) / 2, 18), ...trade(coin, true, parseEther("0.1"))];
  const place = async (who: Owner, caller: string) => small.placeOrder({ account: who.account, keys: who.keys, signed: await order(who, dip), note: "", caller });
  await assert.rejects(place(poor, "poor"), /does not hold enough OKB/);
  await place(ana, "home");
  await place(ana, "home");
  await assert.rejects(place(ana, "home"), /2 orders waiting/);
  await place(await owner(), "home");
  await assert.rejects(place(await owner(), "home"), /enough new orders from here/);
});

test("says when a wallet of the owner's own can still carry it", async () => {
  const ana = await owner();
  const odd: Call[] = [{ target: NETWORK.poolManager, value: 0n, data: "0x12345678" }];
  const answer = await post("/v1/deliver", { account: ana.account, keys: ana.keys, signed: await signed(ana, odd) });
  assert.deepEqual([answer.status, answer.own], [400, true]);
  const wrong = await post("/v1/deliver", { account: ana.account, keys: ana.keys, signed: await signed(ana, [{ target: ana.account, value: 0n, data: "0x" }], { key: (await owner()).daily }) });
  assert.deepEqual([wrong.status, wrong.own], [400, false]);
});
