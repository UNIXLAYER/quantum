import { call, getTransactionReceipt, readContract } from "viem/actions";
import { BaseError, decodeErrorResult, type Address, type Client, type Hex } from "viem";
import { accountAbi, approve, toWire, type Call } from "./account.ts";
import { DAILY, networkCheck, type QuantumKey } from "./keys.ts";
import { readSettled, readTradingKeys, type LedgerKey } from "./ledger.ts";
import { closeDigest, perpsAbi, positionOf, settleCall, type Ledger, type PerpsResult } from "./perps.ts";

/**
 * The desk of Quantum Perps: the quantum account that hands finished positions to
 * X Layer. Each batch carries its own post-quantum signature, so the prices in it
 * are the desk's word and nobody else's. A courier carries the batch and pays the
 * gas. It cannot change a digit of it.
 */
export type DeskSetup = {
  ledger: Ledger;
  client: Client;
  /** The desk's account and its daily key. The paper with the recovery key belongs somewhere else. */
  account: Address;
  key: QuantumKey;
  courier: { url: string; wallet: Address; headers?: Record<string, string> };
  /** Called with every signature a batch rests on before it goes out. The local copy of X Layer needs it, the real one does not. */
  beforeCheck?: (check: { to: Hex; data: Hex }) => Promise<void>;
};

/** X Layer would refuse one position of a batch, so none of it was sent. */
export class RefusedResult extends Error {
  readonly index: number;
  constructor(index: number, reason: string) { super(reason); this.index = index; }
}

/** The network takes 128 KB in one transaction. */
const MOST_BYTES = 108_000;
const bytesOf = ({ close }: PerpsResult) => (close ? 7_700 : 4_300);

/** Cuts a queue into batches that fit, without changing its order. */
export function batches(results: readonly PerpsResult[]): PerpsResult[][] {
  const cut: PerpsResult[][] = [];
  let size = Infinity;
  for (const result of results) {
    if (size + bytesOf(result) > MOST_BYTES) { cut.push([]); size = 0; }
    cut[cut.length - 1].push(result);
    size += bytesOf(result);
  }
  return cut;
}

export class Desk {
  readonly #setup: DeskSetup;
  readonly #keys = new Map<Address, LedgerKey[]>();
  #last: Promise<unknown> = Promise.resolve();

  constructor(setup: DeskSetup) { this.#setup = setup; }

  /** What X Layer would say to a batch, without sending it. Throws `RefusedResult` for the first position it does not take. */
  async #ask(settle: Call): Promise<void> {
    const { client, account } = this.#setup;
    try {
      await call(client, { account, to: settle.target, data: settle.data });
    } catch (error) {
      const data = error instanceof BaseError ? (error.walk((cause) => typeof (cause as { data?: unknown }).data === "string") as { data?: Hex } | null)?.data : undefined;
      if (!data || data === "0x") throw error;
      let refused;
      try { refused = decodeErrorResult({ abi: perpsAbi, data }); } catch { throw error; }
      if (refused.errorName === "Refused") throw new RefusedResult(Number(refused.args[0]), refused.args[1]);
      throw new Error(`X Layer would not take the batch: ${refused.errorName}`);
    }
  }

  async #vouch(results: readonly PerpsResult[]): Promise<void> {
    const { beforeCheck, client, ledger } = this.#setup;
    if (!beforeCheck) return;
    for (const { order, orderKey, orderSignature, close } of results) {
      if ((this.#keys.get(order.account)?.length ?? 0) <= Math.max(orderKey, close?.key ?? 0)) this.#keys.set(order.account, await readTradingKeys(client, ledger, order.account));
      const keys = this.#keys.get(order.account)!, position = positionOf(order, ledger);
      const signed: [number, Hex, Hex][] = [[orderKey, position, orderSignature]];
      if (close) signed.push([close.key, closeDigest(position, close.signedAt, ledger), close.signature]);
      for (const [key, digest, signature] of signed) if (keys[key]) await beforeCheck(networkCheck(DAILY, keys[key].publicKey, digest, signature));
    }
  }

  /**
   * Hands positions to X Layer, in the order in which they ended, and waits until it has worked them out. Those it has
   * already are left out, so a batch whose answer got lost can simply be handed in again. One batch goes after the
   * other, since it may rest on what the one before it won.
   */
  settle(results: readonly PerpsResult[]): Promise<{ hash: Hex | null; positions: Hex[] }> {
    const mine = this.#last.then(() => this.#settle(results));
    this.#last = mine.catch(() => {});
    return mine;
  }

  async #settle(results: readonly PerpsResult[]): Promise<{ hash: Hex | null; positions: Hex[] }> {
    const { ledger, client, account, key, courier } = this.#setup;
    const positions = results.map(({ order }) => positionOf(order, ledger));
    const done = await readSettled(client, ledger, positions);
    const open = results.map((result, index) => ({ result, index })).filter(({ index }) => !done[index] && positions.indexOf(positions[index]) === index);
    if (!open.length) return { hash: null, positions };
    const batch = open.map(({ result }) => result);
    if (batches(batch).length > 1) throw new Error("Too many positions for one batch");

    await this.#vouch(batch);
    const settle = settleCall(ledger, batch);
    try {
      await this.#ask(settle);
    } catch (error) {
      throw error instanceof RefusedResult ? new RefusedResult(open[error.index].index, error.message) : error;
    }
    const [block, epoch] = await Promise.all([
      client.request({ method: "eth_getBlockByNumber", params: ["latest", false] } as never) as Promise<{ timestamp: Hex }>,
      readContract(client, { address: account, abi: accountAbi, functionName: "epochOf", args: [DAILY] }),
    ]);
    const approval = approve(key, { chainId: ledger.chainId, account, calls: [settle], deadline: BigInt(block.timestamp) + 180n, epoch, courier: courier.wallet });
    const response = await fetch(`${courier.url}/v1/deliver`, {
      method: "POST", headers: { "content-type": "application/json", ...courier.headers }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ account, signed: toWire({ calls: [settle], approval }), note: `${batch.length} ${batch.length === 1 ? "position" : "positions"} of Quantum Perps` }),
    });
    const answer = await response.json().catch(() => ({})) as { hash?: Hex; error?: string };
    if (!response.ok || !answer.hash) throw new Error(answer.error ?? `The courier answered ${response.status}`);

    for (let tries = 0; tries < 120; tries++) {
      const receipt = await getTransactionReceipt(client, { hash: answer.hash }).catch(() => null);
      if (receipt?.status === "reverted") throw new Error(`The batch failed on X Layer: ${answer.hash}`);
      // The hash is only the courier's word. Whether the positions are settled, X Layer says itself.
      if (receipt && (await readSettled(client, ledger, positions).catch(() => [false])).every(Boolean)) return { hash: answer.hash, positions };
      await new Promise((next) => setTimeout(next, 500));
    }
    throw new Error(`No receipt yet for ${answer.hash}`);
  }
}
