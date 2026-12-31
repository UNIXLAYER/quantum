// Opens a season of Quantum Perps on X Layer: the desk's own quantum account,
// and the contract that works out every position. A season has a start and an end
// that nobody can move. The next one is a new contract.
//
//   npm run season -- --end 2027-01-06T23:59:59+07:00
//       a rehearsal on the state X Layer has right now, nothing is sent
//   npm run season -- --end 2027-01-06T23:59:59+07:00 --desk <folder> --broadcast --account <foundry keystore> --password-file <path>
//
//   --start <time>        when it begins, right away by default
//   --desk <folder>       where the desk's keys are. A folder without them gets new ones: words.txt with its 24 words, to
//                         be written on paper and deleted, and seed.txt for the service that names the prices
//   --contracts <file>    the deployed accounts, deployments/196.json by default. The season is written into it
//   --rpc, --simulate-rpc, --from, --unlocked   as for npm run deploy
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  concatHex, decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, formatEther, getAddress, getContractAddress, hexToBytes, isAddressEqual, parseAbi, toHex, type Address, type Hex,
} from "viem";
import { NETWORK } from "../courier/src/config.ts";
import { accountAbi, accountAddress, approve, delivery, factoryAbi, type Call } from "../kit/src/account.ts";
import { DAILY, dailyKey, dailySeed, keyHash, newPhrase, recoveryKey, type QuantumKey } from "../kit/src/keys.ts";
import { DOLLAR, END_CLOSED, START_BALANCE, closeDigest, joinCall, orderNonce, payoutOf, perpsAbi, positionOf, priceUnit, settleCall, signInstruction, tradingKey, tradingSeed, type Ledger, type PerpsOrder, type PerpsResult } from "../kit/src/perps.ts";
import { asReleased, at, build, checklist, codeOf, here, isBuilt, said, say, sender, simulate, size, sourcesOf, spentOn, stop, type Step } from "./release.ts";

const { values: options } = parseArgs({
  options: {
    start: { type: "string" }, end: { type: "string" }, desk: { type: "string" }, contracts: { type: "string" },
    broadcast: { type: "boolean", default: false }, unlocked: { type: "boolean", default: false }, account: { type: "string" }, "password-file": { type: "string" },
    rpc: { type: "string", default: "https://rpc.xlayer.tech" }, "simulate-rpc": { type: "string", default: "https://xlayer.drpc.org" }, from: { type: "string", default: "0x64900b69E56583C12900F3458525a3fdB6f274D7" },
  },
});
const seconds = (text: string) => { const time = Date.parse(text); if (Number.isNaN(time) || !/(Z|[+-]\d\d:\d\d)$/.test(text)) stop(`${text} is not a time with its zone, like 2027-01-06T23:59:59+07:00`); return BigInt(Math.floor(time / 1000)); };
if (!options.end) stop("Say when the season ends: --end 2027-01-06T23:59:59+07:00");
const end = seconds(options.end!), from = getAddress(options.from);
const file = options.contracts ? resolve(options.contracts) : here("../deployments/196.json");
const chain = at(options.rpc), rehearsal = at(options["simulate-rpc"]);
const points = checklist(), { hold } = points;
const time = (moment: bigint) => `${new Date(Number(moment) * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC`;

const [ledgerBuilt, factoryBuilt] = build("QuantumPerps", "QuantumFactory");
const { files: sources, commit, committed } = sourcesOf([ledgerBuilt]);

// ------------------------------------------------------------------ before

say(`\nBefore (${options.rpc})`);
const [chainId, balance, nonce, gasPrice, block] = await Promise.all([chain.getChainId(), chain.getBalance({ address: from }), chain.getTransactionCount({ address: from }), chain.getGasPrice(), chain.getBlock()]);
const start = options.start ? seconds(options.start) : block.timestamp;
hold(`This is X Layer, chain ${chainId}`, chainId === NETWORK.chainId);
hold(`The season runs from ${time(start)} to ${time(end)}`, end > start && end > block.timestamp && end - start <= 92n * 86_400n);
hold(`Built with solc ${ledgerBuilt.metadata.compiler.version}, optimizer 10,000 runs through IR, for ${ledgerBuilt.metadata.settings.evmVersion}`, asReleased([ledgerBuilt]));
hold(`Its ${sources.length} source files are committed as they are (${commit.slice(0, 7)})`, committed);

const known = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { factory: Address; implementation: Address; perps?: Address } & Record<string, unknown> : null;
if (!known && options.broadcast) stop(`There is no ${file}. The accounts come first: npm run deploy`);
if (known) hold("No season is running", !known.perps || (await chain.readContract({ address: known.perps, abi: perpsAbi, functionName: "END" })) <= block.timestamp);
/** Before the accounts are deployed the rehearsal brings its own. */
const factory = known ? getAddress(known.factory) : getContractAddress({ from, nonce: BigInt(nonce) });
const accounts = { chainId: NETWORK.chainId, factory, implementation: known ? getAddress(known.implementation) : getContractAddress({ from: factory, nonce: 2n }) };
if (known) hold(`Quantum accounts are at ${factory}`, isBuilt(await codeOf(chain, factory), factoryBuilt, [accounts.implementation]));

// ------------------------------------------------------------------ the desk

type Person = { daily: QuantumKey; keys: { dailyKeyHash: Hex; recoveryKeyHash: Hex }; account: Address };
const person = (phrase: string): Person => {
  const daily = dailyKey(dailySeed(phrase)), keys = { dailyKeyHash: keyHash(daily), recoveryKeyHash: keyHash(recoveryKey(phrase)) };
  return { daily, keys, account: accountAddress(accounts, keys) };
};
const folder = options.desk && resolve(options.desk), desks = folder && join(folder, "desk.json");
const kept = desks && existsSync(desks) ? JSON.parse(readFileSync(desks, "utf8")) as { account: Address; keys: Person["keys"] } : null;
const deskPhrase = kept ? null : newPhrase();
/** One that exists is used again as it is. Its words are on paper by now, so the seed alone has to fit. */
const desk: Person = kept ? { daily: dailyKey(hexToBytes(`0x${readFileSync(join(folder!, "seed.txt"), "utf8").trim()}`)), keys: kept.keys, account: accountAddress(accounts, kept.keys) } : person(deskPhrase!);
if (kept) hold(`The desk is ${desk.account}, and its seed belongs to it`, isAddressEqual(desk.account, kept.account) && keyHash(desk.daily) === desk.keys.dailyKeyHash);
const deskExists = kept ? (await chain.readContract({ address: factory, abi: factoryAbi, functionName: "numberOf", args: [desk.account] }).catch(() => 0n)) > 0n : false;
if (deskExists) hold("The desk's daily key is the one in charge of its account", (await chain.readContract({ address: desk.account, abi: accountAbi, functionName: "dailyKeyHash" })) === desk.keys.dailyKeyHash);

// ------------------------------------------------------------------ rehearsal

const createDesk: Step = { to: factory, data: encodeFunctionData({ abi: factoryAbi, functionName: "create", args: [desk.keys.dailyKeyHash, desk.keys.recoveryKeyHash] }) };
const openedFrom = (begin: bigint) => concatHex([ledgerBuilt.bytecode.object, encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }], [factory, desk.account, begin, end])]);
const before: Step[] = [...(known ? [] : [{ data: factoryBuilt.bytecode.object }]), ...(deskExists ? [] : [createDesk])];
const ledger: Ledger = { chainId: NETWORK.chainId, address: getContractAddress({ from, nonce: BigInt(nonce + before.length) }) };

say(`\nRehearsal on the state X Layer has right now (${options["simulate-rpc"]})`);
const stranger: Address = "0x00000000000000000000000000000000c0c0c0c0";
// The rehearsal trades in the first minute of the season, whenever that is.
const now = (start > block.timestamp ? start : block.timestamp) + 120n;
const trader = person(newPhrase()), trading = tradingKey(tradingSeed(trader.daily, ledger));
const by = (who: Person, call: Call, epoch = 0n, isNew = false): Step => ({ from: stranger, ...delivery([call], approve(who.daily, { chainId: NETWORK.chainId, account: who.account, calls: [call], deadline: now + 600n, epoch }), who.account, isNew ? { factory, keys: who.keys } : undefined) });
const deskEpoch = deskExists ? await chain.readContract({ address: desk.account, abi: accountAbi, functionName: "epochOf", args: [DAILY] }) : 0n;

const signedAt = now * 1_000n - 20_000n, entry = 88_000n * priceUnit("BTC"), exit = 88_044n * priceUnit("BTC");
const order: PerpsOrder = { account: trader.account, market: "BTC", long: true, leverage: 1_000, ceiling: 10, collateral: 100n * DOLLAR, limit: 0n, signedAt, nonce: orderNonce() };
const position = positionOf(order, ledger), closedAt = signedAt + 9_000n;
const result: PerpsResult = {
  order, orderKey: 0, orderSignature: signInstruction(trading, position), openedAt: signedAt + 400n, entry, endedAt: closedAt + 400n, exit, end: END_CLOSED,
  close: { signedAt: closedAt, key: 0, signature: signInstruction(trading, closeDigest(position, closedAt, ledger)) },
};
const [first, second] = await simulate(rehearsal, from, [
  { time: now - 30n, steps: [...before, { data: openedFrom(start) }, by(trader, joinCall(ledger, toHex(trading.publicKey), null), 0n, true), { from: stranger, to: ledger.address, data: joinCall(ledger, toHex(trading.publicKey), null).data }] },
  { time: now, steps: [
    by(desk, settleCall(ledger, [{ ...result, order: { ...order, collateral: 101n * DOLLAR } }]), deskEpoch), by(trader, settleCall(ledger, [result])),
    by(desk, settleCall(ledger, [result]), deskEpoch), { to: ledger.address, data: encodeFunctionData({ abi: perpsAbi, functionName: "entrantOf", args: [trader.account] }) },
  ] },
], stranger);
const [opened, joined, ordinary] = first.slice(before.length), [bent, notDesk, settled, row] = second;
const why = (refused: typeof bent) => { try { const { errorName, args } = decodeErrorResult({ abi: perpsAbi, data: said(refused) }); return [errorName, ...(args ?? [])].join(" "); } catch { return ""; } };
hold(`The season opens${deskExists ? "" : ", and the desk has its account"}`, first.slice(0, before.length + 1).every(({ status }) => status === "0x1"));
hold("A new quantum account joins with a signature that X Layer checks", joined.status === "0x1");
hold("An ordinary wallet cannot join", ordinary.status === "0x0" && why(ordinary).startsWith("NotPostQuantum"));
hold("The desk settles a position that the trader signed", settled.status === "0x1");
hold("It cannot change the order, and nobody else can settle", why(bent) === "Refused 0 order not signed" && why(notDesk) === "NotTheDesk");
const traderNow = row.status === "0x1" ? decodeFunctionResult({ abi: perpsAbi, functionName: "entrantOf", data: row.returnData }) : null;
const net = payoutOf(order, entry, exit).payout - order.collateral;
hold("The balance afterwards is what the prices give, to the last digit", traderNow?.net === net && traderNow.balance === START_BALANCE + net);

const cost = (used: bigint) => `${used.toLocaleString("en-US")} gas, ${formatEther(used * gasPrice)} OKB`, gas = first.slice(0, before.length + 1).reduce((sum, { gasUsed }) => sum + BigInt(gasUsed), 0n);
hold(`The wallet ${from} can pay for it, it holds ${formatEther(balance)} OKB`, balance > gas * gasPrice * 3n);
say(`\n  The season${deskExists ? "" : " and the desk's account"}${known ? "" : ", with the accounts it needs"}   ${cost(gas)}`);
say(`  Creating an account and joining   ${cost(BigInt(joined.gasUsed))}`);
say(`  Settling one position             ${cost(BigInt(settled.gasUsed))}`);
say(`  The contract has ${size(ledgerBuilt).toLocaleString("en-US")} bytes`);

if (!options.broadcast) { say(points.wrong ? `\nRehearsal: ${points.missed}` : `\nRehearsal: everything holds. Nothing was sent${known ? "" : ". The accounts are not deployed yet, so it brought its own"}`); process.exit(points.wrong ? 1 : 0); }
if (points.wrong) stop(points.missed);
if (!folder) stop("Say where the desk's keys are kept: --desk <folder>");

// ------------------------------------------------------------------ for real

const send = sender({ rpc: options.rpc, from, unlocked: options.unlocked, account: options.account, password: options["password-file"] });
if (!kept) {
  // On disk before anything is sent: a desk whose key got lost could never settle.
  mkdirSync(folder!, { recursive: true, mode: 0o700 });
  const write = (name: string, text: string) => { writeFileSync(join(folder!, name), text, { mode: 0o600, flag: "wx" }); chmodSync(join(folder!, name), 0o600); };
  write("words.txt", `${deskPhrase}\n`);
  write("seed.txt", `${Buffer.from(dailySeed(deskPhrase!)).toString("hex")}\n`);
  write("desk.json", `${JSON.stringify({ account: desk.account, keys: desk.keys }, null, 2)}\n`);
}
say("\nOpening the season");
const sentDesk = deskExists ? null : send("Desk", { to: factory, data: createDesk.data });
const begin = options.start ? start : (await chain.getBlock()).timestamp;
const sentLedger = send("Season", { data: openedFrom(begin) });
const address = getAddress(sentLedger.contractAddress!);

say("\nRead back from X Layer");
const code = await codeOf(chain, address);
hold("Its code is the one built here, with these accounts, this desk and these times", isBuilt(code, ledgerBuilt, [factory, desk.account, begin, end]));
const numberOfDesk = await chain.readContract({ address: factory, abi: parseAbi(["function numberOf(address) view returns (uint256)"]), functionName: "numberOf", args: [desk.account] });
hold(`The desk ${desk.account} is a quantum account`, numberOfDesk > 0n);

const sent = [sentDesk, sentLedger].filter((one) => one !== null);
writeFileSync(file, `${JSON.stringify({
  ...known, perps: address, desk: desk.account,
  season: { start: Number(begin), end: Number(end), block: Number(BigInt(sentLedger.blockNumber)), transactions: { ...(sentDesk && { desk: sentDesk.transactionHash }), season: sentLedger.transactionHash }, commit },
}, null, 2)}\n`);
say(`\nPaid ${formatEther(spentOn(sent))} OKB. Written to ${file}`);
if (!kept) say(`The desk's 24 words are in ${join(folder!, "words.txt")}. Write them on paper, then delete that file`);
say(points.wrong ? `${points.missed}: do not use this season` : "Next: the service gets the seed, and the site the new address");
process.exit(points.wrong ? 1 : 0);
