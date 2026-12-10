#!/usr/bin/env bun
// shipkey-node: the shipkey issuer and gateway on a machine of your own, inside your Tailscale tailnet. README.md.
//
//   shipkey-node init                    make ~/.shipkey-node (config.json, keys.json, node.db)
//   shipkey-node serve                   run it on 127.0.0.1; put it on the tailnet with `tailscale serve`
//   shipkey-node invite                  a one-time link that adds an approver (a passkey, or the shipkey app)
//   shipkey-node status                  what is set up, and which secrets can be read (never their values)
//   shipkey-node usage [days]            calls through the gateway by environment and provider
//   shipkey-node set-1password-token     read a 1Password service account token from stdin into keys.json
//   shipkey-node service                 print a launchd (macOS) or systemd (Linux) unit that keeps it running
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigFile, ensureHome, loadKeys, nodeHome, type NodeConfig, type NodeKeys, saveKeys, writeStarterConfig } from "./config";
import { onePassword, SecretCache } from "./secrets";
import { createInvite, createNode } from "./server";
// @ts-ignore: plain JavaScript, no types
import { qrText } from "./qr.mjs";
import { openDatabase } from "./sqlite";
import { tailnetHost, tailscaleWhois } from "./tailscale";
import { usageSummary } from "./usage";

const SCHEDULE_MS = 15 * 60_000;
const HELP = `shipkey-node: the shipkey issuer and gateway on a machine of your own, inside your Tailscale tailnet.

  shipkey-node init                    make ~/.shipkey-node (config.json, keys.json, node.db)
  shipkey-node serve                   run it on 127.0.0.1; put it on the tailnet with \`tailscale serve\`
  shipkey-node invite                  a one-time link that adds an approver (a passkey, or the shipkey app)
  shipkey-node status                  what is set up, and which secrets can be read (never their values)
  shipkey-node usage [days]            calls through the gateway by environment and provider
  shipkey-node set-1password-token     read a 1Password service account token from stdin into keys.json
  shipkey-node service                 print a launchd (macOS) or systemd (Linux) unit that keeps it running

SHIPKEY_NODE_HOME moves its directory (default ~/.shipkey-node).`;

function paths(home = nodeHome()) {
  return { home, config: join(home, "config.json"), keys: join(home, "keys.json"), db: join(home, "node.db") };
}

function fail(message: string): never {
  console.error(`shipkey-node: ${message}`);
  process.exit(1);
}

async function hostOf(config: NodeConfig): Promise<string> {
  const host = config.host || await tailnetHost();
  if (!host) fail("cannot tell this machine's tailnet name: is Tailscale running? Or set \"host\" in config.json");
  return host;
}

function onePasswordToken(config: NodeConfig, keys: NodeKeys): string | null {
  const source = config.onePassword;
  if (source?.startsWith("env:")) return process.env[source.slice(4)] || null;
  if (source?.startsWith("file:")) {
    try { return readFileSync(source.slice(5), "utf8").trim() || null; } catch { return null; }
  }
  return process.env.OP_SERVICE_ACCOUNT_TOKEN || keys.onePasswordToken || null;
}

async function open() {
  const p = paths();
  if (!existsSync(p.config)) fail(`no ${p.config}; run \`shipkey-node init\` first`);
  const config = new ConfigFile(p.config);
  const keys = await loadKeys(p.keys);
  const token = onePasswordToken(config.get(), keys);
  const secrets = new SecretCache(config.get().secrets ?? {}, { onePassword: token ? onePassword(token) : undefined });
  const db = openDatabase(p.db);
  const host = await hostOf(config.get());
  return { p, config, keys, secrets, db, host };
}

async function init() {
  const p = paths();
  ensureHome(p.home);
  const host = await tailnetHost();
  const wrote = writeStarterConfig(p.config, host ?? undefined);
  await loadKeys(p.keys);
  openDatabase(p.db).sqlite.close();
  console.log(`${wrote ? "Made" : "Kept"} ${p.config}`);
  console.log(`Keys in ${p.keys} (only your user can read it). Database ${p.db}.`);
  console.log(host ? `This machine is ${host} on your tailnet.` : "Tailscale did not say this machine's name: set \"host\" in config.json.");
  console.log(`
Next:
  1. Put your provider keys in a 1Password vault (e.g. "Shipkey"), make a service account that can read only that
     vault, and give its token to the node:  shipkey-node set-1password-token < token.txt
  2. Edit ${p.config}: the manifest, the providers, and where each key is (op://vault/item/field).
  3. Run it:  shipkey-node serve      and put it on your tailnet:  tailscale serve --bg --https=443 http://127.0.0.1:8787
  4. Add yourself as an approver:  shipkey-node invite   (open the link on your phone, or scan it with the shipkey app)`);
}

async function serve() {
  const { config, keys, secrets, db, host } = await open();
  const port = config.get().port ?? 8787;
  await secrets.refresh();
  secrets.start();
  const node = await createNode({ config, keys, db, secrets, host, whois: tailscaleWhois() });
  await node.scheduled().catch((err) => console.error(`node: first scheduled run failed: ${(err as Error).message}`));
  setInterval(() => {
    secrets.setSources(config.get().secrets ?? {});
    node.scheduled().catch((err) => console.error(`node: scheduled run failed: ${(err as Error).message}`));
  }, SCHEDULE_MS);
  Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 255,
    fetch: (request) => node.fetch(request),
    error: (err) => {
      console.error(`node: ${err.stack || err}`);
      return new Response(JSON.stringify({ error: "internal_error" }), { status: 500, headers: { "content-type": "application/json" } });
    }
  });
  const missing = secrets.status().filter((s) => !s.ok).map((s) => s.name);
  console.log(`shipkey-node: listening on http://127.0.0.1:${port} for ${node.origin}`);
  console.log(`  approval page  ${node.origin}/`);
  console.log(`  gateway        ${node.origin}/gateway/<provider>/…`);
  console.log(`  on the tailnet: tailscale serve --bg --https=443 http://127.0.0.1:${port}`);
  if (!(config.get().approvers ?? []).length) console.log("  no approver yet: run `shipkey-node invite`");
  if (missing.length) console.log(`  secrets not readable yet: ${missing.join(", ")}`);
}

async function invite() {
  const { db, host } = await open();
  const { code, expiresAt } = await createInvite(db);
  const link = `https://${host}/node/setup#${code}`;
  console.log(`Scan this with the shipkey app, or open the link on the device that will approve, within 30 minutes:

${qrText(link, { level: "L", ansi: Boolean(process.stdout.isTTY) })}
  ${link}

It adds one approver: a passkey made on that page, or the app's own key. Used once, then it is gone.
(expires ${new Date(expiresAt).toLocaleString()})`);
}

async function status() {
  const { p, config, secrets, host } = await open();
  await secrets.refresh();
  const c = config.get();
  console.log(`node       https://${host}  (${p.home})`);
  console.log(`approvers  ${(c.approvers ?? []).length ? (c.approvers as { name?: string }[]).map((a) => a.name ?? "?").join(", ") : "none (shipkey-node invite)"}`);
  console.log(`push       ${c.pushRelay === null ? "off" : c.pushRelay || "https://push.shipkey.dev"}`);
  for (const s of secrets.status()) console.log(`secret     ${s.ok ? "ok     " : "MISSING"} ${s.name} (${s.source})`);
}

async function usage(days: number) {
  const { db } = await open();
  const rows = usageSummary(db.sqlite, Date.now() - days * 86_400_000);
  if (!rows.length) return console.log(`No calls in the last ${days} day(s).`);
  for (const row of rows) console.log(`${String(row.calls).padStart(7)} calls  ${String(row.errors).padStart(5)} errors  ${String(row.avg_ms ?? "-").padStart(6)} ms  ${row.provider}  ${row.env}`);
}

async function setToken() {
  const p = paths();
  const token = (await new Response(Bun.stdin.stream()).text()).trim();
  if (!/^ops_[A-Za-z0-9_\-+=/.]{20,}$/.test(token)) fail("that does not look like a 1Password service account token (ops_…)");
  const keys = await loadKeys(p.keys);
  saveKeys(p.keys, { ...keys, onePasswordToken: token });
  console.log(`Saved to ${p.keys}. Restart the node to use it.`);
}

function service() {
  const bin = process.execPath.endsWith("bun") ? `${process.execPath} run ${new URL(import.meta.url).pathname}` : process.execPath;
  if (process.platform === "darwin") {
    console.log(`<!-- ~/Library/LaunchAgents/dev.shipkey.node.plist, then: launchctl load ~/Library/LaunchAgents/dev.shipkey.node.plist
     Keep the Mac awake (System Settings > Energy: prevent sleep), or agents stop when it sleeps. -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.shipkey.node</string>
  <key>ProgramArguments</key><array>${bin.split(" ").map((part) => `<string>${part}</string>`).join("")}<string>serve</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>${nodeHome()}/node.log</string>
  <key>StandardOutPath</key><string>${nodeHome()}/node.log</string>
</dict></plist>`);
  } else {
    console.log(`# ~/.config/systemd/user/shipkey-node.service, then: systemctl --user enable --now shipkey-node
#   (and: loginctl enable-linger $USER, so it runs without a login)
[Unit]
Description=shipkey node
After=network-online.target tailscaled.service

[Service]
ExecStart=${bin} serve
Restart=on-failure
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target`);
  }
}

const [command, arg] = process.argv.slice(2);
const commands: Record<string, () => Promise<void> | void> = {
  init, serve, invite, status, service,
  usage: () => usage(Number(arg) > 0 ? Number(arg) : 7),
  "set-1password-token": setToken
};
const run = commands[command ?? ""];
if (!run) {
  console.log(HELP);
  process.exit(command ? 1 : 0);
}
await run();
