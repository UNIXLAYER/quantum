import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import {
  concatHex, createTestClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseEther, publicActions, toFunctionSelector, toHex,
  type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import {
  ANYBODY, NEW_KEYS_DELAY, NEW_KEYS_WINDOW, accountAbi, accountAddress, approve, confirmation, delivery, executeDigest, factoryAbi, fromWire, isTakeOver, messageDigest,
  signMessageHash, takeOver, takeOverDigest, toWire, type Call, type Deployment,
} from "../src/account.ts";
import { DAILY, RECOVERY, dailyKey, dailySeed, keyHash, newPhrase, recoveryKey, type KeyKind } from "../src/keys.ts";
import { artifact, now } from "./chain.ts";

/**
 * The kit against the compiled contracts on a local chain. That chain has no
 * post-quantum checks of its own, which makes it the case the account keeps a
 * contract for: the recovery key works there, with real signatures.
 */

const PORT = 8559;
const chain = { ...foundry, rpcUrls: { default: { http: [`http://127.0.0.1:${PORT}`] } } };
// The first key every local test chain hands out. It only exists there.
const courier = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const client = createTestClient({ chain, mode: "anvil", transport: http(), pollingInterval: 50 }).extend(publicActions);
const wallet = createWalletClient({ chain, account: courier, transport: http() });

const phrase = newPhrase();
const daily = dailyKey(dailySeed(phrase));
const recovery = recoveryKey(phrase);
const keys = { dailyKeyHash: keyHash(daily), recoveryKeyHash: keyHash(recovery) };
let node: ReturnType<typeof spawn>;
let deployment: Deployment;
let account: Address;

async function send(transaction: { to: Address; data: Hex; value?: bigint }) {
  const receipt = await client.waitForTransactionReceipt({ hash: await wallet.sendTransaction(transaction) });
  assert.equal(receipt.status, "success");
  return receipt;
}
const epoch = (key: KeyKind = RECOVERY) => client.readContract({ address: account, abi: accountAbi, functionName: "epochOf", args: [key] });

before(async () => {
  node = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  for (let tries = 0; !(await client.getChainId().catch(() => 0)); tries++) {
    if (tries > 100) throw new Error("The local chain did not start");
    await new Promise((done) => setTimeout(done, 50));
  }
  const hash = await wallet.sendTransaction({ data: artifact("QuantumFactory").bytecode });
  const factory = getAddress((await client.waitForTransactionReceipt({ hash })).contractAddress!);
  deployment = { chainId: chain.id, factory, implementation: await client.readContract({ address: factory, abi: factoryAbi, functionName: "implementation" }) };
  account = accountAddress(deployment, keys);
});
after(() => node.kill());

test("the kit and the contract agree on how long new keys wait", async () => {
  const read = (functionName: "NEW_KEYS_DELAY" | "NEW_KEYS_WINDOW") => client.readContract({ address: deployment.implementation, abi: accountAbi, functionName });
  assert.deepEqual([Number(await read("NEW_KEYS_DELAY")), Number(await read("NEW_KEYS_WINDOW"))], [NEW_KEYS_DELAY, NEW_KEYS_WINDOW]);
});

test("the kit and the contract agree on the address", async () => {
  const theirs = await client.readContract({ address: deployment.factory, abi: factoryAbi, functionName: "accountOf", args: [keys.dailyKeyHash, keys.recoveryKeyHash] });
  assert.equal(account, theirs);
});

test("the first signed action creates the account", async () => {
  const friend = getAddress("0x00000000000000000000000000000000000f123d");
  const calls: Call[] = [{ target: friend, value: parseEther("0.25"), data: "0x" }];
  await send({ to: account, data: "0x", value: parseEther("1") }); // it receives before it exists
  const approval = approve(recovery, { chainId: chain.id, account, calls, deadline: now() + 600n, epoch: 0n });
  await send(delivery(calls, approval, account, { factory: deployment.factory, keys }));
  assert.equal(await client.getBalance({ address: friend }), parseEther("0.25"));
  assert.equal(await client.getBalance({ address: account }), parseEther("0.75"));
});

/** Asks the contract what each key has to sign, and works out the same here. */
async function agreeOnDigests() {
  const calls: Call[] = [
    { target: getAddress(toHex(crypto.getRandomValues(new Uint8Array(20)))), value: 123n, data: "0x" },
    { target: account, value: 0n, data: toHex(crypto.getRandomValues(new Uint8Array(333))) },
  ];
  for (const key of [DAILY, RECOVERY] as const) {
    for (const some of [[], calls.slice(0, 1), calls]) {
      const terms = { nonce: 2n ** 255n + 7n, deadline: now() + 5n, courier: some.length ? courier.address : ANYBODY };
      assert.equal(
        executeDigest({ chainId: chain.id, account, calls: some, ...terms, epoch: await epoch(key) }),
        await client.readContract({ address: account, abi: accountAbi, functionName: "executeDigest", args: [key, some, terms.nonce, terms.deadline, terms.courier] }),
      );
    }
    const hash = keccak256("0x1234");
    assert.equal(messageDigest({ chainId: chain.id, account, hash, epoch: await epoch(key) }), await client.readContract({ address: account, abi: accountAbi, functionName: "messageDigest", args: [key, hash] }));
  }
}

test("the kit and the contract agree on what is signed", agreeOnDigests);

test("signed calls survive the trip as JSON", async () => {
  const calls: Call[] = [{ target: courier.address, value: 1n, data: "0x" }];
  const approval = approve(recovery, { chainId: chain.id, account, calls, deadline: now() + 600n, epoch: await epoch() });
  const again = fromWire(JSON.parse(JSON.stringify(toWire({ calls, approval }))));
  assert.deepEqual(again, { calls, approval });
  await send(delivery(again.calls, again.approval, account));
  for (const broken of [null, {}, { calls: {}, approval }, { calls: [{ target: "0x12", value: "1", data: "0x" }], approval: toWire({ calls, approval }).approval }, { ...toWire({ calls, approval }), approval: { ...toWire({ calls, approval }).approval, nonce: "-1" } }, { ...toWire({ calls, approval }), approval: { ...toWire({ calls, approval }).approval, courier: undefined } }]) {
    assert.throws(() => fromWire(broken));
  }
});

test("calls signed for one courier are carried by nobody else", async () => {
  const calls: Call[] = [{ target: courier.address, value: 1n, data: "0x" }];
  const terms = { chainId: chain.id, account, calls, deadline: now() + 600n, epoch: await epoch() };
  const forSomebodyElse = approve(recovery, { ...terms, courier: getAddress("0x00000000000000000000000000000000000c0c0c") });
  await assert.rejects(client.call({ account: courier, ...delivery(calls, forSomebodyElse, account) }), new RegExp(`NotTheCourier|${toFunctionSelector("NotTheCourier(address)")}`));
  await send(delivery(calls, approve(recovery, { ...terms, courier: courier.address }), account));
});

test("a message signed by the account holds, and only that message", async () => {
  const hash = keccak256("0xabcd");
  const signature = signMessageHash(recovery, { chainId: chain.id, account, hash, epoch: await epoch() });
  const ask = (what: Hex) => client.readContract({ address: account, abi: accountAbi, functionName: "isValidSignature", args: [what, signature] });
  assert.equal(await ask(hash), "0x1626ba7e");
  assert.equal(await ask(keccak256("0xabce")), "0xffffffff");
});

test("the recovery key moves the account to the next daily key", async () => {
  const next = keyHash(dailyKey(dailySeed(phrase, 1)));
  const calls: Call[] = [{ target: account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "replaceDailyKey", args: [next] }) }];
  const before = [await epoch(DAILY), await epoch(RECOVERY)];
  await send(delivery(calls, approve(recovery, { chainId: chain.id, account, calls, deadline: now() + 600n, epoch: before[1] }), account));
  assert.equal(await client.readContract({ address: account, abi: accountAbi, functionName: "dailyKeyHash" }), next);
  assert.notEqual(await epoch(DAILY), before[0]);
  assert.notEqual(await epoch(RECOVERY), before[1]);
});

test("where the network has no check, the daily key is refused", async () => {
  const calls: Call[] = [];
  const approval = approve(dailyKey(dailySeed(phrase, 1)), { chainId: chain.id, account, calls, deadline: now() + 600n, epoch: await epoch(DAILY) });
  await assert.rejects(client.call({ account: courier, ...delivery(calls, approval, account) }), new RegExp(`NotSigned|${toFunctionSelector("NotSigned()")}`));
});

test("a stand-in for the network's check shows what the account sends there", async () => {
  // PUSH 1, return it as a word: says yes to everything.
  await client.setCode({ address: "0x786c617965720000000000000000000000000100", bytecode: concatHex(["0x600160005260206000f3"]) });
  const both = [await epoch(DAILY), await epoch(RECOVERY)];
  const calls: Call[] = [{ target: account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "voidSignatures" }) }];
  await send(delivery(calls, approve(dailyKey(dailySeed(phrase, 1)), { chainId: chain.id, account, calls, deadline: now() + 600n, epoch: both[0] }), account));
  // The daily key voids what it signed itself and nothing of the recovery key.
  assert.notEqual(await epoch(DAILY), both[0]);
  assert.equal(await epoch(RECOVERY), both[1]);
  await agreeOnDigests();
});

// Moves the clock of the chain, so it comes last.
test("new words take over once somebody shows to have them", async () => {
  const words = newPhrase();
  const next = { daily: dailyKey(dailySeed(words)), recovery: recoveryKey(words) };
  const wanted = { dailyKeyHash: keyHash(next.daily), recoveryKeyHash: keyHash(next.recovery) };
  const calls: Call[] = [{ target: account, value: 0n, data: encodeFunctionData({ abi: accountAbi, functionName: "requestNewKeys", args: [wanted.dailyKeyHash, wanted.recoveryKeyHash] }) }];
  await send(delivery(calls, approve(recovery, { chainId: chain.id, account, calls, deadline: now() + 600n, epoch: await epoch() }), account));
  const time = await client.readContract({ address: account, abi: accountAbi, functionName: "nextKeysAt" });
  const request = { chainId: chain.id, account, ...wanted, time };
  assert.equal(takeOverDigest(request), await client.readContract({ address: account, abi: accountAbi, functionName: "takeOverDigest" }));

  const proof = takeOver(next.recovery, request);
  assert.ok(isTakeOver(proof, request) && isTakeOver(takeOver(next.daily, request), request));
  assert.ok(!isTakeOver(proof, { ...request, time: time + 1n }));
  assert.ok(!isTakeOver({ ...proof, publicKey: toHex(recovery.publicKey) }, request));
  assert.throws(() => takeOver(recovery, request)); // the old paper has no say in it

  await assert.rejects(client.call({ account: courier, ...confirmation(account, proof) }), new RegExp(`TooEarly|${toFunctionSelector("TooEarly(uint256)")}`));
  await client.setNextBlockTimestamp({ timestamp: time });
  await client.mine({ blocks: 1 });
  await assert.rejects(client.call({ account: courier, ...confirmation(account, { ...proof, signature: toHex(new Uint8Array(7856)) }) }), new RegExp(`NotSigned|${toFunctionSelector("NotSigned()")}`));
  await send(confirmation(account, proof));
  assert.equal(await client.readContract({ address: account, abi: accountAbi, functionName: "dailyKeyHash" }), wanted.dailyKeyHash);
  assert.equal(await client.readContract({ address: account, abi: accountAbi, functionName: "recoveryKeyHash" }), wanted.recoveryKeyHash);
  assert.equal(await client.readContract({ address: account, abi: accountAbi, functionName: "nextKeysAt" }), 0n);
});
