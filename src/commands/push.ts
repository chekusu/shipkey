import { Command } from "commander";
import { basename, resolve } from "path";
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
 */
export function collectPushEntries(
  result: ScanResult,
  env: string,
  config: ShipkeyConfig | null,
): { entries: PushEntry[]; warnings: string[] } {
  const providers = fieldProviders(config);
  const chosen = new Map<string, PushEntry & { rank: number }>();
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
        if (previous && previous.rank === rank && previous.value !== v.value) {
          warnings.push(`${v.key} differs between ${previous.source} and ${file.path}; using ${file.path}`);
        }
        chosen.set(v.key, {
          key: v.key,
          value: v.value,
          provider: providers.get(v.key) ?? guessProvider(v.key),
          source: file.path,
          rank,
        });
      }
    }
  }

  return { entries: [...chosen.values()].map(({ rank: _rank, ...entry }) => entry), warnings };
}

export const pushCommand = new Command("push")
  .description("Push env values from local files to your password manager")
  .option("-e, --env <env>", "environment (dev/prod)", "prod")
  .option("--vault <vault>", "Vault or folder name (defaults to shipkey.json vault, then \"shipkey\")")
  .option("--project <name>", "project name (defaults to shipkey.json project, then the directory name)")
  .argument("[dir]", "project directory", ".")
  .action(async (dir: string, opts) => {
    const projectRoot = resolve(dir);
    const ctx = await resolveProjectContext(projectRoot, opts);
    const { project, vault } = ctx;
    const env = opts.env;
    const backend = getBackend(ctx.backend);

    if (!(await backend.isAvailable())) {
      console.error(
        `Error: ${backend.name} CLI not available. Run 'shipkey setup' for installation instructions.`
      );
      process.exit(1);
    }

    console.log(`Scanning ${projectRoot}...\n`);
    const { entries, warnings } = collectPushEntries(await scan(projectRoot), env, ctx.config);

    if (entries.length === 0) {
      console.log(`No env values found to push for ${project}.${env}. Only template files, or files of another environment?`);
      return;
    }
    for (const warning of warnings) console.warn(`  ! ${warning}`);

    console.log(`Pushing ${entries.length} keys to ${backend.name} as ${project}.${env}...\n`);

    let failed = 0;
    for (const entry of entries) {
      try {
        await backend.write({
          ref: {
            vault,
            provider: entry.provider,
            project,
            env,
            field: entry.key,
          },
          value: entry.value,
        });
        console.log(`  ${TICK} ${entry.key} ${ARROW} ${backend.name}`);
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
  });
