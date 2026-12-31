import assert from "node:assert/strict";
import { createPublicClient, defineChain, formatEther, http, parseEther, toHex, type Address, type Hex } from "viem";
import type { Transaction } from "../src/account.ts";

/**
 * Asks the real X Layer. Its own post-quantum checks answer, on the state it has
 * right now, with the real UNIX and Uniswap contracts. Nothing is sent and
 * nothing is paid: every test is simulated on top of the latest block.
 */

const RPC = process.env.XLAYER_SIMULATE_RPC ?? "https://xlayer.drpc.org";
export const chain = defineChain({ id: 196, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
export const client = createPublicClient({ chain, transport: http(RPC, { timeout: 40_000, retryCount: 3, retryDelay: 1_500 }) });

export const COURIER: Address = "0x00000000000000000000000000000000c0c0c0c0";

export type Step = Partial<Transaction> & { from?: Address; value?: bigint };
export type Result = { status: Hex; returnData: Hex; gasUsed: Hex; logs: { address: Address; topics: [Hex, ...Hex[]]; data: Hex }[]; error?: { message: string; data?: Hex } };

/** Blocks with these transactions in order, on top of what X Layer holds right now. `time` in seconds. */
export async function simulateBlocks(blocks: { time?: bigint; steps: Step[] }[], balances: Record<Address, bigint> = {}, codes: Record<Address, Hex> = {}): Promise<Result[][]> {
  const stateOverrides: Record<Address, { balance?: Hex; code?: Hex }> = {};
  for (const [who, amount] of Object.entries({ [COURIER]: parseEther("100"), ...balances }) as [Address, bigint][]) stateOverrides[who] = { balance: toHex(amount) };
  for (const [who, code] of Object.entries(codes) as [Address, Hex][]) stateOverrides[who] = { ...stateOverrides[who], code };
  const blockStateCalls = blocks.map(({ time, steps }, index) => ({
    ...(index === 0 && { stateOverrides }),
    ...(time !== undefined && { blockOverrides: { time: toHex(time) } }),
    calls: steps.map(({ from = COURIER, value = 0n, ...rest }) => ({ from, value: toHex(value), gas: toHex(12_000_000), ...rest })),
  }));
  const answer = await client.request({ method: "eth_simulateV1", params: [{ blockStateCalls }, "latest"] } as never) as { calls: Result[] }[];
  return answer.map((block) => block.calls);
}
export const simulate = async (steps: Step[], balances: Record<Address, bigint> = {}) => (await simulateBlocks([{ steps }], balances))[0];

export const gas = (result: Result) => Number(result.gasUsed);
/** Why a call failed, as its contract put it. */
export const reason = ({ status, returnData, error }: Result) => (status === "0x1" ? "went through" : error?.data ?? returnData);
export const ok = (result: Result) => assert.equal(result.status, "0x1", `${result.error?.message} ${reason(result)}`);
let gasPrice = 0n;
export const readGasPrice = async () => { gasPrice = await client.getGasPrice(); };
export const cost = (result: Result) => `${gas(result).toLocaleString("en-US")} gas, ${formatEther(BigInt(result.gasUsed) * gasPrice)} OKB`;
