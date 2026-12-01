import type { SyncTarget, SyncResult, TargetStatus } from "./types";

/**
 * vas: a workspace key store that serves keys to local processes and injects them
 * into outbound API calls (its /v1/gateway). shipkey writes into it through the
 * store's admin API: PUT /api/services/<service>/keys/<KEY>.
 *
 * The admin token is a local credential, so the store must be on this machine:
 * a non-loopback URL is refused, which keeps the token and the values off the network.
 */
export const DEFAULT_VAS_URL = "http://127.0.0.1:18111";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function vasUrl(env: Record<string, string | undefined> = process.env): string {
  return (env.SHIPKEY_VAS_URL || env.WORKSPACE_KEY_STORE_URL || DEFAULT_VAS_URL).replace(/\/+$/, "");
}

export function vasAdminToken(env: Record<string, string | undefined> = process.env): string {
  return env.SHIPKEY_VAS_ADMIN_TOKEN || env.WORKSPACE_KEY_STORE_ADMIN_TOKEN || "";
}

export function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function buildKeyUrl(base: string, service: string, key: string): string {
  if (!SEGMENT.test(service)) throw new Error(`Invalid vas service name: ${service}`);
  if (!KEY_NAME.test(key)) throw new Error(`Invalid vas key name: ${key}`);
  return `${base}/api/services/${encodeURIComponent(service)}/keys/${encodeURIComponent(key)}`;
}

export class VasTarget implements SyncTarget {
  readonly name = "vas (workspace key store)";

  constructor(
    private readonly env: Record<string, string | undefined> = process.env,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async checkStatus(): Promise<TargetStatus> {
    const base = vasUrl(this.env);
    if (!isLoopbackUrl(base)) return "not_installed";
    try {
      const res = await this.fetchImpl(`${base}/healthz`, { redirect: "error" });
      if (!res.ok) return "not_installed";
    } catch {
      return "not_installed";
    }
    return vasAdminToken(this.env) ? "ready" : "not_authenticated";
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkStatus()) === "ready";
  }

  installHint(): string {
    const base = vasUrl(this.env);
    if (!isLoopbackUrl(base)) {
      return `vas URL ${base} is not on this machine. shipkey only writes to a local key store (http://127.0.0.1).`;
    }
    return (
      `vas key store not reachable at ${base}, or no admin token.\n` +
      "  Run shipkey on the machine that hosts vas, and set SHIPKEY_VAS_ADMIN_TOKEN\n" +
      "  (or WORKSPACE_KEY_STORE_ADMIN_TOKEN) from the store's env file."
    );
  }

  async sync(secrets: { name: string; value: string }[], service: string): Promise<SyncResult> {
    const result: SyncResult = { success: [], failed: [] };
    const base = vasUrl(this.env);
    if (!isLoopbackUrl(base)) {
      for (const s of secrets) result.failed.push({ name: s.name, error: "vas URL is not loopback" });
      return result;
    }
    const token = vasAdminToken(this.env);
    for (const secret of secrets) {
      try {
        const res = await this.fetchImpl(buildKeyUrl(base, service, secret.name), {
          method: "PUT",
          // A redirect could carry the value off this machine; never follow one.
          redirect: "error",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ value: secret.value }),
        });
        if (res.ok) result.success.push(secret.name);
        else result.failed.push({ name: secret.name, error: `HTTP ${res.status}` });
      } catch (err) {
        result.failed.push({ name: secret.name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return result;
  }
}
