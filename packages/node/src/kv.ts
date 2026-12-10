// The part of Workers KV the issuer and the gateway use (get, put), in the node's SQLite file. One store serves both, so
// what the issuer writes (its revoked ids) the gateway reads in the same process, with no HTTP request and no delay.
import type { Database } from "bun:sqlite";

export interface NodeKv {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export function sqliteKv(sqlite: Database, onPut?: (key: string) => void): NodeKv {
  return {
    async get(key) {
      const row = sqlite.query("SELECT value FROM node_kv WHERE key = ?").get(key) as { value: string } | null;
      return row?.value ?? null;
    },
    async put(key, value) {
      sqlite.query("INSERT INTO node_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, value, Date.now());
      onPut?.(key);
    }
  };
}
