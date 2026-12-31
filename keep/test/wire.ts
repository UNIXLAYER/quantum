import type { PGlite } from "@electric-sql/pglite";
import { createServer, type AddressInfo, type Socket } from "node:net";

const message = (type: string, body: Buffer) => { const head = Buffer.alloc(5); head.write(type); head.writeInt32BE(body.length + 4, 1); return Buffer.concat([head, body]); };
const numbers = (...values: number[]) => { const out = Buffer.alloc(values.length * 4); values.forEach((value, i) => out.writeInt32BE(value, i * 4)); return out; };
const HELLO = Buffer.concat([
  message("R", numbers(0)), ...Object.entries({ server_version: "17.0", client_encoding: "UTF8", standard_conforming_strings: "on" }).map((pair) => message("S", Buffer.from(`${pair.join("\0")}\0`))),
  message("K", numbers(1, 2)), message("Z", Buffer.from("I")),
]);
const NO_TLS = 80877103; // what a client asks first if it wants TLS, which nobody needs on this computer

/**
 * Postgres' own protocol on a port of this computer, in front of PGlite, for the real driver. PGlite is one session, so
 * whoever has it keeps it until its transaction is over, and a connection that ends takes its transaction along. `ask`
 * waits for its turn as well and sees nothing that is not done yet. `close` cuts every line at once, as if Postgres was
 * gone, and with the same `port` it is back.
 */
export async function wire(pg: PGlite, port = 0) {
  const lines = new Set<Socket>(), ends: Promise<void>[] = [], queue: (() => void)[] = [];
  let holder: unknown = null;
  const take = async (who: unknown) => { while (holder !== null && holder !== who) await new Promise<void>((done) => { queue.push(done); }); holder = who; };
  const free = () => { holder = null; for (const next of queue.splice(0)) next(); };

  const server = createServer((socket) => {
    let waiting = Buffer.alloc(0), greeted = false, turn = Promise.resolve();
    lines.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => {
      lines.delete(socket);
      ends.push(turn = turn.then(async () => { if (holder === socket) { await pg.execProtocolRaw(message("Q", Buffer.from("ROLLBACK\0"))); free(); } }));
    });
    socket.on("data", (chunk) => { turn = turn.then(async () => {
      waiting = Buffer.concat([waiting, chunk]);
      if (!greeted && waiting.length >= 8) {
        const length = waiting.readInt32BE(0), code = waiting.readInt32BE(4);
        if (waiting.length < length) return;
        waiting = waiting.subarray(length);
        if (code === NO_TLS) { socket.write("N"); return; }
        greeted = true;
        socket.write(HELLO);
      }
      while (greeted && waiting.length >= 5 && waiting.length > waiting.readInt32BE(1)) {
        const next = waiting.subarray(0, waiting.readInt32BE(1) + 1);
        waiting = waiting.subarray(next.length);
        if (next[0] === 88) { socket.end(); return; } // it says goodbye
        await take(socket);
        if (socket.destroyed) return; // what comes after a cut line was never said
        const answer = await pg.execProtocolRaw(new Uint8Array(next));
        if (answer.length && !socket.destroyed) socket.write(answer);
        if (answer.at(-6) === 90 && answer.at(-1) === 73) free(); // ready for the next one, and in no transaction
      }
    }); });
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  const at = (server.address() as AddressInfo).port;
  return {
    url: `postgres://keep:test@127.0.0.1:${at}/postgres`, port: at,
    async ask(sql: string) {
      const who = {};
      await take(who);
      try { return (await pg.query<Record<string, any>>(sql)).rows; } finally { free(); }
    },
    async close() {
      const over = new Promise((done) => server.close(done));
      for (const line of lines) line.destroy();
      await over;
      await new Promise((done) => setImmediate(done));
      await Promise.all(ends);
    },
  };
}
