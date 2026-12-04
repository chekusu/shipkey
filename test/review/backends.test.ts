import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { OnePasswordBackend } from "../../src/backends/onepassword";
import { BitwardenBackend } from "../../src/backends/bitwarden";

// A stand-in for `op` / `bw` on PATH: logs its arguments and stdin, answers from a small script.
let dir: string;
const oldPath = process.env.PATH;
function fake(name: string, body: string): string {
  dir = mkdtempSync(join(tmpdir(), `fake-${name}-`));
  const log = join(dir, "log");
  writeFileSync(join(dir, name), `#!/bin/sh\nLOG="${log}"\necho "ARGS $*" >> "$LOG"\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
  process.env.PATH = `${dir}:${oldPath}`;
  return log;
}
afterEach(() => {
  process.env.PATH = oldPath;
  rmSync(dir, { recursive: true, force: true });
});

const entry = { ref: { vault: "v", provider: "Cloudflare", project: "app", env: "prod", field: "TOKEN" }, value: "super-secret-value" };
const logged = (log: string) => (existsSync(log) ? readFileSync(log, "utf8") : "");

describe("1Password: writing never makes a second item of the same name", () => {
  test("a listing that fails (lapsed sign-in, say) stops the write instead of creating an item", async () => {
    const log = fake("op", `case "$1 $2" in\n  "vault get") exit 0;;\n  "item list") echo "session expired" >&2; exit 1;;\nesac\nexit 0`);
    await expect(new OnePasswordBackend().write(entry)).rejects.toThrow("session expired");
    expect(logged(log)).not.toContain("item create");
  });

  test("two items with the title are an error that says so", async () => {
    const log = fake(
      "op",
      `case "$1 $2" in\n  "item list") echo '[{"id":"a","title":"Cloudflare"},{"id":"b","title":"Cloudflare"}]';;\nesac\nexit 0`,
    );
    await expect(new OnePasswordBackend().write(entry)).rejects.toThrow('2 items are named "Cloudflare"');
    expect(logged(log)).not.toContain("item create");
    expect(logged(log)).not.toContain("item edit");
  });

  test("the one existing item is edited by its id", async () => {
    const log = fake(
      "op",
      `case "$1 $2" in\n  "item list") echo '[{"id":"abc","title":"Cloudflare"},{"id":"zzz","title":"Cloudflare Pages"}]';;\n  "item get") echo '{"id":"abc","title":"Cloudflare","fields":[],"sections":[]}';;\n  "item edit") echo "STDIN $(cat)" >> "$LOG";;\nesac\nexit 0`,
    );
    await new OnePasswordBackend().write(entry);
    const lines = logged(log).split("\n");
    expect(lines).toContain("ARGS item edit abc --vault v");
    expect(lines.filter((l) => l.startsWith("ARGS")).join("\n")).not.toContain("super-secret-value");
    expect(lines.find((l) => l.startsWith("STDIN "))).toContain("super-secret-value");
  });
});

describe("Bitwarden", () => {
  const BW = `case "$1 $2" in
  "status ") echo '{"status":"unlocked"}';;
  "list folders") echo '[{"id":"f1","name":"v"}]';;
  "list items") echo '[]';;
  "get template") echo '{"name":"","fields":[]}';;
  "create item") echo "STDIN $(cat)" >> "$LOG"; echo '{}';;
  "create folder") echo "CREATED_FOLDER" >> "$LOG"; echo '{"id":"f2","name":"x"}';;
esac
exit 0`;

  test("the value reaches bw on stdin, not in its arguments", async () => {
    const log = fake("bw", BW);
    await new BitwardenBackend().write(entry);
    const lines = logged(log).split("\n");
    const encodedValue = Buffer.from("super-secret-value").toString("base64").slice(0, 16);
    const args = lines.filter((l) => l.startsWith("ARGS")).join("\n");
    expect(args).toContain("ARGS create item");
    expect(args).not.toContain(encodedValue);
    const stdin = lines.find((l) => l.startsWith("STDIN "))!.slice(6);
    expect(JSON.parse(Buffer.from(stdin, "base64").toString()).fields[0]).toMatchObject({
      name: "app-prod.TOKEN",
      value: "super-secret-value",
    });
  });

  test("reading from a folder that does not exist does not create it", async () => {
    const log = fake("bw", BW);
    await expect(new BitwardenBackend().read({ ...entry.ref, vault: "missing" })).rejects.toThrow("not found");
    expect(logged(log)).not.toContain("CREATED_FOLDER");
  });
});
