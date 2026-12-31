import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import type { FirstKeys } from "../../kit/src/account.ts";
import { callerId, Refusal, type Courier } from "./courier.ts";

/**
 *   GET  /v1/status        contracts, courier wallet, accounts, deliveries
 *   GET  /v1/activity      ?account=0x                        what the courier carried for an account
 *   POST /v1/deliver       { account, keys?, signed, note? }  carry out signed calls now
 *   POST /v1/orders        { account, keys?, signed, note }   keep signed calls until their condition holds
 *   POST /v1/confirm       { account }                        put requested keys in place, once their time has come
 *   POST /v1/session       { account, keys?, until, kind, publicKey, signature }
 *   GET  /v1/orders        Authorization: Bearer <session>    an account's own orders
 */

const MOST = 96_000; // a launch with a long description is the largest thing that comes in
const PER_MINUTE = 240; // requests from one caller

type Options = { origins: string[]; behindProxy?: boolean; extra?: (path: string, body: Record<string, unknown>) => Promise<unknown | undefined> };

const hash = (value: unknown): Hex => {
  if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Refusal("A key hash is missing");
  return value.toLowerCase() as Hex;
};
const firstKeys = (value: unknown): FirstKeys | undefined => {
  if (value === undefined || value === null) return undefined;
  const keys = value as Record<string, unknown>;
  return { dailyKeyHash: hash(keys.dailyKeyHash), recoveryKeyHash: hash(keys.recoveryKeyHash) };
};
const address = (value: unknown): Address => {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) throw new Refusal("The account is missing");
  return getAddress(value);
};
const bytes = (value: unknown): Hex => {
  if (typeof value !== "string" || !/^0x([0-9a-f]{2})+$/i.test(value)) throw new Refusal("The signature is missing");
  return value as Hex;
};

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    if ((size += part.length) > MOST) throw new Refusal("That request is too large");
    parts.push(part);
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* said below */ }
  throw new Refusal("That request could not be read");
}

export function serve(courier: Courier, { origins, behindProxy = false, extra }: Options): Server {
  let minute = 0;
  const seen = new Map<string, number>();
  /** Checking a signature is work, so nobody gets to ask for it without end. */
  const tooMany = (caller: string) => {
    const current = Math.floor(Date.now() / 60_000);
    if (current !== minute) { minute = current; seen.clear(); }
    seen.set(caller, (seen.get(caller) ?? 0) + 1);
    return seen.get(caller)! > PER_MINUTE;
  };
  return createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const origin = request.headers.origin;
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store", vary: "origin" };
    if (origin && origins.includes(origin)) Object.assign(headers, { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "GET, POST", "access-control-max-age": "86400" });
    const answer = (status: number, value: unknown) => { response.writeHead(status, headers); response.end(status === 204 ? undefined : JSON.stringify(value)); };
    try {
      if (request.method === "OPTIONS") return answer(204, null);
      const forwarded = behindProxy ? String(request.headers["cf-connecting-ip"] ?? request.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "";
      const caller = callerId(forwarded || request.socket.remoteAddress || "");
      if (tooMany(caller)) return answer(429, { error: "Too many requests, wait a minute", own: true });
      const { pathname: path, searchParams } = new URL(request.url ?? "/", "http://courier");
      if (request.method === "GET" && path === "/v1/status") return answer(200, await courier.status());
      if (request.method === "GET" && path === "/v1/activity") return answer(200, { activity: courier.activity(address(searchParams.get("account"))) });
      if (request.method === "GET" && path === "/v1/orders") return answer(200, { orders: courier.orders((request.headers.authorization ?? "").replace(/^Bearer /, "")) });
      if (request.method !== "POST") return answer(404, { error: "Nothing here" });

      const input = await body(request);
      const more = await extra?.(path, input);
      if (more !== undefined) return answer(200, more);
      const account = address(input.account), keys = firstKeys(input.keys);
      if (path === "/v1/deliver") return answer(200, { hash: await courier.deliver({ account, keys, signed: input.signed, note: String(input.note ?? ""), caller }) });
      if (path === "/v1/orders") return answer(200, { id: await courier.placeOrder({ account, keys, signed: input.signed, note: String(input.note ?? ""), caller }) });
      if (path === "/v1/confirm") return answer(200, { hash: await courier.confirm(account, caller) });
      if (path === "/v1/session") return answer(200, { session: await courier.openSession({ account, keys, until: Number(input.until), kind: input.kind === 1 ? 1 : 0, publicKey: bytes(input.publicKey), signature: bytes(input.signature) }) });
      return answer(404, { error: "Nothing here" });
    } catch (error) {
      if (error instanceof Refusal) return answer(400, { error: error.message, own: error.own });
      console.error(new Date().toISOString().slice(0, 19), (error as Error)?.message?.split("\n")[0]);
      return answer(502, { error: "X Layer did not answer, try again" });
    }
  });
}

/** Looks after the waiting orders, one round after the other. */
export function watchOrders(courier: Courier, everyMs = 2_000): () => void {
  let on = true;
  (async () => {
    while (on) {
      await courier.tick().catch((error) => console.error(new Date().toISOString().slice(0, 19), "orders:", error?.message?.split("\n")[0]));
      await new Promise((done) => setTimeout(done, everyMs));
    }
  })();
  return () => { on = false; };
}
