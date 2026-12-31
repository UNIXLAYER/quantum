import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import type { FirstKeys, NewKeyProof } from "../../kit/src/account.ts";
import type { KeyKind } from "../../kit/src/keys.ts";
import { callerId, isSecret } from "./callers.ts";
import { Refusal, type Courier, type OrderInput } from "./courier.ts";

/**
 *   GET  /v1/status        contracts, courier wallet, accounts, deliveries
 *   GET  /v1/activity      ?account=0x                                what the courier carried for an account
 *   POST /v1/deliver       { account, keys?, signed, note? }          carry out signed calls now
 *   POST /v1/orders        { account, keys?, orders: [{ signed, note }] }  keep signed calls until their conditions hold, all or none
 *                          { account, keys?, signed, note }           the same for a single one
 *   POST /v1/confirm       { account, by: { key, publicKey, signature } }  put requested keys in place, once their time has come
 *   POST /v1/session       { account, keys?, until, kind, publicKey, signature }
 *   GET  /v1/orders        Authorization: Bearer <session>            an account's own orders
 *
 * Whatever is refused comes back as { error, own, data? }: a sentence to show, whether a wallet of the owner's own could
 * still do it, and what the contract said if the dry run failed.
 */

/** Characters in a request. A launch with a long description is the largest thing people send, a trusted account settles a whole batch. */
const MOST = 96_000;
const MOST_IN: Record<string, number> = { "/v1/deliver": 280_000, "/v1/orders": 640_000 };
/** Requests from one caller. Every order in one counts, because every one has a signature to check. */
const PER_MINUTE = 240;

type Options = {
  origins: string[];
  /** What the Worker in front of the courier says to be let in, as at the market feed. Then it also says who is calling. */
  edgeKey?: string;
  extra?: (path: string, body: Record<string, unknown>) => Promise<unknown | undefined>;
};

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
const kind = (value: unknown): KeyKind => (value === 1 ? 1 : 0);
const proof = (value: unknown): NewKeyProof => {
  const { key, publicKey, signature } = (value ?? {}) as Record<string, unknown>;
  return { key: kind(key), publicKey: bytes(publicKey), signature: bytes(signature) };
};
const order = (value: unknown): OrderInput => {
  const { signed, note } = (value ?? {}) as Record<string, unknown>;
  return { signed, note: String(note ?? "") };
};

async function body(request: IncomingMessage, most: number): Promise<{ input: Record<string, unknown>; length: number }> {
  const parts: Buffer[] = [];
  let length = 0;
  for await (const part of request) {
    if ((length += part.length) > most) throw new Refusal("That request is too large");
    parts.push(part);
  }
  try {
    const input = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (input && typeof input === "object" && !Array.isArray(input)) return { input, length };
  } catch { /* said below */ }
  throw new Refusal("That request could not be read");
}

export function serve(courier: Courier, { origins, edgeKey, extra }: Options): Server {
  let minute = 0;
  const seen = new Map<string, number>();
  /** Checking a signature is work, so nobody gets to ask for it without end. */
  const tooMany = (caller: string, times = 1) => {
    const current = Math.floor(Date.now() / 60_000);
    if (current !== minute) { minute = current; seen.clear(); }
    seen.set(caller, (seen.get(caller) ?? 0) + times);
    return seen.get(caller)! > PER_MINUTE;
  };
  return createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const origin = request.headers.origin;
    const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store", vary: "origin" };
    if (origin && origins.includes(origin)) Object.assign(headers, { "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "GET, POST", "access-control-max-age": "86400" });
    const answer = (status: number, value: unknown) => { response.writeHead(status, headers); response.end(status === 204 ? undefined : JSON.stringify(value)); };
    const busy = () => answer(429, { error: "Too many requests, wait a minute", own: true });
    try {
      const { pathname: path, searchParams } = new URL(request.url ?? "/", "http://courier");
      const viaEdge = edgeKey !== undefined && isSecret(request.headers["x-edge-key"], edgeKey);
      if (edgeKey !== undefined && !viaEdge && !(request.method === "GET" && path === "/v1/status")) return answer(403, { error: "not here" });
      if (request.method === "OPTIONS") return answer(204, null);
      // Anybody can write an address into a header, so it counts only from the Worker. Otherwise it is the one at the other end of the line.
      // The Worker has a header of its own for it, because Cloudflare may write itself into cf-connecting-ip on the way here.
      const caller = callerId((viaEdge && String(request.headers["x-visitor-ip"] ?? "")) || request.socket.remoteAddress || "");
      if (tooMany(caller)) return busy();
      if (request.method === "GET" && path === "/v1/status") return answer(200, await courier.status());
      if (request.method === "GET" && path === "/v1/activity") return answer(200, { activity: courier.activity(address(searchParams.get("account"))) });
      if (request.method === "GET" && path === "/v1/orders") return answer(200, { orders: await courier.orders((request.headers.authorization ?? "").replace(/^Bearer /, "")) });
      if (request.method !== "POST") return answer(404, { error: "Nothing here" });

      const { input, length } = await body(request, MOST_IN[path] ?? MOST);
      const more = await extra?.(path, input);
      if (more !== undefined) return answer(200, more);
      const account = address(input.account), keys = firstKeys(input.keys);
      if (path === "/v1/deliver") {
        if (length > MOST && !courier.trusts(account)) throw new Refusal("That request is too large");
        return answer(200, { hash: await courier.deliver({ account, keys, caller, ...order(input) }) });
      }
      if (path === "/v1/orders" && input.orders === undefined) return answer(200, { id: await courier.placeOrder({ account, keys, caller, ...order(input) }) });
      if (path === "/v1/orders") {
        const orders = Array.isArray(input.orders) ? input.orders.map(order) : [];
        if (orders.length > 1 && tooMany(caller, orders.length - 1)) return busy();
        return answer(200, { ids: await courier.placeOrders({ account, keys, caller, orders }) });
      }
      if (path === "/v1/confirm") return answer(200, { hash: await courier.confirm({ account, by: proof(input.by), caller }) });
      if (path === "/v1/session") return answer(200, { session: await courier.openSession({ account, keys, until: Number(input.until), kind: kind(input.kind), publicKey: bytes(input.publicKey), signature: bytes(input.signature) }) });
      return answer(404, { error: "Nothing here" });
    } catch (error) {
      if (error instanceof Refusal) return answer(400, { error: error.message, own: error.own, data: error.data });
      console.error(new Date().toISOString().slice(0, 19), (error as Error)?.message?.split("\n")[0]);
      return answer(502, { error: "X Layer did not answer, try again" });
    }
  });
}

/** Looks after what is on its way and what waits, one round after the other. */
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
