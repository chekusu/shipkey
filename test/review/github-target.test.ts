import { describe, test, expect, afterAll } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const dir = mkdtempSync(join(tmpdir(), "fake-gh-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("e2e: GitHub target", () => {
  test("gh gets the value on stdin; its arguments, which `ps` shows, never hold it", async () => {
    const log = join(dir, "log");
    writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "ARGS $*" >> "${log}"\necho "STDIN $(cat)" >> "${log}"\nexit 0\n`);
    chmodSync(join(dir, "gh"), 0o755);

    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "helpers", "github-target-runner.ts"), "super-secret-value"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ success: ["NPM_TOKEN"], failed: [] });

    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toEqual(["ARGS secret set NPM_TOKEN --repo owner/repo", "STDIN super-secret-value"]);
  });
});
