import type { Rotator, RotationResult } from "./types";

const API = "https://api.cloudflare.com/client/v4";

interface CfResponse<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

/**
 * Rolls a Cloudflare API token in place: same id, same permissions, new value.
 * The token identifies itself through /tokens/verify, and rolling needs
 * "API Tokens Write" on that token (or a separate admin token in options.admin_token).
 * Cloudflare invalidates the old value at once, so there is no revokeOld step.
 */
export class CloudflareTokenRotator implements Rotator {
  readonly name = "Cloudflare API token";

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  private async call<T>(method: string, path: string, token: string): Promise<T> {
    const res = await this.fetchImpl(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: method === "PUT" ? "{}" : undefined,
    });
    const data = (await res.json()) as CfResponse<T>;
    if (!res.ok || !data.success) {
      const msg = data.errors?.map((e) => `${e.code} ${e.message}`).join("; ") || `HTTP ${res.status}`;
      throw new Error(`Cloudflare ${method} ${path.replace(/[0-9a-f]{32}/g, "<id>")}: ${msg}`);
    }
    return data.result;
  }

  async rotate(current: string, options: Record<string, string>): Promise<RotationResult> {
    const account = options.account_id;
    const scope = account ? `/accounts/${encodeURIComponent(account)}/tokens` : "/user/tokens";
    const { id } = await this.call<{ id: string }>("GET", `${scope}/verify`, current);
    const admin = options.admin_token || current;
    const value = await this.call<string>("PUT", `${scope}/${encodeURIComponent(id)}/value`, admin);
    if (typeof value !== "string" || value.length < 20) throw new Error("Cloudflare returned no new token value");
    return { value, note: `${account ? "account" : "user"} token ${id.slice(0, 8)}… rolled` };
  }
}
