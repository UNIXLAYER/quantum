import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { decodeErrorResult, encodeFunctionData, keccak256, parseEther, type Address, type Hex } from "viem";
import { accountAbi, type Call } from "../../kit/src/account.ts";
import type { QuantumKey } from "../../kit/src/keys.ts";
import { conditionsAbi, whenAfter } from "../../kit/src/orders.ts";
import { copyLimits } from "../../scripts/fork.ts";
import type { Limits } from "../src/config.ts";
import type { Courier } from "../src/courier.ts";
import { serve } from "../src/server.ts";
import { another, anywhere, begin, contracts, copy, leave, order, owner, pause, pay, post, signed, store, until, type Owner } from "./setup.ts";

/** What one person, one account or one purpose can take from the courier, so that there is always something left for the others. */
begin(8560);

const send = async (at: Courier, who: Owner, calls: Call[], { caller = "home", key }: { caller?: string; key?: QuantumKey } = {}) =>
  at.deliver({ account: who.account, keys: who.keys, signed: await signed(who, calls, { key }), note: "", caller });
/** A moment that has come already. */
const due = () => whenAfter(contracts.conditions, 1);
/** Runs a second front door for a courier. */
async function open(at: Courier, edgeKey?: string): Promise<{ url: string; close: () => void }> {
  const server: Server = serve(at, { origins: [], edgeKey });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => server.close() };
}

test("a crowd does not get past the limits, and what comes to nothing takes up no place", async () => {
  const [ana, budi] = [await owner(), await owner()];
  await send(another().courier, ana, pay());
  const crowd = async (limits: Partial<Limits>) => {
    const { courier } = another(limits), batches = await Promise.all(Array.from({ length: 8 }, () => signed(ana, pay())));
    const all = await Promise.allSettled(batches.map((batch) => courier.deliver({ account: ana.account, signed: batch, note: "", caller: "home" })));
    return all.filter(({ status }) => status === "fulfilled").length;
  };
  assert.deepEqual([await crowd({ perAccount: 3 }), await crowd({ perCaller: 3 }), await crowd({ perCallerDay: 1n }), await crowd({ perDay: 1n })], [3, 3, 1, 1]);

  const { courier } = another({ perAccount: 1, perCaller: 1 });
  await assert.rejects(send(courier, ana, pay(budi.account, parseEther("1000"))), /would fail/);
  // Nor does a stranger take it by asking for somebody else's account at the same moment.
  await Promise.all([assert.rejects(send(courier, { ...ana, daily: budi.daily }, pay(), { caller: "a stranger" }), /does not belong/), send(courier, ana, pay())]);
  await assert.rejects(send(courier, ana, pay()), /Too many at once/);
});

test("whoever has the daily key cannot keep the paper away", async () => {
  const ana = await owner(), { courier, books } = another({ perAccount: 1, perCaller: 1, perCallerDay: 1n, perDay: 1n, recoveriesPerAccount: 1 });
  await send(courier, ana, pay());
  await assert.rejects(send(courier, ana, pay()), /Too many at once/);
  const rescue: Call[] = [{ target: ana.account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "replaceDailyKey", args: [keccak256("0x1234")] }) }];
  await send(courier, ana, rescue, { key: ana.recovery });
  assert.equal(books.since(0, { purse: "recovery" }).count, 1);
  await assert.rejects(send(courier, ana, pay(), { key: ana.recovery }), /Too many at once/);
});

test("orders have gas of their own, and say so when it is gone", async () => {
  const ana = await owner(), at = another({ perDay: 1n, dailyOrderWei: 1n });
  // Putting the account on X Layer has used up what there is for things that people want right now.
  const first = await leave(at, ana, [due(), ...pay()]);
  await assert.rejects(send(at.courier, ana, pay()), /used up its gas for today/);
  await until(at.courier, () => first().state === "done");
  const second = await leave(at, ana, [due(), ...pay()]);
  await until(at.courier, () => second().why !== null);
  assert.deepEqual([second().state, second().why], ["waiting", "The courier has used up its gas for orders today"]);
});

test("an order counts against its account, and against whoever placed it", async () => {
  const [ana, budi, cleo] = [await owner(), await owner(), await owner()];
  // A small payment takes more than a hundredth of all the gas there is, so one is enough.
  const one = another({ triesPerAccount: 0.01 });
  const hers = [await leave(one, ana, [due(), ...pay()]), await leave(one, ana, [due(), ...pay()], { caller: "work" })], his = await leave(one, budi, [due(), ...pay()]);
  await until(one.courier, () => his().state === "done" && hers.some((mine) => mine().state === "done") && hers.some((mine) => mine().why !== null));
  assert.deepEqual(hers.map((mine) => mine().why).sort(), ["The courier has tried enough orders of this account today", null]);

  const place = another({ triesPerCaller: 0.01 });
  const home = [await leave(place, ana, [due(), ...pay()]), await leave(place, budi, [due(), ...pay()])], work = await leave(place, cleo, [due(), ...pay()], { caller: "work" });
  await until(place.courier, () => work().state === "done" && home.some((mine) => mine().state === "done") && home.some((mine) => mine().why !== null));
  assert.deepEqual(home.map((mine) => mine().why).sort(), ["The courier has tried enough orders from one place today", null]);
});

test("code that behaves only while nobody pays is found out before it costs anything", async () => {
  const ana = await owner(), at = another(), trap = anywhere();
  // Stops if gas costs nothing, burns all of it otherwise.
  await copy.setCode({ address: trap, bytecode: "0x3a15600657fe5b00" });
  const waiting = await leave(at, ana, [due(), ...pay(trap, 0n)]);
  await until(at.courier, () => waiting().why !== null);
  assert.deepEqual([waiting().state, waiting().why, at.books.since(0, { purse: "order" }).count], ["waiting", "This would fail right now, so it was not sent", 0]);
  await assert.rejects(send(at.courier, ana, pay(trap, 0n)), /would fail/);
});

test("an order that X Layer refuses three times ends, unless its price went back on the way", async ({ mock }) => {
  const ana = await owner(), at = another(), moody = anywhere();
  // The courier waits longer after every try. Here a minute passes when the test says so.
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const waiting = await leave(at, ana, [due(), ...pay(moody, 0n)]);
  /** Lets the order go out, and has it fail while it is on its way. */
  const onTheWay = async (fails: Address) => {
    const before = await copy.getCode({ address: fails }) ?? "0x";
    mock.timers.tick(61_000);
    await copy.setAutomine(false);
    await at.courier.tick();
    assert.equal(waiting().state, "sent");
    await copy.setCode({ address: fails, bytecode: "0xfe" });
    await copy.mine({ blocks: 1 });
    await copy.setAutomine(true);
    await at.courier.tick();
    await copy.setCode({ address: fails, bytecode: before });
  };
  await onTheWay(contracts.conditions);
  assert.deepEqual([waiting().state, waiting().why, waiting().reverts], ["waiting", "The price went back before it could go through", 0]);
  await onTheWay(moody);
  assert.deepEqual([waiting().state, waiting().why, waiting().reverts], ["waiting", "X Layer refused it, the courier tries again", 1]);
  await onTheWay(moody);
  await onTheWay(moody);
  assert.deepEqual([waiting().state, waiting().why], ["failed", "X Layer refused it 3 times, so it is not tried again"]);
  assert.ok(waiting().ended);
  assert.equal(at.books.since(0, { purse: "order", account: ana.account }).count, 4);
});

test("orders come in together or not at all, and a second time they are the same ones", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const three = async (who = ana) => Promise.all([1, 2, 3].map(async (n) => ({ signed: await order(who, [due(), ...pay()]), note: `part ${n}` })));
  const place = (orders: unknown) => post("/v1/orders", { account: ana.account, keys: ana.keys, orders });
  const [first, second] = await three(), [, , his] = await three(budi);
  for (const [what, orders, reason] of [
    ["one of somebody else's", [first, second, his], /does not belong/], ["one that cannot be read", [first, { note: "" }], /could not be read/], ["none", [], /Between 1 and 24/], ["too many", Array(25).fill(first), /Between 1 and 24/],
  ] as const) assert.match(String((await place(orders)).error), reason, what);
  assert.equal(store.ordersOf(ana.account).length, 0);

  const plan = await three(), { status, ids } = await place(plan) as unknown as { status: number; ids: string[] };
  assert.deepEqual([status, new Set(ids).size], [200, 3]);
  assert.deepEqual((await place(plan) as unknown as { ids: string[] }).ids, ids);
  assert.deepEqual(ids.map((id) => store.ordersOf(ana.account).find((one) => one.id === id)?.note), ["part 1", "part 2", "part 3"]);
  // A single one can come as before, and is told apart from the rest.
  const { id } = await post("/v1/orders", { account: ana.account, ...plan[0] });
  assert.equal(id, ids[0]);
  // Room for one is no room for three.
  const { courier, books } = another({ orders: 4 });
  const all = async () => courier.placeOrders({ account: ana.account, orders: await three(), caller: "home" });
  await all();
  await assert.rejects(all(), /4 orders waiting/);
  assert.equal(books.ordersOf(ana.account).length, 3);
});

test("there is only so much room for orders", async () => {
  const at = another({ poorOrders: 2, orderSize: 15_000 }), [ana, ...poor] = await Promise.all([owner(), ...Array.from({ length: 4 }, () => owner("0.005"))]);
  await leave(at, poor[0], [due(), ...pay()]);
  await leave(at, poor[1], [due(), ...pay()]);
  await assert.rejects(leave(at, poor[2], [due(), ...pay()]), /less than 0.01 OKB can have 2 orders waiting from here/);
  await leave(at, poor[3], [due(), ...pay()], { caller: "work" });
  await leave(at, ana, [due(), ...pay()]);
  await assert.rejects(leave(at, ana, [due(), { target: contracts.conditions, value: 0n, data: `0x${"00".repeat(3_000)}` }]), /too large/);
});

test("trusted accounts have an allowance of their own, and hear what a contract said", async () => {
  const [desk, ana] = [await owner(), await owner()], ledger = anywhere();
  const at = another({ perAccount: 1, perCaller: 1, perDay: 1n, gas: 1_200_000n }, { trusted: [desk.account.toLowerCase() as Address], contracts: { ...contracts, perps: ledger } });
  // Takes whatever it is told.
  await copy.setCode({ address: ledger, bytecode: "0x00" });
  const settle = (bytes: number): Call[] => [{ target: ledger, value: 0n, data: `0x12345678${"01".repeat(bytes)}` }];
  await send(at.courier, ana, settle(100));
  await assert.rejects(send(at.courier, ana, settle(100)), /Too many at once/);
  for (let i = 0; i < 3; i++) await send(at.courier, desk, settle(100));
  await assert.rejects(send(another().courier, desk, settle(100)), /only carries/);

  const door = await open(at.courier);
  const knock = async (who: Owner, calls: Call[]) => (await fetch(`${door.url}/v1/deliver`, { method: "POST", body: JSON.stringify({ account: who.account, keys: who.keys, signed: await signed(who, calls) }) })).json() as Promise<{ hash?: Hex; error?: string; data?: Hex }>;
  // A hundred kilobytes in one go, which is some four million gas.
  const { hash, error } = await knock(desk, settle(100_000));
  assert.equal(error, undefined);
  assert.equal((await copy.waitForTransactionReceipt({ hash: hash! })).status, "success");
  assert.match((await knock(ana, settle(100_000))).error!, /too large/);
  assert.match((await knock(desk, settle(121_000))).error!, /too large for one transaction/);
  const tomorrow = 9_999_999_999, answer = await knock(desk, [whenAfter(contracts.conditions, tomorrow)]);
  assert.match(answer.error!, /too early/);
  assert.deepEqual(decodeErrorResult({ abi: conditionsAbi, data: answer.data! }).args, [BigInt(tomorrow)]);
  assert.equal(at.books.since(0, { purse: "trusted" }).count, 4);
  door.close();
});

test("nobody decides for themselves who they are", async () => {
  const { courier } = another(), account = anywhere(), secret = "said by the edge alone";
  const [local, behind] = [await open(courier), await open(courier, secret)];
  const ask = async (door: { url: string }, headers: Record<string, string>, path = `/v1/activity?account=${account}`) => (await fetch(`${door.url}${path}`, { headers })).status;
  const often = async (door: { url: string }, headers: (n: number) => Record<string, string>) => { for (let n = 0; n < 250; n += 25) await Promise.all(Array.from({ length: 25 }, (_, i) => ask(door, headers(n + i)))); };
  /** Counting starts over with every minute, so none may begin in between. */
  if (Date.now() % 60_000 > 50_000) await pause(60_000 - (Date.now() % 60_000));

  await often(local, (n) => ({ "x-visitor-ip": `198.51.100.${n}`, "cf-connecting-ip": `198.51.100.${n}`, "x-forwarded-for": `198.51.100.${n}` }));
  assert.equal(await ask(local, { "x-visitor-ip": "203.0.113.9" }), 429);

  assert.deepEqual([await ask(behind, {}), await ask(behind, { "x-edge-key": "a guess", "x-visitor-ip": "203.0.113.9" }), await ask(behind, { "x-edge-key": "" }, "/v1/orders")], [403, 403, 403]);
  assert.equal((await fetch(`${behind.url}/v1/deliver`, { method: "POST", body: "{}" })).status, 403);
  assert.equal(await ask(behind, {}, "/v1/status"), 200);
  // Between two hosts of Cloudflare's everybody has this address in the other header.
  const from = (ip: string) => ({ "x-edge-key": secret, "x-visitor-ip": ip, "cf-connecting-ip": "2a06:98c0:3600::103" });
  await often(behind, (n) => from(`2001:db8:1:2:${n.toString(16)}::1`));
  // One home line has all of these addresses. The next house has others.
  assert.deepEqual([await ask(behind, from("2001:db8:1:2::9")), await ask(behind, from("2001:db8:1:3::9")), await ask(behind, from("203.0.113.9"))], [429, 200, 200]);
  local.close();
  behind.close();
});

test("the copy's limits are wide enough for a whole test run from one place", () => {
  assert.ok(copyLimits.perCaller >= 1_200 && copyLimits.ordersPerCaller >= 1_000);
});

test("goes on with the next node while the first one is busy or gone", async () => {
  let asked = 0;
  const busy = createServer((_, response) => { asked++; response.writeHead(429).end("Too many requests"); }).listen(0, "127.0.0.1");
  await new Promise((done) => busy.once("listening", done));
  const { port } = busy.address() as { port: number }, [here] = copy.chain.rpcUrls.default.http, ana = await owner();
  const { courier } = another({}, { rpc: `http://127.0.0.1:${port},${here}` });
  try {
    assert.equal((await courier.status()).ready, true);
    const hash = await courier.deliver({ account: ana.account, keys: ana.keys, caller: "somebody", note: "", signed: await signed(ana, pay()) });
    assert.equal((await copy.waitForTransactionReceipt({ hash })).status, "success");
    assert.ok(asked > 3, `${asked}`);
  } finally { busy.close(); }
  // Nobody listens there any more. What an owner did not sign is still refused at once, whichever node says so.
  assert.equal((await courier.status()).ready, true);
  await assert.rejects(courier.deliver({ account: ana.account, keys: ana.keys, caller: "somebody", note: "", signed: await signed(ana, pay(), { key: (await owner()).daily }) }), /sign/i);
});
