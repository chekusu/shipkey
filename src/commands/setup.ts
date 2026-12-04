import { Command } from "commander";
import { resolve, join } from "path";
import { readFile, writeFile } from "fs/promises";
import { loadConfigIfPresent, mergeConfigs, configuredSecretRefs, validateConfig } from "../config";
import { scanProject, printScanSummary } from "../scanner/project";
import type { ShipkeyConfig } from "../config";
import { getBackend } from "../backends";
import { scan } from "../scanner";
import type { SecretBackend } from "../backends/types";
import { writeEnvFile } from "../env-writer";
import type { TargetStatus } from "../targets/types";
import { TICK } from "../symbols";
import { TARGETS, readDestinationSecrets } from "./sync";
import { collectPushEntries } from "./push";
import { itemTitle } from "@shipkey/core";

const DEFAULT_WEB_URL = "https://shipkey.dev";

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

/**
 * Who may call the local API from a browser: the wizard's own site, and pages served from this machine.
 *
 * The server stores and syncs secrets, so "any site" is not an answer: with `Access-Control-Allow-Origin: *`
 * every page open in the browser while the wizard ran could overwrite stored keys and push them to
 * GitHub and Cloudflare.
 */
export function isAllowedOrigin(origin: string, webOrigin: string): boolean {
  if (origin === webOrigin) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    // Chrome asks for this before a public site may call an address on this machine.
    "Access-Control-Allow-Private-Network": "true",
    Vary: "Origin",
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

type BackendStatus = "not_installed" | "not_logged_in" | "ready";

interface FieldStatusResult {
  statuses: Record<string, Record<string, "stored" | "missing">>;
  backendStatus: BackendStatus;
}

async function getFieldStatus(
  config: ShipkeyConfig,
  env: string,
  backend: SecretBackend
): Promise<FieldStatusResult> {
  const statuses: Record<string, Record<string, "stored" | "missing">> = {};

  if (!config.providers) return { statuses, backendStatus: "ready" };

  const backendStatus = await backend.checkStatus();

  if (backendStatus !== "ready") {
    for (const [providerName, provider] of Object.entries(config.providers)) {
      statuses[providerName] = {};
      for (const field of provider.fields) {
        statuses[providerName][field] = "missing";
      }
    }
    return { statuses, backendStatus };
  }

  // 1Password-specific optimization: batch all item reads in one pass
  if ("getAllFields" in backend) {
    const opBackend = backend as any;
    const allFields = await opBackend.getAllFields(config.vault) as Map<string, { section: string; label: string }[]>;
    const sectionName = `${config.project}-${env}`;

    for (const [providerName, provider] of Object.entries(config.providers)) {
      statuses[providerName] = {};
      // The item is stored under the provider's name without the characters op:// cannot carry.
      const itemFields = allFields.get(itemTitle(providerName)) ?? allFields.get(providerName);

      if (itemFields) {
        const storedFields = new Set<string>();
        for (const f of itemFields) {
          if (f.section === sectionName) {
            storedFields.add(f.label);
          }
        }
        for (const field of provider.fields) {
          statuses[providerName][field] = storedFields.has(field) ? "stored" : "missing";
        }
      } else {
        for (const field of provider.fields) {
          statuses[providerName][field] = "missing";
        }
      }
    }
  } else {
    // Generic approach: try reading each field
    for (const [providerName, provider] of Object.entries(config.providers)) {
      statuses[providerName] = {};
      for (const field of provider.fields) {
        try {
          await backend.read({
            vault: config.vault,
            provider: providerName,
            project: config.project,
            env,
            field,
          });
          statuses[providerName][field] = "stored";
        } catch {
          statuses[providerName][field] = "missing";
        }
      }
    }
  }

  return { statuses, backendStatus };
}

async function handleStore(
  config: ShipkeyConfig,
  env: string,
  projectRoot: string,
  body: { provider: string; fields: Record<string, string> },
  backend: SecretBackend
): Promise<{ response: Response; stored: string[] }> {
  const providerConfig = typeof body?.provider === "string" ? config.providers?.[body.provider] : undefined;
  if (!providerConfig) {
    return { response: json({ success: false, error: `Unknown provider: ${body?.provider}` }, 400), stored: [] };
  }
  if (typeof body.fields !== "object" || body.fields === null) {
    return { response: json({ success: false, error: "fields must be an object" }, 400), stored: [] };
  }

  const results: { field: string; status: "ok" | "error"; error?: string }[] = [];
  const localEnvVars: Record<string, string> = {};

  // Collect entries for batch write
  const entries: { ref: { vault: string; provider: string; project: string; env: string; field: string }; value: string }[] = [];
  for (const [field, value] of Object.entries(body.fields)) {
    // Only the fields shipkey.json lists for this provider: the page cannot add others.
    if (!providerConfig.fields.includes(field)) {
      results.push({ field, status: "error", error: `${field} is not a field of ${body.provider} in shipkey.json` });
      continue;
    }
    if (typeof value !== "string" || !value.trim()) continue;
    entries.push({
      ref: {
        vault: config.vault,
        provider: body.provider,
        project: config.project,
        env,
        field,
      },
      value,
    });
  }

  // Use batch write if backend supports it, otherwise write individually
  if ("writeMany" in backend && entries.length > 0) {
    try {
      await (backend as any).writeMany(entries);
      for (const entry of entries) {
        localEnvVars[entry.ref.field] = entry.value;
        results.push({ field: entry.ref.field, status: "ok" });
      }
    } catch (err) {
      for (const entry of entries) {
        results.push({
          field: entry.ref.field,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } else {
    for (const entry of entries) {
      try {
        await backend.write(entry);
        localEnvVars[entry.ref.field] = entry.value;
        results.push({ field: entry.ref.field, status: "ok" });
      } catch (err) {
        results.push({
          field: entry.ref.field,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  // Write to local env file
  if (Object.keys(localEnvVars).length > 0) {
    try {
      await writeEnvFile(projectRoot, localEnvVars, env);
    } catch {
      // Don't fail the whole request if local write fails
    }
  }

  return {
    response: json({ success: results.every((r) => r.status === "ok"), results }),
    stored: results.filter((r) => r.status === "ok").map((r) => r.field),
  };
}

async function handleSync(
  config: ShipkeyConfig,
  env: string,
  body: { target: string },
  backend: SecretBackend
): Promise<Response> {
  const target = typeof body?.target === "string" && Object.hasOwn(TARGETS, body.target) ? TARGETS[body.target] : undefined;
  if (!target) {
    return json({ success: false, error: `Unknown target: ${body?.target}` }, 400);
  }

  const targetConfig = config.targets?.[body.target as keyof NonNullable<ShipkeyConfig["targets"]>];
  if (!targetConfig) {
    return json({ success: false, error: `No config for target: ${body.target}` }, 400);
  }

  const status = await target.checkStatus();
  if (status !== "ready") {
    return json({ success: false, error: target.installHint(status) }, 400);
  }

  // The same reading as `shipkey sync`, so the wizard and the command cannot disagree.
  const refMap = configuredSecretRefs(config, env);
  const results: { destination: string; synced: string[]; failed: { name: string; error: string }[] }[] = [];

  for (const [destination, secretRefs] of Object.entries(targetConfig)) {
    const { secrets, failed: readFailed } = await readDestinationSecrets(secretRefs, refMap, backend);

    if (secrets.length === 0) {
      results.push({ destination, synced: [], failed: readFailed });
      continue;
    }

    let result;
    try {
      result = await target.sync(secrets, destination);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      result = { success: [], failed: secrets.map(({ name }) => ({ name, error })) };
    }
    results.push({
      destination,
      synced: result.success,
      failed: [
        ...readFailed,
        ...result.failed.map((f) => ({ name: f.name, error: f.error })),
      ],
    });
  }

  return json({
    success: results.every((r) => r.failed.length === 0),
    results,
  });
}

async function handlePush(
  config: ShipkeyConfig,
  env: string,
  projectRoot: string,
  backend: SecretBackend
): Promise<Response> {
  try {
    // The same choice of files and providers as `shipkey push`.
    const { entries } = collectPushEntries(await scan(projectRoot), env, config);

    if (entries.length === 0) {
      return json({ success: true, pushed: 0, results: [] });
    }

    const results: { field: string; provider: string; status: "ok" | "error"; error?: string }[] = [];

    for (const entry of entries) {
      try {
        await backend.write({
          ref: {
            vault: config.vault,
            provider: entry.provider,
            project: config.project,
            env,
            field: entry.key,
          },
          value: entry.value,
        });
        results.push({ field: entry.key, provider: entry.provider, status: "ok" });
      } catch (err) {
        results.push({
          field: entry.key,
          provider: entry.provider,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return json({
      success: results.every((r) => r.status === "ok"),
      pushed: results.filter((r) => r.status === "ok").length,
      total: results.length,
      results,
    });
  } catch (err) {
    return json({ success: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
}

export function startServer(
  configPath: string,
  env: string,
  projectRoot: string,
  backend: SecretBackend,
  port?: number,
  webUrl: string = process.env.SHIPKEY_WEB_URL || DEFAULT_WEB_URL
): ReturnType<typeof Bun.serve> {
  const webOrigin = new URL(webUrl).origin;

  async function reloadConfig(): Promise<ShipkeyConfig> {
    const raw = await readFile(configPath, "utf-8");
    return validateConfig(JSON.parse(raw), configPath);
  }

  // Cache status results to minimize op CLI calls (each call triggers macOS TCC prompts)
  const statusCache = new Map<string, {
    data: { field_status: Record<string, Record<string, "stored" | "missing">>; backend_status: BackendStatus; backend_name: string; target_status: Record<string, TargetStatus> };
    time: number;
  }>();
  const STATUS_CACHE_TTL = 60_000; // 60 seconds

  function invalidateStatusCache() {
    statusCache.clear();
  }

  function updateCacheFields(env: string, provider: string, fields: string[]) {
    const cached = statusCache.get(env);
    if (!cached) return;
    if (!cached.data.field_status[provider]) {
      cached.data.field_status[provider] = {};
    }
    for (const field of fields) {
      cached.data.field_status[provider][field] = "stored";
    }
    cached.time = Date.now(); // refresh TTL
  }

  async function route(req: Request, url: URL): Promise<Response> {
      // Allow frontend to override env via query param or request body
      function resolveEnv(urlObj: URL, body?: any): string {
        return urlObj.searchParams.get("env") || body?.env || env;
      }

      try {
        if (url.pathname === "/api/config" && req.method === "GET") {
          const config = await reloadConfig();
          const currentEnv = resolveEnv(url);
          const providers: Record<string, unknown> = {};
          if (config.providers) {
            for (const [name, provider] of Object.entries(config.providers)) {
              providers[name] = { ...provider };
            }
          }

          return json({
            project: config.project,
            vault: config.vault,
            env: currentEnv,
            backend: config.backend || "1password",
            providers,
            targets: config.targets || {},
          });
        }

        if (url.pathname === "/api/status" && req.method === "GET") {
          const config = await reloadConfig();
          const currentEnv = resolveEnv(url);
          const cacheKey = currentEnv;
          const cached = statusCache.get(cacheKey);

          if (cached && Date.now() - cached.time < STATUS_CACHE_TTL) {
            return json(cached.data);
          }

          const { statuses, backendStatus } = await getFieldStatus(config, currentEnv, backend);

          // Check target CLI status
          const targetStatus: Record<string, TargetStatus> = {};
          if (config.targets) {
            await Promise.all(
              Object.keys(config.targets).map(async (targetName) => {
                const target = TARGETS[targetName];
                if (target) {
                  targetStatus[targetName] = await target.checkStatus();
                }
              })
            );
          }

          const data = {
            field_status: statuses,
            backend_status: backendStatus,
            backend_name: config.backend || "1password",
            target_status: targetStatus,
          };

          statusCache.set(cacheKey, { data, time: Date.now() });

          return json(data);
        }

        if (url.pathname === "/api/push" && req.method === "POST") {
          const config = await reloadConfig();
          const currentEnv = resolveEnv(url);
          const result = await handlePush(config, currentEnv, projectRoot, backend);
          invalidateStatusCache();
          return result;
        }

        if (url.pathname === "/api/store" && req.method === "POST") {
          const config = await reloadConfig();
          const body = await req.json();
          const currentEnv = resolveEnv(url, body);
          const { response, stored } = await handleStore(config, currentEnv, projectRoot, body, backend);
          // Update the cache instead of invalidating it (avoids re-querying op), with what was really stored.
          if (stored.length > 0) updateCacheFields(currentEnv, body.provider, stored);
          return response;
        }

        if (url.pathname === "/api/sync" && req.method === "POST") {
          const config = await reloadConfig();
          const body = await req.json();
          const currentEnv = resolveEnv(url, body);
          return handleSync(config, currentEnv, body, backend);
        }

        return json({ error: "Not found" }, 404);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : String(err) },
          500
        );
      }
  }

  return Bun.serve({
    port: port ?? 0,
    // This machine only. The default listens on every interface, which offers the API to the whole network.
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url);
      const origin = req.headers.get("origin");

      // A request under another host name is a page that pointed its own domain at 127.0.0.1 (DNS rebinding).
      if (!isLoopbackHost(url.hostname)) {
        return json({ error: "This API is only served on localhost" }, 403);
      }
      // Browsers name the calling page in Origin on every cross-site request; commands on this machine send none.
      if (origin && !isAllowedOrigin(origin, webOrigin)) {
        return json({ error: `Origin ${origin} may not use the shipkey setup API` }, 403);
      }

      const cors = corsHeaders(origin);
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: cors });
      }
      const res = await route(req, url);
      for (const [name, value] of Object.entries(cors)) res.headers.set(name, value);
      return res;
    },
  });
}

async function openBrowser(url: string) {
  const cmd = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    Bun.spawn([cmd, url], { stdout: "ignore", stderr: "ignore" });
  } catch {
    console.log(`Open in browser: ${url}`);
  }
}

export const setupCommand = new Command("setup")
  .description("Launch setup wizard in browser")
  .option("-e, --env <env>", "environment (dev/prod)", "prod")
  .option("--port <port>", "API server port")
  .option("--no-open", "don't auto-open browser")
  .argument("[dir]", "project directory", ".")
  .action(async (dir: string, opts: { env: string; port: string; open: boolean }) => {
    const projectRoot = resolve(dir);

    // Always scan project
    console.log("  Scanning project...\n");
    const result = await scanProject(projectRoot);
    printScanSummary(result);

    // Merge with existing config if present
    // A shipkey.json that exists but cannot be read stops here: scanning over it would replace it.
    let config: ShipkeyConfig;
    const existing = await loadConfigIfPresent(projectRoot);

    if (existing) {
      config = mergeConfigs(existing, result.config);
    } else {
      config = result.config;
    }

    // Write back (always, to capture new fields/permissions)
    const outPath = join(projectRoot, "shipkey.json");
    await writeFile(outPath, JSON.stringify(config, null, 2) + "\n");
    if (existing) {
      console.log(`\n  ${TICK} Updated shipkey.json\n`);
    } else {
      console.log(`\n  ${TICK} Generated shipkey.json\n`);
    }

    const backend = getBackend(config.backend);

    const configPath = join(projectRoot, "shipkey.json");
    const port = opts.port ? Number(opts.port) : undefined;
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error(`--port must be a number between 1 and 65535, not "${opts.port}"`);
    }
    const webHost = (process.env.SHIPKEY_WEB_URL || DEFAULT_WEB_URL).replace(/\/+$/, "");
    const server = startServer(configPath, opts.env, projectRoot, backend, port, webHost);
    const actualPort = server.port;

    const webUrl = `${webHost}/setup?port=${actualPort}`;

    console.log(`\n  shipkey setup wizard`);
    console.log(`  API: http://localhost:${actualPort}`);
    console.log(`  Project: ${config.project} (${opts.env})\n`);

    if (opts.open) {
      await openBrowser(webUrl);
      console.log(`  Opened: ${webUrl}`);
    } else {
      console.log(`  Open: ${webUrl}`);
    }

    console.log(`\n  Press Ctrl+C to stop.\n`);

    process.on("SIGINT", () => {
      console.log("\n  Shutting down...");
      server.stop();
      process.exit(0);
    });
  });
