/** What a browser keeps on disk, and an in-memory version of it for tests. */
import type { Bootstrap, Group, Mutation, Packet, Row, SyncId } from "../shared/protocol.ts";

/** `key` names a mutation before the disk has given it its number. */
export interface Pending extends Mutation { key: string }

export interface Saved { clientId: string; cursor: SyncId | null; groups: Group[]; rows: Row[]; pending: Pending[] }

/** What one packet does to the saved copy. */
export interface Change { from: SyncId; to: SyncId; groups: Group[]; puts: Row[]; removes: string[]; ack: number }

export interface ClientStore {
  load(): Promise<Saved>;
  /** Saves a mutation and returns its number. Numbers go up by one and are never reused. */
  enqueue(mutation: Omit<Pending, "id">): Promise<number>;
  /** All of the change or none of it. False if the saved copy was not at `from`. */
  commit(change: Change): Promise<boolean>;
  replace(bootstrap: Bootstrap): Promise<void>;
}

export const rowKey = (row: { model: string; id: string }) => `${row.model}:${row.id}`;

export type { Packet };

export class MemoryStore implements ClientStore {
  private saved: { clientId: string; cursor: SyncId | null; groups: Group[] };
  private rows = new Map<string, Row>();
  private pending: Pending[] = [];
  private last = 0;

  constructor(clientId: string) {
    this.saved = { clientId, cursor: null, groups: [] };
  }

  async load(): Promise<Saved> {
    return structuredClone({ ...this.saved, rows: [...this.rows.values()], pending: this.pending });
  }

  async enqueue(mutation: Omit<Pending, "id">): Promise<number> {
    const id = ++this.last;
    this.pending.push(structuredClone({ ...mutation, id }));
    return id;
  }

  async commit(change: Change): Promise<boolean> {
    if (this.saved.cursor !== change.from) return false;
    for (const key of change.removes) this.rows.delete(key);
    for (const row of change.puts) this.rows.set(rowKey(row), structuredClone(row));
    this.saved = { ...this.saved, cursor: change.to, groups: [...change.groups] };
    this.pending = this.pending.filter((mutation) => mutation.id > change.ack);
    return true;
  }

  async replace(bootstrap: Bootstrap): Promise<void> {
    this.rows = new Map(bootstrap.rows.map((row) => [rowKey(row), structuredClone(row)]));
    this.saved = { ...this.saved, cursor: bootstrap.cursor, groups: [...bootstrap.groups] };
    this.pending = this.pending.filter((mutation) => mutation.id > bootstrap.ack);
  }
}
