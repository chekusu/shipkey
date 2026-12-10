// The node's files, in one directory ($SHIPKEY_NODE_HOME, default ~/.shipkey-node):
//
//   config.json   what you edit: the manifest, the providers, where each secret comes from, the approvers
//   keys.json     made on first start, readable by the node's user only: the signing key, the seal root key and,
//                 if you put it there, the 1Password service account token
//   node.db       grants, devices, waiting requests, usage (SQLite)
//
// config.json holds no secret: provider keys and values are named by their source (secrets.ts).
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseApprovers } from "../../issuer/src/webauthn";
import { checkSources, type SecretSources } from "./secrets";

export interface NodeConfig {
  host?: string;                       // the node's tailnet name, e.g. keys.example.ts.net; default: asked from tailscale
  port?: number;                       // where it listens on 127.0.0.1; default 8787
  name?: string;                       // what the approval page and the app call it
  manifest: unknown;                   // the issuer's GRANT_MANIFEST
  providers?: unknown;                 // the gateway's PROVIDERS
  secrets?: SecretSources;             // NAME -> source, for provider keys (OPENAI_API_KEY) and values (<SERVICE>__<KEY>)
  onePassword?: string;                // where the service account token is: "env:NAME", "file:/path"; default env:OP_SERVICE_ACCOUNT_TOKEN, then keys.json
  approvers?: unknown[];               // as APPROVERS; `shipkey-node invite` adds one with a passkey or the app
  pushRelay?: string | null;           // default https://push.shipkey.dev; null: no pushes (the app reads its inbox when opened)
  issuer?: Record<string, unknown>;    // any other issuer setting (README of packages/issuer), e.g. CI_RULES, WAG_ISSUERS
  gateway?: Record<string, unknown>;   // any other gateway setting, e.g. POOLS
}

export interface NodeKeys {
  grantSigningKey: string;             // Ed25519, PKCS#8 PEM
  sealRootKey: string;
  onePasswordToken?: string;
}

export const DEFAULT_PUSH_RELAY = "https://push.shipkey.dev";

export function nodeHome(): string {
  return process.env.SHIPKEY_NODE_HOME || join(homedir(), ".shipkey-node");
}

export function ensureHome(home: string): void {
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
}

export const STARTER_CONFIG: NodeConfig = {
  name: "My shipkey node",
  manifest: { tokenHours: 12, renewDays: 7, gateway: { providers: ["openai", "anthropic"] } },
  providers: { openai: true, anthropic: true },
  secrets: {
    OPENAI_API_KEY: "op://Shipkey/OpenAI/credential",
    ANTHROPIC_API_KEY: "op://Shipkey/Anthropic/credential"
  },
  approvers: []
};

function writePrivate(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function validate(raw: unknown): NodeConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config.json: not an object");
  const config = raw as NodeConfig;
  if (config.manifest === undefined) throw new Error("config.json: no manifest");
  if (config.port !== undefined && !(Number.isInteger(config.port) && config.port > 0 && config.port < 65536)) throw new Error("config.json: port is not a port");
  if (config.host !== undefined && !/^[a-z0-9.-]+$/i.test(String(config.host))) throw new Error("config.json: host is not a host name");
  if (config.pushRelay !== undefined && config.pushRelay !== null && !/^https:\/\/[^\s"<>]+$/.test(config.pushRelay)) throw new Error("config.json: pushRelay is not an https URL");
  if (config.onePassword !== undefined && !/^(env:[A-Za-z_][A-Za-z0-9_]*|file:.+)$/.test(String(config.onePassword))) throw new Error('config.json: onePassword is "env:NAME" or "file:/path"');
  parseApprovers(config.approvers ?? []);
  config.secrets = checkSources(config.secrets);
  return config;
}

// config.json, read again whenever it changes on disk, so an edit (or an approver added) needs no restart. A file
// that does not parse keeps the last good one in use and says so.
export class ConfigFile {
  private cached: { mtimeMs: number; config: NodeConfig } | null = null;
  constructor(readonly path: string) {}

  get(): NodeConfig {
    const mtimeMs = statSync(this.path).mtimeMs;
    if (this.cached && this.cached.mtimeMs === mtimeMs) return this.cached.config;
    try {
      const config = validate(JSON.parse(readFileSync(this.path, "utf8")));
      this.cached = { mtimeMs, config };
    } catch (err) {
      if (!this.cached) throw err;
      console.error(`node: ${(err as Error).message}; keeping the last good configuration`);
      this.cached.mtimeMs = mtimeMs;
    }
    return this.cached.config;
  }

  // Changes the file on disk (and the copy in use): read, change, write atomically.
  update(change: (raw: Record<string, unknown>) => void): NodeConfig {
    const raw = JSON.parse(readFileSync(this.path, "utf8"));
    change(raw);
    const config = validate(raw);
    writePrivate(this.path, `${JSON.stringify(raw, null, 2)}\n`);
    this.cached = { mtimeMs: statSync(this.path).mtimeMs, config };
    return config;
  }
}

export function writeStarterConfig(path: string, host?: string): boolean {
  if (existsSync(path)) return false;
  writePrivate(path, `${JSON.stringify({ ...(host ? { host } : {}), ...STARTER_CONFIG }, null, 2)}\n`);
  return true;
}

async function newSigningKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const body = Buffer.from(der).toString("base64").replace(/(.{64})/g, "$1\n").trim();
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

// keys.json: made once, kept with mode 0600. Losing it means a new signing key (every grant is asked for again) and
// new seal keys (data sealed with the old ones stays closed).
export async function loadKeys(path: string): Promise<NodeKeys> {
  if (existsSync(path)) {
    const mode = statSync(path).mode & 0o077;
    if (mode) console.error(`node: ${path} is readable by other users; run chmod 600 on it`);
    const keys = JSON.parse(readFileSync(path, "utf8")) as NodeKeys;
    if (!keys.grantSigningKey || !keys.sealRootKey) throw new Error(`${path}: missing grantSigningKey or sealRootKey`);
    return keys;
  }
  const keys: NodeKeys = {
    grantSigningKey: await newSigningKey(),
    sealRootKey: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
  };
  writePrivate(path, `${JSON.stringify(keys, null, 2)}\n`);
  return keys;
}

export function saveKeys(path: string, keys: NodeKeys): void {
  writePrivate(path, `${JSON.stringify(keys, null, 2)}\n`);
}
