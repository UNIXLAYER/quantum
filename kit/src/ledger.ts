import { multicall, readContract, getCode } from "viem/actions";
import type { Address, Client, Hex } from "viem";
import { perpsAbi, type Ledger } from "./perps.ts";

/** What X Layer has on record about a season of Quantum Perps. Anybody can read it, so nobody has to take our word for a balance or a rank. */

/** A key that signs orders, with the seconds between which it was in charge. */
export type LedgerKey = { publicKey: Hex; from: number; until: number | null };
export type LedgerEntrant = {
  account: Address; number: number; joinedAt: number; inviter: Address | null;
  balance: bigint; net: bigint; trades: number; invited: number;
};

const NOBODY = /^0x0{40}$/;
const at = ({ address }: Ledger) => ({ address, abi: perpsAbi }) as const;
type Raw = { balance: bigint; net: bigint; joinedAt: bigint; number: number; trades: number; invited: number; inviter: Address };
const entrant = (account: Address, raw: Raw): LedgerEntrant => ({
  account, number: raw.number, joinedAt: Number(raw.joinedAt), inviter: NOBODY.test(raw.inviter) ? null : raw.inviter,
  balance: raw.balance, net: raw.net, trades: raw.trades, invited: raw.invited,
});

/** One entrant, or null for an account that has not joined. */
export async function readEntrant(client: Client, ledger: Ledger, account: Address): Promise<LedgerEntrant | null> {
  const raw = await readContract(client, { ...at(ledger), functionName: "entrantOf", args: [account] });
  return raw.number ? entrant(account, raw) : null;
}

export const readEntrantCount = async (client: Client, ledger: Ledger): Promise<number> => Number(await readContract(client, { ...at(ledger), functionName: "entrantCount" }));

/** Everybody from the entrant with this index on, in the order in which they joined, a page at a time. */
export async function readEntrants(client: Client, ledger: Ledger, first = 0, page = 200): Promise<LedgerEntrant[]> {
  const found: LedgerEntrant[] = [];
  for (;;) {
    const rows = await readContract(client, { ...at(ledger), functionName: "entrantsFrom", args: [BigInt(first + found.length), BigInt(page)] });
    found.push(...rows.map((row) => entrant(row.account, row.entrant)));
    if (rows.length < page) return found;
  }
}

/** The trading keys of an account, the first one first. Their index is what a result names. */
export async function readTradingKeys(client: Client, ledger: Ledger, account: Address): Promise<LedgerKey[]> {
  const keys = await readContract(client, { ...at(ledger), functionName: "tradingKeysOf", args: [account] });
  return Promise.all(keys.map(async ({ place, from, until }) => {
    // Kept as code, behind one byte that stops whoever calls it.
    const code = await getCode(client, { address: place });
    if (!code || code.length !== 2 + 2 * (1 + 1952)) throw new Error("A trading key could not be read");
    return { publicKey: `0x${code.slice(4)}` as Hex, from, until: until || null };
  }));
}

/** Which of these positions X Layer has worked out already. */
export async function readSettled(client: Client, ledger: Ledger, positions: readonly Hex[]): Promise<boolean[]> {
  const contracts = positions.map((position) => ({ ...at(ledger), functionName: "isSettled", args: [position] }) as const);
  return multicall(client, { contracts, allowFailure: false });
}

/** When the season starts and ends, in seconds, and whose word counts for the prices. */
export async function readTerms(client: Client, ledger: Ledger): Promise<{ start: number; end: number; desk: Address; accounts: Address }> {
  const read = <T extends "START" | "END" | "DESK" | "ACCOUNTS">(functionName: T) => readContract(client, { ...at(ledger), functionName });
  const [start, end, desk, accounts] = await Promise.all([read("START"), read("END"), read("DESK"), read("ACCOUNTS")]);
  return { start: Number(start), end: Number(end), desk: desk as Address, accounts: accounts as Address };
}
