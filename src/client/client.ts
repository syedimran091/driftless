/**
 * The sync client. It owns a replica, a store and a connection, and keeps three
 * promises:
 *
 *   1. A change shows at once, whether or not there is a network.
 *   2. A change is on disk before it is sent, so a crash cannot lose what was sent.
 *   3. A change is sent until the server confirms it, and happens once.
 */
import type { Bootstrap, ClientMessage, Mutation, Op, Packet, Peer, Rejection, ServerMessage } from "../shared/protocol.ts";
import { Replica } from "./replica.ts";
import type { ClientStore } from "./store.ts";

export interface Link { send(json: string): void; close(): void }
export interface LinkEvents { open(): void; message(json: string): void; closed(): void }

export interface Transport {
  connect(events: LinkEvents): Link;
  bootstrap(clientId: string): Promise<Bootstrap>;
}

export interface Clock { now(): number; after(ms: number, run: () => void): () => void }
export const realClock: Clock = {
  now: Date.now,
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

export interface Status { state: "loading" | "offline" | "connecting" | "live"; pending: number; cursor: number | null }

export interface ClientOptions {
  userId: string;
  store: ClientStore;
  transport: Transport;
  clock?: Clock;
  /** Unique per tab. Two tabs typing at once must not make the same character id. */
  site: string;
  newKey(): string;
  random?: () => number;
  /** Bugs that the simulator must be able to find. Never set outside sim/. */
  planted?: "forget-on-send" | "rows-first";
}

export class SyncClient {
  readonly options: ClientOptions;
  readonly replica: Replica;
  clientId = "";
  peers: Peer[] = [];
  onStatus: (status: Status) => void = () => {};
  onRejected: (rejections: Rejection[]) => void = () => {};
  onPeers: (peers: Peer[]) => void = () => {};
  /** Every packet and push, for the inspector panel. */
  onTraffic: (direction: "in" | "out", message: ServerMessage | ClientMessage) => void = () => {};
  /** After a packet is safely on disk. Other tabs listen here. */
  onCommitted: (packet: Packet | "replaced") => void = () => {};
  onEnqueued: (mutation: Mutation & { key: string }) => void = () => {};

  private readonly clock: Clock;
  private link: Link | null = null;
  private running = false;
  private greeted = false;
  private state: Status["state"] = "loading";
  private sentUpTo = 0;
  private failures = 0;
  private looking: string | null = null;
  private cancelTimer: () => void = () => {};
  private cancelBeat: () => void = () => {};
  private work: Promise<void> = Promise.resolve();
  private saving = new Set<Promise<unknown>>();

  constructor(options: ClientOptions) {
    this.options = options;
    this.clock = options.clock ?? realClock;
    this.replica = new Replica(() => options.userId, () => this.clock.now(), options.planted === "rows-first");
  }

  get status(): Status {
    return { state: this.state, pending: this.replica.pending.length, cursor: this.replica.cursor };
  }

  private setState(state: Status["state"]): void {
    this.state = state;
    this.onStatus(this.status);
  }

  async load(): Promise<void> {
    const saved = await this.options.store.load();
    this.clientId = saved.clientId;
    this.replica.load(saved);
    if (this.state === "loading" && saved.cursor !== null) this.setState("offline");
    else this.onStatus(this.status);
  }

  // ---------------------------------------------------------------- user edits

  mutate(ops: Op[]): void {
    const mutation = { id: 0, key: this.options.newKey(), ops };
    this.replica.add(mutation);
    this.onStatus(this.status);
    const saved = this.options.store.enqueue({ key: mutation.key, ops }).then((id) => {
      this.replica.number(mutation.key, id);
      this.onEnqueued({ ...mutation, id });
      this.flush();
    });
    this.saving.add(saved);
    void saved.finally(() => this.saving.delete(saved));
  }

  /** A mutation that another tab saved. */
  adopt(mutation: Mutation & { key: string }): void {
    this.replica.add({ ...mutation });
    this.flush();
  }

  look(issueId: string | null): void {
    this.looking = issueId;
    if (this.greeted) this.send({ t: "look", issueId });
  }

  // ---------------------------------------------------------------- connection

  start(): void {
    this.running = true;
    this.connect();
  }

  stop(): void {
    this.running = false;
    this.cancelTimer();
    this.drop();
    this.setState("offline");
  }

  private drop(): void {
    const link = this.link;
    this.link = null;
    this.greeted = false;
    this.sentUpTo = 0;
    this.cancelBeat();
    if (this.peers.length) this.onPeers((this.peers = []));
    link?.close();
  }

  private connect(): void {
    this.cancelTimer();
    this.setState("connecting");
    const link: Link = this.options.transport.connect({
      open: () => this.link === link && this.enqueueWork(() => this.greet()),
      message: (json) => this.link === link && this.enqueueWork(() => (this.link === link ? this.receive(JSON.parse(json)) : undefined)),
      closed: () => this.link === link && this.lost(),
    });
    this.link = link;
  }

  private lost(): void {
    this.drop();
    if (!this.running) return;
    this.setState("offline");
    // Wait longer after each failure, with some randomness so that a thousand clients
    // do not all come back in the same instant after a server restart.
    const random = this.options.random ?? Math.random;
    const wait = Math.min(30_000, 250 * 2 ** this.failures++) * (0.5 + random() / 2);
    this.cancelTimer();
    this.cancelTimer = this.clock.after(wait, () => this.connect());
  }

  /** Skip the wait, for example when the browser says the network is back. */
  retryNow(): void {
    if (!this.running || this.link) return;
    this.failures = 0;
    this.connect();
  }

  /** Messages are handled one at a time and in order, although saving them takes a while. */
  private enqueueWork(run: () => Promise<void> | void): void {
    this.work = this.work.then(run).catch((error) => {
      console.error("sync client:", error);
      this.lost();
    });
  }

  private send(message: ClientMessage): void {
    this.onTraffic("out", message);
    this.link?.send(JSON.stringify(message));
  }

  private async greet(): Promise<void> {
    if (this.replica.cursor === null) await this.download();
    if (!this.link) return;
    this.send({ t: "hello", clientId: this.clientId, cursor: this.replica.cursor!, groups: this.replica.groups });
  }

  private async download(): Promise<void> {
    const bootstrap = await this.options.transport.bootstrap(this.clientId);
    await this.options.store.replace(bootstrap);
    this.replica.bootstrap(bootstrap);
    this.onCommitted("replaced");
  }

  private async receive(message: ServerMessage): Promise<void> {
    this.onTraffic("in", message);
    this.beat();
    if (message.t === "peers") return this.onPeers((this.peers = message.peers));
    if (message.t === "pong") return;
    if (message.t === "reset") {
      await this.download();
      this.drop();
      if (this.running) this.connect();
      return;
    }
    if (message.from !== this.replica.cursor) return this.lost(); // Something was missed. Ask again from here.

    const change = this.replica.apply(message);
    if (message.rejected) this.onRejected(message.rejected);
    if (!(await this.options.store.commit(change))) {
      // The saved copy moved without this tab knowing. The disk is right; start from it.
      await this.load();
      return this.lost();
    }
    this.onCommitted(message);
    if (!this.greeted) {
      // The first packet says which mutations the server already has. Only now is it
      // clear what to send again.
      this.greeted = true;
      this.failures = 0;
      this.sentUpTo = message.ack;
      if (this.looking) this.send({ t: "look", issueId: this.looking });
    }
    this.setState("live");
    this.flush();
  }

  private flush(): void {
    this.onStatus(this.status);
    if (!this.greeted) return;
    const waiting = this.replica.pending.filter((mutation) => mutation.id > this.sentUpTo);
    // Numbers must leave in order. A hole means that another tab saved a mutation and
    // was closed before it could say so. It is on disk, so fetch it from there.
    let count = 0;
    while (count < waiting.length && count < 500 && waiting[count]!.id === this.sentUpTo + 1 + count) count++;
    if (count === 0) return waiting.length ? this.fillHole() : undefined;
    const ready = waiting.slice(0, count);
    this.sentUpTo = ready[ready.length - 1]!.id;
    this.send({ t: "push", mutations: ready.map(({ id, ops }) => ({ id, ops })) });
    if (this.options.planted === "forget-on-send") this.replica.pending = [];
    if (waiting.length > count) this.flush();
  }

  private fillHole(): void {
    this.enqueueWork(async () => {
      const { pending } = await this.options.store.load();
      const before = this.replica.pending.length;
      for (const mutation of pending) if (mutation.id > this.sentUpTo) this.replica.add(mutation);
      if (this.replica.pending.length > before) this.flush();
    });
  }

  /** A dead connection looks the same as a quiet one, so ask now and then. */
  private beat(): void {
    this.cancelBeat();
    this.cancelBeat = this.clock.after(15_000, () => {
      this.send({ t: "ping" });
      this.cancelBeat = this.clock.after(10_000, () => this.lost());
    });
  }

  /** Resolves when everything received and typed so far has been handled. For tests. */
  async idle(): Promise<void> {
    let work: Promise<void>;
    do {
      work = this.work;
      await Promise.all([work, ...this.saving]);
    } while (work !== this.work || this.saving.size);
  }
}
