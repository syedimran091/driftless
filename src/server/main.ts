/**
 * npm run server
 *
 * With DATABASE_URL it uses that Postgres. Without it, it starts PGlite and keeps the
 * data in ./.pg, so there is nothing to install.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { postgresDb } from "./db-postgres.ts";
import { pgliteDb, type Db } from "./db.ts";
import { httpServer } from "./http.ts";
import { seed } from "./seed.ts";
import { SyncServer } from "./sync.ts";

const { DATABASE_URL, PORT = "8787", WORKSPACE = "demo", ISSUES = "240", KEEP_LOG = "20000" } = process.env;

async function openDb(): Promise<Db> {
  if (DATABASE_URL) return postgresDb(DATABASE_URL);
  const { PGlite } = await import("@electric-sql/pglite");
  return pgliteDb(new PGlite(fileURLToPath(new URL("../../.pg", import.meta.url))));
}

const db = await openDb();
await db.exec(await readFile(new URL("./schema.sql", import.meta.url), "utf8"));
const [exists] = await db.query("select 1 from workspaces where id = $1", [WORKSPACE]);
if (!exists) await seed(db, { workspace: WORKSPACE, issues: Number(ISSUES) });

if (!process.env.SECRET && process.env.NODE_ENV === "production") throw new Error("Set SECRET, or everyone is signed out at each restart.");
const sync = await new SyncServer(db).start();
const server = httpServer(sync, { secret: process.env.SECRET ?? randomBytes(32).toString("hex"), workspace: WORKSPACE, files: fileURLToPath(new URL("../../dist", import.meta.url)) });
server.listen(Number(PORT), () => console.log(`Driftless is on http://localhost:${PORT} (${DATABASE_URL ? "Postgres" : "PGlite in ./.pg"})`));

const trimming = setInterval(() => void sync.trim(WORKSPACE, Number(KEEP_LOG)).catch(console.error), 60_000);
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, async () => {
  clearInterval(trimming);
  server.close();
  await sync.stop();
  await db.close();
  process.exit(0);
});
