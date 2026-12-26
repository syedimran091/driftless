/** One issue, open on the right. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { diffText, toText, type TextState } from "../shared/text.ts";
import type { Issue } from "../shared/schema.ts";
import { ago, AssigneeChoice, Face, IssueKey, PriorityChoice, StatusChoice, TeamChoice, Waiting } from "./parts.tsx";
import { newId, useList, useRow, useSession, useSignal } from "./session.tsx";

/**
 * A text box that several people can type in. While this person types, their text is
 * kept here for a moment; then the difference goes out as edits against the text they
 * were looking at, and the merged result comes back.
 */
function SharedText({ issue }: { issue: Issue }) {
  const session = useSession();
  const box = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const editing = useRef<{ from: TextState; text: string } | null>(null);
  const shown = draft ?? toText(issue.description);
  const previous = useRef(shown);

  const send = () => {
    const edit = editing.current;
    editing.current = null;
    if (!edit) return;
    const description = diffText(edit.from, edit.text, session.client.options.site);
    if (description.length) session.do({ t: "update", model: "issue", id: issue.id, data: { description } });
    setDraft(null);
  };
  const latest = useRef(send);
  latest.current = send;
  useEffect(() => {
    if (draft === null) return;
    const timer = setTimeout(() => latest.current(), 200);
    return () => clearTimeout(timer);
  }, [draft]);
  useEffect(() => () => latest.current(), []);

  // Keep the cursor next to the same letters when someone else types above it.
  useLayoutEffect(() => {
    const element = box.current!;
    const before = previous.current;
    if (before !== shown && document.activeElement === element && draft === null) {
      let same = 0;
      while (same < before.length && before[same] === shown[same]) same++;
      const shift = (at: number) => (at > same ? Math.max(same, at + shown.length - before.length) : at);
      const { selectionStart, selectionEnd } = caret.current;
      element.setSelectionRange(shift(selectionStart), shift(selectionEnd));
    }
    previous.current = shown;
  }, [shown, draft]);
  const caret = useRef({ selectionStart: 0, selectionEnd: 0 });

  return (
    <textarea ref={box} value={shown} placeholder="Add more detail" aria-label="Description" rows={Math.max(5, shown.split("\n").length + 1)}
      onSelect={(event) => (caret.current = { selectionStart: event.currentTarget.selectionStart, selectionEnd: event.currentTarget.selectionEnd })}
      onChange={(event) => {
        const text = event.target.value;
        editing.current = { from: editing.current?.from ?? issue.description, text };
        setDraft(text);
      }}
      onBlur={send} />
  );
}

function Title({ issue }: { issue: Issue }) {
  const session = useSession();
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft?.trim() && draft !== issue.title) session.update("issue", issue.id, { title: draft.trim() });
    setDraft(null);
  };
  return <input className="issue-title" aria-label="Title" maxLength={300} value={draft ?? issue.title} onChange={(event) => setDraft(event.target.value)} onBlur={save}
    onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()} />;
}

function Comments({ issue }: { issue: Issue }) {
  const session = useSession();
  const [text, setText] = useState("");
  const comments = useList({ model: "comment", where: (c) => c.issueId === issue.id, order: (a, b) => a.createdAt - b.createdAt }, [issue.id]);
  const post = () => {
    if (!text.trim()) return;
    session.do({ t: "create", model: "comment", id: newId(), data: { issueId: issue.id, body: text.trim() } });
    setText("");
  };
  return (
    <section className="comments">
      {comments.map((comment) => <CommentLine key={comment.id} {...comment} waiting={session.client.replica.isPending("comment", comment.id)} />)}
      <form onSubmit={(event) => { event.preventDefault(); post(); }}>
        <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Write a comment" aria-label="Comment" maxLength={10_000} />
        <button disabled={!text.trim()}>Comment</button>
      </form>
    </section>
  );
}

function CommentLine({ authorId, body, createdAt, waiting }: { authorId: string; body: string; createdAt: number; waiting: boolean }) {
  const author = useRow("user", authorId);
  return <div className="comment"><Face user={author} size={20} /><div><b>{author?.name}</b> <span className="age">{ago(createdAt)}</span>{waiting && <span className="waiting" title="Saved here, not on the server yet" />}<p>{body}</p></div></div>;
}

export function IssuePane({ id, onClose }: { id: string; onClose: () => void }) {
  const session = useSession();
  const issue = useRow("issue", id);
  const people = useSignal(session.peers).filter((peer) => peer.issueId === id);
  useEffect(() => {
    session.client.look(id);
    return () => session.client.look(null);
  }, [session, id]);

  if (!issue) return <aside className="pane"><header><button className="icon" onClick={onClose} aria-label="Close">×</button></header><p className="empty">This issue was deleted, or you can no longer see it.</p></aside>;
  return (
    <aside className="pane">
      <header>
        <IssueKey issue={issue} /><Waiting issue={issue} />
        {people.map((peer) => <Viewer key={peer.peer} userId={peer.userId} />)}
        <span className="grow" />
        <button className="quiet" onClick={() => { if (confirm("Delete this issue and its comments? This cannot be undone.")) { session.client.mutate([{ t: "delete", model: "issue", id }]); onClose(); } }}>Delete</button>
        <button className="icon" onClick={onClose} aria-label="Close">×</button>
      </header>
      <div className="pane-body">
        <Title key={`t${id}`} issue={issue} />
        <div className="properties"><StatusChoice issue={issue} named /><PriorityChoice issue={issue} named /><AssigneeChoice issue={issue} named /><TeamChoice issue={issue} /></div>
        <SharedText key={id} issue={issue} />
        <Comments issue={issue} />
      </div>
    </aside>
  );
}

function Viewer({ userId }: { userId: string }) {
  const user = useRow("user", userId);
  return <span className="viewer"><Face user={user} size={18} />{user?.name} is here</span>;
}
