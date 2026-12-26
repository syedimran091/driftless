/**
 * A whole deployment in one process: the real server on the real SQL (PGlite), several
 * real clients, and a network and disks that misbehave on command.
 *
 * Nothing happens by itself. A seeded random number generator picks every next event:
 * someone types, one message is delivered, a connection dies, a laptop loses power, the
 * server restarts. The same seed always tells the same story, so a failure can be
 * replayed and stepped through.
 */
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { SyncClient, type ClientOptions, type Clock, type LinkEvents, type Transport } from "../src/client/client.ts";
import { MemoryStore, rowKey } from "../src/client/store.ts";
import { pgliteDb, type Db } from "../src/server/db.ts";
import { readRows } from "../src/server/rows.ts";
import { randomFrom, seed as seedWorkspace, type Seeded } from "../src/server/seed.ts";
import { groupsOf } from "../src/server/mutate.ts";
import { SyncServer, type Connection, type SyncOptions } from "../src/server/sync.ts";
import type { Op, Row } from "../src/shared/protocol.ts";
import { rankBetween } from "../src/shared/rank.ts";
import { MODEL_NAMES, PRIORITIES, STATUSES, type Issue } from "../src/shared/schema.ts";
import { diffText, toText } from "../src/shared/text.ts";

export type Planted = NonNullable<SyncOptions["planted"]> | NonNullable<ClientOptions["planted"]>;

export async function openDb(): Promise<Db> {
  const db = pgliteDb(new PGlite());
  await db.exec(readFileSync(new URL("../src/server/schema.sql", import.meta.url), "utf8"));
  return db;
}

interface Wire { toServer: string[]; toClient: string[]; events: LinkEvents; connection: Connection | null; opening: boolean; closed: boolean }

/** One person at one computer. The disk survives a crash; everything else is lost. */
class Device {
  readonly name: string;
  readonly userId: string;
  readonly disk: MemoryStore;
  client!: SyncClient;
  wire: Wire | null = null;
  online = true;
  timers: (() => void)[] = [];
  /** What this person typed and has not been told was refused. Checked at the end. */
  readonly comments = new Map<string, string>();
  refused = 0;

  constructor(name: string, userId: string) {
    this.name = name;
    this.userId = userId;
    this.disk = new MemoryStore(name);
  }
}

export interface Report { seed: number; steps: number; events: Record<string, number>; mutations: number; refused: number }

export class Violation extends Error {}

export class World {
  private readonly db: Db;
  private readonly random: () => number;
  private readonly seedNumber: number;
  private readonly planted: Planted | undefined;
  private server!: SyncServer;
  private seeded!: Seeded;
  private devices: Device[] = [];
  private time = 1_700_000_000_000;
  private ids = 0;
  private readonly events: Record<string, number> = {};
  /** While set, the server's writes wait for it. */
  private stall: { promise: Promise<void>; release: () => void } | null = null;
  trace: string[] = [];

  constructor(db: Db, seedNumber: number, planted?: Planted) {
    this.db = db;
    this.seedNumber = seedNumber;
    this.random = randomFrom(seedNumber);
    this.planted = planted;
  }

  private pick<T>(list: readonly T[]): T { return list[Math.floor(this.random() * list.length)]!; }
  private newId(kind: string): string { return `${this.seeded.workspace}-${kind}${++this.ids}`; }

  // ------------------------------------------------------------------- set-up

  private async startServer(): Promise<void> {
    const planted = this.planted === "forget-on-send" || this.planted === "rows-first" ? undefined : this.planted;
    // Small limits, so that "too far behind" happens often instead of never.
    this.server = await new SyncServer(this.db, { now: () => this.time, maxCatchUp: 40, batch: this.pick([1, 3, 200]), stall: () => this.stall?.promise ?? null, ...(planted && { planted }) }).start();
  }

  private boot(device: Device): Promise<void> {
    const clock: Clock = {
      now: () => this.time,
      after: (ms, run) => {
        // Heartbeats would only add noise here. Reconnects are kept, and fire when chosen.
        if (ms >= 10_000) return () => {};
        device.timers.push(run);
        return () => (device.timers = device.timers.filter((timer) => timer !== run));
      },
    };
    const transport: Transport = {
      connect: (events) => {
        const wire: Wire = { toServer: [], toClient: [], events, connection: null, opening: true, closed: false };
        device.wire = wire;
        return { send: (json) => void wire.toServer.push(json), close: () => this.cut(device, wire, false) };
      },
      bootstrap: (clientId) => {
        if (!device.online) return Promise.reject(new Error("offline"));
        return this.server.bootstrap({ id: device.userId, workspace: this.seeded.workspace }, clientId).then((b) => structuredClone(b));
      },
    };
    const planted = this.planted === "forget-on-send" || this.planted === "rows-first" ? this.planted : undefined;
    device.timers = [];
    device.client = new SyncClient({
      userId: device.userId, store: device.disk, transport, clock, site: this.newId("s"), newKey: () => this.newId("m"), random: this.random,
      ...(planted && { planted }),
    });
    device.client.onRejected = (rejections) => {
      device.refused += rejections.length;
      this.trace.push(`${device.name} refused: ${rejections.map((r) => `${r.mutation} ${r.reason}`).join("; ")}`);
    };
    return device.client.load().then(() => device.client.start());
  }

  /** Both directions die at once, and whatever was on the way is lost. */
  private cut(device: Device, wire: Wire, tellClient: boolean): void {
    if (wire.closed) return;
    wire.closed = true;
    wire.connection?.close();
    if (device.wire === wire) device.wire = null;
    if (tellClient) wire.events.closed();
  }

  private resume(): void {
    this.stall?.release();
    this.stall = null;
  }

  private async settle(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await this.server.idle();
      for (const device of this.devices) await device.client.idle();
    }
  }

  // ------------------------------------------------------------------- events

  private async deliver(device: Device): Promise<void> {
    const wire = device.wire;
    if (!wire) return;
    if (wire.opening) {
      wire.opening = false;
      if (!device.online) return this.cut(device, wire, true);
      const user = { id: device.userId, workspace: this.seeded.workspace };
      wire.connection = await this.server.connect(user, (json) => wire.closed || wire.toClient.push(json), () => this.cut(device, wire, true));
      wire.events.open();
      return;
    }
    const goingUp = wire.toServer.length && (!wire.toClient.length || this.random() < 0.5);
    if (goingUp) wire.connection!.receive(wire.toServer.shift()!);
    else if (wire.toClient.length) wire.events.message(wire.toClient.shift()!);
  }

  private edit(device: Device): void {
    const { replica } = device.client;
    if (replica.cursor === null) return;
    const issues = [...replica.all("issue")].sort((a, b) => (a.id < b.id ? -1 : 1));
    const teams = [...replica.all("team")].sort((a, b) => (a.id < b.id ? -1 : 1));
    const issue = issues.length ? this.pick(issues) : null;
    const update = (data: Record<string, unknown>): Op[] => [{ t: "update", model: "issue", id: issue!.id, data }];
    const roll = this.random();
    let ops: Op[] = [];

    if (roll < 0.15 || !issue) {
      const id = this.newId("i");
      ops = [{ t: "create", model: "issue", id, data: { teamId: this.pick(teams).id, title: `Issue ${id}`, description: diffText([], "first line", device.client.options.site), status: "todo", priority: "none", assigneeId: this.random() < 0.5 ? this.pick(this.seeded.users) : null, rank: rankBetween(null, null, this.random) } }];
    } else if (roll < 0.35) {
      const id = this.newId("c");
      const body = `from ${device.name} ${id}`;
      device.comments.set(id, issue.id);
      ops = [{ t: "create", model: "comment", id, data: { issueId: issue.id, body } }];
    } else if (roll < 0.55) {
      const text = toText(issue.description);
      const at = Math.floor(this.random() * (text.length + 1));
      const removed = Math.floor(this.random() * 4);
      const next = text.slice(0, at) + this.pick(["x", "hello ", "", "yz"]) + text.slice(at + removed);
      const description = diffText(issue.description, next, device.client.options.site);
      if (description.length) ops = update({ description });
    } else if (roll < 0.7) ops = update({ status: this.pick(STATUSES), rank: rankBetween(issue.rank, null, this.random) });
    else if (roll < 0.76) ops = update({ priority: this.pick(PRIORITIES), title: `Renamed by ${device.name} ${this.ids}` });
    else if (roll < 0.82) ops = update({ assigneeId: this.pick(this.seeded.users) });
    else if (roll < 0.88) ops = update({ teamId: this.pick(teams).id }); // May move it in or out of the private team.
    else if (roll < 0.92) ops = [{ t: "delete", model: "issue", id: issue.id }];
    else if (roll < 0.97) {
      // Give or take away access to the private team.
      const secret = teams.find((team) => team.private);
      if (secret) {
        const members = [...replica.all("member")].sort((a, b) => (a.id < b.id ? -1 : 1));
        const outside = this.seeded.users.filter((user) => !members.some((member) => member.userId === user));
        if (outside.length && this.random() < 0.5) ops = [{ t: "create", model: "member", id: this.newId("mb"), data: { teamId: secret.id, userId: this.pick(outside) } }];
        else if (members.length) ops = [{ t: "delete", model: "member", id: this.pick(members).id }];
      }
    } else {
      // Two ops of which the second is refused: the first must not happen either.
      ops = [{ t: "update", model: "issue", id: issue.id, data: { title: "HALF DONE" } }, { t: "delete", model: "issue", id: "no-such-issue" }];
    }
    if (ops.length) device.client.mutate(ops);
  }

  private async step(): Promise<void> {
    const device = this.pick(this.devices);
    const roll = this.random();
    let event: string;
    if (roll < 0.3) {
      event = "edit";
      this.edit(device);
      // Sometimes the power goes before the edit reaches the disk or the network.
      if (this.random() < 0.05) {
        event = "edit then crash";
        await this.crash(device);
      }
    } else if (roll < 0.86) {
      event = "deliver";
      await this.deliver(device);
    } else if (roll < 0.89) {
      event = "connection cut";
      if (device.wire) this.cut(device, device.wire, true);
    } else if (roll < 0.92) {
      event = device.online ? "goes offline" : "comes back";
      device.online = !device.online;
      if (!device.online && device.wire) this.cut(device, device.wire, true);
    } else if (roll < 0.94) {
      event = "crash";
      await this.crash(device);
    } else if (roll < 0.95) {
      event = "server restart";
      this.resume();
      for (const each of this.devices) if (each.wire) this.cut(each, each.wire, true);
      await this.server.stop();
      await this.startServer();
    } else if (roll < 0.955) {
      event = this.stall ? "database resumes" : "database stalls";
      if (this.stall) this.resume();
      else {
        let release = () => {};
        this.stall = { promise: new Promise((resolve) => (release = resolve)), release };
      }
    } else if (roll < 0.965) {
      event = "log trimmed";
      await this.server.trim(this.seeded.workspace, Math.floor(this.random() * 20));
    } else {
      event = "timer";
      for (const timer of device.timers.splice(0)) timer();
    }
    this.time += Math.floor(this.random() * 2000);
    this.events[event] = (this.events[event] ?? 0) + 1;
    this.trace.push(`${device.name} ${event}`);
    await this.settle();
    await this.checkAlways(device, event);
  }

  private async crash(device: Device): Promise<void> {
    const old = device.client;
    if (device.wire) this.cut(device, device.wire, false);
    device.wire = null;
    old.stop();
    await old.idle();
    await this.boot(device);
  }

  // ------------------------------------------------------------------- checks

  private fail(message: string): never {
    throw new Violation(`seed ${this.seedNumber}: ${message}`);
  }

  /** True after every single event. */
  private async checkAlways(device: Device, event: string): Promise<void> {
    const { replica } = device.client;
    if (replica.cursor === null) return;
    for (const row of replica.snapshot("base")) {
      if (!replica.groups.includes(row.group)) this.fail(`${device.name} holds ${rowKey(row)} from a group it cannot see`);
    }
    // A copy that claims to be up to date must be exactly what the server has.
    const [server] = await this.db.query<{ last: number }>("select last_sync_id as last from workspaces where id = $1", [this.seeded.workspace]);
    if (replica.cursor === server!.last && device.wire) this.compare(device.name, `after ${event}`, replica.snapshot("base"), await this.truth(device.userId));
    // The person's own unconfirmed comments must stay on their screen the whole time.
    for (const mutation of replica.pending) for (const op of mutation.ops) {
      if (op.t !== "create" || op.model !== "comment") continue;
      if (replica.get("issue", op.data.issueId as string) && !replica.get("comment", op.id)) this.fail(`${device.name} lost sight of its own ${op.id}`);
    }
    for (const [id, issueId] of device.comments) {
      const waiting = replica.pending.some((mutation) => mutation.ops.some((op) => op.id === id));
      if (waiting || replica.get("comment", id) || !replica.get("issue", issueId)) continue;
      // Not waiting and not visible. Fine if the server has decided; a flicker if it has not said so yet.
      const [row] = await this.db.query<{ sync: number }>("select max(sync_id) as sync from sync_log where row_id = $1 or (client_id = $2 and action = 'X')", [id, device.name]);
      const [known] = await this.db.query("select 1 from comments where id = $1", [id]);
      if (known && replica.groups.length && (row?.sync ?? 0) > replica.cursor) this.fail(`${device.name}'s ${id} flickered: acknowledged before it arrived`);
    }
  }

  private compare(who: string, when: string, have: Row[], want: Row[]): void {
    const a = have.map((row) => canonical(row)), b = want.map((row) => canonical(row));
    if (a.join("\n") === b.join("\n")) return;
    const wrong = a.filter((row) => !b.includes(row)).slice(0, 2), missing = b.filter((row) => !a.includes(row)).slice(0, 2);
    this.fail(`${who} drifted, ${when}.\n  has:   ${wrong.join("\n         ") || "-"}\n  wants: ${missing.join("\n         ") || "-"}`);
  }

  private async truth(userId: string): Promise<Row[]> {
    const groups = await groupsOf(this.db.query, this.seeded.workspace, userId);
    const rows: Row[] = [];
    for (const model of MODEL_NAMES) rows.push(...(await readRows(this.db.query, this.seeded.workspace, model, "grp = any($2::text[])", [groups])));
    return rows.sort((a, b) => (rowKey(a) < rowKey(b) ? -1 : 1));
  }

  /** The network heals, everyone comes back, and all copies must agree. */
  private async checkFinal(): Promise<void> {
    this.resume();
    for (const device of this.devices) device.online = true;
    for (let round = 0; ; round++) {
      let busy = false;
      for (const device of this.devices) {
        for (const timer of device.timers.splice(0)) timer();
        while (device.wire && (device.wire.opening || device.wire.toServer.length || device.wire.toClient.length)) {
          busy = true;
          await this.deliver(device);
          await this.settle();
        }
        if (device.client.status.state !== "live" || device.client.replica.pending.length) busy = true;
      }
      if (!busy) break;
      if (round > 60) this.fail(`never came to rest: ${this.devices.map((d) => `${d.name} ${JSON.stringify(d.client.status)}`).join(", ")}`);
    }
    for (const device of this.devices) {
      const want = await this.truth(device.userId);
      for (const [where, have] of [["memory", device.client.replica.snapshot()], ["disk", (await device.disk.load()).rows.sort((a, b) => (rowKey(a) < rowKey(b) ? -1 : 1))]] as const) {
        this.compare(device.name, `at the end, ${where}`, have, want);
      }
    }
    // Every mutation happened exactly once: one number, one sync id.
    const twice = await this.db.query("select client_id, mutation_id from sync_log where workspace_id = $1 group by 1, 2 having count(distinct sync_id) > 1", [this.seeded.workspace]);
    if (twice.length) this.fail(`applied twice: ${JSON.stringify(twice[0])}`);
    const gaps = await this.db.query("select 1 from (select sync_id - lag(sync_id) over (order by sync_id) as step from (select distinct sync_id from sync_log where workspace_id = $1) d) s where step > 1", [this.seeded.workspace]);
    if (gaps.length) this.fail("the log has a gap");
  }

  async run(steps: number): Promise<Report> {
    this.seeded = await seedWorkspace(this.db, { workspace: `w${this.seedNumber}`, issues: 8, people: 4, random: this.random, now: this.time });
    await this.startServer();
    // Two devices for the first person, so that "me on my phone" is covered too.
    this.devices = [0, 0, 1, 2, 3].map((user, i) => new Device(`${this.seeded.workspace}-dev${i}`, this.seeded.users[user]!));
    for (const device of this.devices) await this.boot(device);
    try {
      for (let i = 0; i < steps; i++) await this.step();
      await this.checkFinal();
      const [count] = await this.db.query<{ n: number }>("select sum(last_mutation_id)::int as n from clients where workspace_id = $1", [this.seeded.workspace]);
      return { seed: this.seedNumber, steps, events: this.events, mutations: count!.n ?? 0, refused: this.devices.reduce((sum, device) => sum + device.refused, 0) };
    } finally {
      this.resume();
      await this.server.stop();
      await this.db.query("delete from workspaces where id = $1", [this.seeded.workspace]);
    }
  }
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, inner) => (inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1))) : inner));
}

export type { Issue };
