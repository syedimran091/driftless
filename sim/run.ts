/** node sim/run.ts [seeds] [steps] [first seed]: runs many stories, spread over the CPU cores. */
import { availableParallelism } from "node:os";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { openDb, World, type Report } from "./world.ts";

if (isMainThread) {
  const [seeds = 400, steps = 200, first = 1] = process.argv.slice(2).map(Number);
  const started = Date.now();
  const total: Record<string, number> = {};
  let mutations = 0, refused = 0, passed = 0;
  const failures: string[] = [];
  const workers = Math.min(availableParallelism(), 8);
  await Promise.all(Array.from({ length: workers }, (_, i) => new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { seeds, steps, first, every: workers, offset: i } });
    worker.on("message", (message: Report | string) => {
      if (typeof message === "string") return void failures.push(message);
      passed++;
      mutations += message.mutations;
      refused += message.refused;
      for (const [event, count] of Object.entries(message.events)) total[event] = (total[event] ?? 0) + count;
    });
    worker.on("error", reject);
    worker.on("exit", () => resolve());
  })));
  console.log(`${passed} of ${seeds} stories ended with every copy identical (${steps} events each, ${((Date.now() - started) / 1000).toFixed(0)} s)`);
  console.log(`${mutations} mutations, ${refused} refused by the rules`);
  console.log(Object.entries(total).sort((a, b) => b[1] - a[1]).map(([event, count]) => `  ${String(count).padStart(7)}  ${event}`).join("\n"));
  for (const failure of failures.slice(0, 5)) console.log(`\n${failure}`);
  if (process.env.SAVE) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(new URL("../results/simulation.json", import.meta.url), JSON.stringify({ seeds, steps, first, passed, mutations, refused, events: total }, null, 2) + "\n");
  }
  process.exit(failures.length ? 1 : 0);
} else {
  const { seeds, steps, first, every, offset } = workerData as Record<string, number>;
  const db = await openDb();
  for (let seed = first! + offset!; seed < first! + seeds!; seed += every!) {
    const world = new World(db, seed);
    try {
      parentPort!.postMessage(await world.run(steps!));
    } catch (error) {
      parentPort!.postMessage(`${(error as Error).message}\nlast events:\n  ${world.trace.slice(-12).join("\n  ")}`);
    }
  }
  await db.close();
}
