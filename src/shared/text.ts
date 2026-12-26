/**
 * Text that two people can edit at once: a replicated growable array (RGA).
 *
 * Every character has an id, [counter, site], that never changes. An insert says
 * "put this after character X"; a delete says "hide characters X..Y". Because edits
 * point at ids and not at positions, they can arrive in any order and still produce
 * the same text everywhere.
 *
 * Characters typed in one go share a site and have consecutive counters, so they are
 * stored together as one run instead of one object per character.
 *
 * Paper: Roh et al., "Replicated abstract data types: Building blocks for
 * collaborative applications" (2011).
 */

/** [counter, site, text] while visible, [counter, site, length] once deleted. */
export type Run = [counter: number, site: string, content: string | number];
export type TextState = Run[];

export type CharId = [counter: number, site: string];
export type TextOp =
  | { ins: string; id: CharId; after: CharId | null }
  | { del: [counter: number, site: string, length: number] };

const len = (run: Run) => (typeof run[2] === "string" ? run[2].length : run[2]);

/** Newest first. The site breaks ties, so every replica picks the same order. */
const isAfter = (a: CharId, b: CharId) => (a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1]);

export function toText(state: TextState): string {
  let out = "";
  for (const run of state) if (typeof run[2] === "string") out += run[2];
  return out;
}

export function fromText(text: string, site = "0"): TextState {
  return text ? [[1, site, text]] : [];
}

/** Where a character lives: index of its run and offset inside the run. */
function locate(state: TextState, [counter, site]: CharId): [number, number] | null {
  for (let i = 0; i < state.length; i++) {
    const run = state[i]!;
    if (run[1] === site && counter >= run[0] && counter < run[0] + len(run)) return [i, counter - run[0]];
  }
  return null;
}

/** Cut the run at `index` so that a new run starts at `offset`. */
function split(state: TextState, index: number, offset: number): void {
  const [counter, site, content] = state[index]!;
  const left: Run = [counter, site, typeof content === "string" ? content.slice(0, offset) : offset];
  const right: Run = [counter + offset, site, typeof content === "string" ? content.slice(offset) : content - offset];
  state.splice(index, 1, left, right);
}

/** Join neighbours that were typed together, so that the state stays small. */
function tidy(state: TextState): TextState {
  const out: TextState = [];
  for (const run of state) {
    const last = out[out.length - 1];
    if (last && last[1] === run[1] && last[0] + len(last) === run[0] && typeof last[2] === typeof run[2]) {
      const joined = typeof last[2] === "string" ? last[2] + run[2] : last[2] + len(run);
      out[out.length - 1] = [last[0], last[1], joined];
    } else if (len(run) > 0) out.push(run);
  }
  return out;
}

/** Returns null when an op points at a character this replica has never seen. */
export function applyText(input: TextState, ops: readonly TextOp[]): TextState | null {
  const state = input.slice();
  for (const op of ops) {
    if ("ins" in op) {
      if (locate(state, op.id)) continue; // Already have it: applying twice is harmless.
      let at = 0;
      if (op.after) {
        const found = locate(state, op.after);
        if (!found) return null;
        const [index, offset] = found;
        if (offset + 1 < len(state[index]!)) split(state, index, offset + 1);
        at = index + 1;
      }
      // Someone else may have inserted at the same spot. Newer inserts go first.
      while (at < state.length && isAfter([state[at]![0], state[at]![1]], op.id)) at++;
      state.splice(at, 0, [op.id[0], op.id[1], op.ins]);
    } else {
      let [counter, site, left] = op.del;
      while (left > 0) {
        const found = locate(state, [counter, site]);
        if (!found) return null;
        let [index, offset] = found;
        if (offset > 0) {
          split(state, index, offset);
          index++;
        }
        const size = len(state[index]!);
        const take = Math.min(size, left);
        if (take < size) split(state, index, take);
        state[index] = [state[index]![0], site, take];
        counter += take;
        left -= take;
      }
    }
  }
  return tidy(state);
}

/** The ops that turn the current text into `next`, as one replacement in the middle. */
export function diffText(state: TextState, next: string, site: string): TextOp[] {
  const old = toText(state);
  if (old === next) return [];
  let start = 0;
  while (start < old.length && start < next.length && old[start] === next[start]) start++;
  let end = 0;
  while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) end++;

  const ops: TextOp[] = [];
  let after: CharId | null = null;
  let newest = 0;
  let position = 0;
  const removeTo = old.length - end;
  for (const [counter, runSite, content] of state) {
    const size = typeof content === "string" ? content.length : content;
    newest = Math.max(newest, counter + size - 1);
    if (typeof content !== "string") continue;
    if (position < start) after = [counter + Math.min(size, start - position) - 1, runSite];
    const from = Math.max(start, position);
    const to = Math.min(removeTo, position + size);
    if (from < to) ops.push({ del: [counter + from - position, runSite, to - from] });
    position += size;
  }
  const inserted = next.slice(start, next.length - end);
  if (inserted) ops.unshift({ ins: inserted, id: [newest + 1, site], after });
  return ops;
}

export function isTextOps(value: unknown): value is TextOp[] {
  const isId = (id: unknown) => Array.isArray(id) && Number.isSafeInteger(id[0]) && id[0] > 0 && typeof id[1] === "string" && id[1].length <= 16;
  return (
    Array.isArray(value) &&
    value.length <= 1000 &&
    value.every((op) => {
      if (typeof op !== "object" || op === null) return false;
      if ("ins" in op) return typeof op.ins === "string" && op.ins.length > 0 && op.ins.length <= 50_000 && isId(op.id) && (op.after === null || isId(op.after));
      return "del" in op && isId(op.del) && Number.isSafeInteger(op.del[2]) && op.del[2] > 0 && op.del[2] <= 200_000;
    })
  );
}
