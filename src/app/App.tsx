import { useCallback, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { Issue } from "../shared/schema.ts";
import { Inspector, Members, NewIssue, NewTeam, Palette } from "./dialogs.tsx";
import { IssuePane } from "./issue.tsx";
import { Board, List } from "./lists.tsx";
import { Face } from "./parts.tsx";
import { useList, useRow, useSession, useSignal } from "./session.tsx";

const STATES = { loading: "Opening", offline: "Offline", connecting: "Connecting", live: "Live" } as const;

function SyncPill({ onClick, pressed }: { onClick: () => void; pressed: boolean }) {
  const { state, pending } = useSignal(useSession().status);
  return <button className={`pill ${state}`} onClick={onClick} aria-pressed={pressed} title="Show what is being synced"><i />{STATES[state]}{pending > 0 && <b>{pending} waiting</b>}</button>;
}

export function App() {
  const session = useSession();
  const root = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<"all" | "mine" | (string & {})>("all");
  const [layout, setLayout] = useState<"list" | "board">("list");
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"issue" | "team" | "members" | "palette" | null>(null);
  const [inspecting, setInspecting] = useState(false);

  const me = useRow("user", session.userId);
  const team = useRow("team", view);
  const teams = useList({ model: "team", where: () => true, order: (a, b) => Number(a.private) - Number(b.private) || a.name.localeCompare(b.name) }, []);
  const peers = useSignal(session.peers);
  const toasts = useSignal(session.toasts);
  const status = useSignal(session.status);

  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  const issues = useList<"issue">({
    model: "issue",
    where: (issue) => (view === "all" || (view === "mine" ? issue.assigneeId === session.userId : issue.teamId === view)) && words.every((word) => issue.title.toLowerCase().includes(word)),
    order: (a, b) => b.createdAt - a.createdAt,
  }, [view, filter]);

  const show = useCallback((id: string) => { setOpen(id); setCursor(id); }, []);
  const close = useCallback((id?: string) => { setDialog(null); if (id) show(id); root.current?.focus(); }, [show]);
  const go = (next: string) => { setView(next); setCursor(null); };
  const commands = useMemo(() => [
    { name: "New issue", hint: "C", run: () => setDialog("issue") },
    { name: "New team", run: () => setDialog("team") },
    { name: layout === "list" ? "Show as board" : "Show as list", hint: "B", run: () => setLayout(layout === "list" ? "board" : "list") },
    { name: "Show my issues", run: () => go("mine") },
    { name: "Undo", hint: "Ctrl Z", run: session.undo },
    { name: "Show sync inspector", run: () => setInspecting(true) },
  ], [layout, session]);

  const move = (step: number) => {
    const order = ["doing", "review", "todo", "backlog", "done", "cancelled"];
    const visible = order.flatMap((s) => issues.filter((issue) => issue.status === s));
    const at = visible.findIndex((issue) => issue.id === cursor);
    const next: Issue | undefined = visible[at < 0 ? 0 : Math.max(0, Math.min(visible.length - 1, at + step))];
    if (!next) return;
    setCursor(next.id);
    if (open) setOpen(next.id);
  };

  const onKey = (event: KeyboardEvent) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((event.target as HTMLElement).tagName);
    const command = event.metaKey || event.ctrlKey;
    if (command && event.key.toLowerCase() === "k") { event.preventDefault(); return setDialog("palette"); }
    if (event.key === "Escape" && !dialog) { (event.target as HTMLElement).blur(); root.current?.focus(); if (!typing) setOpen(null); return; }
    if (typing || dialog) return;
    if (command && event.key.toLowerCase() === "z") { event.preventDefault(); return event.shiftKey ? session.redo() : session.undo(); }
    if (command || event.altKey) return;
    const keys: Record<string, () => void> = {
      c: () => setDialog("issue"), b: () => setLayout(layout === "list" ? "board" : "list"), "/": () => setDialog("palette"),
      j: () => move(1), ArrowDown: () => move(1), k: () => move(-1), ArrowUp: () => move(-1),
      Enter: () => cursor && setOpen(cursor), m: () => cursor && session.update("issue", cursor, { assigneeId: session.userId }),
    };
    if (keys[event.key]) { event.preventDefault(); keys[event.key]!(); }
  };

  const people = [...new Map(peers.map((peer) => [peer.userId, peer])).values()];
  return (
    <div className="app" ref={root} tabIndex={-1} onKeyDown={onKey}>
      <nav className="side">
        <div className="who"><Face user={me} size={24} /><b>{me?.name ?? "…"}</b></div>
        <button className="find" onClick={() => setDialog("palette")}>Search<kbd>Ctrl K</kbd></button>
        <button aria-current={view === "all"} onClick={() => go("all")}>All issues</button>
        <button aria-current={view === "mine"} onClick={() => go("mine")}>My issues</button>
        <h4>Teams<button className="icon" onClick={() => setDialog("team")} aria-label="New team">+</button></h4>
        {teams.map((t) => <button key={t.id} aria-current={view === t.id} onClick={() => go(t.id)}><span className="key">{t.key}</span><span className="grow">{t.name}</span>{t.private && <Lock />}</button>)}
        <span className="grow" />
        <SyncPill pressed={inspecting} onClick={() => setInspecting(!inspecting)} />
      </nav>
      <main>
        <header className="bar">
          <select className="view-choice" value={view} onChange={(event) => go(event.target.value)} aria-label="View"><option value="all">All issues</option><option value="mine">My issues</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}{t.private ? " (private)" : ""}</option>)}</select>
          <h1>{view === "all" ? "All issues" : view === "mine" ? "My issues" : (team?.name ?? "This team is gone")}</h1>
          {team?.private && <button className="quiet" onClick={() => setDialog("members")}><Lock /> Members</button>}
          <input className="filter" value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="Filter by title" aria-label="Filter by title" />
          <span className="grow" />
          <span className="faces">{people.slice(0, 5).map((peer) => <Peer key={peer.userId} userId={peer.userId} />)}</span>
          <span className="switch" role="group" aria-label="Layout"><button aria-pressed={layout === "list"} onClick={() => setLayout("list")}>List</button><button aria-pressed={layout === "board"} onClick={() => setLayout("board")}>Board</button></span>
          <button className="primary" onClick={() => setDialog("issue")}>New issue</button>
          <span className="pill-small"><SyncPill pressed={inspecting} onClick={() => setInspecting(!inspecting)} /></span>
        </header>
        {status.cursor === null ? <p className="empty">{status.state === "offline" ? "Waiting for a connection to download the workspace for the first time." : "Downloading the workspace."}</p>
          : layout === "list" ? <List issues={issues} selected={cursor} onOpen={show} /> : <Board issues={issues} selected={cursor} onOpen={show} />}
        {inspecting && <Inspector onClose={() => setInspecting(false)} />}
      </main>
      {open && <IssuePane id={open} onClose={() => { setOpen(null); root.current?.focus(); }} />}
      {dialog === "issue" && <NewIssue teamId={team?.id ?? null} onClose={close} />}
      {dialog === "team" && <NewTeam onClose={(id) => { setDialog(null); if (id) go(id); }} />}
      {dialog === "members" && team && <Members team={team} onClose={() => setDialog(null)} />}
      {dialog === "palette" && <Palette issue={session.client.replica.get("issue", open ?? cursor ?? "")} commands={commands} onOpen={show} onClose={() => { setDialog(null); root.current?.focus(); }} />}
      <div className="toasts" role="status">{toasts.map((toast) => <p key={toast.n}>{toast.text}</p>)}</div>
    </div>
  );
}

function Peer({ userId }: { userId: string }) {
  return <Face user={useRow("user", userId)} size={22} />;
}

const Lock = () => <svg className="lock" viewBox="0 0 12 12" width="11" height="11" aria-label="Private"><rect x="2" y="5" width="8" height="6" rx="1.2" fill="currentColor" /><path d="M4 5V3.5a2 2 0 014 0V5" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>;
