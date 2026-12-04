// Revoked grants. Every signer the gateway trusts publishes the ids of its revoked grants that have not yet expired,
// as {"revoked": ["cg-…", …]}. The gateway reads them from up to two places:
//
//   - REVOCATION_URL: the issuer's list over HTTP. It goes through the Cloudflare cache for a minute, so a new isolate
//     takes it from its own data centre instead of crossing the world to the issuer.
//   - a store binding (Workers KV) the signers write to whenever they revoke and on a schedule: one key per signer,
//     {"revoked": [...], "at": <ms>}. Reading it needs no HTTP request, no issuer and no database, so the gateway keeps
//     answering while the issuer is down. A deployment without the binding reads the URL alone.
//
// A grant is refused when either list names it. Each isolate re-reads both at most once a minute. Lists up to two
// minutes old answer at once and are refreshed behind the response; older ones (an isolate that sat idle) are refreshed
// first, so the request waits for the first source to answer (5 s at most) instead of being answered from lists that
// may predate a revocation. A revocation therefore reaches every request within about three minutes. As long as one
// of the two can be read, the gateway knows what is revoked. When neither can, the last
// lists stay in use for a limited time (15 minutes unless the deployment sets another); after that every request is
// refused (fail closed), since a revocation could have been missed. A read in which both fail is not repeated at
// once: the next try waits 5 s, then 10, 20, ... up to a minute, so an issuer that is down is not hit by every request.

const FRESH_MS = 60_000;
// Older than this, a request waits for the refresh instead of being answered from the lists in hand.
export const WAIT_AFTER_MS = 120_000;
export const DEFAULT_STALE_LIMIT_MS = 900_000;
// A signer rewrites its store entry on a schedule even when nothing changed. An entry older than this was left behind
// by a signer that no longer publishes (its binding was dropped, its schedule is dead): not a list to rely on.
export const DEFAULT_STORE_MAX_AGE_MS = 86_400_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 60_000;
const READ_TIMEOUT_MS = 5_000;

// The part of a Workers KV namespace the gateway uses.
export interface RevocationStore {
  get(key: string): Promise<string | null>;
}

export interface RevocationSources {
  url?: string;
  store?: RevocationStore;
  storeKeys?: string[];        // one per signer; every one must be readable for the store to count
  storeMaxAgeMs?: number;
}

interface Listing {
  ids: Set<string>;
  readAt: number;
}

let fromUrl: Listing | null = null;
let fromStore: Listing | null = null;
let inflight: { ready: Promise<void>; done: Promise<void> } | null = null;
let failures = 0;
let retryAt = 0;

export function resetRevocations(): void {
  fromUrl = null;
  fromStore = null;
  inflight = null;
  failures = 0;
  retryAt = 0;
}

function idsOf(body: unknown, what: string): string[] {
  const revoked = (body as { revoked?: unknown } | null)?.revoked;
  if (!Array.isArray(revoked)) throw new Error(`${what}: no revoked list`);
  return revoked.filter((id): id is string => typeof id === "string");
}

async function readUrl(url: string): Promise<Set<string>> {
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    // Workers: share the list across isolates in one data centre for a minute. Other runtimes ignore it.
    cf: { cacheTtl: FRESH_MS / 1000, cacheEverything: true }
  } as RequestInit);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Set(idsOf(await res.json(), "answer"));
}

// Every key must hold a list its signer wrote recently. A missing key is not "nothing revoked": a mistyped name, or a
// signer that has not published yet, would otherwise read as a clean list.
async function readStore(store: RevocationStore, keys: string[], now: number, maxAgeMs: number): Promise<Set<string>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), READ_TIMEOUT_MS); });
  try {
    const texts = await Promise.race([Promise.all(keys.map((key) => store.get(key))), timeout]);
    const ids = new Set<string>();
    texts.forEach((text, i) => {
      if (text === null) throw new Error(`"${keys[i]}" is not there`);
      let entry: { at?: unknown };
      try { entry = JSON.parse(text); } catch { throw new Error(`"${keys[i]}" is not JSON`); }
      for (const id of idsOf(entry, `"${keys[i]}"`)) ids.add(id);
      if (typeof entry.at !== "number" || now - entry.at > maxAgeMs) throw new Error(`"${keys[i]}" was not written in the last ${Math.round(maxAgeMs / 60_000)} min`);
    });
    return ids;
  } finally {
    clearTimeout(timer);
  }
}

// Reads every configured source. `ready` settles as soon as one of them has answered (or all have failed), so a
// request waiting for its first list is not held up by the slower or the broken one; `done` when all have settled.
function refresh(sources: RevocationSources, now: number): { ready: Promise<void>; done: Promise<void> } {
  const reads: Promise<boolean>[] = [];
  const attempt = (name: string, read: Promise<Set<string>>, keep: (listing: Listing) => void) =>
    reads.push(read.then((ids) => { keep({ ids, readAt: now }); return true; }, (err) => {
      console.error(`revocations: ${name} unreadable: ${(err as Error).message}`);
      return false;
    }));
  if (sources.url) attempt(sources.url, readUrl(sources.url), (listing) => { fromUrl = listing; });
  if (sources.store && sources.storeKeys?.length) {
    attempt("store", readStore(sources.store, sources.storeKeys, now, sources.storeMaxAgeMs ?? DEFAULT_STORE_MAX_AGE_MS), (listing) => { fromStore = listing; });
  }
  if (!reads.length) console.error("revocations: no source configured (REVOCATION_URL or a REVOCATIONS store)");
  const done = Promise.all(reads).then((oks) => {
    if (oks.some(Boolean)) {
      failures = 0;
      retryAt = 0;
    } else {
      failures += 1;
      retryAt = now + Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (failures - 1));
    }
  });
  const ready = new Promise<void>((resolve) => {
    for (const read of reads) void read.then((ok) => { if (ok) resolve(); });
    void done.then(resolve);
  });
  return { ready, done };
}

// When either list was last read.
const readAt = () => Math.max(fromUrl?.readAt ?? -Infinity, fromStore?.readAt ?? -Infinity);

// true: revoked or cannot tell; false: known good. `background` keeps a refresh running after the response
// (ctx.waitUntil on Workers); without it the refresh is simply not awaited. `from` is the REVOCATION_URL alone, or
// every source of the deployment.
export async function isRevoked(gid: string, from: string | RevocationSources, now = Date.now(), background?: (p: Promise<unknown>) => void, staleLimitMs = DEFAULT_STALE_LIMIT_MS): Promise<boolean> {
  const sources = typeof from === "string" ? { url: from } : from;
  // A limit shorter than a minute makes the lists due for a refresh that much sooner.
  if (now - readAt() > Math.min(FRESH_MS, staleLimitMs) && (inflight || now >= retryAt)) {
    if (!inflight) {
      const started = refresh(sources, now);
      inflight = started;
      void started.done.finally(() => { if (inflight === started) inflight = null; });
    }
    background?.(inflight.done);
    // Wait when there is no usable list, or the ones in hand are old enough that they may predate a revocation;
    // otherwise answer from what we have and refresh behind it.
    if (now - readAt() > Math.min(WAIT_AFTER_MS, staleLimitMs)) await inflight.ready;
  }
  if (now - readAt() > staleLimitMs) return true;
  return Boolean(fromUrl?.ids.has(gid) || fromStore?.ids.has(gid));
}
