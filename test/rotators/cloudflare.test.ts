import { describe, test, expect } from "bun:test";
import { CloudflareTokenRotator } from "../../src/rotators/cloudflare";

const ID = "0123456789abcdef0123456789abcdef";

function cf(responses: Record<string, any>, calls: { url: string; auth: string; method: string }[]): typeof fetch {
  return (async (url: any, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, auth: (init?.headers as any).authorization, method: init?.method ?? "GET" });
    const key = Object.keys(responses).find((k) => u.endsWith(k));
    const body = key ? responses[key] : { success: false, errors: [{ code: 404, message: "nope" }] };
    return new Response(JSON.stringify(body), { status: body.success ? 200 : 400 });
  }) as typeof fetch;
}

describe("CloudflareTokenRotator", () => {
  test("verifies the token, then rolls it by id", async () => {
    const calls: any[] = [];
    const r = new CloudflareTokenRotator(cf({
      "/user/tokens/verify": { success: true, result: { id: ID } },
      [`/user/tokens/${ID}/value`]: { success: true, result: "new-token-value-0123456789" },
    }, calls));
    const out = await r.rotate("old-token", {});
    expect(out.value).toBe("new-token-value-0123456789");
    expect(out.revokeOld).toBeUndefined();
    expect(out.note).not.toContain("new-token");
    expect(calls[1]).toMatchObject({ method: "PUT", auth: "Bearer old-token" });
  });

  test("uses the account scope and an admin token when given", async () => {
    const calls: any[] = [];
    const r = new CloudflareTokenRotator(cf({
      "/accounts/acc1/tokens/verify": { success: true, result: { id: ID } },
      [`/accounts/acc1/tokens/${ID}/value`]: { success: true, result: "new-token-value-0123456789" },
    }, calls));
    await r.rotate("old-token", { account_id: "acc1", admin_token: "admin" });
    expect(calls[0].auth).toBe("Bearer old-token");
    expect(calls[1].auth).toBe("Bearer admin");
  });

  test("errors never echo the token id or value", async () => {
    const r = new CloudflareTokenRotator(cf({
      "/user/tokens/verify": { success: true, result: { id: ID } },
    }, []));
    const err = await r.rotate("old-token", {}).catch((e) => e as Error);
    expect(err.message).not.toContain(ID);
    expect(err.message).not.toContain("old-token");
  });
});
