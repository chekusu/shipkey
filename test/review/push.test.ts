import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { scan } from "../../src/scanner";
import { collectPushEntries, envOfFile } from "../../src/commands/push";

let dir: string;
function files(map: Record<string, string>) {
  dir = mkdtempSync(join(tmpdir(), "shipkey-push-"));
  for (const [name, content] of Object.entries(map)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe("envOfFile", () => {
  test("names the environment a file belongs to", () => {
    expect(envOfFile(".env")).toBeNull();
    expect(envOfFile(".env.local")).toBeNull();
    expect(envOfFile("apps/api/.dev.vars")).toBeNull();
    expect(envOfFile(".env.production.local")).toBe("prod");
    expect(envOfFile(".env.production")).toBe("prod");
    expect(envOfFile(".env.development.local")).toBe("dev");
    expect(envOfFile(".dev.vars.production")).toBe("prod");
    expect(envOfFile(".env.staging")).toBe("staging");
  });
});

describe("collectPushEntries", () => {
  test("push -e dev does not store what the production file holds, and the other way round", async () => {
    const result = await scan(
      files({
        ".env.development.local": "API_KEY=dev-value\n",
        ".env.production.local": "API_KEY=prod-value\n",
      }),
    );
    expect(collectPushEntries(result, "dev", null).entries.map((e) => e.value)).toEqual(["dev-value"]);
    expect(collectPushEntries(result, "prod", null).entries.map((e) => e.value)).toEqual(["prod-value"]);
    expect(collectPushEntries(result, "staging", null).entries).toEqual([]);
  });

  test("a file named for the environment wins over a general one, whatever the order", async () => {
    const result = await scan(files({ ".dev.vars": "TOKEN=dev\nONLY_GENERAL=g\n", ".dev.vars.production": "TOKEN=prod\n" }));
    const prod = collectPushEntries(result, "prod", null);
    expect(Object.fromEntries(prod.entries.map((e) => [e.key, e.value]))).toEqual({ TOKEN: "prod", ONLY_GENERAL: "g" });
    expect(prod.warnings).toEqual([]);
    expect(collectPushEntries(result, "dev", null).entries.find((e) => e.key === "TOKEN")!.value).toBe("dev");
  });

  test("warns when two files of equal standing disagree", async () => {
    const result = await scan(files({ "apps/a/.env": "SHARED=one\n", "apps/b/.env": "SHARED=two\n" }));
    const { entries, warnings } = collectPushEntries(result, "prod", null);
    expect(entries).toHaveLength(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("SHARED differs");
    expect(warnings[0]).not.toContain("one");
    expect(warnings[0]).not.toContain("two");
  });

  test("stores a key under the provider shipkey.json lists it under; guesses only for unknown keys", async () => {
    const result = await scan(files({ ".env": "FAL_KEY=x\nOPENAI_API_KEY=y\n", ".env.example": "TEMPLATE=only\n" }));
    const { entries } = collectPushEntries(result, "prod", {
      project: "p",
      vault: "v",
      providers: { Media: { fields: ["FAL_KEY"] } },
    });
    expect(Object.fromEntries(entries.map((e) => [e.key, e.provider]))).toEqual({ FAL_KEY: "Media", OPENAI_API_KEY: "OpenAI" });
  });
});
