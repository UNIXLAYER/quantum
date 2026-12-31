import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { toHex } from "viem";
import { DAILY, RECOVERY, dailyKey, dailySeed, derive, isPhrase, isSigned, keyHash, newPhrase, recoveryKey, signDigest, tidyPhrase } from "../src/keys.ts";

const WORDS = "abandon ".repeat(23) + "art";
const digest = toHex(createHash("sha256").update("a digest").digest());

test("derives ML-DSA-65 keys the way OKX Wallet does", () => {
  // The published values of the derivation OKX Wallet uses, from its own test suite.
  const { vectors } = JSON.parse(readFileSync(new URL("./vectors/slip10-ml-dsa.json", import.meta.url), "utf8"));
  const input = Uint8Array.from({ length: 16 }, (_, i) => i);
  const ours = vectors.filter((vector: { algorithm: string }) => vector.algorithm === "ML-DSA-65");
  assert.equal(ours.length, 6);
  for (const { path, publicKeySha256 } of ours) {
    const indices = path.split("/").slice(1).map((part: string) => Number(part.slice(0, -1)));
    const { publicKey } = dailyKey(derive("ML-DSA-65 seed", input, indices));
    assert.equal(createHash("sha256").update(publicKey).digest("hex"), publicKeySha256, path);
  }
});

test("24 words give the same two keys every time, and another pair for every index", () => {
  assert.ok(isPhrase(WORDS));
  const daily = [0, 0, 1].map((index) => keyHash(dailyKey(dailySeed(WORDS, index))));
  const recovery = [0, 0, 1].map((index) => keyHash(recoveryKey(WORDS, index)));
  for (const hashes of [daily, recovery]) {
    assert.equal(hashes[0], hashes[1]);
    assert.notEqual(hashes[0], hashes[2]);
  }
});

test("new phrases are 24 valid words, and typing them loosely is fine", () => {
  const phrase = newPhrase();
  assert.ok(isPhrase(phrase));
  assert.equal(tidyPhrase(`  ${phrase.toUpperCase().replaceAll(" ", "  \n")} `), phrase);
  assert.notEqual(newPhrase(), phrase);
  assert.ok(!isPhrase("abandon ".repeat(11) + "about")); // 12 words
  assert.ok(!isPhrase(WORDS.replace("art", "abandon"))); // checksum
});

test("both keys sign, and only what they signed holds", () => {
  for (const key of [dailyKey(dailySeed(WORDS)), recoveryKey(WORDS)]) {
    const publicKey = toHex(key.publicKey);
    const signature = toHex(signDigest(key, digest));
    assert.ok(isSigned(key.kind, publicKey, digest, signature));
    assert.ok(!isSigned(key.kind, publicKey, toHex(new Uint8Array(32)), signature));
    assert.ok(!isSigned(key.kind === DAILY ? RECOVERY : DAILY, publicKey, digest, signature));
    assert.throws(() => signDigest(key, "0x1234"));
  }
});
