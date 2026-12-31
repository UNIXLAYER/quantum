import { BaseError, decodeErrorResult, parseAbi, type Hex } from "viem";
import { accountAbi } from "./account.ts";

/** Why X Layer refuses a batch, in words a person can act on. */

const errors = [
  ...accountAbi,
  ...parseAbi([
    "error PriceNotReached(uint160 sqrtPriceX96)", "error V4TooLittleReceived(uint256 minAmountOutReceived, uint256 amountReceived)", "error TransactionDeadlinePassed()", "error InsufficientBalance()",
    "error AllowanceExpired(uint256 deadline)", "error InsufficientAllowance(uint256 amount)", "error NotFeeRecipient(address caller, address recipient)", "error FirstBuyRouteFailed(uint256 received, uint256 minimum)",
    "error Error(string message)", "error SeasonOver()", "error AlreadyJoined()", "error NotPostQuantum(address account)",
  ]),
];

export const WORDS: Record<string, string> = {
  V4TooLittleReceived: "The price moved past your limit",
  PriceNotReached: "The price is not there yet",
  TransactionDeadlinePassed: "The trade ran out of time, sign again",
  FirstBuyRouteFailed: "The price moved before the first buy went through. Try again",
  NeedsRecoveryKey: "This needs the recovery key",
  NonceUsed: "This was already carried out",
  NotTheCourier: "This was signed for another courier",
  TooEarly: "It is too early for that",
  NotSigned: "X Layer did not accept the signature",
  Expired: "The signature has run out, sign again",
  NotFeeRecipient: "This account does not hold the fees of that coin",
  InsufficientBalance: "The account does not hold enough",
  NoContract: "There is no contract at that address",
  SeasonOver: "The season is over",
  AlreadyJoined: "This account has joined already",
  NotPostQuantum: "The old key of this account still works, so it cannot join",
};

const said = (error: unknown) => (error instanceof BaseError ? `${error.shortMessage} ${error.details ?? ""}` : String((error as Error)?.message ?? error)).slice(0, 300);

/** The reason a contract gave for refusing, or null if there is none in the error. */
export function reasonOf(error: unknown): string | null {
  const found = error instanceof BaseError ? error.walk((cause) => typeof (cause as { data?: unknown }).data === "string" && String((cause as { data?: unknown }).data).startsWith("0x")) : null;
  const data = (found as { data?: Hex } | null)?.data ?? (/0x[0-9a-f]{8,}/i.exec(said(error))?.[0] as Hex | undefined);
  if (data && data.length >= 10) {
    try {
      const { errorName, args } = decodeErrorResult({ abi: errors, data });
      if (errorName === "Error") return `The network refused it: ${String(args?.[0]).slice(0, 120)}`;
      return WORDS[errorName] ?? `The network refused it: ${errorName}`;
    } catch { /* a reason we have no words for */ }
  }
  return null;
}
