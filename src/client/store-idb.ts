/**
 * The same thing on IndexedDB. All tabs of one browser share it, so it is also how a
 * tab that takes over the connection knows where the last one stopped.
 */
import type { Bootstrap, Row, SyncId } from "../shared/protocol.ts";
import { rowKey, type Change, type ClientStore, type Pending, type Saved } from "./store.ts";

const wait = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });

interface Meta { clientId: string; cursor: SyncId | null; groups: string[] }

export async function openStore(name: string, newId: () => string): Promise<ClientStore> {
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("rows");
    // The counter behind autoIncrement never goes back, even after rows are deleted.
    // That is exactly what a mutation number needs.
    request.result.createObjectStore("pending", { keyPath: "id", autoIncrement: true });
    request.result.createObjectStore("meta").put({ clientId: newId(), cursor: null, groups: [] } satisfies Meta, "meta");
  };
  const db = await wait(request);

  return {
    async load(): Promise<Saved> {
      const tx = db.transaction(["meta", "rows", "pending"]);
      const [meta, rows, pending] = await Promise.all([
        wait<Meta>(tx.objectStore("meta").get("meta")),
        wait<Row[]>(tx.objectStore("rows").getAll()),
        wait<Pending[]>(tx.objectStore("pending").getAll()),
      ]);
      return { ...meta, rows, pending };
    },

    async enqueue(mutation) {
      const tx = db.transaction("pending", "readwrite", { durability: "strict" });
      const id = wait(tx.objectStore("pending").add(mutation));
      await done(tx);
      return (await id) as number;
    },

    async commit(change: Change) {
      const tx = db.transaction(["meta", "rows", "pending"], "readwrite");
      const meta = await wait<Meta>(tx.objectStore("meta").get("meta"));
      if (meta.cursor !== change.from) return false;
      const rows = tx.objectStore("rows");
      for (const key of change.removes) rows.delete(key);
      for (const row of change.puts) rows.put(row, rowKey(row));
      if (change.ack) tx.objectStore("pending").delete(IDBKeyRange.upperBound(change.ack));
      tx.objectStore("meta").put({ ...meta, cursor: change.to, groups: change.groups }, "meta");
      await done(tx);
      return true;
    },

    async replace(bootstrap: Bootstrap) {
      const tx = db.transaction(["meta", "rows", "pending"], "readwrite");
      const meta = await wait<Meta>(tx.objectStore("meta").get("meta"));
      const rows = tx.objectStore("rows");
      rows.clear();
      for (const row of bootstrap.rows) rows.put(row, rowKey(row));
      if (bootstrap.ack) tx.objectStore("pending").delete(IDBKeyRange.upperBound(bootstrap.ack));
      tx.objectStore("meta").put({ ...meta, cursor: bootstrap.cursor, groups: bootstrap.groups }, "meta");
      await done(tx);
    },
  };
}
