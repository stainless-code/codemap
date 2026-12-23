import type { CodemapDatabase } from "../sqlite-db";
import { firstSqlKeyword } from "./recipes-loader";

const batchHint =
  "Use `codemap query batch --stdin` or the `query_batch` tool to run multiple statements.";

/**
 * Tables `createTables` adds without a `SCHEMA_VERSION` bump, so an index built
 * before they existed still passes `schemaNeedsRebuild` and every freshness
 * guard — including the read paths that skip indexing (`autoIndex: false`,
 * `--no-auto-index`). A missing one is the stale-index case, not a typo in the
 * caller's SQL: `codemap` recreates and reconciles them (see
 * `reconcileConfigDerivedRules`). Absent-tolerating readers (`countParseErrorFiles`)
 * stay as they are; the `rule-violations` recipe joins these unconditionally.
 */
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

/**
 * Scan SQLite tokens in lexical order, counting only nonempty statements.
 * Line comments end only at LF (as in SQLite); `$name(...)` style parameter
 * tokens may contain `;`.
 */
export function assertSingleQueryStatement(sql: string): void {
  const tokens =
    sql.match(
      /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[$:@][\w]+(?:::[\w]+)*(?:\([^)]*\))?|;|[^\s]/g,
    ) ?? [];
  let ended = false;
  let content = false;
  for (const token of tokens) {
    if (token.startsWith("--") || token.startsWith("/*")) continue;
    if (token === ";") {
      if (content) ended = true;
      continue;
    }
    if (ended) throw new Error(batchHint);
    content = true;
  }
}

const NAME = String.raw`(?:"[^"]+"|\`[^\`]+\`|\[[^\]]+\]|\w+)`;
const QUALIFIED = String.raw`(?:${NAME}\s*\.\s*)?${NAME}`;
// A bare word after a table is an alias unless it starts the next clause.
const ALIAS = String.raw`(?:\s+(?:AS\s+)?(?!(?:JOIN|LEFT|RIGHT|INNER|OUTER|CROSS|FULL|NATURAL|ON|USING|WHERE|GROUP|ORDER|LIMIT|HAVING|WINDOW|UNION|EXCEPT|INTERSECT|INDEXED|NOT)\b)\w+)?`;
const SOURCE = new RegExp(
  String.raw`\b(?:FROM|JOIN)\s+(${QUALIFIED}${ALIAS}(?:\s*,\s*${QUALIFIED}${ALIAS})*)`,
  "gi",
);

/** Table names after FROM/JOIN, including `schema.table` and comma joins. */
function referencedTables(sql: string): string[] {
  const names: string[] = [];
  for (const match of sql.matchAll(SOURCE)) {
    for (const part of match[1]!.split(",")) {
      const qualified = part.trim().match(new RegExp(`^${QUALIFIED}`))?.[0];
      if (qualified === undefined) continue;
      const last = qualified.split(".").at(-1)!.trim();
      names.push(last.replace(/^["`\[]|["`\]]$/g, ""));
    }
  }
  return names;
}

/** The tables whose rows a query can't do without: a LEFT JOIN is optional. */
export function requiredTables(sql: string): string[] {
  return referencedTables(
    sql
      .replaceAll(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ")
      .replaceAll(/\bLEFT\s+(?:OUTER\s+)?JOIN\b/gi, "LEFT"),
  );
}

const READ_ONLY_HINT =
  "Ad-hoc SQL is read-only: this statement would write to the index. Use a SELECT, WITH ... SELECT, VALUES, EXPLAIN or a read-only PRAGMA instead.";

export function enrichQueryError(
  message: string,
  db?: CodemapDatabase,
  sql = "",
  opts?: { adHoc?: boolean },
): string {
  // A WITH-prefixed write reaches the driver (the allow-list only sees
  // WITH) and fails there; translate that refusal for ad-hoc SQL only.
  // Every other statement keeps the driver's words.
  if (
    opts?.adHoc === true &&
    firstSqlKeyword(sql) === "WITH" &&
    /does not return data|attempt to write a readonly database/i.test(message)
  ) {
    return READ_ONLY_HINT;
  }
  if (/more than one statement/i.test(message))
    return `${message}. ${batchHint}`;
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
    if (
      missing[1]!.toLowerCase() === "table" &&
      ADDITIVE_RULE_TABLES.has(name.split(".").at(-1)!)
    )
      return `${message}. Run \`codemap\` to rebuild the index, then re-run your query.`;
    if (missing[1]!.toLowerCase() === "table")
      return `${message}.${suggestions(name, tables)} Use \`codemap schema\` to list tables.`;
    const column = name.split(".").at(-1)!;
    const referenced = referencedTables(sql);
    const sourceTables = tables.filter((table) =>
      referenced.some((name) => name?.toLowerCase() === table.toLowerCase()),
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
