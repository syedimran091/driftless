/**
 * What gets synced. The server, the browser and the tests all read this file, so a
 * field exists everywhere or nowhere.
 */
import { isRank } from "./rank.ts";
import { isTextOps, type TextOp, type TextState } from "./text.ts";

export const STATUSES = ["backlog", "todo", "doing", "review", "done", "cancelled"] as const;
export const PRIORITIES = ["none", "urgent", "high", "medium", "low"] as const;
export type Status = (typeof STATUSES)[number];
export type Priority = (typeof PRIORITIES)[number];

export interface User { id: string; name: string; hue: number }
export interface Team { id: string; key: string; name: string; private: boolean }
export interface Member { id: string; teamId: string; userId: string }
export interface Issue {
  id: string; teamId: string; number: number | null; title: string; description: TextState;
  status: Status; priority: Priority; assigneeId: string | null; rank: string;
  createdBy: string; createdAt: number; updatedAt: number;
}
export interface Comment { id: string; issueId: string; body: string; authorId: string; createdAt: number }

export interface Models { user: User; team: Team; member: Member; issue: Issue; comment: Comment }
export type ModelName = keyof Models;
export const MODEL_NAMES: readonly ModelName[] = ["user", "team", "member", "issue", "comment"];

const text = (max: number, min = 1) => (v: unknown) => typeof v === "string" && v.trim().length >= min && v.length <= max;
const oneOf = (options: readonly string[]) => (v: unknown) => typeof v === "string" && options.includes(v);
export const isId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{4,40}$/.test(v);
const nullable = (check: (v: unknown) => boolean) => (v: unknown) => v === null || check(v);

interface FieldRule {
  column: string;
  /** Checks a value sent by a client. A field without a check is set by the server only. */
  check?: (value: unknown) => boolean;
  /** Can change after the row exists. */
  mutable?: boolean;
  kind?: "json" | "time";
}

export const FIELDS: { [M in ModelName]: Record<Exclude<keyof Models[M], "id">, FieldRule> } = {
  user: { name: { column: "name" }, hue: { column: "hue" } },
  team: {
    key: { column: "key", check: (v) => typeof v === "string" && /^[A-Z]{2,5}$/.test(v) },
    name: { column: "name", check: text(60), mutable: true },
    private: { column: "private", check: (v) => typeof v === "boolean" },
  },
  member: { teamId: { column: "team_id", check: isId }, userId: { column: "user_id", check: isId } },
  issue: {
    teamId: { column: "team_id", check: isId, mutable: true },
    number: { column: "number" },
    title: { column: "title", check: text(300), mutable: true },
    description: { column: "description", check: isTextOps, mutable: true, kind: "json" },
    status: { column: "status", check: oneOf(STATUSES), mutable: true },
    priority: { column: "priority", check: oneOf(PRIORITIES), mutable: true },
    assigneeId: { column: "assignee_id", check: nullable(isId), mutable: true },
    rank: { column: "rank", check: isRank, mutable: true },
    createdBy: { column: "created_by" },
    createdAt: { column: "created_at", kind: "time" },
    updatedAt: { column: "updated_at", kind: "time" },
  },
  comment: {
    issueId: { column: "issue_id", check: isId },
    body: { column: "body", check: text(10_000), mutable: true },
    authorId: { column: "author_id" },
    createdAt: { column: "created_at", kind: "time" },
  },
};

/** The one field that merges character by character. Every other field is last writer wins. */
export type Patch<M extends ModelName = ModelName> = M extends "issue"
  ? Partial<Omit<Issue, "id" | "description">> & { description?: TextOp[] }
  : Partial<Omit<Models[M], "id">>;
