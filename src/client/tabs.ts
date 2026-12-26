/**
 * Ten tabs, one connection. The tabs share one saved copy in IndexedDB, and a Web Lock
 * decides which of them talks to the server. The others pass their changes through the
 * disk and listen to what the first one hears. When it closes, the browser hands the
 * lock to the next tab, which reads the disk and carries on.
 */
import type { Mutation, Packet, Peer } from "../shared/protocol.ts";
import type { Status, SyncClient } from "./client.ts";

type Note =
  | { t: "packet"; packet: Packet }
  | { t: "replaced" }
  | { t: "mutation"; mutation: Mutation & { key: string } }
  | { t: "look"; issueId: string | null }
  | { t: "leader"; state: Status["state"]; peers: Peer[] }
  | { t: "who-leads" };

export interface Tabs { leading: () => boolean; close(): void }

export async function shareBetweenTabs(client: SyncClient, name: string, onLeaderStatus: (state: Status["state"]) => void): Promise<Tabs> {
  const channel = new BroadcastChannel(name);
  const post = (note: Note) => channel.postMessage(note);
  let leading = false;
  let ready = false;
  const early: Note[] = [];

  const hear = (note: Note): void => {
    if (note.t === "mutation") return client.adopt(note.mutation);
    if (leading) {
      if (note.t === "look") client.look(note.issueId);
      if (note.t === "who-leads") post({ t: "leader", state: client.status.state, peers: client.peers });
      return;
    }
    if (note.t === "leader") {
      onLeaderStatus(note.state);
      client.onPeers((client.peers = note.peers));
    } else if (note.t === "replaced") void client.load();
    else if (note.t === "packet") {
      if (note.packet.to < (client.replica.cursor ?? 0)) return; // Already in what this tab read from the disk.
      if (note.packet.from !== client.replica.cursor) return void client.load();
      client.replica.apply(note.packet);
      if (note.packet.rejected) client.onRejected(note.packet.rejected);
      client.onStatus(client.status);
    }
  };
  // Listen first, then read the disk, so that nothing falls between the two.
  channel.onmessage = (event: MessageEvent<Note>) => (ready ? hear(event.data) : early.push(event.data));
  client.onEnqueued = (mutation) => post({ t: "mutation", mutation });
  await client.load();
  ready = true;
  early.splice(0).forEach(hear);
  post({ t: "who-leads" });

  const lookHere = client.look.bind(client);
  client.look = (issueId) => (leading ? lookHere(issueId) : post({ t: "look", issueId }));

  const stop = new AbortController();
  let release = () => {};
  navigator.locks
    .request(name, { signal: stop.signal }, async () => {
      await client.load();
      client.onCommitted = (packet) => post(packet === "replaced" ? { t: "replaced" } : { t: "packet", packet });
      leading = true;
      client.look = lookHere;
      client.start();
      await new Promise<void>((resolve) => (release = resolve));
    })
    .catch((error: Error) => error.name === "AbortError" || console.error(error));

  const announce = (peers = client.peers) => leading && post({ t: "leader", state: client.status.state, peers });
  const onStatus = client.onStatus, onPeers = client.onPeers;
  let lastState = "";
  client.onStatus = (status) => {
    onStatus(status);
    if (status.state !== lastState) announce();
    lastState = status.state;
  };
  client.onPeers = (peers) => {
    onPeers(peers);
    announce(peers);
  };

  return {
    leading: () => leading,
    close: () => {
      stop.abort();
      if (leading) client.stop();
      release();
      channel.close();
    },
  };
}
