import { getAddress, type Address, type Hex } from "viem";

/** The contracts a quantum account may use at the courier's expense. All public, all on X Layer. */
export const NETWORK = {
  chainId: 196,
  factory: getAddress("0x7a3fF3D88da8b4B371D7105D4e2Af1f2A431721C"),
  hook: getAddress("0x7184C5ea3eD6d0DEa53c6f115f3AC34ECB8568cC"),
  pairFactory: getAddress("0x0476D54c5752cd33058Cb57Cd7fbae12E2e14Df6"),
  pairHook: getAddress("0x56e09CE69ab358a09EB5eE2f68A154eC095768cC"),
  router: getAddress("0x5507749F2c558Bb3E162c6e90c314c092E7372Ff"),
  permit2: getAddress("0x000000000022D473030F116dDEE9F6B43aC78BA3"),
  poolManager: getAddress("0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32"),
} as const;

export const ML_DSA_65: Address = "0x786c617965720000000000000000000000000100";

/** Where the quantum contracts are. Written by the deployment, or by the local run. `perps` is the ledger of Quantum Perps, once there is one. */
export type QuantumContracts = { factory: Address; implementation: Address; conditions: Address; perps?: Address };

export type Limits = {
  /** The most gas one transaction may take, and one of a trusted account. */
  gas: bigint;
  trustedGas: bigint;
  /** Deliveries per account and per caller in ten minutes. A trusted account and its caller have twenty times as many. */
  perAccount: number;
  perCaller: number;
  /** New accounts per caller in a day. */
  newPerCaller: number;
  /** OKB the courier spends in a day at most, in wei, for what people ask for right now: for one caller, and in all. */
  perCallerDay: bigint;
  perDay: bigint;
  /** Orders, the recovery key and trusted accounts each have a budget of their own, so nobody can use up what another needs. */
  dailyOrderWei: bigint;
  dailyRecoveryWei: bigint;
  dailyTrustedWei: bigint;
  /** What the recovery key signed, per account and per caller in ten minutes. It never waits behind the daily key. */
  recoveriesPerAccount: number;
  recoveriesPerCaller: number;
  /** Tries to carry out orders in a day, per account and per caller. One that takes all the gas there is counts as one, a trade as about an eighth. */
  triesPerAccount: number;
  triesPerCaller: number;
  /** An order that X Layer refused this often ends. */
  reverts: number;
  /** Waiting orders per account and in all, and new ones per caller in a day. */
  orders: number;
  ordersInAll: number;
  ordersPerCaller: number;
  /** Waiting orders per caller for accounts that hold next to nothing, and how many wei that is. */
  poorOrders: number;
  poor: bigint;
  /** How many orders can come in together, and how long a signed one may be as JSON. */
  ordersAtOnce: number;
  orderSize: number;
  /** The longest an order may wait and how long a finished one is kept, in seconds. */
  orderLife: number;
  orderMemory: number;
  /** X Layer has a block every second. After this many seconds without a receipt a transaction goes out once more, and after as many again it counts as lost. */
  lostAfter: number;
};

export const LIMITS: Limits = {
  gas: 4_000_000n,
  trustedGas: 12_000_000n,
  perAccount: 60,
  perCaller: 120,
  newPerCaller: 20,
  perCallerDay: 4_000_000_000_000_000n, // 0.004 OKB, some 400 trades
  perDay: 40_000_000_000_000_000n,
  dailyOrderWei: 30_000_000_000_000_000n,
  dailyRecoveryWei: 10_000_000_000_000_000n,
  dailyTrustedWei: 200_000_000_000_000_000n, // some 30,000 results of the tournament
  recoveriesPerAccount: 20,
  recoveriesPerCaller: 40,
  triesPerAccount: 20,
  triesPerCaller: 40,
  reverts: 3,
  orders: 30,
  ordersInAll: 5_000,
  ordersPerCaller: 100,
  poorOrders: 20,
  poor: 10_000_000_000_000_000n,
  ordersAtOnce: 24,
  orderSize: 24_000,
  orderLife: 30 * 86_400,
  orderMemory: 90 * 86_400,
  lostAfter: 20,
};

/** Selectors any coin may be called with: transfer and approve. */
export const COIN_CALLS: readonly Hex[] = ["0xa9059cbb", "0x095ea7b3"];
