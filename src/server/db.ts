/**
 * The database, seen through a slit. The same server code runs on a real Postgres and
 * on PGlite, which is Postgres compiled to WebAssembly. That is how the tests can run
 * in seconds and how the demo runs with no server at all.
 */
import type { PGlite } from "@electric-sql/pglite";

export type Query = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

export interface Db {
  query: Query;
  /** `snapshot` reads the whole database as it was at one instant. */
  tx<T>(run: (query: Query) => Promise<T>, mode?: "write" | "snapshot"): Promise<T>;
  listen(channel: string, heard: (payload: string) => void): Promise<() => Promise<void>>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export function pgliteDb(lite: PGlite): Db {
  return {
    query: async (sql, params) => (await lite.query(sql, params)).rows as never,
    // PGlite has one connection, so transactions run one after another anyway.
    tx: (run) => lite.transaction((tx) => run(async (sql, params) => (await tx.query(sql, params)).rows as never)) as never,
    listen: async (channel, heard) => lite.listen(channel, heard),
    exec: async (sql) => void (await lite.exec(sql)),
    close: () => lite.close(),
  };
}
