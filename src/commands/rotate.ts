import { Command } from "commander";
import { resolve, join } from "path";
import { homedir } from "os";
import { mkdir, writeFile } from "fs/promises";
import { getBackend } from "../backends";
import type { SecretBackend } from "../backends/types";
import { loadConfig, configuredSecretRefs } from "../config";
import type { ShipkeyConfig, TargetConfig } from "../config";
import { getRotator } from "../rotators";
import type { Rotator } from "../rotators/types";
import { TARGETS, syncTarget } from "./sync";
import { TICK, CROSS } from "../symbols";

/** Keep only the destinations of a target that carry this field. */
export function targetsForField(config: ShipkeyConfig, field: string): Record<string, TargetConfig> {
  const out: Record<string, TargetConfig> = {};
  for (const [name, targetConfig] of Object.entries(config.targets ?? {})) {
    if (!targetConfig) continue;
    const picked: TargetConfig = {};
    for (const [dest, refs] of Object.entries(targetConfig)) {
      if (Array.isArray(refs)) {
        if (refs.includes(field)) picked[dest] = [field];
      } else if (field in refs) {
        picked[dest] = { [field]: refs[field] };
      }
    }
    if (Object.keys(picked).length) out[name] = picked;
  }
  return out;
}

async function saveRecovery(field: string, value: string): Promise<string> {
  const dir = join(homedir(), ".shipkey", "recovery");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${field}.${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await writeFile(file, value, { mode: 0o600 });
  return file;
}

export interface RotateDeps {
  backend: SecretBackend;
  rotator: Rotator;
  syncAll: (targets: Record<string, TargetConfig>) => Promise<number>;
  log?: (line: string) => void;
}

/** Returns 0 on success. The new value never reaches the log. */
export async function rotateField(config: ShipkeyConfig, field: string, env: string, deps: RotateDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const spec = config.rotation?.[field];
  if (!spec) throw new Error(`No rotation configured for ${field} in shipkey.json`);
  const refs = configuredSecretRefs(config, env);
  const ref = refs.get(field);
  if (!ref) throw new Error(`${field} is not a configured provider field`);

  const options = { ...(spec.options ?? {}) };
  if (spec.admin_field) {
    const adminRef = refs.get(spec.admin_field);
    if (!adminRef) throw new Error(`admin_field ${spec.admin_field} is not a configured provider field`);
    options.admin_token = await deps.backend.read(adminRef);
  }

  const current = await deps.backend.read(ref);
  const result = await deps.rotator.rotate(current, options);
  log(`  ${TICK} ${field}: ${result.note}`);

  let saved = false;
  for (let attempt = 1; attempt <= 3 && !saved; attempt++) {
    try {
      await deps.backend.write({ ref, value: result.value });
      saved = true;
    } catch (err) {
      if (attempt === 3) {
        const file = await saveRecovery(field, result.value);
        log(`  ${CROSS} could not save the new ${field} to ${deps.backend.name}: ${err instanceof Error ? err.message : err}`);
        log(`    The new value is in ${file} (mode 600). Save it, then delete that file.`);
        return 1;
      }
    }
  }
  log(`  ${TICK} saved to ${deps.backend.name}`);

  const failed = await deps.syncAll(targetsForField(config, field));
  if (failed > 0) {
    log(`  ${CROSS} ${failed} target(s) did not get the new ${field}; the old one ${result.revokeOld ? "stays valid" : "may already be revoked"}. Run shipkey sync.`);
    return 1;
  }
  if (result.revokeOld) {
    await result.revokeOld();
    log(`  ${TICK} old ${field} revoked`);
  }
  return 0;
}

export const rotateCommand = new Command("rotate")
  .description("Replace a secret with a fresh one at its provider, save it, and sync it to its targets")
  .argument("<field>", "field to rotate, e.g. CLOUDFLARE_API_TOKEN")
  .argument("[dir]", "project directory", ".")
  .option("-e, --env <env>", "environment (dev/prod)", "prod")
  .action(async (field: string, dir: string, opts) => {
    const config = await loadConfig(resolve(dir));
    const backend = getBackend(config.backend);
    if (!(await backend.isAvailable())) {
      console.error(`Error: ${backend.name} CLI not available.`);
      process.exit(1);
    }
    const spec = config.rotation?.[field];
    if (!spec) {
      console.error(`No rotation configured for ${field}. Add it under "rotation" in shipkey.json.`);
      process.exit(1);
    }
    console.log(`Rotating ${field}...\n`);
    const refMap = configuredSecretRefs(config, opts.env);
    const code = await rotateField(config, field, opts.env, {
      backend,
      rotator: getRotator(spec.rotator),
      syncAll: async (targets) => {
        let failed = 0;
        for (const [name, targetConfig] of Object.entries(targets)) {
          const target = TARGETS[name];
          if (!target) { console.error(`  ${CROSS} unknown target ${name}`); failed++; continue; }
          failed += await syncTarget(target, targetConfig, refMap, backend);
        }
        return failed;
      },
    });
    if (code) process.exitCode = code;
  });
