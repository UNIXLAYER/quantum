import { readFileSync } from "node:fs";
import type { Hex } from "viem";

/** A compiled contract, straight from `forge build`. */
export function artifact(name: string): { bytecode: Hex; code: Hex } {
  const file = new URL(`../../contracts/out/${name}.sol/${name}.json`, import.meta.url);
  const { bytecode, deployedBytecode } = JSON.parse(readFileSync(file, "utf8"));
  return { bytecode: bytecode.object, code: deployedBytecode.object };
}

export const now = () => BigInt(Math.floor(Date.now() / 1000));
