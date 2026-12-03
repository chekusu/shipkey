// D1 on SQLite with this package's migrations; the passkey and key helpers come from the issuer's tests.
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import type { D1Database, D1PreparedStatement, D1Result } from "../../issuer/src/db";
export { ed25519Pkcs8, passkey, type Passkey } from "../../issuer/test/helpers";

export function sqliteD1(): D1Database & { sqlite: Database } {
  const sqlite = new Database(":memory:");
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(name, dir), "utf8"));
  const statement = (sql: string, params: unknown[] = []): D1PreparedStatement & { exec(): D1Result } => {
    const values = () => params.map((value) => (value === undefined ? null : value)) as any[];
    const exec = (): D1Result => {
      const query = sqlite.query(sql);
      if (/\bRETURNING\b/i.test(sql) || /^\s*SELECT/i.test(sql)) {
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
