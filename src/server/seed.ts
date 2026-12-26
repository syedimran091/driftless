/** Makes a workspace to play with. The same seed always gives the same data. */
import { PRIORITIES, STATUSES } from "../shared/schema.ts";
import { rankBetween } from "../shared/rank.ts";
import { fromText } from "../shared/text.ts";
import type { Db } from "./db.ts";
import { insertRow } from "./rows.ts";

/** Small, fast and repeatable (mulberry32). */
export function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const PEOPLE = ["Asha", "Ravi", "Meera", "Kabir", "Nila", "Dev"];
const TEAMS = [["WEB", "Web app", false], ["API", "Platform", false], ["SEC", "Security", true]] as const;

const AREAS = ["Checkout", "Search", "Login", "Billing page", "Invite flow", "Dashboard", "CSV export", "Webhook retries", "Mobile menu", "Image upload", "Audit log", "Rate limiter", "Password reset", "Team settings", "Notifications"];
const FAULTS = ["is slow on a cold cache", "shows the wrong currency", "loses the draft on refresh", "needs an empty state", "breaks in Safari", "should remember the last filter", "sends two emails", "has no keyboard focus ring", "times out above 10,000 rows", "ignores the time zone", "needs a dry run mode", "flickers when it loads"];
const NOTES = ["Seen twice this week by the same customer.", "Steps: open it in two tabs, change one, look at the other.", "Small fix, but it blocks the release.", "Worth a short design note first.", "Happens only when the list is longer than one page."];

export interface Seeded { workspace: string; users: string[]; teams: { id: string; group: string; private: boolean }[] }

export async function seed(db: Db, { workspace = "demo", issues = 240, people = PEOPLE.length, random = randomFrom(7), now = Date.now() } = {}): Promise<Seeded> {
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
  const at = (id: string) => `${workspace}-${id}`;
  await db.query("insert into workspaces (id, name) values ($1, 'Northwind')", [workspace]);
  const users = Array.from({ length: people }, (_, i) => at(`u${i}`));
  const teams = TEAMS.map(([key, , isPrivate]) => ({ id: at(key), private: isPrivate, group: isPrivate ? `t:${at(key)}` : "ws" }));

  await db.tx(async (query) => {
    for (const [i, id] of users.entries()) {
      const name = PEOPLE[i] ?? `Person ${i + 1}`;
      await insertRow(query, workspace, { model: "user", id, group: "ws", data: { name, hue: (i * 67 + 200) % 360 } });
    }
    for (const [i, team] of teams.entries()) {
      const [key, name] = TEAMS[i]!;
      await insertRow(query, workspace, { model: "team", id: team.id, group: team.group, data: { key, name, private: team.private } });
      if (team.private) for (const user of users.slice(0, 2)) {
        await insertRow(query, workspace, { model: "member", id: `${team.id}-${user.slice(-2)}`, group: team.group, data: { teamId: team.id, userId: user } });
      }
    }

    // One statement for all issues: a benchmark seeds fifty thousand of them.
    const ranks = new Map<string, string | null>();
    const numbers = new Map<string, number>();
    const rows = Array.from({ length: issues }, (_, i) => {
      const team = random() < 0.08 ? teams[2]! : pick(teams.slice(0, 2));
      const status = pick([...STATUSES, "backlog", "todo", "todo", "doing"] as const);
      const rank = rankBetween(ranks.get(status) ?? null, null, random);
      ranks.set(status, rank);
      const number = (numbers.get(team.id) ?? 0) + 1;
      numbers.set(team.id, number);
      const createdAt = now - Math.floor((issues - i) * (30 * 86_400_000 / issues));
      return {
        id: at(`i${i}`), team_id: team.id, grp: team.group, number, title: `${pick(AREAS)} ${pick(FAULTS)}`, description: fromText(pick(NOTES), "seed"),
        status, priority: pick(PRIORITIES), assignee_id: random() < 0.3 ? null : pick(team.private ? users.slice(0, 2) : users),
        rank, created_by: pick(team.private ? users.slice(0, 2) : users), created_at: new Date(createdAt).toISOString(), updated_at: new Date(createdAt).toISOString(),
      };
    });
    for (let i = 0; i < rows.length; i += 5000) {
      const columns = Object.keys(rows[0]!).join(", ");
      await query(`insert into issues (workspace_id, ${columns}) select $1, ${columns} from jsonb_populate_recordset(null::issues, $2::jsonb)`, [workspace, JSON.stringify(rows.slice(i, i + 5000))]);
    }
    for (const [team, number] of numbers) await query("update teams set next_number = $2 where id = $1", [team, number + 1]);
  });
  return { workspace, users, teams };
}

