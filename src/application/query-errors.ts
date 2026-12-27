import { REMOVED_TABLE_HINTS } from "../renames";
import type { CodemapDatabase } from "../sqlite-db";
import { firstSqlKeyword } from "./recipes-loader";
import { sqlSources, sqlTokens } from "./sql-sources";

const batchHint =
  "Use `codemap query batch --stdin` or the `query_batch` tool to run multiple statements.";

const ADDITIVE_RULE_TABLES = new Set([
  "banned_import_rules",
  "banned_call_rules",
]);

export function closestQueryNames(input: string, names: string[]): string[] {
  const needle = input.toLowerCase();
  return names
    .map((name) => {
      const target = name.toLowerCase();
      let row = Array.from({ length: target.length + 1 }, (_, i) => i);
      for (let i = 0; i < needle.length; i++) {
        const next = [i + 1];
        for (let j = 0; j < target.length; j++) {
          next.push(
            Math.min(
              next[j]! + 1,
              row[j + 1]! + 1,
              row[j]! + (needle[i] === target[j] ? 0 : 1),
            ),
          );
        }
        row = next;
      }
      return { name, distance: row[target.length]! };
    })
    .filter(
      ({ name, distance }) =>
        distance <= Math.max(2, Math.floor(needle.length / 3)) ||
        name.toLowerCase().startsWith(needle),
    )
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name))
    .slice(0, 3)
    .map(({ name }) => name);
}

function suggestions(input: string, names: string[]): string {
  const matches = closestQueryNames(input, names);
  return matches.length
    ? ` Did you mean ${matches.map((name) => `\`${name}\``).join(", ")}?`
    : "";
}

export function assertSingleQueryStatement(sql: string): void {
  let ended = false;
  let content = false;
  for (const token of sqlTokens(sql)) {
    if (token === ";") {
      if (content) ended = true;
      continue;
    }
    if (ended) throw new Error(batchHint);
    content = true;
  }
}

const MEASURE_ALIAS = "measure of ";

export const measureAlias = (recipeId: string): string =>
  `${MEASURE_ALIAS}${recipeId}`;

function unknownMeasureColumn(message: string): string | undefined {
  const start = `no such column: ${MEASURE_ALIAS}`;
  if (!message.startsWith(start)) return undefined;
  const end = message.lastIndexOf(".");
  return `Recipe "${message.slice(start.length, end)}" has no column "${message.slice(end + 1)}", but its \`measure:\` names it.`;
}

const HITS_HINT =
  "`hits` has the places of a text search, for one query only. Add `--text <text>` before the SQL, or `texts` to the tool `query`. A recipe declares the parameter `text`.";

const READ_ONLY_HINT =
  "Ad-hoc SQL is read-only: this statement would write to the index. Use a SELECT, WITH ... SELECT, VALUES, EXPLAIN or a read-only PRAGMA instead.";

export function enrichQueryError(
  message: string,
  db?: CodemapDatabase,
  sql = "",
  opts?: { adHoc?: boolean },
): string {
  if (
    opts?.adHoc === true &&
    firstSqlKeyword(sql) === "WITH" &&
    /does not return data|attempt to write a readonly database/i.test(message)
  ) {
    return READ_ONLY_HINT;
  }
  if (/more than one statement/i.test(message))
    return `${message}. ${batchHint}`;
  const measure = unknownMeasureColumn(message);
  if (measure !== undefined) return measure;
  const missing = /^no such (table|column):\s*(.+)$/i.exec(message);
  if (!missing || !db) return message;
  try {
    const tables = db
      .query<{ name: string }>(
        "SELECT name FROM sqlite_schema WHERE type IN ('table', 'view')",
      )
      .all()
      .map((row) => row.name);
    if (!tables.includes("files"))
      return `${message}. Run \`codemap\` to build the index, then re-run your query.`;
    const name = missing[2]!;
    if (missing[1]!.toLowerCase() === "table" && /^(temp\.)?hits$/i.test(name))
      return HITS_HINT;
    const instead = REMOVED_TABLE_HINTS.get(
      name.split(".").at(-1)!.toLowerCase(),
    );
    if (missing[1]!.toLowerCase() === "table" && instead !== undefined)
      return `${message}. This table was removed: ${instead}.`;
    if (
      missing[1]!.toLowerCase() === "table" &&
      ADDITIVE_RULE_TABLES.has(name.split(".").at(-1)!)
    )
      return `${message}. Run \`codemap\` to rebuild the index, then re-run your query.`;
    if (missing[1]!.toLowerCase() === "table")
      return `${message}.${suggestions(name, tables)} Use \`codemap schema\` to list tables.`;
    const column = name.split(".").at(-1)!;
    const referenced = new Set(sqlSources(sql).map(({ table }) => table));
    const sourceTables = tables.filter((table) =>
      referenced.has(table.toLowerCase()),
    );
    const columns = sourceTables.flatMap((table) =>
      db
        .query<{ name: string }>(
          `PRAGMA table_info("${table.replaceAll('"', '""')}")`,
        )
        .all()
        .map((row) => row.name),
    );
    return `${message}.${suggestions(column, [...new Set(columns)])} Use \`codemap schema\` to list columns.`;
  } catch {
    return message;
  }
}
