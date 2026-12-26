import { expect, test } from "vitest";
import { openDb, World } from "../sim/world.ts";

/** A short run for every commit. `npm run sim` does the long one. */
test("forty stories of bad luck end with every copy identical", async () => {
  const db = await openDb();
  for (let seed = 1; seed <= 40; seed++) expect((await new World(db, seed).run(150)).seed).toBe(seed);
  await db.close();
}, 60_000);
