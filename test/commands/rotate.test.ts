import { describe, test, expect } from "bun:test";
import { MockBackend } from "../helpers/mock-backend";
import { rotateField, targetsForField } from "../../src/commands/rotate";
import type { ShipkeyConfig } from "../../src/config";

const config: ShipkeyConfig = {
  project: "workspace",
  vault: "chekusu-workspace",
  providers: { Cloudflare: { fields: ["CLOUDFLARE_API_TOKEN", "CF_ADMIN"] }, OpenAI: { fields: ["OPENAI_API_KEY"] } },
  targets: {
    vas: { workspace: ["CLOUDFLARE_API_TOKEN", "OPENAI_API_KEY"] },
    cloudflare: {
      "my-worker": ["OPENAI_API_KEY"],
      "alias-worker": { CF_TOKEN: "op://chekusu-workspace/Cloudflare/workspace-prod/CLOUDFLARE_API_TOKEN", OTHER: "op://x/y/z/OPENAI_API_KEY" },
    },
  },
  rotation: { CLOUDFLARE_API_TOKEN: { rotator: "cloudflare", admin_field: "CF_ADMIN" } },
};

async function seeded() {
  const b = new MockBackend();
  const ref = (field: string) => ({ vault: "chekusu-workspace", provider: "Cloudflare", project: "workspace", env: "prod", field });
  await b.write({ ref: ref("CLOUDFLARE_API_TOKEN"), value: "old" });
  await b.write({ ref: ref("CF_ADMIN"), value: "admin" });
  return { b, ref };
}

describe("rotate", () => {
  test("only syncs destinations that carry the field", () => {
    expect(targetsForField(config, "CLOUDFLARE_API_TOKEN")).toEqual({
      vas: { workspace: ["CLOUDFLARE_API_TOKEN"] },
      cloudflare: { "alias-worker": { CF_TOKEN: "op://chekusu-workspace/Cloudflare/workspace-prod/CLOUDFLARE_API_TOKEN" } },
    });
  });

  test("rotates, saves, syncs, then revokes the old value; logs no values", async () => {
    const { b, ref } = await seeded();
    const lines: string[] = [];
    const order: string[] = [];
    let seen: Record<string, string> = {};
    const code = await rotateField(config, "CLOUDFLARE_API_TOKEN", "prod", {
      backend: b,
      rotator: {
        name: "fake",
        async rotate(current, options) {
          seen = { current, ...options };
          return { value: "brand-new", note: "rolled", revokeOld: async () => { order.push("revoke"); } };
        },
      },
      syncAll: async (t) => { order.push(`sync:${Object.keys(t).join(",")}`); return 0; },
      log: (l) => lines.push(l),
    });
    expect(code).toBe(0);
    expect(seen).toEqual({ current: "old", admin_token: "admin" });
    expect(await b.read(ref("CLOUDFLARE_API_TOKEN"))).toBe("brand-new");
    expect(order).toEqual(["sync:vas,cloudflare", "revoke"]);
    expect(lines.join("\n")).not.toContain("brand-new");
  });

  test("keeps the old value alive when a target fails", async () => {
    const { b } = await seeded();
    let revoked = false;
    const code = await rotateField(config, "CLOUDFLARE_API_TOKEN", "prod", {
      backend: b,
      rotator: { name: "fake", async rotate() { return { value: "n", note: "x", revokeOld: async () => { revoked = true; } }; } },
      syncAll: async () => 1,
      log: () => {},
    });
    expect(code).toBe(1);
    expect(revoked).toBe(false);
  });

  test("hides backend errors that may echo the value", async () => {
    const { b } = await seeded();
    b.write = async () => { throw new Error("op failed: Command failed: op item edit x section.F[password]=brand-new"); };
    const lines: string[] = [];
    const code = await rotateField(config, "CLOUDFLARE_API_TOKEN", "prod", {
      backend: b,
      rotator: { name: "fake", async rotate() { return { value: "brand-new", note: "x" }; } },
      syncAll: async () => 0,
      log: (l) => lines.push(l),
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).not.toContain("brand-new");
  });

  test("refuses a field with no rotation config", async () => {
    const { b } = await seeded();
    await expect(rotateField(config, "OPENAI_API_KEY", "prod", {
      backend: b, rotator: { name: "x", async rotate() { return { value: "", note: "" }; } }, syncAll: async () => 0,
    })).rejects.toThrow("No rotation configured");
  });
});
