import { describe, test, expect } from "bun:test";
import { VasTarget, buildKeyUrl, isLoopbackUrl, vasUrl } from "../../src/targets/vas";

function fakeFetch(calls: { url: string; init?: RequestInit }[], status = 200): typeof fetch {
  return (async (url: any, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response("{}", { status });
  }) as typeof fetch;
}

describe("vas target", () => {
  test("only loopback http URLs count as local", () => {
    expect(isLoopbackUrl("http://127.0.0.1:18111")).toBe(true);
    expect(isLoopbackUrl("http://localhost:18111")).toBe(true);
    expect(isLoopbackUrl("https://stage.sandbank.dev/__keys")).toBe(false);
    expect(isLoopbackUrl("http://10.0.0.5:18111")).toBe(false);
    expect(isLoopbackUrl("not a url")).toBe(false);
  });

  test("defaults to the local key store", () => {
    expect(vasUrl({})).toBe("http://127.0.0.1:18111");
    expect(vasUrl({ SHIPKEY_VAS_URL: "http://127.0.0.1:9000/" })).toBe("http://127.0.0.1:9000");
  });

  test("rejects unsafe service and key names", () => {
    expect(buildKeyUrl("http://127.0.0.1:18111", "workspace", "OPENAI_API_KEY")).toBe(
      "http://127.0.0.1:18111/api/services/workspace/keys/OPENAI_API_KEY",
    );
    expect(() => buildKeyUrl("http://127.0.0.1:18111", "../etc", "A")).toThrow();
    expect(() => buildKeyUrl("http://127.0.0.1:18111", "workspace", "A-B")).toThrow();
  });

  test("writes each secret with the admin token", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const target = new VasTarget({ SHIPKEY_VAS_ADMIN_TOKEN: "t0k" }, fakeFetch(calls));
    const result = await target.sync([{ name: "OPENAI_API_KEY", value: "sk-1" }], "workspace");
    expect(result.success).toEqual(["OPENAI_API_KEY"]);
    expect(calls[0].url).toBe("http://127.0.0.1:18111/api/services/workspace/keys/OPENAI_API_KEY");
    expect(calls[0].init?.method).toBe("PUT");
    expect((calls[0].init?.headers as any).authorization).toBe("Bearer t0k");
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ value: "sk-1" });
  });

  test("never sends a secret to a non-loopback store", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const target = new VasTarget(
      { SHIPKEY_VAS_URL: "https://keys.example.com", SHIPKEY_VAS_ADMIN_TOKEN: "t0k" },
      fakeFetch(calls),
    );
    const result = await target.sync([{ name: "A", value: "v" }], "workspace");
    expect(calls).toHaveLength(0);
    expect(result.failed[0].error).toContain("loopback");
    expect(await target.checkStatus()).toBe("not_installed");
  });

  test("reports HTTP failures per key", async () => {
    const target = new VasTarget({ SHIPKEY_VAS_ADMIN_TOKEN: "t0k" }, fakeFetch([], 401));
    const result = await target.sync([{ name: "A", value: "v" }], "workspace");
    expect(result.failed).toEqual([{ name: "A", error: "HTTP 401" }]);
  });

  test("needs an admin token to be ready", async () => {
    expect(await new VasTarget({}, fakeFetch([])).checkStatus()).toBe("not_authenticated");
    expect(await new VasTarget({ WORKSPACE_KEY_STORE_ADMIN_TOKEN: "x" }, fakeFetch([])).checkStatus()).toBe("ready");
  });
});
