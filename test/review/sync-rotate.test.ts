import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { MockBackend } from "../helpers/mock-backend";
import { readDestinationSecrets, syncTarget } from "../../src/commands/sync";
import { rotateField } from "../../src/commands/rotate";
import { configuredSecretRefs } from "../../src/config";
import type { ShipkeyConfig } from "../../src/config";
import { GitHubTarget } from "../../src/targets/github";

const config: ShipkeyConfig = {
  project: "app",
  vault: "v",
  providers: { Cloudflare: { fields: ["CLOUDFLARE_API_TOKEN"] } },
  targets: { github: { "o/r": ["CLOUDFLARE_API_TOKEN"] } },
  rotation: { CLOUDFLARE_API_TOKEN: { rotator: "cloudflare" } },
};
const ref = { vault: "v", provider: "Cloudflare", project: "app", env: "prod", field: "CLOUDFLARE_API_TOKEN" };

describe("readDestinationSecrets", () => {
  test("{ NAME: FIELD } gives the destination another name for a configured field", async () => {
    const backend = new MockBackend();
    await backend.write({ ref, value: "tok" });
    const { secrets, failed } = await readDestinationSecrets(
      { CF_TOKEN: "CLOUDFLARE_API_TOKEN", CLOUDFLARE_API_TOKEN: "anything-else" },
      configuredSecretRefs(config),
      backend,
    );
    expect(failed).toEqual([]);
    expect(secrets).toEqual([
      { name: "CF_TOKEN", value: "tok" },
      { name: "CLOUDFLARE_API_TOKEN", value: "tok" },
    ]);
  });

  test("an op:// reference in a list, or with a backend that has none, is a named failure", async () => {
    const backend = new MockBackend();
    const refs = configuredSecretRefs(config);
    const inList = await readDestinationSecrets(["op://v/i/s/F"], refs, backend);
    expect(inList.secrets).toEqual([]);
    expect(inList.failed[0].error).toContain("a list takes field names");
    const noRaw = await readDestinationSecrets({ NAME: "op://v/i/s/F" }, refs, backend);
    expect(noRaw.failed[0].error).toContain("1Password backend");
  });
});

describe("syncTarget", () => {
  const base = { name: "t", isAvailable: async () => true, installHint: (s?: string) => `hint:${s}` };

  test("a target that throws fails its secrets instead of ending the run", async () => {
    const backend = new MockBackend();
    await backend.write({ ref, value: "tok" });
    const failed = await syncTarget(
      { ...base, checkStatus: async () => "ready" as const, sync: async () => { throw new Error("boom"); } },
      { dest: ["CLOUDFLARE_API_TOKEN"] },
      configuredSecretRefs(config),
      backend,
    );
    expect(failed).toBe(1);
  });

  test("a target that is not ready counts every secret it would have set", async () => {
    const failed = await syncTarget(
      { ...base, checkStatus: async () => "not_authenticated" as const, sync: async () => ({ success: [], failed: [] }) },
      { a: ["X", "Y"], b: { Z: "X" } },
      new Map(),
      new MockBackend(),
    );
    expect(failed).toBe(3);
  });
});

describe("GitHub target", () => {
  test("the value is not among gh's arguments", () => {
    const args = new GitHubTarget().buildCommand("NAME", "o/r");
    expect(args).toEqual(["gh", "secret", "set", "NAME", "--repo", "o/r"]);
  });
});

describe("rotate keeps the new value somewhere at every step", () => {
  let recoveryDir: string;
  afterEach(() => rmSync(recoveryDir, { recursive: true, force: true }));

  async function run(over: Partial<Parameters<typeof rotateField>[3]> = {}, write?: MockBackend["write"]) {
    recoveryDir = mkdtempSync(join(tmpdir(), "shipkey-recovery-"));
    const backend = new MockBackend();
    await backend.write({ ref, value: "old" });
    const lines: string[] = [];
    const seenAtWrite: string[][] = [];
    const realWrite = backend.write.bind(backend);
    backend.write = async (entry) => {
      seenAtWrite.push(readdirSync(recoveryDir));
      return (write ?? realWrite)(entry);
    };
    const code = await rotateField(config, "CLOUDFLARE_API_TOKEN", "prod", {
      backend,
      rotator: { name: "fake", async rotate() { return { value: "brand-new", note: "rolled" }; } },
      syncAll: async () => 0,
      log: (l) => lines.push(l),
      recoveryDir,
      ...over,
    });
    return { code, backend, lines, seenAtWrite };
  }

  test("the recovery file exists before the backend is written and is gone once it took the value", async () => {
    const { code, backend, seenAtWrite } = await run();
    expect(code).toBe(0);
    expect(seenAtWrite[0]).toHaveLength(1);
    expect(readdirSync(recoveryDir)).toEqual([]);
    expect(await backend.read(ref)).toBe("brand-new");
  });

  test("when the backend refuses three times the file stays, mode 600, and is named", async () => {
    const { code, lines } = await run({}, async () => { throw new Error("op failed: … brand-new"); });
    expect(code).toBe(1);
    const [file] = readdirSync(recoveryDir);
    expect(readFileSync(join(recoveryDir, file), "utf8")).toBe("brand-new");
    expect(statSync(join(recoveryDir, file)).mode & 0o777).toBe(0o600);
    expect(lines.join("\n")).toContain(join(recoveryDir, file));
    expect(lines.join("\n")).not.toContain("brand-new");
  });

  test("a revoke that fails is reported: the new value is in use, the old one still valid", async () => {
    const { code, lines, backend } = await run({
      rotator: {
        name: "fake",
        async rotate() { return { value: "brand-new", note: "rolled", revokeOld: async () => { throw new Error("HTTP 500"); } }; },
      },
    });
    expect(code).toBe(1);
    expect(await backend.read(ref)).toBe("brand-new");
    expect(lines.join("\n")).toContain("could not be revoked");
  });

  test("a sync that throws is a failed sync, not a crash; the old value is not revoked", async () => {
    let revoked = false;
    const { code } = await run({
      rotator: { name: "fake", async rotate() { return { value: "brand-new", note: "x", revokeOld: async () => { revoked = true; } }; } },
      syncAll: async () => { throw new Error("gh missing"); },
    });
    expect(code).toBe(1);
    expect(revoked).toBe(false);
  });
});
