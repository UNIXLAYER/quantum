// Writes what contracts/test compares the contracts with.
//
//   node scripts/vectors.ts payouts   what 400 made-up positions pay by kit/src/perps.ts, for QuantumPerps.t.sol
//   node scripts/vectors.ts 0x…       a digest signed with a recovery key made for the tests, for Recovery.t.sol
import { writeFileSync } from "node:fs";
import { bytesToHex, type Hex } from "viem";
import { recoveryKey, signDigest } from "../kit/src/keys.ts";
import { payoutOf } from "../kit/src/perps.ts";

const write = (name: string, content: unknown) => writeFileSync(new URL(`../contracts/test/vectors/${name}.json`, import.meta.url), JSON.stringify(content, null, 2) + "\n");

if (process.argv[2] === "payouts") {
  // The same made-up numbers every time.
  let seed = 20_261_231;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const pick = <T>(from: readonly T[]) => from[Math.floor(random() * from.length)];
  const rows = Array.from({ length: 400 }, (_, i) => {
    // The last hundred are in $UNIX, with its small leverage and its large moves.
    if (i >= 300) {
      const order = { long: random() < 0.5, leverage: 2 + Math.floor(random() * 9), ceiling: 2, collateral: BigInt(5_000_000 + Math.floor(random() * 45_000_000)) };
      const entry = BigInt(Math.floor(2_050_000_000 * (0.5 + random() * 4))), exit = BigInt(Math.floor(Number(entry) * (1 + (random() - 0.4) * pick([0.01, 0.1, 0.8]))));
      return { ...order, entry, exit, ...payoutOf(order, entry, exit) };
    }
    const order = { long: random() < 0.5, leverage: 500 + Math.floor(random() * 501), ceiling: pick([2, 3, 5, 10]), collateral: BigInt(5_000_000 + Math.floor(random() * 995_000_000)) };
    const entry = BigInt(Math.floor(pick([8_800_000_000_000, 296_000_000_000, 8_950_000_000]) * (0.8 + random() * 0.4)));
    // From far beyond the ceiling to far beyond the liquidation, and most of it in between.
    const exit = BigInt(Math.floor(Number(entry) * (1 + (random() - 0.4) * pick([0.0005, 0.002, 0.02]))));
    return { ...order, entry, exit, ...payoutOf(order, entry, exit) };
  });
  const column = (name: keyof (typeof rows)[number]) => rows.map((row) => { const value = row[name]; return typeof value === "bigint" ? value.toString() : value; });
  write("payouts", { long: column("long"), leverage: column("leverage"), ceiling: column("ceiling"), collateral: column("collateral"), entry: column("entry"), exit: column("exit"), payout: column("payout"), line: column("line") });
  console.log("lines reached:", [0, 1, 2].map((line) => rows.filter((row) => row.line === line).length).join(", "), "(none, liquidated, ceiling)");
} else {
  const digest = process.argv[2] as Hex;
  if (!/^0x[0-9a-f]{64}$/.test(digest ?? "")) throw new Error("payouts, or which digest?");
  const key = recoveryKey(`${"abandon ".repeat(23)}art`);
  write("recovery", { digest, publicKey: bytesToHex(key.publicKey), signature: bytesToHex(signDigest(key, digest)) });
  console.log(`signed ${digest}`);
}
