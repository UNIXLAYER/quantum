// Signs one digest with a recovery key made for the tests, for contracts/test/Recovery.t.sol.
//
//   node scripts/vectors.ts 0x…      the digest that the test asks for
import { writeFileSync } from "node:fs";
import { bytesToHex, type Hex } from "viem";
import { recoveryKey, signDigest } from "../kit/src/keys.ts";

const digest = process.argv[2] as Hex;
if (!/^0x[0-9a-f]{64}$/.test(digest ?? "")) throw new Error("Which digest?");
const key = recoveryKey(`${"abandon ".repeat(23)}art`);
const file = new URL("../contracts/test/vectors/recovery.json", import.meta.url);
writeFileSync(file, JSON.stringify({ digest, publicKey: bytesToHex(key.publicKey), signature: bytesToHex(signDigest(key, digest)) }, null, 2) + "\n");
console.log(`signed ${digest}`);
