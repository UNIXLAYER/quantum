import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, parseEther, toHex, type Hex } from "viem";
import { accountAbi, messageDigest, sessionHash, type Call } from "../../kit/src/account.ts";
import { DAILY, dailyKey, dailySeed, keyHash, signDigest } from "../../kit/src/keys.ts";
import { whenAfter, whenAtLeast, whenAtMost } from "../../kit/src/orders.ts";
import { copyLimits, localCourier, vouch } from "../../scripts/fork.ts";
import { Courier } from "../src/courier.ts";
import { Store } from "../src/store.ts";
import { api, begin, clock, contracts, copy, courier, deliver, epochOf, held, launch, order, owner, post, priceOf, reaches, signed, store, trade, type Owner } from "./setup.ts";

/** Orders at the courier: they wait, they are private, and they die with the key that signed them. */
begin(8557);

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
  // Asked again because the answer got lost: the same order, not one more.
  const again = { account: ana.account, keys: ana.keys, signed: await order(ana, [whenAfter(contracts.conditions, Number(await clock()) + 7_200), ...trade(coin, true, 1n)], { life: 7 * 86_400 }), note: "twice" };
  const [first, second] = [await post("/v1/orders", again), await post("/v1/orders", again)];
  assert.deepEqual([first.status, second.status, second.id], [200, 200, first.id]);
  assert.equal(store.ordersOf(ana.account).filter(({ note }) => note === "twice").length, 1);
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
  assert.deepEqual(await states(), { "take profit": "waiting", "stop loss": "waiting", "in an hour": "waiting", twice: "waiting" });

  // The coin gains more than a fifth: the profit is taken, the rest goes on waiting.
  assert.equal((await deliver(budi, trade(coin, true, parseEther("12")))).error, undefined);
  await copy.mine({ blocks: 1 });
  assert.ok((await priceOf(poolId)) > price * 1.2);
  await reaches(ana.account, "take profit", "done");
  assert.deepEqual(await states(), { "take profit": "done", "stop loss": "waiting", "in an hour": "waiting", twice: "waiting" });
  assert.equal(await held(coin, ana.account), amount - amount / 2n);

  // The owner takes one back on X Layer itself: no trust in the courier needed.
  const signedLoss = store.ordersOf(ana.account).find(({ note }) => note === "stop loss")!;
  assert.equal((await deliver(ana, [{ target: ana.account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "voidNonce", args: [DAILY, BigInt(signedLoss.nonce)] }) }])).error, undefined);
  await reaches(ana.account, "stop loss", "cancelled");

  await copy.increaseTime({ seconds: 3_601 });
  await reaches(ana.account, "in an hour", "done");
  assert.equal((await states()).twice, "waiting");
});

test("of two orders under one nonce only one goes through", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const { coin, poolId } = await launch(ana);
  const price = await priceOf(poolId), amount = await held(coin, ana.account), nonce = 4_711n;
  const place = async (calls: Call[], note: string) => post("/v1/orders", { account: ana.account, signed: await order(ana, calls, { nonce }), note });
  assert.equal((await place([whenAtLeast(contracts.conditions, poolId, price * 1.2, 18), ...trade(coin, false, amount)], "profit")).status, 200);
  assert.equal((await place([whenAtMost(contracts.conditions, poolId, price * 0.5, 18), ...trade(coin, false, amount)], "stop")).status, 200);
  assert.equal((await deliver(budi, trade(coin, true, parseEther("12")))).error, undefined);
  await reaches(ana.account, "profit", "done");
  await reaches(ana.account, "stop", "cancelled");
  assert.equal(store.ordersOf(ana.account).find(({ note }) => note === "stop")?.why, "The other order went through");
  assert.equal(await held(coin, ana.account), 0n);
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
  await reaches(budi.account, "breakout", "done");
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
  await reaches(ana.account, "dip", "cancelled");
  // Also one whose moment is far away: it must not look as if it were still waiting.
  const far = await post("/v1/orders", { account: ana.account, signed: await order({ ...ana, daily: next }, [whenAfter(contracts.conditions, Number(await clock()) + 86_400), ...trade(coin, true, parseEther("0.1"))]), note: "tomorrow" });
  assert.equal(far.status, 200, String(far.error));
  await reaches(ana.account, "tomorrow", "waiting");
  assert.equal((await deliver(ana, [{ target: ana.account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "voidSignatures" }) }], { key: next })).error, undefined);
  await reaches(ana.account, "tomorrow", "cancelled");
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
