/**
 * Undo in a shared document. Undo takes back what you did, not what happened last, and
 * it must not trample on what someone else did since. So it only restores a field whose
 * value is still the one you put there.
 */
import type { Fields, Op } from "../shared/protocol.ts";
import type { ModelName } from "../shared/schema.ts";
import type { Replica } from "./replica.ts";

interface Step { model: ModelName; id: string; before: Fields; after: Fields }
type Entry = { steps: Step[] } | { created: { model: ModelName; id: string } };

export class UndoStack {
  private readonly replica: Replica;
  private readonly past: Entry[] = [];
  private future: Entry[] = [];

  constructor(replica: Replica) {
    this.replica = replica;
  }

  /** Call before the ops are applied. Descriptions are left to the text box's own undo. */
  record(ops: readonly Op[]): void {
    const steps: Step[] = [];
    for (const op of ops) {
      if (op.t !== "update") continue;
      const row = this.replica.get(op.model, op.id) as unknown as Fields | undefined;
      const after = Object.fromEntries(Object.entries(op.data).filter(([field]) => field !== "description"));
      if (row && Object.keys(after).length) steps.push({ model: op.model, id: op.id, after, before: Object.fromEntries(Object.keys(after).map((field) => [field, row[field]])) });
    }
    const [first] = ops;
    if (first?.t === "create" && (first.model === "issue" || first.model === "comment")) this.past.push({ created: { model: first.model, id: first.id } });
    else if (steps.length) this.past.push({ steps });
    else return;
    this.future = [];
    if (this.past.length > 100) this.past.shift();
  }

  private restore(steps: Step[], from: "after" | "before", to: "after" | "before"): Op[] {
    return steps.flatMap((step): Op[] => {
      const row = this.replica.get(step.model, step.id) as unknown as Fields | undefined;
      if (!row) return [];
      const data = Object.fromEntries(Object.entries(step[to]).filter(([field]) => row[field] === step[from][field]));
      return Object.keys(data).length ? [{ t: "update", model: step.model, id: step.id, data }] : [];
    });
  }

  undo(): Op[] {
    const entry = this.past.pop();
    if (!entry) return [];
    if ("created" in entry) return this.replica.get(entry.created.model, entry.created.id) ? [{ t: "delete", ...entry.created }] : [];
    this.future.push(entry);
    return this.restore(entry.steps, "after", "before");
  }

  redo(): Op[] {
    const entry = this.future.pop();
    if (!entry || "created" in entry) return [];
    this.past.push(entry);
    return this.restore(entry.steps, "before", "after");
  }
}
