// The part of Cloudflare D1 the issuer uses (packages/issuer/src/db.ts), on a SQLite file. The issuer's migrations are
// applied in order and remembered, so a node upgraded to a version with a new migration applies only that one.
import { Database } from "bun:sqlite";
import type { D1Database, D1PreparedStatement, D1Result } from "../../issuer/src/db";

import { MIGRATIONS } from "./migrations";

export interface NodeDatabase extends D1Database {
  sqlite: Database;
}

export function openDatabase(path: string): NodeDatabase {
  const sqlite = new Database(path, { create: true });
  sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  migrate(sqlite);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS node_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS node_invites (hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
    CREATE TABLE IF NOT EXISTS node_usage (at INTEGER NOT NULL, grant_id TEXT, env TEXT, provider TEXT, method TEXT, status TEXT, member TEXT, ms REAL);
    CREATE INDEX IF NOT EXISTS node_usage_at ON node_usage (at);
  `);
  const statement = (sql: string, params: unknown[] = []): D1PreparedStatement & { exec(): D1Result } => {
    const values = () => params.map((value) => (value === undefined ? null : value)) as any[];
    const exec = (): D1Result => {
      const query = sqlite.query(sql);
      if (/\bRETURNING\b/i.test(sql) || /^\s*(SELECT|WITH)\b/i.test(sql)) {
        const results = query.all(...values()) as Record<string, unknown>[];
        return { results, meta: { changes: results.length } };
      }
      const { changes } = query.run(...values());
      return { results: [], meta: { changes } };
    };
    return {
      bind: (...next: unknown[]) => statement(sql, next),
      first: async <T>() => ((sqlite.query(sql).get(...values()) as T) ?? null),
      all: async <T>() => exec() as unknown as D1Result<T>,
      run: async () => exec(),
      exec
    };
  };
  return {
    sqlite,
    prepare: (sql: string) => statement(sql),
    batch: async <T>(statements: D1PreparedStatement[]) =>
      sqlite.transaction(() => statements.map((item) => (item as ReturnType<typeof statement>).exec()))() as unknown as D1Result<T>[]
  };
}

function migrate(sqlite: Database): void {
  sqlite.exec("CREATE TABLE IF NOT EXISTS node_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const done = new Set((sqlite.query("SELECT name FROM node_migrations").all() as { name: string }[]).map((row) => row.name));
  for (const [name, sql] of [...MIGRATIONS].sort(([a], [b]) => a.localeCompare(b))) {
    if (done.has(name)) continue;
    sqlite.transaction(() => {
      sqlite.exec(sql);
      sqlite.query("INSERT INTO node_migrations (name, applied_at) VALUES (?, ?)").run(name, Date.now());
    })();
  }
}
