/**
 * The rules. A client says what it wants; this file decides, writes the tables and
 * returns the log entries that tell everyone else.
 *
 * It always runs while holding the workspace lock, so what it reads cannot change
 * before it writes. Every check comes before the first write of an op.
 */
import { teamGroup, WORKSPACE_GROUP, type Entry, type Fields, type Group, type Mutation, type Op, type Row } from "../shared/protocol.ts";
import { FIELDS, isId, MODEL_NAMES, type ModelName } from "../shared/schema.ts";
import { applyText, type TextOp, type TextState } from "../shared/text.ts";
import type { Query } from "./db.ts";
import { insertRow, readRow, readRows, TABLES, updateRow } from "./rows.ts";

export type Draft = Omit<Entry, "sync">;

/** The change is not allowed. The message is shown to the person who made it. */
export class Refused extends Error {}
const refuse = (reason: string): never => {
  throw new Refused(reason);
};

export async function groupsOf(query: Query, workspace: string, userId: string): Promise<Group[]> {
  const teams = await query<{ grp: Group }>("select distinct grp from members where workspace_id = $1 and user_id = $2 order by grp", [workspace, userId]);
  return [WORKSPACE_GROUP, ...teams.map((team) => team.grp)];
}

export interface Actor { workspace: string; userId: string; now: number }

/** Checks each field against the shared schema. */
function clean(model: ModelName, data: unknown, creating: boolean): Fields {
  if (typeof data !== "object" || data === null) return refuse("The change was not understood.");
  const rules = FIELDS[model] as Record<string, { check?: (v: unknown) => boolean; mutable?: boolean }>;
  const out: Fields = {};
  for (const [field, value] of Object.entries(data)) {
    const rule = Object.hasOwn(rules, field) ? rules[field] : undefined;
    if (!rule) refuse(`There is no field called ${field.slice(0, 40)}.`);
    if (!rule!.check) continue; // The server fills this one in, whatever the client guessed.
    if (!creating && !rule!.mutable) refuse(`${field} cannot be changed.`);
    if (!rule!.check(value)) refuse(`That value for ${field} is not allowed.`);
    out[field] = value;
  }
  if (creating) for (const [field, rule] of Object.entries(rules)) if (rule.check && !(field in out)) refuse(`${field} is missing.`);
  return out;
}

export async function applyMutation(query: Query, actor: Actor, mutation: Mutation): Promise<Draft[]> {
  if (!Array.isArray(mutation.ops) || mutation.ops.length === 0 || mutation.ops.length > 50) refuse("The change was not understood.");
  const log: Draft[] = [];
  for (const op of mutation.ops) await applyOp(query, actor, op, log);
  return log;
}

async function applyOp(query: Query, actor: Actor, op: Op, log: Draft[]): Promise<void> {
  if (!MODEL_NAMES.includes(op.model) || op.model === "user" || !isId(op.id)) refuse("The change was not understood.");
  const { workspace, userId } = actor;
  const groups = new Set(await groupsOf(query, workspace, userId));
  /** A row that this person cannot see is treated the same as one that does not exist. */
  const visible = async (model: ModelName, id: string, gone: string): Promise<Row> => {
    const row = await readRow(query, workspace, model, id);
    return row && groups.has(row.group) ? row : refuse(gone);
  };
  const insert = async (row: Row) => {
    await insertRow(query, workspace, row);
    log.push({ a: "I", ...row });
  };
  const remove = async (row: Row, keep?: Fields) => {
    await query(`delete from ${TABLES[row.model]} where workspace_id = $1 and id = $2`, [workspace, row.id]);
    log.push({ a: "D", model: row.model, id: row.id, group: row.group, ...(keep && { data: keep }) });
  };

  if (op.t === "create") {
    const data = clean(op.model, op.data, true);
    const [taken] = await query(`select 1 from ${TABLES[op.model]} where id = $1`, [op.id]);
    if (taken) refuse("That already exists.");

    if (op.model === "team") {
      const [same] = await query("select 1 from teams where workspace_id = $1 and key = $2", [workspace, data.key]);
      if (same) refuse(`The key ${data.key} is already used by another team.`);
      await insert({ model: "team", id: op.id, group: teamGroup({ id: op.id, private: data.private as boolean }), data });
    } else if (op.model === "member") {
      const team = await readRow(query, workspace, "team", data.teamId as string);
      if (!team || !team.data.private) return refuse("That team is gone.");
      const [first] = await query("select 1 from members where team_id = $1 limit 1", [team.id]);
      // The person who makes a private team adds themselves first. After that, members add members.
      if (first ? !groups.has(team.group) : data.userId !== userId) refuse("That team is gone.");
      const person = await readRow(query, workspace, "user", data.userId as string);
      if (!person) refuse("That person is not in this workspace.");
      const [already] = await query("select 1 from members where team_id = $1 and user_id = $2", [team.id, data.userId]);
      if (already) refuse("They are already in the team.");
      await insert({ model: "member", id: op.id, group: team.group, data });
    } else if (op.model === "issue") {
      const team = await visible("team", data.teamId as string, "That team is gone.");
      await assigneeCanSee(query, workspace, data.assigneeId, team);
      const description = applyText([], data.description as TextOp[]) ?? refuse("The text could not be merged.");
      const number = await nextNumber(query, team.id);
      await insert({
        model: "issue", id: op.id, group: team.group,
        data: { ...data, description, number, createdBy: userId, createdAt: actor.now, updatedAt: actor.now },
      });
    } else {
      const issue = await visible("issue", data.issueId as string, "That issue was deleted.");
      await insert({ model: "comment", id: op.id, group: issue.group, data: { ...data, authorId: userId, createdAt: actor.now } });
    }
    return;
  }

  const gone = op.model === "issue" ? "That issue was deleted, or you can no longer see it." : "That is already gone.";
  const row = await visible(op.model, op.id, gone);
  if (op.model === "comment" && row.data.authorId !== userId) refuse("Only the author can change a comment.");

  if (op.t === "delete") {
    if (op.model === "team") refuse("Teams cannot be deleted.");
    if (op.model === "issue") for (const comment of await readRows(query, workspace, "comment", "issue_id = $2", [op.id])) await remove(comment);
    if (op.model === "member") {
      const [others] = await query("select 1 from members where team_id = $1 and id <> $2 limit 1", [row.data.teamId, row.id]);
      if (!others) refuse("A private team needs at least one member.");
      // Nobody should stay assigned to work they can no longer open.
      for (const issue of await readRows(query, workspace, "issue", "team_id = $2 and assignee_id = $3", [row.data.teamId, row.data.userId])) {
        await updateRow(query, workspace, issue, { assigneeId: null });
        log.push({ a: "U", model: "issue", id: issue.id, group: issue.group, data: { assigneeId: null } });
      }
      return remove(row, { userId: row.data.userId });
    }
    return remove(row);
  }

  const patch = clean(op.model, op.data, false);
  if (Object.keys(patch).length === 0) return;
  if (op.model !== "issue") {
    if (op.model === "member") refuse("The change was not understood.");
    await updateRow(query, workspace, row, patch);
    log.push({ a: "U", model: op.model, id: op.id, group: row.group, data: patch });
    return;
  }

  // What goes in the table and what goes in the log differ for the description: the
  // table keeps the merged text, the log keeps the edit so that others can merge it too.
  const stored: Fields = { ...patch, updatedAt: actor.now };
  const logged: Fields = { ...patch, updatedAt: actor.now };
  if (patch.description) {
    stored.description = applyText(row.data.description as TextState, patch.description as TextOp[]) ?? refuse("The text could not be merged.");
  }
  const moving = patch.teamId !== undefined && patch.teamId !== row.data.teamId;
  const team = await visible("team", (patch.teamId ?? row.data.teamId) as string, "That team is gone.");
  if (moving) {
    const assignee = "assigneeId" in patch ? patch.assigneeId : row.data.assigneeId;
    if (assignee && !(await canSee(query, workspace, assignee as string, team))) stored.assigneeId = logged.assigneeId = null;
  } else if (patch.assigneeId) await assigneeCanSee(query, workspace, patch.assigneeId, team);
  if (moving) stored.number = logged.number = await nextNumber(query, team.id);

  await updateRow(query, workspace, { model: "issue", id: row.id, group: team.group }, stored);
  if (team.group === row.group) {
    log.push({ a: "U", model: "issue", id: row.id, group: row.group, data: logged });
    return;
  }
  // The issue changed audience. For the people left behind it is deleted; for the
  // people it moved to it is new. Its comments travel with it.
  const comments = await readRows(query, workspace, "comment", "issue_id = $2", [row.id]);
  await query("update comments set grp = $3 where workspace_id = $1 and issue_id = $2", [workspace, row.id, team.group]);
  for (const old of [...comments, row]) log.push({ a: "D", model: old.model, id: old.id, group: old.group });
  log.push({ a: "I", model: "issue", id: row.id, group: team.group, data: { ...row.data, ...stored } });
  for (const comment of comments) log.push({ a: "I", ...comment, group: team.group });
}

async function nextNumber(query: Query, teamId: string): Promise<number> {
  const [team] = await query<{ n: number }>("update teams set next_number = next_number + 1 where id = $1 returning next_number - 1 as n", [teamId]);
  return team!.n;
}

async function canSee(query: Query, workspace: string, userId: string, team: Row): Promise<boolean> {
  return (await groupsOf(query, workspace, userId)).includes(team.group) && (await readRow(query, workspace, "user", userId)) !== null;
}

async function assigneeCanSee(query: Query, workspace: string, userId: unknown, team: Row): Promise<void> {
  if (userId !== null && !(await canSee(query, workspace, userId as string, team))) refuse("That person cannot see this team.");
}
