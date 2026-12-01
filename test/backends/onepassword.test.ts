import { describe, test, expect } from "bun:test";
import { OnePasswordBackend } from "../../src/backends/onepassword";
import { mergeConcealedFields } from "@shipkey/core";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

describe("OnePasswordBackend", () => {
  test("name is '1Password'", () => {
    const backend = new OnePasswordBackend();
    expect(backend.name).toBe("1Password");
  });

  test("builds correct op:// reference", () => {
    const backend = new OnePasswordBackend();
    const ref = {
      vault: "Dev",
      provider: "OpenRouter",
      project: "shipcast",
      env: "dev",
      field: "api-key",
    };
    expect(backend.buildRef(ref)).toBe(
      "op://Dev/OpenRouter/shipcast-dev/api-key"
    );
  });

  test("sanitizes parentheses from provider name in op:// reference", () => {
    const backend = new OnePasswordBackend();
    const ref = {
      vault: "shipkey",
      provider: "xAI (Grok)",
      project: "myapp",
      env: "prod",
      field: "XAI_API_KEY",
    };
    expect(backend.buildRef(ref)).toBe(
      "op://shipkey/xAI Grok/myapp-prod/XAI_API_KEY"
    );
  });

  test("sanitizes brackets and braces from provider name", () => {
    const backend = new OnePasswordBackend();
    const ref = {
      vault: "shipkey",
      provider: "Test [Provider] {Name}",
      project: "app",
      env: "dev",
      field: "KEY",
    };
    expect(backend.buildRef(ref)).toBe(
      "op://shipkey/Test Provider Name/app-dev/KEY"
    );
  });

});

describe("1Password service account", () => {
  test("is detected from OP_SERVICE_ACCOUNT_TOKEN", async () => {
    const { usesServiceAccount } = await import("@shipkey/core");
    expect(usesServiceAccount({})).toBe(false);
    expect(usesServiceAccount({ OP_SERVICE_ACCOUNT_TOKEN: "ops_x" })).toBe(true);
  });
});

describe("1Password writes", () => {
  test("merges into an existing section and keeps other fields", () => {
    const item = {
      id: "abc",
      title: "Cloudflare",
      sections: [{ id: "s1", label: "app-prod" }],
      fields: [
        { id: "f1", label: "OLD", type: "CONCEALED", value: "keep", section: { id: "s1", label: "app-prod" } },
        { id: "f2", label: "TOKEN", type: "CONCEALED", value: "old", section: { id: "s1", label: "app-prod" } },
      ],
    };
    const out = mergeConcealedFields(item, "Cloudflare", "app-prod", [{ field: "TOKEN", value: "new" }, { field: "ID", value: "x" }]);
    expect(out.fields!.find((f) => f.label === "TOKEN")).toMatchObject({ id: "f2", value: "new" });
    expect(out.fields!.find((f) => f.label === "OLD")!.value).toBe("keep");
    expect(out.fields!.find((f) => f.label === "ID")).toMatchObject({ type: "CONCEALED", section: { id: "s1" } });
    expect(item.fields[1].value).toBe("old");
  });

  test("never puts the value in op's arguments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-op-"));
    const log = join(dir, "log");
    writeFileSync(
      join(dir, "op"),
      `#!/bin/sh\necho "ARGS $*" >> "${log}"\n[ -p /dev/stdin ] || echo "STDIN_NOT_PIPE $1 $2" >> "${log}"\ncase "$1 $2" in\n  "item get") exit 1;;\n  "item create") echo "STDIN $(cat)" >> "${log}";;\nesac\nexit 0\n`,
    );
    chmodSync(join(dir, "op"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${dir}:${oldPath}`;
    try {
      await new OnePasswordBackend().write({
        ref: { vault: "v", provider: "xAI (Grok)", project: "app", env: "prod", field: "XAI_API_KEY" },
        value: "super-secret-value",
      });
    } finally {
      process.env.PATH = oldPath;
    }
    const lines = readFileSync(log, "utf8").split("\n");
    expect(lines.filter((l) => l.startsWith("ARGS")).join("\n")).not.toContain("super-secret-value");
    const stdin = JSON.parse(lines.find((l) => l.startsWith("STDIN "))!.slice(6));
    expect(stdin.title).toBe("xAI Grok");
    expect(stdin.fields[0]).toMatchObject({ label: "XAI_API_KEY", value: "super-secret-value", type: "CONCEALED" });
    expect(lines.some((l) => l === "ARGS item create --vault v -")).toBe(true);
    // op ignores stdin unless it is a real pipe.
    expect(lines.filter((l) => l === "STDIN_NOT_PIPE item create" || l === "STDIN_NOT_PIPE item edit")).toEqual([]);
  });
});
