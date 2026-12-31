import {
  concatHex, encodeAbiParameters, encodeFunctionData, getAddress, getCreate2Address, hashTypedData, hexToBigInt, keccak256, parseAbi, toHex,
  stringToHex, zeroAddress, type Address, type Hex,
} from "viem";
import { DAILY, isSigned, signDigest, type KeyKind, type QuantumKey } from "./keys.ts";

/** What a quantum account does, where it lives, and what has to be signed for it. */

export type Call = { target: Address; value: bigint; data: Hex };
/** `courier` is the only address that may deliver the calls, or zero for anybody. */
export type Approval = { nonce: bigint; deadline: bigint; courier: Address; key: KeyKind; publicKey: Hex; signature: Hex };
export const ANYBODY = zeroAddress;

const STRUCTS = [
  "struct Call { address target; uint256 value; bytes data; }",
  "struct Approval { uint256 nonce; uint256 deadline; address courier; uint8 key; bytes publicKey; bytes signature; }",
] as const;

export const accountAbi = parseAbi([
  ...STRUCTS,
  "function execute(Call[] calls, Approval approval) payable",
  "function executeDigest(uint8 key, Call[] calls, uint256 nonce, uint256 deadline, address courier) view returns (bytes32)",
  "function messageDigest(uint8 key, bytes32 hash) view returns (bytes32)",
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
  "function dailyKeyHash() view returns (bytes32)",
  "function recoveryKeyHash() view returns (bytes32)",
  "function epochOf(uint8 key) view returns (uint256)",
  "function nextDailyKeyHash() view returns (bytes32)",
  "function nextRecoveryKeyHash() view returns (bytes32)",
  "function nextKeysAt() view returns (uint256)",
  "function NEW_KEYS_DELAY() view returns (uint256)",
  "function NEW_KEYS_WINDOW() view returns (uint256)",
  "function isNonceUsed(uint8 key, uint256 nonce) view returns (bool)",
  "function replaceDailyKey(bytes32 keyHash)",
  "function replaceRecoveryKey(bytes32 keyHash)",
  "function requestNewKeys(bytes32 dailyKeyHash, bytes32 recoveryKeyHash)",
  "function dropNewKeys()",
  "function confirmNewKeys(uint8 key, bytes publicKey, bytes signature)",
  "function takeOverDigest() view returns (bytes32)",
  "function voidSignatures()",
  "function voidNonce(uint8 key, uint256 nonce)",
  "event Executed(bytes32 indexed digest, uint256 nonce, uint8 key)",
  "event DailyKeyReplaced(bytes32 keyHash)",
  "event RecoveryKeyReplaced(bytes32 keyHash)",
  "event NewKeysRequested(bytes32 dailyKeyHash, bytes32 recoveryKeyHash, uint256 time)",
  "event NewKeysDropped(bytes32 dailyKeyHash, bytes32 recoveryKeyHash)",
  "event SignaturesVoided(uint8 key, uint256 epoch)",
  "event NonceVoided(uint8 key, uint256 nonce)",
  "error Busy()",
  "error Expired(uint256 time)",
  "error NotTheCourier(address courier)",
  "error NonceUsed(uint256 nonce)",
  "error NotSigned()",
  "error NoContract(address target)",
  "error NotTheAccount()",
  "error NeedsRecoveryKey()",
  "error MissingKey()",
  "error TooEarly(uint256 time)",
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

/** `epoch` is the one of the key that signs: the account keeps one for each. */
export type Terms = { chainId: number; account: Address; calls: readonly Call[]; nonce: bigint; deadline: bigint; courier: Address; epoch: bigint };

/** What a key signs to have calls carried out (EIP-712). */
export function executeDigest({ chainId, account, calls, nonce, deadline, courier, epoch }: Terms): Hex {
  return hashTypedData({
    domain: domain(chainId, account),
    types: {
      Execute: [{ name: "calls", type: "Call[]" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }, { name: "courier", type: "address" }, { name: "epoch", type: "uint256" }],
      Call: [{ name: "target", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }],
    },
    primaryType: "Execute",
    message: { calls: [...calls], nonce, deadline, courier, epoch },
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

/**
 * Signs calls. They can be carried out once, until the deadline, exactly as they
 * are: by the courier they name, or by anybody who holds the result. Two batches
 * signed under one nonce exclude each other.
 */
export function approve(key: QuantumKey, terms: Omit<Terms, "nonce" | "courier"> & { nonce?: bigint; courier?: Address }): Approval {
  const { deadline, nonce = newNonce(), courier = ANYBODY } = terms;
  return { nonce, deadline, courier, key: key.kind, publicKey: toHex(key.publicKey), signature: toHex(signDigest(key, executeDigest({ ...terms, nonce, courier }))) };
}

/** An ERC-1271 signature for apps that ask the account whether it signed something. */
export function signMessageHash(key: QuantumKey, message: { chainId: number; account: Address; hash: Hex; epoch: bigint }): Hex {
  return encodeAbiParameters(
    [{ type: "uint8" }, { type: "bytes" }, { type: "bytes" }],
    [key.kind, toHex(key.publicKey), toHex(signDigest(key, messageDigest(message)))],
  );
}

/** Seconds from asking for the keys of new words until they can take over, and how long they can after that. */
export const NEW_KEYS_DELAY = 7 * 86_400;
export const NEW_KEYS_WINDOW = 30 * 86_400;

/** A request for the keys of new words. `time` is the moment from which they can take over, as the account has it in `nextKeysAt`. */
export type TakeOver = { chainId: number; account: Address; dailyKeyHash: Hex; recoveryKeyHash: Hex; time: bigint };

/** What one of the two requested keys signs to take over (EIP-712). It counts for this one request. */
export function takeOverDigest({ chainId, account, ...message }: TakeOver): Hex {
  return hashTypedData({
    domain: domain(chainId, account),
    types: { TakeOver: [{ name: "dailyKeyHash", type: "bytes32" }, { name: "recoveryKeyHash", type: "bytes32" }, { name: "time", type: "uint256" }] },
    primaryType: "TakeOver",
    message,
  });
}

/** Proof that somebody has the new words, by either of the two keys. */
export type NewKeyProof = { key: KeyKind; publicKey: Hex; signature: Hex };
export function takeOver(key: QuantumKey, request: TakeOver): NewKeyProof {
  const publicKey = toHex(key.publicKey);
  if (keccak256(publicKey) !== (key.kind === DAILY ? request.dailyKeyHash : request.recoveryKeyHash)) throw new Error("This is not one of the requested keys");
  return { key: key.kind, publicKey, signature: toHex(signDigest(key, takeOverDigest(request))) };
}
/** The same check the account does, before anything is sent. */
export const isTakeOver = ({ key, publicKey, signature }: NewKeyProof, request: TakeOver): boolean =>
  keccak256(publicKey) === (key === DAILY ? request.dailyKeyHash : request.recoveryKeyHash) && isSigned(key, publicKey, takeOverDigest(request), signature);

/** What an owner signs, as a message, to read the orders the courier keeps for them. */
export const sessionHash = (until: number): Hex => keccak256(stringToHex(`Read my waiting orders at UNIX until ${until}`));

export type Transaction = { to: Address; data: Hex };

/**
 * The transaction that carries signed calls out. An account that does not exist yet is created on the way, which only
 * works for calls that anybody may deliver: the account sees the factory then, not the wallet behind it.
 */
export function delivery(calls: readonly Call[], approval: Approval, account: Address, create?: { factory: Address; keys: FirstKeys }): Transaction {
  if (!create) return { to: account, data: encodeFunctionData({ abi: accountAbi, functionName: "execute", args: [[...calls], approval] }) };
  const { dailyKeyHash, recoveryKeyHash } = create.keys;
  return { to: create.factory, data: encodeFunctionData({ abi: factoryAbi, functionName: "createAndExecute", args: [dailyKeyHash, recoveryKeyHash, [...calls], approval] }) };
}

/** Puts requested keys in place once their time has come. One of them has signed for it, and anybody can send it. */
export const confirmation = (account: Address, by: NewKeyProof): Transaction => ({ to: account, data: encodeFunctionData({ abi: accountAbi, functionName: "confirmNewKeys", args: [by.key, by.publicKey, by.signature] }) });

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
      courier: getAddress(hex(approval.courier, "courier")),
      key: approval.key,
      publicKey: hex(approval.publicKey, "publicKey"),
      signature: hex(approval.signature, "signature"),
    },
  };
}
