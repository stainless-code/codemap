import type { CodemapDatabase } from "../db";
import type { ParsedSearchQuery } from "./search-query-parser";
import type { SymbolMatch } from "./show-engine";
import { escapeLikeLiteral, looksLikeDirectory } from "./show-engine";

export interface SymbolSearchSql {
  sql: string;
  params: (string | number)[];
}

const SYMBOL_COLUMNS = `name, kind, file_path, line_start, line_end, signature,
                      name_line, name_column_start, name_column_end, is_exported, parent_name,
                      visibility`;

export function buildSymbolSearchSql(
  parsed: ParsedSearchQuery,
): SymbolSearchSql {
  const params: (string | number)[] = [];
  const clauses: string[] = [];

  if (parsed.kind !== undefined) {
    clauses.push("kind = ?");
    params.push(parsed.kind);
  }

  for (const pattern of parsed.namePatterns) {
    clauses.push("name LIKE ? ESCAPE '\\'");
    params.push(namePatternToLike(pattern));
  }

  for (const term of parsed.freeText) {
    clauses.push("name LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLikeLiteral(term)}%`);
  }

  if (parsed.path !== undefined) {
    appendPathFilter(parsed.path, clauses, params);
  }

  if (parsed.inGlob !== undefined) {
    clauses.push("file_path GLOB ?");
    params.push(parsed.inGlob);
  }

  const sql = `SELECT ${SYMBOL_COLUMNS}
               FROM symbols
               WHERE ${clauses.join(" AND ")}
               ORDER BY file_path ASC, line_start ASC`;

  return { sql, params };
}

function namePatternToLike(pattern: string): string {
  return pattern.includes("%")
    ? pattern.split("%").map(escapeLikeLiteral).join("%")
    : `%${escapeLikeLiteral(pattern)}%`;
}

export function searchSymbols(
  db: CodemapDatabase,
  parsed: ParsedSearchQuery,
): SymbolMatch[] {
  const built = buildSymbolSearchSql(parsed);
  return db.query<SymbolMatch>(built.sql).all(...built.params);
}

export function formatSymbolSearchSqlForDisplay(
  built: SymbolSearchSql,
): string {
  let i = 0;
  const rendered = built.sql.replace(/\?/g, () => {
    const value = built.params[i];
    i++;
    if (typeof value === "number") return String(value);
    return `'${String(value).replace(/'/g, "''")}'`;
  });
  return rendered.trim();
}

function appendPathFilter(
  pathValue: string,
  clauses: string[],
  params: (string | number)[],
): void {
  if (looksLikeDirectory(pathValue)) {
    const prefix = pathValue.endsWith("/") ? pathValue : `${pathValue}/`;
    clauses.push("file_path LIKE ? ESCAPE '\\'");
    params.push(`${escapeLikeLiteral(prefix)}%`);
    return;
  }
  clauses.push("file_path = ?");
  params.push(pathValue);
}
