import {
  concatHex, encodeAbiParameters, encodeFunctionData, getAddress, getCreate2Address, hashTypedData, hexToBigInt, keccak256, parseAbi, toHex,
  stringToHex, type Address, type Hex,
} from "viem";
import { signDigest, type KeyKind, type QuantumKey } from "./keys.ts";

/** What a quantum account does, where it lives, and what has to be signed for it. */

export type Call = { target: Address; value: bigint; data: Hex };
export type Approval = { nonce: bigint; deadline: bigint; key: KeyKind; publicKey: Hex; signature: Hex };

const STRUCTS = [
  "struct Call { address target; uint256 value; bytes data; }",
  "struct Approval { uint256 nonce; uint256 deadline; uint8 key; bytes publicKey; bytes signature; }",
] as const;

export const accountAbi = parseAbi([
  ...STRUCTS,
  "function execute(Call[] calls, Approval approval) payable",
  "function executeDigest(Call[] calls, uint256 nonce, uint256 deadline) view returns (bytes32)",
  "function messageDigest(bytes32 hash) view returns (bytes32)",
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
  "function dailyKeyHash() view returns (bytes32)",
  "function recoveryKeyHash() view returns (bytes32)",
  "function epoch() view returns (uint256)",
  "function nextRecoveryKeyHash() view returns (bytes32)",
  "function nextRecoveryKeyAt() view returns (uint256)",
  "function isNonceUsed(uint256 nonce) view returns (bool)",
  "function replaceDailyKey(bytes32 keyHash)",
  "function replaceRecoveryKey(bytes32 keyHash)",
  "function requestRecoveryKey(bytes32 keyHash)",
  "function dropRecoveryKeyRequest()",
  "function confirmRecoveryKey()",
  "function voidSignatures()",
  "function voidNonce(uint256 nonce)",
  "event Executed(bytes32 indexed digest, uint256 nonce, uint8 key)",
  "event DailyKeyReplaced(bytes32 keyHash)",
  "event RecoveryKeyRequested(bytes32 keyHash, uint256 at)",
  "event RecoveryKeyRequestDropped(bytes32 keyHash)",
  "event RecoveryKeyReplaced(bytes32 keyHash)",
  "event SignaturesVoided(uint256 epoch)",
  "event NonceVoided(uint256 nonce)",
  "error Busy()",
  "error Expired(uint256 deadline)",
  "error NonceUsed(uint256 nonce)",
  "error NotSigned()",
  "error NoContract(address target)",
  "error NotTheAccount()",
  "error NeedsRecoveryKey()",
  "error MissingKey()",
  "error TooEarly(uint256 at)",
]);

export const factoryAbi = parseAbi([
  ...STRUCTS,
  "function implementation() view returns (address)",
  "function accountOf(bytes32 dailyKeyHash, bytes32 recoveryKeyHash) view returns (address)",
  "function create(bytes32 dailyKeyHash, bytes32 recoveryKeyHash) returns (address account)",
  "function createAndExecute(bytes32 dailyKeyHash, bytes32 recoveryKeyHash, Call[] calls, Approval approval) payable",
  "function numberOf(address account) view returns (uint256)",
  "function accountCount() view returns (uint256)",
  "event AccountCreated(address indexed account, uint256 number, bytes32 dailyKeyHash, bytes32 recoveryKeyHash)",
]);

/** The first two keys of an account. Its address follows from them and never changes, whatever keys it gets later. */
export type FirstKeys = { dailyKeyHash: Hex; recoveryKeyHash: Hex };
export type Deployment = { chainId: number; factory: Address; implementation: Address };

/** Where the account of these keys is or will be, without asking the network. */
export function accountAddress({ factory, implementation }: Deployment, { dailyKeyHash, recoveryKeyHash }: FirstKeys): Address {
  // The factory creates a minimal proxy (ERC-1167) with CREATE2.
  const bytecode = concatHex(["0x3d602d80600a3d3981f3363d3d373d3d3d363d73", implementation, "0x5af43d82803e903d91602b57fd5bf3"]);
  const salt = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [dailyKeyHash, recoveryKeyHash]));
  return getCreate2Address({ from: factory, salt, bytecode });
}

const domain = (chainId: number, account: Address) => ({ name: "UNIX Quantum Account", version: "1", chainId, verifyingContract: account });

export type Terms = { chainId: number; account: Address; calls: readonly Call[]; nonce: bigint; deadline: bigint; epoch: bigint };

/** What a key signs to have calls carried out (EIP-712). */
export function executeDigest({ chainId, account, calls, nonce, deadline, epoch }: Terms): Hex {
  return hashTypedData({
    domain: domain(chainId, account),
    types: {
      Execute: [{ name: "calls", type: "Call[]" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }, { name: "epoch", type: "uint256" }],
      Call: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }],
    },
    primaryType: "Execute",
    message: { calls: [...calls], nonce, deadline, epoch },
  });
}

/** What a key signs to vouch for a message (ERC-1271). */
export function messageDigest({ chainId, account, hash, epoch }: { chainId: number; account: Address; hash: Hex; epoch: bigint }): Hex {
  return hashTypedData({
    domain: domain(chainId, account),
    types: { Message: [{ name: "hash", type: "bytes32" }, { name: "epoch", type: "uint256" }] },
    primaryType: "Message",
    message: { hash, epoch },
  });
}

/** Nonces are drawn at random, so signed calls can be carried out in any order and orders can wait next to them. */
export const newNonce = () => hexToBigInt(toHex(crypto.getRandomValues(new Uint8Array(32))));

/** Signs calls. Whoever holds the result can carry them out, once, until the deadline, and nothing else. */
export function approve(key: QuantumKey, terms: Omit<Terms, "nonce"> & { nonce?: bigint }): Approval {
  const { deadline, nonce = newNonce() } = terms;
  return { nonce, deadline, key: key.kind, publicKey: toHex(key.publicKey), signature: toHex(signDigest(key, executeDigest({ ...terms, nonce }))) };
}

/** An ERC-1271 signature for apps that ask the account whether it signed something. */
export function signMessageHash(key: QuantumKey, message: { chainId: number; account: Address; hash: Hex; epoch: bigint }): Hex {
  return encodeAbiParameters(
    [{ type: "uint8" }, { type: "bytes" }, { type: "bytes" }],
    [key.kind, toHex(key.publicKey), toHex(signDigest(key, messageDigest(message)))],
  );
}

/** What an owner signs, as a message, to read the orders the courier keeps for them. */
export const sessionHash = (until: number): Hex => keccak256(stringToHex(`Read my waiting orders at UNIX until ${until}`));

export type Transaction = { to: Address; data: Hex };

/** The transaction that carries signed calls out. Any wallet can send it, and one that does not exist yet is created on the way. */
export function delivery(calls: readonly Call[], approval: Approval, account: Address, create?: { factory: Address; keys: FirstKeys }): Transaction {
  if (!create) return { to: account, data: encodeFunctionData({ abi: accountAbi, functionName: "execute", args: [[...calls], approval] }) };
  const { dailyKeyHash, recoveryKeyHash } = create.keys;
  return { to: create.factory, data: encodeFunctionData({ abi: factoryAbi, functionName: "createAndExecute", args: [dailyKeyHash, recoveryKeyHash, [...calls], approval] }) };
}

/** Calls and approvals as JSON and back: numbers travel as decimal strings. */
export type Wire<T> = T extends bigint ? string : T extends readonly (infer U)[] ? Wire<U>[] : T extends object ? { [K in keyof T]: Wire<T[K]> } : T;
export type Signed = { calls: Call[]; approval: Approval };

export const toWire = ({ calls, approval }: { calls: readonly Call[]; approval: Approval }): Wire<Signed> => ({
  calls: calls.map((call) => ({ ...call, value: call.value.toString() })),
  approval: { ...approval, nonce: approval.nonce.toString(), deadline: approval.deadline.toString() },
});

const hex = (value: unknown, what: string): Hex => {
  if (typeof value !== "string" || !/^0x([0-9a-f]{2})*$/i.test(value)) throw new Error(`${what} is not hex`);
  return value as Hex;
};
const number = (value: unknown, what: string): bigint => {
  if (typeof value !== "string" || !/^\d{1,78}$/.test(value) || BigInt(value) >= 1n << 256n) throw new Error(`${what} is not a number`);
  return BigInt(value);
};

/** Reads signed calls from somewhere else. Throws on anything that is not exactly that. */
export function fromWire(input: unknown): Signed {
  const { calls, approval } = (input ?? {}) as { calls?: unknown; approval?: Record<string, unknown> };
  if (!Array.isArray(calls) || calls.length > 32) throw new Error("calls is not a list of calls");
  if (!approval || (approval.key !== 0 && approval.key !== 1)) throw new Error("approval is missing");
  return {
    calls: calls.map((call, i) => ({ target: getAddress(hex(call?.target, `target ${i}`)), value: number(call?.value, `value ${i}`), data: hex(call?.data, `data ${i}`) })),
    approval: {
      nonce: number(approval.nonce, "nonce"),
      deadline: number(approval.deadline, "deadline"),
      key: approval.key,
      publicKey: hex(approval.publicKey, "publicKey"),
      signature: hex(approval.signature, "signature"),
    },
  };
}
