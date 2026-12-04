import { readFile } from "fs/promises";
import { basename, join } from "path";

export interface PermissionHint {
  permission: string;
  source: string;
}

export interface ProviderConfig {
  fields: string[];
  guide_url?: string;
  guide?: string;
  permissions?: PermissionHint[];
}

export interface TargetConfig {
  [destination: string]: string[] | Record<string, string>;
}

export interface RotationConfig {
  /** Rotator name, e.g. "cloudflare". */
  rotator: string;
  /** Rotator options that are not secret, e.g. { "account_id": "…" }. */
  options?: Record<string, string>;
  /** Another configured field whose value is used as the rotator's admin_token. */
  admin_field?: string;
}

export interface ShipkeyConfig {
  /** Keys shipkey does not know are kept when it rewrites the file. */
  [key: string]: unknown;
  project: string;
  vault: string;
  backend?: string; // "1password" | "bitwarden", defaults to "1password"
  providers?: Record<string, ProviderConfig>;
  targets?: {
    github?: TargetConfig;
    cloudflare?: TargetConfig;
  };
  /** Field name → how to rotate it with `shipkey rotate`. */
  rotation?: Record<string, RotationConfig>;
}

function isMissing(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

/**
 * Read and check shipkey.json. A missing file and a broken file are different errors: commands
 * that work without a config may ignore the first, never the second.
 */
export async function loadConfig(dir: string): Promise<ShipkeyConfig> {
  const configPath = join(dir, "shipkey.json");
  let raw: string;
  try {
    raw = await readFile(configPath, "utf-8");
  } catch (err) {
    if (isMissing(err)) {
      throw new ConfigMissingError(`No shipkey.json in ${dir}. Run 'shipkey scan' to create it.`);
    }
    throw new Error(`Cannot read ${configPath}: ${err instanceof Error ? err.message : err}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${configPath} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  return validateConfig(parsed, configPath);
}

export class ConfigMissingError extends Error {}

/** The config, or null when there is no shipkey.json. A shipkey.json that cannot be used still throws. */
export async function loadConfigIfPresent(dir: string): Promise<ShipkeyConfig | null> {
  try {
    return await loadConfig(dir);
  } catch (err) {
    if (err instanceof ConfigMissingError) return null;
    throw err;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function validateConfig(parsed: unknown, where = "shipkey.json"): ShipkeyConfig {
  const fail = (what: string): never => {
    throw new Error(`${where}: ${what}`);
  };
  if (!isRecord(parsed)) return fail("must be a JSON object");
  if (typeof parsed.project !== "string" || !parsed.project) fail('"project" must be a non-empty string');
  if (typeof parsed.vault !== "string" || !parsed.vault) fail('"vault" must be a non-empty string');
  if (parsed.backend !== undefined && typeof parsed.backend !== "string") fail('"backend" must be a string');
  if (parsed.providers !== undefined) {
    if (!isRecord(parsed.providers)) fail('"providers" must be an object');
    for (const [name, provider] of Object.entries(parsed.providers as Record<string, unknown>)) {
      if (!isRecord(provider) || !Array.isArray(provider.fields) || provider.fields.some((f) => typeof f !== "string")) {
        fail(`providers.${name}.fields must be a list of names`);
      }
    }
  }
  if (parsed.targets !== undefined) {
    if (!isRecord(parsed.targets)) fail('"targets" must be an object');
    for (const [target, destinations] of Object.entries(parsed.targets as Record<string, unknown>)) {
      if (!isRecord(destinations)) fail(`targets.${target} must be an object of destinations`);
      for (const [dest, refs] of Object.entries(destinations as Record<string, unknown>)) {
        const ok = Array.isArray(refs)
          ? refs.every((r) => typeof r === "string")
          : isRecord(refs) && Object.values(refs).every((r) => typeof r === "string");
        if (!ok) fail(`targets.${target}["${dest}"] must be a list of names or an object of name: reference`);
      }
    }
  }
  if (parsed.rotation !== undefined && !isRecord(parsed.rotation)) fail('"rotation" must be an object');
  return parsed as unknown as ShipkeyConfig;
}

/** Field name → the provider it is configured under. */
export function fieldProviders(config: ShipkeyConfig | null | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const [provider, entry] of Object.entries(config?.providers ?? {})) {
    for (const field of entry.fields) if (!map.has(field)) map.set(field, provider);
  }
  return map;
}

export interface ProjectContext {
  config: ShipkeyConfig | null;
  project: string;
  vault: string;
  backend: string;
}

/**
 * What every command stores under and reads from: the flag, else shipkey.json, else the default.
 * push, pull and list used the directory name and the vault "shipkey" even when shipkey.json said
 * otherwise, so they did not see what setup, sync and rotate had stored.
 */
export async function resolveProjectContext(
  projectRoot: string,
  opts: { project?: string; vault?: string } = {},
): Promise<ProjectContext> {
  const config = await loadConfigIfPresent(projectRoot);
  return {
    config,
    project: opts.project || config?.project || basename(projectRoot),
    vault: opts.vault || config?.vault || "shipkey",
    backend: config?.backend || "1password",
  };
}

import type { SecretBackend, SecretRef } from "./backends/types";

export function configuredSecretRefs(config: ShipkeyConfig, env = "prod"): Map<string, SecretRef> {
  const refs = new Map<string, SecretRef>();
  for (const [provider, entry] of Object.entries(config.providers ?? {})) {
    for (const field of entry.fields) {
      refs.set(field, { vault: config.vault, project: config.project, env, provider, field });
    }
  }
  return refs;
}

/**
 * Build a map of env key → inline reference (e.g. op:// URI).
 * For backends that don't support inline refs (e.g. Bitwarden), values will be null.
 */
export function buildSecretRefMap(
  config: ShipkeyConfig,
  backend: SecretBackend,
  env = "prod"
): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const [field, ref] of configuredSecretRefs(config, env)) {
    map.set(field, backend.buildInlineRef?.(ref) ?? null);
  }
  return map;
}

/** @deprecated Use buildSecretRefMap instead */
export function buildEnvKeyToOpRef(
  config: ShipkeyConfig,
  env = "prod"
): Map<string, string> {
  const map = new Map<string, string>();
  if (!config.providers) return map;

  for (const [providerName, provider] of Object.entries(config.providers)) {
    for (const field of provider.fields) {
      const opRef = `op://${config.vault}/${providerName}/${config.project}-${env}/${field}`;
      map.set(field, opRef);
    }
  }
  return map;
}

/**
 * Bring what a scan found into an existing config. The existing file wins wherever it already
 * says something: its vault, backend, rotation, any key shipkey does not know, where each field
 * lives, and every destination it lists.
 */
export function mergeConfigs(existing: ShipkeyConfig, scanned: ShipkeyConfig): ShipkeyConfig {
  const { project, vault, backend, providers: _p, targets: _t, ...rest } = existing;
  const merged: ShipkeyConfig = { project, vault, ...(backend ? { backend } : {}) };

  const existingProviders = existing.providers ?? {};
  const scannedProviders = scanned.providers ?? {};
  // A field the person moved to another provider stays there: the scan only guesses from the name.
  const placed = fieldProviders(existing);
  const mergedProviders: NonNullable<ShipkeyConfig["providers"]> = {};

  for (const name of new Set([...Object.keys(existingProviders), ...Object.keys(scannedProviders)])) {
    const ep = existingProviders[name];
    const sp = scannedProviders[name];
    const newFields = (sp?.fields ?? []).filter((f) => !placed.has(f));

    if (ep) {
      mergedProviders[name] = {
        ...ep,
        fields: [...new Set([...ep.fields, ...newFields])],
        ...(sp?.permissions && sp.permissions.length > 0 ? { permissions: sp.permissions } : {}),
      };
    } else if (sp && newFields.length > 0) {
      mergedProviders[name] = { ...sp, fields: newFields };
    }
  }
  if (Object.keys(mergedProviders).length > 0) merged.providers = mergedProviders;

  const mergedTargets: NonNullable<ShipkeyConfig["targets"]> = {};
  for (const key of new Set([...Object.keys(existing.targets ?? {}), ...Object.keys(scanned.targets ?? {})])) {
    const existingTarget = (existing.targets as Record<string, TargetConfig | undefined> | undefined)?.[key] ?? {};
    const scannedTarget = (scanned.targets as Record<string, TargetConfig | undefined> | undefined)?.[key] ?? {};
    const mergedTarget: TargetConfig = {};
    for (const dest of new Set([...Object.keys(existingTarget), ...Object.keys(scannedTarget)])) {
      const eKeys = existingTarget[dest];
      const sKeys = scannedTarget[dest];
      mergedTarget[dest] =
        Array.isArray(eKeys) && Array.isArray(sKeys) ? [...new Set([...eKeys, ...sKeys])] : (eKeys ?? sKeys);
    }
    if (Object.keys(mergedTarget).length > 0) (mergedTargets as Record<string, TargetConfig>)[key] = mergedTarget;
  }
  if (Object.keys(mergedTargets).length > 0) merged.targets = mergedTargets;

  return { ...merged, ...rest };
}
