/** Connects React to one sync client. Two of these can live on the same page, as in the demo. */
import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { ClientMessage, Op, Peer, Rejection, ServerMessage } from "../shared/protocol.ts";
import type { ModelName } from "../shared/schema.ts";
import { SyncClient, type ClientOptions, type Status } from "../client/client.ts";
import { LiveList, type Query } from "../client/live.ts";
import type { Flat } from "../client/replica.ts";
import { UndoStack } from "../client/undo.ts";

export interface Traffic { n: number; at: number; direction: "in" | "out"; message: ServerMessage | ClientMessage }
export interface Toast { n: number; text: string }

export const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 20);

/** A value that components can subscribe to. */
class Signal<T> {
  value: T;
  private readonly listeners = new Set<() => void>();
  constructor(value: T) { this.value = value; }
  set = (value: T): void => {
    this.value = value;
    for (const listener of this.listeners) listener();
  };
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
}

export class Session {
  readonly client: SyncClient;
  readonly userId: string;
  readonly status: Signal<Status>;
  readonly peers = new Signal<Peer[]>([]);
  readonly traffic = new Signal<Traffic[]>([]);
  readonly toasts = new Signal<Toast[]>([]);
  private readonly undoStack: UndoStack;
  private count = 0;

  constructor(options: Omit<ClientOptions, "site" | "newKey">) {
    this.client = new SyncClient({ ...options, site: newId().slice(0, 8), newKey: newId });
    this.userId = options.userId;
    this.status = new Signal(this.client.status);
    this.undoStack = new UndoStack(this.client.replica);
    this.client.onStatus = this.status.set;
    this.client.onPeers = this.peers.set;
    this.client.onRejected = (rejections) => this.reject(rejections);
    this.client.onTraffic = (direction, message) => {
      if (message.t === "ping" || message.t === "pong") return;
      this.traffic.set([{ n: ++this.count, at: Date.now(), direction, message }, ...this.traffic.value.slice(0, 79)]);
    };
  }

  private reject(rejections: Rejection[]): void {
    for (const { reason } of rejections) {
      const toast = { n: ++this.count, text: reason };
      this.toasts.set([...this.toasts.value, toast]);
      setTimeout(() => this.toasts.set(this.toasts.value.filter((other) => other !== toast)), 6000);
    }
  }

  do = (...ops: Op[]): void => {
    this.undoStack.record(ops);
    this.client.mutate(ops);
  };
  update = <M extends ModelName>(model: M, id: string, data: Partial<Flat<M>>): void => this.do({ t: "update", model, id, data: data as Record<string, unknown> });
  undo = (): void => this.again(this.undoStack.undo());
  redo = (): void => this.again(this.undoStack.redo());
  private again(ops: Op[]): void { if (ops.length) this.client.mutate(ops); }
}

const SessionContext = createContext<Session | null>(null);
export const SessionProvider = SessionContext.Provider;
export const useSession = (): Session => useContext(SessionContext)!;

export const useSignal = <T,>(signal: Signal<T>): T => useSyncExternalStore(signal.subscribe, () => signal.value);

export function useList<M extends ModelName>(query: Query<M>, deps: unknown[]): readonly Flat<M>[] {
  const { replica } = useSession().client;
  // The caller lists what the query depends on, as with useMemo.
  const list = useMemo(() => new LiveList(replica, query), [replica, ...deps]);
  return useSyncExternalStore(list.subscribe, () => list.items);
}

export function useRow<M extends ModelName>(model: M, id: string | null): Flat<M> | undefined {
  const { replica } = useSession().client;
  const subscribe = useCallback((listener: () => void) => replica.subscribe((changed) => (changed === null || changed.has(`${model}:${id}`)) && listener()), [replica, model, id]);
  return useSyncExternalStore(subscribe, () => (id ? replica.get(model, id) : undefined));
}

export function useEvent<K extends keyof WindowEventMap>(name: K, run: (event: WindowEventMap[K]) => void): void {
  useEffect(() => {
    window.addEventListener(name, run);
    return () => window.removeEventListener(name, run);
  });
}
