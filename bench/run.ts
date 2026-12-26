/**
 * DATABASE_URL=postgres://... npm run bench
 *
 * Measures the claims in the README on a real Postgres. Each section writes its own
 * file into results/, and scripts/report.ts turns those files into the README tables.
 */
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { cpus } from "node:os";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { WebSocket } from "ws";
import { LiveList } from "../src/client/live.ts";
import { Replica } from "../src/client/replica.ts";
import { postgresDb } from "../src/server/db-postgres.ts";
import type { Db } from "../src/server/db.ts";
import { httpServer } from "../src/server/http.ts";
import { seed } from "../src/server/seed.ts";
import { SyncServer } from "../src/server/sync.ts";
import type { Bootstrap, Packet, ServerMessage } from "../src/shared/protocol.ts";
import { rankBetween } from "../src/shared/rank.ts";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quantile = (values: number[], q: number) => values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))]!;
const round = (n: number, digits = 1) => Number(n.toFixed(digits));

/** People on real WebSockets. Runs in a thread of its own so that it does not slow the server down. */
async function people() {
  const { port, count, writers, inFlight, seconds, userId } = workerData as { port: number; count: number; writers: number; inFlight: number; seconds: number; userId: string };
  const base = `http://localhost:${port}`;
  const response = await fetch(`${base}/api/sign-in?as=${userId}`, { method: "POST" });
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const start = (await (await fetch(`${base}/api/bootstrap?client=none`, { headers: { cookie } })).json()) as Bootstrap;
  const issues = start.rows.filter((row) => row.model === "issue").map((row) => row.id);
  const sentAt = new Map<string, number>();
  const seen: number[] = [], confirmed: number[] = [];
  let running = true, measuring = false, total = 0;

  const sockets = await Promise.all(Array.from({ length: count }, async (_, i) => {
    const socket = new WebSocket(`ws://localhost:${port}/sync`, { headers: { cookie } });
    await once(socket, "open");
    let next = 0;
    const waiting = new Map<number, number>();
    const write = () => {
      const title = `${i}-${++next}`;
      sentAt.set(title, performance.now());
      waiting.set(next, performance.now());
      socket.send(JSON.stringify({ t: "push", mutations: [{ id: next, ops: [{ t: "update", model: "issue", id: issues[(i * 131 + next) % issues.length], data: { title } }] }] }));
    };
    let greeted = false;
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw)) as ServerMessage;
      if (message.t !== "packet") return;
      if (!greeted) return void (greeted = true);
      const now = performance.now();
      if (i >= writers) for (const entry of message.entries) {
        const at = sentAt.get(entry.data?.title as string);
        if (at && measuring) seen.push(now - at);
      }
      for (const [id, at] of waiting) if (id <= message.ack) {
        waiting.delete(id);
        if (measuring) { confirmed.push(now - at); total++; }
        if (running) write();
      }
    });
    socket.send(JSON.stringify({ t: "hello", clientId: `bench-${process.pid}-${Math.random().toString(36).slice(2)}`, cursor: start.cursor, groups: start.groups }));
    while (!greeted) await pause(5);
    return { socket, write };
  }));
  for (const { write } of sockets.slice(0, writers)) for (let k = 0; k < inFlight; k++) write();
  await pause(1000);
  measuring = true;
  await pause(seconds * 1000);
  measuring = false;
  running = false;
  await pause(300);
  for (const { socket } of sockets) socket.close();
  parentPort!.postMessage({ perSecond: total / seconds, confirmed: confirmed.length ? { p50: quantile(confirmed, 0.5), p95: quantile(confirmed, 0.95) } : null, seen: seen.length ? { p50: quantile(seen, 0.5), p95: quantile(seen, 0.95), samples: seen.length } : null });
}

async function load(db: Db, workspace: string, batch: number, shape: { count: number; writers: number; inFlight: number }) {
  const sync = await new SyncServer(db, { batch }).start();
  const server = httpServer(sync, { secret: "bench", workspace });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const worker = new Worker(new URL(import.meta.url), { workerData: { ...shape, port: (server.address() as AddressInfo).port, seconds: 4, userId: `${workspace}-u0` } });
  const [result] = await once(worker, "message");
  server.close();
  await sync.stop();
  return result;
}

/**
 * Why the workspace lock exists. A log numbered by an ordinary Postgres sequence, read
 * with "give me everything after the last one I saw", loses rows: transaction 7 can
 * commit after transaction 8, and by then the reader has moved past 7.
 */
async function gap(db: Db) {
  const run = async (locked: boolean) => {
    await db.exec("drop table if exists gap_log; drop table if exists gap_counter; create table gap_log (id bigserial primary key, note text); create table gap_counter (n bigint); insert into gap_counter values (0)");
    let writing = true, cursor = 0, read = 0;
    const reader = (async () => {
      for (let quiet = 0; writing || quiet < 3; ) {
        const rows = await db.query<{ id: number }>("select id from gap_log where id > $1 order by id", [cursor]);
        quiet = rows.length ? 0 : quiet + 1;
        read += rows.length;
        cursor = rows.at(-1)?.id ?? cursor;
      }
    })();
    const started = performance.now();
    const writes = 4000;
    await Promise.all(Array.from({ length: 8 }, async () => {
      for (let i = 0; i < writes / 8; i++) await db.tx(async (query) => {
        if (locked) {
          const [row] = await query<{ n: number }>("update gap_counter set n = n + 1 returning n");
          await query("insert into gap_log (id, note) values ($1, 'x')", [row!.n]);
        } else await query("insert into gap_log (note) values ('x')");
        await query("select 1"); // The rest of the transaction.
      });
    }));
    const took = performance.now() - started;
    writing = false;
    await reader;
    return { writes, missed: writes - read, perSecond: Math.round(writes / (took / 1000)) };
  };
  return { sequence: await run(false), lock: await run(true) };
}

async function catchUp(db: Db, issues: number) {
  const workspace = `size${issues}`;
  await seed(db, { workspace, issues });
  const sync = await new SyncServer(db, { maxCatchUp: 1e9 }).start();
  const user = { id: `${workspace}-u0`, workspace };
  let started = performance.now();
  const bootstrap = await sync.bootstrap(user, "none");
  const downloadMs = performance.now() - started;
  const bytes = JSON.stringify(bootstrap).length;

  const replica = new Replica(() => user.id);
  started = performance.now();
  replica.bootstrap(JSON.parse(JSON.stringify(bootstrap)));
  const list = new LiveList(replica, { model: "issue", where: (issue) => issue.status !== "done", order: (a, b) => b.createdAt - a.createdAt });
  list.subscribe(() => {});
  const openMs = performance.now() - started;

  // What a person feels: change an issue, and the sorted list on screen is right again.
  const ids = [...replica.all("issue")].map((issue) => issue.id);
  const edits: number[] = [];
  for (let i = 0; i < 500; i++) {
    const id = ids[(i * 7919) % ids.length]!;
    const at = performance.now();
    replica.add({ id: i + 1, key: `k${i}`, ops: [{ t: "update", model: "issue", id, data: { status: i % 2 ? "doing" : "todo", rank: rankBetween(null, null) } }] });
    edits.push(performance.now() - at);
    // The server confirms at once, so that the queue stays one long.
    replica.apply({ t: "packet", from: replica.cursor!, to: replica.cursor! + 1, ack: i + 1, entries: [] });
  }

  // Back after a coffee: 200 changes happened.
  const clientId = `late-${issues}`;
  const link = await sync.connect(user, () => {}, () => {});
  link.receive(JSON.stringify({ t: "hello", clientId, cursor: bootstrap.cursor, groups: bootstrap.groups }));
  await sync.idle();
  link.receive(JSON.stringify({ t: "push", mutations: Array.from({ length: 200 }, (_, i) => ({ id: i + 1, ops: [{ t: "update", model: "issue", id: ids[i * 3 % ids.length], data: { priority: "high" } }] })) }));
  await sync.idle();
  let packet = "";
  const late = await sync.connect(user, (json) => (packet ||= json), () => {});
  started = performance.now();
  late.receive(JSON.stringify({ t: "hello", clientId: `${clientId}b`, cursor: bootstrap.cursor, groups: bootstrap.groups }));
  await sync.idle();
  const catchUpMs = performance.now() - started;
  if ((JSON.parse(packet) as Packet).entries.length !== 200) throw new Error("The catch-up was not complete");
  await sync.stop();
  return { issues, downloadMs: round(downloadMs), downloadMB: round(bytes / 1e6), openMs: round(openMs), editP50: round(quantile(edits, 0.5), 3), editP99: round(quantile(edits, 0.99), 3), catchUpMs: round(catchUpMs), catchUpKB: round(packet.length / 1e3) };
}

if (!isMainThread) await people();
else {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to an empty Postgres database that may be wiped.");
  const db = await postgresDb(url, 12);
  await db.exec("drop schema public cascade; create schema public");
  await db.exec(readFileSync(new URL("../src/server/schema.sql", import.meta.url), "utf8"));
  const [version] = await db.query<{ v: string }>("select split_part(version(), ' on ', 1) as v");
  const [fsync] = await db.query<{ s: string }>("select current_setting('synchronous_commit') || '/' || current_setting('fsync') as s");
  const save = (name: string, result: object) => {
    console.log(name, JSON.stringify(result, null, 1));
    writeFileSync(new URL(`../results/${name}.json`, import.meta.url), JSON.stringify({ machine: `${cpus().length} x ${cpus()[0]!.model.trim()}, ${version!.v}, Node ${process.version}, synchronous_commit/fsync ${fsync!.s}`, ...result }, null, 2) + "\n");
  };
  const only = process.argv[2];

  if (!only || only === "gap") save("gap", await gap(db));
  if (!only || only === "writes") {
    await seed(db, { workspace: "writes", issues: 1000 });
    const busy = { count: 50, writers: 50, inFlight: 4 };
    save("writes", { ...busy, single: await load(db, "writes", 1, busy), grouped: await load(db, "writes", 200, busy) });
  }
  if (!only || only === "fanout") {
    await seed(db, { workspace: "fanout", issues: 1000 });
    const rooms = [];
    for (const count of [10, 100, 500]) rooms.push({ count, ...(await load(db, "fanout", 200, { count, writers: 5, inFlight: 1 })) });
    save("fanout", { rooms });
  }
  if (!only || only === "size") {
    const sizes = [];
    for (const issues of [1000, 10_000, 50_000]) sizes.push(await catchUp(db, issues));
    save("size", { sizes });
  }
  await db.close();
}
