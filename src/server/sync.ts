/**
 * The sync server. One Room per workspace has two jobs:
 *
 *   write: take mutations from every connection and commit them in one transaction
 *   pump:  read new log entries and send each connection the ones it may see
 *
 * The two never talk directly. The pump reads what was committed, so it makes no
 * difference whether this process or another one wrote it.
 */
import type { Bootstrap, ClientMessage, Entry, Group, Mutation, Packet, Peer, Rejection, ServerMessage, SyncId } from "../shared/protocol.ts";
import { isId, MODEL_NAMES, type ModelName } from "../shared/schema.ts";
import type { Db, Query } from "./db.ts";
import { applyMutation, groupsOf, Refused, type Draft } from "./mutate.ts";
import { readRow, readRows } from "./rows.ts";

export interface SyncOptions {
  /** Pushes that share one transaction. 1 turns group commit off. */
  batch: number;
  /** Further behind than this, a full download is cheaper than replaying the log. */
  maxCatchUp: number;
  now: () => number;
  /** Lets the simulator hold a transaction back, as a slow database would. */
  stall?: () => Promise<void> | null;
  /** Bugs that the simulator must be able to find. Never set outside sim/. */
  planted?: "no-dedupe" | "leak-after-removal" | "ack-early" | "split-packets";
}

export interface Connection {
  receive(json: string): void;
  close(): void;
}

interface LogRow { sync: SyncId; grp: Group; action: Entry["a"] | "X"; model: ModelName; row_id: string; data: Entry["data"] | null; client_id: string | null; mutation_id: number | null }
const LOG = "select sync_id as sync, grp, action, model, row_id, data, client_id, mutation_id from sync_log where workspace_id = $1 and sync_id > $2 and sync_id <= $3 order by sync_id, seq";

const toEntry = (row: LogRow): Entry => ({ sync: row.sync, a: row.action as Entry["a"], group: row.grp, model: row.model, id: row.row_id, ...(row.data && { data: row.data }) });

export class SyncServer {
  readonly db: Db;
  readonly options: SyncOptions;
  private readonly rooms = new Map<string, Promise<Room>>();
  private unlisten: (() => Promise<void>) | undefined;

  constructor(db: Db, options: Partial<SyncOptions> = {}) {
    this.db = db;
    this.options = { batch: 200, maxCatchUp: 5000, now: Date.now, ...options };
  }

  async start(): Promise<this> {
    this.unlisten = await this.db.listen("driftless", (workspace) => {
      // "*" means that the listening connection was lost for a while: look everywhere.
      for (const [id, room] of this.rooms) if (workspace === "*" || workspace === id) void room.then((r) => r.pump());
    });
    return this;
  }

  async stop(): Promise<void> {
    await this.unlisten?.();
    for (const room of this.rooms.values()) (await room).closeAll();
    await this.idle();
  }

  private room(workspace: string): Promise<Room> {
    let room = this.rooms.get(workspace);
    if (!room) {
      room = this.db
        .query<{ last: SyncId }>("select last_sync_id as last from workspaces where id = $1", [workspace])
        .then(([found]) => new Room(this, workspace, found?.last ?? 0));
      room.catch(() => this.rooms.delete(workspace));
      this.rooms.set(workspace, room);
    }
    return room;
  }

  async connect(user: { id: string; workspace: string }, send: (json: string) => void, hangUp: () => void): Promise<Connection> {
    return (await this.room(user.workspace)).join(user.id, send, hangUp);
  }

  /** Everything this person may see, as of one sync id. */
  bootstrap(user: { id: string; workspace: string }, clientId: string): Promise<Bootstrap> {
    return this.db.tx(async (query) => {
      const [workspace] = await query<{ last: SyncId }>("select last_sync_id as last from workspaces where id = $1", [user.workspace]);
      const groups = await groupsOf(query, user.workspace, user.id);
      const [client] = await query<{ ack: number }>("select last_mutation_id as ack from clients where id = $1 and user_id = $2", [clientId, user.id]);
      const rows = [];
      for (const model of MODEL_NAMES) rows.push(...(await readRows(query, user.workspace, model, "grp = any($2::text[])", [groups])));
      return { cursor: workspace!.last, ack: client?.ack ?? 0, groups, rows };
    }, "snapshot");
  }

  /** Throws away old log entries. A client that still needed them will download everything again. */
  async trim(workspace: string, keep: number): Promise<void> {
    await this.db.tx(async (query) => {
      const [row] = await query<{ last: SyncId }>("select last_sync_id as last from workspaces where id = $1 for update", [workspace]);
      const upTo = Math.max(0, row!.last - keep);
      await query("update workspaces set trimmed_to = greatest(trimmed_to, $2) where id = $1", [workspace, upTo]);
      await query("delete from sync_log where workspace_id = $1 and sync_id <= $2", [workspace, upTo]);
    });
  }

  /** Resolves once nothing is queued or in flight. For tests and shutdown. */
  async idle(): Promise<void> {
    for (const room of this.rooms.values()) await (await room).idle();
  }
}

interface Push { from: Member; mutations: Mutation[] }

/** A connection, as its room sees it. */
interface Member {
  peer: string;
  userId: string;
  clientId: string | null;
  issueId: string | null;
  issueGroup: Group | null;
  groups: Set<Group>;
  /** The newest sync id that was sent, or passed over because this person may not see it. */
  cursor: SyncId;
  /** The `to` of the last packet sent, which the next one must start from. */
  sent: SyncId;
  /** False until the first catch-up is done, and again while access is being recalculated. */
  live: boolean;
  send(message: ServerMessage | string): void;
  close(): void;
}

let peers = 0;

class Room {
  private readonly server: SyncServer;
  private readonly workspace: string;
  private cursor: SyncId;
  private readonly members = new Set<Member>();
  private queue: Push[] = [];
  private writing: Promise<void> | null = null;
  private pumping: Promise<void> | null = null;
  private pumpAgain = false;
  private stalled = false;
  private readonly tasks = new Set<Promise<unknown>>();

  constructor(server: SyncServer, workspace: string, cursor: SyncId) {
    this.server = server;
    this.workspace = workspace;
    this.cursor = cursor;
  }

  private get db() { return this.server.db; }
  private get options() { return this.server.options; }

  private track(task: Promise<unknown>): void {
    const settled = task.catch((error) => console.error("sync:", error)).finally(() => this.tasks.delete(settled));
    this.tasks.add(settled);
  }

  async idle(): Promise<void> {
    const writing = () => (this.stalled ? null : this.writing);
    while (writing() || this.pumping || this.tasks.size) await Promise.all([writing(), this.pumping, ...this.tasks]);
  }

  closeAll(): void {
    for (const member of [...this.members]) member.close();
  }

  // ---------------------------------------------------------------- connections

  join(userId: string, send: (json: string) => void, hangUp: () => void): Connection {
    const member: Member = {
      peer: `p${++peers}`, userId, clientId: null, issueId: null, issueGroup: null,
      groups: new Set(), cursor: 0, sent: 0, live: false,
      send: (message) => this.members.has(member) && send(typeof message === "string" ? message : JSON.stringify(message)),
      close: () => {
        if (!this.members.delete(member)) return;
        hangUp();
        this.sendPeers();
      },
    };
    this.members.add(member);
    return {
      receive: (json) => {
        let message: ClientMessage;
        try {
          message = JSON.parse(json);
        } catch {
          return member.close();
        }
        this.receive(member, message);
      },
      close: () => member.close(),
    };
  }

  private receive(member: Member, message: ClientMessage): void {
    if (message.t === "ping") return member.send({ t: "pong" });
    if (message.t === "hello") return this.track(this.hello(member, message));
    if (!member.clientId) return member.close();
    if (message.t === "look") return this.track(this.look(member, message.issueId));
    if (message.t !== "push" || !Array.isArray(message.mutations) || message.mutations.length > 500) return member.close();
    this.queue.push({ from: member, mutations: message.mutations });
    this.writing ??= this.write().finally(() => (this.writing = null));
  }

  private async hello(member: Member, hello: Extract<ClientMessage, { t: "hello" }>): Promise<void> {
    if (!isId(hello.clientId) || !Number.isSafeInteger(hello.cursor) || !Array.isArray(hello.groups) || member.clientId) return member.close();
    await this.db.query("insert into clients (id, workspace_id, user_id) values ($1, $2, $3) on conflict do nothing", [hello.clientId, this.workspace, member.userId]);
    const [owner] = await this.db.query<{ user_id: string }>("select user_id from clients where id = $1 and workspace_id = $2", [hello.clientId, this.workspace]);
    if (owner?.user_id !== member.userId) return member.close();
    member.clientId = hello.clientId;
    member.cursor = member.sent = hello.cursor;
    member.groups = new Set(hello.groups);
    await this.catchUp(member, true);
    this.sendPeers();
  }

  private async look(member: Member, issueId: string | null): Promise<void> {
    const issue = isId(issueId) ? await readRow(this.db.query, this.workspace, "issue", issueId) : null;
    member.issueId = issue?.id ?? null;
    member.issueGroup = issue?.group ?? null;
    this.sendPeers();
  }

  /** Who is here, and which issue they have open if the reader may see that issue. */
  private sendPeers(): void {
    for (const to of this.members) {
      if (!to.live) continue;
      const list: Peer[] = [...this.members]
        .filter((m) => m.live && m !== to)
        .map((m) => ({ peer: m.peer, userId: m.userId, issueId: m.issueGroup && to.groups.has(m.issueGroup) ? m.issueId : null }));
      to.send({ t: "peers", peers: list });
    }
  }

  // --------------------------------------------------------------------- write

  /**
   * Group commit. While one transaction is being committed more pushes pile up, and
   * the next transaction takes all of them. The busier it gets, the bigger the batches.
   */
  private async write(): Promise<void> {
    while (this.queue.length) {
      const stall = this.options.stall?.();
      if (stall) {
        this.stalled = true;
        await stall;
        this.stalled = false;
      }
      const batch = this.queue.splice(0, this.options.batch);
      try {
        await this.commit(batch);
      } catch (error) {
        if (batch.length === 1 && batch[0]!.mutations.length === 1) await this.commitAlone(batch[0]!, error);
        else {
          // Something in here broke the transaction. Go one by one so that it only hurts itself.
          for (const push of batch) for (const mutation of push.mutations) {
            const alone = { from: push.from, mutations: [mutation] };
            await this.commit([alone]).catch((cause) => this.commitAlone(alone, cause));
          }
        }
      }
      void this.pump();
    }
  }

  /** The mutation failed inside Postgres. Bad data is refused for good; anything else is worth a retry. */
  private async commitAlone(push: Push, error: unknown): Promise<void> {
    const code = (error as { code?: string }).code ?? "";
    if (!/^2[23]/.test(code)) {
      console.error("sync: write failed, dropping the connection so that the client sends it again:", (error as Error).message);
      return push.from.close();
    }
    await this.commit([push], "The server could not save that.").catch(() => push.from.close());
  }

  private commit(batch: Push[], refuseWith?: string): Promise<void> {
    const { now, planted } = this.options;
    return this.db.tx(async (query) => {
      // This lock is the whole ordering story: whoever holds it owns the next sync ids,
      // and nobody else gets one until this transaction is visible to every reader.
      const [workspace] = await query<{ last: SyncId }>("select last_sync_id as last from workspaces where id = $1 for update", [this.workspace]);
      let sync = workspace!.last;
      const start = sync;
      const acks = new Map<string, number>();
      const log: { sync: SyncId; seq: number; draft: Draft | null; reason?: string; client: string; mutation: number }[] = [];

      for (const { from, mutations } of batch) {
        const client = from.clientId!;
        if (!acks.has(client)) {
          const [row] = await query<{ ack: number }>("select last_mutation_id as ack from clients where id = $1", [client]);
          acks.set(client, row!.ack);
        }
        for (const mutation of mutations) {
          const last = acks.get(client)!;
          if (!Number.isSafeInteger(mutation?.id)) { from.close(); break; }
          if (mutation.id <= last && planted !== "no-dedupe") continue; // A resend. Its effects are already in.
          if (mutation.id > last + 1) { from.close(); break; } // One went missing on the way. Reconnecting resends it.
          const { drafts, reason } = refuseWith ? { drafts: [], reason: refuseWith } : await this.attempt(query, { workspace: this.workspace, userId: from.userId, now: now() }, mutation);
          sync++;
          acks.set(client, Math.max(last, mutation.id));
          // A mutation that changed nothing still gets a line, so that its author hears back.
          const lines: (Draft | null)[] = drafts.length ? drafts : [null];
          lines.forEach((draft, seq) => log.push({ sync, seq, draft, client, mutation: mutation.id, ...(reason && { reason }) }));
        }
      }
      if (sync === start) return;

      const column = <T>(pick: (line: (typeof log)[number]) => T) => log.map(pick);
      await query(
        `insert into sync_log (workspace_id, sync_id, seq, grp, action, model, row_id, data, client_id, mutation_id)
         select $1, s, q, g, a, m, r, d::jsonb, c, i
         from unnest($2::bigint[], $3::int[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::bigint[]) as t(s, q, g, a, m, r, d, c, i)`,
        [
          this.workspace, column((l) => l.sync), column((l) => l.seq), column((l) => l.draft?.group ?? ""), column((l) => l.draft?.a ?? "X"),
          column((l) => l.draft?.model ?? null), column((l) => l.draft?.id ?? null),
          column((l) => (l.draft ? (l.draft.data ? JSON.stringify(l.draft.data) : null) : l.reason ? JSON.stringify({ reason: l.reason }) : null)),
          column((l) => l.client), column((l) => l.mutation),
        ],
      );
      for (const [client, ack] of acks) await query("update clients set last_mutation_id = $2 where id = $1", [client, ack]);
      await query("update workspaces set last_sync_id = $2 where id = $1", [this.workspace, sync]);
      // Delivered by Postgres when, and only when, this transaction commits.
      await query("select pg_notify('driftless', $1)", [this.workspace]);
    });
  }

  private async attempt(query: Query, actor: { workspace: string; userId: string; now: number }, mutation: Mutation): Promise<{ drafts: Draft[]; reason?: string }> {
    // One op checks everything before it writes. Several ops may need to be taken back.
    const several = Array.isArray(mutation.ops) && mutation.ops.length > 1;
    if (several) await query("savepoint mutation");
    try {
      const drafts = await applyMutation(query, actor, mutation);
      if (several) await query("release savepoint mutation");
      return { drafts };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      if (several) await query("rollback to savepoint mutation");
      return { drafts: [], reason: error.message };
    }
  }

  // ---------------------------------------------------------------------- pump

  pump(): Promise<void> {
    this.pumpAgain = true;
    this.pumping ??= (async () => {
      while (this.pumpAgain) {
        this.pumpAgain = false;
        try {
          while (await this.pumpOnce());
        } catch (error) {
          console.error("sync: could not read the log:", (error as Error).message);
        }
      }
    })().finally(() => (this.pumping = null));
    return this.pumping;
  }

  private async pumpOnce(): Promise<boolean> {
    const rows = await this.db.query<LogRow>(LOG, [this.workspace, this.cursor, this.cursor + 500]);
    if (rows.length === 0) return false;
    const to = rows[rows.length - 1]!.sync;
    this.cursor = to;

    // Anyone whose access changed gets a personal packet instead of the shared one.
    const accessChanged = new Set(rows.filter((row) => row.model === "member" && row.action !== "U").map((row) => row.data!.userId as string));
    const shared = new Map<string, Entry[]>();
    for (const member of this.members) {
      if (!member.live) continue; // Its own catch-up will cover these entries.
      if (accessChanged.has(member.userId) && this.options.planted !== "leak-after-removal") {
        this.track(this.catchUp(member));
        continue;
      }
      const from = member.cursor;
      const key = `${from}|${[...member.groups].sort().join()}`;
      let entries = shared.get(key);
      if (!entries) shared.set(key, (entries = rows.filter((row) => row.sync > from && member.groups.has(row.grp)).map(toEntry)));
      const { ack, rejected } = this.acknowledged(rows, member);
      member.cursor = Math.max(from, to);
      if (entries.length === 0 && ack === 0) continue;
      this.sendPacket(member, { t: "packet", from: member.sent, to: member.cursor, ack, entries, ...(rejected.length && { rejected }) });
    }
    return true;
  }

  private sendPacket(member: Member, packet: Packet): void {
    member.sent = packet.to;
    if (this.options.planted === "ack-early" && packet.ack && packet.entries.length) {
      member.send({ ...packet, to: packet.from, entries: [] });
      return member.send({ ...packet, ack: 0 });
    }
    if (this.options.planted === "split-packets" && member.live && packet.entries.length > 1) {
      const [first, ...rest] = packet.entries;
      member.send({ ...packet, ack: 0, entries: [first!], to: first!.sync });
      return member.send({ ...packet, from: first!.sync, entries: rest, drop: [], rows: [] });
    }
    member.send(packet);
  }

  private acknowledged(rows: LogRow[], member: Member): { ack: number; rejected: Rejection[] } {
    let ack = 0;
    const rejected: Rejection[] = [];
    for (const row of rows) {
      if (row.client_id !== member.clientId || row.sync <= member.cursor) continue;
      ack = Math.max(ack, row.mutation_id!);
      if (row.action === "X" && row.data) rejected.push({ mutation: row.mutation_id!, reason: row.data.reason as string });
    }
    return { ack, rejected };
  }

  /**
   * Bring one connection up to date from wherever it is, including what it may see.
   *
   * Access is not replayed from the log, it is compared: these are the groups you had,
   * these are the groups you have now. A person who was removed and added back while
   * offline comes out right without a special case.
   */
  private async catchUp(member: Member, first = false): Promise<void> {
    if (!member.live && !first) return;
    member.live = false;
    do {
      const result = await this.db.tx(async (query) => {
        const [workspace] = await query<{ last: SyncId; trimmed: SyncId }>("select last_sync_id as last, trimmed_to as trimmed from workspaces where id = $1", [this.workspace]);
        const { last, trimmed } = workspace!;
        if (member.cursor < trimmed || member.cursor > last || last - member.cursor > this.options.maxCatchUp) return null;

        const groups = await groupsOf(query, this.workspace, member.userId);
        const drop = [...member.groups].filter((group) => !groups.includes(group));
        const added = groups.filter((group) => !member.groups.has(group));
        const log = await query<LogRow>(LOG, [this.workspace, member.cursor, last]);
        const [client] = await query<{ ack: number }>("select last_mutation_id as ack from clients where id = $1", [member.clientId]);
        const packet: Packet = {
          t: "packet", from: member.sent, to: last, ack: client!.ack,
          // New groups arrive as whole rows that are already up to date, so their entries are left out.
          entries: log.filter((row) => member.groups.has(row.grp) && groups.includes(row.grp)).map(toEntry),
        };
        const { rejected } = this.acknowledged(log, member);
        if (rejected.length) packet.rejected = rejected;
        if (drop.length || added.length) packet.groups = groups;
        if (drop.length) packet.drop = drop;
        if (added.length) {
          packet.rows = [];
          for (const model of MODEL_NAMES) packet.rows.push(...(await readRows(query, this.workspace, model, "grp = any($2::text[])", [added])));
        }
        return { packet, groups };
      }, "snapshot");

      if (!this.members.has(member)) return;
      if (!result) {
        // The client hangs up when it has read this. Closing from here would race with it.
        return member.send({ t: "reset" });
      }
      member.groups = new Set(result.groups);
      member.cursor = result.packet.to;
      this.sendPacket(member, result.packet);
      // The pump may have moved on while this was reading. Go round until level with it.
    } while (member.cursor < this.cursor);
    member.live = true;
  }
}
