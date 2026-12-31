import { DatabaseSync } from "node:sqlite";
import type { Address, Hex } from "viem";

export type OrderState = "waiting" | "sent" | "done" | "failed" | "expired" | "cancelled";
export type Order = {
  id: string;
  account: Address;
  /** What the page shows for it, as the page wrote it. Never used for a decision. */
  note: string;
  /** Signed calls as JSON. Private until they are carried out: they give away at what price somebody buys or sells. */
  signed: string;
  /** What exactly was signed. The same order is not kept twice. */
  digest: Hex;
  /** Of two orders under one nonce only one is ever carried out. */
  nonce: string;
  /** What the account had when it signed. Once it has another, the signature is void. */
  epoch: string;
  deadline: number;
  created: number;
  /** Who placed it, as a salted hash, to count by. */
  caller: string;
  state: OrderState;
  hash: Hex | null;
  /** The last reason it could not go through once its condition was met. */
  why: string | null;
  /** When it was carried out, in unix seconds. */
  carried?: number | null;
};
export type Delivery = { hash: Hex; created: number; state: "sent" | "done" | "failed"; note: string };

/** One SQLite file: waiting orders, and what the courier sent. */
export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, account TEXT NOT NULL, note TEXT NOT NULL, signed TEXT NOT NULL, nonce TEXT NOT NULL, epoch TEXT NOT NULL,
        deadline INTEGER NOT NULL, created INTEGER NOT NULL, caller TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'waiting', hash TEXT, why TEXT
      );
      CREATE INDEX IF NOT EXISTS orders_open ON orders (state, account);
      CREATE TABLE IF NOT EXISTS deliveries (
        hash TEXT PRIMARY KEY, request TEXT NOT NULL, account TEXT NOT NULL, caller TEXT NOT NULL, created INTEGER NOT NULL, fresh INTEGER NOT NULL, signed INTEGER NOT NULL,
        spent TEXT NOT NULL DEFAULT '0', state TEXT NOT NULL DEFAULT 'sent', note TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS deliveries_time ON deliveries (created);
      CREATE INDEX IF NOT EXISTS deliveries_account ON deliveries (account, created);
      CREATE INDEX IF NOT EXISTS deliveries_request ON deliveries (request, created);
    `);
  }

  close() { this.db.close(); }

  addOrder(order: Omit<Order, "state" | "hash" | "why">) {
    this.db.prepare("INSERT INTO orders (id, digest, account, note, signed, nonce, epoch, deadline, created, caller) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(order.id, order.digest, order.account, order.note, order.signed, order.nonce, order.epoch, order.deadline, order.created, order.caller);
  }

  /** How many orders wait: of one account and in all, and how many one caller placed since a moment. */
  waiting(account: Address, caller: string, since: number): { ofAccount: number; inAll: number; byCaller: number } {
    return this.db.prepare(`SELECT
      (SELECT COUNT(*) FROM orders WHERE state = 'waiting' AND account = ?) AS ofAccount,
      (SELECT COUNT(*) FROM orders WHERE state = 'waiting') AS inAll,
      (SELECT COUNT(*) FROM orders WHERE caller = ? AND created >= ?) AS byCaller`).get(account, caller, since) as { ofAccount: number; inAll: number; byCaller: number };
  }

  /** When a transaction went out, in unix seconds. */
  sentAt(hash: Hex): number {
    return (this.db.prepare("SELECT created FROM deliveries WHERE hash = ?").get(hash) as { created: number } | undefined)?.created ?? 0;
  }

  setOrder(id: string, state: OrderState, more: { hash?: Hex; why?: string } = {}) {
    this.db.prepare("UPDATE orders SET state = ?, hash = COALESCE(?, hash), why = ? WHERE id = ?").run(state, more.hash ?? null, more.why ?? null, id);
  }

  openOrders(): Order[] {
    return this.db.prepare("SELECT * FROM orders WHERE state IN ('waiting', 'sent') ORDER BY created").all() as unknown as Order[];
  }

  ordersOf(account: Address, most = 50): Order[] {
    return this.db.prepare(`SELECT orders.*, deliveries.created AS carried FROM orders LEFT JOIN deliveries ON deliveries.hash = orders.hash
      WHERE orders.account = ? ORDER BY orders.created DESC LIMIT ?`).all(account, most) as unknown as Order[];
  }

  /** The order that says exactly this, if it is here already. */
  orderWith(digest: Hex): string | null {
    return (this.db.prepare("SELECT id FROM orders WHERE digest = ?").get(digest) as { id: string } | undefined)?.id ?? null;
  }

  /** What went out for a request since a moment, unless it failed. */
  answered(request: string, since: number): Hex | null {
    return (this.db.prepare("SELECT hash FROM deliveries WHERE request = ? AND created >= ? AND state <> 'failed' ORDER BY created DESC, rowid DESC").get(request, since) as { hash: Hex } | undefined)?.hash ?? null;
  }

  /** `fresh` for one that created its account, `signed` for one that carried a signature of the owner. */
  addDelivery(delivery: { hash: Hex; request: string; account: Address; caller: string; created: number; fresh: boolean; signed: boolean; spent: bigint; note: string }) {
    this.db.prepare("INSERT OR IGNORE INTO deliveries (hash, request, account, caller, created, fresh, signed, spent, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(delivery.hash, delivery.request, delivery.account, delivery.caller, delivery.created, delivery.fresh ? 1 : 0, delivery.signed ? 1 : 0, delivery.spent.toString(), delivery.note);
  }

  /** What went out for one account, newest first. All of it is on X Layer anyway. */
  deliveriesOf(account: Address, most = 40): Delivery[] {
    return this.db.prepare("SELECT hash, created, state, note FROM deliveries WHERE account = ? ORDER BY created DESC, rowid DESC LIMIT ?").all(account, most) as unknown as Delivery[];
  }

  setDelivery(hash: Hex, state: "done" | "failed", spent: bigint) {
    this.db.prepare("UPDATE deliveries SET state = ?, spent = ? WHERE hash = ?").run(state, spent.toString(), hash);
  }

  /** What went out since a moment: for one account, one caller, or in all. */
  since(time: number, by: { account?: Address; caller?: string } = {}): { count: number; fresh: number; spent: bigint } {
    const rows = this.db.prepare(`SELECT fresh, spent FROM deliveries WHERE created >= ? ${by.account ? "AND account = ?" : ""} ${by.caller ? "AND caller = ?" : ""}`)
      .all(...[time, by.account, by.caller].filter((value) => value !== undefined)) as { fresh: number; spent: string }[];
    return { count: rows.length, fresh: rows.filter((row) => row.fresh).length, spent: rows.reduce((sum, row) => sum + BigInt(row.spent), 0n) };
  }

  delivered(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'done' AND signed = 1").get() as { n: number }).n;
  }

  /** The newest signature X Layer accepted. */
  latest(): { hash: Hex; created: number } | null {
    return (this.db.prepare("SELECT hash, created FROM deliveries WHERE state = 'done' AND signed = 1 ORDER BY created DESC, rowid DESC LIMIT 1").get() as { hash: Hex; created: number } | undefined) ?? null;
  }
}
