/**
 * A sorted, filtered list that stays correct as rows change, without filtering and
 * sorting everything again. One changed row costs one removal and one binary search.
 */
import type { ModelName } from "../shared/schema.ts";
import type { Flat, Replica } from "./replica.ts";

export interface Query<M extends ModelName> {
  model: M;
  where(row: Flat<M>): boolean;
  /** Ties are broken by id, so that every copy shows the same order. */
  order(a: Flat<M>, b: Flat<M>): number;
}

export class LiveList<M extends ModelName> {
  items: readonly Flat<M>[] = [];
  private readonly replica: Replica;
  private readonly query: Query<M>;
  private shown = new Map<string, Flat<M>>();
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;

  constructor(replica: Replica, query: Query<M>) {
    this.replica = replica;
    this.query = query;
    this.rebuild();
  }

  private compare = (a: Flat<M>, b: Flat<M>): number => this.query.order(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  private rebuild(): void {
    const items: Flat<M>[] = [];
    for (const row of this.replica.all(this.query.model)) if (this.query.where(row)) items.push(row);
    this.items = items.sort(this.compare);
    this.shown = new Map(items.map((row) => [row.id, row]));
  }

  /** Where `row` is, or where it would go. */
  private find(items: readonly Flat<M>[], row: Flat<M>): number {
    let low = 0, high = items.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.compare(items[middle]!, row) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private update(changed: ReadonlySet<string> | null): void {
    if (changed === null || changed.size > 500) this.rebuild();
    else {
      const prefix = `${this.query.model}:`;
      let next: Flat<M>[] | null = null;
      for (const key of changed) {
        if (!key.startsWith(prefix)) continue;
        const id = key.slice(prefix.length);
        const old = this.shown.get(id);
        const row = this.replica.get(this.query.model, id);
        const keep = row !== undefined && this.query.where(row);
        if (!old && !keep) continue;
        next ??= this.items.slice();
        if (old) next.splice(this.find(next, old), 1);
        if (keep) {
          next.splice(this.find(next, row), 0, row);
          this.shown.set(id, row);
        } else this.shown.delete(id);
      }
      if (!next) return;
      this.items = next;
    }
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    if (this.listeners.size === 0) {
      this.rebuild();
      this.unsubscribe = this.replica.subscribe((changed) => this.update(changed));
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.unsubscribe?.();
    };
  };
}
