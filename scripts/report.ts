/** Writes the result tables in the README from the files in results/. Nothing is typed in by hand. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const at = (path: string) => new URL(`../${path}`, import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = (name: string): any => (existsSync(at(`results/${name}.json`)) ? JSON.parse(readFileSync(at(`results/${name}.json`), "utf8")) : null);
const n = (value: number, digits = 0) => value.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: digits });
const table = (head: string[], rows: string[][]) => [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");

const sections: Record<string, (r: any) => string> = {
  simulation: (r) => `${n(r.passed)} of ${n(r.seeds)} stories of ${r.steps} events each ended with every copy identical. That is ${n(r.mutations)} mutations through ${n(r.events["connection cut"])} cut connections, ${n(r.events.crash + (r.events["edit then crash"] ?? 0))} client crashes, ${n(r.events["server restart"])} server restarts and ${n(r.events["database stalls"])} database stalls.`,
  planted: (r) => table(["Bug put in on purpose", "Caught after"], Object.values(r).map((bug: any) => [bug.what, bug.seeds === null ? "**not caught**" : `${bug.seeds} ${bug.seeds === 1 ? "story" : "stories"}`])),
  gap: (r) => table(["How log entries get their number", "Entries the reader never saw", "Writes per second"], [
    ["A Postgres sequence", `**${n(r.sequence.missed)} of ${n(r.sequence.writes)}**`, n(r.sequence.perSecond)],
    ["A counter row, locked until commit", `${n(r.lock.missed)} of ${n(r.lock.writes)}`, n(r.lock.perSecond)],
  ]),
  writes: (r) => table([`${r.count} people writing nonstop in one workspace`, "Changes per second", "Confirmed, p50", "Confirmed, p95"], [["One transaction per change", r.single], ["Group commit", r.grouped]].map(([name, x]: any) => [name, n(x.perSecond), `${n(x.confirmed.p50)} ms`, `${n(x.confirmed.p95)} ms`])),
  fanout: (r) => table(["People connected", "Changes per second", "On someone else's screen, p50", "p95"], r.rooms.map((x: any) => [n(x.count), n(x.perSecond), `${n(x.seen.p50)} ms`, `${n(x.seen.p95)} ms`])),
  size: (r) => table(["Issues in the workspace", "First download", "Open from memory", "One edit, p50 (list re-sorted)", "p99", "Catch up on 200 changes"], r.sizes.map((x: any) => [n(x.issues), `${n(x.downloadMB, 1)} MB`, `${n(x.openMs)} ms`, `${n(x.editP50, 2)} ms`, `${n(x.editP99, 2)} ms`, `${n(x.catchUpKB)} KB, ${n(x.catchUpMs)} ms`])),
  machine: () => `Measured on ${load("gap")?.machine ?? "a machine that was not recorded"}. Clients and server share the machine, so there is no real network in these numbers.`,
};

let readme = readFileSync(at("README.md"), "utf8");
for (const [name, write] of Object.entries(sections)) {
  const data = name === "machine" ? {} : load(name);
  readme = readme.replace(new RegExp(`(<!-- ${name} -->)[\\s\\S]*?(<!-- end -->)`), `$1\n${data ? write(data) : "_Not measured yet._"}\n$2`);
}
writeFileSync(at("README.md"), readme);
