import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";

/** Who is asking. The limits go by it, so it must not be up to the caller. */

/** What the limits go by for an address: IPv4 as it is, and of IPv6 the block of one home line, all of which belongs to one caller. */
export function lineOf(ip: string): string {
  const address = ip.trim().toLowerCase().replace(/%.*$/, "").replace(/^::ffff:(?=\d+\.)/, "");
  if (!isIPv6(address)) return address;
  const [front, back] = address.split("::").map((part) => part.split(":").filter(Boolean));
  const groups = back ? [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back] : front;
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":");
}

/** Callers are counted, not kept: only a hash is stored, with a salt that is gone when the courier starts again. */
const salt = randomBytes(16);
export const callerId = (ip: string) => createHash("sha256").update(salt).update(lineOf(ip)).digest("hex").slice(0, 24);

const digest = (text: string) => createHash("sha256").update(text).digest();
/** Compares two secrets in the same time, wherever they differ. */
export const isSecret = (given: unknown, wanted: string) => typeof given === "string" && timingSafeEqual(digest(given), digest(wanted));
