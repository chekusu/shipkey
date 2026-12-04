import { Command } from "commander";
import { join, resolve } from "path";
import { writeFile } from "fs/promises";
import { getBackend } from "../backends";
import type { SecretBackend } from "../backends/types";
import { fieldProviders, resolveProjectContext } from "../config";
import type { ProjectContext, ShipkeyConfig } from "../config";
import { guessProvider } from "../providers";
import { readSecretInput } from "../prompt";
import { TICK } from "../symbols";

/**
 * Store one value in the vault and make sure shipkey.json lists the field, so that sync, rotate
 * and status know it. Returns the config to write back when it changed, else null.
 */
export async function setField(
  ctx: ProjectContext,
  env: string,
  field: string,
  value: string,
  backend: SecretBackend,
  providerOverride?: string,
): Promise<{ provider: string; config: ShipkeyConfig | null }> {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) throw new Error(`"${field}" is not a valid key name`);
  if (!value) throw new Error("No value given; nothing was stored");

  const configured = fieldProviders(ctx.config).get(field);
  if (configured && providerOverride && providerOverride !== configured) {
    throw new Error(`${field} is listed under "${configured}" in shipkey.json; move it there first, or leave out --provider`);
  }
  const provider = configured ?? providerOverride ?? guessProvider(field);

  await backend.write({ ref: { vault: ctx.vault, provider, project: ctx.project, env, field }, value });

  if (!ctx.config || configured) return { provider, config: null };
  const providers = { ...(ctx.config.providers ?? {}) };
  providers[provider] = { ...(providers[provider] ?? {}), fields: [...(providers[provider]?.fields ?? []), field] };
  return { provider, config: { ...ctx.config, providers } };
}

export const setCommand = new Command("set")
  .description("Store one key in the vault; the value is typed without echo or piped in, never an argument")
  .argument("<field>", "key name, e.g. STRIPE_SECRET_KEY")
  .argument("[dir]", "project directory", ".")
  .option("-e, --env <env>", "environment (dev/prod)", "prod")
  .option("--provider <name>", "item to store it under (defaults to shipkey.json, then a guess from the name)")
  .option("--vault <vault>", "Vault or folder name (defaults to shipkey.json vault, then \"shipkey\")")
  .option("--project <name>", "project name (defaults to shipkey.json project, then the directory name)")
  .action(async (field: string, dir: string, opts) => {
    const projectRoot = resolve(dir);
    const ctx = await resolveProjectContext(projectRoot, opts);
    const backend = getBackend(ctx.backend);
    if (!(await backend.isAvailable())) {
      console.error(`Error: ${backend.name} CLI not available. Run 'shipkey status' to see what is missing.`);
      process.exit(1);
    }

    const provider = fieldProviders(ctx.config).get(field) ?? opts.provider ?? guessProvider(field);
    const guide = ctx.config?.providers?.[provider]?.guide_url;
    if (process.stdin.isTTY && guide) console.error(`  Where to get it: ${guide}`);
    const value = await readSecretInput(`${field} for ${ctx.project}.${opts.env} (not shown)`);

    const result = await setField(ctx, opts.env, field, value, backend, opts.provider);
    console.log(`  ${TICK} ${field} stored in ${backend.name} under ${result.provider} (${ctx.project}.${opts.env})`);
    if (result.config) {
      await writeFile(join(projectRoot, "shipkey.json"), JSON.stringify(result.config, null, 2) + "\n");
      console.log(`  ${TICK} added to shipkey.json`);
    }
  });
