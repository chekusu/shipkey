import { Command } from "commander";
import { basename, join, resolve } from "path";
import { readFile } from "fs/promises";
import { mergeEnvContent, writeSecretFile } from "../env-writer";
import { scan } from "../scanner";
import type { ScanResult } from "../scanner/types";
import { getBackend } from "../backends";
import { guessProvider } from "../providers";
import { fieldProviders, resolveProjectContext } from "../config";
import type { ShipkeyConfig } from "../config";
import { TICK, CROSS, ARROW } from "../symbols";

const ENV_ALIASES: Record<string, string> = { production: "prod", development: "dev" };

/**
 * The environment an env file belongs to by its name, or null when it serves any:
 * `.env.production.local` and `.dev.vars.production` → "prod", `.env.development` → "dev",
 * `.env.staging` → "staging"; `.env`, `.env.local` and `.dev.vars` → null.
 */
export function envOfFile(path: string): string | null {
  const name = basename(path);
  const match = /^\.(?:env|dev\.vars)\.(.+)$/.exec(name);
  if (!match) return null;
  const tag = match[1].replace(/\.local$/, "");
  if (!tag || tag === "local") return null;
  return ENV_ALIASES[tag] ?? tag;
}

/** A value that points into the vault instead of being the secret itself. */
export function isReference(value: string): boolean {
  return value.startsWith("op://");
}

export interface PushEntry {
  key: string;
  value: string;
  provider: string;
  source: string;
}

/**
 * What `push` stores for one environment.
 *
 * - A file named for another environment is left out: `push -e dev` must not store what
 *   `.env.production.local` holds.
 * - A file named for this environment wins over a general one for the same key.
 * - A key goes to the provider shipkey.json lists it under, so that sync and rotate find it;
 *   the name-based guess is only for keys the config does not know.
 * - A value that is already a reference into the vault (`op://…`) is not a secret to store;
 *   such keys are returned apart.
 */
export function collectPushEntries(
  result: ScanResult,
  env: string,
  config: ShipkeyConfig | null,
): { entries: PushEntry[]; warnings: string[]; references: { key: string; source: string }[] } {
  const providers = fieldProviders(config);
  // Per key, the entry that wins: a value to store, or a reference (nothing to store).
  const chosen = new Map<string, { rank: number; source: string; entry?: PushEntry }>();
  const warnings: string[] = [];

  for (const group of result.groups) {
    for (const file of group.files) {
      if (file.isTemplate) continue;
      const fileEnv = envOfFile(file.path);
      if (fileEnv !== null && fileEnv !== env) continue;
      const rank = fileEnv === null ? 0 : 1;
      for (const v of file.vars) {
        if (!v.value) continue;
        const previous = chosen.get(v.key);
        if (previous && previous.rank > rank) continue;
        if (isReference(v.value)) {
          // A reference in this environment's own file outranks a value in a general file: that value is
          // an older copy, and storing it would overwrite what the reference points at. Among files of
          // equal standing a value still wins, since it has not been stored yet.
          if (!previous || previous.rank < rank || !previous.entry) chosen.set(v.key, { rank, source: file.path });
          continue;
        }
        if (previous?.entry && previous.rank === rank && previous.entry.value !== v.value) {
          warnings.push(`${v.key} differs between ${previous.source} and ${file.path}; using ${file.path}`);
        }
        chosen.set(v.key, {
          rank,
          source: file.path,
          entry: { key: v.key, value: v.value, provider: providers.get(v.key) ?? guessProvider(v.key), source: file.path },
        });
      }
    }
  }

  const entries: PushEntry[] = [];
  const references: { key: string; source: string }[] = [];
  for (const [key, { entry, source }] of chosen) {
    if (entry) entries.push(entry);
    else references.push({ key, source });
  }
  return { entries, warnings, references };
}

/**
 * After a push: replace, in the project's env files, each value that is now in the vault by its
 * reference, so that the secret no longer sits in the repository's directory. Only a value equal
 * to the one stored is replaced, and only in files of this environment; everything else in the
 * file stays. Returns the files changed.
 */
export async function replaceWithReferences(
  projectRoot: string,
  result: ScanResult,
  env: string,
  refs: Map<string, { value: string; ref: string }>,
): Promise<string[]> {
  const changed: string[] = [];
  for (const group of result.groups) {
    for (const file of group.files) {
      if (file.isTemplate) continue;
      const fileEnv = envOfFile(file.path);
      if (fileEnv !== null && fileEnv !== env) continue;
      const updates: Record<string, string> = {};
      for (const v of file.vars) {
        const stored = refs.get(v.key);
        if (stored && v.value === stored.value) updates[v.key] = stored.ref;
      }
      if (Object.keys(updates).length === 0) continue;
      const path = join(projectRoot, file.path);
      await writeSecretFile(path, mergeEnvContent(await readFile(path, "utf-8"), updates));
      changed.push(file.path);
    }
  }
  return changed;
}

export const pushCommand = new Command("push")
  .description("Push env values from local files to your password manager")
  .option("-e, --env <env>", "environment (dev/prod)", "prod")
  .option("--vault <vault>", "Vault or folder name (defaults to shipkey.json vault, then \"shipkey\")")
  .option("--project <name>", "project name (defaults to shipkey.json project, then the directory name)")
  .option(
    "--references",
    "then replace the pushed values in the local env files by op:// references, so no secret stays on disk (1Password)",
  )
  .argument("[dir]", "project directory", ".")
  .action(async (dir: string, opts) => {
    const projectRoot = resolve(dir);
    const ctx = await resolveProjectContext(projectRoot, opts);
    const { project, vault } = ctx;
    const env = opts.env;
    const backend = getBackend(ctx.backend);

    if (!(await backend.isAvailable())) {
      console.error(
        `Error: ${backend.name} CLI not available. Run 'shipkey status' to see what is missing.`
      );
      process.exit(1);
    }

    console.log(`Scanning ${projectRoot}...\n`);
    const scanResult = await scan(projectRoot);
    const { entries, warnings } = collectPushEntries(scanResult, env, ctx.config);

    if (entries.length === 0) {
      console.log(`No env values found to push for ${project}.${env}. Only template files, or files of another environment?`);
      return;
    }
    for (const warning of warnings) console.warn(`  ! ${warning}`);

    console.log(`Pushing ${entries.length} keys to ${backend.name} as ${project}.${env}...\n`);

    let failed = 0;
    const pushed = new Map<string, { value: string; ref: string }>();
    for (const entry of entries) {
      try {
        const ref = { vault, provider: entry.provider, project, env, field: entry.key };
        await backend.write({ ref, value: entry.value });
        console.log(`  ${TICK} ${entry.key} ${ARROW} ${backend.name}`);
        const inline = backend.buildInlineRef?.(ref);
        if (inline) pushed.set(entry.key, { value: entry.value, ref: inline });
      } catch (err) {
        failed++;
        console.error(
          `  ${CROSS} ${entry.key} — ${err instanceof Error ? err.message : err}`
        );
      }
    }

    if (failed > 0) {
      console.error(`\n${failed} of ${entries.length} keys were not saved to vault: ${vault}`);
      process.exitCode = 1;
      return;
    }
    console.log(`\nDone. Saved to vault: ${vault}`);

    if (opts.references) {
      if (pushed.size === 0) {
        console.log(`\n${backend.name} has no references an env file can hold; the local files were left as they are.`);
        return;
      }
      const changed = await replaceWithReferences(projectRoot, scanResult, env, pushed);
      for (const file of changed) console.log(`  ${TICK} ${file}: values replaced by references`);
      if (changed.length > 0) {
        console.log(`\nRun your commands through 1Password so they get the values: op run --env-file ${changed[0]} -- <command>`);
      }
    } else if (pushed.size > 0) {
      console.log(`The values are still in your local env files. shipkey push --references replaces them by references.`);
    }
  });
