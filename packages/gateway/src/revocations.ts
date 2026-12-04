// Revoked grants. The issuer publishes the ids of revoked grants that have not yet expired at REVOCATION_URL as
// {"revoked": ["cg-…", …]}. Each isolate re-reads it at most once a minute. A list up to two minutes old answers at
// once and is refreshed behind the response; an older one (an isolate that sat idle) is refreshed first, so the request
// waits for the issuer (5 s at most) instead of being answered from a list that may predate a revocation. The read goes
// through the Cloudflare cache for a minute, so a new isolate takes the list from its own data centre instead of
// crossing the world to the issuer. A revocation therefore reaches every request within about three minutes while the
// issuer answers. If the issuer cannot be reached, the last list read stays in use for a limited time (15 minutes unless
// the deployment sets another); after that every request is refused (fail closed), since a revocation could have been
// missed. A failed read is not repeated at once: the next try waits 5 s, then 10, 20, ... up to a minute, so an issuer
// that is down or coming back is not hit by every request.

const FRESH_MS = 60_000;
// Older than this, a request waits for the refresh instead of being answered from the list in hand.
export const WAIT_AFTER_MS = 120_000;
export const DEFAULT_STALE_LIMIT_MS = 900_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;

interface State {
  ids: Set<string>;
  fetchedAt: number;
}

let state: State | null = null;
let inflight: Promise<void> | null = null;
let failures = 0;
let retryAt = 0;

export function resetRevocations(): void {
  state = null;
  inflight = null;
  failures = 0;
  retryAt = 0;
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
    failures = 0;
    retryAt = 0;
  } catch (err) {
    failures += 1;
    retryAt = now + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1));
    console.error(`revocations: ${url} unreachable: ${(err as Error).message}`);
  }
}

// true: revoked or cannot tell; false: known good. `background` keeps a refresh running after the response
// (ctx.waitUntil on Workers); without it the refresh is simply not awaited.
export async function isRevoked(gid: string, url: string, now = Date.now(), background?: (p: Promise<unknown>) => void, staleLimitMs = DEFAULT_STALE_LIMIT_MS): Promise<boolean> {
  // A limit shorter than a minute makes the list due for a refresh that much sooner.
  if ((!state || now - state.fetchedAt > Math.min(FRESH_MS, staleLimitMs)) && (inflight || now >= retryAt)) {
    inflight ??= refresh(url, now).finally(() => { inflight = null; });
    // Wait when there is no usable list, or the one in hand is old enough that it may predate a revocation; otherwise
    // answer from it and refresh behind the response.
    if (!state || now - state.fetchedAt > Math.min(WAIT_AFTER_MS, staleLimitMs)) await inflight;
    else background?.(inflight);
  }
  if (!state || now - state.fetchedAt > staleLimitMs) return true;
  return state.ids.has(gid);
}
