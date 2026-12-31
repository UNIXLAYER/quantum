import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";
import type { KeyKind } from "../../kit/src/keys.ts";

/** What a transaction is paid from: what people ask for now, orders that waited, what the recovery key signed, or a trusted account. */
export type Purse = "now" | "order" | "recovery" | "trusted";
export type OrderState = "waiting" | "sent" | "done" | "failed" | "expired" | "cancelled";
export type Order = {
  id: string;
  account: Address;
  /** What the page shows for it, as the page wrote it. Never used for a decision. */
  note: string;
  /** What exactly was signed. The same order is not kept twice. */
  digest: Hex;
  /** Which of the two keys signed it. */
  kind: KeyKind;
  /** Of two orders under one nonce only one is ever carried out. */
  nonce: string;
  /** What the account had when it signed. Once it has another, the signature is void. */
  epoch: string;
  /** The question its first call puts to the conditions. */
  condition: Hex;
  deadline: number;
  created: number;
  /** Who placed it, as a salted hash, to count by. */
  caller: string;
  state: OrderState;
  /** How often X Layer refused it although its condition held. */
  reverts: number;
  hash: Hex | null;
  /** The last reason it could not go through once its condition was met. */
  why: string | null;
  /** When it ended, and when the transaction went out that carried it, in unix seconds. */
  ended?: number | null;
  carried?: number | null;
};
/** `signed` are the signed calls as JSON. Private until they are carried out: they give away at what price somebody buys or sells. */
export type NewOrder = Omit<Order, "state" | "reverts" | "hash" | "why" | "ended" | "carried"> & { signed: string; poor: boolean };

export type Delivery = { hash: Hex; created: number; state: "sent" | "done" | "failed"; note: string };
/** `raw` is the signed transaction with its `nonce`, `order` the order it carries out, `fresh` says that it creates its account, `signed` that it carries a signature of the owner. */
export type NewDelivery = {
  hash: Hex; nonce: number; raw: Hex; request: string; order?: string; purse: Purse; account: Address; caller: string; created: number;
  fresh: boolean; signed: boolean; gas: bigint; spent: bigint; note: string;
};
export type Used = { count: number; fresh: number; gas: bigint; spent: bigint };

const now = () => Math.floor(Date.now() / 1000);

/** One SQLite file: waiting orders, and what the courier sent. */
export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, account TEXT NOT NULL, note TEXT NOT NULL, signed TEXT NOT NULL, kind INTEGER NOT NULL, nonce TEXT NOT NULL, epoch TEXT NOT NULL,
        condition TEXT NOT NULL, deadline INTEGER NOT NULL, created INTEGER NOT NULL, caller TEXT NOT NULL, poor INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'waiting', reverts INTEGER NOT NULL DEFAULT 0, hash TEXT, why TEXT, ended INTEGER
      );
      CREATE INDEX IF NOT EXISTS orders_open ON orders (state, account);
      CREATE INDEX IF NOT EXISTS orders_account ON orders (account, created);
      CREATE INDEX IF NOT EXISTS orders_hash ON orders (hash);
      CREATE TABLE IF NOT EXISTS deliveries (
        hash TEXT PRIMARY KEY, nonce INTEGER NOT NULL, raw TEXT, request TEXT NOT NULL, purse TEXT NOT NULL, account TEXT NOT NULL, caller TEXT NOT NULL, created INTEGER NOT NULL,
        sent INTEGER NOT NULL, resent INTEGER NOT NULL DEFAULT 0, fresh INTEGER NOT NULL, signed INTEGER NOT NULL, gas INTEGER NOT NULL, spent INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'sent', note TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS deliveries_time ON deliveries (created);
      CREATE INDEX IF NOT EXISTS deliveries_state ON deliveries (state, created);
      CREATE INDEX IF NOT EXISTS deliveries_nonce ON deliveries (nonce);
      CREATE INDEX IF NOT EXISTS deliveries_account ON deliveries (account, created);
      CREATE INDEX IF NOT EXISTS deliveries_request ON deliveries (request, created);
      CREATE TABLE IF NOT EXISTS looked (one INTEGER PRIMARY KEY CHECK (one = 1), block INTEGER NOT NULL);
    `);
  }

  close() { this.db.close(); }

  /** All of it, or nothing. */
  together<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---------------------------------------------------------------- orders

  addOrder(order: NewOrder) {
    this.db.prepare("INSERT INTO orders (id, digest, account, note, signed, kind, nonce, epoch, condition, deadline, created, caller, poor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(order.id, order.digest, order.account, order.note, order.signed, order.kind, order.nonce, order.epoch, order.condition, order.deadline, order.created, order.caller, order.poor ? 1 : 0);
  }

  /** The order that says exactly this, if it is here already. */
  orderWith(digest: Hex): string | null {
    return (this.db.prepare("SELECT id FROM orders WHERE digest = ?").get(digest) as { id: string } | undefined)?.id ?? null;
  }

  signedOf(id: string): string {
    return (this.db.prepare("SELECT signed FROM orders WHERE id = ?").get(id) as { signed: string }).signed;
  }

  /** How many orders are open: of one account, in all, and of a caller for accounts that hold next to nothing. And how many the caller placed since a moment. */
  open(account: Address, caller: string, since: number): { ofAccount: number; inAll: number; poor: number; byCaller: number } {
    return this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM orders WHERE state IN ('waiting', 'sent') AND account = ?) AS ofAccount,
      (SELECT COUNT(*) FROM orders WHERE state IN ('waiting', 'sent')) AS inAll,
      (SELECT COUNT(*) FROM orders WHERE state IN ('waiting', 'sent') AND caller = ? AND poor = 1) AS poor,
      (SELECT COUNT(*) FROM orders WHERE caller = ? AND created >= ?) AS byCaller`).get(account, caller, caller, since) as { ofAccount: number; inAll: number; poor: number; byCaller: number };
  }

  /** What waits, without the signed calls: they are long, and only needed once the time has come. */
  waitingOrders(): Order[] {
    return this.db.prepare("SELECT id, account, note, digest, kind, nonce, epoch, condition, deadline, created, caller, state, reverts, hash, why FROM orders WHERE state = 'waiting' ORDER BY created, rowid").all() as unknown as Order[];
  }

  /** An account's orders: the open ones first, then the rest from the one that ended last. */
  ordersOf(account: Address, most = 50): Order[] {
    return this.db.prepare(`SELECT orders.id, orders.account, orders.note, digest, kind, orders.nonce, epoch, condition, deadline, orders.created, orders.caller, orders.state, reverts, orders.hash, why, ended, deliveries.created AS carried
      FROM orders LEFT JOIN deliveries ON deliveries.hash = orders.hash WHERE orders.account = ?
      ORDER BY orders.state IN ('waiting', 'sent') DESC, COALESCE(ended, orders.created) DESC, orders.rowid DESC LIMIT ?`).all(account, most) as unknown as Order[];
  }

  /** Whether another order under the same nonce was carried out, or is on its way. */
  otherWentThrough({ id, account, nonce }: Pick<Order, "id" | "account" | "nonce">): boolean {
    return this.db.prepare("SELECT 1 FROM orders WHERE account = ? AND nonce = ? AND id <> ? AND state IN ('sent', 'done')").get(account, nonce, id) !== undefined;
  }

  /** The order that is on its way in this transaction. */
  orderIn(hash: Hex): Pick<Order, "condition" | "reverts"> | null {
    return (this.db.prepare("SELECT condition, reverts FROM orders WHERE hash = ? AND state = 'sent'").get(hash) as Pick<Order, "condition" | "reverts"> | undefined) ?? null;
  }

  /** It goes on waiting, and this is why. */
  explain(id: string, why: string) {
    this.db.prepare("UPDATE orders SET why = ? WHERE id = ?").run(why, id);
  }

  endOrder(id: string, state: "done" | "expired" | "cancelled", { hash, why }: { hash?: Hex; why?: string } = {}) {
    this.db.prepare("UPDATE orders SET state = ?, hash = COALESCE(?, hash), why = ?, ended = ? WHERE id = ?").run(state, hash ?? null, why ?? null, now(), id);
  }

  /** Lets go of orders that ended before a moment. */
  forget(before: number) {
    this.db.prepare("DELETE FROM orders WHERE ended < ?").run(before);
  }

  /** The last block at which every waiting order was looked at. */
  looked(): number {
    return (this.db.prepare("SELECT block FROM looked").get() as { block: number } | undefined)?.block ?? 0;
  }
  setLooked(block: number) {
    this.db.prepare("INSERT INTO looked (one, block) VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET block = excluded.block").run(block);
  }

  // ---------------------------------------------------------------- transactions

  /** Written down before X Layer hears of it, together with the order it carries out: whatever happens after that, it can be found again. */
  sent({ hash, nonce, raw, request, order, purse, account, caller, created, fresh, signed, gas, spent, note }: NewDelivery) {
    this.together(() => {
      // One that got lost can go out again under the same number, and then it is the same transaction.
      this.db.prepare("INSERT OR REPLACE INTO deliveries (hash, nonce, raw, request, purse, account, caller, created, sent, fresh, signed, gas, spent, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(hash, nonce, raw, request, purse, account, caller, created, created, fresh ? 1 : 0, signed ? 1 : 0, gas, spent, note);
      // It can have ended since it was looked at, or another courier with the same books was faster. Then none of this is written.
      if (order && !this.db.prepare("UPDATE orders SET state = 'sent', hash = ?, why = NULL WHERE id = ? AND state = 'waiting'").run(hash, order).changes) throw new Error("This order does not wait any more");
    });
  }

  /** X Layer would not have it, so nothing went out. */
  unsent(hash: Hex) {
    this.together(() => {
      this.db.prepare("DELETE FROM deliveries WHERE hash = ?").run(hash);
      this.db.prepare("UPDATE orders SET state = 'waiting', hash = NULL WHERE hash = ? AND state = 'sent'").run(hash);
    });
  }

  resent(hash: Hex, time: number) {
    this.db.prepare("UPDATE deliveries SET resent = 1, sent = ? WHERE hash = ?").run(time, hash);
  }

  /** How a transaction ended and what it took, and what that means for the order in it. */
  settle(hash: Hex, state: "done" | "failed" | "lost", { gas, spent }: { gas: bigint; spent: bigint }, order: { state: "done" | "failed" | "waiting"; why?: string; reverts?: number }) {
    this.together(() => {
      this.db.prepare("UPDATE deliveries SET state = ?, gas = ?, spent = ?, raw = NULL WHERE hash = ?").run(state, gas, spent, hash);
      this.db.prepare("UPDATE orders SET state = ?, why = ?, reverts = reverts + ?, ended = ? WHERE hash = ? AND state = 'sent'")
        .run(order.state, order.why ?? null, order.reverts ?? 0, order.state === "waiting" ? null : now(), hash);
    });
  }

  /** Transactions without a receipt so far. One that got lost since a moment is still looked for: it can turn up when X Layer has caught up. */
  underway(lostSince: number): { hash: Hex; raw: Hex | null; sent: number; resent: number }[] {
    return this.db.prepare("SELECT hash, raw, sent, resent FROM deliveries WHERE state = 'sent' OR (state = 'lost' AND created >= ?) ORDER BY nonce").all(lostSince) as unknown as { hash: Hex; raw: Hex | null; sent: number; resent: number }[];
  }

  /** The first number from here on that none of our transactions has. One that got lost gives its number back. */
  freeNonce(from: number): number {
    const taken = new Set(this.db.prepare("SELECT nonce FROM deliveries WHERE nonce >= ? AND state <> 'lost'").all(from).map(({ nonce }) => nonce as number));
    let nonce = from;
    while (taken.has(nonce)) nonce++;
    return nonce;
  }

  /** Every transaction that ever went out for a request, newest first. */
  hashesOf(request: string): Hex[] {
    return this.db.prepare("SELECT hash FROM deliveries WHERE request = ? ORDER BY created DESC, rowid DESC").all(request).map(({ hash }) => hash as Hex);
  }

  /** What went out for a request since a moment, unless it failed. */
  answered(request: string, since: number): Hex | null {
    return (this.db.prepare("SELECT hash FROM deliveries WHERE request = ? AND created >= ? AND state IN ('sent', 'done') ORDER BY created DESC, rowid DESC").get(request, since) as { hash: Hex } | undefined)?.hash ?? null;
  }

  /** What went out for one account, newest first. All of it is on X Layer anyway. */
  deliveriesOf(account: Address, most = 40): Delivery[] {
    return this.db.prepare("SELECT hash, created, CASE state WHEN 'lost' THEN 'failed' ELSE state END AS state, note FROM deliveries WHERE account = ? ORDER BY created DESC, rowid DESC LIMIT ?").all(account, most) as unknown as Delivery[];
  }

  /** What went out since a moment: from one purse, for one account, for one caller, or in all. */
  since(time: number, by: { purse?: Purse; account?: Address; caller?: string } = {}): Used {
    const query = this.db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(fresh), 0) AS fresh, COALESCE(SUM(gas), 0) AS gas, COALESCE(SUM(spent), 0) AS spent
      FROM deliveries WHERE created >= ? ${by.purse ? "AND purse = ?" : ""} ${by.account ? "AND account = ?" : ""} ${by.caller ? "AND caller = ?" : ""}`);
    query.setReadBigInts(true);
    const { count, fresh, gas, spent } = query.get(...[time, by.purse, by.account, by.caller].filter((value) => value !== undefined)) as Record<keyof Used, bigint>;
    return { count: Number(count), fresh: Number(fresh), gas, spent };
  }

  delivered(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'done' AND signed = 1").get() as { n: number }).n;
  }

  /** The newest signature X Layer accepted. */
  latest(): { hash: Hex; created: number } | null {
    return (this.db.prepare("SELECT hash, created FROM deliveries WHERE state = 'done' AND signed = 1 ORDER BY created DESC, rowid DESC LIMIT 1").get() as { hash: Hex; created: number } | undefined) ?? null;
  }
}
