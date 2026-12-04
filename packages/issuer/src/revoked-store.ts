// The revoked ids, written where the gateway can read them without an HTTP request: a Workers KV namespace bound to
// both Workers (the gateway's README, "Revocation"). Each signer writes its whole list under its own key whenever it
// revokes and on its schedule, as {"revoked": [...], "at": <ms>}. The schedule's write is also a sign of life: the
// gateway does not rely on an entry that has not been rewritten for a day.

// The part of a Workers KV namespace a signer uses.
export interface RevokedStore {
  put(key: string, value: string): Promise<void>;
}

export interface RevokedPublisher {
  store: RevokedStore;
  key: string;
}

export const DEFAULT_REVOKED_KEY = "revoked";

// The binding and the key it is written under, or null when the deployment has no store.
export function revokedPublisher(binding: unknown, key: unknown): RevokedPublisher | null {
  if (!binding || typeof (binding as RevokedStore).put !== "function") return null;
  return { store: binding as RevokedStore, key: String(key ?? "").trim() || DEFAULT_REVOKED_KEY };
}

// Writes the list. Never throws: a revocation is done once the database has it, the /revoked list carries it at once,
// and the next scheduled run writes the store again. false when the write failed.
export async function publishRevoked(to: RevokedPublisher | null | undefined, ids: () => Promise<string[]>, now: number, who: string): Promise<boolean> {
  if (!to) return true;
  try {
    await to.store.put(to.key, JSON.stringify({ revoked: await ids(), at: now }));
    return true;
  } catch (err) {
    console.error(`${who}: revoked ids not written to the store: ${(err as Error).message}`);
    return false;
  }
}
