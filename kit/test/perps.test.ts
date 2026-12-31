import assert from "node:assert/strict";
import { before, test } from "node:test";
import { concatHex, decodeErrorResult, decodeEventLog, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getContractAddress, toHex, type Address, type Hex } from "viem";
import { accountAddress, approve, delivery, factoryAbi, type Call, type Deployment } from "../src/account.ts";
import { dailyKey, dailySeed, keyHash, newPhrase, recoveryKey } from "../src/keys.ts";
import {
  DOLLAR, END_CEILING, END_CLOSED, END_LIQUIDATED, INVITE_BONUS, START_BALANCE, closeDigest, joinCall, marketName, orderNonce, payoutOf, perpsAbi, positionOf, priceUnit, settleCall,
  signInstruction, tradingKey, tradingSeed, type Ledger, type PerpsEnd, type PerpsOrder, type PerpsResult,
} from "../src/perps.ts";
import { artifact } from "./chain.ts";
import { COURIER, client, cost, gas, ok, readGasPrice, reason, simulateBlocks, upgradedAddress, type Result, type Step } from "./xlayer.ts";

/**
 * A season of Quantum Perps on the real X Layer: its own ML-DSA-65 check answers
 * for every order and every close. Nothing is sent and nothing is paid.
 */

const factory = getContractAddress({ from: COURIER, nonce: 0n });
const accounts: Deployment = { chainId: 196, factory, implementation: getContractAddress({ from: factory, nonce: 2n }) };
const ledger: Ledger = { chainId: 196, address: getContractAddress({ from: COURIER, nonce: 1n }) };
/** An address that gave up its old key through OKX's upgrade, if there is one right now, and one that did not. */
let upgraded: Address | null = null;
/** X Layer does not even simulate a transaction by an old key that was given up. So its account passes a call on here, as it would after checking its new key. */
const PASS_ON = concatHex(["0x363d3d373d3d3d363d3d73", ledger.address, "0x5af13d82803e903d91602c57fd5bf3"]);
const ORDINARY: Address = "0x2b74d64d4001C0a2fe42220C3B40b198Ac43Ea33";
const UNIT = priceUnit("BTC"), BTC = 88_000n * UNIT;

function person() {
  const phrase = newPhrase();
  const daily = dailyKey(dailySeed(phrase));
  const keys = { dailyKeyHash: keyHash(daily), recoveryKeyHash: keyHash(recoveryKey(phrase)) };
  return { daily, keys, account: accountAddress(accounts, keys), trading: tradingKey(tradingSeed(daily, ledger)) };
}
type Person = ReturnType<typeof person>;
const [desk, ana, budi] = [person(), person(), person()];

let now = 0n;
/** Signed by the daily key and carried by the courier. The first action of a person creates the account. */
const by = (who: Person, call: Call, first = false): Step => {
  const approval = approve(who.daily, { chainId: 196, account: who.account, calls: [call], deadline: now + 3_600n, epoch: 0n });
  return delivery([call], approval, who.account, first ? { factory, keys: who.keys } : undefined);
};
const publicKey = (who: Person) => toHex(who.trading.publicKey);

/** A position from the order to its end, signed with the trader's key as they would have on their phone. */
function finished(who: Person, order: Partial<PerpsOrder>, exit: bigint, end: PerpsEnd): PerpsResult {
  const signedAt = now * 1_000n - 20_000n;
  const full: PerpsOrder = { account: who.account, market: "BTC", long: true, leverage: 1_000, ceiling: 10, collateral: 100n * DOLLAR, limit: 0n, signedAt, nonce: orderNonce(), ...order };
  const position = positionOf(full, ledger);
  const closedAt = signedAt + 9_000n;
  return {
    order: full, orderKey: 0, orderSignature: signInstruction(who.trading, position), openedAt: signedAt + 400n, entry: BTC, endedAt: signedAt + 9_400n, exit, end,
    ...(end === END_CLOSED && { close: { signedAt: closedAt, key: 0, signature: signInstruction(who.trading, closeDigest(position, closedAt, ledger)) } }),
  };
}

/** Deploys accounts and the season, lets everybody join, and then does `steps` half a minute later. */
async function season(steps: () => Step[]): Promise<Result[]> {
  const terms = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }], [factory, desk.account, now - 3_600n, now + 86_400n]);
  const [first, second] = await simulateBlocks([
    {
      time: now - 30n,
      steps: [
        { data: artifact("QuantumFactory").bytecode },
        { data: concatHex([artifact("QuantumPerps").bytecode, terms]) },
        { to: factory, data: encodeFunctionData({ abi: factoryAbi, functionName: "create", args: [desk.keys.dailyKeyHash, desk.keys.recoveryKeyHash] }) },
        by(ana, joinCall(ledger, publicKey(ana), null), true),
        by(budi, joinCall(ledger, publicKey(budi), ana.account), true),
        { from: ORDINARY, to: ledger.address, data: joinCall(ledger, publicKey(ana), null).data },
        ...(upgraded ? [{ to: upgraded, data: joinCall(ledger, publicKey(ana), null).data }] : []),
      ],
    },
    { time: now, steps: steps() },
  ], { [ORDINARY]: 10n ** 18n }, upgraded ? { [upgraded]: PASS_ON } : {});
  first.slice(0, 5).forEach(ok);
  joined = first;
  return second;
}
let joined: Result[] = [];

const why = (result: Result) => { assert.equal(result.status, "0x0"); return decodeErrorResult({ abi: perpsAbi, data: reason(result) as Hex }); };
const settled = (result: Result) => result.logs.filter((log) => log.address.toLowerCase() === ledger.address.toLowerCase()).map((log) => decodeEventLog({ abi: perpsAbi, ...log })).filter((log) => log.eventName === "Settled").map((log) => log.args);
const readEntrant = (who: Person): Step => ({ to: ledger.address, data: encodeFunctionData({ abi: perpsAbi, functionName: "entrantOf", args: [who.account] }) });
const entrant = (result: Result) => decodeFunctionResult({ abi: perpsAbi, functionName: "entrantOf", data: result.returnData });

before(async () => { [, upgraded] = await Promise.all([readGasPrice(), upgradedAddress()]); now = (await client.getBlock()).timestamp + 60n; });

test("everybody joins with a post-quantum signature, and nobody without one", async (t) => {
  const [anaNow, budiNow] = (await season(() => [readEntrant(ana), readEntrant(budi)])).map(entrant);
  assert.deepEqual([anaNow.balance, anaNow.net, anaNow.number, anaNow.invited], [START_BALANCE + INVITE_BONUS, 0n, 1, 1]);
  assert.deepEqual([budiNow.balance, budiNow.net, budiNow.number, budiNow.inviter], [START_BALANCE, 0n, 2, ana.account]);
  const refused = why(joined[5]);
  assert.equal(refused.errorName, "NotPostQuantum");
  t.diagnostic(`the season itself: ${cost(joined[1])}`);
  t.diagnostic(`creating an account and joining: ${cost(joined[3])}`);
  if (!upgraded) return t.diagnostic("no address is upgraded through OKX right now, so none could join");
  ok(joined[6]);
  t.diagnostic(`an address upgraded through OKX joins as itself: ${cost(joined[6])}`);
});

test("X Layer works out finished positions from what the traders signed", async (t) => {
  const results = [
    finished(ana, { collateral: 100n * DOLLAR }, BTC + 44n * UNIT, END_CLOSED),
    finished(budi, { long: false, leverage: 500, ceiling: 2 }, BTC - 400n * UNIT, END_CEILING),
    finished(ana, { collateral: 250n * DOLLAR }, BTC - 90n * UNIT, END_LIQUIDATED),
    finished(budi, { long: false, leverage: 750, ceiling: 5, collateral: 40n * DOLLAR, limit: BTC - 9n * UNIT }, BTC + 21n * UNIT, END_CLOSED),
  ];
  const [done, anaRow, budiRow, again] = await season(() => [by(desk, settleCall(ledger, results)), readEntrant(ana), readEntrant(budi), by(desk, settleCall(ledger, [results[0]]))]);
  ok(done);
  const events = settled(done);
  assert.equal(events.length, results.length);
  const net = new Map<Address, bigint>();
  results.forEach(({ order, entry, exit, end }, i) => {
    const { payout, line } = payoutOf(order, entry, exit);
    assert.deepEqual([events[i].position, events[i].account, marketName(events[i].market), events[i].payout, events[i].end], [positionOf(order, ledger), order.account, "BTC", payout, end === END_CLOSED && line !== END_CLOSED ? line : end]);
    net.set(order.account, (net.get(order.account) ?? 0n) + payout - order.collateral);
  });
  const [anaNow, budiNow] = [entrant(anaRow), entrant(budiRow)];
  assert.deepEqual([anaNow.net, anaNow.trades, anaNow.balance], [net.get(ana.account), 2, START_BALANCE + INVITE_BONUS + net.get(ana.account)!]);
  assert.deepEqual([budiNow.net, budiNow.trades, budiNow.balance], [net.get(budi.account), 2, START_BALANCE + net.get(budi.account)!]);
  // Nobody can be paid twice for one position.
  assert.deepEqual(why(again), { abiItem: why(again).abiItem, args: [0n, "settled before"], errorName: "Refused" });
  t.diagnostic(`four positions, six signatures of the traders and one of the desk: ${cost(done)}`);
});

test("X Layer refuses what the trader did not sign and what the prices do not give", async (t) => {
  const good = finished(ana, {}, BTC + 44n * UNIT, END_CLOSED);
  const flipped = (hex: Hex) => { const at = 2 + 2 * Math.floor(Math.random() * 3_309); return `${hex.slice(0, at)}${(parseInt(hex.slice(at, at + 2), 16) ^ 1).toString(16).padStart(2, "0")}${hex.slice(at + 2)}` as Hex; };
  const bad: [string, PerpsResult, Person?][] = [
    ["order not signed", { ...good, orderSignature: flipped(good.orderSignature) }],
    ["order not signed", { ...good, order: { ...good.order, collateral: 101n * DOLLAR } }],
    ["order not signed", { ...good, order: { ...good.order, long: false } }],
    ["close not signed", { ...good, close: { ...good.close!, signature: flipped(good.close!.signature) } }],
    ["close not signed", { ...good, close: { ...good.close!, signedAt: good.close!.signedAt - 1n } }],
    ["the line was not reached", { ...good, end: END_LIQUIDATED }],
    ["worse than the limit", finished(ana, { limit: BTC }, BTC, END_CLOSED)],
    ["more than the balance", finished(budi, { collateral: 1_001n * DOLLAR }, BTC, END_CLOSED)],
  ];
  const answers = await season(() => [
    ...bad.map(([, result]) => by(desk, settleCall(ledger, [result]))),
    by(ana, settleCall(ledger, [good])), // anybody but the desk
    by(desk, settleCall(ledger, [good])),
  ]);
  bad.forEach(([reasonOfIt], i) => assert.deepEqual(why(answers[i]).args, [0n, reasonOfIt], `case ${i}`));
  assert.equal(why(answers[bad.length]).errorName, "NotTheDesk");
  ok(answers[bad.length + 1]);
  t.diagnostic(`refused: ${[...new Set(bad.map(([reasonOfIt]) => reasonOfIt))].join(", ")}, and whoever is not the desk`);
});

test("what a batch costs", async (t) => {
  const many = Array.from({ length: 14 }, (_, i) => finished(i % 2 ? ana : budi, { collateral: 5n * DOLLAR }, BTC + BigInt(i) * UNIT, END_CLOSED));
  const [one, all] = await season(() => [by(desk, settleCall(ledger, many.slice(0, 1))), by(desk, settleCall(ledger, many.slice(1)))]);
  [one, all].forEach(ok);
  t.diagnostic(`one position: ${cost(one)}`);
  t.diagnostic(`thirteen in one batch: ${cost(all)}, ${Math.round(gas(all) / 13).toLocaleString("en-US")} each; ${((by(desk, settleCall(ledger, many.slice(1))).data!.length - 2) / 2048).toFixed(1)} KB`);
  assert.ok(gas(all) / 13 < gas(one));
});
