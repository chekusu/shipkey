import { Command } from "commander";
import { resolve, join } from "path";
import { homedir } from "os";
import { mkdir, writeFile, rm } from "fs/promises";
import { getBackend } from "../backends";
import type { SecretBackend } from "../backends/types";
import { loadConfig, configuredSecretRefs, fieldProviders } from "../config";
import { Ledger } from "../ledger";
import type { ShipkeyConfig, TargetConfig, RotationConfig } from "../config";
import { getRotator } from "../rotators";
import type { Rotator } from "../rotators/types";
import { TARGETS, syncTarget } from "./sync";
import { TICK, CROSS } from "../symbols";

/** True when an inline reference (op://vault/provider/project-env/FIELD) points at this field. */
function refPointsAt(ref: string, config: ShipkeyConfig, field: string, env: string): boolean {
  return ref.startsWith(`op://${config.vault}/`) && ref.endsWith(`/${config.project}-${env}/${field}`);
}

/** Keep only the destinations of a target that carry this field, by name or by inline reference. */
export function targetsForField(config: ShipkeyConfig, field: string, env = "prod"): Record<string, TargetConfig> {
  const out: Record<string, TargetConfig> = {};
  const configured = fieldProviders(config);
  for (const [name, targetConfig] of Object.entries(config.targets ?? {})) {
    if (!targetConfig) continue;
    const picked: TargetConfig = {};
    for (const [dest, refs] of Object.entries(targetConfig)) {
      if (Array.isArray(refs)) {
        if (refs.includes(field)) picked[dest] = [field];
      } else {
        // As sync reads it: an op:// reference, else the configured field the value names, else the name itself.
        const entries = Object.entries(refs).filter(([name, ref]) =>
          ref.startsWith("op://") ? refPointsAt(ref, config, field, env) : (configured.has(ref) ? ref : name) === field,
        );
        if (entries.length) picked[dest] = Object.fromEntries(entries);
      }
    }
    if (Object.keys(picked).length) out[name] = picked;
  }
  return out;
}

async function saveRecovery(field: string, value: string, dir = join(homedir(), ".shipkey", "recovery")): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${field.replace(/[^A-Za-z0-9_.-]/g, "_")}.${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await writeFile(file, value, { mode: 0o600 });
  return file;
}

export interface RotateDeps {
  backend: SecretBackend;
  rotator: Rotator;
  syncAll: (targets: Record<string, TargetConfig>) => Promise<number>;
  log?: (line: string) => void;
  /** Used instead of the field's `rotation` entry, e.g. for `--manual` on a field that has none. */
  spec?: RotationConfig;
  /** Where the new value is kept until the backend has it (default ~/.shipkey/recovery). */
  recoveryDir?: string;
}

/**
 * Returns 0 on success. The new value never reaches the log.
 *
 * The steps, and where each one leaves things when it fails:
 *  1. rotate at the provider   fails: nothing changed.
 *  2. keep the new value in a recovery file (mode 600). From here on the provider may already have
 *     dropped the old value, so the new one must not live in memory alone: a crash or Ctrl+C between
 *     steps 1 and 3 would otherwise lose the only copy.
 *  3. save to the backend      fails: the recovery file stays and is named.
 *  4. sync the targets         fails: saved, old value not revoked, `shipkey sync` finishes the job.
 *  5. revoke the old value     fails: everything uses the new value; the old one is still valid and is named.
 */
export async function rotateField(config: ShipkeyConfig, field: string, env: string, deps: RotateDeps): Promise<number> {
  const log = deps.log ?? console.log;
  const spec = deps.spec ?? config.rotation?.[field];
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

  let recovery: string | null = null;
  try {
    recovery = await saveRecovery(field, result.value, deps.recoveryDir);
  } catch {
    // No recovery file (read-only home, say): go on, the backend write below is what matters.
  }

  let saved = false;
  for (let attempt = 1; attempt <= 3 && !saved; attempt++) {
    try {
      await deps.backend.write({ ref, value: result.value });
      saved = true;
    } catch (err) {
      if (attempt === 3) {
        // The backend's error text can echo its command line, which carries the value: never print it.
        log(`  ${CROSS} could not save the new ${field} to ${deps.backend.name} (error details hidden: they can contain the value)`);
        if (recovery) {
          log(`    The new value is in ${recovery} (mode 600). Save it, then delete that file.`);
        } else {
          log(`    It could not be written to a recovery file either. Rotate ${field} again once ${deps.backend.name} works.`);
        }
        return 1;
      }
    }
  }
  log(`  ${TICK} saved to ${deps.backend.name}`);
  if (recovery) await rm(recovery, { force: true }).catch(() => {});

  let failed: number;
  try {
    failed = await deps.syncAll(targetsForField(config, field, env));
  } catch (err) {
    log(`  ${CROSS} sync stopped: ${err instanceof Error ? err.message : err}`);
    failed = 1;
  }
  if (failed > 0) {
    log(`  ${CROSS} ${failed} target(s) did not get the new ${field}; the old one ${result.revokeOld ? "stays valid" : "may already be revoked"}. Run shipkey sync.`);
    return 1;
  }
  if (result.revokeOld) {
    try {
      await result.revokeOld();
    } catch (err) {
      log(`  ${CROSS} the new ${field} is saved and synced, but the old one could not be revoked: ${err instanceof Error ? err.message : err}`);
      log(`    The old value still works. Revoke it at the provider.`);
      return 1;
    }
    log(`  ${TICK} old ${field} revoked`);
  }
  if (result.manualRevoke) {
    log(`  ! The old ${field} still works. ${result.manualRevoke}.`);
  }
  return 0;
}

export const rotateCommand = new Command("rotate")
  .description("Replace a secret with a fresh one at its provider, save it, and sync it to its targets")
  .argument("<field>", "field to rotate, e.g. CLOUDFLARE_API_TOKEN")
  .argument("[dir]", "project directory", ".")
  .option("-e, --env <env>", "environment (dev/prod)", "prod")
  .option("--manual", "you make the new key at the provider and enter it here (for providers without a rotation API)")
  .action(async (field: string, dir: string, opts) => {
    const config = await loadConfig(resolve(dir));
    const backend = getBackend(config.backend);
    if (!(await backend.isAvailable())) {
      console.error(`Error: ${backend.name} CLI not available. Run 'shipkey status' to see what is missing.`);
      process.exit(1);
    }
    const spec: RotationConfig | undefined = opts.manual
      ? { ...(config.rotation?.[field] ?? {}), rotator: "manual" }
      : config.rotation?.[field];
    if (!spec) {
      console.error(
        `No rotation configured for ${field}. Add it under "rotation" in shipkey.json, or use --manual to enter a new value yourself.`,
      );
      process.exit(1);
    }
    console.log(`Rotating ${field}...\n`);
    if (spec.rotator === "manual") {
      const provider = fieldProviders(config).get(field);
      const guide = spec.options?.guide_url ?? (provider ? config.providers?.[provider]?.guide_url : undefined);
      console.log(`  Make a new key${guide ? ` at ${guide}` : " at the provider"}, keep the old one for now, then enter the new one.`);
    }
    const refMap = configuredSecretRefs(config, opts.env);
    const ledger = await Ledger.open();
    const code = await rotateField(config, field, opts.env, {
      backend,
      spec,
      rotator: getRotator(spec.rotator),
      syncAll: async (targets) => {
        let failed = 0;
        for (const [name, targetConfig] of Object.entries(targets)) {
          const target = TARGETS[name];
          if (!target) { console.error(`  ${CROSS} unknown target ${name}`); failed++; continue; }
          failed += await syncTarget(target, targetConfig, refMap, backend, { ledger, project: config.project, target: name, env: opts.env });
        }
        await ledger.save().catch(() => {});
        return failed;
      },
    });
    if (code) process.exitCode = code;
  });
