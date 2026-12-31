import assert from "node:assert/strict";
import { before, test } from "node:test";
import {
  concatHex, createPublicClient, decodeEventLog, defineChain, encodeAbiParameters, encodeFunctionData, formatEther, getContractAddress, http, parseAbi, parseEther, toFunctionSelector, toHex,
  type Address, type Hex,
} from "viem";
import { accountAbi, accountAddress, approve, delivery, type Call, type Deployment, type Transaction } from "../src/account.ts";
import { DAILY, RECOVERY, dailyKey, dailySeed, isSigned, keyHash, networkCheck, newPhrase, recoveryKey, signDigest, type QuantumKey } from "../src/keys.ts";
import { artifact, now } from "./chain.ts";

/**
 * Asks the real X Layer. Its own post-quantum checks answer, on the state it has
 * right now, with the real UNIX and Uniswap contracts. Nothing is sent and
 * nothing is paid: every test is one simulated block on top of the latest one.
 */

const RPC = process.env.XLAYER_SIMULATE_RPC ?? "https://xlayer.drpc.org";
const chain = defineChain({ id: 196, name: "X Layer", nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const client = createPublicClient({ chain, transport: http(RPC, { timeout: 40_000, retryCount: 3, retryDelay: 1_500 }) });

const COURIER: Address = "0x00000000000000000000000000000000c0c0c0c0";
const PAIR_FACTORY: Address = "0x0476D54c5752cd33058Cb57Cd7fbae12E2e14Df6";
const PAIR_HOOK: Address = "0x56e09CE69ab358a09EB5eE2f68A154eC095768cC";
const FIRST_HOOK: Address = "0x7184C5ea3eD6d0DEa53c6f115f3AC34ECB8568cC";
const UNIX_POOL: Hex = "0x98e4bd89cf88767c9ac7e81d1f76672dd804c3bd7f3aaf1371e1a55acaabc611";
const padAbi = parseAbi([
  "struct LaunchParams { string name; string symbol; string metaURI; address quote; address feeRecipient; uint16 buyTaxBps; uint16 sellTaxBps; uint16 holderShareBps; uint16 burnShareBps; bytes path; uint256 minQuote; }",
  "function launch(LaunchParams params) payable returns (address token, bytes32 poolId)",
  "function claimCreatorFees(bytes32 poolId) returns (uint256 amount)",
  "function setFeeRecipient(bytes32 poolId, address to)",
  "function pools(bytes32 poolId) view returns (address token, address creator, address feeRecipient, uint64 launchTime, bool graduated, uint256 creatorAccrued, uint256 wallBudget, uint128 wallLiquidity, int24 wallTickLower, uint256 wallTokenInventory, uint16 taxBps)",
]);

/** What is still to be deployed: our factory, which brings the account and the fallback check with it. */
const factory = getContractAddress({ from: COURIER, nonce: 0n });
const deployment: Deployment = { chainId: 196, factory, implementation: getContractAddress({ from: factory, nonce: 2n }) };
const deploy = { data: artifact("QuantumFactory").bytecode };

const phrase = newPhrase();
const daily = dailyKey(dailySeed(phrase));
const recovery = recoveryKey(phrase);
const keys = { dailyKeyHash: keyHash(daily), recoveryKeyHash: keyHash(recovery) };
const account = accountAddress(deployment, keys);
const deadline = now() + 3_600n;

type Step = Partial<Transaction> & { from?: Address; value?: bigint };
type Result = { status: Hex; returnData: Hex; gasUsed: Hex; logs: { address: Address; topics: [Hex, ...Hex[]]; data: Hex }[]; error?: { message: string; data?: Hex } };

/** One block with these transactions in order, on top of what X Layer holds right now. */
async function simulate(steps: Step[], balances: Record<Address, bigint> = {}): Promise<Result[]> {
  const stateOverrides = Object.fromEntries((Object.entries({ [COURIER]: parseEther("100"), ...balances }) as [Address, bigint][]).map(([who, amount]) => [who, { balance: toHex(amount) }]));
  const calls = steps.map(({ from = COURIER, value = 0n, ...rest }) => ({ from, value: toHex(value), gas: toHex(12_000_000), ...rest }));
  const [block] = await client.request({ method: "eth_simulateV1", params: [{ blockStateCalls: [{ stateOverrides, calls }] }, "latest"] } as never) as { calls: Result[] }[];
  return block.calls;
}

const sign = (key: QuantumKey, calls: Call[], epoch = 0n) => approve(key, { chainId: 196, account, calls, deadline, epoch });
const gas = (result: Result) => Number(result.gasUsed);
/** Why a call failed, as its contract put it. */
const reason = ({ status, returnData, error }: Result) => (status === "0x1" ? "went through" : error?.data ?? returnData);
const ok = (result: Result) => assert.equal(result.status, "0x1", result.error?.message);
let gasPrice = 0n;
const cost = (result: Result) => `${gas(result).toLocaleString("en-US")} gas, ${formatEther(BigInt(result.gasUsed) * gasPrice)} OKB`;

before(async () => { gasPrice = await client.getGasPrice(); });

test("X Layer accepts what both keys sign, and nothing with one bit changed", async (t) => {
  const digest = toHex(crypto.getRandomValues(new Uint8Array(32)));
  for (const key of [daily, recovery]) {
    const publicKey = toHex(key.publicKey);
    const signature = signDigest(key, digest);
    const ask = async (signed: Uint8Array) => (await client.call(networkCheck(key.kind, publicKey, digest, toHex(signed)))).data;
    assert.equal(BigInt((await ask(signature))!), 1n);
    const at = Math.floor(Math.random() * signature.length);
    signature[at] ^= 1 << Math.floor(Math.random() * 8);
    assert.equal(BigInt((await ask(signature))!), 0n);
    assert.ok(!isSigned(key.kind, publicKey, digest, toHex(signature)));
    t.diagnostic(`${key.kind === DAILY ? "ML-DSA-65" : "SLH-DSA-SHA2-128s"}: accepted, and refused with byte ${at} changed`);
  }
});

test("a new account launches a coin with its first signature", async (t) => {
  const launch: Call = {
    target: PAIR_FACTORY, value: parseEther("0.5"),
    data: encodeFunctionData({ abi: padAbi, functionName: "launch", args: [{ name: "Test", symbol: "TEST", metaURI: "", quote: `0x${"00".repeat(20)}`, feeRecipient: account, buyTaxBps: 200, sellTaxBps: 200, holderShareBps: 0, burnShareBps: 0, path: "0x", minQuote: 0n }] }),
  };
  const approval = sign(daily, [launch]);
  const [created, launched, again] = await simulate([
    deploy,
    { ...delivery([launch], approval, account, { factory, keys }), value: parseEther("1") },
    delivery([launch], approval, account),
  ]);
  ok(created);
  ok(launched);
  assert.equal(launched.logs.filter((log) => log.address.toLowerCase() === PAIR_FACTORY.toLowerCase()).length, 1);
  const executed = launched.logs.filter((log) => log.address.toLowerCase() === account.toLowerCase()).map((log) => decodeEventLog({ abi: accountAbi, ...log }));
  assert.equal(executed[0].eventName, "Executed");
  assert.equal(again.status, "0x0"); // the same signature a second time
  assert.ok(reason(again).startsWith(toFunctionSelector("NonceUsed(uint256)")), reason(again));
  t.diagnostic(`deploying everything: ${cost(created)}`);
  t.diagnostic(`creating the account and launching a coin: ${cost(launched)}`);
});

test("the fees of $UNIX move to an account, and its old wallet has no say left", async (t) => {
  const [, , wallet, , , owed] = await client.readContract({ address: FIRST_HOOK, abi: padAbi, functionName: "pools", args: [UNIX_POOL] });
  const claim: Call = { target: FIRST_HOOK, value: 0n, data: encodeFunctionData({ abi: padAbi, functionName: "claimCreatorFees", args: [UNIX_POOL] }) };
  const move = (to: Address): Call => ({ target: FIRST_HOOK, value: 0n, data: encodeFunctionData({ abi: padAbi, functionName: "setFeeRecipient", args: [UNIX_POOL, to] }) });
  const forged = sign(daily, [claim]);
  forged.signature = concatHex([forged.signature.slice(0, -2) as Hex, forged.signature.endsWith("00") ? "0x01" : "0x00"]);
  const taken = sign(daily, [move(COURIER)]);
  const [, moved, byWallet, backToWallet, byForger, byThief, claimed, handedOn] = await simulate([
    deploy,
    { from: wallet, to: FIRST_HOOK, data: move(account).data },
    { from: wallet, to: FIRST_HOOK, data: claim.data },
    { from: wallet, to: FIRST_HOOK, data: move(wallet).data },
    delivery([claim], forged, account, { factory, keys }),
    delivery([move(COURIER)], taken, account, { factory, keys }), // the daily key alone
    delivery([claim], sign(daily, [claim]), account, { factory, keys }),
    delivery([move(COURIER)], sign(recovery, [move(COURIER)]), account),
  ], { [wallet]: parseEther("1") });
  ok(moved);
  assert.deepEqual([byWallet.status, backToWallet.status, byForger.status, byThief.status], ["0x0", "0x0", "0x0", "0x0"]);
  assert.equal(reason(byForger), toFunctionSelector("NotSigned()"));
  assert.equal(reason(byThief), toFunctionSelector("NeedsRecoveryKey()"));
  ok(claimed);
  ok(handedOn); // SLH-DSA, checked by the network
  t.diagnostic(`${formatEther(owed)} OKB of fees claimed with a post-quantum signature: ${cost(claimed)}`);
  t.diagnostic(`fee rights handed on with the recovery key: ${cost(handedOn)}`);
});

test("without X Layer's SLH-DSA check the recovery key still works", async (t) => {
  // The same signature, on an account that lives where the network check is missing: our own contract takes over.
  const digest = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const signature = toHex(signDigest(recovery, digest));
  const verifier = getContractAddress({ from: factory, nonce: 1n });
  const abi = parseAbi(["function verify(bytes publicKey, bytes32 message, bytes signature) view returns (bool)"]);
  const [, checked] = await simulate([deploy, { to: verifier, data: encodeFunctionData({ abi, functionName: "verify", args: [toHex(recovery.publicKey), digest, signature] }) }]);
  assert.equal(checked.returnData, encodeAbiParameters([{ type: "bool" }], [true]));
  assert.ok(isSigned(RECOVERY, toHex(recovery.publicKey), digest, signature));
  t.diagnostic(`the same check as a contract: ${cost(checked)}`);
});
