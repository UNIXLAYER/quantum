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
  nonce: string;
  deadline: number;
  created: number;
  state: OrderState;
  hash: Hex | null;
  /** The last reason it could not go through once its condition was met. */
  why: string | null;
};

/** One SQLite file: waiting orders, and what the courier sent. */
export class Store {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, note TEXT NOT NULL, signed TEXT NOT NULL, nonce TEXT NOT NULL,
        deadline INTEGER NOT NULL, created INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'waiting', hash TEXT, why TEXT,
        UNIQUE (account, nonce)
      );
      CREATE INDEX IF NOT EXISTS orders_open ON orders (state, account);
      CREATE TABLE IF NOT EXISTS deliveries (
        hash TEXT PRIMARY KEY, account TEXT NOT NULL, caller TEXT NOT NULL, created INTEGER NOT NULL, fresh INTEGER NOT NULL,
        spent TEXT NOT NULL DEFAULT '0', state TEXT NOT NULL DEFAULT 'sent'
      );
      CREATE INDEX IF NOT EXISTS deliveries_time ON deliveries (created);
    `);
  }

  close() { this.db.close(); }

  addOrder(order: Omit<Order, "state" | "hash" | "why">) {
    this.db.prepare("INSERT INTO orders (id, account, note, signed, nonce, deadline, created) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(order.id, order.account, order.note, order.signed, order.nonce, order.deadline, order.created);
  }

  setOrder(id: string, state: OrderState, more: { hash?: Hex; why?: string } = {}) {
    this.db.prepare("UPDATE orders SET state = ?, hash = COALESCE(?, hash), why = ? WHERE id = ?").run(state, more.hash ?? null, more.why ?? null, id);
  }

  openOrders(): Order[] {
    return this.db.prepare("SELECT * FROM orders WHERE state IN ('waiting', 'sent') ORDER BY created").all() as unknown as Order[];
  }

  ordersOf(account: Address, most = 50): Order[] {
    return this.db.prepare("SELECT * FROM orders WHERE account = ? ORDER BY created DESC LIMIT ?").all(account, most) as unknown as Order[];
  }

  addDelivery(delivery: { hash: Hex; account: Address; caller: string; created: number; fresh: boolean; spent: bigint }) {
    this.db.prepare("INSERT OR IGNORE INTO deliveries (hash, account, caller, created, fresh, spent) VALUES (?, ?, ?, ?, ?, ?)")
      .run(delivery.hash, delivery.account, delivery.caller, delivery.created, delivery.fresh ? 1 : 0, delivery.spent.toString());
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
    return (this.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE state = 'done'").get() as { n: number }).n;
  }
}
