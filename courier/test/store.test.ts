import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak256, toHex, type Address } from "viem";
import { callerId, isSecret, lineOf } from "../src/callers.ts";
import { Store, type NewDelivery, type NewOrder } from "../src/store.ts";

/** The courier's books, and how it tells callers apart. */

const ana: Address = `0x${"a1".repeat(20)}`, DAY = 86_400, now = Math.floor(Date.now() / 1000);
const order = (id: string, created = now): NewOrder => ({ id, digest: keccak256(toHex(id)), account: ana, note: id, signed: "{}", kind: 0, nonce: id, epoch: "0", condition: "0x", deadline: now + DAY, created, caller: "home", poor: false });
const delivery = (hash: string, nonce: number, more: Partial<NewDelivery> = {}): NewDelivery => ({ hash: keccak256(toHex(hash)), nonce, raw: "0x01", request: hash, purse: "now", account: ana, caller: "home", created: now, fresh: false, signed: true, gas: 5n, spent: 7n, note: "", ...more });
/** Moves the clock for what a test does. */
const at = (time: number, work: () => void) => { const { now: real } = Date; Date.now = () => time * 1000; try { work(); } finally { Date.now = real; } };

test("lists open orders first, then the rest from the one that ended last", () => {
  const books = new Store(":memory:");
  ["old", "quick", "long", "new"].forEach((id, i) => books.addOrder(order(id, now - 1_000 + i)));
  at(now - 500, () => books.endOrder("quick", "expired"));
  at(now - 100, () => books.endOrder("old", "cancelled"));
  at(now - 300, () => books.endOrder("new", "cancelled"));
  assert.deepEqual(books.ordersOf(ana).map(({ id, ended }) => [id, ended]), [["long", null], ["old", now - 100], ["new", now - 300], ["quick", now - 500]]);
  assert.deepEqual(books.ordersOf(ana, 2).map(({ id }) => id), ["long", "old"]);
});

test("forgets orders three months after they ended, and no open one", () => {
  const books = new Store(":memory:");
  for (const id of ["ended long ago", "ended lately", "open"]) books.addOrder(order(id, now - 200 * DAY));
  at(now - 91 * DAY, () => books.endOrder("ended long ago", "expired"));
  at(now - 89 * DAY, () => books.endOrder("ended lately", "expired"));
  books.forget(now - 90 * DAY);
  assert.deepEqual(books.ordersOf(ana).map(({ id }) => id), ["open", "ended lately"]);
});

test("an order goes out with its transaction or not at all, and once", () => {
  const books = new Store(":memory:"), first = delivery("first", 1, { order: "stop" });
  books.addOrder(order("stop"));
  const stop = () => { const { state, hash } = books.ordersOf(ana)[0]; return [state, hash]; };
  books.sent(first);
  assert.deepEqual(stop(), ["sent", first.hash]);
  assert.throws(() => books.sent(delivery("second", 2, { order: "stop" })), /does not wait/);
  assert.equal(books.since(0).count, 1);
  books.unsent(first.hash);
  assert.deepEqual([stop(), books.since(0).count], [["waiting", null], 0]);
});

test("gives out the numbers that no transaction has", () => {
  const books = new Store(":memory:");
  const [mined, waiting, lost] = [delivery("mined", 5), delivery("waiting", 6), delivery("lost", 7)];
  for (const one of [mined, waiting, lost]) books.sent(one);
  assert.equal(books.freeNonce(5), 8);
  books.settle(mined.hash, "failed", { gas: 1n, spent: 2n }, { state: "waiting" });
  books.settle(lost.hash, "lost", { gas: 0n, spent: 0n }, { state: "waiting" });
  // The node may lag behind and count from one that is mined already.
  assert.deepEqual([books.freeNonce(5), books.freeNonce(9)], [7, 9]);
  assert.deepEqual(books.since(0), { count: 3, fresh: 0, gas: 6n, spent: 9n });
  // It can go out again under its old number, and is the same transaction then.
  books.sent(lost);
  assert.equal(books.freeNonce(5), 8);
});

test("one home line is one caller, however many addresses it has", () => {
  for (const [ip, line] of [["198.51.100.7", "198.51.100.7"], ["::ffff:198.51.100.7", "198.51.100.7"], ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2"], ["2001:0DB8:0001:0002::1", "2001:db8:1:2"], ["2001:db8::1", "2001:db8:0:0"], ["fe80::1%en0", "fe80:0:0:0"], ["::1", "0:0:0:0"], ["made up", "made up"], ["", ""]]) assert.equal(lineOf(ip), line, ip);
  assert.equal(callerId("2001:db8::1"), callerId("2001:db8::ffff:1"));
  assert.notEqual(callerId("2001:db8::1"), callerId("2001:db8:0:1::1"));
  assert.deepEqual([isSecret("a", "a"), isSecret("a", "b"), isSecret("", "a"), isSecret(undefined, "a")], [true, false, false, false]);
});
