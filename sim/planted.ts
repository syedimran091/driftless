/**
 * Does the simulator work? Puts six known bugs in, one at a time, and checks that each
 * one is caught. A test that has never failed has not proved much.
 */
import { writeFileSync } from "node:fs";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { openDb, World, type Planted } from "./world.ts";

const BUGS: Record<Planted, string> = {
  "no-dedupe": "The server applies a mutation again when the client resends it",
  "forget-on-send": "The client forgets a mutation once it is sent, not once it is confirmed",
  "ack-early": "The confirmation travels ahead of the change it confirms",
  "split-packets": "One mutation arrives as two packets",
  "leak-after-removal": "A removed member keeps receiving the private team",
  "rows-first": "New rows are added before old log entries are replayed",
};
const LIMIT = 150;

if (isMainThread) {
  const found = await Promise.all((Object.keys(BUGS) as Planted[]).map((bug) => new Promise<{ bug: Planted; what: string; seeds: number | null; error: string }>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: bug });
    worker.on("message", (message) => resolve({ bug, what: BUGS[bug], ...message }));
    worker.on("error", reject);
  })));
  for (const { bug, seeds, error } of found) console.log(`${seeds === null ? "MISSED" : `caught after ${String(seeds).padStart(3)} stories`}  ${bug.padEnd(20)} ${error.split("\n")[0]}`);
  if (process.env.SAVE) writeFileSync(new URL("../results/planted.json", import.meta.url), JSON.stringify(found.map(({ error, ...rest }) => ({ ...rest, error: error.split("\n")[0] })), null, 2) + "\n");
  process.exit(found.some((bug) => bug.seeds === null) ? 1 : 0);
} else {
  const db = await openDb();
  console.error = () => {}; // The planted bugs make noise on purpose.
  for (let seed = 1; seed <= LIMIT; seed++) {
    try {
      await new World(db, seed, workerData as Planted).run(200);
    } catch (error) {
      parentPort!.postMessage({ seeds: seed, error: (error as Error).message });
      process.exit();
    }
  }
  parentPort!.postMessage({ seeds: null, error: "" });
  process.exit();
}
