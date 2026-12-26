/** The messages that cross the wire, and the two ideas everything else rests on. */
import type { ModelName } from "./schema.ts";

/**
 * A sync id counts the changes committed in one workspace: 1, 2, 3, with no gaps.
 * A cursor is the last sync id a client has applied. "Send me everything after 420"
 * is the whole catch-up protocol.
 */
export type SyncId = number;

/**
 * A sync group is who can see a row: "ws" for the whole workspace, "t:<team>" for the
 * members of a private team. Every row and every log entry carries exactly one.
 */
export type Group = string;

export type Fields = Record<string, unknown>;

export type Op =
  | { t: "create"; model: ModelName; id: string; data: Fields }
  | { t: "update"; model: ModelName; id: string; data: Fields }
  | { t: "delete"; model: ModelName; id: string };

/** One user action. Its ops all happen or none do. Ids count up per client: 1, 2, 3. */
export interface Mutation { id: number; ops: Op[] }

export interface Row { model: ModelName; id: string; group: Group; data: Fields }

/** One line of the change log. `I` has the full row, `U` only the fields that changed. */
export interface Entry { sync: SyncId; a: "I" | "U" | "D"; group: Group; model: ModelName; id: string; data?: Fields }

export interface Rejection { mutation: number; reason: string }

/**
 * Takes a client from one cursor to another. A client applies all of it or none of it,
 * in this order: drop groups, replay entries, add rows, retire acknowledged mutations.
 */
export interface Packet {
  t: "packet";
  from: SyncId;
  to: SyncId;
  /** The last mutation of this client whose effects are inside this packet. */
  ack: number;
  rejected?: Rejection[];
  /** Set when access changed: the groups this client may see from now on. */
  groups?: Group[];
  drop?: Group[];
  rows?: Row[];
  entries: Entry[];
}

export interface Bootstrap { cursor: SyncId; ack: number; groups: Group[]; rows: Row[] }

export interface Peer { peer: string; userId: string; issueId: string | null }

export type ClientMessage =
  | { t: "hello"; clientId: string; cursor: SyncId; groups: Group[] }
  | { t: "push"; mutations: Mutation[] }
  | { t: "look"; issueId: string | null }
  | { t: "ping" };

export type ServerMessage =
  | Packet
  /** The log no longer reaches back that far: download everything again. */
  | { t: "reset" }
  | { t: "peers"; peers: Peer[] }
  | { t: "pong" };

export const WORKSPACE_GROUP: Group = "ws";
export const teamGroup = (team: { id: string; private: boolean }): Group => (team.private ? `t:${team.id}` : WORKSPACE_GROUP);
