// Test helpers: D1 on SQLite (the real migration SQL), an issuer key, and a software passkey.
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { b64urlEncode, concat, sha256, utf8 } from "../src/crypto";
import type { D1Database, D1PreparedStatement, D1Result } from "../src/db";

export function sqliteD1(): D1Database & { sqlite: Database } {
  const sqlite = new Database(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, dir), "utf8"));
  const statement = (sql: string, params: unknown[] = []): D1PreparedStatement & { exec(): D1Result } => {
    const values = () => params.map((value) => (value === undefined ? null : value)) as any[];
    const exec = (): D1Result => {
      const query = sqlite.query(sql);
      if (/\bRETURNING\b/i.test(sql) || /^\s*SELECT/i.test(sql)) {
        const results = query.all(...values()) as Record<string, unknown>[];
        return { results, meta: { changes: results.length } };
      }
      const { changes } = query.run(...values());
      return { results: [], meta: { changes } };
    };
    return {
      bind: (...next: unknown[]) => statement(sql, next),
      first: async <T>() => ((sqlite.query(sql).get(...values()) as T) ?? null),
      all: async <T>() => exec() as unknown as D1Result<T>,
      run: async () => exec(),
      exec
    };
  };
  return {
    sqlite,
    prepare: (sql: string) => statement(sql),
    batch: async <T>(statements: D1PreparedStatement[]) =>
      sqlite.transaction(() => statements.map((item) => (item as ReturnType<typeof statement>).exec()))() as unknown as D1Result<T>[]
  };
}

export async function ed25519Pkcs8(): Promise<{ pem: string; x: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const body = btoa(String.fromCharCode(...der)).replace(/(.{64})/g, "$1\n");
  const pem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
  const x = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  return { pem, x };
}

// r || s (what WebCrypto produces) to the DER that authenticators send.
export function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let out = bytes.subarray(i);
    if (out[0] & 0x80) out = concat(new Uint8Array([0]), out);
    return concat(new Uint8Array([0x02, out.length]), out);
  };
  const body = concat(int(raw.subarray(0, 32)), int(raw.subarray(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

export interface Passkey {
  id: string;
  publicKey: string;
  sign(challenge: string, opts?: { rpId?: string; origin?: string; flags?: number; type?: string; crossOrigin?: boolean }): Promise<any>;
}

// A passkey as a browser would use it: navigator.credentials.get() for `challenge`, JSON-encoded for the server.
export async function passkey(kind: "ES256" | "Ed25519", rpId: string, origin: string): Promise<Passkey> {
  const algorithm = kind === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "Ed25519" };
  const pair = (await crypto.subtle.generateKey(algorithm as any, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const publicKey = b64urlEncode(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  return {
    id,
    publicKey,
    async sign(challenge, opts = {}) {
      const clientDataJSON = utf8(JSON.stringify({ type: opts.type ?? "webauthn.get", challenge, origin: opts.origin ?? origin, crossOrigin: opts.crossOrigin ?? false }));
      const authenticatorData = concat(await sha256(opts.rpId ?? rpId), new Uint8Array([opts.flags ?? 0x05, 0, 0, 0, 1]));
      const signed = concat(authenticatorData, await sha256(clientDataJSON));
      let signature = new Uint8Array(await crypto.subtle.sign(kind === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "Ed25519" }, pair.privateKey, signed));
      if (kind === "ES256") signature = rawToDer(signature);
      return {
        id,
        rawId: id,
        type: "public-key",
        response: {
          clientDataJSON: b64urlEncode(clientDataJSON),
          authenticatorData: b64urlEncode(authenticatorData),
          signature: b64urlEncode(signature)
        }
      };
    }
  };
}
