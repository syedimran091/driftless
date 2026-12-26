/** The real Postgres. Kept apart so that the browser demo never loads the driver. */
import pg from "pg";
import type { Db } from "./db.ts";

export async function postgresDb(url: string, connections = 10): Promise<Db> {
  const types: pg.CustomTypesConfig = {
    // bigint comes back as a string by default. Sync ids fit in a double for a very long time.
    getTypeParser: ((oid: number, format: "text") => (oid === 20 ? Number : pg.types.getTypeParser(oid, format))) as never,
  };
  const pool = new pg.Pool({ connectionString: url, max: connections, types });
  pool.on("error", (error) => console.error("postgres:", error.message));
  return {
    query: async (sql, params) => (await pool.query(sql, params)).rows as never,
    async tx(run, mode = "write") {
      const connection = await pool.connect();
      let lost: Error | undefined;
      const onError = (error: Error) => { lost = error; };
      connection.on("error", onError);
      try {
        await connection.query(mode === "snapshot" ? "begin isolation level repeatable read read only" : "begin");
        const result = await run(async (sql, params) => (await connection.query(sql, params)).rows as never);
        await connection.query("commit");
        return result;
      } catch (error) {
        await connection.query("rollback").catch((cause: Error) => (lost ??= cause));
        throw error;
      } finally {
        connection.off("error", onError);
        connection.release(lost); // A broken connection is thrown away, not put back.
      }
    },
    async listen(channel, heard) {
      // A connection of its own that reconnects, because LISTEN dies with its connection.
      let client: pg.Client | undefined;
      let stopped = false;
      const connect = async () => {
        client = new pg.Client({ connectionString: url });
        client.on("notification", (note) => heard(note.payload ?? ""));
        client.on("error", () => {});
        client.on("end", () => {
          if (!stopped) setTimeout(() => connect().then(() => heard("*"), () => client?.emit("end")), 500);
        });
        await client.connect();
        await client.query(`listen ${channel}`);
      };
      await connect();
      return async () => {
        stopped = true;
        await client?.end();
      };
    },
    exec: async (sql) => void (await pool.query(sql)),
    close: () => pool.end(),
  };
}
