// Runs a command against a real shipkey-node: started here on a free port, with a fresh database and a one-time setup
// code, and gone afterwards. The command finds it in SHIPKEY_NODE_URL, SHIPKEY_NODE_HOST and SHIPKEY_NODE_CODE.
//
//   bun apps/android/scripts/with-node.ts ./gradlew :kit:test      (from apps/android: bun scripts/with-node.ts …)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigFile, loadKeys } from "../../../packages/node/src/config";
import { SecretCache } from "../../../packages/node/src/secrets";
import { createInvite, createNode } from "../../../packages/node/src/server";
import { openDatabase } from "../../../packages/node/src/sqlite";

const host = "keys.example.ts.net";
const dir = mkdtempSync(join(tmpdir(), "shipkey-android-"));
writeFileSync(join(dir, "config.json"), JSON.stringify({
  host, name: "Test node", pushRelay: null, approvers: [], providers: { openai: true }, secrets: {},
  manifest: { tokenHours: 12, renewDays: 7, gateway: { providers: ["openai"] },
    profiles: { media: { tokenHours: 2, renewDays: 1, gateway: { providers: ["openai"] } } } }
}));
const config = new ConfigFile(join(dir, "config.json"));
const db = openDatabase(join(dir, "node.db"));
const node = await createNode({ config, keys: await loadKeys(join(dir, "keys.json")), db, secrets: new SecretCache({}), host, whois: async () => null });
await node.scheduled();
// Tailscale would end the TLS and keep the name: here the address is put back before the node sees the request.
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch: (request) => { const url = new URL(request.url); return node.fetch(new Request(`https://${host}${url.pathname}${url.search}`, request)); }
});
const { code } = await createInvite(db);
const command = Bun.spawn(process.argv.slice(2), {
  stdio: ["inherit", "inherit", "inherit"],
  env: { ...process.env, SHIPKEY_NODE_URL: `http://127.0.0.1:${server.port}`, SHIPKEY_NODE_HOST: host, SHIPKEY_NODE_CODE: code }
});
const status = await command.exited;
server.stop(true);
db.sqlite.close();
rmSync(dir, { recursive: true, force: true });
process.exit(status);
