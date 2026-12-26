import "fake-indexeddb/auto";
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { LiveList } from "../src/client/live.ts";
import { Replica } from "../src/client/replica.ts";
import { openStore } from "../src/client/store-idb.ts";
import { MemoryStore, type ClientStore } from "../src/client/store.ts";
import { UndoStack } from "../src/client/undo.ts";
import type { Fields, Row } from "../src/shared/protocol.ts";
import { randomFrom } from "../src/server/seed.ts";
import { isRank, rankBetween } from "../src/shared/rank.ts";

const issue = (id: string, data: Fields = {}): Row => ({ model: "issue", id, group: "ws", data: { title: id, status: "todo", rank: "V", description: [], ...data } });
const replicaWith = (...rows: Row[]) => {
  const replica = new Replica(() => "me", () => 0);
  replica.load({ cursor: 1, groups: ["ws"], rows, pending: [] });
  return replica;
};
const set = (id: string, data: Fields) => ({ t: "update", model: "issue", id, data }) as const;

test("a rank always fits between its neighbours", () => {
  fc.assert(fc.property(fc.array(fc.nat(1000), { minLength: 1, maxLength: 200 }), fc.nat(), (spots, seed) => {
    const random = randomFrom(seed);
    const ranks: string[] = [];
    for (const spot of spots) {
      const at = spot % (ranks.length + 1);
      const rank = rankBetween(ranks[at - 1] ?? null, ranks[at] ?? null, random);
      expect(isRank(rank)).toBe(true);
      ranks.splice(at, 0, rank);
    }
    expect(ranks).toEqual([...ranks].sort());
    expect(new Set(ranks).size).toBe(ranks.length);
  }));
});

test("ranks stay short when cards are always added at one end", () => {
  let top = rankBetween(null, null), bottom = top;
  for (let i = 0; i < 20_000; i++) {
    const above = rankBetween(null, top), below = rankBetween(bottom, null);
    expect(above < top && below > bottom).toBe(true);
    [top, bottom] = [above, below];
  }
  expect(Math.max(top.length, bottom.length)).toBeLessThanOrEqual(6);
});

test("a refused change disappears and leaves other people's changes alone", () => {
  const replica = replicaWith(issue("a"));
  replica.add({ id: 1, key: "k", ops: [set("a", { title: "mine" })] });
  expect(replica.get("issue", "a")!.title).toBe("mine");
  replica.apply({ t: "packet", from: 1, to: 2, ack: 0, entries: [{ sync: 2, a: "U", group: "ws", model: "issue", id: "a", data: { title: "theirs", status: "done" } }] });
  expect(replica.get("issue", "a")).toMatchObject({ title: "mine", status: "done" }); // Mine still shows, on top of theirs.
  replica.apply({ t: "packet", from: 2, to: 3, ack: 1, entries: [], rejected: [{ mutation: 1, reason: "no" }] });
  expect(replica.get("issue", "a")).toMatchObject({ title: "theirs", status: "done" });
});

test("undo restores my change but not a field that someone else changed since", () => {
  const replica = replicaWith(issue("a", { title: "old", status: "todo" }));
  const undo = new UndoStack(replica);
  const ops = [set("a", { title: "new", status: "doing" })];
  undo.record(ops);
  replica.add({ id: 1, key: "k", ops });
  replica.apply({ t: "packet", from: 1, to: 3, ack: 1, entries: [
    { sync: 2, a: "U", group: "ws", model: "issue", id: "a", data: { title: "new", status: "doing" } },
    { sync: 3, a: "U", group: "ws", model: "issue", id: "a", data: { status: "done" } },
  ] });
  expect(undo.undo()).toEqual([set("a", { title: "old" })]);
});

test("a live list always equals filtering and sorting from scratch", () => {
  const change = fc.record({ id: fc.nat(12), title: fc.string({ maxLength: 3 }), status: fc.constantFrom("todo", "done"), gone: fc.boolean() });
  fc.assert(fc.property(fc.array(change, { maxLength: 60 }), (changes) => {
    const replica = replicaWith(issue("i1"), issue("i2"), issue("i3", { status: "done" }));
    const query = { model: "issue", where: (row: { status: string }) => row.status === "todo", order: (a: { title: string }, b: { title: string }) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0) } as const;
    const list = new LiveList<"issue">(replica, query);
    list.subscribe(() => {});
    let sync = 1;
    for (const { id, gone, ...data } of changes) {
      const row = issue(`i${id}`, data);
      replica.apply({ t: "packet", from: sync, to: ++sync, ack: 0, entries: [{ sync, a: gone ? "D" : "I", group: "ws", model: "issue", id: row.id, data: row.data }] });
      expect(list.items.map((i) => i.id)).toEqual(new LiveList<"issue">(replica, query).items.map((i) => i.id));
    }
  }));
});

describe.each<[string, () => Promise<ClientStore>]>([
  ["memory", async () => new MemoryStore("c1")],
  ["IndexedDB", () => openStore(`t${Math.random()}`, () => "c1")],
])("the %s store", (_, open) => {
  test("keeps changes, retires confirmed ones and never reuses a number", async () => {
    const store = await open();
    await store.replace({ cursor: 5, ack: 0, groups: ["ws"], rows: [issue("a")] });
    expect(await store.enqueue({ key: "x", ops: [] })).toBe(1);
    expect(await store.enqueue({ key: "y", ops: [] })).toBe(2);
    expect(await store.commit({ from: 5, to: 6, groups: ["ws"], puts: [issue("b")], removes: ["issue:a"], ack: 2 })).toBe(true);
    expect(await store.enqueue({ key: "z", ops: [] })).toBe(3); // Even though the table was empty.
    const saved = await store.load();
    expect(saved).toMatchObject({ clientId: "c1", cursor: 6, pending: [{ id: 3, key: "z" }] });
    expect(saved.rows.map((row) => row.id)).toEqual(["b"]);
  });

  test("refuses a packet that does not follow on from what is saved", async () => {
    const store = await open();
    await store.replace({ cursor: 5, ack: 0, groups: ["ws"], rows: [] });
    expect(await store.commit({ from: 4, to: 6, groups: ["ws"], puts: [issue("b")], removes: [], ack: 0 })).toBe(false);
    expect((await store.load()).rows).toEqual([]);
  });
});
