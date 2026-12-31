import type { Address } from "viem";
import type { Limits } from "./config.ts";
import type { Purse, Store, Used } from "./store.ts";

/** What the courier may still spend, on what and for whom. */

const TEN_MINUTES = 600;
const DAY = 86_400;
const now = () => Math.floor(Date.now() / 1000);

type Allowance = {
  /** Transactions per account and per caller within so many seconds. */
  seconds: number;
  perAccount: number;
  perCaller: number;
  /** Wei a day: for one caller, and in all. */
  perCallerDay: bigint;
  perDay: bigint;
};

/** A transaction that is being worked on. The account is known once its signature was checked, gas and price once it was tried out. */
export type Hold = { purse: Purse; caller: string; account?: Address; fresh: boolean; gas: bigint; spent: bigint };

export class Budget {
  private readonly holds = new Set<Hold>();
  private readonly store: Store;
  private readonly limits: Limits;
  private readonly allowances: Record<Purse, Allowance>;

  constructor(store: Store, limits: Limits) {
    this.store = store;
    this.limits = limits;
    this.allowances = {
      now: { seconds: TEN_MINUTES, perAccount: limits.perAccount, perCaller: limits.perCaller, perCallerDay: limits.perCallerDay, perDay: limits.perDay },
      order: { seconds: DAY, perAccount: limits.triesPerAccount, perCaller: limits.triesPerCaller, perCallerDay: limits.dailyOrderWei, perDay: limits.dailyOrderWei },
      recovery: { seconds: TEN_MINUTES, perAccount: limits.recoveriesPerAccount, perCaller: limits.recoveriesPerCaller, perCallerDay: limits.dailyRecoveryWei / 10n, perDay: limits.dailyRecoveryWei },
      trusted: { seconds: TEN_MINUTES, perAccount: 20 * limits.perAccount, perCaller: 20 * limits.perCaller, perCallerDay: limits.dailyTrustedWei, perDay: limits.dailyTrustedWei },
    };
  }

  /**
   * Keeps a place for a transaction, or says why there is none. Asked again, it goes by all that has become known
   * since. The place counts like something that has gone out, or a burst would pass every limit.
   */
  take(hold: Hold): string | null {
    this.holds.delete(hold);
    const why = this.spentUp(hold);
    if (!why) this.holds.add(hold);
    return why;
  }

  /** Nothing went out, or it is in the books by now. */
  free(hold: Hold) { this.holds.delete(hold); }

  private spentUp({ purse, caller, account, fresh }: Hold): string | null {
    const { seconds, perAccount, perCaller, perCallerDay, perDay } = this.allowances[purse];
    const recently = now() - seconds, today = now() - DAY, order = purse === "order";
    // An order counts by its gas: twenty small buys on a schedule must not keep the stop of the same account from going out.
    const times = ({ count, gas }: Used) => (order ? Number(gas) / Number(this.limits.gas) : count);
    if (account && times(this.used(recently, { purse, account })) >= perAccount) return order ? "The courier has tried enough orders of this account today" : "Too many at once for the courier";
    if (times(this.used(recently, { purse, caller })) >= perCaller) return order ? "The courier has tried enough orders from one place today" : "Too many at once for the courier";
    if (fresh && this.used(today, { caller }).fresh >= this.limits.newPerCaller) return "The courier has made enough new accounts from here today";
    if (this.used(today, { purse }).spent >= perDay) return order ? "The courier has used up its gas for orders today" : "The courier has used up its gas for today";
    if (this.used(today, { purse, caller }).spent >= perCallerDay) return "The courier has paid enough gas from here today";
    return null;
  }

  private used(since: number, by: { purse?: Purse; account?: Address; caller?: string }): Used {
    const sum = this.store.since(since, by);
    for (const hold of this.holds) {
      if ((by.purse && hold.purse !== by.purse) || (by.account && hold.account !== by.account) || (by.caller && hold.caller !== by.caller)) continue;
      sum.count += 1;
      sum.fresh += hold.fresh ? 1 : 0;
      sum.gas += hold.gas;
      sum.spent += hold.spent;
    }
    return sum;
  }
}
