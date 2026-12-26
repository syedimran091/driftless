# Driftless

An issue tracker that works offline and updates live, and the sync engine underneath it, written from scratch.

Apps like Linear feel instant because they do not wait for the server. The data is already in the browser; a click changes it there, and a sync engine sorts things out with everyone else in the background. This is that engine: a change log in Postgres, a WebSocket server, an offline copy in each browser, and a simulator that spends its time trying to make two copies disagree.

![Two laptops, one offline, editing the same issue](docs/images/offline.png)

*Asha is offline. Both are editing the same description. When she reconnects, both texts and both field changes survive.*

## Try it

The demo runs entirely in one page. The real server code runs in a Web Worker on [PGlite](https://pglite.dev), which is Postgres compiled to WebAssembly. Pull out one laptop's network, or cut its power, and see what happens.

```bash
npm install
npm run build:demo && npx vite preview --outDir dist-demo   # then open /demo.html
```

The full app, with a server and no setup (it keeps its data in `./.pg`; set `DATABASE_URL` to use your own Postgres):

```bash
npm run build && npm run server   # http://localhost:8787
```

## How it works

```mermaid
flowchart LR
  subgraph Browser
    UI[React] -->|edit| P[pending]
    P --> V((what you see))
    B[confirmed copy] --> V
    P --- D[(IndexedDB)]
    B --- D
  end
  P -->|"push #7"| W[write]
  subgraph Server
    W -->|one transaction, workspace locked| PG[(tables + change log)]
    PG -->|"entries after 420"| F[pump: filter by who may see it]
  end
  F -->|"packet 420 → 423, confirms #7"| B
```

| File | What it does |
| --- | --- |
| [`src/server/sync.ts`](src/server/sync.ts) | Group commit, the ordered log, fan-out, catch-up, changes of access |
| [`src/server/mutate.ts`](src/server/mutate.ts) | The rules: who may change what |
| [`src/client/replica.ts`](src/client/replica.ts) | Confirmed copy + pending changes = what you see |
| [`src/client/client.ts`](src/client/client.ts) | Connect, resend, back off, recover |
| [`src/client/tabs.ts`](src/client/tabs.ts) | Many tabs, one connection, with takeover |
| [`src/shared/text.ts`](src/shared/text.ts) | A small CRDT, so that two people can edit one description |
| [`sim/world.ts`](sim/world.ts) | The simulator |

No sync, CRDT, state or drag-and-drop library. The dependencies are React, `pg`, `ws` and PGlite. New here? [docs/GUIDE.md](docs/GUIDE.md) explains every part from zero.

## Results

The tables below are written by `scripts/report.ts` from the files in `results/`.

<!-- machine -->
Measured on 4 x Intel(R) Xeon(R) Processor @ 2.10GHz, PostgreSQL 16.16 (Ubuntu 16.16-0ubuntu0.24.04.1), Node v22.24.0, synchronous_commit/fsync on/on. Clients and server share the machine, so there is no real network in these numbers.
<!-- end -->

### Do the copies ever drift apart?

The simulator runs the real server, the real SQL and five real clients in one process, and lets a seeded random number generator decide what happens next: an edit, one message delivered, a cable pulled, a laptop losing power, a server restart, a database that hangs. The same seed always tells the same story, so any failure can be replayed.

<!-- simulation -->
500 of 500 stories of 200 events each ended with every copy identical. That is 25,135 mutations through 2,999 cut connections, 3,453 client crashes, 1,012 server restarts and 415 database stalls.
<!-- end -->

It found two real bugs while this was being built. Both are described in [the guide](docs/GUIDE.md#what-the-simulator-found). To check that it can find bugs at all, six known ones can be put in on purpose:

<!-- planted -->
| Bug put in on purpose | Caught after |
| --- | --- |
| The server applies a mutation again when the client resends it | 22 stories |
| The client forgets a mutation once it is sent, not once it is confirmed | 1 story |
| The confirmation travels ahead of the change it confirms | 3 stories |
| One mutation arrives as two packets | 14 stories |
| A removed member keeps receiving the private team | 2 stories |
| New rows are added before old log entries are replayed | 7 stories |
<!-- end -->

### The bug that most change logs have

Number the log with a Postgres sequence, let clients ask for "everything after the last one I saw", and some changes never arrive. Transaction 7 can commit after transaction 8, and by then the reader has moved on. Nothing crashes. Eight writers, one reader:

<!-- gap -->
| How log entries get their number | Entries the reader never saw | Writes per second |
| --- | --- | --- |
| A Postgres sequence | **566 of 4,000** | 7,306 |
| A counter row, locked until commit | 0 of 4,000 | 2,115 |
<!-- end -->

The lock costs write speed. Group commit wins much of it back by putting everything that arrived during one commit into the next one:

<!-- writes -->
| 50 people writing nonstop in one workspace | Changes per second | Confirmed, p50 | Confirmed, p95 |
| --- | --- | --- | --- |
| One transaction per change | 429 | 470 ms | 494 ms |
| Group commit | 1,800 | 112 ms | 117 ms |
<!-- end -->

### How fast does a change reach someone else?

Five people writing nonstop, everyone else watching, over real WebSockets.

<!-- fanout -->
| People connected | Changes per second | On someone else's screen, p50 | p95 |
| --- | --- | --- | --- |
| 10 | 872 | 6 ms | 7 ms |
| 100 | 641 | 8 ms | 10 ms |
| 500 | 360 | 16 ms | 19 ms |
<!-- end -->

### How big can a workspace get?

<!-- size -->
| Issues in the workspace | First download | Open from memory | One edit, p50 (list re-sorted) | p99 | Catch up on 200 changes |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 0.4 MB | 8 ms | 0.01 ms | 0.08 ms | 25 KB, 4 ms |
| 10,000 | 3.8 MB | 58 ms | 0.01 ms | 0.39 ms | 28 KB, 3 ms |
| 50,000 | 19.0 MB | 317 ms | 0.08 ms | 1.10 ms | 25 KB, 3 ms |
<!-- end -->

## Tests

```bash
npm test              # rules, stores, text merging, 40 simulated stories
npm run sim -- 1000   # as many stories as you like
npm run sim:planted   # does the simulator catch known bugs?
npm run e2e           # a real browser: offline, crash, tabs, drag and drop (build first)
DATABASE_URL=... npm run bench   # wipes that database
```

## What it does not do

- **Sign-in is a demo.** You pick a name. The cookie is signed and checked, but there are no passwords.
- **Everything you may see is downloaded.** At 50,000 issues that is a real wait on a slow connection. Linear loads parts on demand.
- **One workspace writes in one line.** That is what keeps the log in order, and it is the ceiling in the table above. Different workspaces do not wait for each other.
- **Titles and other fields are last writer wins.** Only descriptions merge.
- **Deleted letters stay in the description's data** as tombstones, so a text that is rewritten a thousand times keeps growing.
- **Presence is per server process.** Changes cross processes through Postgres; "Ravi is here" does not.

## Credit

The design follows what others have written about their own systems. The code is not taken from them.

- Linear, [Scaling the sync engine](https://linear.app/now/scaling-the-linear-sync-engine) and [Rebuilding the delta sync read path](https://linear.app/blog/rebuilding-delta-sync-read-path): sync ids, sync groups, catching up from a checkpoint
- wzhudev, [Reverse engineering Linear's sync engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- Replicache: rebasing pending mutations on top of confirmed data
- Figma's fractional indexing, for the order of cards
- Roh et al. (2011), for the replicated growable array in `text.ts`
- FoundationDB and TigerBeetle, for the idea of testing by deterministic simulation

MIT licence.
