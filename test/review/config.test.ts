import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadConfig, loadConfigIfPresent, mergeConfigs, resolveProjectContext, ConfigMissingError } from "../../src/config";
import type { ShipkeyConfig } from "../../src/config";

const dirs: string[] = [];
function project(name: string, config?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "shipkey-config-"));
  dirs.push(root);
  const dir = join(root, name);
  mkdirSync(dir);
  if (config !== undefined) {
    writeFileSync(join(dir, "shipkey.json"), typeof config === "string" ? config : JSON.stringify(config));
  }
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("loadConfig", () => {
  test("a missing file and a broken file are different errors", async () => {
    await expect(loadConfig(project("a"))).rejects.toBeInstanceOf(ConfigMissingError);
    await expect(loadConfig(project("a"))).rejects.toThrow("shipkey scan");
    await expect(loadConfig(project("b", "{ not json"))).rejects.toThrow("not valid JSON");
    expect(await loadConfigIfPresent(project("c"))).toBeNull();
    // A broken file is never read as "no config": a command would go on with defaults and store elsewhere.
    await expect(loadConfigIfPresent(project("d", "{ not json"))).rejects.toThrow("not valid JSON");
  });

  test("rejects a config without project or vault, and malformed sections", async () => {
    await expect(loadConfig(project("a", { vault: "v" }))).rejects.toThrow('"project"');
    await expect(loadConfig(project("b", { project: "p" }))).rejects.toThrow('"vault"');
    await expect(loadConfig(project("c", { project: "p", vault: "v", providers: { X: { fields: "KEY" } } }))).rejects.toThrow(
      "providers.X.fields",
    );
    await expect(loadConfig(project("d", { project: "p", vault: "v", targets: { github: { "o/r": "KEY" } } }))).rejects.toThrow(
      'targets.github["o/r"]',
    );
  });
});

describe("resolveProjectContext", () => {
  test("flag, then shipkey.json, then the directory name and the default vault", async () => {
    const dir = project("dir-name", { project: "pkg-name", vault: "team", backend: "bitwarden" });
    expect(await resolveProjectContext(dir)).toMatchObject({ project: "pkg-name", vault: "team", backend: "bitwarden" });
    expect(await resolveProjectContext(dir, { project: "p", vault: "v" })).toMatchObject({ project: "p", vault: "v" });
    expect(await resolveProjectContext(project("bare"))).toMatchObject({
      config: null,
      project: "bare",
      vault: "shipkey",
      backend: "1password",
    });
  });
});

describe("mergeConfigs", () => {
  const existing: ShipkeyConfig = {
    project: "app",
    vault: "team",
    backend: "bitwarden",
    providers: {
      Custom: { fields: ["FAL_KEY"], guide: "mine" },
      Cloudflare: { fields: ["CLOUDFLARE_API_TOKEN"] },
    },
    targets: { github: { "o/r": { DEPLOY: "op://team/Cloudflare/app-prod/CLOUDFLARE_API_TOKEN" } } },
    rotation: { CLOUDFLARE_API_TOKEN: { rotator: "cloudflare" } },
    notes: "kept",
  };
  const scanned: ShipkeyConfig = {
    project: "other",
    vault: "shipkey",
    providers: {
      "fal.ai": { fields: ["FAL_KEY"] },
      Cloudflare: { fields: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"], permissions: [{ permission: "D1: Edit", source: "wrangler.toml" }] },
      OpenAI: { fields: ["OPENAI_API_KEY"] },
    },
    targets: { github: { "o/r": ["CLOUDFLARE_API_TOKEN"] }, cloudflare: { worker: ["OPENAI_API_KEY"] } },
  };

  test("keeps rotation and keys it does not know", () => {
    const merged = mergeConfigs(existing, scanned);
    expect(merged.rotation).toEqual(existing.rotation);
    expect(merged.notes).toBe("kept");
    expect(merged).toMatchObject({ project: "app", vault: "team", backend: "bitwarden" });
  });

  test("a field the person placed under another provider is not added again under the guessed one", () => {
    const merged = mergeConfigs(existing, scanned);
    expect(merged.providers!.Custom).toEqual({ fields: ["FAL_KEY"], guide: "mine" });
    expect(merged.providers!["fal.ai"]).toBeUndefined();
    expect(merged.providers!.Cloudflare.fields).toEqual(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]);
    expect(merged.providers!.Cloudflare.permissions).toHaveLength(1);
    expect(merged.providers!.OpenAI.fields).toEqual(["OPENAI_API_KEY"]);
  });

  test("a destination written by hand stays as written; new targets are added", () => {
    const merged = mergeConfigs(existing, scanned);
    expect(merged.targets!.github).toEqual(existing.targets!.github);
    expect(merged.targets!.cloudflare).toEqual({ worker: ["OPENAI_API_KEY"] });
  });
});
