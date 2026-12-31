import { createHash, randomBytes } from "node:crypto";
import {
  BaseError, createPublicClient, createWalletClient, decodeErrorResult, decodeFunctionData, defineChain, encodeFunctionData, http, isAddressEqual, keccak256, parseAbi,
  type Address, type Hex, type LocalAccount, type PublicClient, type Transport, type WalletClient, type Chain,
} from "viem";
import { ANYBODY, accountAbi, accountAddress, confirmation, delivery, executeDigest, factoryAbi, fromWire, messageDigest, sessionHash, toWire, type Call, type FirstKeys, type Signed } from "../../kit/src/account.ts";
import { conditionsAbi } from "../../kit/src/orders.ts";
import { DAILY, RECOVERY, isSigned, networkCheck } from "../../kit/src/keys.ts";
import { COIN_CALLS, LIMITS, NETWORK, type Limits, type QuantumContracts } from "./config.ts";
import type { Delivery, Order, Store } from "./store.ts";

/**
 * Carries signed calls to X Layer and pays the gas. It holds one ordinary
 * wallet with a little OKB in it and has no power over any account: change one
 * bit of what an owner signed and the account refuses it.
 */

/** Something the page can show as it is. With `own`, only the courier will not do it: a wallet of the owner's still can. */
export class Refusal extends Error {
  readonly own: boolean;
  constructor(message: string, own = false) { super(message); this.own = own; }
}

const ZERO: Hex = `0x${"00".repeat(32)}`;
/** What the page calls an action, so it can show it again later. */
const MOST_NOTE = 600;
const CREATED = "Account created on X Layer";
const NEW_WORDS = "New words took over";
const DAY = 86_400;
/** After this many seconds without a receipt a transaction counts as lost. */
const LOST = 180;
const now = () => Math.floor(Date.now() / 1000);
const same = (a: Address, b: Address) => isAddressEqual(a, b);
const selector = (data: Hex) => data.slice(0, 10).toLowerCase() as Hex;

/** `epochs` has one for the daily and one for the recovery key. */
type Keys = FirstKeys & { epochs: readonly [bigint, bigint]; exists: boolean };
export type Setup = { rpc: string; wallet: LocalAccount; contracts: QuantumContracts; store: Store; limits?: Partial<Limits>; log?: (text: string) => void; beforeCheck?: (check: { to: Hex; data: Hex }) => Promise<void>; pollingInterval?: number };

export class Courier {
  readonly address: Address;
  private readonly limits: Limits;
  private readonly log: (text: string) => void;
  private readonly client: PublicClient;
  private readonly sender: WalletClient<Transport, Chain, LocalAccount>;
  private readonly targets: Address[];
  private queue: Promise<unknown> = Promise.resolve();
  private nextNonce = 0;
  private sessions = new Map<string, { account: Address; until: number }>();
  /** Requests that are being worked on. */
  private underway = new Map<string, Promise<Hex>>();
  /** Orders whose price is there but which cannot go through: they are tried again less and less often. */
  private patience = new Map<string, { tries: number; next: number }>();
  private readonly setup: Setup;

  constructor(setup: Setup) {
    this.setup = setup;
    const chain = defineChain({ id: NETWORK.chainId, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: [setup.rpc] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } });
    const transport = http(setup.rpc, { timeout: 15_000, retryCount: 2 });
    this.address = setup.wallet.address;
    this.limits = { ...LIMITS, ...setup.limits };
    this.log = setup.log ?? (() => {});
    this.client = createPublicClient({ chain, transport, pollingInterval: setup.pollingInterval ?? 1_000, batch: { multicall: { wait: 8, batchSize: 40_000 } } });
    this.sender = createWalletClient({ chain, transport, account: setup.wallet });
    this.targets = [NETWORK.factory, NETWORK.hook, NETWORK.pairFactory, NETWORK.pairHook, NETWORK.router, NETWORK.permit2, setup.contracts.conditions];
  }

  // ---------------------------------------------------------------- checks

  /** Why the courier will not pay for these calls. An owner can still send them with a wallet of their own. */
  private refusal(account: Address, calls: Call[]): string | null {
    for (const { target, data } of calls) {
      if (data === "0x" || same(target, account) || this.targets.some((known) => same(known, target))) continue;
      if (!COIN_CALLS.includes(selector(data))) return "The courier only carries trades, launches, claims and transfers";
    }
    return null;
  }

  /** The keys an account has right now, on chain or, before it exists, as its address says. */
  private async keysOf(account: Address, first?: FirstKeys): Promise<Keys> {
    const { factory } = this.setup.contracts;
    if (await this.client.readContract({ address: factory, abi: factoryAbi, functionName: "numberOf", args: [account] })) {
      const read = { address: account, abi: accountAbi } as const;
      const [dailyKeyHash, recoveryKeyHash, daily, recovery] = await Promise.all([
        this.client.readContract({ ...read, functionName: "dailyKeyHash" }), this.client.readContract({ ...read, functionName: "recoveryKeyHash" }),
        this.client.readContract({ ...read, functionName: "epochOf", args: [DAILY] }), this.client.readContract({ ...read, functionName: "epochOf", args: [RECOVERY] }),
      ]);
      return { dailyKeyHash, recoveryKeyHash, epochs: [daily, recovery], exists: true };
    }
    if (!first || !same(accountAddress({ chainId: NETWORK.chainId, ...this.setup.contracts }, first), account)) throw new Refusal("There is no quantum account at this address");
    return { ...first, epochs: [0n, 0n], exists: false };
  }

  private async check(account: Address, { calls, approval }: Signed, first?: FirstKeys): Promise<Keys & { digest: Hex }> {
    const keys = await this.keysOf(account, first);
    const refusal = this.refusal(account, calls);
    if (refusal) throw new Refusal(refusal, true);
    if (approval.deadline < BigInt(now())) throw new Refusal("The signature has run out, sign again");
    if (!same(approval.courier, ANYBODY) && !same(approval.courier, this.address)) throw new Refusal(WORDS.NotTheCourier);
    const digest = executeDigest({ chainId: NETWORK.chainId, account, calls, nonce: approval.nonce, deadline: approval.deadline, courier: approval.courier, epoch: keys.epochs[approval.key] });
    const wanted = approval.key === DAILY ? keys.dailyKeyHash : keys.recoveryKeyHash;
    if (wanted === ZERO || keccak256(approval.publicKey) !== wanted || !isSigned(approval.key, approval.publicKey, digest, approval.signature)) {
      throw new Refusal("The signature does not belong to this account");
    }
    await this.setup.beforeCheck?.(networkCheck(approval.key, approval.publicKey, digest, approval.signature));
    return { ...keys, digest };
  }

  private meter(account: Address, caller: string, fresh: boolean) {
    const { store } = this.setup;
    const window = now() - 600;
    if (store.since(window, { account }).count >= this.limits.perAccount || store.since(window, { caller }).count >= this.limits.perCaller) throw new Refusal("Too many at once for the courier", true);
    const today = store.since(now() - DAY, { caller });
    if (fresh && today.fresh >= this.limits.newPerCaller) throw new Refusal("The courier has made enough new accounts from here today", true);
    if (today.spent >= this.limits.perCallerDay) throw new Refusal("The courier has paid enough gas from here today", true);
    if (this.spentUp()) throw new Refusal("The courier has used up its gas for today", true);
  }

  private spentUp = () => this.setup.store.since(now() - DAY).spent >= this.limits.perDay;

  // ---------------------------------------------------------------- carrying out

  /** Carries out signed calls now. Answers with the transaction once X Layer has taken it. */
  deliver(input: { account: Address; keys?: FirstKeys; signed: unknown; note: string; caller: string }): Promise<Hex> {
    return this.once(createHash("sha256").update(input.account).update(JSON.stringify(input.signed) ?? "").digest("hex"), async (request) => {
      const signed = read(() => fromWire(input.signed));
      const keys = await this.check(input.account, signed, input.keys);
      if (input.note.length > MOST_NOTE) throw new Refusal("The note is too long");
      this.meter(input.account, input.caller, !keys.exists);
      return this.carry(input.account, signed, keys, { request, caller: input.caller, note: input.note });
    });
  }

  /** A page whose answer got lost asks again. It gets the same answer, and nothing goes out twice. */
  private async once(request: string, work: (request: string) => Promise<Hex>): Promise<Hex> {
    const before = this.underway.get(request) ?? this.setup.store.answered(request, now() - 3_600);
    if (before) return before;
    const answer = work(request).finally(() => this.underway.delete(request));
    this.underway.set(request, answer);
    return answer;
  }

  private carry(account: Address, { calls, approval }: Signed, keys: Keys, about: { request: string; caller: string; note: string }): Promise<Hex> {
    const transaction = delivery(calls, approval, account, keys.exists ? undefined : { factory: this.setup.contracts.factory, keys: { dailyKeyHash: keys.dailyKeyHash, recoveryKeyHash: keys.recoveryKeyHash } });
    return this.pay(account, transaction, { ...about, fresh: !keys.exists, signed: true });
  }

  /** Puts an account on X Layer without a signature: its address already says which keys it gets. */
  private async create(account: Address, keys: FirstKeys, caller: string): Promise<void> {
    this.meter(account, caller, true);
    const data = encodeFunctionData({ abi: factoryAbi, functionName: "create", args: [keys.dailyKeyHash, keys.recoveryKeyHash] });
    const hash = await this.pay(account, { to: this.setup.contracts.factory, data }, { request: `create ${account}`, caller, note: CREATED, fresh: true, signed: false });
    await this.client.waitForTransactionReceipt({ hash, timeout: 30_000 });
  }

  /** Puts the keys of new words in place after their seven days. The account itself knows whether it is time. */
  confirm(account: Address, caller: string): Promise<Hex> {
    return this.once(`confirm ${account}`, async (request) => {
      await this.keysOf(account);
      this.meter(account, caller, false);
      return this.pay(account, confirmation(account), { request, caller, note: NEW_WORDS, fresh: false, signed: false });
    });
  }

  private async pay(account: Address, transaction: { to: Address; data: Hex }, about: { request: string; caller: string; note: string; fresh: boolean; signed: boolean }): Promise<Hex> {
    // The estimate is the dry run: what would fail is refused here and costs nobody anything.
    const needed = await this.client.estimateGas({ account: this.address, ...transaction }).catch((error) => { throw new Refusal(explain(error)); });
    // A trade that lands first can leave ours with more to do. Gas that is not used is not paid.
    const gas = needed + needed / 4n + 400_000n;
    if (gas > this.limits.gas) throw new Refusal("This takes more gas than the courier pays for", true);
    const hash = await this.send({ ...transaction, gas });
    this.setup.store.addDelivery({ hash, account, created: now(), spent: needed * (await this.client.getGasPrice().catch(() => 20_000_000n)), ...about });
    this.client.waitForTransactionReceipt({ hash, timeout: 120_000 }).then(
      (receipt) => this.setup.store.setDelivery(hash, receipt.status === "success" ? "done" : "failed", receipt.gasUsed * receipt.effectiveGasPrice),
      (error) => this.log(`no receipt for ${hash}: ${short(error)}`),
    );
    this.log(`${account} ${about.fresh ? "(new) " : ""}${hash}`);
    return hash;
  }

  /** One transaction after the other, so two of them never take the same nonce. */
  private send(transaction: { to: Address; data: Hex; gas: bigint }): Promise<Hex> {
    const next = this.queue.then(async () => {
      for (let tries = 0; ; tries++) {
        const pending = await this.client.getTransactionCount({ address: this.address, blockTag: "pending" });
        const nonce = tries ? pending : Math.max(pending, this.nextNonce);
        try {
          const hash = await this.sender.sendTransaction({ ...transaction, nonce });
          this.nextNonce = nonce + 1;
          return hash;
        } catch (error) {
          if (/insufficient funds/i.test(short(error))) throw new Refusal("The courier is out of gas money", true);
          if (tries || !/nonce/i.test(short(error))) throw error;
        }
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  // ---------------------------------------------------------------- orders

  /** Keeps signed calls until their condition holds. */
  async placeOrder(input: { account: Address; keys?: FirstKeys; signed: unknown; note: string; caller: string }): Promise<string> {
    const signed = read(() => fromWire(input.signed));
    const { orders, ordersInAll, ordersPerCaller, orderLife } = this.limits;
    if (!condition(signed.calls[0], this.setup.contracts.conditions)) throw new Refusal("An order starts with the condition it waits for");
    // Whoever may deliver an order can also choose the moment, and make one. So it only counts from this wallet.
    if (!same(signed.approval.courier, this.address)) throw new Refusal("An order names the courier that carries it out");
    if (signed.approval.deadline > BigInt(now() + orderLife)) throw new Refusal("An order can wait for 30 days at most");
    if (input.note.length > MOST_NOTE) throw new Refusal("The note is too long");
    const keys = await this.check(input.account, signed, input.keys);
    const here = this.setup.store.orderWith(keys.digest);
    if (here) return here;
    const waiting = this.setup.store.waiting(input.account, input.caller, now() - DAY);
    if (waiting.ofAccount >= orders) throw new Refusal(`An account can have ${orders} orders waiting`);
    if (waiting.byCaller >= ordersPerCaller) throw new Refusal("That is enough new orders from here for today");
    if (waiting.inAll >= ordersInAll) throw new Refusal("There is no room for more orders right now");
    // Every waiting order is looked at every few seconds, so one from an empty account is not taken.
    const pays = signed.calls.reduce((sum, call) => sum + call.value, 0n);
    if (pays && (await this.client.getBalance({ address: input.account })) < pays) throw new Refusal("The account does not hold enough OKB for this order");
    // An account that is created on the way sees the factory and not its courier, so it comes first.
    if (!keys.exists) await this.create(input.account, keys, input.caller);
    // It can have come in a second time while the account was made.
    const meanwhile = this.setup.store.orderWith(keys.digest);
    if (meanwhile) return meanwhile;
    const id = randomBytes(12).toString("hex");
    this.setup.store.addOrder({ id, digest: keys.digest, account: input.account, note: input.note, signed: JSON.stringify(toWire(signed)), nonce: signed.approval.nonce.toString(), deadline: Number(signed.approval.deadline), created: now(), caller: input.caller });
    this.log(`${input.account} placed an order`);
    return id;
  }

  /** Orders are read with a signature: a stop price is nobody else's business. */
  async openSession(input: { account: Address; keys?: FirstKeys; until: number; kind: 0 | 1; publicKey: Hex; signature: Hex }): Promise<string> {
    if (!Number.isInteger(input.until) || input.until < now() || input.until > now() + DAY) throw new Refusal("A session lasts a day at most");
    const keys = await this.keysOf(input.account, input.keys);
    const digest = messageDigest({ chainId: NETWORK.chainId, account: input.account, hash: sessionHash(input.until), epoch: keys.epochs[input.kind] });
    if (keccak256(input.publicKey) !== (input.kind === DAILY ? keys.dailyKeyHash : keys.recoveryKeyHash) || !isSigned(input.kind, input.publicKey, digest, input.signature)) throw new Refusal("The signature does not belong to this account");
    for (const [token, session] of this.sessions) if (session.until < now() || this.sessions.size >= 5_000) this.sessions.delete(token);
    const token = randomBytes(24).toString("hex");
    this.sessions.set(token, { account: input.account, until: input.until });
    return token;
  }

  orders(token: string): Omit<Order, "signed" | "digest" | "caller">[] {
    const session = this.sessions.get(token);
    if (!session || session.until < now()) throw new Refusal("Sign in again to see your orders");
    return this.setup.store.ordersOf(session.account).map(({ signed: _signed, digest: _digest, caller: _caller, ...order }) => order);
  }

  activity(account: Address): Delivery[] { return this.setup.store.deliveriesOf(account); }

  /** One round over everything that waits. */
  async tick(): Promise<void> {
    const open = this.setup.store.openOrders();
    if (!open.length) return;
    const batches = open.map((order) => fromWire(JSON.parse(order.signed)));
    const used = await Promise.all(open.map(({ account }, i) => this.client.readContract({ address: account, abi: accountAbi, functionName: "isNonceUsed", args: [batches[i].approval.key, batches[i].approval.nonce] }).catch(() => null)));
    const waiting: { order: Order; signed: Signed; met: Promise<boolean> }[] = [];
    for (const [i, order] of open.entries()) {
      if (order.state === "sent") {
        const receipt = await this.client.getTransactionReceipt({ hash: order.hash! }).catch(() => null);
        if (receipt) this.setup.store.setOrder(order.id, receipt.status === "success" ? "done" : "waiting");
        else if (this.setup.store.sentAt(order.hash!) < now() - LOST) this.setup.store.setOrder(order.id, "waiting");
      } else if (used[i]) this.setup.store.setOrder(order.id, "cancelled");
      else if (order.deadline < now()) this.setup.store.setOrder(order.id, "expired");
      else waiting.push({ order, signed: batches[i], met: this.holds(batches[i].calls[0]) });
    }
    for (const { order, signed, met } of waiting) {
      if (!(await met)) { this.patience.delete(order.id); continue; }
      const { tries, next } = this.patience.get(order.id) ?? { tries: 0, next: 0 };
      if (next > now() || this.spentUp()) continue;
      this.patience.set(order.id, { tries: tries + 1, next: now() + Math.min(60, 2 ** tries) });
      try {
        const keys = await this.check(order.account, signed);
        this.setup.store.setOrder(order.id, "sent", { hash: await this.carry(order.account, signed, keys, { request: `order ${order.id}`, caller: "order", note: order.note }) });
      } catch (error) {
        // A price that is met for a moment, or a wallet that is short of coins right now: it goes on waiting.
        if (!(error instanceof Refusal)) this.log(`order ${order.id}: ${short(error)}`);
        else if (/does not belong/.test(error.message)) this.setup.store.setOrder(order.id, "cancelled", { why: "The account's keys changed or its signatures were voided" });
        else if (order.why !== error.message) this.setup.store.setOrder(order.id, "waiting", { why: error.message });
      }
    }
  }

  /** Asks the condition itself. Reads made at the same moment travel as one. */
  private async holds(call: Call): Promise<boolean> {
    const { functionName, args } = decodeFunctionData({ abi: conditionsAbi, data: call.data });
    return this.client.readContract({ address: call.target, abi: conditionsAbi, functionName, args } as never).then(() => true, () => false);
  }

  async status() {
    const { factory } = this.setup.contracts;
    const [balance, accounts] = await Promise.all([this.client.getBalance({ address: this.address }), this.client.readContract({ address: factory, abi: factoryAbi, functionName: "accountCount" })]);
    return { contracts: this.setup.contracts, courier: this.address, ready: balance > 200_000_000_000_000n, accounts: Number(accounts), delivered: this.setup.store.delivered(), latest: this.setup.store.latest() };
  }
}

/** Callers are counted, not kept: only a hash with a day's salt is stored. */
const salt = randomBytes(16);
export const callerId = (ip: string) => createHash("sha256").update(salt).update(ip).digest("hex").slice(0, 24);

function condition(call: Call | undefined, conditions: Address): boolean {
  if (!call || !same(call.target, conditions)) return false;
  try { return ["sqrtPriceAtMost", "sqrtPriceAtLeast", "notBefore"].includes(decodeFunctionData({ abi: conditionsAbi, data: call.data }).functionName); } catch { return false; }
}

function read<T>(parse: () => T): T {
  try { return parse(); } catch (error) { throw new Refusal(`The request could not be read: ${(error as Error).message}`); }
}

const short = (error: unknown) => (error instanceof BaseError ? `${error.shortMessage} ${error.details ?? ""}` : String((error as Error)?.message ?? error)).slice(0, 300);

const reasons = [
  ...accountAbi,
  ...parseAbi([
    "error PriceNotReached(uint160 sqrtPriceX96)", "error V4TooLittleReceived(uint256 minAmountOutReceived, uint256 amountReceived)", "error TransactionDeadlinePassed()", "error InsufficientBalance()",
    "error AllowanceExpired(uint256 deadline)", "error InsufficientAllowance(uint256 amount)", "error NotFeeRecipient(address caller, address recipient)", "error FirstBuyRouteFailed(uint256 received, uint256 minimum)",
    "error Error(string message)",
  ]),
];
const WORDS: Record<string, string> = {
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
};

/** The reason a dry run failed, in words. */
function explain(error: unknown): string {
  const found = error instanceof BaseError ? error.walk((cause) => typeof (cause as { data?: unknown }).data === "string" && String((cause as { data?: unknown }).data).startsWith("0x")) : null;
  const data = (found as { data?: Hex } | null)?.data ?? (/0x[0-9a-f]{8,}/i.exec(short(error))?.[0] as Hex | undefined);
  if (data && data.length >= 10) {
    try {
      const { errorName, args } = decodeErrorResult({ abi: reasons, data });
      if (errorName === "Error") return `The network refused it: ${String(args?.[0]).slice(0, 120)}`;
      return WORDS[errorName] ?? `The network refused it: ${errorName}`;
    } catch { /* a reason we have no words for */ }
  }
  if (/insufficient|exceeds the balance|OutOfFund/i.test(short(error))) return "The account does not hold enough OKB";
  return "This would fail right now, so it was not sent";
}
