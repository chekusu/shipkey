// 1Password as a vault (src/vault.ts), through a service account and 1Password's JavaScript SDK.
//
// The SDK's core is a WebAssembly module that 1Password publishes for Node.js; it needs only fetch, crypto and
// timers, so it runs in a Worker once it is loaded as a Worker module. `bun run build:1password` writes that loader
// (scripts/op-core.mjs) and src/with-1password.ts is the entry point that uses it; README.md, "1Password".
//
// Reading resolves secret references, op://<vault>/<item>/[<section>/]<field>. A service account sees only the
// vaults it was given, and 1Password does not let one be given more later, so the owner chooses what this Worker can
// ever read when creating it.

import type { VaultRead, VaultReader, VaultRef } from "./vault";

// The part of @1password/sdk used here.
export interface OnePasswordClient {
  secrets: { resolveAll(references: string[]): Promise<{ individualResponses: Record<string, { content?: { secret: string }; error?: { type: string; message?: string } }> }> };
  vaults: { list(): Promise<{ id: string; title: string }[]> };
  items: {
    list(vaultId: string): Promise<{ id: string; title: string }[]>;
    get(vaultId: string, itemId: string): Promise<OnePasswordItem>;
    put(item: OnePasswordItem): Promise<unknown>;
    create(params: { category: string; vaultId: string; title: string; fields: OnePasswordField[]; sections?: { id: string; title: string }[] }): Promise<unknown>;
  };
}
interface OnePasswordField { id: string; title: string; sectionId?: string; fieldType: string; value: string }
interface OnePasswordItem { id: string; title: string; fields: OnePasswordField[]; sections: { id: string; title: string }[]; [key: string]: unknown }
export interface OnePasswordSdk {
  createClient(config: { auth: string; integrationName: string; integrationVersion: string }): Promise<OnePasswordClient>;
}

// What a secret reference can name without an id: letters, digits, spaces, "-", "_" and ".".
const PLAIN = /^[A-Za-z0-9 ._-]+$/;

const UNNAMEABLE = "1Password names here may hold letters, digits, spaces, -, _ and . only";

const REASONS: Record<string, string> = {
  vaultNotFound: "the service account sees no vault of that name",
  itemNotFound: "no item of that name in the vault",
  sectionNotFound: "the item has no section of that name",
  fieldNotFound: "the item has no field of that name",
  tooManyVaults: "more than one vault has that name",
  tooManyItems: "more than one item has that name",
  tooManyMatchingFields: "more than one field has that name; name its section too",
  noMatchingSections: "the item has no section of that name",
  incompatibleTOTPQueryParameterField: "that field is not a one-time password",
  parsing: "the names cannot be written as a 1Password secret reference"
};

export function secretReference(vault: string, ref: VaultRef): string | null {
  const parts = [vault, ref.item, ...ref.field.split("/")];
  return parts.every((part) => PLAIN.test(part)) ? `op://${parts.join("/")}` : null;
}

export function onePasswordReader(load: () => Promise<OnePasswordSdk>): VaultReader {
  const client = async (token: string) => (await load()).createClient({ auth: token, integrationName: "shipkey-provisioner", integrationVersion: "v0.1.0" });
  return {
    check(vault, ref) {
      return secretReference(vault, ref) ? null : UNNAMEABLE;
    },

    async read(token, vault, refs) {
      const uris = refs.map((ref) => secretReference(vault, ref));
      const wanted = [...new Set(uris.filter((uri): uri is string => uri !== null))];
      const answers = wanted.length ? (await (await client(token)).secrets.resolveAll(wanted)).individualResponses : {};
      return uris.map((uri): VaultRead => {
        if (!uri) return { error: UNNAMEABLE };
        const answer = answers[uri];
        if (answer?.content) return { value: answer.content.secret };
        const type = answer?.error?.type ?? "";
        return { error: REASONS[type] ?? (answer?.error?.message || type || "no answer from 1Password") };
      });
    },

    async store(token, vault, ref, value) {
      const op = await client(token);
      const vaults = (await op.vaults.list()).filter((v) => v.title === vault || v.id === vault);
      if (vaults.length !== 1) throw new Error(vaults.length ? "more than one vault has that name" : "the service account sees no vault of that name");
      const vaultId = vaults[0].id;
      const [fieldTitle, sectionTitle] = ref.field.split("/").reverse();
      const found = (await op.items.list(vaultId)).filter((item) => item.title === ref.item);
      if (found.length > 1) throw new Error("more than one item has that name");
      const sectionId = sectionTitle ? sectionTitle.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "section" : undefined;
      const field = (): OnePasswordField => ({ id: fieldTitle, title: fieldTitle, fieldType: "Concealed", value, ...(sectionId ? { sectionId } : {}) });
      if (!found.length) {
        await op.items.create({
          category: "ApiCredentials", vaultId, title: ref.item, fields: [field()],
          ...(sectionId ? { sections: [{ id: sectionId, title: sectionTitle }] } : {})
        });
        return;
      }
      const item = await op.items.get(vaultId, found[0].id);
      const section = sectionTitle ? item.sections.find((s) => s.title === sectionTitle || s.id === sectionTitle) : undefined;
      const existing = item.fields.find((f) => (f.title === fieldTitle || f.id === fieldTitle) && (sectionTitle ? f.sectionId === section?.id : true));
      if (existing) existing.value = value;
      else {
        if (sectionTitle && !section) item.sections.push({ id: sectionId!, title: sectionTitle });
        item.fields.push({ ...field(), ...(sectionTitle ? { sectionId: section?.id ?? sectionId } : {}) });
      }
      await op.items.put(item);
    }
  };
}
