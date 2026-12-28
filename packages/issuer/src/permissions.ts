// What a grant gives, as the iOS app draws it (shipkey-ios App/Views/PermissionIcons.swift): one icon and two or three
// words per thing, a pen on what it may write. The mails show these as tiles; the icons are PNGs on shipkey.dev
// (shipkey.dev packages/web/scripts/mail-assets.tsx), since mail clients do not show SVG.

import type { CloudflarePolicy, Manifest } from "./manifest";

export interface PermissionItem {
  icon: string;      // an icon name in MAIL_ASSETS (brand marks such as provider.openai, or symbols such as key)
  label: string;     // two or three words under the icon
  sub?: string;      // a name that must be read exactly (a key), shown in full
  write?: boolean;   // may write: a yellow pen on the tile
}

const PROVIDERS: Record<string, [string, string]> = {
  openai: ["provider.openai", "OpenAI"], anthropic: ["provider.anthropic", "Anthropic"],
  gemini: ["provider.gemini", "Gemini"], deepseek: ["provider.deepseek", "DeepSeek"],
  xai: ["provider.xai", "xAI"], openrouter: ["provider.openrouter", "OpenRouter"],
  trustedrouter: ["sparkles", "TrustedRouter"], // no brand mark on shipkey.dev yet: the symbol other providers get
  ark: ["provider.ark", "Ark"], elevenlabs: ["provider.elevenlabs", "ElevenLabs"],
  fish: ["provider.fish", "Fish"], fal: ["provider.fal", "fal"], "fal-queue": ["provider.fal", "fal"],
  "fal-rest": ["provider.fal", "fal"], "asc-read": ["brand.appstore", "App Store"]
};

export function providerItem(id: string): PermissionItem {
  const known = PROVIDERS[id];
  if (known) return { icon: known[0], label: known[1] };
  if (id.startsWith("runpod")) return { icon: "cpu", label: "RunPod" };
  if (id.startsWith("browser")) return { icon: "browser", label: "Browser" };
  return { icon: "sparkles", label: id };
}

// "Workers Scripts Write", "D1 Write", "Zone DNS Edit": the product is the icon, the verb is the pen.
export function cloudflareItem(permission: string): PermissionItem {
  const lower = permission.toLowerCase();
  const write = /(write|edit|editor)$/.test(lower);
  const products: [string, string, string][] = [
    ["workers r2", "bucket", "R2"], ["r2", "bucket", "R2"], ["kv", "table", "KV"], ["d1", "database", "D1"],
    ["pages", "cf.pages", "Pages"], ["dns", "globe", "DNS"], ["workers", "cf.workers", "Workers"]
  ];
  for (const [match, icon, label] of products) {
    if (!lower.includes(match)) continue;
    // Workers has several parts (Scripts, Routes, Tail): name the part, or two tiles would read the same.
    // "Individual Workers Editor" edits the scripts it is scoped to.
    const part = label !== "Workers" ? "" : /^individual workers/.test(lower) ? "Script"
      : permission.replace(/^Workers\s*/i, "").replace(/\s*(Read|Write|Edit|Editor)$/i, "");
    return part ? { icon, label, sub: part, write } : { icon, label, write };
  }
  return { icon: "cf.cloudflare", label: permission.replace(/ (Read|Write|Edit)$/, ""), write };
}

// STRIPE_KEY -> STRIPE, DATABASE_URL -> DATABASE: the word under the icon; the whole name goes under it.
export function shortKey(name: string): string {
  const first = name.split("_")[0] || name;
  return first.length > 9 ? `${first.slice(0, 8)}…` : first;
}

export function cloudflareItems(policies: Pick<CloudflarePolicy, "permissions">[]): PermissionItem[] {
  return policies.flatMap((p) => p.permissions.map(cloudflareItem));
}

// Every item of a manifest, in the approval page's order; the same product twice is shown once (with a pen if any
// of them writes).
export function permissionItems(manifest: Manifest): PermissionItem[] {
  const out: PermissionItem[] = [];
  for (const id of manifest.gateway?.providers ?? []) out.push(providerItem(id));
  for (const aud of manifest.jwt?.audiences ?? []) {
    out.push(aud.includes("npm") ? { icon: "brand.npm", label: "npm", sub: aud } : { icon: "seal", label: "JWT", sub: aud });
  }
  out.push(...cloudflareItems(manifest.cloudflare ?? []));
  for (const tag of manifest.tailscale?.tags ?? []) out.push({ icon: "brand.tailscale", label: tag.replace(/^tag:/, "") });
  for (const name of [...(manifest.seal?.names ?? []), ...(manifest.seal?.keys ?? []).map((k) => k.name)]) out.push({ icon: "lock", label: name });
  for (const service of Object.keys(manifest.read?.keys ?? {}).sort()) {
    for (const key of manifest.read.keys[service]) out.push({ icon: "key", label: shortKey(key), sub: key });
  }
  const seen = new Map<string, PermissionItem>();
  for (const item of out) {
    const id = `${item.icon}\u0000${item.label}\u0000${item.sub ?? ""}`;
    const had = seen.get(id);
    if (had) had.write = had.write || item.write;
    else seen.set(id, { ...item });
  }
  return [...seen.values()];
}

// The agent's face, as the app's group chat shows it: our naming puts the agent first (claude-…, codex-…).
export function agentAvatar(env: string): string {
  const lower = env.toLowerCase();
  if (lower.startsWith("claude")) return "claude";
  if (lower.startsWith("codex") || lower.startsWith("openai")) return "codex";
  if (lower.startsWith("gemini")) return "gemini";
  return "terminal";
}
