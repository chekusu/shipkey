import { createHash, randomBytes } from "crypto";
import { mkdir, readFile, writeFile, chmod } from "fs/promises";
import { homedir } from "os";
import { dirname, join } from "path";

/**
 * What this machine last sent where.
 *
 * GitHub and Cloudflare never give a secret's value back, so the only way to know that a
 * destination still holds an old value is to remember what was sent. The ledger keeps, per
 * destination secret, when it was synced and a short salted fingerprint of the value: enough
 * to see "the vault has changed since", not enough to recover or confirm a value.
 * It is local (mode 600) and only knows about syncs made from this machine.
 */
export interface LedgerEntry {
  /** 8 hex characters of SHA-256(salt + value). */
  fp: string;
  /** ISO time of the sync. */
  at: string;
  env: string;
}

interface LedgerFile {
  salt: string;
  entries: Record<string, LedgerEntry>;
}

export function defaultLedgerPath(): string {
  return process.env.SHIPKEY_LEDGER || join(homedir(), ".shipkey", "synced.json");
}

export function ledgerKey(project: string, target: string, destination: string, name: string): string {
  return [project, target, destination, name].join("\u0000");
}

export class Ledger {
  private constructor(
    private readonly path: string,
    private data: LedgerFile,
  ) {}

  static async open(path = defaultLedgerPath()): Promise<Ledger> {
    let data: LedgerFile | null = null;
    try {
      const parsed = JSON.parse(await readFile(path, "utf8"));
      if (parsed && typeof parsed.salt === "string" && parsed.entries && typeof parsed.entries === "object") data = parsed;
    } catch {
      // No ledger yet, or one that cannot be read: start a new one. It only ever holds what can be learned again by syncing.
    }
    return new Ledger(path, data ?? { salt: randomBytes(16).toString("hex"), entries: {} });
  }

  fingerprint(value: string): string {
    return createHash("sha256").update(this.data.salt).update("\u0000").update(value).digest("hex").slice(0, 8);
  }

  get(key: string): LedgerEntry | undefined {
    return this.data.entries[key];
  }

  record(key: string, value: string, env: string, now = new Date()): void {
    this.data.entries[key] = { fp: this.fingerprint(value), at: now.toISOString(), env };
  }

  async save(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    await writeFile(this.path, JSON.stringify(this.data, null, 2) + "\n", { mode: 0o600 });
    await chmod(this.path, 0o600).catch(() => {});
  }
}
