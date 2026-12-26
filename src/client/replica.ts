/**
 * The data in memory, in two layers.
 *
 *   base     what the server has confirmed
 *   pending  what this person did that the server has not confirmed yet
 *
 * What the app shows is base with pending replayed on top. When a packet arrives, base
 * changes and pending is replayed again. That one rule covers optimistic updates,
 * rollback and other people's edits landing in the middle of yours.
 */
import type { Bootstrap, Fields, Group, Mutation, Op, Packet, Row, SyncId } from "../shared/protocol.ts";
import { WORKSPACE_GROUP } from "../shared/protocol.ts";
import type { ModelName, Models } from "../shared/schema.ts";
import { applyText, type TextOp, type TextState } from "../shared/text.ts";
import { rowKey, type Change, type Pending, type Saved } from "./store.ts";

/** Lays a patch over a row. The description is merged; everything else is replaced. */
function patched(data: Fields, patch: Fields): Fields {
  if (!("description" in patch)) return { ...data, ...patch };
  const merged = applyText((data.description as TextState) ?? [], patch.description as TextOp[]);
  return { ...data, ...patch, description: merged ?? data.description };
}

/** Rows as the app reads them: the id and the fields in one flat object. */
export type Flat<M extends ModelName> = Models[M];

export class Replica {
  cursor: SyncId | null = null;
  groups: Group[] = [];
  pending: Pending[] = [];
  private readonly base = new Map<string, Row>();
  /** Rows that pending mutations touch: their replayed version, or null if deleted. */
  private overlay = new Map<string, Row | null>();
  /** Flattened rows, kept so that an unchanged row is the same object every time. */
  private readonly flat = new Map<string, Flat<ModelName>>();
  private readonly listeners = new Set<(changed: ReadonlySet<string> | null) => void>();
  private readonly user: () => string;
  private readonly now: () => number;

  private readonly rowsFirst: boolean;

  constructor(user: () => string, now: () => number = Date.now, rowsFirst = false) {
    this.rowsFirst = rowsFirst;
    this.user = user;
    this.now = now;
  }

  // ---------------------------------------------------------------------- read

  private row(key: string): Row | undefined {
    const over = this.overlay.get(key);
    return over === null ? undefined : (over ?? this.base.get(key));
  }

  get<M extends ModelName>(model: M, id: string): Flat<M> | undefined {
    const key = `${model}:${id}`;
    const cached = this.flat.get(key);
    if (cached) return cached as Flat<M>;
    const row = this.row(key);
    if (!row) return undefined;
    const flat = { id: row.id, ...row.data } as unknown as Flat<M>;
    this.flat.set(key, flat);
    return flat;
  }

  *all<M extends ModelName>(model: M): Generator<Flat<M>> {
    for (const row of this.base.values()) if (row.model === model && !this.overlay.has(rowKey(row))) yield this.get(model, row.id)!;
    for (const row of this.overlay.values()) if (row?.model === model) yield this.get(model, row.id)!;
  }

  isPending(model: ModelName, id: string): boolean {
    return this.overlay.has(`${model}:${id}`);
  }

  /** `changed` holds the keys of the rows that may differ, or null for "anything". */
  subscribe(listener: (changed: ReadonlySet<string> | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** For tests: the visible rows, or only the confirmed ones, in a comparable form. */
  snapshot(layer: "view" | "base" = "view"): Row[] {
    const rows = layer === "base" ? [...this.base.values()] : [...new Set([...this.base.keys(), ...this.overlay.keys()])].flatMap((key) => this.row(key) ?? []);
    return rows.sort((a, b) => (rowKey(a) < rowKey(b) ? -1 : 1));
  }

  // --------------------------------------------------------------------- write

  load(saved: Omit<Saved, "clientId">): void {
    this.base.clear();
    for (const row of saved.rows) this.base.set(rowKey(row), row);
    this.cursor = saved.cursor;
    this.groups = saved.groups;
    // Keep what was typed a moment ago and is still on its way to the disk.
    const known = new Set(saved.pending.map((mutation) => mutation.key));
    this.pending = [...saved.pending, ...this.pending.filter((mutation) => mutation.id === 0 && !known.has(mutation.key))];
    this.replay(null);
  }

  bootstrap(bootstrap: Bootstrap): void {
    this.load({ cursor: bootstrap.cursor, groups: bootstrap.groups, rows: bootstrap.rows, pending: this.pending.filter((m) => m.id > bootstrap.ack) });
  }

  add(mutation: Pending): void {
    if (this.pending.some((existing) => existing.key === mutation.key)) return;
    this.pending.push(mutation);
    this.sortPending();
    this.replay(new Set());
  }

  /** The disk has given a mutation its number. */
  number(key: string, id: number): void {
    const mutation = this.pending.find((existing) => existing.key === key);
    if (!mutation) return;
    mutation.id = id;
    this.sortPending();
  }

  private sortPending(): void {
    this.pending.sort((a, b) => (a.id || Infinity) - (b.id || Infinity) || 0);
  }

  /** Applies a packet to the base, retires what it acknowledges, and replays the rest. */
  apply(packet: Packet): Change {
    const touched = new Set<string>();
    const change: Change = { from: this.cursor!, to: packet.to, groups: packet.groups ?? this.groups, puts: [], removes: [], ack: packet.ack };

    if (packet.drop?.length) {
      const drop = new Set(packet.drop);
      for (const [key, row] of this.base) if (drop.has(row.group)) {
        this.base.delete(key);
        touched.add(key);
      }
    }
    const addRows = () => {
      for (const row of packet.rows ?? []) {
        this.base.set(rowKey(row), row);
        touched.add(rowKey(row));
      }
    };
    if (this.rowsFirst) addRows(); // The order this code had at first. The simulator found it.
    for (const entry of packet.entries) {
      const key = rowKey(entry);
      touched.add(key);
      if (entry.a === "D") this.base.delete(key);
      else if (entry.a === "I") this.base.set(key, { model: entry.model, id: entry.id, group: entry.group, data: entry.data! });
      else {
        const row = this.base.get(key);
        if (row) this.base.set(key, { ...row, data: patched(row.data, entry.data!) });
      }
    }
    // Whole rows go last. They are already up to date, and an entry above may be the "D"
    // of an issue that moved into the very group these rows are for.
    if (!this.rowsFirst) addRows();
    for (const key of touched) {
      const row = this.base.get(key);
      if (row) change.puts.push(row);
      else change.removes.push(key);
    }
    this.cursor = packet.to;
    this.groups = change.groups;
    this.pending = this.pending.filter((mutation) => mutation.id === 0 || mutation.id > packet.ack);
    this.replay(touched);
    return change;
  }

  private replay(changed: Set<string> | null): void {
    const before = this.overlay;
    this.overlay = new Map();
    for (const mutation of this.pending) for (const op of mutation.ops) this.predict(op);
    if (changed) {
      for (const key of before.keys()) changed.add(key);
      for (const key of this.overlay.keys()) changed.add(key);
      for (const key of changed) this.flat.delete(key);
    } else this.flat.clear();
    for (const listener of this.listeners) listener(changed);
  }

  /** The client's guess at what the server will do. The server's answer replaces it. */
  private predict(op: Op): void {
    const key = rowKey(op);
    const row = this.row(key);
    if (op.t === "delete") {
      if (row) this.overlay.set(key, null);
      if (op.model === "issue") for (const comment of [...this.all("comment")]) if (comment.issueId === op.id) this.overlay.set(`comment:${comment.id}`, null);
    } else if (op.t === "update") {
      // If the row is gone there is nothing to show; the server will refuse this one.
      if (row) this.overlay.set(key, { ...row, data: patched(row.data, op.data) });
    } else if (!row) {
      const extra: Fields = op.model === "issue" ? { number: null, createdBy: this.user(), createdAt: this.now(), updatedAt: this.now() }
        : op.model === "comment" ? { authorId: this.user(), createdAt: this.now() } : {};
      this.overlay.set(key, { model: op.model, id: op.id, group: WORKSPACE_GROUP, data: patched(extra, op.data) });
    }
  }
}

export type { Mutation };
