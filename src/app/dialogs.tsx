import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ClientMessage, ServerMessage } from "../shared/protocol.ts";
import { rankBetween } from "../shared/rank.ts";
import { PRIORITIES, STATUSES, type Issue, type Team } from "../shared/schema.ts";
import { diffText } from "../shared/text.ts";
import { Face, IssueKey, PRIORITY_NAMES, STATUS_NAMES, StatusIcon } from "./parts.tsx";
import { newId, useList, useSession, useSignal } from "./session.tsx";

export function Dialog({ onClose, label, children }: { onClose: () => void; label: string; children: ReactNode }) {
  return (
    <div className="shade" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-label={label} onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>{children}</div>
    </div>
  );
}

export function NewIssue({ teamId, onClose }: { teamId: string | null; onClose: (created?: string) => void }) {
  const session = useSession();
  const teams = useList({ model: "team", where: () => true, order: (a, b) => a.name.localeCompare(b.name) }, []);
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [team, setTeam] = useState(teamId ?? teams.find((t) => !t.private)?.id ?? teams[0]?.id ?? "");
  const create = () => {
    if (!title.trim() || !team) return;
    const id = newId();
    let first: string | null = null;
    for (const issue of session.client.replica.all("issue")) if (issue.status === "todo" && (first === null || issue.rank < first)) first = issue.rank;
    session.do({ t: "create", model: "issue", id, data: { teamId: team, title: title.trim(), description: diffText([], detail, session.client.options.site), status: "todo", priority: "none", assigneeId: null, rank: rankBetween(null, first) } });
    onClose(id);
  };
  return (
    <Dialog label="New issue" onClose={() => onClose()}>
      <form className="new-issue" onSubmit={(event) => { event.preventDefault(); create(); }}>
        <input autoFocus value={title} onChange={(event) => setTitle(event.target.value)} placeholder="What needs doing?" aria-label="Title" maxLength={300} />
        <textarea value={detail} onChange={(event) => setDetail(event.target.value)} placeholder="Add more detail" aria-label="Description" rows={4} />
        <footer>
          <select value={team} onChange={(event) => setTeam(event.target.value)} aria-label="Team">{teams.map((t) => <option key={t.id} value={t.id}>{t.name}{t.private ? " (private)" : ""}</option>)}</select>
          <span className="grow" /><button type="button" className="quiet" onClick={() => onClose()}>Cancel</button><button className="primary" disabled={!title.trim()}>Create issue</button>
        </footer>
      </form>
    </Dialog>
  );
}

export function NewTeam({ onClose }: { onClose: (created?: string) => void }) {
  const session = useSession();
  const [name, setName] = useState("");
  const [isPrivate, setPrivate] = useState(true);
  const key = name.replace(/[^A-Za-z]/g, "").slice(0, 3).toUpperCase();
  const create = () => {
    if (key.length < 2) return;
    const id = newId();
    session.do(
      { t: "create", model: "team", id, data: { key, name: name.trim(), private: isPrivate } },
      ...(isPrivate ? [{ t: "create", model: "member", id: newId(), data: { teamId: id, userId: session.userId } } as const] : []),
    );
    onClose(id);
  };
  return (
    <Dialog label="New team" onClose={() => onClose()}>
      <form className="new-issue" onSubmit={(event) => { event.preventDefault(); create(); }}>
        <input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="Team name" aria-label="Team name" maxLength={60} />
        <label className="tick"><input type="checkbox" checked={isPrivate} onChange={(event) => setPrivate(event.target.checked)} /> Private: only members can see its issues</label>
        <footer>{key && <span className="key">{key}-1</span>}<span className="grow" /><button type="button" className="quiet" onClick={() => onClose()}>Cancel</button><button className="primary" disabled={key.length < 2}>Create team</button></footer>
      </form>
    </Dialog>
  );
}

export function Members({ team, onClose }: { team: Team; onClose: () => void }) {
  const session = useSession();
  const users = useList({ model: "user", where: () => true, order: (a, b) => a.name.localeCompare(b.name) }, []);
  const members = useList({ model: "member", where: (m) => m.teamId === team.id, order: () => 0 }, [team.id]);
  return (
    <Dialog label={`Members of ${team.name}`} onClose={onClose}>
      <h2>Who can see {team.name}</h2>
      <p className="hint">Taking someone out removes the team's issues from their screen and from their disk.</p>
      <ul className="members">
        {users.map((user) => {
          const member = members.find((m) => m.userId === user.id);
          return (
            <li key={user.id}><Face user={user} /><span className="grow">{user.name}{user.id === session.userId && " (you)"}</span>
              {member ? <button className="quiet" disabled={members.length === 1} onClick={() => session.do({ t: "delete", model: "member", id: member.id })}>Remove</button>
                : <button onClick={() => session.do({ t: "create", model: "member", id: newId(), data: { teamId: team.id, userId: user.id } })}>Add</button>}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}

interface Command { name: string; hint?: string; run: () => void }

/** Search and commands in one box. It reads memory, so it answers on every keystroke. */
export function Palette({ issue, commands, onOpen, onClose }: { issue: Issue | undefined; commands: Command[]; onOpen: (id: string) => void; onClose: () => void }) {
  const session = useSession();
  const [text, setText] = useState("");
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const issues = useList({ model: "issue", where: () => true, order: (a, b) => b.updatedAt - a.updatedAt }, []);
  const all = useMemo<Command[]>(() => [
    ...(issue ? [
      ...STATUSES.map((status) => ({ name: `Move to ${STATUS_NAMES[status]}`, hint: "Status", run: () => session.update("issue", issue.id, { status }) })),
      ...PRIORITIES.map((priority) => ({ name: `Set to ${PRIORITY_NAMES[priority].toLowerCase()}`, hint: "Priority", run: () => session.update("issue", issue.id, { priority }) })),
      { name: "Assign to me", hint: "Assignee", run: () => session.update("issue", issue.id, { assigneeId: session.userId }) },
    ] : []),
    ...commands,
  ], [issue, commands, session]);

  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const match = (value: string) => words.every((word) => value.toLowerCase().includes(word));
  const foundCommands = all.filter((command) => match(`${command.name} ${command.hint ?? ""}`)).slice(0, words.length ? 6 : 20);
  const foundIssues = words.length ? issues.filter((i) => match(`${i.title} ${session.client.replica.get("team", i.teamId)?.key}-${i.number}`)).slice(0, 20) : [];
  const total = foundCommands.length + foundIssues.length;
  const run = (index: number) => {
    onClose();
    if (index < foundCommands.length) foundCommands[index]?.run();
    else if (foundIssues[index - foundCommands.length]) onOpen(foundIssues[index - foundCommands.length]!.id);
  };
  useEffect(() => setAt(0), [text]);
  useEffect(() => list.current?.querySelector(".at")?.scrollIntoView({ block: "nearest" }), [at]);

  return (
    <Dialog label="Search and commands" onClose={onClose}>
      <input className="palette-input" autoFocus value={text} onChange={(event) => setText(event.target.value)} placeholder="Search issues or type a command" aria-label="Search issues or type a command"
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setAt((at + (event.key === "ArrowDown" ? 1 : total - 1)) % Math.max(1, total)); }
          if (event.key === "Enter") { event.preventDefault(); run(at); }
        }} />
      <div className="palette-list" ref={list}>
        {foundCommands.map((command, i) => <button key={command.name} className={i === at ? "at" : ""} onMouseMove={() => setAt(i)} onClick={() => run(i)}>{command.name}<span className="hint">{command.hint}</span></button>)}
        {foundIssues.map((found, i) => <button key={found.id} className={i + foundCommands.length === at ? "at" : ""} onMouseMove={() => setAt(i + foundCommands.length)} onClick={() => run(i + foundCommands.length)}><StatusIcon status={found.status} /><IssueKey issue={found} /><span className="title">{found.title}</span></button>)}
        {total === 0 && <p className="empty">Nothing matches.</p>}
      </div>
    </Dialog>
  );
}

function describe(message: ServerMessage | ClientMessage): string {
  switch (message.t) {
    case "hello": return `I have everything up to ${message.cursor}`;
    case "push": return `${message.mutations.length} change${message.mutations.length === 1 ? "" : "s"}: ${message.mutations.map((m) => `#${m.id}`).slice(0, 4).join(" ")}${message.mutations.length > 4 ? " …" : ""}`;
    case "look": return message.issueId ? "opened an issue" : "closed the issue";
    case "packet": {
      const parts = [`${message.from} → ${message.to}`];
      if (message.entries.length) parts.push(`${message.entries.length} log ${message.entries.length === 1 ? "entry" : "entries"}`);
      if (message.rows?.length) parts.push(`${message.rows.length} new rows`);
      if (message.drop?.length) parts.push("access removed");
      if (message.ack) parts.push(`confirms #${message.ack}`);
      if (message.rejected) parts.push(`refuses ${message.rejected.map((r) => `#${r.mutation}`).join(" ")}`);
      return parts.join(", ");
    }
    case "reset": return "too far behind, download again";
    case "peers": return `${message.peers.length} other${message.peers.length === 1 ? "" : "s"} here`;
    default: return "";
  }
}

/** What goes over the wire, as it happens. */
export function Inspector({ onClose }: { onClose: () => void }) {
  const session = useSession();
  const status = useSignal(session.status);
  const traffic = useSignal(session.traffic);
  return (
    <section className="inspector" aria-label="Sync inspector">
      <header><b>Sync</b><span>cursor <b>{status.cursor ?? "-"}</b></span><span>waiting <b className={status.pending ? "is-waiting" : ""}>{status.pending}</b></span><span className="grow" /><button className="icon" onClick={onClose} aria-label="Close">×</button></header>
      <ol>
        {session.client.replica.pending.slice(0, 6).map((mutation) => <li key={mutation.key} className="is-waiting"><i>·</i><span>#{mutation.id || "…"}</span>{mutation.ops.map((op) => `${op.t} ${op.model}`).join(", ")}</li>)}
        {traffic.map(({ n, direction, message }) => <li key={n}><i title={direction === "in" ? "received" : "sent"}>{direction === "in" ? "↓" : "↑"}</i><span>{message.t}</span>{describe(message)}</li>)}
        {traffic.length === 0 && <li>Nothing yet. If another tab holds the connection, the messages are listed there.</li>}
      </ol>
    </section>
  );
}
