import { Command } from "commander";
import { resolve } from "path";
import { getBackend } from "../backends";
import type { SecretBackend } from "../backends/types";
import { configuredSecretRefs, fieldProviders, resolveProjectContext } from "../config";
import type { ShipkeyConfig } from "../config";
import { scan } from "../scanner";
import type { ScanResult } from "../scanner/types";
import { itemTitle } from "@shipkey/core";
import { Ledger, ledgerKey } from "../ledger";
import type { SyncTarget, TargetStatus } from "../targets/types";
import { collectPushEntries, isReference } from "./push";
import { readDestinationSecrets, TARGETS } from "./sync";
import { TICK, CROSS, BULLET } from "../symbols";

export type LocalState = "in_vault" | "not_in_vault" | "differs" | "reference";
export type DestinationState = "in_sync" | "stale" | "missing" | "unknown" | "unreadable";

export interface StatusReport {
  project: string;
  env: string;
  vault: string;
  backend: { name: string; status: "not_installed" | "not_logged_in" | "ready" };
  /** Configured field → whether the vault holds it for this environment. */
  fields: { provider: string; field: string; stored: boolean }[];
  /** Keys found in local env files, compared with the vault. Never their values. */
  local: { key: string; source: string; state: LocalState }[];
  /** Env files with values that git tracks or does not ignore. */
  exposedFiles: { path: string; problem: "tracked" | "not_ignored" }[];
  targets: {
    target: string;
    status: TargetStatus | "unknown_target";
    destinations: { destination: string; secrets: { name: string; state: DestinationState; syncedAt?: string }[] }[];
  }[];
}

export interface StatusDeps {
  backend: SecretBackend;
  targets: Record<string, SyncTarget>;
  ledger: Ledger;
  scanResult: ScanResult;
  /** Says how git sees a file: "tracked", "not_ignored", or null when it is ignored or there is no repository. */
  gitState: (path: string) => Promise<"tracked" | "not_ignored" | null>;
}

/**
 * Everything `shipkey status` knows, without printing it and without any value in it.
 * With a backend that is not ready, only what needs no vault is filled in.
 */
export async function buildStatus(
  ctx: { project: string; vault: string; config: ShipkeyConfig | null },
  env: string,
  deps: StatusDeps,
): Promise<StatusReport> {
  const { backend, ledger } = deps;
  const backendStatus = await backend.checkStatus();
  const ready = backendStatus === "ready";
  const report: StatusReport = {
    project: ctx.project,
    env,
    vault: ctx.vault,
    backend: { name: backend.name, status: backendStatus },
    fields: [],
    local: [],
    exposedFiles: [],
    targets: [],
  };

  // Which env files could leak: any file with real values that a commit would pick up.
  for (const group of deps.scanResult.groups) {
    for (const file of group.files) {
      if (file.isTemplate || !file.vars.some((v) => v.value && !isReference(v.value))) continue;
      const problem = await deps.gitState(file.path);
      if (problem) report.exposedFiles.push({ path: file.path, problem });
    }
  }

  // A key counts as stored only under the provider it is read from: the same field name under another
  // item is not what sync and rotate will find.
  const at = (provider: string, field: string) => `${itemTitle(provider)}\u0000${field}`;
  const stored = new Set<string>();
  if (ready) {
    for (const ref of await backend.list(ctx.project, env, ctx.vault)) stored.add(at(ref.provider, ref.field));
  }

  const providers = fieldProviders(ctx.config);
  for (const [field, provider] of providers) {
    report.fields.push({ provider, field, stored: stored.has(at(provider, field)) });
  }

  // Local env files against the vault: what has not been moved in yet, and what has changed since.
  const { entries, references } = collectPushEntries(deps.scanResult, env, ctx.config);
  for (const { key, source } of references) report.local.push({ key, source, state: "reference" });
  for (const entry of entries) {
    let state: LocalState = "not_in_vault";
    if (ready && stored.has(at(entry.provider, entry.key))) {
      try {
        const value = await backend.read({ vault: ctx.vault, provider: entry.provider, project: ctx.project, env, field: entry.key });
        state = value === entry.value ? "in_vault" : "differs";
      } catch {
        // Listed but not readable: it cannot be said to be safely in the vault.
        state = "not_in_vault";
      }
    }
    report.local.push({ key: entry.key, source: entry.source, state });
  }

  // Destinations: is the secret there at all, and is it the value the vault holds now?
  const refMap = ctx.config ? configuredSecretRefs(ctx.config, env) : new Map();
  for (const [targetName, targetConfig] of Object.entries(ctx.config?.targets ?? {})) {
    if (!targetConfig) continue;
    const target = deps.targets[targetName];
    if (!target) {
      report.targets.push({ target: targetName, status: "unknown_target", destinations: [] });
      continue;
    }
    const targetStatus = await target.checkStatus();
    const destinations: StatusReport["targets"][number]["destinations"] = [];
    for (const [destination, secretRefs] of Object.entries(targetConfig)) {
      const names = Array.isArray(secretRefs) ? secretRefs : Object.keys(secretRefs);
      const present = targetStatus === "ready" ? ((await target.listSecrets?.(destination)) ?? null) : null;
      const values = new Map<string, string>();
      if (ready) {
        const { secrets } = await readDestinationSecrets(secretRefs, refMap, backend);
        for (const s of secrets) values.set(s.name, s.value);
      }
      destinations.push({
        destination,
        secrets: names.map((name) => {
          const entry = ledger.get(ledgerKey(ctx.project, targetName, destination, name));
          // GitHub upper-cases names; compare without case.
          if (present && !present.some((p) => p.toUpperCase() === name.toUpperCase())) return { name, state: "missing" as const };
          const value = values.get(name);
          if (ready && value === undefined) return { name, state: "unreadable" as const, syncedAt: entry?.at };
          if (!entry || entry.env !== env || value === undefined) return { name, state: "unknown" as const, syncedAt: entry?.at };
          return { name, state: ledger.fingerprint(value) === entry.fp ? ("in_sync" as const) : ("stale" as const), syncedAt: entry.at };
        }),
      });
    }
    report.targets.push({ target: targetName, status: targetStatus, destinations });
  }

  return report;
}

/** True when the report holds something to act on. "unknown" is not: it only means this machine never synced it. */
export function hasProblems(report: StatusReport): boolean {
  return (
    report.backend.status !== "ready" ||
    report.fields.some((f) => !f.stored) ||
    report.exposedFiles.some((f) => f.problem === "tracked") ||
    report.targets.some(
      (t) =>
        t.status !== "ready" ||
        t.destinations.some((d) => d.secrets.some((s) => s.state === "stale" || s.state === "missing" || s.state === "unreadable")),
    )
  );
}

const BACKEND_HINT: Record<string, string> = {
  "1Password:not_installed": "install the 1Password CLI: https://developer.1password.com/docs/cli/get-started/",
  "1Password:not_logged_in": "turn on the CLI integration in the 1Password app (Settings > Developer), or set OP_SERVICE_ACCOUNT_TOKEN",
  "Bitwarden:not_installed": "install the Bitwarden CLI: https://bitwarden.com/help/cli/",
  "Bitwarden:not_logged_in": "run `bw login`, then `bw unlock` and export BW_SESSION",
};

const DESTINATION_TEXT: Record<DestinationState, string> = {
  in_sync: "in sync",
  stale: "STALE: the vault changed after the last sync",
  missing: "MISSING at the destination",
  unknown: "not known (never synced from this machine)",
  unreadable: "cannot be read from the vault",
};

export function printStatus(report: StatusReport, log: (line: string) => void = console.log): void {
  const mark = (ok: boolean) => (ok ? TICK : CROSS);
  log(`${report.project}.${report.env}  (vault: ${report.vault})\n`);

  const backendReady = report.backend.status === "ready";
  log(`  ${mark(backendReady)} ${report.backend.name}: ${report.backend.status.replace(/_/g, " ")}`);
  if (!backendReady) {
    const hint = BACKEND_HINT[`${report.backend.name}:${report.backend.status}`];
    if (hint) log(`      ${hint}`);
  }

  if (report.fields.length > 0) {
    const missing = report.fields.filter((f) => !f.stored);
    log(`\n  Vault: ${report.fields.length - missing.length} of ${report.fields.length} configured keys stored`);
    if (backendReady) for (const f of missing) log(`    ${CROSS} ${f.field} (${f.provider}) — add it with: shipkey set ${f.field}`);
  }

  const notMoved = report.local.filter((l) => l.state === "not_in_vault");
  const differs = report.local.filter((l) => l.state === "differs");
  if (report.local.length > 0) {
    const refs = report.local.filter((l) => l.state === "reference").length;
    log(`\n  Local env files: ${report.local.length} keys${refs ? `, ${refs} already references` : ""}`);
    if (backendReady) {
      for (const l of notMoved) log(`    ! ${l.key} (${l.source}) is only on this disk — shipkey push stores it`);
      for (const l of differs) log(`    ! ${l.key} (${l.source}) differs from the vault`);
      if (notMoved.length === 0 && differs.length === 0) log(`    ${TICK} all of them are in the vault`);
    }
  }
  for (const f of report.exposedFiles) {
    log(
      f.problem === "tracked"
        ? `    ${CROSS} ${f.path} holds values and is tracked by git`
        : `    ! ${f.path} holds values and is not in .gitignore`,
    );
  }

  for (const t of report.targets) {
    log(`\n  ${t.target}: ${t.status.replace(/_/g, " ")}`);
    for (const d of t.destinations) {
      log(`    ${d.destination}`);
      for (const s of d.secrets) {
        const when = s.syncedAt && s.state !== "missing" ? `, last synced ${s.syncedAt.slice(0, 10)}` : "";
        log(`      ${s.state === "in_sync" ? TICK : s.state === "unknown" ? BULLET : CROSS} ${s.name}: ${DESTINATION_TEXT[s.state]}${when}`);
      }
    }
  }
  if (report.targets.some((t) => t.destinations.some((d) => d.secrets.some((s) => s.state === "stale" || s.state === "missing")))) {
    log(`\n  Run shipkey sync to bring the destinations up to date.`);
  }
}

async function git(cwd: string, args: string[]): Promise<number> {
  try {
    const proc = Bun.spawn(["git", ...args], { cwd, stdout: "ignore", stderr: "ignore" });
    return await proc.exited;
  } catch {
    return -1;
  }
}

export function gitStateIn(projectRoot: string): StatusDeps["gitState"] {
  let inside: Promise<boolean> | null = null;
  return async (path) => {
    inside ??= git(projectRoot, ["rev-parse", "--is-inside-work-tree"]).then((code) => code === 0);
    if (!(await inside)) return null;
    if ((await git(projectRoot, ["ls-files", "--error-unmatch", "--", path])) === 0) return "tracked";
    return (await git(projectRoot, ["check-ignore", "-q", "--", path])) === 0 ? null : "not_ignored";
  };
}

export const statusCommand = new Command("status")
  .description("Show what is ready, which keys are missing from the vault or only on this disk, and which destinations are behind")
  .option("-e, --env <env>", "environment (dev/prod)", "prod")
  .option("--vault <vault>", "Vault or folder name (defaults to shipkey.json vault, then \"shipkey\")")
  .option("--project <name>", "project name (defaults to shipkey.json project, then the directory name)")
  .option("--json", "print the report as JSON (names and states, never values)")
  .argument("[dir]", "project directory", ".")
  .action(async (dir: string, opts) => {
    const projectRoot = resolve(dir);
    const ctx = await resolveProjectContext(projectRoot, opts);
    const report = await buildStatus(ctx, opts.env, {
      backend: getBackend(ctx.backend),
      targets: TARGETS,
      ledger: await Ledger.open(),
      scanResult: await scan(projectRoot),
      gitState: gitStateIn(projectRoot),
    });
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else printStatus(report);
    if (hasProblems(report)) process.exitCode = 1;
  });
