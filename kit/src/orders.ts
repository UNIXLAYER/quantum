import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import type { Call } from "./account.ts";

/**
 * Orders that wait: a signed batch whose first call only goes through once a
 * condition holds. The courier it names can carry it out when its time has come,
 * or not at all, and nothing else. Nobody else can do anything with it.
 */

export const conditionsAbi = parseAbi([
  "function sqrtPriceAtMost(bytes32 poolId, uint160 limitX96) view",
  "function sqrtPriceAtLeast(bytes32 poolId, uint160 limitX96) view",
  "function notBefore(uint256 time) view",
  "function sqrtPriceOf(bytes32 poolId) view returns (uint160 price)",
  "error PriceNotReached(uint160 sqrtPriceX96)",
  "error PriceInMotion()",
  "error TooEarly(uint256 time)",
  "error NoPool()",
]);

/** The pool's price is coins per quote, as a square root: it falls while the coin gains. */
export function sqrtPriceFor(coinPrice: number, quoteDecimals: number): bigint {
  if (!(coinPrice > 0) || !Number.isFinite(coinPrice)) throw new Error("A price is above zero");
  const root = Math.sqrt(10 ** (18 - quoteDecimals) / coinPrice);
  // Beyond 2^53 a float only holds the leading digits, which is far finer than any price shown.
  return BigInt(Math.round(root * 2 ** 48)) << 48n;
}

export const coinPriceFrom = (sqrtPriceX96: bigint, quoteDecimals: number) => {
  const root = Number(sqrtPriceX96) / 2 ** 96;
  return 10 ** (18 - quoteDecimals) / (root * root);
};

/** The coin is worth this much or more: take a profit, or buy a breakout. */
export const whenAtLeast = (conditions: Address, poolId: Hex, coinPrice: number, quoteDecimals: number): Call => ({
  target: conditions, value: 0n, data: encodeFunctionData({ abi: conditionsAbi, functionName: "sqrtPriceAtMost", args: [poolId, sqrtPriceFor(coinPrice, quoteDecimals)] }),
});

/** The coin is worth this much or less: buy a dip, or stop a loss. */
export const whenAtMost = (conditions: Address, poolId: Hex, coinPrice: number, quoteDecimals: number): Call => ({
  target: conditions, value: 0n, data: encodeFunctionData({ abi: conditionsAbi, functionName: "sqrtPriceAtLeast", args: [poolId, sqrtPriceFor(coinPrice, quoteDecimals)] }),
});

/** Not before this moment, in unix seconds. */
export const whenAfter = (conditions: Address, time: number): Call => ({
  target: conditions, value: 0n, data: encodeFunctionData({ abi: conditionsAbi, functionName: "notBefore", args: [BigInt(time)] }),
});
