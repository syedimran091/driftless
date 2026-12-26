/**
 * The real sync server, in a browser tab. PGlite is Postgres compiled to WebAssembly,
 * so this runs the same SQL and the same code as src/server/main.ts. Only the network
 * is swapped: a MessagePort stands in for each WebSocket.
 */
import { PGlite } from "@electric-sql/pglite";
import { pgliteDb } from "../server/db.ts";
import schema from "../server/schema.sql?raw";
import { seed } from "../server/seed.ts";
import { SyncServer } from "../server/sync.ts";

export type Request = { t: "connect"; userId: string; port: MessagePort } | { t: "bootstrap"; userId: string; clientId: string; port: MessagePort };

const workspace = "demo";
const ready = (async () => {
  const db = pgliteDb(new PGlite());
  await db.exec(schema);
  await seed(db, { workspace, issues: 160, people: 4 });
  return new SyncServer(db).start();
})();

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  const server = await ready;
  const { port } = data;
  const user = { id: data.userId, workspace };
  if (data.t === "bootstrap") return port.postMessage(await server.bootstrap(user, data.clientId));
  const connection = await server.connect(user, (json) => port.postMessage(json), () => port.postMessage(null));
  port.onmessage = (event: MessageEvent<string | null>) => (event.data === null ? connection.close() : connection.receive(event.data));
  port.postMessage("open");
};
