// Puts together what a service needs on a server, and nothing else, in a folder that is ready to be sent there.
//
//   node scripts/pack.mjs courier ../.pack/courier
//   node scripts/pack.mjs perps ../.pack/perps
//
// The perps service shares its rules with the pages of the site and its signatures with this repository, so its files
// come from three places. Secrets are never part of it: they are set where the service runs. CONTRACTS names another
// file with the deployed contracts, to try it on the local copy. The season in that file is the one the perps service runs,
// and COURIER_URL tells it on the server where the courier is.
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const quantum = join(dirname(fileURLToPath(import.meta.url)), ".."), unix = join(quantum, "..");
const [service, folder] = process.argv.slice(2);
const stop = (why) => { console.error(why); process.exit(1); };

const shared = [...["package.json", "package-lock.json", "kit/src", "kit/vendor", "keep/keep.ts"].map((path) => [join(quantum, path), `quantum/${path}`]), [resolve(process.env.CONTRACTS ?? join(quantum, "deployments/196.json")), "quantum/deployments/196.json"]];
const FILES = {
  courier: [...shared, [join(quantum, "courier/src"), "quantum/courier/src"]],
  perps: [
    ...shared, [join(quantum, "courier/src/callers.ts"), "quantum/courier/src/callers.ts"],
    ...["rules.ts", "frames.ts"].map((name) => [join(unix, "web/app/perps", name), `web/app/perps/${name}`]),
    ...readdirSync(join(unix, "perps")).filter((name) => /^(?!.*\.test\.|bots|local).*\.mjs$/.test(name)).map((name) => [join(unix, "perps", name), `perps/${name}`]),
    [join(unix, "perps/package.json"), "perps/package.json"],
  ],
};
const START = { courier: "quantum/courier/src/main.ts", perps: "perps/server.mjs" };
if (!FILES[service] || !folder) stop("Say what and where: node scripts/pack.mjs courier|perps <folder>");
const to = resolve(folder), mark = join(to, ".pack");
if (existsSync(to) && readdirSync(to).length && !existsSync(mark)) stop(`${to} holds something else`);
rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
writeFileSync(mark, `${service}, ${new Date().toISOString()}\n`);
for (const [from, name] of FILES[service]) {
  if (!existsSync(from)) stop(`${from} is missing${/deployments/.test(from) ? ": the contracts are not deployed yet" : ""}`);
  cpSync(from, join(to, name), { recursive: true, filter: (path) => !/\.(sqlite|test\.ts|test\.mjs)|node_modules|\.env/.test(path) });
}
// The service runs as somebody else there, and a file with contracts may come from a private folder.
chmodSync(join(to, "quantum/deployments/196.json"), 0o644);
writeFileSync(join(to, "web-package.json"), JSON.stringify({ type: "module" }));
if (service === "perps") cpSync(join(to, "web-package.json"), join(to, "web/package.json"));
rmSync(join(to, "web-package.json"));
if (service === "perps") {
  const { perps, season } = JSON.parse(readFileSync(join(to, "quantum/deployments/196.json"), "utf8"));
  if (!perps || !season?.block) stop("There is no season in the file with the contracts: npm run season");
  writeFileSync(join(to, "perps/season.json"), JSON.stringify({ rpc: process.env.RPC_URL ?? "https://rpc.xlayer.tech,https://xlayerrpc.okx.com", ledger: perps, block: season.block }, null, 2));
  console.log(`The season is ${perps}, until ${new Date(season.end * 1_000).toISOString()}`);
}
writeFileSync(join(to, "Dockerfile"), readFileSync(join(quantum, "Dockerfile"), "utf8").replaceAll("quantum/courier/src/main.ts", START[service]));
console.log(`${service} is packed in ${to}`);
