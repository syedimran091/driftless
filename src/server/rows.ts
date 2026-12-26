/** Between database rows and the JSON that clients see. Built from the shared schema. */
import type { Fields, Group, Row } from "../shared/protocol.ts";
import { FIELDS, type ModelName } from "../shared/schema.ts";
import type { Query } from "./db.ts";

export const TABLES: Record<ModelName, string> = { user: "users", team: "teams", member: "members", issue: "issues", comment: "comments" };

interface Rule { column: string; kind?: "json" | "time" }
const rules = (model: ModelName) => Object.entries(FIELDS[model]) as [string, Rule][];

const SELECT = Object.fromEntries(
  (Object.keys(TABLES) as ModelName[]).map((model) => {
    const columns = rules(model).map(([field, { column, kind }]) =>
      kind === "time" ? `round(extract(epoch from ${column}) * 1000)::float8 as "${field}"` : `${column} as "${field}"`,
    );
    return [model, `select id, grp, ${columns.join(", ")} from ${TABLES[model]}`];
  }),
) as Record<ModelName, string>;

function toRow(model: ModelName, record: Fields): Row {
  const { id, grp, ...data } = record;
  return { model, id: id as string, group: grp as Group, data };
}

export async function readRow(query: Query, workspace: string, model: ModelName, id: string): Promise<Row | null> {
  const [record] = await query<Fields>(`${SELECT[model]} where workspace_id = $1 and id = $2`, [workspace, id]);
  return record ? toRow(model, record) : null;
}

export async function readRows(query: Query, workspace: string, model: ModelName, where: string, params: unknown[]): Promise<Row[]> {
  const records = await query<Fields>(`${SELECT[model]} where workspace_id = $1 and ${where}`, [workspace, ...params]);
  return records.map((record) => toRow(model, record));
}

function encode(model: ModelName, data: Fields, first: number): { columns: string[]; values: string[]; params: unknown[] } {
  const columns: string[] = [], values: string[] = [], params: unknown[] = [];
  for (const [field, { column, kind }] of rules(model)) {
    if (!(field in data)) continue;
    const place = `$${first + params.length}`;
    columns.push(column);
    values.push(kind === "json" ? `${place}::jsonb` : kind === "time" ? `to_timestamp(${place}::float8 / 1000)` : place);
    params.push(kind === "json" ? JSON.stringify(data[field]) : data[field]);
  }
  return { columns, values, params };
}

export async function insertRow(query: Query, workspace: string, row: Row): Promise<void> {
  const { columns, values, params } = encode(row.model, row.data, 4);
  await query(
    `insert into ${TABLES[row.model]} (id, workspace_id, grp, ${columns.join(", ")}) values ($1, $2, $3, ${values.join(", ")})`,
    [row.id, workspace, row.group, ...params],
  );
}

export async function updateRow(query: Query, workspace: string, row: Pick<Row, "model" | "id" | "group">, changes: Fields): Promise<void> {
  const { columns, values, params } = encode(row.model, changes, 4);
  const sets = columns.map((column, i) => `, ${column} = ${values[i]}`).join("");
  await query(`update ${TABLES[row.model]} set grp = $3${sets} where workspace_id = $2 and id = $1`, [row.id, workspace, row.group, ...params]);
}
