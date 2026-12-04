import { describe, test, expect, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";
import { MockBackend } from "../helpers/mock-backend";
import { Ledger, ledgerKey } from "../../src/ledger";
import { scan } from "../../src/scanner";
import { buildStatus, hasProblems, printStatus } from "../../src/commands/status";
import { collectPushEntries, replaceWithReferences } from "../../src/commands/push";
import { parseDotenv } from "../../src/scanner/parsers/dotenv";
import { setField } from "../../src/commands/set";
import { syncTarget } from "../../src/commands/sync";
import { rotateField, targetsForField } from "../../src/commands/rotate";
import { ManualRotator } from "../../src/rotators/manual";
import { readSecretInput } from "../../src/prompt";
import { configuredSecretRefs } from "../../src/config";
import type { ShipkeyConfig } from "../../src/config";
import type { SyncTarget } from "../../src/targets/types";

const dirs: string[] = [];
function tmp(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "shipkey-op-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const config: ShipkeyConfig = {
  project: "app",
  vault: "v",
  providers: { OpenAI: { fields: ["OPENAI_API_KEY"] }, Stripe: { fields: ["STRIPE_SECRET_KEY"] } },
  targets: { cloudflare: { worker: ["OPENAI_API_KEY", "STRIPE_SECRET_KEY"] } },
};
const ctx = { project: "app", vault: "v", config, backend: "1password" };
const ref = (provider: string, field: string) => ({ vault: "v", provider, project: "app", env: "prod", field });

function fakeTarget(held: string[] | null): SyncTarget & { sent: { name: string; value: string }[] } {
  const sent: { name: string; value: string }[] = [];
  return {
    name: "Fake",
    sent,
    isAvailable: async () => true,
    checkStatus: async () => "ready",
    installHint: () => "",
    sync: async (secrets) => {
      sent.push(...secrets);
      return { success: secrets.map((s) => s.name), failed: [] };
    },
    listSecrets: async () => held,
  };
}

describe("ledger", () => {
  test("keeps a fingerprint and a time, never the value, in a file only its owner reads", async () => {
    const path = join(tmp(), "state", "synced.json");
    const ledger = await Ledger.open(path);
    ledger.record(ledgerKey("app", "github", "o/r", "TOKEN"), "super-secret-value", "prod");
    await ledger.save();
    const raw = readFileSync(path, "utf8");
    expect(raw).not.toContain("super-secret-value");
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const again = await Ledger.open(path);
    const entry = again.get(ledgerKey("app", "github", "o/r", "TOKEN"))!;
    expect(entry.fp).toBe(again.fingerprint("super-secret-value"));
    expect(entry.fp).not.toBe(again.fingerprint("another-value"));
    expect(entry.fp).toHaveLength(8);
  });

  test("a ledger that cannot be read starts empty instead of failing the command", async () => {
    const dir = tmp({ "synced.json": "{ broken" });
    const ledger = await Ledger.open(join(dir, "synced.json"));
    expect(ledger.get("x")).toBeUndefined();
  });
});

describe("status", () => {
  async function report(opts: { held?: string[] | null; local?: string; git?: "tracked" | "not_ignored" | null; after?: (b: MockBackend) => Promise<void> } = {}) {
    const dir = tmp(opts.local === undefined ? {} : { ".env": opts.local });
    const backend = new MockBackend();
    await backend.write({ ref: ref("OpenAI", "OPENAI_API_KEY"), value: "sk-1" });
    const ledger = await Ledger.open(join(dir, "ledger.json"));
    const target = fakeTarget(opts.held === undefined ? ["OPENAI_API_KEY"] : opts.held);
    // What `shipkey sync` does: send and note.
    await syncTarget(target, { worker: ["OPENAI_API_KEY"] }, configuredSecretRefs(config), backend, {
      ledger, project: "app", target: "cloudflare", env: "prod",
    });
    await opts.after?.(backend);
    return buildStatus(ctx, "prod", {
      backend,
      targets: { cloudflare: target },
      ledger,
      scanResult: await scan(dir),
      gitState: async () => opts.git ?? null,
    });
  }
  const secret = (r: Awaited<ReturnType<typeof report>>, name: string) =>
    r.targets[0].destinations[0].secrets.find((s) => s.name === name)!;

  test("says which configured keys the vault lacks", async () => {
    const r = await report();
    expect(r.fields).toEqual([
      { provider: "OpenAI", field: "OPENAI_API_KEY", stored: true },
      { provider: "Stripe", field: "STRIPE_SECRET_KEY", stored: false },
    ]);
    expect(hasProblems(r)).toBe(true);
  });

  test("a synced secret is in sync until the vault changes, then it is stale", async () => {
    expect(secret(await report(), "OPENAI_API_KEY").state).toBe("in_sync");
    const stale = await report({ after: (b) => b.write({ ref: ref("OpenAI", "OPENAI_API_KEY"), value: "sk-2" }) });
    expect(secret(stale, "OPENAI_API_KEY").state).toBe("stale");
    expect(hasProblems(stale)).toBe(true);
  });

  test("a secret the destination does not hold is missing, whatever the ledger says", async () => {
    expect(secret(await report({ held: [] }), "OPENAI_API_KEY").state).toBe("missing");
  });

  test("a secret never synced from this machine is not known, and that alone is no problem", async () => {
    const r = await report({ held: null, after: (b) => b.write({ ref: ref("Stripe", "STRIPE_SECRET_KEY"), value: "sk_live" }) });
    expect(secret(r, "STRIPE_SECRET_KEY").state).toBe("unknown");
    expect(hasProblems(r)).toBe(false);
  });

  test("local keys: not yet in the vault, different from it, the same, or already a reference", async () => {
    const r = await report({
      local: "OPENAI_API_KEY=sk-other\nNEW_KEY=only-here\nREF=op://v/Item/app-prod/REF\n",
      after: (b) => b.write({ ref: ref("Stripe", "STRIPE_SECRET_KEY"), value: "sk_live" }),
    });
    expect(Object.fromEntries(r.local.map((l) => [l.key, l.state]))).toEqual({
      OPENAI_API_KEY: "differs",
      NEW_KEY: "not_in_vault",
      REF: "reference",
    });
  });

  test("an env file with values that git tracks is a problem; one that is only not ignored is a warning", async () => {
    const all = (b: MockBackend) => b.write({ ref: ref("Stripe", "STRIPE_SECRET_KEY"), value: "sk_live" });
    const tracked = await report({ local: "OPENAI_API_KEY=sk-1\n", git: "tracked", after: all });
    expect(tracked.exposedFiles).toEqual([{ path: ".env", problem: "tracked" }]);
    expect(hasProblems(tracked)).toBe(true);
    const loose = await report({ local: "OPENAI_API_KEY=sk-1\n", git: "not_ignored", after: all, held: ["OPENAI_API_KEY", "STRIPE_SECRET_KEY"] });
    expect(hasProblems(loose)).toBe(false);
    // A file that holds only references leaks nothing.
    const refs = await report({ local: "A=op://v/i/s/A\n", git: "tracked", after: all });
    expect(refs.exposedFiles).toEqual([]);
  });

  test("the report and what is printed never hold a value", async () => {
    const r = await report({ local: "OPENAI_API_KEY=sk-local-secret\n" });
    const lines: string[] = [];
    printStatus(r, (l) => lines.push(l));
    for (const text of [JSON.stringify(r), lines.join("\n")]) {
      expect(text).not.toContain("sk-1");
      expect(text).not.toContain("sk-local-secret");
    }
    expect(lines.join("\n")).toContain("shipkey set STRIPE_SECRET_KEY");
  });
});

describe("push --references", () => {
  test("replaces only the values that were stored, keeps the rest of the file, and is not pushed back as a secret", async () => {
    const dir = tmp({
      ".env": "# keep me\nexport OPENAI_API_KEY=sk-1\nPORT=3000\nOTHER=changed-since\n",
      ".env.development.local": "OPENAI_API_KEY=sk-1\n",
    });
    const changed = await replaceWithReferences(
      dir,
      await scan(dir),
      "prod",
      new Map([
        ["OPENAI_API_KEY", { value: "sk-1", ref: "op://v/OpenAI/app-prod/OPENAI_API_KEY" }],
        ["OTHER", { value: "what-was-stored", ref: "op://v/General/app-prod/OTHER" }],
      ]),
    );
    expect(changed).toEqual([".env"]);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe(
      "# keep me\nexport OPENAI_API_KEY=op://v/OpenAI/app-prod/OPENAI_API_KEY\nPORT=3000\nOTHER=changed-since\n",
    );
    // The file of another environment is not touched.
    expect(readFileSync(join(dir, ".env.development.local"), "utf8")).toBe("OPENAI_API_KEY=sk-1\n");
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);

    const next = collectPushEntries(await scan(dir), "prod", null);
    expect(next.entries.map((e) => e.key).sort()).toEqual(["OTHER", "PORT"]);
    expect(next.references).toEqual([{ key: "OPENAI_API_KEY", source: ".env" }]);
  });

  test("a reference with a space in the item name is read back whole", () => {
    expect(parseDotenv("K=op://v/xAI Grok/app-prod/K\n")).toEqual([{ key: "K", value: "op://v/xAI Grok/app-prod/K" }]);
  });
});

describe("set", () => {
  test("stores under the configured provider and leaves shipkey.json alone", async () => {
    const backend = new MockBackend();
    const result = await setField(ctx, "prod", "STRIPE_SECRET_KEY", "sk_live", backend);
    expect(result).toEqual({ provider: "Stripe", config: null });
    expect(await backend.read(ref("Stripe", "STRIPE_SECRET_KEY"))).toBe("sk_live");
  });

  test("a new field is added to shipkey.json so sync, rotate and status know it", async () => {
    const result = await setField(ctx, "dev", "RESEND_API_KEY", "re_1", new MockBackend());
    expect(result.provider).toBe("Resend");
    expect(result.config!.providers!.Resend.fields).toEqual(["RESEND_API_KEY"]);
    expect(result.config!.targets).toEqual(config.targets);
    const custom = await setField(ctx, "dev", "MY_KEY", "x", new MockBackend(), "OpenAI");
    expect(custom.config!.providers!.OpenAI.fields).toEqual(["OPENAI_API_KEY", "MY_KEY"]);
  });

  test("refuses an empty value, a bad name, and a provider that contradicts shipkey.json", async () => {
    const backend = new MockBackend();
    await expect(setField(ctx, "prod", "STRIPE_SECRET_KEY", "", backend)).rejects.toThrow("No value");
    await expect(setField(ctx, "prod", "bad name", "x", backend)).rejects.toThrow("not a valid key name");
    await expect(setField(ctx, "prod", "STRIPE_SECRET_KEY", "x", backend, "Other")).rejects.toThrow('listed under "Stripe"');
    expect(backend.calls.filter((c) => c.method === "write")).toEqual([]);
  });
});

describe("reading a secret from the person", () => {
  test("piped input is taken whole, minus one trailing newline", async () => {
    expect(await readSecretInput("x", Readable.from([Buffer.from("line1\nline2\n")]))).toBe("line1\nline2");
    expect(await readSecretInput("x", Readable.from([Buffer.from("sk-1\r\n")]))).toBe("sk-1");
  });

  test("at a terminal nothing typed is echoed", async () => {
    const input = Object.assign(new Readable({ read() {} }), { isTTY: true, setRawMode: () => {} });
    const shown: string[] = [];
    const pending = readSecretInput("Key", input, { write: (s) => shown.push(s) });
    input.push("sk-12x\u007f3\r");
    expect(await pending).toBe("sk-123");
    expect(shown.join("")).toBe("Key: \n");
  });
});

describe("manual rotation", () => {
  const rotation: ShipkeyConfig = { ...config, targets: { cloudflare: { worker: ["OPENAI_API_KEY"] } } };

  async function rotate(answer: string) {
    const backend = new MockBackend();
    await backend.write({ ref: ref("OpenAI", "OPENAI_API_KEY"), value: "old" });
    const lines: string[] = [];
    const synced: string[] = [];
    const run = () =>
      rotateField(rotation, "OPENAI_API_KEY", "prod", {
        backend,
        spec: { rotator: "manual" },
        rotator: new ManualRotator(async () => answer),
        syncAll: async (t) => { synced.push(...Object.keys(t)); return 0; },
        log: (l) => lines.push(l),
        recoveryDir: tmp(),
      });
    return { backend, lines, synced, run };
  }

  test("works for a field with no rotation entry: saves, syncs, then tells the person to delete the old key", async () => {
    const { backend, lines, synced, run } = await rotate("brand-new");
    expect(await run()).toBe(0);
    expect(await backend.read(ref("OpenAI", "OPENAI_API_KEY"))).toBe("brand-new");
    expect(synced).toEqual(["cloudflare"]);
    expect(lines.at(-1)).toContain("The old OPENAI_API_KEY still works. Delete the old key");
    expect(lines.join("\n")).not.toContain("brand-new");
  });

  test("an empty or unchanged value changes nothing", async () => {
    for (const answer of ["  ", "old"]) {
      const { backend, synced, run } = await rotate(answer);
      await expect(run()).rejects.toThrow("nothing was changed");
      expect(await backend.read(ref("OpenAI", "OPENAI_API_KEY"))).toBe("old");
      expect(synced).toEqual([]);
    }
  });
});

describe("review findings", () => {
  test("push: a reference in this environment's file keeps an older value in a general file from being stored", async () => {
    const dir = tmp({ ".env": "TOKEN=older-copy\nONLY=general\n", ".env.production": "TOKEN=op://v/Item/app-prod/TOKEN\n" });
    const prod = collectPushEntries(await scan(dir), "prod", null);
    expect(prod.entries.map((e) => e.key)).toEqual(["ONLY"]);
    expect(prod.references).toEqual([{ key: "TOKEN", source: ".env.production" }]);
    // For another environment the general value is the only one there is.
    expect(collectPushEntries(await scan(dir), "dev", null).entries.map((e) => e.key).sort()).toEqual(["ONLY", "TOKEN"]);
  });

  test("push: among files of equal standing a value is still stored, whichever comes first", async () => {
    for (const files of [
      { "a/.env": "K=op://v/i/s/K\n", "b/.env": "K=value\n" },
      { "a/.env": "K=value\n", "b/.env": "K=op://v/i/s/K\n" },
    ]) {
      const dir = tmp();
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(join(dir, name, ".."), { recursive: true });
        writeFileSync(join(dir, name), content);
      }
      const { entries, references } = collectPushEntries(await scan(dir), "prod", null);
      expect(entries.map((e) => e.value)).toEqual(["value"]);
      expect(references).toEqual([]);
    }
  });

  test("rotate: a destination that takes the field under another name is synced too", () => {
    const aliased: ShipkeyConfig = {
      ...config,
      targets: { cloudflare: { worker: { OPENAI_KEY: "OPENAI_API_KEY", STRIPE_SECRET_KEY: "not-a-field", OTHER: "STRIPE_SECRET_KEY" } } },
    };
    expect(targetsForField(aliased, "OPENAI_API_KEY")).toEqual({ cloudflare: { worker: { OPENAI_KEY: "OPENAI_API_KEY" } } });
    // Falls back to the name when the value names no field; a name that maps to another field is not this one.
    expect(targetsForField(aliased, "STRIPE_SECRET_KEY")).toEqual({
      cloudflare: { worker: { STRIPE_SECRET_KEY: "not-a-field", OTHER: "STRIPE_SECRET_KEY" } },
    });
  });

  test("status: a field stored under another provider than the configured one is not counted as stored", async () => {
    const backend = new MockBackend();
    await backend.write({ ref: ref("General", "OPENAI_API_KEY"), value: "sk-1" });
    const dir = tmp({ ".env": "OPENAI_API_KEY=sk-1\n" });
    const r = await buildStatus(ctx, "prod", {
      backend,
      targets: {},
      ledger: await Ledger.open(join(dir, "l.json")),
      scanResult: await scan(dir),
      gitState: async () => null,
    });
    expect(r.fields.find((f) => f.field === "OPENAI_API_KEY")!.stored).toBe(false);
    expect(r.local).toEqual([{ key: "OPENAI_API_KEY", source: ".env", state: "not_in_vault" }]);
    expect(hasProblems(r)).toBe(true);
  });
});
