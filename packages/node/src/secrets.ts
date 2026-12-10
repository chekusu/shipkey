// Where the node's secrets come from: provider keys for the gateway, and the values grants read.
//
// The configuration names a source for each, never a value:
//   "op://<vault>/<item>/[<section>/]<field>"   1Password, through a service account (OP_SERVICE_ACCOUNT_TOKEN)
//   "env:<NAME>"                                 an environment variable of the node's process
//   "file:<path>"                                a file (its contents, trimmed), e.g. one only the node's user can read
//
// Values are read when the node starts and again every few minutes, and are held in the process's memory only: never
// written to disk, never logged. A value whose source cannot be read keeps its last reading for a limited time
// (default 15 minutes) and is then dropped, so the gateway answers 503 key_not_configured for it rather than use a key
// that may have been rotated or withdrawn.
//
// 1Password is read with its JavaScript SDK when it is installed (@1password/sdk), else with the `op` CLI.
import { readFileSync } from "node:fs";

export type SecretSources = Record<string, string>;

export interface OnePassword {
  resolve(references: string[]): Promise<Record<string, { value?: string; error?: string }>>;
}

interface Held { value: string; readAt: number }

const NAME = /^[A-Z][A-Z0-9_]*$/;
const REFERENCE = /^op:\/\/[^\s]+$/;

export function checkSources(sources: unknown): SecretSources {
  if (sources === undefined || sources === null) return {};
  if (typeof sources !== "object" || Array.isArray(sources)) throw new Error("secrets: must be an object of NAME -> source");
  const out: SecretSources = {};
  for (const [name, source] of Object.entries(sources as Record<string, unknown>)) {
    if (!NAME.test(name)) throw new Error(`secrets: "${name}" is not an UPPER_CASE name`);
    if (typeof source !== "string" || !(REFERENCE.test(source) || /^env:[A-Za-z_][A-Za-z0-9_]*$/.test(source) || /^file:.+/.test(source))) {
      throw new Error(`secrets.${name}: a source is "op://…", "env:NAME" or "file:/path"; a value itself does not belong in the configuration`);
    }
    out[name] = source;
  }
  return out;
}

export class SecretCache {
  private held = new Map<string, Held>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshing: Promise<void> | null = null;

  constructor(
    private sources: SecretSources,
    private readonly opts: {
      onePassword?: () => Promise<OnePassword>;
      env?: Record<string, string | undefined>;
      readFile?: (path: string) => string;
      staleMs?: number;
      now?: () => number;
    } = {}
  ) {}

  setSources(sources: SecretSources): void {
    this.sources = sources;
    for (const name of [...this.held.keys()]) if (!(name in sources)) this.held.delete(name);
  }

  // The values that may be used now: read within the staleness limit.
  snapshot(): Record<string, string> {
    const now = (this.opts.now ?? Date.now)();
    const limit = this.opts.staleMs ?? 15 * 60_000;
    const out: Record<string, string> = {};
    for (const [name, held] of this.held) if (now - held.readAt <= limit) out[name] = held.value;
    return out;
  }

  // Which names have a usable value, and which do not (for `shipkey-node status`): never a value.
  status(): { name: string; source: string; ok: boolean }[] {
    const ready = this.snapshot();
    return Object.entries(this.sources).map(([name, source]) => ({ name, source: source.startsWith("op://") ? "1password" : source.split(":")[0], ok: name in ready }));
  }

  refresh(): Promise<void> {
    if (!this.refreshing) this.refreshing = this.read().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  start(everyMs = 5 * 60_000): void {
    this.stop();
    this.timer = setInterval(() => void this.refresh(), everyMs);
    (this.timer as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async read(): Promise<void> {
    const now = (this.opts.now ?? Date.now)();
    const env = this.opts.env ?? process.env;
    const readFile = this.opts.readFile ?? ((path: string) => readFileSync(path, "utf8"));
    const references: [string, string][] = [];
    for (const [name, source] of Object.entries(this.sources)) {
      if (source.startsWith("op://")) { references.push([name, source]); continue; }
      try {
        const value = source.startsWith("env:") ? env[source.slice(4)] : readFile(source.slice(5)).trim();
        if (value) this.held.set(name, { value, readAt: now });
        else console.error(`node: secret ${name}: ${source.split(":")[0]} source is empty`);
      } catch (err) {
        console.error(`node: secret ${name}: ${source.split(":")[0]} source unreadable (${(err as NodeJS.ErrnoException).code ?? "error"})`);
      }
    }
    if (!references.length) return;
    if (!this.opts.onePassword) {
      console.error(`node: ${references.length} secret(s) name 1Password, but no 1Password service account is set up`);
      return;
    }
    try {
      const answers = await (await this.opts.onePassword()).resolve([...new Set(references.map(([, ref]) => ref))]);
      for (const [name, ref] of references) {
        const answer = answers[ref];
        if (answer?.value) this.held.set(name, { value: answer.value, readAt: now });
        else console.error(`node: secret ${name}: 1Password: ${answer?.error ?? "no answer"}`);
      }
    } catch (err) {
      console.error(`node: 1Password unreadable: ${(err as Error).message.slice(0, 200)}`);
    }
  }
}

// 1Password through its SDK, or the `op` CLI when the SDK is not installed (a compiled binary, say).
export function onePassword(token: string): () => Promise<OnePassword> {
  let client: Promise<OnePassword> | null = null;
  return () => {
    client ??= (async (): Promise<OnePassword> => {
      try {
        const sdk: any = await import("@1password/sdk");
        const op = await sdk.createClient({ auth: token, integrationName: "shipkey-node", integrationVersion: "v0.1.0" });
        return {
          async resolve(references) {
            const { individualResponses } = await op.secrets.resolveAll(references);
            const out: Record<string, { value?: string; error?: string }> = {};
            for (const ref of references) {
              const answer = individualResponses[ref];
              out[ref] = answer?.content ? { value: answer.content.secret } : { error: answer?.error?.type ?? "no answer" };
            }
            return out;
          }
        };
      } catch {
        return opCli(token);
      }
    })();
    return client;
  };
}

function opCli(token: string): OnePassword {
  return {
    async resolve(references) {
      const out: Record<string, { value?: string; error?: string }> = {};
      for (const ref of references) {
        try {
          const child = Bun.spawn(["op", "read", "--no-newline", ref], {
            env: { PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", HOME: process.env.HOME ?? "", OP_SERVICE_ACCOUNT_TOKEN: token },
            stdout: "pipe", stderr: "pipe"
          });
          const [value, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
          out[ref] = code === 0 && value ? { value } : { error: err.trim().split("\n").pop()?.slice(0, 160) || `op exited ${code}` };
        } catch {
          out[ref] = { error: "neither @1password/sdk nor the op CLI is installed" };
        }
      }
      return out;
    }
  };
}
