// Credentials minted for a grant at the provider, expiring with it: a Cloudflare API token with the manifest's
// policies (plus S3 credentials for R2 derived from it), and a Tailscale auth key with the manifest's tags.
// The issuer holds only the keys that mint them (Worker secrets), never the minted values after answering.

import type { CloudflarePolicy } from "./manifest";

export interface CloudflareIssuer {
  api: string;              // https://api.cloudflare.com/client/v4
  accountId: string;
  token: string;            // an account API token with "API Tokens Write"
}

export interface TailscaleIssuer {
  api: string;              // https://api.tailscale.com
  clientId: string;         // OAuth client with the auth_keys scope, owning the manifest's tags
  clientSecret: string;
}

type Fetch = typeof fetch;

async function cloudflareCall(f: Fetch, cf: CloudflareIssuer, method: string, path: string, body?: unknown): Promise<any> {
  const res = await f(`${cf.api}${path}`, {
    method,
    headers: { authorization: `Bearer ${cf.token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000)
  });
  // Redirects are never followed (requests carry credentials). Workers have no "error" redirect mode without a flag.
  if (res.status >= 300 && res.status < 400) throw new Error(`Cloudflare ${method} answered a redirect (HTTP ${res.status})`);
  let data: any = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || data?.success === false) {
    const message = (data?.errors ?? []).map((item: any) => item?.message).filter(Boolean).join("; ");
    // Ids are left out of errors (they end up in logs).
    throw new Error(`Cloudflare ${method} ${path.replace(/[a-f0-9]{32}/g, "…")} failed: HTTP ${res.status}${message ? ` ${message}` : ""}`);
  }
  return data?.result;
}

// An account API token with the manifest's policies (permission groups by name), expiring at expiresAt. A name
// Cloudflare does not know is left out and reported, so one renamed group does not stop every grant.
export async function mintCloudflareToken(args: {
  cf: CloudflareIssuer; name: string;
  policies: (CloudflarePolicy | (Omit<CloudflarePolicy, "scope"> & { scope: "custom" | "worker"; resources?: Record<string, unknown>; workers?: string[] }))[];
  expiresAt: number; fetchImpl?: Fetch;
}): Promise<{ id: string; value: string; missing: string[] }> {
  const { cf, name, policies, expiresAt } = args;
  const f = args.fetchImpl ?? fetch;
  const groups: { id: string; name: string }[] = await cloudflareCall(f, cf, "GET", `/accounts/${cf.accountId}/tokens/permission_groups`);
  const byName = new Map((groups ?? []).map((group) => [group.name, group.id]));
  const missing: string[] = [];
  const account = `com.cloudflare.api.account.${cf.accountId}`;
  const built = policies.map((policy) => ({
    effect: "allow",
    permission_groups: policy.permissions.filter((p) => byName.has(p) || (missing.push(p), false)).map((p) => ({ id: byName.get(p) })),
    resources: policy.scope === "custom" && "resources" in policy && policy.resources
      ? policy.resources
      // Single Workers, by id (script tag), nested under the account: a Worker key at the top level is not accepted.
      : policy.scope === "worker" && "workers" in policy && policy.workers?.length
      ? { [account]: Object.fromEntries(policy.workers.map((id) => [`com.cloudflare.edge.worker.script.${id}`, "*"])) }
      : policy.scope === "zones"
      ? { [account]: { "com.cloudflare.api.account.zone.*": "*" } }
      : policy.scope === "r2-bucket"
        ? { [`com.cloudflare.edge.r2.bucket.${cf.accountId}_default_${policy.bucket}`]: "*" }
        : { [account]: "*" }
  })).filter((policy) => policy.permission_groups.length);
  if (!built.length) throw new Error(`Cloudflare knows none of the manifest's permissions: ${missing.join(", ")}`);
  const result = await cloudflareCall(f, cf, "POST", `/accounts/${cf.accountId}/tokens`, {
    name,
    policies: built,
    expires_on: new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, "Z")
  });
  if (!result?.id || !result?.value) throw new Error("Cloudflare returned no token");
  return { id: result.id, value: result.value, missing };
}

// Deletes a minted token. One Cloudflare no longer has counts as deleted.
export async function deleteCloudflareToken(args: { cf: CloudflareIssuer; tokenId: string; fetchImpl?: Fetch }): Promise<void> {
  try {
    await cloudflareCall(args.fetchImpl ?? fetch, args.cf, "DELETE", `/accounts/${args.cf.accountId}/tokens/${args.tokenId}`);
  } catch (err) {
    if (!/HTTP 404/.test((err as Error).message)) throw err;
  }
}

// The account's API tokens, as {id, name, issued_on}: for finding ones this issuer minted and has no record of.
export async function listCloudflareTokens(args: { cf: CloudflareIssuer; fetchImpl?: Fetch; maxPages?: number }): Promise<{ id: string; name: string; issuedOn: number | null }[]> {
  const out: { id: string; name: string; issuedOn: number | null }[] = [];
  for (let page = 1; page <= (args.maxPages ?? 20); page++) {
    const items: any[] = (await cloudflareCall(args.fetchImpl ?? fetch, args.cf, "GET", `/accounts/${args.cf.accountId}/tokens?per_page=50&page=${page}`)) ?? [];
    for (const item of items) {
      if (typeof item?.id !== "string") continue;
      const issued = Date.parse(String(item.issued_on ?? ""));
      out.push({ id: item.id, name: String(item.name ?? ""), issuedOn: Number.isFinite(issued) ? issued : null });
    }
    if (items.length < 50) break;
  }
  return out;
}

// Bucket-scoped tokens work only through R2's S3 API: the S3 credentials of a token are its id and the SHA-256 (hex)
// of its value.
export async function r2Credentials(accountId: string, token: { id: string; value: string }, buckets: string[]) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token.value)));
  return {
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    buckets,
    accessKeyId: token.id,
    secretAccessKey: [...digest].map((b) => b.toString(16).padStart(2, "0")).join("")
  };
}

// A Tailscale auth key: reusable within the grant (a container may start several nodes), ephemeral (nodes go away
// with the container), pre-approved and tagged, so the tailnet policy for those tags decides what they reach.
async function tailscaleAccess(f: Fetch, ts: TailscaleIssuer): Promise<string> {
  const tokenRes = await f(`${ts.api}/api/v2/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: ts.clientId, client_secret: ts.clientSecret, grant_type: "client_credentials" }).toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000)
  });
  const tokenData: any = await tokenRes.json().catch(() => null);
  if (!tokenRes.ok || !tokenData?.access_token) throw new Error(`Tailscale OAuth failed: HTTP ${tokenRes.status}`);
  return tokenData.access_token;
}

// Note: deleting an auth key stops new enrolments only. Nodes already enrolled with it stay until they go offline
// (they are ephemeral) or are removed in Tailscale; see the README, "Tailscale".
export async function deleteTailscaleKey(args: { ts: TailscaleIssuer; keyId: string; fetchImpl?: Fetch }): Promise<void> {
  const f = args.fetchImpl ?? fetch;
  const access = await tailscaleAccess(f, args.ts);
  const res = await f(`${args.ts.api}/api/v2/tailnet/-/keys/${encodeURIComponent(args.keyId)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${access}` },
    redirect: "manual",
    signal: AbortSignal.timeout(20_000)
  });
  if (!res.ok && res.status !== 404) throw new Error(`Tailscale key delete failed: HTTP ${res.status}`);
}

export async function mintTailscaleKey(args: {
  ts: TailscaleIssuer; tags: string[]; expiresAt: number; description: string; now: number; fetchImpl?: Fetch;
}): Promise<{ id: string; value: string }> {
  const { ts, tags, expiresAt, description, now } = args;
  const f = args.fetchImpl ?? fetch;
  const access = await tailscaleAccess(f, ts);
  const keyRes = await f(`${ts.api}/api/v2/tailnet/-/keys`, {
    method: "POST",
    headers: { authorization: `Bearer ${access}`, "content-type": "application/json" },
    body: JSON.stringify({
      capabilities: { devices: { create: { reusable: true, ephemeral: true, preauthorized: true, tags } } },
      expirySeconds: Math.max(300, Math.floor((expiresAt - now) / 1000)),
      description: description.replace(/[^A-Za-z0-9-]/g, "-").slice(0, 50)
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000)
  });
  const key: any = await keyRes.json().catch(() => null);
  if (!keyRes.ok || !key?.key) throw new Error(`Tailscale key create failed: HTTP ${keyRes.status}`);
  return { id: key.id, value: key.key };
}
