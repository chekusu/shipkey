import { Command } from "commander";
import { resolve } from "path";
import { getBackend } from "../backends";
import type { SecretBackend, SecretRef } from "../backends/types";
import { GitHubTarget } from "../targets/github";
import { TICK, CROSS, ARROW } from "../symbols";
import { CloudflareTarget } from "../targets/cloudflare";
import type { SyncTarget } from "../targets/types";
import { loadConfig, configuredSecretRefs } from "../config";
import type { TargetConfig } from "../config";
import { Ledger, ledgerKey } from "../ledger";

/** Said once per run, on stderr, where a command keeps long-lived copies that the issuer and gateway make unnecessary. */
export const GITHUB_LEGACY_NOTE =
  "Note: GitHub secrets are long-lived copies. A workflow can get short-lived credentials from the shipkey issuer instead (CI rules, no stored secret). Keep this for secrets the issuer cannot mint.";

export const TARGETS: Record<string, SyncTarget> = {
  github: new GitHubTarget(),
  cloudflare: new CloudflareTarget(),
};

type Secret = { name: string; value: string };
type Failure = { name: string; error: string };

function canReadRaw(backend: SecretBackend): backend is SecretBackend & { readRaw(ref: string): Promise<string> } {
  return typeof (backend as { readRaw?: unknown }).readRaw === "function";
}

/**
 * Read what one destination lists.
 *
 * - `["FIELD", …]`: each name is a field under `providers`, set at the destination under that name.
 * - `{ "NAME": "op://…" }`: NAME gets what the reference holds (1Password only).
 * - `{ "NAME": "FIELD" }`: NAME gets the configured field FIELD, so a destination can use another name.
 */
export async function readDestinationSecrets(
  secretRefs: string[] | Record<string, string>,
  refMap: Map<string, SecretRef>,
  backend: SecretBackend,
): Promise<{ secrets: Secret[]; failed: Failure[] }> {
  const secrets: Secret[] = [];
  const failed: Failure[] = [];
  const wanted: [name: string, source: string][] = Array.isArray(secretRefs)
    ? secretRefs.map((name) => [name, name])
    : Object.entries(secretRefs);

  for (const [name, source] of wanted) {
    try {
      if (source.startsWith("op://")) {
        if (Array.isArray(secretRefs)) {
          throw new Error(`a list takes field names; write { "SECRET_NAME": "${source}" } to use a reference`);
        }
        if (!canReadRaw(backend)) throw new Error(`op:// references need the 1Password backend, not ${backend.name}`);
        secrets.push({ name, value: await backend.readRaw(source) });
        continue;
      }
      // A value that is no configured field falls back to the name, as older configs relied on.
      const ref = refMap.get(source) ?? refMap.get(name);
      if (!ref) {
        throw new Error(`Cannot resolve secret "${source}". Ensure it's configured in providers in shipkey.json.`);
      }
      secrets.push({ name, value: await backend.read(ref) });
    } catch (err) {
      failed.push({ name, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { secrets, failed };
}

export async function syncTarget(
  target: SyncTarget,
  config: TargetConfig,
  refMap: Map<string, SecretRef>,
  backend: SecretBackend,
  /** When given, each secret a destination took is noted, so `shipkey status` can tell when it falls behind the vault. */
  record?: { ledger: Ledger; project: string; target: string; env: string }
): Promise<number> {
  console.log(`Syncing to ${target.name}...\n`);

  const status = await target.checkStatus();
  if (status !== "ready") {
    console.error(`Error: ${target.installHint(status)}`);
    // Every secret of this target stays unsynced: count them, so callers that add up failures see them all.
    return Object.values(config).reduce(
      (n, refs) => n + (Array.isArray(refs) ? refs.length : Object.keys(refs).length),
      0,
    ) || 1;
  }

  let totalSynced = 0;
  let totalFailed = 0;

  for (const [destination, secretRefs] of Object.entries(config)) {
    const { secrets, failed } = await readDestinationSecrets(secretRefs, refMap, backend);
    for (const { name, error } of failed) {
      console.error(`  ${CROSS} ${name} — ${error}`);
      totalFailed++;
    }

    if (secrets.length === 0) continue;

    let result;
    try {
      result = await target.sync(secrets, destination);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result = { success: [], failed: secrets.map(({ name }) => ({ name, error })) };
    }

    for (const name of result.success) {
      console.log(`  ${TICK} ${name} ${ARROW} ${destination}`);
      totalSynced++;
      const sent = secrets.find((s) => s.name === name);
      if (record && sent) {
        record.ledger.record(ledgerKey(record.project, record.target, destination, name), sent.value, record.env);
      }
    }
    for (const { name, error } of result.failed) {
      console.error(`  ${CROSS} ${name} ${ARROW} ${destination} — ${error}`);
      totalFailed++;
    }
  }

  if (totalFailed > 0) {
    console.log(`\n  Done. ${totalSynced} synced, ${totalFailed} failed.\n`);
  } else {
    console.log(`\n  Done. ${totalSynced} secrets synced.\n`);
  }
  return totalFailed;
}

export const syncCommand = new Command("sync")
  .description(
    "Send secrets from the vault to where they must live (Cloudflare Workers; GitHub Actions is legacy)"
  )
  .argument("[target]", "target platform (github, cloudflare)")
  .argument("[dir]", "project directory", ".")
  .option("-e, --env <env>", "environment whose values are synced (dev/prod)", "prod")
  .action(async (targetArg: string | undefined, dir: string, opts: { env: string }) => {
    const projectRoot = resolve(dir);
    const config = await loadConfig(projectRoot);

    if (!config.targets) {
      console.error(
        'No "targets" configured in shipkey.json. Add a targets section to sync secrets.'
      );
      process.exit(1);
    }

    const backend = getBackend(config.backend);
    if (!(await backend.isAvailable())) {
      console.error(
        `Error: ${backend.name} CLI not available. Run 'shipkey status' to see what is missing.`
      );
      process.exit(1);
    }

    const refMap = configuredSecretRefs(config, opts.env);
    const ledger = await Ledger.open();

    // Determine which targets to sync
    const targetNames = targetArg
      ? [targetArg]
      : Object.keys(config.targets);

    for (const name of targetNames) {
      const target = TARGETS[name];
      if (!target) {
        console.error(
          `Unknown target: ${name}. Available: ${Object.keys(TARGETS).join(", ")}`
        );
        process.exitCode = 1;
        continue;
      }

      const targetConfig =
        config.targets[name as keyof typeof config.targets];
      if (!targetConfig) {
        console.log(
          `No configuration for target "${name}" in shipkey.json. Skipping.`
        );
        // Asked for by name and not there: that is a failure, not a skip.
        if (targetArg) process.exitCode = 1;
        continue;
      }

      if (name === "github") console.error(`${GITHUB_LEGACY_NOTE}\n`);
      const record = { ledger, project: config.project, target: name, env: opts.env };
      if (await syncTarget(target, targetConfig, refMap, backend, record)) process.exitCode = 1;
    }
    // Losing the ledger costs nothing but a "not known" in `shipkey status`.
    await ledger.save().catch(() => {});
  });
