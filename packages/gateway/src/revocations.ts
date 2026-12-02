// Revoked grants. The issuer publishes the ids of revoked grants that have not yet expired at REVOCATION_URL as
// {"revoked": ["cg-…", …]}. Each isolate re-reads it at most once a minute, in the background: a request never waits
// for the issuer unless the isolate has no list yet. The read goes through the Cloudflare cache for a minute, so a
// new isolate takes the list from its own data centre instead of crossing the world to the issuer. A revocation
// therefore reaches every request within about two minutes. If the issuer cannot be reached, the last list read
// stays in use for up to an hour; after that every request is refused (fail closed), since a revocation could have
// been missed.

const FRESH_MS = 60_000;
const STALE_LIMIT_MS = 3_600_000;

interface State {
  ids: Set<string>;
  fetchedAt: number;
}

let state: State | null = null;
let inflight: Promise<void> | null = null;

export function resetRevocations(): void {
  state = null;
  inflight = null;
}

async function refresh(url: string, now: number): Promise<void> {
  try {
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5000),
      // Workers: share the list across isolates in one data centre for a minute. Other runtimes ignore it.
      cf: { cacheTtl: FRESH_MS / 1000, cacheEverything: true }
    } as RequestInit);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { revoked?: unknown };
    if (!Array.isArray(body.revoked)) throw new Error("no revoked list");
    state = { ids: new Set(body.revoked.filter((id): id is string => typeof id === "string")), fetchedAt: now };
  } catch (err) {
    console.error(`revocations: ${url} unreachable: ${(err as Error).message}`);
  }
}

// true: revoked or cannot tell; false: known good. `background` keeps a refresh running after the response
// (ctx.waitUntil on Workers); without it the refresh is simply not awaited.
export async function isRevoked(gid: string, url: string, now = Date.now(), background?: (p: Promise<unknown>) => void): Promise<boolean> {
  if (!state || now - state.fetchedAt > FRESH_MS) {
    inflight ??= refresh(url, now).finally(() => { inflight = null; });
    // Wait only when there is no usable list; otherwise answer from the one we have and refresh behind it.
    if (!state || now - state.fetchedAt > STALE_LIMIT_MS) await inflight;
    else background?.(inflight);
  }
  if (!state || now - state.fetchedAt > STALE_LIMIT_MS) return true;
  return state.ids.has(gid);
}
