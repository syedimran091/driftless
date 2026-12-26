# How Driftless works, from zero

Read this with the code open. Each part says which file to look at, and ends with the questions an interviewer is likely to ask.

**The one-minute version, to say out loud.** "It is an issue tracker like Linear where the data lives in the browser. A click changes the local copy at once and goes into a queue on disk. The server applies queued changes one at a time per workspace, writes them to a numbered log, and streams that log to everyone who may see it. Each client shows the confirmed data with its own unconfirmed changes replayed on top. The hard part is proving that the copies never drift apart, so I wrote a simulator that breaks the network on purpose, thousands of times, and checks."

## 1. The problem

A normal web app asks the server for everything. Click, wait 200 ms, see the result. No network, no app.

A local-first app keeps the data in the browser. That makes reading and clicking instant, and creates a new problem: there are now many copies of the truth. The rest of this guide is about keeping them the same.

## 2. The change log

`src/server/schema.sql`, table `sync_log`

Every change becomes a line in a log: *line 421, update, issue 12, status is now done*. The number is the **sync id**. It counts 1, 2, 3 in each workspace, with no gaps.

Each client remembers the last number it has seen, its **cursor**. To catch up it says "I have everything up to 420", and gets the rest. That one sentence covers a page that has been open all day, a laptop that slept for a week, and a dropped connection.

**Why not send the changed tables instead?** Because the client would have to compare everything to find out what is new.

**What if the log gets huge?** `trim()` throws old lines away. A client that needed them is told `reset` and downloads everything again. The same happens if it is more than 5,000 lines behind, because replaying them would cost more than a download.

## 3. The gap

`src/server/sync.ts`, `commit()`

This is the best story in the project. Learn it well.

The obvious way to number a log is a Postgres sequence. It is wrong. Two transactions run at once: A takes number 7, B takes number 8. B commits first. A reader asks for everything after 6, gets 8, and moves its cursor to 8. Then A commits. Line 7 is now in the table, and nobody will ever ask for it.

Nothing crashes, and it only happens under load. The benchmark shows how often.

The fix: every write first locks one row, the workspace's counter (`select ... for update`). Whoever holds the lock takes the next number, and nobody else can take one until that transaction is visible to all. Numbers now appear in order.

**What does it cost?** Writes in one workspace happen one at a time. That is fine for a team and wrong for a million people in one workspace.

**How is it kept fast?** *Group commit.* The slow part of a transaction is waiting for the disk. While one transaction waits, more changes pile up in a queue. The next transaction takes all of them. One disk wait, up to 200 pushes.

**Other fixes?** Read only up to the oldest transaction still running (`pg_snapshot_xmin`), or read Postgres's own write-ahead log, which is in commit order. Both avoid the lock and are more work to run.

## 4. Optimistic updates and rebasing

`src/client/replica.ts`

The browser holds two layers:

- **base**: what the server confirmed
- **pending**: what this person did that is not confirmed yet

The screen shows base with pending replayed on top. When a packet arrives, base changes, confirmed changes leave pending, and what is left is replayed again. This is called *rebasing*, like `git rebase`.

That single rule gives three things for free:

- **Instant clicks.** The change is in pending, so it shows.
- **Rollback.** If the server refuses a change, it leaves pending without entering base. It disappears by itself. There is no undo code.
- **Other people's edits.** They land in base, underneath yours.

**When exactly does a change leave pending?** Not when it is sent, and not when a separate "OK" arrives. It leaves in the same packet that brings its effect. If the confirmation came first, your change would vanish for a moment and then come back. The simulator has a planted bug for this (`ack-early`).

## 5. Exactly once

`src/server/sync.ts`, `commit()`; `src/client/store-idb.ts`, `enqueue()`

You click, the change is sent, and the connection dies. Did the server get it? The client cannot know, so it must send it again. The server must not do it twice.

Each client numbers its changes 1, 2, 3. The server stores the last number it applied, **in the same transaction as the change itself**. A number it has already seen is skipped.

Three details make this safe:

1. The change is written to the browser's disk *before* it is sent. After a crash, whatever was sent is still in the queue.
2. The number comes from an IndexedDB auto-increment key. It never goes back, even when the queue is empty.
3. If a number is skipped, the server hangs up. The client reconnects and sends everything that is missing, in order.

People call this "exactly-once delivery". Delivery happens at least once. It is the *effect* that happens once.

## 6. Who may see what

`src/server/mutate.ts`, `src/server/sync.ts`, `catchUp()`

Every row and every log line carries one **sync group**: `ws` for the whole workspace, or `t:<team>` for a private team. The server sends a line only to people in its group.

The hard case is a *change* of access. If you are added to a team, the old lines you need were never sent to you. If you are removed, the data is already on your disk.

The server does not replay access changes. It compares: *these are the groups you had, these are the ones you have now*. For a new group it sends whole rows. For a lost group it says `drop`, and the client deletes those rows from memory and disk. Someone who was removed and added again while offline needs no special case.

**An issue moves from a public team to a private one. What happens?** Two log lines. People in the old group see a delete. People in the new group see an insert.

**Can a removed person keep the data?** Yes, if they changed the app or copied the disk earlier. The server can only stop sending. Every system has this limit.

## 7. Two people, one text

`src/shared/text.ts`

For a status, the last change wins and nobody minds. For a paragraph, that would delete someone's work.

So the description is a **CRDT**, a data type whose copies agree whatever order the edits arrive in. Each letter has an id that never changes: a counter and the name of the tab that typed it. An insert says *put this after letter 17-asha*. A delete says *hide letters 17 to 20*. No positions, so nothing shifts.

If two people insert after the same letter, the newer id goes first, and the tab name breaks ties. Everyone makes the same choice, so everyone gets the same text.

Deleted letters are hidden and not removed, because someone offline may still insert after one. These are *tombstones*.

**Why not use Yjs?** For a product, I would. It is faster and handles rich text. This one is about 150 lines, and I can explain each of them.

**Why not operational transformation, like Google Docs?** It keeps positions and adjusts them against every concurrent edit. The rules are hard to get right. CRDTs move the difficulty into the ids.

## 8. The order of cards

`src/shared/rank.ts`

If cards were numbered 1, 2, 3, moving one would renumber the rest, and two people moving cards would fight. Instead each card has a string, and there is always another string between any two: between `a` and `b` comes `aV`.

The first version had a flaw worth telling. Adding a card at the end also halved the space that was left, so the string grew by a letter every few cards. With 50,000 issues, the ranks made up most of the download. Now the ends count up or down by a small random step, and only real gaps are halved. After 20,000 cards at one end, a rank is still six letters.

## 9. Many tabs

`src/client/tabs.ts`

Ten tabs should not mean ten connections and ten copies. The tabs share one IndexedDB. A **Web Lock** picks one leader, which holds the WebSocket. The others write their changes to the shared disk and hear about news over a `BroadcastChannel`.

When the leader closes, the browser gives the lock to the next tab. That tab reads the disk, which is always at a complete state, and continues.

## 10. The simulator

`sim/world.ts`

Bugs in this kind of code need three unlikely things to happen in the right order. Ordinary tests do not find them, and a user will.

The simulator runs the real server and real clients in one process. The network is a list of messages that are delivered only when the simulator says so. A random number generator with a fixed seed picks each next event. After each event it checks rules that must always hold, and at the end it heals the network and checks that every copy equals the server, in memory and on disk.

Because the seed decides everything, a failure at seed 2025 fails the same way each time.

### What the simulator found

1. **A client that was too far behind could never come back.** The server sent `reset` and then closed the connection. The client handled the close first and threw the message away. It reconnected, was told `reset`, and lost it again, forever. Now the client closes the connection, after it has read the message.
2. **Someone added to a private team missed an issue.** The packet held whole rows for the new group, and also log lines. One of those lines was the "delete" of an issue that had just moved from a public team *into* the private one. The rows were added first, and then the line deleted the issue again. Now the lines go first. The old order is kept as a planted bug (`rows-first`).

### Does the simulator work?

A test that never fails may be checking nothing. `npm run sim:planted` puts six known bugs in, one by one, and makes sure each is caught.

## 11. More questions to expect

**Two people change the same field at the same time. Who wins?** The one whose change the server handles last. The other person sees the value change. Different fields never conflict, because a change carries only the fields it touched.

**What if the server crashes in the middle of a write?** The transaction rolls back: tables, log and client number together. The client still has the change and sends it again.

**What if a client is slow?** The server buffers up to 4 MB for it and then cuts it off. It comes back and catches up from its cursor. Without this, one bad connection could fill the server's memory.

**How would you run several servers?** It works now. A commit sends a Postgres `NOTIFY`, and every process reads the new lines. Only presence is local to one process.

**What breaks first as it grows?** For one workspace, the write lock, then the size of the first download. For many workspaces, the log table. Linear wrote that theirs passed 20 TB and that they moved the reading side to another system.

**Why Postgres and not Kafka for the log?** The log line and the data must be saved together or not at all. In one database that is a normal transaction.

**What would you do next?** Load closed issues only when someone looks for them, so that the first download stops growing.

## 12. Learn it by breaking it

1. In `sync.ts`, `commit()`, remove `for update`. Run two servers on one Postgres with several people writing, and look for missing changes.
2. In `replica.ts`, move `addRows()` before the loop. Run `npm run sim` and read the story of the seed that fails.
3. Add a field, such as a due date: `schema.sql`, `schema.ts`, then the interface. Count how few places need to change.
4. Delete `applyText` and write it again with only the tests to help you.
