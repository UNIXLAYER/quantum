/**
 * courier.unixlayer.fun and perps.unixlayer.fun: the public doors of the courier
 * and of the perps service. A door says who is calling, keeps one caller from
 * taking everything, and hides where the service runs. The services let nobody
 * else in. Nothing is stored or changed here: whatever is signed stays as it is.
 */
const HEADERS = { "strict-transport-security": "max-age=31536000; includeSubDomains", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; frame-ancestors 'none'" };

/** One home line owns a whole IPv6 block, so the block counts as one visitor. */
const visitorOf = (ip) => (ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip);

export default {
  async fetch(request, env) {
    const url = new URL(request.url), origin = request.headers.get("origin");
    const target = { [env.COURIER_HOST]: env.COURIER, [env.PERPS_HOST]: env.PERPS }[url.hostname];
    // Pages of ours have to be able to read a refusal too, so it carries the same permission as an answer.
    const refuse = (status, error, retry) => Response.json({ error, own: true }, { status, headers: { ...HEADERS, "cache-control": "no-store", vary: "origin", ...(retry ? { "retry-after": String(retry) } : {}), ...(origin && env.ORIGINS.split(",").includes(origin) ? { "access-control-allow-origin": origin } : {}) } });
    if (!target) return refuse(404, "Nothing here");
    if (!["GET", "POST", "OPTIONS"].includes(request.method)) return refuse(405, "Nothing here");
    const ip = request.headers.get("cf-connecting-ip") ?? "local";
    const limiter = request.method === "POST" ? env.WRITES : env.READS;
    if (limiter && !(await limiter.limit({ key: visitorOf(ip) })).success) return refuse(429, "Too many requests, wait a minute", 60);

    // The most either service reads is a set of signed orders.
    if (Number(request.headers.get("content-length") ?? 0) > 700_000) return refuse(413, "That request is too large");
    const body = request.method === "POST" ? await request.arrayBuffer() : undefined;
    if (body && body.byteLength > 700_000) return refuse(413, "That request is too large");

    const headers = new Headers({ "x-edge-key": env.EDGE_KEY ?? "", "x-visitor-ip": ip });
    for (const name of ["accept", "authorization", "content-type", "origin"]) if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    // A stream stays open for as long as somebody listens. Everything else is answered soon or not at all.
    const live = url.pathname === "/v1/stream";
    let response;
    try {
      response = await fetch(target + url.pathname + url.search, { method: request.method, headers, body, redirect: "manual", ...(live ? {} : { signal: AbortSignal.timeout(60_000) }) });
    } catch { return refuse(503, "Restarting, try again in a moment", 5); }
    // The hosting platform answers with a page of its own while nothing runs there.
    if (response.headers.get("x-railway-fallback")) return refuse(503, "Restarting, try again in a moment", 5);

    const passed = new Headers(HEADERS);
    for (const name of ["content-type", "cache-control", "vary", "retry-after", "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers", "access-control-max-age", "access-control-expose-headers"]) if (response.headers.has(name)) passed.set(name, response.headers.get(name));
    return new Response(response.body, { status: response.status, headers: passed });
  },
};
