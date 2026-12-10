// The gateway's USAGE binding (Workers Analytics Engine's writeDataPoint), as rows in the node's SQLite file:
// one per forwarded call. `shipkey-node usage` sums them.
import type { Database } from "bun:sqlite";

export interface DataPoint { indexes?: string[]; blobs?: string[]; doubles?: number[] }

export function sqliteUsage(sqlite: Database, now: () => number = Date.now) {
  const insert = sqlite.query("INSERT INTO node_usage (at, grant_id, env, provider, method, status, member, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  return {
    writeDataPoint(point: DataPoint) {
      const [env, provider, method, status, member] = point.blobs ?? [];
      try { insert.run(now(), point.indexes?.[0] ?? null, env ?? null, provider ?? null, method ?? null, status ?? null, member || null, point.doubles?.[1] ?? null); } catch (err) {
        console.error(`node: usage not recorded: ${(err as Error).message}`);
      }
    }
  };
}

export function usageSummary(sqlite: Database, sinceMs: number) {
  return sqlite.query(
    "SELECT env, provider, COUNT(*) AS calls, SUM(CASE WHEN status >= '400' THEN 1 ELSE 0 END) AS errors, ROUND(AVG(ms)) AS avg_ms FROM node_usage WHERE at >= ? GROUP BY env, provider ORDER BY calls DESC"
  ).all(sinceMs) as { env: string; provider: string; calls: number; errors: number; avg_ms: number }[];
}
