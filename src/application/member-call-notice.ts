import type { CodemapDatabase } from "../db";
import { count } from "./name-paths";
import { sqlSources, sqlTokens } from "./sql-sources";

const MAX_COUNTED = 1_000;

const MEMBER_CALLS_SQL = `
  SELECT callee_name, COUNT(*) AS calls
  FROM (
    SELECT c.callee_name
    FROM "references" r
    CROSS JOIN calls c ON c.file_path = r.file_path
      AND c.line_start = r.line_start AND c.column_start = r.column_start
    WHERE r.name = ? AND r.kind = 'member'
    LIMIT ${MAX_COUNTED}
  )
  GROUP BY callee_name
  ORDER BY calls DESC, callee_name`;

export function memberCallNotices(db: CodemapDatabase, sql: string): string[] {
  if (!sqlSources(sql).some(({ table }) => table === "calls")) return [];
  return askedCalleeNames(sql).flatMap((name) => {
    if (
      db.query("SELECT 1 FROM calls WHERE callee_name = ?").get(name) != null
    ) {
      return [];
    }
    const found = db
      .query<{ callee_name: string; calls: number }>(MEMBER_CALLS_SQL)
      .all(name);
    const [most] = found;
    if (most === undefined) return [];
    const total = found.reduce((sum, { calls }) => sum + calls, 0);
    return [
      `No call has the callee_name \`${name}\`, because it includes the object: ${total === MAX_COUNTED ? "at least " : ""}${count(total, "call")} such as \`${most.callee_name}\`. Write callee_name GLOB '*.${name}', or use \`impact\` for the callers.`,
    ];
  });
}

function askedCalleeNames(sql: string): string[] {
  const tokens = sqlTokens(sql);
  const names = tokens.flatMap((token, at) => {
    const value = tokens[at + 2];
    return token.toLowerCase() === "callee_name" &&
      tokens[at + 1] === "=" &&
      value?.startsWith("'")
      ? [value.slice(1, -1).replaceAll("''", "'")]
      : [];
  });
  return [...new Set(names)].filter((name) =>
    /^[\p{ID_Continue}$#]+$/u.test(name),
  );
}
