import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { encodeFunctionData, keccak256, toHex } from "viem";
import { accountAbi, messageDigest, sessionHash, type Call } from "../../kit/src/account.ts";
import { DAILY, signDigest } from "../../kit/src/keys.ts";
import { whenAfter } from "../../kit/src/orders.ts";
import type { Courier } from "../src/courier.ts";
import { Store } from "../src/store.ts";
import { another, anywhere, begin, clock, contracts, copy, epochOf, leave, owner, pause, pay, signed, until, type Owner } from "./setup.ts";

/** What becomes of a transaction when something goes wrong around it: the courier stops, an answer is lost, X Layer forgets. */
begin(8561);

const send = async (at: Courier, who: Owner, calls: Call[]) => at.deliver({ account: who.account, keys: who.keys, signed: await signed(who, calls), note: "", caller: "home" });
const due = () => whenAfter(contracts.conditions, 1);
const arrived = async (hash: `0x${string}`) => (await copy.getTransactionReceipt({ hash }).catch(() => null))?.status;

/** A line to the copy on which transactions, or the answers to them, get lost. `meanwhile` is what happens while an answer is on its way. */
async function badLine(loses: "transactions" | "answers" | "nothing", meanwhile?: (question: Buffer) => Promise<void>): Promise<{ rpc: string; close: () => void }> {
  const server: Server = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(part);
    const body = Buffer.concat(parts), isTransaction = body.includes("eth_sendRawTransaction");
    if (isTransaction && loses === "transactions") return void request.socket.destroy();
    const answer = await fetch(copy.chain.rpcUrls.default.http[0], { method: "POST", headers: { "content-type": "application/json" }, body });
    if (isTransaction && loses === "answers") return void request.socket.destroy();
    const text = await answer.text();
    await meanwhile?.(body);
    response.writeHead(answer.status, { "content-type": "application/json" }).end(text);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { rpc: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.close(); server.closeAllConnections(); } };
}

test("a lost answer does not make a carried out order look like a cancelled one", async () => {
  const ana = await owner(), line = await badLine("answers"), to = anywhere(), books = new Store(":memory:");
  await send(another().courier, ana, pay());
  const at = another({}, { rpc: line.rpc, store: books });
  const [first, second] = [await leave(at, ana, [due(), ...pay(to)], { nonce: 7n }), await leave(at, ana, [whenAfter(contracts.conditions, 9_999_999_999), ...pay()], { nonce: 7n })];
  await until(at.courier, () => first().state === "done" && second().state === "cancelled");
  assert.deepEqual([await copy.getBalance({ address: to }), await arrived(first().hash!), second().why], [1n, "success", "The other order went through"]);
  // The same for something wanted right now: it gets its transaction, not an error.
  const hash = await send(at.courier, ana, pay());
  await copy.mine({ blocks: 1 });
  assert.equal(await arrived(hash), "success");
  line.close();
});

test("a courier that stops before it could send picks up where it was", async () => {
  const ana = await owner(), line = await badLine("transactions"), to = anywhere(), books = new Store(":memory:");
  await send(another().courier, ana, pay());
  const before = another({}, { rpc: line.rpc, store: books }), waiting = await leave(before, ana, [due(), ...pay(to)]);
  await before.courier.tick();
  const { state, hash } = waiting();
  assert.deepEqual([state, await arrived(hash!)], ["sent", undefined]);
  line.close();
  // The next one has the same books. It sends exactly what was written down.
  const { courier: after } = another({ lostAfter: 0 }, { store: books });
  await until(after, () => waiting().state === "done");
  assert.deepEqual([waiting().hash, await copy.getBalance({ address: to })], [hash, 1n]);
});

test("one that vanishes does not hold up the others", async () => {
  const ana = await owner(), at = another({ lostAfter: 1 });
  await send(at.courier, ana, pay());
  await copy.setAutomine(false);
  const lost = await send(at.courier, ana, pay());
  await copy.dropTransaction({ hash: lost });
  await copy.setAutomine(true);
  const next = await send(at.courier, ana, pay());
  await copy.mine({ blocks: 1 });
  assert.deepEqual([await arrived(lost), await arrived(next)], [undefined, undefined]);
  await pause(1_100);
  await at.courier.tick();
  await copy.mine({ blocks: 1 });
  assert.deepEqual([await arrived(lost), await arrived(next)], ["success", "success"]);
});

test("gas that gets dearer on the way does not strand a transaction", async () => {
  const ana = await owner(), { courier: at } = another();
  await send(at, ana, pay());
  await copy.setAutomine(false);
  const hash = await send(at, ana, pay()), [{ baseFeePerGas }, { maxPriorityFeePerGas }] = await Promise.all([copy.getBlock(), copy.getTransaction({ hash })]);
  await copy.setNextBlockBaseFeePerGas({ baseFeePerGas: baseFeePerGas! * 9n / 5n + maxPriorityFeePerGas! });
  await copy.mine({ blocks: 1 });
  await copy.setAutomine(true);
  assert.equal(await arrived(hash), "success");
});

test("a number that never went out is free for the next one", async () => {
  const ana = await owner(), line = await badLine("transactions"), books = new Store(":memory:");
  await send(another().courier, ana, pay());
  const { courier: before } = another({ lostAfter: 0 }, { rpc: line.rpc, store: books });
  const lost = await send(before, ana, pay());
  await before.tick(); // once more, for nothing
  await before.tick();
  assert.deepEqual(books.deliveriesOf(ana.account).map(({ state }) => state), ["failed"]);
  line.close();
  const next = await send(another({}, { store: books }).courier, ana, pay());
  await copy.mine({ blocks: 1 });
  assert.deepEqual([await arrived(lost), await arrived(next)], [undefined, "success"]);
  // Nobody pays for what never went out.
  assert.equal(books.since(0).count, 2);
});

test("X Layer knows better than the books which orders went through", async () => {
  const ana = await owner(), [one, other] = [another(), another()], calls = [due(), ...pay()];
  const id = { account: ana.account, keys: ana.keys, note: "", caller: "home", signed: await signed(ana, calls, { courier: one.courier.address }) };
  await send(one.courier, ana, pay());
  await other.courier.tick();
  // Books from before the order went out: they have it waiting, and nothing about a transaction.
  await Promise.all([one.courier.placeOrder(id), other.courier.placeOrder(id)]);
  const [here, there] = [one, other].map(({ books }) => () => books.ordersOf(ana.account)[0]);
  await until(one.courier, () => here().state === "done");
  await copy.mine({ blocks: 150 });
  await until(other.courier, () => there().state !== "waiting");
  assert.deepEqual([there().state, there().hash], ["done", here().hash]);
  assert.ok(there().ended);

  // It can also go through between two questions, and then it is a matter for the next round.
  let between = true;
  const line = await badLine("nothing", async (question) => { if (between && question.includes("eth_blockNumber")) { between = false; await one.courier.tick(); } });
  const late = another({}, { rpc: line.rpc }), again = { ...id, signed: await signed(ana, calls, { courier: one.courier.address }) };
  const [mine, theirs] = [await one.courier.placeOrder(again), await late.courier.placeOrder(again)];
  await late.courier.tick();
  assert.equal(between, false);
  await until(late.courier, () => late.books.ordersOf(ana.account)[0].state !== "waiting");
  assert.deepEqual([late.books.ordersOf(ana.account).find((one) => one.id === theirs)!.state, one.books.ordersOf(ana.account).find((one) => one.id === mine)!.state], ["done", "sent"]);
  line.close();

  // One that the owner takes back is cancelled, and nothing else.
  const back = await leave(other, ana, [whenAfter(contracts.conditions, 9_999_999_999), ...pay()], { nonce: 11n });
  await send(one.courier, ana, [{ target: ana.account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "voidNonce", args: [DAILY, 11n] }) }]);
  await until(other.courier, () => back().state !== "waiting");
  assert.deepEqual([back().state, back().hash], ["cancelled", null]);
});

test("a session to read orders ends with the signatures of its key", async () => {
  const ana = await owner(), at = another(), until = Math.floor(Date.now() / 1000) + 3_600;
  const open = async () => at.courier.openSession({ account: ana.account, keys: ana.keys, until, kind: DAILY, publicKey: toHex(ana.daily.publicKey), signature: toHex(signDigest(ana.daily, messageDigest({ chainId: 196, account: ana.account, hash: sessionHash(until), epoch: await epochOf(ana.account) }))) });
  // It can be opened before the account is on X Layer, and lasts beyond that.
  const session = await open();
  assert.deepEqual(await at.courier.orders(session), []);
  await leave(at, ana, [whenAfter(contracts.conditions, Number(await clock()) + 500), ...pay()]);
  assert.equal((await at.courier.orders(session)).length, 1);
  await send(at.courier, ana, [{ target: ana.account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "voidSignatures" }) }]);
  await copy.mine({ blocks: 1 });
  await assert.rejects(at.courier.orders(session), /Sign in again/);
  assert.ok(await at.courier.orders(await open()));
});
