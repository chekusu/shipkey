import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, statSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { startServer, isAllowedOrigin } from "../../src/commands/setup";
import { MockBackend } from "../helpers/mock-backend";

let dir: string;
let server: ReturnType<typeof startServer>;
let backend: MockBackend;
let base: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "shipkey-setup-"));
  writeFileSync(
    join(dir, "shipkey.json"),
    JSON.stringify({ project: "app", vault: "v", providers: { OpenAI: { fields: ["OPENAI_API_KEY"] } } }),
  );
  backend = new MockBackend();
  server = startServer(join(dir, "shipkey.json"), "prod", dir, backend, undefined, "https://shipkey.dev");
  base = `http://127.0.0.1:${server.port}`;
});
afterEach(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

function store(headers: Record<string, string>, fields: Record<string, unknown> = { OPENAI_API_KEY: "sk-1" }) {
  return fetch(`${base}/api/store`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ provider: "OpenAI", fields }),
  });
}

describe("who may call the setup API", () => {
  test("isAllowedOrigin: the wizard's site and this machine, nothing else", () => {
    expect(isAllowedOrigin("https://shipkey.dev", "https://shipkey.dev")).toBe(true);
    expect(isAllowedOrigin("http://localhost:5173", "https://shipkey.dev")).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:8080", "https://shipkey.dev")).toBe(true);
    expect(isAllowedOrigin("https://evil.example", "https://shipkey.dev")).toBe(false);
    expect(isAllowedOrigin("https://shipkey.dev.evil.example", "https://shipkey.dev")).toBe(false);
    expect(isAllowedOrigin("http://localhost.evil.example", "https://shipkey.dev")).toBe(false);
    expect(isAllowedOrigin("null", "https://shipkey.dev")).toBe(false);
  });

  test("listens on this machine only", () => {
    expect(server.hostname).toBe("127.0.0.1");
  });

  test("another site's page cannot store a key, and gets no CORS permission", async () => {
    const res = await store({ Origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(backend.calls.filter((c) => c.method === "write")).toEqual([]);
    expect(existsSync(join(dir, ".env.production.local"))).toBe(false);

    const preflight = await fetch(`${base}/api/store`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("the wizard's site may, and is named in the CORS answer instead of *", async () => {
    const preflight = await fetch(`${base}/api/store`, {
      method: "OPTIONS",
      headers: { Origin: "https://shipkey.dev", "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("https://shipkey.dev");

    const res = await store({ Origin: "https://shipkey.dev" });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://shipkey.dev");
    expect((await res.json()).success).toBe(true);
  });

  test("a request under a foreign host name (DNS rebinding) is refused", async () => {
    const res = await fetch(`${base}/api/config`, { headers: { Host: `evil.example:${server.port}` } });
    expect(res.status).toBe(403);
  });
});

describe("/api/store", () => {
  test("only takes the fields shipkey.json lists for the provider", async () => {
    const res = await store({}, { OPENAI_API_KEY: "sk-1", INJECTED: "x" });
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.results.find((r: any) => r.field === "INJECTED").status).toBe("error");
    expect(backend.calls.filter((c) => c.method === "write").map((c) => c.args[0].ref.field)).toEqual(["OPENAI_API_KEY"]);
  });

  test("the env file it writes is readable by its owner only", async () => {
    await store({});
    expect(statSync(join(dir, ".env.production.local")).mode & 0o777).toBe(0o600);
  });

  test("a store that failed is not shown as stored afterwards", async () => {
    await (await fetch(`${base}/api/status`)).json(); // fill the status cache
    backend.write = async () => { throw new Error("vault locked"); };
    const res = await store({});
    expect((await res.json()).success).toBe(false);
    const status = await (await fetch(`${base}/api/status`)).json();
    expect(status.field_status.OpenAI.OPENAI_API_KEY).toBe("missing");
  });

  test("a body that is not the expected shape is a 400, not a crash", async () => {
    const res = await fetch(`${base}/api/store`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(res.status).toBe(400);
  });
});
