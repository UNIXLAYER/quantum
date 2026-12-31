import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseUnits } from "viem";
import { NETWORK } from "../courier/src/config.ts";

/**
 * A database for a market feed on this computer, filled from the live one: the
 * feed itself would need hours to read a week of X Layer again. It carries on
 * from the block the live feed had reached. Dollar values of old trades are
 * counted at today's prices, which is close enough for a test copy.
 */

const LIVE = "https://api.unixlayer.fun";

type Coin = {
  address: string; poolId: string; creator: string; feeRecipient: string; name: string; symbol: string; meta: Record<string, string>;
  launchBlock: number; launchTs: number; launchTx: string; devBuyOkb: number; taxBps: number; engine: number; quote: string; sellTaxBps: number;
  holderBps: number; burnBps: number; startTick: number; gradTick: number; threshold: number; dividends: number; dividendsWaiting: number; tick: number;
  priceUsd: number; graduated: boolean; wallOkb: number; wallPlaced: boolean; wallTickPct: number; tokensCaptured: number; logo: string | null;
};
type Trade = { token: string; block: number; ts: number; side: string; okb: number; tokens: number; priceUsd: number; trader: string; tx: string };

async function ask(path: string): Promise<Response> {
  for (let tries = 0; ; tries++) {
    const response = await fetch(`${LIVE}${path}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (response?.ok || response?.status === 404) return response;
    if (tries > 4) throw new Error(`The live feed did not answer ${path}`);
    await new Promise((done) => setTimeout(done, 800 * (tries + 1)));
  }
}
const get = async <T>(path: string) => (await (await ask(path)).json()) as T;

export const FEED_FILE = `unix-${NETWORK.factory.slice(2, 10).toLowerCase()}.db`;

/** Fills `folder`, unless what is in it is younger than `maxAge` milliseconds. */
export async function fillFeed(folder: string, maxAge: number, log: (text: string) => void): Promise<void> {
  const file = join(folder, FEED_FILE);
  if (existsSync(file) && Date.now() - statSync(file).mtimeMs < maxAge) return;
  const { cursor } = await get<{ cursor: number }>("/health");
  const { okbUsd, quotes, tokens } = await get<{ okbUsd: number; quotes: Record<string, number>; tokens: Coin[] }>("/v1/markets");
  log(`copying ${tokens.length} coins from the live feed`);
  type Rows = { coin: Coin; trades: Trade[]; holders: { holder: string; balance: number }[]; burns: { ts: number; holder: string; tokens: number; tx: string }[]; walls: { ts: number; kind: string; okb: number; tokens: number; tx: string }[]; logo: Buffer | null };
  const rows: Rows[] = [];
  const left = [...tokens];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let coin = left.shift(); coin; coin = left.shift()) {
      const of = <T>(what: string) => get<T>(`/v1/token/${coin!.address}/${what}?limit=5000`);
      const [trades, holders, burns, walls] = await Promise.all([of<Trade[]>("trades"), of<Rows["holders"]>("holders"), of<Rows["burns"]>("burns"), of<Rows["walls"]>("walls")]);
      const logo = coin.logo ? await ask(`/v1/logo/${coin.address}`).then(async (answer) => (answer.ok ? Buffer.from(await answer.arrayBuffer()) : null)) : null;
      rows.push({ coin, trades, holders, burns, walls, logo });
    }
  }));

  rmSync(folder, { recursive: true, force: true });
  mkdirSync(join(folder, "logos"), { recursive: true });
  const db = new DatabaseSync(file);
  const usd = (quote: string) => (quote === "OKB" ? okbUsd : quotes[quote]);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE tokens (
      address TEXT PRIMARY KEY, pool_id TEXT UNIQUE NOT NULL, creator TEXT NOT NULL, fee_recipient TEXT NOT NULL,
      name TEXT NOT NULL, symbol TEXT NOT NULL, meta TEXT NOT NULL,
      launch_block INTEGER NOT NULL, launch_ts INTEGER NOT NULL, launch_tx TEXT NOT NULL, launch_okb_usd REAL NOT NULL,
      dev_buy REAL NOT NULL, tax_bps INTEGER NOT NULL, start_tick INTEGER NOT NULL, tick INTEGER NOT NULL, price_okb REAL NOT NULL, graduated INTEGER NOT NULL DEFAULT 0,
      creator_accrued REAL NOT NULL DEFAULT 0, wall_okb REAL NOT NULL DEFAULT 0, wall_tick_pct REAL NOT NULL DEFAULT 2, tokens_captured REAL NOT NULL DEFAULT 0,
      engine INTEGER NOT NULL DEFAULT 1, quote TEXT NOT NULL DEFAULT 'OKB', sell_tax_bps INTEGER, holder_bps INTEGER NOT NULL DEFAULT 0, burn_bps INTEGER NOT NULL DEFAULT 0,
      grad_tick INTEGER NOT NULL DEFAULT 141400, threshold REAL NOT NULL DEFAULT 0.1, dividends REAL NOT NULL DEFAULT 0, dividends_waiting REAL NOT NULL DEFAULT 0, wall_placed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE trades (
      tx TEXT NOT NULL, log_index INTEGER NOT NULL, token TEXT NOT NULL, block INTEGER NOT NULL, ts INTEGER NOT NULL,
      side TEXT NOT NULL, okb REAL NOT NULL, tokens REAL NOT NULL, price_okb REAL NOT NULL, okb_usd REAL NOT NULL, trader TEXT NOT NULL, PRIMARY KEY (tx, log_index)
    );
    CREATE TABLE walls (tx TEXT NOT NULL, log_index INTEGER NOT NULL, token TEXT NOT NULL, ts INTEGER NOT NULL, kind TEXT NOT NULL, okb REAL NOT NULL, tokens REAL NOT NULL, PRIMARY KEY (tx, log_index));
    CREATE TABLE burns (tx TEXT NOT NULL, log_index INTEGER NOT NULL, token TEXT NOT NULL, ts INTEGER NOT NULL, holder TEXT NOT NULL, tokens REAL NOT NULL, PRIMARY KEY (tx, log_index));
    CREATE TABLE holders (token TEXT NOT NULL, holder TEXT NOT NULL, wei TEXT NOT NULL, PRIMARY KEY (token, holder));
    BEGIN;
  `);
  const put = (table: string, row: Record<string, string | number>) =>
    db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
  for (const [key, value] of Object.entries({ cursor, pair_factory: NETWORK.pairFactory.toLowerCase(), okb_usd: okbUsd, quote_usd: JSON.stringify(quotes) })) put("meta", { key, value: String(value) });
  // Real log numbers are not in the live answers. These sit below zero, clear of any the copy will write.
  let serial = 0;
  for (const { coin, trades, holders, burns, walls, logo } of rows.sort((a, b) => a.coin.launchBlock - b.coin.launchBlock)) {
    if (logo) writeFileSync(join(folder, "logos", coin.address), logo);
    put("tokens", {
      address: coin.address, pool_id: coin.poolId, creator: coin.creator, fee_recipient: coin.feeRecipient, name: coin.name, symbol: coin.symbol,
      meta: JSON.stringify({ ...coin.meta, ...(logo && { hd: "copied", image: "copied" }) }),
      launch_block: coin.launchBlock, launch_ts: coin.launchTs, launch_tx: coin.launchTx, launch_okb_usd: usd(coin.quote), dev_buy: coin.devBuyOkb, tax_bps: coin.taxBps,
      start_tick: coin.startTick, tick: coin.tick, price_okb: coin.priceUsd / usd(coin.quote), graduated: coin.graduated ? 1 : 0, wall_okb: coin.wallOkb, wall_tick_pct: coin.wallTickPct,
      tokens_captured: coin.tokensCaptured, engine: coin.engine, quote: coin.quote, sell_tax_bps: coin.sellTaxBps, holder_bps: coin.holderBps, burn_bps: coin.burnBps,
      grad_tick: coin.gradTick, threshold: coin.threshold, dividends: coin.dividends, dividends_waiting: coin.dividendsWaiting, wall_placed: coin.wallPlaced ? 1 : 0,
    });
    for (const trade of trades) {
      if (trade.block > cursor) continue; // the copy reads those itself
      put("trades", { tx: trade.tx, log_index: --serial, token: trade.token, block: trade.block, ts: trade.ts, side: trade.side, okb: trade.okb, tokens: trade.tokens, price_okb: trade.priceUsd / usd(coin.quote), okb_usd: usd(coin.quote), trader: trade.trader });
    }
    for (const { holder, balance } of holders) put("holders", { token: coin.address, holder, wei: parseUnits(balance.toFixed(9), 18).toString() });
    for (const burn of burns) put("burns", { tx: burn.tx, log_index: --serial, token: coin.address, ts: burn.ts, holder: burn.holder, tokens: burn.tokens });
    for (const wall of walls) put("walls", { tx: wall.tx, log_index: --serial, token: coin.address, ts: wall.ts, kind: wall.kind, okb: wall.okb, tokens: wall.tokens });
  }
  db.exec("COMMIT");
  db.close();
}
