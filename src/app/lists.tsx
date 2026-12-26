/** The same issues as a list and as a board. */
import { memo, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import { rankBetween } from "../shared/rank.ts";
import { STATUSES, type Issue, type Status } from "../shared/schema.ts";
import { ago, AssigneeChoice, Face, IssueKey, PriorityChoice, STATUS_NAMES, StatusChoice, StatusIcon, Waiting } from "./parts.tsx";
import { useRow, useSession, useSignal } from "./session.tsx";

interface Props { issues: readonly Issue[]; selected: string | null; onOpen: (id: string) => void }

function Looking({ issueId }: { issueId: string }) {
  const peers = useSignal(useSession().peers).filter((peer) => peer.issueId === issueId);
  return <>{peers.slice(0, 3).map((peer) => <PeerFace key={peer.peer} userId={peer.userId} />)}</>;
}
function PeerFace({ userId }: { userId: string }) {
  const user = useRow("user", userId);
  return <Face user={user} size={16} title={`${user?.name} has this open`} />;
}

const Line = memo(function Line({ issue, selected, onOpen }: { issue: Issue; selected: boolean; onOpen: (id: string) => void }) {
  return (
    <div className={`line${selected ? " selected" : ""}`} role="button" tabIndex={-1} data-issue={issue.id} onClick={() => onOpen(issue.id)}>
      <PriorityChoice issue={issue} />
      <IssueKey issue={issue} />
      <StatusChoice issue={issue} />
      <span className="title">{issue.title}</span>
      <Waiting issue={issue} />
      <Looking issueId={issue.id} />
      <span className="age">{ago(issue.createdAt)}</span>
      <AssigneeChoice issue={issue} />
    </div>
  );
});

const ROW = 36;
type Item = { status: Status; count: number } | Issue;

/** Draws only the rows on screen, so fifty thousand issues scroll like fifty. */
export function List({ issues, selected, onOpen }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 800 });
  const items: Item[] = [];
  for (const status of ["doing", "review", "todo", "backlog", "done", "cancelled"] as const) {
    const group = issues.filter((issue) => issue.status === status);
    if (group.length) items.push({ status, count: group.length }, ...group);
  }
  useLayoutEffect(() => {
    const element = box.current!;
    const observer = new ResizeObserver(() => setView((v) => ({ ...v, height: element.clientHeight })));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const index = items.findIndex((item) => "id" in item && item.id === selected);
    const element = box.current!;
    if (index < 0) return;
    if (index * ROW < element.scrollTop + ROW) element.scrollTop = (index - 1) * ROW;
    else if ((index + 2) * ROW > element.scrollTop + element.clientHeight) element.scrollTop = (index + 2) * ROW - element.clientHeight;
    // Only when the selection moves, not when the rows around it do.
  }, [selected]);

  const first = Math.max(0, Math.floor(view.top / ROW) - 8);
  const last = Math.min(items.length, Math.ceil((view.top + view.height) / ROW) + 8);
  return (
    <div className="list" ref={box} onScroll={(event) => setView({ top: event.currentTarget.scrollTop, height: event.currentTarget.clientHeight })}>
      {issues.length === 0 && <p className="empty">No issues here. Press C to write one.</p>}
      <div style={{ height: items.length * ROW, position: "relative" }}>
        <div style={{ transform: `translateY(${first * ROW}px)` }}>
          {items.slice(first, last).map((item) => "id" in item
            ? <Line key={item.id} issue={item} selected={item.id === selected} onOpen={onOpen} />
            : <div key={item.status} className="group"><StatusIcon status={item.status} />{STATUS_NAMES[item.status]}<span>{item.count}</span></div>)}
        </div>
      </div>
    </div>
  );
}

export function Board({ issues, selected, onOpen }: Props) {
  const session = useSession();
  const [over, setOver] = useState<{ status: Status; before: string | null } | null>(null);
  const [limit, setLimit] = useState(40);

  const drop = (event: DragEvent, status: Status, column: Issue[]) => {
    event.preventDefault();
    const id = event.dataTransfer.getData("text/issue");
    const spot = over;
    setOver(null);
    const others = column.filter((issue) => issue.id !== id);
    const at = spot?.before ? others.findIndex((issue) => issue.id === spot.before) : others.length;
    const index = at < 0 ? others.length : at;
    const rank = rankBetween(others[index - 1]?.rank ?? null, others[index]?.rank ?? null);
    if (id && session.client.replica.get("issue", id)) session.update("issue", id, { status, rank });
  };

  return (
    <div className="board">
      {STATUSES.map((status) => {
        const column = issues.filter((issue) => issue.status === status).sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : a.id < b.id ? -1 : 1));
        return (
          <section key={status} className={over?.status === status ? "column over" : "column"} aria-label={STATUS_NAMES[status]}
            onDragOver={(event) => {
              event.preventDefault();
              const card = (event.target as HTMLElement).closest<HTMLElement>("[data-issue]");
              let before: string | null = null;
              if (card) {
                const box = card.getBoundingClientRect();
                before = event.clientY < box.top + box.height / 2 ? card.dataset.issue! : ((card.nextElementSibling as HTMLElement | null)?.dataset.issue ?? null);
              }
              if (over?.status !== status || over.before !== before) setOver({ status, before });
            }}
            onDragLeave={(event) => !event.currentTarget.contains(event.relatedTarget as Node) && setOver(null)}
            onDrop={(event) => drop(event, status, column)}>
            <h3><StatusIcon status={status} />{STATUS_NAMES[status]}<span>{column.length}</span></h3>
            <div className="cards">
              {column.slice(0, limit).map((issue) => (
                <article key={issue.id} data-issue={issue.id} draggable className={`card${issue.id === selected ? " selected" : ""}${over?.before === issue.id ? " before" : ""}`}
                  onDragStart={(event) => { event.dataTransfer.setData("text/issue", issue.id); event.dataTransfer.effectAllowed = "move"; }}
                  onDragEnd={() => setOver(null)} onClick={() => onOpen(issue.id)}>
                  <header><IssueKey issue={issue} /><Waiting issue={issue} /><Looking issueId={issue.id} /></header>
                  <p>{issue.title}</p>
                  <footer><PriorityChoice issue={issue} /><AssigneeChoice issue={issue} /></footer>
                </article>
              ))}
              {column.length > limit && <button className="more" onClick={() => setLimit(limit + 100)}>Show {Math.min(100, column.length - limit)} more</button>}
            </div>
          </section>
        );
      })}
    </div>
  );
}
