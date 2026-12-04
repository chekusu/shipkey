import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { scanWrangler, stripJsonc } from "../../src/scanner/parsers/wrangler";
import { scanWorkflows } from "../../src/scanner/parsers/workflow";
import { scanProject } from "../../src/scanner/project";
import { detectEnvFile } from "../../src/env-writer";

let dir: string;
function files(map: Record<string, string>) {
  dir = mkdtempSync(join(tmpdir(), "shipkey-scan-"));
  for (const [name, content] of Object.entries(map)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const JSONC = `{
  // the worker
  "name": "my-worker", /* inline */
  "routes": [{ "pattern": "example.com/*", "zone_name": "example.com" }],
  "vars": { "URL": "https://example.com//path" },
  "kv_namespaces": [{ "binding": "KV", "id": "x" },],
}
`;

describe("wrangler.jsonc", () => {
  test("comment stripping leaves strings alone and drops trailing commas", () => {
    const parsed = JSON.parse(stripJsonc(JSONC));
    expect(parsed.routes[0].pattern).toBe("example.com/*");
    expect(parsed.vars.URL).toBe("https://example.com//path");
  });

  test("a config with a route pattern and a URL is found", async () => {
    const result = await scanWrangler(files({ "wrangler.jsonc": JSONC }));
    expect(result).toEqual({ projects: ["my-worker"], file: "wrangler.jsonc", bindings: ["kv_namespaces", "routes"] });
  });

  test("a project with wrangler.jsonc gets .dev.vars files like one with wrangler.toml", async () => {
    files({ "wrangler.jsonc": JSONC });
    expect(await detectEnvFile(dir, "dev")).toBe(".dev.vars");
    expect(await detectEnvFile(dir, "prod")).toBe(".dev.vars.production");
  });

  test("toml tables with one bracket or a dotted name count as bindings", async () => {
    const result = await scanWrangler(
      files({ "wrangler.toml": 'name = "w"\n\n[ai]\nbinding = "AI"\n\n[[durable_objects.bindings]]\nname = "DO"\n\n[[r2_buckets]]\nbinding = "B"\n' }),
    );
    expect(result.bindings.sort()).toEqual(["ai", "durable_objects", "r2_buckets"]);
  });
});

describe("workflows", () => {
  test("GITHUB_TOKEN is not a secret to store or sync; expressions with several secrets are read", async () => {
    const result = await scanWorkflows(
      files({
        ".github/workflows/ci.yml":
          "env:\n  A: ${{ secrets.GITHUB_TOKEN }}\n  B: ${{ secrets.NPM_TOKEN }}\n  C: ${{ secrets.DEPLOY_KEY || secrets.FALLBACK_KEY }}\n",
      }),
    );
    expect(result.secrets.sort()).toEqual(["DEPLOY_KEY", "FALLBACK_KEY", "NPM_TOKEN"]);
  });
});

describe("project name", () => {
  test("a scoped package name loses its scope: the name is a segment of op:// paths", async () => {
    const { config } = await scanProject(files({ "package.json": '{"name":"@acme/web-app"}', ".env": "OPENAI_API_KEY=x\n" }));
    expect(config.project).toBe("web-app");
  });
});
