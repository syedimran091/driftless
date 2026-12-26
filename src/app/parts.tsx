/** Small pieces used in more than one place. */
import type { CSSProperties, ReactNode } from "react";
import { PRIORITIES, STATUSES, type Issue, type Priority, type Status, type User } from "../shared/schema.ts";
import { useList, useRow, useSession } from "./session.tsx";

export const STATUS_NAMES: Record<Status, string> = { backlog: "Backlog", todo: "To do", doing: "In progress", review: "In review", done: "Done", cancelled: "Cancelled" };
export const PRIORITY_NAMES: Record<Priority, string> = { none: "No priority", urgent: "Urgent", high: "High", medium: "Medium", low: "Low" };

/** A dial that fills up as the work moves on. */
export function StatusIcon({ status }: { status: Status }) {
  const share = { backlog: 0, todo: 0, doing: 0.4, review: 0.75, done: 1, cancelled: 0 }[status];
  const length = 2 * Math.PI * 2.5;
  return (
    <svg className={`status status-${status}`} viewBox="0 0 14 14" width="14" height="14" aria-hidden>
      <circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray={status === "backlog" ? "1.6 2" : undefined} />
      {status === "done" ? <path d="M4.3 7.2l1.9 1.9 3.6-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        : status === "cancelled" ? <path d="M5 5l4 4M9 5l-4 4" stroke="currentColor" strokeWidth="1.5" />
        : share > 0 && <circle cx="7" cy="7" r="2.5" fill="none" stroke="currentColor" strokeWidth="5" strokeDasharray={`${length * share} ${length}`} transform="rotate(-90 7 7)" />}
    </svg>
  );
}

export function PriorityIcon({ priority }: { priority: Priority }) {
  if (priority === "urgent") return <span className="urgent" aria-hidden>!</span>;
  const bars = { none: 0, low: 1, medium: 2, high: 3 }[priority];
  return (
    <svg className="priority" viewBox="0 0 14 14" width="14" height="14" aria-hidden>
      {[0, 1, 2].map((i) => <rect key={i} x={1.5 + i * 4} y={8.5 - i * 3} width="3" height={4 + i * 3} rx="0.8" fill="currentColor" opacity={i < bars ? 1 : 0.22} />)}
    </svg>
  );
}

export function Face({ user, size = 20, title }: { user: Pick<User, "name" | "hue"> | undefined; size?: number; title?: string }) {
  if (!user) return <span className="face face-empty" style={{ width: size, height: size }} title="No one" />;
  return <span className="face" title={title ?? user.name} style={{ width: size, height: size, fontSize: size * 0.5, "--hue": user.hue } as CSSProperties}>{user.name[0]}</span>;
}

/** The browser's own select, laid invisibly over whatever is shown. It works on a phone and with a keyboard. */
function Choice({ label, value, options, onPick, children }: { label: string; value: string; options: [string, string][]; onPick: (value: string) => void; children: ReactNode }) {
  return (
    <span className="choice" onClick={(event) => event.stopPropagation()}>
      {children}
      <select aria-label={label} value={value} onChange={(event) => onPick(event.target.value)}>
        {options.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
    </span>
  );
}

export function StatusChoice({ issue, named }: { issue: Issue; named?: boolean }) {
  const session = useSession();
  return (
    <Choice label="Status" value={issue.status} options={STATUSES.map((s) => [s, STATUS_NAMES[s]])} onPick={(status) => session.update("issue", issue.id, { status: status as Status })}>
      <StatusIcon status={issue.status} />{named && <span>{STATUS_NAMES[issue.status]}</span>}
    </Choice>
  );
}

export function PriorityChoice({ issue, named }: { issue: Issue; named?: boolean }) {
  const session = useSession();
  return (
    <Choice label="Priority" value={issue.priority} options={PRIORITIES.map((p) => [p, PRIORITY_NAMES[p]])} onPick={(priority) => session.update("issue", issue.id, { priority: priority as Priority })}>
      <PriorityIcon priority={issue.priority} />{named && <span>{PRIORITY_NAMES[issue.priority]}</span>}
    </Choice>
  );
}

/** People who can see a team: everyone, or its members if it is private. */
export function usePeople(teamId: string | null): readonly User[] {
  const team = useRow("team", teamId);
  const members = useList({ model: "member", where: (m) => m.teamId === teamId, order: () => 0 }, [teamId]);
  const users = useList({ model: "user", where: () => true, order: (a, b) => a.name.localeCompare(b.name) }, []);
  return team?.private ? users.filter((user) => members.some((member) => member.userId === user.id)) : users;
}

export function AssigneeChoice({ issue, named }: { issue: Issue; named?: boolean }) {
  const session = useSession();
  const people = usePeople(issue.teamId);
  const assignee = useRow("user", issue.assigneeId);
  return (
    <Choice label="Assignee" value={issue.assigneeId ?? ""} options={[["", "No one"], ...people.map((p): [string, string] => [p.id, p.name])]} onPick={(id) => session.update("issue", issue.id, { assigneeId: id || null })}>
      <Face user={assignee} size={18} />{named && <span>{assignee?.name ?? "No one"}</span>}
    </Choice>
  );
}

export function TeamChoice({ issue }: { issue: Issue }) {
  const session = useSession();
  const teams = useList({ model: "team", where: () => true, order: (a, b) => a.name.localeCompare(b.name) }, []);
  const team = teams.find((t) => t.id === issue.teamId);
  return (
    <Choice label="Team" value={issue.teamId} options={teams.map((t) => [t.id, t.private ? `${t.name} (private)` : t.name])} onPick={(teamId) => session.update("issue", issue.id, { teamId })}>
      <span className="key">{team?.key}</span><span>{team?.name}</span>
    </Choice>
  );
}

/** "WEB-12", or "WEB-…" until the server has given the issue its number. */
export function IssueKey({ issue }: { issue: Issue }) {
  const team = useRow("team", issue.teamId);
  return <span className="key">{team?.key}-{issue.number ?? "…"}</span>;
}

/** Orange while this browser is the only place that knows about the change. */
export function Waiting({ issue }: { issue: Issue }) {
  const { client } = useSession();
  // `issue` changes identity whenever its pending state does, which re-renders this.
  return client.replica.isPending("issue", issue.id) ? <span className="waiting" title="Saved here, not on the server yet" /> : null;
}

export function ago(time: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - time) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1440)}d`;
}
