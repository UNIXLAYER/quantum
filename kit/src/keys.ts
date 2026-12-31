import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english";
import { hexToBytes, keccak256, toHex, type Hex } from "viem";
import * as mlDsa from "../vendor/xlayer-pqc/ml-dsa/index.js";
import * as slhDsa from "../vendor/xlayer-pqc/slh-dsa/index.js";

/**
 * The keys of an account. 24 words are the whole of it: both keys come out of
 * them, on any device, for as long as the words exist.
 *
 * Signing and checking go through X Layer's own SDK (vendor/xlayer-pqc), so a
 * signature made here is what the network checks, byte for byte.
 */

/** Which key signs. The numbers are the contract's. */
export const DAILY = 0;
export const RECOVERY = 1;
export type KeyKind = typeof DAILY | typeof RECOVERY;

export type QuantumKey = { kind: KeyKind; publicKey: Uint8Array; secretKey: Uint8Array };

/** 24 words: 256 bits of chance. */
export const newPhrase = () => generateMnemonic(wordlist, 256);
/** Words the way people type them: any case, any spacing. */
export const tidyPhrase = (words: string) => words.trim().toLowerCase().split(/\s+/).join(" ");
export const isPhrase = (words: string) => words.split(" ").length === 24 && validateMnemonic(words, wordlist);
export const isWord = (word: string) => wordlist.includes(word);

const text = (value: string) => new TextEncoder().encode(value);
const HARDENED = 0x8000_0000;

/** SLIP-0010 for keys that only have hardened children. */
export function derive(curve: string, seed: Uint8Array, path: readonly number[]): Uint8Array {
  let node = hmac(sha512, text(curve), seed);
  for (const index of path) {
    const data = new Uint8Array(37);
    data.set(node.subarray(0, 32), 1);
    new DataView(data.buffer).setUint32(33, HARDENED + index);
    node = hmac(sha512, node.subarray(32), data);
  }
  return node.slice(0, 32);
}

/**
 * m/44'/60'/35699'/0'/index'. For the daily key this is the path OKX Wallet uses
 * for its own ML-DSA-65 keys, so the same words give the same key there.
 */
const path = (index: number) => [44, 60, 35_699, 0, index];

/** The 32 bytes a daily key grows from. A device needs nothing else, and nothing else can be worked out from them. */
export const dailySeed = (phrase: string, index = 0) => derive("ML-DSA-65 seed", mnemonicToSeedSync(phrase), path(index));

export function dailyKey(seed: Uint8Array): QuantumKey {
  return { kind: DAILY, ...mlDsa.keygenFromSeed(seed) };
}

/** Takes about a tenth of a second. Only ever made from the words, when the words are at hand. */
export function recoveryKey(phrase: string, index = 0): QuantumKey {
  const leaf = derive("SLH-DSA-SHA2-128s seed", mnemonicToSeedSync(phrase), path(index));
  // One third of these 48 bytes ends up in the public key, so they are not the leaf itself.
  const seed = hmac(sha512, text("SLH-DSA-SHA2-128s keygen"), leaf).slice(0, slhDsa.SEED_LEN);
  return { kind: RECOVERY, ...slhDsa.keygenFromSeed(seed) };
}

/** What the contract keeps of a key. */
export const keyHash = (key: Pick<QuantumKey, "publicKey">): Hex => keccak256(key.publicKey);

/** Signs 32 bytes. The daily key takes milliseconds, the recovery key a few seconds. */
export function signDigest(key: QuantumKey, digest: Hex): Uint8Array {
  const message = hexToBytes(digest);
  if (message.length !== 32) throw new Error("Only 32-byte digests are signed");
  return key.kind === DAILY ? mlDsa.sign(key.secretKey, message) : slhDsa.sign(key.secretKey, message);
}

/** The same check the network does, on this computer. */
export function isSigned(kind: KeyKind, publicKey: Hex, digest: Hex, signature: Hex): boolean {
  const [key, message, signed] = [hexToBytes(publicKey), hexToBytes(digest), hexToBytes(signature)];
  if (message.length !== 32) return false;
  if (kind === DAILY) return key.length === mlDsa.PK_LEN && signed.length === mlDsa.SIG_LEN && mlDsa.verify(key, message, signed);
  return key.length === slhDsa.PK_LEN && signed.length === slhDsa.SIG_LEN && slhDsa.verify(key, message, signed);
}

/** The question for X Layer itself: an eth_call that answers 1 for a valid signature. */
export function networkCheck(kind: KeyKind, publicKey: Hex, digest: Hex, signature: Hex): { to: Hex; data: Hex } {
  const [key, message, signed] = [hexToBytes(publicKey), hexToBytes(digest), hexToBytes(signature)];
  const input = kind === DAILY ? mlDsa.encodeVerifyInput(key, signed, message) : slhDsa.encodeVerifyInput(key, message, signed);
  return { to: (kind === DAILY ? mlDsa.ML_DSA_PRECOMPILE_ADDRESS_HEX : slhDsa.SLH_DSA_PRECOMPILE_ADDRESS_HEX) as Hex, data: toHex(input) };
}
