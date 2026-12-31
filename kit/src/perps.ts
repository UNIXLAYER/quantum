import { hmac } from "@noble/hashes/hmac.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { decodeFunctionData, encodeFunctionData, getAddress, hashTypedData, hexToBigInt, hexToBytes, hexToString, isAddress, isAddressEqual, isHex, keccak256, parseAbi, stringToBytes, stringToHex, toHex, type Address, type Hex } from "viem";
import type { Call } from "./account.ts";
import { DAILY, dailyKey, isSigned, signDigest, type QuantumKey } from "./keys.ts";

/**
 * Quantum Perps: what a trader signs, what a position pays, and what X Layer gets
 * to see of a finished one. The contract does all of this again by itself, so
 * whatever is worked out here has to come to the same digit.
 */

const STRUCTS = [
  "struct Order { address account; bytes32 market; bool long; uint32 leverage; uint32 ceiling; uint64 collateral; uint128 limit; uint64 signedAt; uint256 nonce; }",
  "struct Result { Order order; uint256 orderKey; bytes orderSignature; uint64 openedAt; uint128 entry; uint64 endedAt; uint128 exit; uint8 end; uint64 closeSignedAt; uint256 closeKey; bytes closeSignature; }",
  "struct Entrant { uint128 balance; int128 net; uint64 joinedAt; uint32 number; uint32 trades; uint32 invited; address inviter; }",
  "struct Row { address account; Entrant entrant; }",
  "struct TradingKey { address place; uint48 from; uint48 until; }",
] as const;

export const perpsAbi = parseAbi([
  ...STRUCTS,
  "function join(bytes tradingKey, address inviter)",
  "function setTradingKey(bytes tradingKey)",
  "function settle(Result[] results)",
  "function positionOf(Order order) view returns (bytes32)",
  "function closeDigest(bytes32 position, uint64 signedAt) view returns (bytes32)",
  "function payoutOf(bool long, uint256 leverage, uint256 ceiling, uint256 collateral, uint256 entry, uint256 exit) pure returns (uint256 payout, uint8 line)",
  "function isSettled(bytes32 position) view returns (bool)",
  "function entrantOf(address account) view returns (Entrant)",
  "function entrantCount() view returns (uint256)",
  "function entrantsFrom(uint256 first, uint256 most) view returns (Row[])",
  "function tradingKeysOf(address account) view returns (TradingKey[])",
  "function balanceOf(address account) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function DESK() view returns (address)",
  "function ACCOUNTS() view returns (address)",
  "function START() view returns (uint256)",
  "function END() view returns (uint256)",
  "event Joined(address indexed account, uint256 number, address indexed inviter)",
  "event TradingKeySet(address indexed account, uint256 index, bytes32 keyHash)",
  "event Settled(bytes32 indexed position, address indexed account, bytes32 indexed market, bool long, uint256 leverage, uint256 collateral, uint256 entry, uint256 exit, uint256 payout, uint8 end, uint64 openedAt, uint64 endedAt)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "error SeasonOver()",
  "error NotPostQuantum(address account)",
  "error AlreadyJoined()",
  "error NotJoined(address account)",
  "error NotTheDesk()",
  "error PaperOnly()",
  "error Refused(uint256 index, string reason)",
  "error NotAKey(uint256 length)",
  "error NotStored()",
]);

/** Paper dollars have six decimals. */
export const DOLLAR = 10n ** 6n;
/** Index prices are whole numbers with eight decimals, and with fourteen for $UNIX, whose price begins far behind the point. */
export const priceDecimals = (market: string): number => (market === "UNIX" ? 14 : 8);
export const priceUnit = (market: string): bigint => 10n ** BigInt(priceDecimals(market));
export const START_BALANCE = 1_000n * DOLLAR;
export const INVITE_BONUS = 50n * DOLLAR;
export const INVITES_PAID = 20;

export const END_CLOSED = 0;
export const END_LIQUIDATED = 1;
export const END_CEILING = 2;
export const END_SEASON = 3;
export type PerpsEnd = typeof END_CLOSED | typeof END_LIQUIDATED | typeof END_CEILING | typeof END_SEASON;

/** `limit` is the worst entry price the trader takes, spread included, or 0 for any. `signedAt` is in milliseconds. */
export type PerpsOrder = { account: Address; market: string; long: boolean; leverage: number; ceiling: number; collateral: bigint; limit: bigint; signedAt: bigint; nonce: bigint };

const ONE = 10_000n;
const FEE = 1n;
const SPREAD = 1n;

/** What a position pays in units of the paper dollar, and which line it has reached. The same sum as in the contract. */
export function payoutOf({ long, leverage, ceiling, collateral }: Pick<PerpsOrder, "long" | "leverage" | "ceiling" | "collateral">, entry: bigint, exit: bigint): { payout: bigint; line: PerpsEnd } {
  const bought = (long ? entry : exit) * (ONE + SPREAD);
  const sold = (long ? exit : entry) * (ONE - SPREAD);
  const opened = long ? bought : sold;
  const size = BigInt(leverage);
  const margin = collateral * (ONE - size * FEE) * opened;
  const worth = margin + (sold - bought) * collateral * size * ONE;
  if (worth * 50n <= margin) return { payout: 0n, line: END_LIQUIDATED };
  const most = BigInt(ceiling) * collateral;
  if (worth >= most * ONE * opened) return { payout: most, line: END_CEILING };
  return { payout: worth / (ONE * opened), line: END_CLOSED };
}

/** Whether an order takes this entry price. */
export const withinLimit = ({ long, limit }: Pick<PerpsOrder, "long" | "limit">, entry: bigint): boolean =>
  limit === 0n || (long ? entry * (ONE + SPREAD) <= limit * ONE : entry * (ONE - SPREAD) >= limit * ONE);

// --------------------------------------------------------------- signatures

/** Where the season lives. Part of everything that is signed, so nothing signed for one counts in another. */
export type Ledger = { chainId: number; address: Address };
const domain = ({ chainId, address }: Ledger) => ({ name: "UNIX Quantum Perps", version: "1", chainId, verifyingContract: address });
export const marketId = (market: string): Hex => stringToHex(market, { size: 32 });
export const marketName = (id: Hex): string => hexToString(id, { size: 32 });

/** What a trader signs to open a position, and the name of it from then on. */
export const positionOf = (order: PerpsOrder, ledger: Ledger): Hex => hashTypedData({
  domain: domain(ledger),
  types: {
    Open: [
      { name: "account", type: "address" }, { name: "market", type: "bytes32" }, { name: "long", type: "bool" }, { name: "leverage", type: "uint32" }, { name: "ceiling", type: "uint32" },
      { name: "collateral", type: "uint64" }, { name: "limit", type: "uint128" }, { name: "signedAt", type: "uint64" }, { name: "nonce", type: "uint256" },
    ],
  },
  primaryType: "Open",
  message: { ...order, market: marketId(order.market) },
});

const about = (primaryType: "Close" | "Cancel") => (position: Hex, signedAt: bigint, ledger: Ledger): Hex => hashTypedData({
  domain: domain(ledger),
  types: { [primaryType]: [{ name: "position", type: "bytes32" }, { name: "signedAt", type: "uint64" }] },
  primaryType,
  message: { position, signedAt },
});
/** To close an open position. X Layer checks it. */
export const closeDigest = about("Close");
/** To take back an order that has not been filled. Only the desk checks it, since nothing of it reaches X Layer. */
export const cancelDigest = about("Cancel");
/** To read one's own orders and positions for a while. */
export const sessionDigest = (account: Address, until: bigint, ledger: Ledger): Hex => hashTypedData({
  domain: domain(ledger),
  types: { Session: [{ name: "account", type: "address" }, { name: "until", type: "uint64" }] },
  primaryType: "Session",
  message: { account, until },
});

/**
 * The seed of the key that signs orders. It follows from the account's daily key,
 * so whoever can open the account has it on every device, and it leads nowhere
 * back. The key can do nothing but trade: a page that holds it holds no power
 * over the account itself.
 */
export function tradingSeed(daily: QuantumKey, { chainId, address }: Ledger): Uint8Array {
  const about = new Uint8Array([...daily.secretKey, ...hexToBytes(address), ...hexToBytes(toHex(chainId, { size: 32 }))]);
  return hmac(sha512, stringToBytes("UNIX Quantum Perps trading key"), about).slice(0, 32);
}
/** The same for an address without a daily key of ours, such as one that X Layer upgraded. */
export const randomTradingSeed = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));
/** ML-DSA-65, like a daily key. */
export const tradingKey = (seed: Uint8Array): QuantumKey => dailyKey(seed);

export const signInstruction = (key: QuantumKey, digest: Hex): Hex => toHex(signDigest(key, digest));
export const isInstruction = (publicKey: Hex, digest: Hex, signature: Hex): boolean => isSigned(DAILY, publicKey, digest, signature);
export const tradingKeyHash = (publicKey: Hex): Hex => keccak256(publicKey);

/** Random, so two orders that are otherwise the same are two positions. */
export const orderNonce = (): bigint => hexToBigInt(toHex(crypto.getRandomValues(new Uint8Array(32))));

/** Orders travel as JSON, whose numbers cannot hold what these fields can. */
export type OrderOnTheWire = Omit<PerpsOrder, "collateral" | "limit" | "signedAt" | "nonce"> & { collateral: string; limit: string; signedAt: string; nonce: string };
export const orderToWire = (order: PerpsOrder): OrderOnTheWire => ({ ...order, collateral: `${order.collateral}`, limit: `${order.limit}`, signedAt: `${order.signedAt}`, nonce: `${order.nonce}` });
/** Reads one back. Throws on anything that is not exactly an order: the signature is checked over what comes out here. */
export function orderFromWire(wire: unknown): PerpsOrder {
  const { account, market, long, leverage, ceiling, collateral, limit, signedAt, nonce } = (wire ?? {}) as Record<string, unknown>;
  const whole = (value: unknown, bits: bigint) => {
    if (typeof value !== "string" || !/^(0|[1-9]\d{0,77})$/.test(value) || BigInt(value) >> bits) throw new Error("Not an order");
    return BigInt(value);
  };
  if (typeof account !== "string" || !isAddress(account, { strict: false }) || typeof market !== "string" || !/^[A-Z]{2,10}$/.test(market) || typeof long !== "boolean") throw new Error("Not an order");
  if (![leverage, ceiling].every((value) => Number.isInteger(value) && Number(value) > 0 && Number(value) < 2 ** 32)) throw new Error("Not an order");
  return { account: getAddress(account), market, long, leverage: Number(leverage), ceiling: Number(ceiling), collateral: whole(collateral, 64n), limit: whole(limit, 128n), signedAt: whole(signedAt, 64n), nonce: whole(nonce, 256n) };
}

// ------------------------------------------------------------------ results

/** A finished position with everything X Layer needs to work it out again. Times in milliseconds. */
export type PerpsResult = {
  order: PerpsOrder; orderKey: number; orderSignature: Hex;
  openedAt: bigint; entry: bigint; endedAt: bigint; exit: bigint; end: PerpsEnd;
  /** The trader's own word that it ends here, for a position that no line and no season's end finished. */
  close?: { signedAt: bigint; key: number; signature: Hex };
};

/** The call with which the desk hands finished positions to X Layer, in the order in which they ended. */
export const settleCall = (ledger: Ledger, results: readonly PerpsResult[]): Call => ({
  target: ledger.address, value: 0n,
  data: encodeFunctionData({
    abi: perpsAbi, functionName: "settle",
    args: [results.map(({ order, orderKey, close, ...rest }) => ({
      ...rest, order: { ...order, market: marketId(order.market) }, orderKey: BigInt(orderKey),
      closeSignedAt: close?.signedAt ?? 0n, closeKey: BigInt(close?.key ?? 0), closeSignature: close?.signature ?? "0x" as Hex,
    }))],
  }),
});

/** Reads them back out of a call. Null for a call that settles nothing. */
export function resultsIn({ target, data }: Pick<Call, "target" | "data">, ledger: Ledger): PerpsResult[] | null {
  if (!isAddressEqual(target, ledger.address)) return null;
  const { functionName, args } = decodeFunctionData({ abi: perpsAbi, data });
  if (functionName !== "settle") return null;
  return args[0].map(({ order, orderKey, closeSignedAt, closeKey, closeSignature, end, ...rest }) => ({
    ...rest, order: { ...order, market: marketName(order.market) }, orderKey: Number(orderKey), end: end as PerpsEnd,
    ...(closeSignature !== "0x" && { close: { signedAt: closeSignedAt, key: Number(closeKey), signature: closeSignature } }),
  }));
}

export const joinCall = (ledger: Ledger, publicKey: Hex, inviter: Address | null): Call => {
  if (!isHex(publicKey) || publicKey.length !== 2 + 2 * 1952) throw new Error("Not a trading key");
  return { target: ledger.address, value: 0n, data: encodeFunctionData({ abi: perpsAbi, functionName: "join", args: [publicKey, inviter ?? "0x0000000000000000000000000000000000000000"] }) };
};
export const setTradingKeyCall = (ledger: Ledger, publicKey: Hex): Call => ({ target: ledger.address, value: 0n, data: encodeFunctionData({ abi: perpsAbi, functionName: "setTradingKey", args: [publicKey] }) });
