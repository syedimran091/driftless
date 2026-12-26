import { afterAll, beforeAll, expect, test } from "vitest";
import type { Db } from "../src/server/db.ts";
import { seed, type Seeded } from "../src/server/seed.ts";
import { SyncServer } from "../src/server/sync.ts";
import type { ClientMessage, Op, Packet, ServerMessage } from "../src/shared/protocol.ts";
import { openDb } from "../sim/world.ts";

let db: Db, server: SyncServer, data: Seeded;
beforeAll(async () => {
  db = await openDb();
  data = await seed(db, { workspace: "t", issues: 30, people: 4 });
  server = await new SyncServer(db).start();
});
afterAll(async () => { await server.stop(); await db.close(); });

let clients = 0;
/** A bare connection, to say things a well-behaved client never would. */
async function person(index: number) {
  const user = { id: data.users[index]!, workspace: data.workspace };
  const clientId = `client-${++clients}`;
  const heard: ServerMessage[] = [];
  let closed = false, next = 0;
  const { cursor, groups, rows } = await server.bootstrap(user, clientId);
  const link = await server.connect(user, (json) => heard.push(JSON.parse(json)), () => (closed = true));
  const say = async (message: ClientMessage) => { link.receive(JSON.stringify(message)); await server.idle(); };
  await say({ t: "hello", clientId, cursor, groups });
  return {
    user, rows, heard, say, clientId, link, isClosed: () => closed,
    packets: () => heard.filter((m): m is Packet => m.t === "packet"),
    /** Returns the reason if the change was refused. */
    async try(...ops: unknown[]) {
      await say({ t: "push", mutations: [{ id: ++next, ops: ops as Op[] }] });
      return this.packets().flatMap((p) => p.rejected ?? []).find((r) => r.mutation === next)?.reason ?? null;
    },
  };
}
const issueOf = (rows: { model: string; group: string; id: string; data: Record<string, unknown> }[], secret: boolean) => rows.find((r) => r.model === "issue" && r.group.startsWith("t:") === secret)!;

test("a person outside a private team never receives any of it", async () => {
  const insider = await person(0), outsider = await person(2);
  expect(outsider.rows.some((row) => row.group !== "ws")).toBe(false);
  const secret = issueOf(insider.rows, true);
  expect(await insider.try({ t: "update", model: "issue", id: secret.id, data: { title: "launch codes" } })).toBeNull();
  expect(JSON.stringify(outsider.heard)).not.toContain("launch codes");
  // Knowing the id does not help, and the answer does not confirm that it exists.
  const denied = await outsider.try({ t: "update", model: "issue", id: secret.id, data: { title: "x" } });
  expect(denied).toBe(await outsider.try({ t: "update", model: "issue", id: "made-up-id", data: { title: "x" } }));
  expect(await outsider.try({ t: "create", model: "comment", id: "peek-1", data: { issueId: secret.id, body: "hi" } })).toBe("That issue was deleted.");
  expect(await outsider.try({ t: "create", model: "member", id: "sneak-1", data: { teamId: data.teams[2]!.id, userId: outsider.user.id } })).toBe("That team is gone.");
});

test("presence does not give away which private issue someone has open", async () => {
  const insider = await person(0), outsider = await person(2);
  const secret = issueOf(insider.rows, true);
  await insider.say({ t: "look", issueId: secret.id });
  const last = outsider.heard.filter((m) => m.t === "peers").at(-1)!;
  expect(JSON.stringify(last)).not.toContain(secret.id);
});

test("the server decides authorship, numbers and times, whatever the client claims", async () => {
  const me = await person(1);
  const team = data.teams[0]!.id;
  expect(await me.try({ t: "create", model: "issue", id: "forged-1", data: { teamId: team, title: "hi", description: [], status: "todo", priority: "none", assigneeId: null, rank: "V", number: 999999, createdBy: data.users[0], createdAt: 1 } })).toBeNull();
  const [row] = await db.query<{ number: number; created_by: string }>("select number, created_by, created_at from issues where id = 'forged-1'");
  expect(row!.created_by).toBe(me.user.id);
  expect(row!.number).toBeLessThan(1000);
});

test("bad input is refused with a reason and does not hurt the connection", async () => {
  const me = await person(1);
  const { id } = issueOf(me.rows, false);
  const update = (patch: unknown) => me.try({ t: "update", model: "issue", id, data: patch });
  expect(await update({ status: "exploded" })).toMatch(/status/);
  expect(await update({ workspace_id: "other" })).toMatch(/no field/);
  expect(await update({ constructor: 1 })).toMatch(/no field/);
  expect(await update({ title: "  " })).toMatch(/title/);
  expect(await update({ description: [{ ins: "x", id: [1, "a"], after: [77, "ghost"] }] })).toMatch(/merged/);
  expect(await update({ title: "with a \u0000 byte" })).toMatch(/could not save/); // Postgres refuses it, not our checks.
  expect(await me.try({ t: "update", model: "user", id: me.user.id, data: { name: "root" } })).toMatch(/not understood/);
  expect(await me.try({ t: "dance" })).toMatch(/not understood/);
  expect(await update({ title: "fine" })).toBeNull();
  expect(me.isClosed()).toBe(false);
});

test("one bad mutation in a shared transaction does not take the others with it", async () => {
  const me = await person(1);
  const { id } = issueOf(me.rows, false);
  const title = (text: string): Op[] => [{ t: "update", model: "issue", id, data: { title: text } }];
  await me.say({ t: "push", mutations: [{ id: 1, ops: title("one") }, { id: 2, ops: title("two\u0000") }, { id: 3, ops: title("three") }] });
  expect((await db.query<{ title: string }>("select title from issues where id = $1", [id]))[0]!.title).toBe("three");
  expect(me.packets().flatMap((p) => p.rejected ?? []).map((r) => r.mutation)).toEqual([2]);
});

test("a resend is ignored and a gap ends the connection", async () => {
  const me = await person(1);
  const { id } = issueOf(me.rows, false);
  const comment = (n: number): Op[] => [{ t: "create", model: "comment", id: `twice-${n}`, data: { issueId: id, body: "once" } }];
  await me.say({ t: "push", mutations: [{ id: 1, ops: comment(1) }] });
  await me.say({ t: "push", mutations: [{ id: 1, ops: comment(2) }, { id: 2, ops: comment(3) }] });
  expect((await db.query<{ id: string }>("select id from comments where id like 'twice-%' order by id")).map((r) => r.id)).toEqual(["twice-1", "twice-3"]);
  await me.say({ t: "push", mutations: [{ id: 9, ops: comment(9) }] });
  expect(me.isClosed()).toBe(true);
});

test("nobody can speak for another person's client", async () => {
  const victim = await person(0);
  const link = await server.connect({ id: data.users[2]!, workspace: "t" }, () => {}, () => (closed = true));
  let closed = false;
  link.receive(JSON.stringify({ t: "hello", clientId: victim.clientId, cursor: 0, groups: [] }));
  await server.idle();
  expect(closed).toBe(true);
});

test("a member can be taken out, and their open work is handed back", async () => {
  const boss = await person(0);
  const team = data.teams[2]!;
  const other = data.users[1]!;
  const mine = boss.rows.find((r) => r.model === "issue" && r.group === team.group)!;
  await boss.try({ t: "update", model: "issue", id: mine.id, data: { assigneeId: other } });
  const colleague = await person(1);
  const member = boss.rows.find((r) => r.model === "member" && r.data.userId === other)!;
  expect(await boss.try({ t: "delete", model: "member", id: member.id })).toBeNull();
  const last = colleague.packets().at(-1)!;
  expect(last.drop).toEqual([team.group]);
  expect(last.entries.some((entry) => entry.group === team.group)).toBe(false);
  expect((await db.query<{ a: string | null }>("select assignee_id as a from issues where id = $1", [mine.id]))[0]!.a).toBeNull();
  const own = boss.rows.find((r) => r.model === "member" && r.data.userId === data.users[0])!;
  expect(await boss.try({ t: "delete", model: "member", id: own.id })).toMatch(/at least one/);
});
