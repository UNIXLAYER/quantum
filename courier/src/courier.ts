import { createHash, randomBytes } from "node:crypto";
import {
  BaseError, ContractFunctionZeroDataError, HttpRequestError, TimeoutError, TransactionReceiptNotFoundError, createPublicClient, decodeFunctionData, defineChain, encodeFunctionData, fallback, formatEther, getAbiItem, getAddress, http, isAddressEqual,
  keccak256, size, type Address, type Hex, type LocalAccount, type PublicClient, type TransactionReceipt,
} from "viem";
import {
  ANYBODY, accountAbi, accountAddress, confirmation, delivery, executeDigest, factoryAbi, fromWire, isTakeOver, messageDigest, sessionHash, takeOverDigest, toWire,
  type Call, type FirstKeys, type NewKeyProof, type Signed, type Transaction,
} from "../../kit/src/account.ts";
import { conditionsAbi } from "../../kit/src/orders.ts";
import { DAILY, RECOVERY, isSigned, networkCheck, type KeyKind } from "../../kit/src/keys.ts";
import { WORDS, reasonOf } from "../../kit/src/reasons.ts";
import { Budget, type Hold } from "./budget.ts";
import { COIN_CALLS, LIMITS, NETWORK, type Limits, type QuantumContracts } from "./config.ts";
import type { Delivery, Order, Purse, Store } from "./store.ts";

/**
 * Carries signed calls to X Layer and pays the gas. It holds one ordinary
 * wallet with a little OKB in it and has no power over any account: change one
 * bit of what an owner signed and the account refuses it.
 */

/** Something the page can show as it is. With `own`, only the courier will not do it: a wallet of the owner's still can. `data` is what a contract said, word for word. */
export class Refusal extends Error {
  readonly own: boolean;
  readonly data?: Hex;
  constructor(message: string, own = false, data?: Hex) { super(message); this.own = own; this.data = data; }
}

const ZERO: Hex = `0x${"00".repeat(32)}`;
/** What the page calls an action, so it can show it again later. */
const MOST_NOTE = 600;
/** X Layer takes 128 KB in one transaction, everything counted. */
const MOST_DATA = 120_000;
const CREATED = "Account created on X Layer";
const NEW_WORDS = "New words took over";
const VOID = "The account's keys changed or its signatures were voided";
const OTHER = "The other order went through";
const NOT_YOURS = "The signature does not belong to this account";
const NO_MONEY = "The courier is out of gas money";
const TOO_MUCH_GAS = "This takes more gas than the courier pays for";
const DAY = 86_400;
/** Orders that are carried out side by side, and how many of them in one round. */
const SIDE_BY_SIDE = 8;
const PER_ROUND = 64;
/** X Layer gives out the events of a hundred blocks at a time. This many times the courier asks, which covers some three hours. */
const LOOKS = 100;
const executed = getAbiItem({ abi: accountAbi, name: "Executed" });
const now = () => Math.floor(Date.now() / 1000);
const same = (a: Address, b: Address) => isAddressEqual(a, b);
const selector = (data: Hex) => data.slice(0, 10).toLowerCase() as Hex;

/** `epochs` has one for the daily and one for the recovery key. */
type Keys = FirstKeys & { epochs: readonly [bigint, bigint]; exists: boolean };
/** What a transaction is for. `order` is the order it carries out, `signed` says that it carries a signature of the owner. */
type About = { request: string; note: string; signed: boolean; order?: string };
export type OrderInput = { signed: unknown; note: string };
export type Setup = {
  rpc: string; wallet: LocalAccount; contracts: QuantumContracts; store: Store; limits?: Partial<Limits>; log?: (text: string) => void; pollingInterval?: number;
  /** Accounts of our own that send more than people do, like the desk of Quantum Perps. They have a budget of their own. */
  trusted?: readonly Address[];
  beforeCheck?: (check: { to: Hex; data: Hex }) => Promise<void>;
};

export class Courier {
  readonly address: Address;
  private readonly limits: Limits;
  private readonly log: (text: string) => void;
  private readonly client: PublicClient;
  private readonly targets: Address[];
  private readonly trusted: ReadonlySet<Address>;
  private readonly store: Store;
  private readonly budget: Budget;
  private queue: Promise<unknown> = Promise.resolve();
  private sessions = new Map<string, { account: Address; until: number; kind: KeyKind; epoch: bigint }>();
  /** Requests that are being worked on. */
  private requests = new Map<string, Promise<Hex>>();
  /** Orders whose price is there but which cannot go through: they are tried again less and less often. */
  private patience = new Map<string, { tries: number; next: number }>();
  private tidied = 0;
  private readonly setup: Setup;

  constructor(setup: Setup) {
    this.setup = setup;
    const { factory, hook, pairFactory, pairHook, router, permit2 } = NETWORK, { conditions, perps } = setup.contracts;
    const nodes = setup.rpc.split(",");
    const chain = defineChain({
      id: NETWORK.chainId, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: nodes } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
      // Only what the block asks for is paid. The rest is room, so that one transaction does not get stuck when gas gets dearer, and all the others behind it.
      fees: { baseFeeMultiplier: 2 },
    });
    this.address = setup.wallet.address;
    this.limits = { ...LIMITS, ...setup.limits };
    this.log = setup.log ?? (() => {});
    const transport = nodes.length > 1 ? fallback(nodes.map((url) => http(url, { timeout: 8_000, retryCount: 0 })), { retryCount: 2 }) : http(setup.rpc, { timeout: 15_000, retryCount: 2 });
    this.client = createPublicClient({ chain, transport, pollingInterval: setup.pollingInterval ?? 1_000, batch: { multicall: { wait: 8, batchSize: 40_000 } } });
    this.targets = [factory, hook, pairFactory, pairHook, router, permit2, conditions, ...(perps ? [perps] : [])];
    this.trusted = new Set(setup.trusted?.map((account) => getAddress(account)));
    this.store = setup.store;
    this.budget = new Budget(setup.store, this.limits);
  }

  trusts(account: Address): boolean { return this.trusted.has(getAddress(account)); }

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
    if (wanted === ZERO || keccak256(approval.publicKey) !== wanted || !isSigned(approval.key, approval.publicKey, digest, approval.signature)) throw new Refusal(NOT_YOURS);
    await this.setup.beforeCheck?.(networkCheck(approval.key, approval.publicKey, digest, approval.signature));
    return { ...keys, digest };
  }

  // ---------------------------------------------------------------- the budget

  /** Keeps a place in the budget, with all that is known by now. */
  private reserve(hold: Hold, known: Partial<Hold> = {}) {
    const why = this.budget.take(Object.assign(hold, known));
    if (why) throw new Refusal(why, true);
  }

  /** Keeps a place for as long as the work takes. By then a transaction is in the books, and if nothing went out the place is free again. */
  private async within(about: { purse: Purse; caller: string }, work: (hold: Hold) => Promise<Hex>): Promise<Hex> {
    const hold: Hold = { ...about, fresh: false, gas: 0n, spent: 0n };
    this.reserve(hold);
    try { return await work(hold); } finally { this.budget.free(hold); }
  }

  // ---------------------------------------------------------------- carrying out

  /** Carries out signed calls now. Answers with the transaction once X Layer has taken it. */
  deliver({ account, keys: first, signed, note, caller }: { account: Address; keys?: FirstKeys; signed: unknown; note: string; caller: string }): Promise<Hex> {
    return this.once(fingerprint(account, signed), async (request) => {
      const batch = read(() => fromWire(signed));
      if (note.length > MOST_NOTE) throw new Refusal("The note is too long");
      const purse: Purse = batch.approval.key === RECOVERY ? "recovery" : this.trusts(account) ? "trusted" : "now";
      return this.within({ purse, caller }, async (hold) => {
        const keys = await this.check(account, batch, first);
        // Not before the signature was checked, or strangers could take up the places of somebody else's account.
        this.reserve(hold, { account, fresh: !keys.exists });
        return this.carry(account, batch, keys, hold, { request, note, signed: true });
      });
    });
  }

  /** A page whose answer got lost asks again. It gets the same answer, and nothing goes out twice. */
  private async once(request: string, work: (request: string) => Promise<Hex>): Promise<Hex> {
    const before = this.requests.get(request) ?? this.store.answered(request, now() - 3_600);
    if (before) return before;
    const answer = work(request).finally(() => this.requests.delete(request));
    this.requests.set(request, answer);
    return answer;
  }

  private carry(account: Address, { calls, approval }: Signed, { exists, dailyKeyHash, recoveryKeyHash }: Keys, hold: Hold, about: About): Promise<Hex> {
    return this.pay(account, delivery(calls, approval, account, exists ? undefined : { factory: this.setup.contracts.factory, keys: { dailyKeyHash, recoveryKeyHash } }), hold, about);
  }

  /** Puts an account on X Layer without a signature: its address already says which keys it gets. */
  private async create(account: Address, { dailyKeyHash, recoveryKeyHash }: FirstKeys, caller: string): Promise<void> {
    const hash = await this.once(`create ${account}`, (request) => this.within({ purse: "now", caller }, async (hold) => {
      this.reserve(hold, { account, fresh: true });
      const data = encodeFunctionData({ abi: factoryAbi, functionName: "create", args: [dailyKeyHash, recoveryKeyHash] });
      return this.pay(account, { to: this.setup.contracts.factory, data }, hold, { request, note: CREATED, signed: false });
    }));
    const { status } = await this.client.waitForTransactionReceipt({ hash, timeout: 30_000 });
    if (status !== "success") throw new Refusal("The account could not be made, try again");
  }

  /** Puts the keys of new words in place after their seven days. One of the two has to have signed for it, and the account itself knows whether it is time. */
  confirm({ account, by, caller }: { account: Address; by: NewKeyProof; caller: string }): Promise<Hex> {
    return this.once(fingerprint(account, by), (request) => this.within({ purse: "recovery", caller }, async (hold) => {
      await this.keysOf(account);
      const read = { address: account, abi: accountAbi } as const;
      const [dailyKeyHash, recoveryKeyHash, time] = await Promise.all([
        this.client.readContract({ ...read, functionName: "nextDailyKeyHash" }), this.client.readContract({ ...read, functionName: "nextRecoveryKeyHash" }), this.client.readContract({ ...read, functionName: "nextKeysAt" }),
      ]);
      const asked = { chainId: NETWORK.chainId, account, dailyKeyHash, recoveryKeyHash, time };
      if (!time) throw new Refusal("Nobody has asked for new words here");
      if (!isTakeOver(by, asked)) throw new Refusal("This was not signed with the new words");
      await this.setup.beforeCheck?.(networkCheck(by.key, by.publicKey, takeOverDigest(asked), by.signature));
      this.reserve(hold, { account });
      return this.pay(account, confirmation(account, by), hold, { request, note: NEW_WORDS, signed: true });
    }));
  }

  private async pay(account: Address, { to, data }: Transaction, hold: Hold, about: About): Promise<Hex> {
    if (size(data) > MOST_DATA) throw new Refusal("This is too large for one transaction");
    const { maxFeePerGas, maxPriorityFeePerGas } = await this.client.estimateFeesPerGas();
    // The estimate is the dry run: what would fail is refused here and costs nobody anything. It names the real price,
    // because a contract can see one of zero and behave for as long as nobody pays.
    const call = { to, data, maxFeePerGas, maxPriorityFeePerGas };
    const needed = await this.client.estimateGas({ account: this.address, ...call }).catch((error) => { throw this.explained(error); });
    // A trade that lands first can leave ours with more to do. Gas that is not used is not paid.
    const gas = needed + needed / 4n + 400_000n;
    if (gas > (this.trusts(account) ? this.limits.trustedGas : this.limits.gas)) throw new Refusal(TOO_MUCH_GAS, true);
    this.reserve(hold, { gas, spent: gas * maxFeePerGas });
    const hash = await this.send(account, { ...call, gas }, hold, about);
    this.log(`${account} ${hold.fresh ? "(new) " : ""}${hash}`);
    return hash;
  }

  /** Why the dry run failed, in words, with the contract's own next to them. */
  private explained(error: unknown): unknown {
    const text = short(error);
    if (unanswered(error)) return error;
    // A node counts down from what the wallet can pay, or from what a block can hold.
    const allowance = /gas required exceeds allowance \((\d+)\)/i.exec(text)?.[1];
    if (/insufficient funds for gas/i.test(text) || (allowance && BigInt(allowance) < this.limits.trustedGas)) return new Refusal(NO_MONEY, true);
    if (allowance) return new Refusal(TOO_MUCH_GAS, true);
    const found = error instanceof BaseError ? (error.walk((cause) => typeof (cause as { data?: unknown }).data === "string") as { data?: Hex } | null) : null;
    return new Refusal(reasonOf(error) ?? (/insufficient|exceeds the balance|OutOfFund/i.test(text) ? "The account does not hold enough OKB" : "This would fail right now, so it was not sent"), false, found?.data);
  }

  /**
   * One transaction after the other, so two of them never take the same number. Each is signed and written down before
   * X Layer hears of it: if the courier stops right then or no answer comes, `follow` knows what to look for.
   */
  private send(account: Address, transaction: Transaction & { gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, hold: Hold, about: About): Promise<Hex> {
    const { purse, caller, fresh, gas, spent } = hold;
    const next = this.queue.then(async () => {
      for (let again = false; ; again = true) {
        const nonce = this.store.freeNonce(await this.client.getTransactionCount({ address: this.address, blockTag: "pending" }));
        const raw = await this.setup.wallet.signTransaction({ ...transaction, nonce, chainId: NETWORK.chainId, type: "eip1559" });
        const hash = keccak256(raw);
        this.store.sent({ hash, nonce, raw, purse, account, caller, created: now(), fresh, gas, spent, ...about });
        this.budget.free(hold);
        const refused = await this.broadcast(raw, hash);
        if (!refused) return hash;
        this.store.unsent(hash);
        if (refused === "money") throw new Refusal(NO_MONEY, true);
        if (refused !== "number" || again) throw new Error(`X Layer refused ${hash}: ${refused}`);
        this.reserve(hold);
      }
    });
    this.queue = next.catch(() => {});
    return next;
  }

  /** Hands a signed transaction to X Layer. Answers with why it was refused, or null. No answer is no refusal: it may well be out there. */
  private async broadcast(raw: Hex, hash: Hex): Promise<string | null> {
    try {
      await this.client.sendRawTransaction({ serializedTransaction: raw });
      return null;
    } catch (error) {
      const text = short(error);
      if (/already known|already imported|known transaction/i.test(text)) return null;
      if (unanswered(error)) { this.log(`no answer for ${hash}`); return null; }
      if (/insufficient funds/i.test(text)) return "money";
      // Somebody has this number. It can be this very transaction, if a first try got through after all.
      if (/nonce|underpriced/i.test(text)) return (await this.receipt(hash).catch(() => null)) ? null : "number";
      return text;
    }
  }

  private receipt(hash: Hex): Promise<TransactionReceipt | null> {
    return this.client.getTransactionReceipt({ hash }).catch((error) => { if (error instanceof TransactionReceiptNotFoundError) return null; throw error; });
  }

  /** Looks after everything on its way. What stays without a receipt goes out once more, exactly as it was, and after that its number is free for another. */
  private async follow(): Promise<void> {
    await Promise.all(this.store.underway(now() - 3_600).map(async ({ hash, raw, sent, resent }) => {
      const receipt = await this.receipt(hash);
      if (receipt) return this.settle(hash, receipt);
      if (!raw || now() - sent < this.limits.lostAfter) return;
      if (resent) {
        this.log(`${hash} got lost`);
        return this.store.settle(hash, "lost", { gas: 0n, spent: 0n }, { state: "waiting", why: "The transaction got lost, the courier tries again" });
      }
      this.store.resent(hash, now());
      const refused = await this.broadcast(raw, hash);
      this.log(`${hash} once more${refused ? `: ${refused}` : ""}`);
    }).map((one) => one.catch((error) => this.log(`following: ${short(error)}`))));
  }

  private async settle(hash: Hex, { status, gasUsed, effectiveGasPrice, blockNumber }: TransactionReceipt): Promise<void> {
    const cost = { gas: gasUsed, spent: gasUsed * effectiveGasPrice };
    if (status === "success") return this.store.settle(hash, "done", cost, { state: "done" });
    const order = this.store.orderIn(hash);
    // A price that went back while the transaction was on its way is nobody's fault, and to refuse it takes next to no gas.
    if (order && !(await this.holds(order.condition, blockNumber))) return this.store.settle(hash, "failed", cost, { state: "waiting", why: "The price went back before it could go through" });
    const ends = order !== null && order.reverts + 1 >= this.limits.reverts;
    this.store.settle(hash, "failed", cost, ends ? { state: "failed", why: `X Layer refused it ${this.limits.reverts} times, so it is not tried again`, reverts: 1 } : { state: "waiting", why: "X Layer refused it, the courier tries again", reverts: 1 });
  }

  // ---------------------------------------------------------------- orders

  async placeOrder({ signed, note, ...input }: { account: Address; keys?: FirstKeys; signed: unknown; note: string; caller: string }): Promise<string> {
    return (await this.placeOrders({ ...input, orders: [{ signed, note }] }))[0];
  }

  /** Keeps signed calls until their conditions hold, all of them or none: half a pair, or half a plan, is not what anybody signed up for. */
  async placeOrders({ account, keys: first, orders, caller }: { account: Address; keys?: FirstKeys; orders: OrderInput[]; caller: string }): Promise<string[]> {
    const { store } = this, { ordersAtOnce, orderSize, orderLife, poor: little } = this.limits;
    if (!orders.length || orders.length > ordersAtOnce) throw new Refusal(`Between 1 and ${ordersAtOnce} orders can come in together`);
    const batches = orders.map(({ signed, note }) => {
      const batch = read(() => fromWire(signed)), text = JSON.stringify(toWire(batch)), { approval } = batch;
      if (!isCondition(batch.calls[0], this.setup.contracts.conditions)) throw new Refusal("An order starts with the condition it waits for");
      // Whoever may deliver an order can also choose the moment, and make one. So it only counts from this wallet.
      if (!same(approval.courier, this.address)) throw new Refusal("An order names the courier that carries it out");
      if (approval.deadline > BigInt(now() + orderLife)) throw new Refusal("An order can wait for 30 days at most");
      if (note.length > MOST_NOTE) throw new Refusal("The note is too long");
      if (text.length > orderSize) throw new Refusal("The order is too large for the courier to keep");
      return { batch, note, text };
    });
    const checked = await Promise.all(batches.map(({ batch }) => this.check(account, batch, first)));
    // The same orders again: the answer got lost on its way.
    const here = checked.flatMap(({ digest }) => store.orderWith(digest) ?? []);
    if (here.length === checked.length) return here;
    // Every waiting order is looked at every few seconds, so one from an empty account is not taken.
    const balance = await this.client.getBalance({ address: account }), poor = balance < little;
    if (batches.some(({ batch }) => batch.calls.reduce((sum, { value }) => sum + value, 0n) > balance)) throw new Refusal("The account does not hold enough OKB for this order");
    this.makeRoom(account, caller, checked.length - here.length, poor);
    // An account that is created on the way sees the factory and not its courier, so it comes first.
    if (!checked[0].exists) await this.create(account, checked[0], caller);
    // Others can have come in since then, and these very orders too. From here on nothing can come in between.
    return store.together(() => {
      this.makeRoom(account, caller, checked.filter(({ digest }) => !store.orderWith(digest)).length, poor);
      return checked.map(({ digest, epochs }, i) => {
        const before = store.orderWith(digest);
        if (before) return before;
        const { batch: { calls, approval }, note, text } = batches[i], id = randomBytes(12).toString("hex");
        store.addOrder({ id, digest, account, note, signed: text, kind: approval.key, nonce: approval.nonce.toString(), epoch: epochs[approval.key].toString(), condition: calls[0].data, deadline: Number(approval.deadline), created: now(), caller, poor });
        this.log(`${account} placed an order`);
        return id;
      });
    });
  }

  private makeRoom(account: Address, caller: string, more: number, isPoor: boolean) {
    const { orders, ordersPerCaller, poorOrders, poor, ordersInAll } = this.limits, open = this.store.open(account, caller, now() - DAY);
    if (open.ofAccount + more > orders) throw new Refusal(`An account can have ${orders} orders waiting`);
    if (open.byCaller + more > ordersPerCaller) throw new Refusal("That is enough new orders from here for today");
    if (isPoor && open.poor + more > poorOrders) throw new Refusal(`Accounts with less than ${formatEther(poor)} OKB can have ${poorOrders} orders waiting from here`);
    if (open.inAll + more > ordersInAll) throw new Refusal("There is no room for more orders right now");
  }

  /** Orders are read with a signature: a stop price is nobody else's business. */
  async openSession(input: { account: Address; keys?: FirstKeys; until: number; kind: KeyKind; publicKey: Hex; signature: Hex }): Promise<string> {
    if (!Number.isInteger(input.until) || input.until < now() || input.until > now() + DAY) throw new Refusal("A session lasts a day at most");
    const { account, until, kind } = input, keys = await this.keysOf(account, input.keys), epoch = keys.epochs[kind];
    const digest = messageDigest({ chainId: NETWORK.chainId, account, hash: sessionHash(until), epoch });
    if (keccak256(input.publicKey) !== (kind === DAILY ? keys.dailyKeyHash : keys.recoveryKeyHash) || !isSigned(kind, input.publicKey, digest, input.signature)) throw new Refusal(NOT_YOURS);
    for (const [token, session] of this.sessions) if (session.until < now() || this.sessions.size >= 5_000) this.sessions.delete(token);
    const token = randomBytes(24).toString("hex");
    this.sessions.set(token, { account, until, kind, epoch });
    return token;
  }

  async orders(token: string): Promise<Pick<Order, "id" | "account" | "note" | "nonce" | "deadline" | "created" | "state" | "hash" | "why" | "ended" | "carried">[]> {
    const session = this.sessions.get(token);
    // It ends with everything else that key signed: whoever took a key away wants its reader gone too.
    if (!session || session.until < now() || (await this.epochOf(session.account, session.kind)) !== session.epoch) {
      this.sessions.delete(token);
      throw new Refusal("Sign in again to see your orders");
    }
    return this.store.ordersOf(session.account).map(({ id, account, note, nonce, deadline, created, state, hash, why, ended, carried }) => ({ id, account, note, nonce, deadline, created, state, hash, why, ended, carried }));
  }

  /** Zero as long as the account is not there. */
  private epochOf(account: Address, kind: KeyKind): Promise<bigint> {
    return this.client.readContract({ address: account, abi: accountAbi, functionName: "epochOf", args: [kind] }).catch((error) => {
      if (error instanceof BaseError && error.walk((cause) => cause instanceof ContractFunctionZeroDataError)) return 0n;
      throw error;
    });
  }

  activity(account: Address): Delivery[] { return this.store.deliveriesOf(account); }

  /** One round over everything that is on its way and everything that waits. */
  async tick(): Promise<void> {
    if (now() - this.tidied > 3_600) {
      this.store.forget(now() - this.limits.orderMemory);
      this.tidied = now();
    }
    await this.follow();
    const waiting = this.store.waitingOrders(), known = new Set(waiting.map(({ id }) => id));
    for (const id of this.patience.keys()) if (!known.has(id)) this.patience.delete(id);
    if (!waiting.length) return;
    // Which nonces are used is asked for this very block, and so are the events later on. An order that goes through in between is for the next round.
    const head = Number(await this.client.getBlockNumber({ cacheTime: 0 })), blockNumber = BigInt(head);
    const [used, epochs] = await Promise.all([
      Promise.all(waiting.map(({ account, kind, nonce }) => this.client.readContract({ address: account, abi: accountAbi, functionName: "isNonceUsed", args: [kind, BigInt(nonce)], blockNumber }).catch(() => null))),
      Promise.all(waiting.map(({ account, kind }) => this.epochOf(account, kind).catch(() => null))),
    ]);
    const due: Order[] = [];
    const [, traced] = await Promise.all([
      Promise.all(waiting.map(async (order, i) => {
        if (used[i]) return;
        if (epochs[i] !== null && epochs[i] !== BigInt(order.epoch)) return this.store.endOrder(order.id, "cancelled", { why: VOID });
        if (order.deadline < now()) return this.store.endOrder(order.id, "expired");
        if (!(await this.holds(order.condition))) { this.patience.delete(order.id); return; }
        if ((this.patience.get(order.id)?.next ?? 0) <= now()) due.push(order);
      })),
      this.trace(waiting.filter((_, i) => used[i]), head).then(() => true, (error) => { this.log(`tracing: ${short(error)}`); return false; }),
    ]);
    // Only once nothing is left open does the next search start from here.
    if (traced && !used.includes(null)) this.store.setLooked(head);

    // Whatever has failed before stands behind what has not, so a crowd of orders that cannot go through never holds up a stop.
    const tries = ({ id }: Order) => this.patience.get(id)?.tries ?? 0;
    due.sort((a, b) => tries(a) - tries(b) || a.created - b.created);
    const pairs = new Set<string>(), line = due.filter(({ account, nonce }) => !pairs.has(`${account} ${nonce}`) && pairs.add(`${account} ${nonce}`)).slice(0, PER_ROUND);
    await Promise.all(Array.from({ length: SIDE_BY_SIDE }, async () => { for (let order = line.shift(); order; order = line.shift()) await this.carryOut(order); }));
  }

  private async carryOut(order: Order): Promise<void> {
    if (this.store.otherWentThrough(order)) return;
    const explain = (why: string) => { if (why !== order.why) this.store.explain(order.id, why); };
    const hold: Hold = { purse: "order", caller: order.caller, account: order.account, fresh: false, gas: 0n, spent: 0n };
    const why = this.budget.take(hold), tries = this.patience.get(order.id)?.tries ?? 0;
    // Another gets its turn in the next round, and hears about it too.
    if (why) { this.patience.set(order.id, { tries, next: now() + 10 }); return explain(why); }
    this.patience.set(order.id, { tries: tries + 1, next: now() + Math.min(60, 2 ** tries) });
    try {
      const signed = fromWire(JSON.parse(this.store.signedOf(order.id)));
      await this.carry(order.account, signed, await this.check(order.account, signed), hold, { request: `order ${order.id}`, order: order.id, note: order.note, signed: true });
    } catch (error) {
      // A price that is met for a moment, or a wallet that is short of coins right now: it goes on waiting.
      if (!(error instanceof Refusal)) this.log(`order ${order.id}: ${short(error)}`);
      else if (error.message === NOT_YOURS) this.store.endOrder(order.id, "cancelled", { why: VOID });
      else explain(error.message);
    } finally {
      this.budget.free(hold);
    }
  }

  /**
   * Orders whose nonce is used up: carried out after all, or taken back. X Layer knows which, so nobody hears that an
   * order was cancelled when it was not. First come our own transactions, then the accounts' events, for orders that
   * went through without a trace in these books because the books are older.
   */
  private async trace(orders: Order[], head: number): Promise<void> {
    const found = new Map<Hex, Hex>(), missing = () => orders.filter(({ digest }) => !found.has(digest));
    for (const { id, digest } of orders) {
      for (const hash of this.store.hashesOf(`order ${id}`)) if ((await this.receipt(hash))?.status === "success") found.set(digest, hash);
    }
    const from = Math.max(this.store.looked() - 100, head - 100 * LOOKS + 1, 0);
    for (let to = head; to >= from && missing().length; to -= 100) {
      const address = [...new Set(missing().map(({ account }) => account))], args = { digest: missing().map(({ digest }) => digest) };
      const events = await this.client.getLogs({ address, event: executed, args, fromBlock: BigInt(Math.max(from, to - 99)), toBlock: BigInt(to) });
      for (const { args: { digest }, transactionHash } of events) found.set(digest!, transactionHash);
    }
    for (const { id, digest } of orders) if (found.has(digest)) this.store.endOrder(id, "done", { hash: found.get(digest) });
    for (const order of missing()) this.store.endOrder(order.id, "cancelled", this.store.otherWentThrough(order) ? { why: OTHER } : {});
  }

  /** Asks the conditions themselves, now or as they were at a block. Questions of the same moment travel together. */
  private holds(condition: Hex, blockNumber?: bigint): Promise<boolean> {
    return this.client.call({ to: this.setup.contracts.conditions, data: condition, ...(blockNumber === undefined ? {} : { blockNumber }) }).then(() => true, () => false);
  }

  async status() {
    const { factory } = this.setup.contracts;
    const [balance, accounts] = await Promise.all([this.client.getBalance({ address: this.address }), this.client.readContract({ address: factory, abi: factoryAbi, functionName: "accountCount" })]);
    return { contracts: this.setup.contracts, courier: this.address, ready: balance > 200_000_000_000_000n, accounts: Number(accounts), delivered: this.store.delivered(), latest: this.store.latest() };
  }
}

function isCondition(call: Call | undefined, conditions: Address): boolean {
  if (!call || !same(call.target, conditions)) return false;
  try { return ["sqrtPriceAtMost", "sqrtPriceAtLeast", "notBefore"].includes(decodeFunctionData({ abi: conditionsAbi, data: call.data }).functionName); } catch { return false; }
}

function read<T>(parse: () => T): T {
  try { return parse(); } catch (error) { throw new Refusal(`The request could not be read: ${(error as Error).message}`); }
}

const fingerprint = (account: Address, what: unknown) => createHash("sha256").update(account).update(JSON.stringify(what) ?? "").digest("hex");
const short = (error: unknown) => (error instanceof BaseError ? `${error.shortMessage} ${error.details ?? ""}` : String((error as Error)?.message ?? error)).slice(0, 300);
/** The node said neither yes nor no. */
const unanswered = (error: unknown) => error instanceof BaseError && (/rate limit|too many requests/i.test(short(error)) || error.walk((cause) => cause instanceof HttpRequestError || cause instanceof TimeoutError) !== null);
