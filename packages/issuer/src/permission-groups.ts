// What the approval pages draw: a request's permissions in groups, as the iOS app's request sheet shows them
// (shipkey-ios App/Views/GrantView.swift): a group per kind of credential with its icon tiles under it. The tiles come
// from permissions.ts, the one mapping the mails use too; the page only names the groups (in its own language).

import type { Manifest } from "./manifest";
import { cloudflareItem, type PermissionItem, providerItem, shortKey } from "./permissions";

export type GroupKind = "gateway" | "jwt" | "cloudflare" | "tailscale" | "seal" | "reads";

export interface PermissionGroup {
  kind: GroupKind;
  detail?: string;   // the Cloudflare scope, the service a key is read from
  count?: number;    // how many Workers a "worker" scope covers
  items: PermissionItem[];
}

interface Policy { scope: string; bucket?: string; workers?: string[]; permissions: string[] }

// The same product twice in a group is one tile, with the pen if either may write.
function merged(items: PermissionItem[]): PermissionItem[] {
  const seen = new Map<string, PermissionItem>();
  for (const item of items) {
    const id = `${item.icon}\u0000${item.label}\u0000${item.sub ?? ""}`;
    const had = seen.get(id);
    if (had) had.write = had.write || item.write;
    else seen.set(id, { ...item });
  }
  return [...seen.values()];
}

export function cloudflareGroups(policies: Policy[] | null | undefined): PermissionGroup[] {
  return (policies ?? []).map((p) => ({
    kind: "cloudflare" as const,
    detail: p.scope + (p.bucket ? ` ${p.bucket}` : ""),
    ...(p.scope === "worker" ? { count: p.workers?.length ?? 0 } : {}),
    items: merged(p.permissions.map(cloudflareItem))
  }));
}

export function permissionGroups(manifest: Manifest | null | undefined): PermissionGroup[] {
  if (!manifest) return [];
  const groups: PermissionGroup[] = [];
  const add = (group: PermissionGroup) => { if (group.items.length) groups.push({ ...group, items: merged(group.items) }); };
  add({ kind: "gateway", items: (manifest.gateway?.providers ?? []).map(providerItem) });
  add({ kind: "jwt", items: (manifest.jwt?.audiences ?? []).map((aud) =>
    aud.includes("npm") ? { icon: "brand.npm", label: "npm", sub: aud } : { icon: "seal", label: "JWT", sub: aud }) });
  groups.push(...cloudflareGroups(manifest.cloudflare));
  add({ kind: "tailscale", items: (manifest.tailscale?.tags ?? []).map((tag) => ({ icon: "brand.tailscale", label: tag.replace(/^tag:/, "") })) });
  // "profile@3 +@2 · env": the name under the icon, the versions and scope in full where there is room.
  add({ kind: "seal", items: [
    ...(manifest.seal?.names ?? []).map((name) => ({ icon: "lock", label: name })),
    ...(manifest.seal?.keys ?? []).map((k) => ({
      icon: "lock", label: k.name,
      sub: `${k.name}@${k.version}${(k.previous ?? []).map((old) => ` +@${old.version}`).join("")}${k.scope === "env" ? " · env" : ""}`
    }))
  ] });
  for (const service of Object.keys(manifest.read?.keys ?? {}).sort()) {
    add({ kind: "reads", detail: service, items: manifest.read.keys[service].map((key) => ({ icon: "key", label: shortKey(key), sub: key })) });
  }
  return groups;
}
