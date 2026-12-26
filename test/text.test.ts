import * as fc from "fast-check";
import { expect, test } from "vitest";
import { randomFrom } from "../src/server/seed.ts";
import { applyText, diffText, fromText, toText, type TextOp, type TextState } from "../src/shared/text.ts";

/** Three people edit from a common start, each seeing only their own edits. */
const edits = fc.array(fc.record({ who: fc.nat(2), at: fc.nat(40), remove: fc.nat(5), insert: fc.string({ maxLength: 4 }) }), { maxLength: 24 });

function offline(start: TextState, script: { who: number; at: number; remove: number; insert: string }[]) {
  const states = [start, start, start], ops: TextOp[][][] = [[], [], []];
  for (const { who, at, remove, insert } of script) {
    const text = toText(states[who]!);
    const from = Math.min(at, text.length);
    const next = text.slice(0, from) + insert + text.slice(from + remove);
    const made = diffText(states[who]!, next, `s${who}`);
    states[who] = applyText(states[who]!, made)!;
    expect(toText(states[who]!)).toBe(next); // What you typed is what you see.
    if (made.length) ops[who]!.push(made);
  }
  return ops;
}

test("everyone ends with the same text, whatever order the edits arrive in", () => {
  fc.assert(fc.property(fc.string({ maxLength: 20 }), edits, fc.nat(), (start, script, seed) => {
    const random = randomFrom(seed);
    const base = fromText(start, "zero");
    const ops = offline(base, script);
    const merge = (next: () => number) => {
      const queues = ops.map((list) => list.slice());
      let state = base;
      while (queues.some((queue) => queue.length)) {
        const queue = queues[next()]!;
        if (queue.length) state = applyText(state, queue.shift()!)!;
      }
      return state;
    };
    let i = 0;
    const inTurn = merge(() => i++ % 3);
    expect(merge(() => Math.floor(random() * 3))).toEqual(inTurn);
  }), { numRuns: 1000 });
});

test("applying the same edits twice changes nothing", () => {
  fc.assert(fc.property(fc.string({ maxLength: 20 }), edits, (start, script) => {
    const ops = offline(fromText(start, "zero"), script).flat(2);
    const once = applyText(fromText(start, "zero"), ops)!;
    expect(applyText(once, ops)).toEqual(once);
  }));
});

test("two people typing at the same spot keep their own words whole", () => {
  const base = fromText("Hello .");
  const a = diffText(base, "Hello big.", "a"), b = diffText(base, "Hello wide.", "b");
  const merged = toText(applyText(applyText(base, a)!, b)!);
  expect(merged).toBe(toText(applyText(applyText(base, b)!, a)!));
  expect(["Hello bigwide.", "Hello widebig."]).toContain(merged);
});

test("an edit that points at an unknown character is refused, not guessed at", () => {
  expect(applyText(fromText("abc"), [{ ins: "x", id: [9, "a"], after: [500, "nobody"] }])).toBeNull();
  expect(applyText(fromText("abc"), [{ del: [2, "0", 50] }])).toBeNull();
});

test("typing in one go is stored as one run", () => {
  let state: TextState = [];
  for (const text of ["h", "he", "hel", "hell", "hello"]) state = applyText(state, diffText(state, text, "me"))!;
  expect(state).toEqual([[1, "me", "hello"]]);
});
