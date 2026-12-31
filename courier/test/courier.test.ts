import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeFunctionData, getAddress, parseAbi, parseEther, toHex, type Hex } from "viem";
import { NEW_KEYS_DELAY, accountAbi, takeOver, type Call } from "../../kit/src/account.ts";
import { dailyKey, dailySeed, keyHash, newPhrase, recoveryKey } from "../../kit/src/keys.ts";
import { copyLimits, localCourier, vouch } from "../../scripts/fork.ts";
import { NETWORK } from "../src/config.ts";
import { Courier } from "../src/courier.ts";
import { Store } from "../src/store.ts";
import { OKB, abi, begin, contracts, copy, courier, deliver, held, launch, owner, post, signed, store, trade } from "./setup.ts";

/** The courier: what it carries, what it refuses, and what it says then. */
begin(8558);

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
});

test("gives the same answer to the same request, and sends it once", async () => {
  const [ana, budi] = [await owner(), await owner("0")];
  const once = { account: ana.account, keys: ana.keys, signed: await signed(ana, [{ target: budi.account, value: parseEther("1"), data: "0x" }]) };
  const answers = await Promise.all([post("/v1/deliver", once), post("/v1/deliver", once)]);
  await copy.mine({ blocks: 1 });
  answers.push(await post("/v1/deliver", once));
  assert.deepEqual(answers.map(({ status, hash }) => [status, hash]), Array(3).fill([200, answers[0].hash]));
  assert.equal(store.deliveriesOf(ana.account).length, 1);
  assert.equal(await copy.getBalance({ address: budi.account }), parseEther("1"));
  // Said in other words it is another request, and X Layer has had this one.
  assert.match(String((await post("/v1/deliver", { ...once, signed: { approval: once.signed.approval, calls: once.signed.calls, more: 1 } })).error), /already carried out/);
});

test("only the recovery key hands on the fees of a coin", async () => {
  const [ana, budi] = [await owner(), await owner()];
  const { poolId } = await launch(ana);
  const hand: Call[] = [{ target: NETWORK.pairHook, value: 0n, data: encodeFunctionData({ abi: parseAbi(["function setFeeRecipient(bytes32 poolId, address to)"]), args: [poolId, budi.account] }) }];
  assert.match((await deliver(ana, hand)).error ?? "", /recovery key/);
  assert.equal((await deliver(ana, hand, { key: ana.recovery })).error, undefined);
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

test("says when a wallet of the owner's own can still carry it", async () => {
  const ana = await owner();
  const odd: Call[] = [{ target: NETWORK.poolManager, value: 0n, data: "0x12345678" }];
  const answer = await post("/v1/deliver", { account: ana.account, keys: ana.keys, signed: await signed(ana, odd) });
  assert.deepEqual([answer.status, answer.own], [400, true]);
  const wrong = await post("/v1/deliver", { account: ana.account, keys: ana.keys, signed: await signed(ana, [{ target: ana.account, value: 0n, data: "0x" }], { key: (await owner()).daily }) });
  assert.deepEqual([wrong.status, wrong.own], [400, false]);
});

// Last, because the copy's clock is a week ahead after it.
test("puts the keys of new words in place, for whoever has the words", async () => {
  const [ana, budi] = [await owner(), await owner()], words = newPhrase();
  const daily = dailyKey(dailySeed(words)), next = { dailyKeyHash: keyHash(daily), recoveryKeyHash: keyHash(recoveryKey(words)) };
  const read = <T extends "dailyKeyHash" | "recoveryKeyHash" | "nextKeysAt">(functionName: T) => copy.readContract({ address: ana.account, abi: accountAbi, functionName });
  const confirm = (by?: unknown) => post("/v1/confirm", { account: ana.account, by });
  const by = (time: bigint) => takeOver(daily, { chainId: NETWORK.chainId, account: ana.account, ...next, time });
  assert.match(String((await confirm(by(1n))).error), /no quantum account/);
  assert.equal((await deliver(ana, [{ target: ana.account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "requestNewKeys", args: [next.dailyKeyHash, next.recoveryKeyHash] }) }])).error, undefined);
  const time = await read("nextKeysAt") as bigint;
  assert.match(String((await confirm(by(time))).error), /too early/);
  await copy.increaseTime({ seconds: NEW_KEYS_DELAY });
  await copy.mine({ blocks: 1 });
  // Nobody finishes it without the words: not with nothing, not for another request, not with a key of their own.
  assert.match(String((await confirm()).error), /signature is missing/);
  assert.match(String((await confirm(by(time + 1n))).error), /not signed with the new words/);
  assert.match(String((await confirm({ ...by(time), publicKey: toHex(budi.daily.publicKey) })).error), /not signed with the new words/);
  const { hash } = await confirm(by(time)) as unknown as { hash: Hex };
  assert.equal((await copy.waitForTransactionReceipt({ hash })).status, "success");
  assert.deepEqual([await read("dailyKeyHash"), await read("recoveryKeyHash")], [next.dailyKeyHash, next.recoveryKeyHash]);
});
