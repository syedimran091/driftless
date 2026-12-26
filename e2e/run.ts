/**
 * Drives the built app in a real browser.
 *
 *   npm run build && npm run build:demo && npm run e2e
 *
 * Uses DATABASE_URL if it is set, and PGlite in memory if it is not.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { postgresDb } from "../src/server/db-postgres.ts";
import { httpServer } from "../src/server/http.ts";
import { seed } from "../src/server/seed.ts";
import { SyncServer } from "../src/server/sync.ts";
import { openDb } from "../sim/world.ts";
import { openBrowser, serveFolder } from "./browser.ts";

const shots = fileURLToPath(new URL("../docs/images/", import.meta.url));
mkdirSync(shots, { recursive: true });
const root = fileURLToPath(new URL("..", import.meta.url));

const watch = (page: Page, problems: string[]) => {
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => message.type() === "error" && !/ERR_INTERNET_DISCONNECTED|WebSocket|Failed to load resource/.test(message.text()) && problems.push(message.text()));
};
const live = (scope: Page | Locator) => scope.locator(".pill.live:visible").first().waitFor();
const waitUntil = async (what: string, check: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`Timed out: ${what}`);
};

async function demo(browser: Browser) {
  const site = await serveFolder(`${root}dist-demo`);
  const page = await browser.newPage({ viewport: { width: 1480, height: 860 } });
  const problems: string[] = [];
  watch(page, problems);
  await page.goto(`${site.url}/demo.html`);
  const [asha, ravi] = [page.locator(".laptop").nth(0), page.locator(".laptop").nth(1)];
  await live(asha);
  await live(ravi);

  // Both open the same issue. Asha goes offline. Both edit the same text and different fields.
  const id = await asha.locator(".line").nth(2).getAttribute("data-issue");
  for (const laptop of [asha, ravi]) await laptop.locator(`[data-issue="${id}"]`).click();
  await asha.locator(".viewer", { hasText: "Ravi is here" }).waitFor();
  const text = asha.getByLabel("Description");
  const before = await text.inputValue();
  await asha.locator(".toggle").click();
  await text.focus();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("Asha wrote this offline. ");
  await asha.locator(".pane").getByLabel("Priority").selectOption("urgent");
  await ravi.getByLabel("Description").focus();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(" Ravi wrote this meanwhile.");
  await ravi.locator(".pane").getByLabel("Status").selectOption("review");
  await asha.locator(".pane header .waiting").waitFor();
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${shots}offline.png` });
  assert.equal(await ravi.getByLabel("Description").inputValue(), `${before} Ravi wrote this meanwhile.`);

  await asha.locator(".toggle").click();
  const merged = `Asha wrote this offline. ${before} Ravi wrote this meanwhile.`;
  for (const [name, laptop] of [["Asha", asha], ["Ravi", ravi]] as const) {
    await waitUntil(`${name} sees both edits`, async () => (await laptop.getByLabel("Description").inputValue()) === merged);
    await waitUntil(`${name} sees both fields`, async () => (await laptop.locator(".pane").getByLabel("Priority").inputValue()) === "urgent" && (await laptop.locator(".pane").getByLabel("Status").inputValue()) === "review");
  }
  console.log("  demo: offline edits to one description merge");

  // An edit survives the power being cut before the network comes back.
  await asha.locator(".toggle").click();
  await asha.getByLabel("Comment", { exact: true }).fill("typed just before the crash");
  await page.keyboard.press("Enter");
  await asha.locator(".comment", { hasText: "typed just before" }).waitFor();
  await asha.getByText("Cut the power").click();
  await asha.locator(".app").waitFor();
  await asha.locator(".toggle").click();
  await ravi.locator(".comment", { hasText: "typed just before the crash" }).waitFor();
  console.log("  demo: a comment written offline survives a crash and arrives");

  // Taking someone out of a private team empties their screen.
  await ravi.getByLabel("Close").click();
  await ravi.locator(".view-choice").selectOption("demo-SEC");
  await ravi.locator(".line").first().waitFor();
  await asha.locator(".view-choice").selectOption("demo-SEC");
  await asha.getByRole("button", { name: "Members" }).click();
  await asha.locator(".members li", { hasText: "Ravi" }).getByRole("button", { name: "Remove" }).click();
  await ravi.getByText("No issues here").waitFor();
  assert.equal(await ravi.locator(".view-choice option", { hasText: "Security" }).count(), 0);
  console.log("  demo: losing access removes the issues at once");
  assert.deepEqual(problems, []);
  site.close();
}

async function real(browser: Browser) {
  const db = process.env.DATABASE_URL ? await postgresDb(process.env.DATABASE_URL) : await openDb();
  if (process.env.DATABASE_URL) await db.exec(readFileSync(new URL("../src/server/schema.sql", import.meta.url), "utf8"));
  const workspace = `e2e${Date.now()}`;
  await seed(db, { workspace, issues: 2000 });
  const sync = await new SyncServer(db).start();
  const server = httpServer(sync, { secret: "e2e", workspace, files: `${root}dist` });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  const problems: string[] = [];
  const signIn = async (context: BrowserContext, name: string) => {
    const page = await context.newPage();
    watch(page, problems);
    await page.goto(url);
    await page.getByRole("button", { name }).click();
    await live(page);
    return page;
  };

  const [one, two] = [await browser.newContext({ viewport: { width: 1360, height: 820 } }), await browser.newContext({ viewport: { width: 1360, height: 820 }, colorScheme: "dark" })];
  const meera = await signIn(one, "Meera"), kabir = await signIn(two, "Kabir");

  await meera.locator(".app").press("c");
  await meera.getByPlaceholder("What needs doing?").fill("Written by Meera");
  await meera.keyboard.press("Enter");
  await kabir.locator(".filter").fill("Written by Meera");
  await kabir.locator(".line", { hasText: "Written by Meera" }).waitFor();
  await waitUntil("the issue gets its number", async () => /-\d+$/.test((await meera.locator(".pane .key").first().textContent()) ?? ""));
  console.log("  app: an issue made in one browser shows in another");

  // Drag a card on the board.
  await kabir.getByRole("button", { name: "Board", exact: true }).click();
  await kabir.locator(".card", { hasText: "Written by Meera" }).dragTo(kabir.locator('.column[aria-label="In review"]'));
  await waitUntil("the move reaches Meera", async () => (await meera.locator(".pane").getByLabel("Status").inputValue()) === "review");
  await kabir.locator(".filter").fill("");
  await kabir.waitForTimeout(300);
  await kabir.screenshot({ path: `${shots}board.png` });
  await kabir.locator(".app").press("Control+z");
  await waitUntil("undo reaches Meera", async () => (await meera.locator(".pane").getByLabel("Status").inputValue()) === "todo");
  console.log("  app: dragging a card and undoing it reach the other browser");

  // A second tab shares the connection. When the first closes, it takes over.
  const tab = await one.newPage();
  watch(tab, problems);
  await tab.goto(url);
  await live(tab);
  assert.equal([...(await socketsOf(sync))].length, 2, "two browsers, three tabs, two connections");
  await tab.locator(".filter").fill("Written by Meera");
  await tab.locator(".line", { hasText: "Written by Meera" }).click();
  await tab.locator(".pane").getByLabel("Priority").selectOption("high");
  await waitUntil("the change crosses tabs", async () => (await meera.locator(".pane").getByLabel("Priority").inputValue()) === "high");
  await meera.screenshot({ path: `${shots}list.png` });
  await meera.close();
  await tab.locator(".pane").getByLabel("Priority").selectOption("low");
  await kabir.getByRole("button", { name: "List", exact: true }).click();
  await kabir.locator(".filter").fill("Written by Meera");
  await kabir.locator(".line", { hasText: "Written by Meera" }).click();
  await waitUntil("the surviving tab took over", async () => (await kabir.locator(".pane").getByLabel("Priority").inputValue()) === "low");
  console.log("  app: tabs share one connection, and the next one takes over");

  // No network at all: the page still opens, still edits, and sends it all later.
  await tab.reload(); // The service worker saves the app's own files on this visit.
  await live(tab);
  await tab.locator(".line").first().waitFor();
  await one.setOffline(true);
  await tab.reload();
  await tab.locator(".pill.offline:visible, .pill.connecting:visible").first().waitFor();
  await tab.locator(".filter").fill("Written by Meera");
  await tab.locator(".line", { hasText: "Written by Meera" }).click();
  await tab.getByLabel("Comment", { exact: true }).fill("from a train");
  await tab.keyboard.press("Enter");
  await tab.locator(".comment .waiting").waitFor();
  await one.setOffline(false);
  await kabir.locator(".comment", { hasText: "from a train" }).waitFor();
  console.log("  app: opens with no network, and a comment written there arrives later");
  assert.deepEqual(problems, []);

  await one.close();
  await two.close();
  server.close();
  await sync.stop();
  await db.query("delete from workspaces where id = $1", [workspace]);
  await db.close();
}

async function socketsOf(sync: SyncServer): Promise<Set<unknown>> {
  const [room] = (sync as unknown as { rooms: Map<string, Promise<{ members: Set<unknown> }>> }).rooms.values();
  return (await room!).members;
}

const browser = await openBrowser();
try {
  for (const test of [demo, real]) await test(browser);
  console.log("All good.");
} finally {
  await browser.close();
}
process.exit();
