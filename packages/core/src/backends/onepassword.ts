import type { SecretBackend, SecretRef, SecretEntry } from "./types";
import { exec as execCmd, execShell as execShellCmd, execInput as execInputCmd } from "../exec";

/**
 * A 1Password service account (OP_SERVICE_ACCOUNT_TOKEN) lets shipkey run with no
 * person at the keyboard, e.g. on a server that syncs and rotates keys. It is scoped
 * to the vaults it was granted, so give it only the vaults that machine needs.
 */
export function usesServiceAccount(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.OP_SERVICE_ACCOUNT_TOKEN);
}

function opEnv(): Record<string, string | undefined> {
  if (usesServiceAccount()) return { ...process.env };
  return { ...process.env, OP_BIOMETRIC_UNLOCK_ENABLED: "true" };
}

async function exec(args: string[]): Promise<string> {
  return execCmd("op", args, opEnv());
}

async function execInput(args: string[], input: string): Promise<string> {
  return execInputCmd("op", args, input, opEnv());
}

interface OpField {
  id?: string;
  label?: string;
  type?: string;
  value?: string;
  section?: { id: string; label?: string };
  [k: string]: unknown;
}

interface OpItem {
  id?: string;
  title?: string;
  category?: string;
  sections?: { id: string; label?: string }[];
  fields?: OpField[];
  [k: string]: unknown;
}

function newId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(13)), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("");
}

/**
 * Put concealed fields into an item's JSON (from `op item get --format json`, or a new item when null).
 * Fields are matched by section label + field label; existing ones keep their ids.
 * The result is piped to `op item edit`/`op item create` on stdin, so values never go into argv.
 */
export function mergeConcealedFields(
  item: OpItem | null,
  title: string,
  sectionLabel: string,
  values: { field: string; value: string }[],
): OpItem {
  const out: OpItem = item ? structuredClone(item) : { title, category: "API_CREDENTIAL", sections: [], fields: [] };
  out.sections ??= [];
  out.fields ??= [];
  let section = out.sections.find((s) => s.label === sectionLabel);
  if (!section) {
    section = { id: newId(), label: sectionLabel };
    out.sections.push(section);
  }
  for (const { field, value } of values) {
    const existing = out.fields.find((f) => f.label === field && f.section?.label === sectionLabel);
    if (existing) {
      existing.value = value;
      existing.type = "CONCEALED";
    } else {
      out.fields.push({ id: newId(), label: field, type: "CONCEALED", value, section: { id: section.id, label: sectionLabel } });
    }
  }
  return out;
}

async function execShell(command: string): Promise<string> {
  return execShellCmd(command, opEnv());
}

/** The 1Password item title a provider is stored under: its name without the characters op:// cannot carry. */
export function itemTitle(provider: string): string {
  return provider.replace(/[()[\]{}]/g, "").replace(/\s+/g, " ").trim();
}

export class OnePasswordBackend implements SecretBackend {
  readonly name = "1Password";

  private sectionName(project: string, env: string): string {
    return `${project}-${env}`;
  }

  /** Escape dots, equals, and backslashes for op assignment statements */
  private escapeAssignment(s: string): string {
    return s.replace(/\\/g, "\\\\").replace(/\./g, "\\.").replace(/=/g, "\\=");
  }

  /** Strip characters that are invalid in op:// secret references */
  private sanitizeRef(name: string): string {
    return itemTitle(name);
  }

  buildRef(ref: SecretRef): string {
    const section = this.sectionName(ref.project, ref.env);
    return `op://${ref.vault}/${this.sanitizeRef(ref.provider)}/${section}/${ref.field}`;
  }

  buildInlineRef(ref: SecretRef): string | null {
    return this.buildRef(ref);
  }

  async isAvailable(): Promise<boolean> {
    const status = await this.checkStatus();
    return status === "ready";
  }

  async checkStatus(): Promise<"not_installed" | "not_logged_in" | "ready"> {
    if (usesServiceAccount()) {
      // `op account list` is empty for a service account; `op whoami` proves the token works.
      try {
        await exec(["whoami", "--format=json"]);
        return "ready";
      } catch (e: any) {
        const msg = e?.message ?? "";
        if (msg.includes("ENOENT")) return "not_installed";
        return "not_logged_in";
      }
    }
    try {
      const output = await exec(["account", "list", "--format=json"]);
      const accounts = JSON.parse(output);
      if (!Array.isArray(accounts) || accounts.length === 0) {
        return "not_logged_in";
      }
      return "ready";
    } catch (e: any) {
      const msg = e?.message ?? "";
      if (msg.includes("not found") || msg.includes("ENOENT")) {
        return "not_installed";
      }
      return "not_logged_in";
    }
  }

  async read(ref: SecretRef): Promise<string> {
    return exec(["read", this.buildRef(ref)]);
  }

  async readRaw(opUri: string): Promise<string> {
    return exec(["read", opUri]);
  }

  async listVaultItems(
    vault: string,
  ): Promise<{ title: string; id: string }[]> {
    try {
      const raw = await exec([
        "item",
        "list",
        "--vault",
        vault,
        "--format",
        "json",
      ]);
      return JSON.parse(raw);
    } catch {
      return [];
    }
  }

  async getItemFields(
    provider: string,
    vault: string,
  ): Promise<{ section: string; label: string }[]> {
    try {
      const raw = await exec([
        "item",
        "get",
        this.sanitizeRef(provider),
        "--vault",
        vault,
        "--format",
        "json",
      ]);
      const item = JSON.parse(raw);
      if (!item.fields) return [];
      return item.fields
        .filter((f: any) => f.section?.label && f.label)
        .map((f: any) => ({
          section: f.section.label as string,
          label: f.label as string,
        }));
    } catch {
      return [];
    }
  }

  async getAllFields(
    vault: string,
  ): Promise<Map<string, { section: string; label: string }[]>> {
    const result = new Map<string, { section: string; label: string }[]>();
    try {
      // Use shell pipe: op item list | op item get - (2 op processes in 1 shell command)
      const safeVault = vault.replace(/'/g, "'\\''");
      const raw = await execShell(
        `op item list --vault '${safeVault}' --format json | op item get - --format json`
      );

      // op item get outputs concatenated multi-line JSON objects
      let items: any[];
      const trimmed = raw.trim();
      if (trimmed.startsWith("[")) {
        items = JSON.parse(trimmed);
      } else {
        // Parse concatenated JSON objects by tracking brace depth
        items = [];
        let depth = 0, start = 0;
        for (let i = 0; i < trimmed.length; i++) {
          if (trimmed[i] === "{") { if (depth === 0) start = i; depth++; }
          if (trimmed[i] === "}") { depth--; if (depth === 0) { try { items.push(JSON.parse(trimmed.substring(start, i + 1))); } catch {} } }
        }
      }

      for (const item of items) {
        if (item.fields && item.title) {
          result.set(
            item.title,
            item.fields
              .filter((f: any) => f.section?.label && f.label)
              .map((f: any) => ({
                section: f.section.label as string,
                label: f.label as string,
              }))
          );
        }
      }
    } catch {
      // vault doesn't exist, not accessible, or pipe failed
    }
    return result;
  }

  private vaultCache = new Set<string>();

  async ensureVault(vault: string): Promise<void> {
    if (this.vaultCache.has(vault)) return;
    try {
      await exec(["vault", "get", vault]);
    } catch (e) {
      if (usesServiceAccount()) {
        // A service account only sees vaults it was granted; it must not create new ones.
        throw new Error(
          `Vault "${vault}" is not shared with this 1Password service account. Grant it in 1Password, then retry.`,
        );
      }
      await exec(["vault", "create", vault, "--icon", "vault-door"]);
    }
    this.vaultCache.add(vault);
  }

  async write(entry: SecretEntry): Promise<void> {
    await this.writeMany([entry]);
  }

  /**
   * The item with exactly this title, or null when the vault has none.
   *
   * It is looked up in the vault's listing, never by asking `op item get <title>` and reading a
   * failure as "no such item": that failure is also what a lapsed sign-in or two items with one
   * title look like, and creating an item then leaves the vault with duplicates that no later
   * read can tell apart.
   */
  private async getItem(title: string, vault: string): Promise<OpItem | null> {
    const raw = await exec(["item", "list", "--vault", vault, "--format", "json"]);
    const items = (raw ? JSON.parse(raw) : []) as { id: string; title: string }[];
    const matches = items.filter((i) => i.title === title);
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new Error(
        `${matches.length} items are named "${title}" in the 1Password vault "${vault}". Merge or rename them, then retry.`,
      );
    }
    return JSON.parse(await exec(["item", "get", matches[0].id, "--vault", vault, "--format", "json"]));
  }

  async writeMany(entries: SecretEntry[]): Promise<void> {
    if (entries.length === 0) return;

    // Group by vault + provider + section: one item per provider, one section per project-env.
    const groups = new Map<string, SecretEntry[]>();
    for (const entry of entries) {
      const { vault, provider, project, env } = entry.ref;
      const key = `${vault}\0${provider}\0${project}\0${env}`;
      const group = groups.get(key) ?? [];
      group.push(entry);
      groups.set(key, group);
    }

    for (const group of groups.values()) {
      const { vault, provider, project, env } = group[0].ref;
      const title = this.sanitizeRef(provider);
      await this.ensureVault(vault);
      const existing = await this.getItem(title, vault);
      const item = mergeConcealedFields(
        existing,
        title,
        this.sectionName(project, env),
        group.map(({ ref, value }) => ({ field: ref.field, value })),
      );
      // Values travel on stdin only: argv is visible to other users through `ps`.
      if (existing?.id) {
        await execInput(["item", "edit", existing.id, "--vault", vault], JSON.stringify(item));
      } else {
        await execInput(["item", "create", "--vault", vault, "-"], JSON.stringify(item));
      }
    }
  }

  async list(
    project?: string,
    env?: string,
    vault = "shipkey",
  ): Promise<SecretRef[]> {
    const raw = await exec([
      "item",
      "list",
      "--vault",
      vault,
      "--format",
      "json",
    ]);
    const items = JSON.parse(raw) as { title: string; id: string }[];
    const refs: SecretRef[] = [];

    for (const item of items) {
      const detail = await exec([
        "item",
        "get",
        item.id,
        "--vault",
        vault,
        "--format",
        "json",
      ]);
      const parsed = JSON.parse(detail);
      if (!parsed.fields) continue;

      for (const field of parsed.fields) {
        if (!field.section?.label || !field.label) continue;
        const sectionLabel = field.section.label as string;
        const dashIndex = sectionLabel.lastIndexOf("-");
        if (dashIndex === -1) continue;

        const proj = sectionLabel.slice(0, dashIndex);
        const e = sectionLabel.slice(dashIndex + 1);

        if (project && proj !== project) continue;
        if (env && e !== env) continue;

        refs.push({
          vault,
          provider: item.title,
          project: proj,
          env: e,
          field: field.label,
        });
      }
    }

    return refs;
  }
}
