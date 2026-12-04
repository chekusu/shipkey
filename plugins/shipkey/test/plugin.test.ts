// The plugin's files: every host's manifest agrees, the commands and the skill name things that exist, and nothing
// in the plugin knows a deployment.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { PROVIDERS, VERSION } from "../skills/shipkey/shipkey-agent.mjs";
import { PRESETS } from "../../../packages/gateway/src/providers";

const root = join(import.meta.dir, "../../..");
const plugin = join(root, "plugins/shipkey");
const json = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const text = (path: string) => readFileSync(join(plugin, path), "utf8");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

describe("the plugin's files", () => {
  test("every host's manifest names the same plugin and version", () => {
    const claude = json("plugins/shipkey/.claude-plugin/plugin.json");
    const codex = json("plugins/shipkey/.codex-plugin/plugin.json");
    const cursor = json("plugins/shipkey/.cursor-plugin/plugin.json");
    const gemini = json("gemini-extension.json");
    for (const manifest of [claude, codex, cursor, gemini]) {
      expect(manifest).toMatchObject({ name: "shipkey", version: VERSION, description: claude.description });
    }
    expect(claude.license).toBe("MIT");
    expect(existsSync(join(plugin, codex.skills, "shipkey/SKILL.md"))).toBe(true);
    expect(existsSync(join(root, gemini.contextFileName))).toBe(true);

    const market = json(".claude-plugin/marketplace.json");
    expect(market.plugins).toEqual([{ name: "shipkey", source: "./plugins/shipkey", version: VERSION, description: claude.description }]);
    expect(json(".agents/plugins/marketplace.json").plugins[0].source).toEqual({ source: "local", path: "./plugins/shipkey" });
    expect(json(".cursor-plugin/marketplace.json").plugins[0].source).toBe("plugins/shipkey");
    for (const source of ["./plugins/shipkey", "plugins/shipkey"]) expect(existsSync(join(root, source, ".claude-plugin/plugin.json"))).toBe(true);
  });

  test("the skill and the commands run the script that is there, with commands it has", () => {
    const skill = text("skills/shipkey/SKILL.md");
    expect(skill).toMatch(/^---\nname: shipkey\ndescription: .{80,1024}\n---\n/);
    const usage = text("skills/shipkey/shipkey-agent.mjs");
    const known = [...usage.matchAll(/^  async (\w+)\(/gm)].map((match) => match[1]);
    expect(known).toEqual(["setup", "request", "wait", "ensure", "status", "gateway", "env", "exec", "link", "deploy", "app", "pair", "forget"]);
    for (const used of new Set([...skill.matchAll(/shipkey-agent (\w+)/g)].map((match) => match[1]))) expect(known).toContain(used);
    const commands = readdirSync(join(plugin, "commands"));
    expect(commands.sort()).toEqual(["app.md", "approve-link.md", "gateway.md", "keys.md", "pair.md"]);
    for (const name of commands) {
      const body = text(`commands/${name}`);
      expect(body).toMatch(/^---\ndescription: .+\n/);
      expect(body).toContain('node "${CLAUDE_PLUGIN_ROOT}/skills/shipkey/shipkey-agent.mjs"');
    }
    expect(existsSync(join(plugin, "skills/shipkey/shipkey-agent.mjs"))).toBe(true);
  });

  test("every gateway preset has its SDK variables", () => {
    expect(Object.keys(PROVIDERS).sort()).toEqual(Object.keys(PRESETS).sort());
    for (const [name, preset] of Object.entries(PRESETS)) expect(PROVIDERS[name as keyof typeof PROVIDERS].key).toBe(preset.key);
  });

  test("nothing in the plugin knows a deployment", () => {
    // Hosts a public plugin may name: documentation examples, this project's own pages, and standards.
    const allowed = /^(([a-z0-9-]+\.)*example\.com|github\.com|shipkey\.dev|www\.w3\.org|127\.0\.0\.1|api\.openai\.com)$/;
    const checked = [...files(plugin), join(root, ".claude-plugin/marketplace.json"), join(root, ".agents/plugins/marketplace.json"), join(root, ".cursor-plugin/marketplace.json"), join(root, "gemini-extension.json")]
      .filter((path) => !path.endsWith(".png") && !path.includes("/test/"));   // what is installed; the tests name made-up hosts
    expect(checked.length).toBeGreaterThan(12);
    for (const path of checked) {
      const body = readFileSync(path, "utf8");
      for (const match of body.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) {
        const host = match[1].toLowerCase().replace(/\.$/, "");
        if (!allowed.test(host)) throw new Error(`${relative(root, path)} names ${host}`);
      }
      expect(body).not.toMatch(/\b[A-Z0-9]{10}\.dev\.|cg_[A-Za-z0-9_-]{20,}|sk1\.[A-Za-z0-9_-]{20,}/);
    }
  });
});
