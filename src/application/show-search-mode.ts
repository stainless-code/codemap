import type { CodemapDatabase } from "../db";
import { toProjectPath } from "../repo-paths";
import { splitMemberName, whyNoMember } from "./member-name";
import type { PreparedQueryScope } from "./scoped-index";
import {
  buildSymbolSearchSql,
  formatSymbolSearchSqlForDisplay,
  searchSymbols,
} from "./search-engine";
import { parseSearchQuery } from "./search-query-parser";
import type {
  ParsedSearchQuery,
  ParseSearchQueryResult,
} from "./search-query-parser";
import { findSymbolsByName } from "./show-engine";
import type { ShowResult, SymbolMatch } from "./show-engine";

export function resolveExactNameFromParsedQuery(
  parsed: ParsedSearchQuery,
): string | undefined {
  if (parsed.freeText.length > 0) return undefined;
  if (parsed.kind !== undefined) return undefined;
  if (parsed.path !== undefined) return undefined;
  if (parsed.inGlob !== undefined) return undefined;
  if (parsed.namePatterns.length !== 1) return undefined;
  const pattern = parsed.namePatterns[0]!;
  if (pattern.includes("%")) return undefined;
  return pattern;
}

const EXACT_NAME_LOOKUP_SQL = `SELECT name, kind, file_path, line_start, line_end, signature,
                      name_line, name_column_start, name_column_end, is_exported, parent_name,
                      visibility
               FROM symbols
               WHERE name = ?
               ORDER BY file_path ASC, line_start ASC`;

export function formatExactNameLookupSqlForDisplay(name: string): string {
  const escaped = name.replace(/'/g, "''");
  return EXACT_NAME_LOOKUP_SQL.replace("?", `'${escaped}'`).trim();
}

export type ShowLookupMode =
  | { ok: true; kind: "exact"; name: string; inPath: string | undefined }
  | { ok: true; kind: "query"; parsed: ParsedSearchQuery }
  | { ok: false; error: string };

export type ResolvedShowLookupMode = Extract<ShowLookupMode, { ok: true }>;

export function exactLookupScope(
  mode: ResolvedShowLookupMode,
): PreparedQueryScope | undefined {
  if (mode.kind !== "exact") return undefined;
  return {
    anchor: "symbol",
    params: { name: splitMemberName(mode.name)?.name ?? mode.name },
    sql: EXACT_NAME_LOOKUP_SQL,
    mentionsOnly: true,
  };
}

export interface ShowLookupArgs {
  name?: string | undefined;
  query?: string | undefined;
  kind?: string | undefined;
  in?: string | undefined;
}

export function validateShowLookupArgs(
  args: ShowLookupArgs,
): { ok: true } | { ok: false; error: string } {
  const hasName = args.name !== undefined && args.name.length > 0;
  const hasQuery = args.query !== undefined && args.query.length > 0;
  if (hasName && hasQuery) {
    return { ok: false, error: "pass either name or query, not both." };
  }
  if (!hasName && !hasQuery) {
    return { ok: false, error: "name or query is required." };
  }
  if (hasQuery && (args.kind !== undefined || args.in !== undefined)) {
    return {
      ok: false,
      error:
        "kind / in apply to exact-name lookup only; use kind: / path: / in: inside query.",
    };
  }
  return { ok: true };
}

export function formatShowSearchSqlForQuery(
  query: string,
  projectRoot: string,
): { ok: true; sql: string } | { ok: false; error: string } {
  const parsedQuery = parseAndNormalizeSearchQuery(query, projectRoot);
  if (!parsedQuery.ok) return parsedQuery;

  const exactName = resolveExactNameFromParsedQuery(parsedQuery.parsed);
  return {
    ok: true,
    sql:
      exactName === undefined
        ? formatSymbolSearchSqlForDisplay(
            buildSymbolSearchSql(parsedQuery.parsed),
          )
        : formatExactNameLookupSqlForDisplay(exactName),
  };
}

export function executeShowLookup(
  db: CodemapDatabase,
  mode: ResolvedShowLookupMode,
  exactKind?: string,
): SymbolMatch[] {
  if (mode.kind === "exact") {
    return findSymbolsByName(db, {
      name: mode.name,
      kind: exactKind,
      inPath: mode.inPath,
    });
  }

  const exactName = resolveExactNameFromParsedQuery(mode.parsed);
  return exactName === undefined
    ? searchSymbols(db, mode.parsed)
    : findSymbolsByName(db, { name: exactName });
}

export function noMatchNote(
  db: CodemapDatabase,
  mode: ResolvedShowLookupMode,
  matches: readonly SymbolMatch[],
): Pick<ShowResult, "note"> {
  const note =
    mode.kind === "exact" && matches.length === 0
      ? whyNoMember(db, mode.name)
      : undefined;
  return note === undefined ? {} : { note };
}

export function parseAndNormalizeSearchQuery(
  query: string,
  projectRoot: string,
): ParseSearchQueryResult {
  const result = parseSearchQuery(query);
  if (!result.ok) return result;
  const parsed: ParsedSearchQuery = {
    ...result.parsed,
    namePatterns: [...result.parsed.namePatterns],
    freeText: [...result.parsed.freeText],
  };
  if (parsed.path !== undefined) {
    parsed.path = toProjectPath(projectRoot, parsed.path);
  }
  if (parsed.inGlob !== undefined) {
    parsed.inGlob = normalizeSearchInGlob(projectRoot, parsed.inGlob);
  }
  return { ok: true, parsed };
}

export function normalizeSearchInGlob(
  projectRoot: string,
  glob: string,
): string {
  const metaIdx = glob.search(/[*?[]/);
  if (metaIdx === -1) {
    return toProjectPath(projectRoot, glob);
  }
  const prefix = glob.slice(0, metaIdx);
  const suffix = glob.slice(metaIdx);
  const prefixBody = prefix.replace(/\/+$/, "");
  if (prefixBody.length === 0) return glob;
  const rel = toProjectPath(projectRoot, prefixBody);
  const sep = prefix.endsWith("/") ? "/" : "";
  return `${rel}${sep}${suffix}`;
}

export function resolveShowLookupMode(
  args: ShowLookupArgs,
  root: string,
): ShowLookupMode {
  const validation = validateShowLookupArgs(args);
  if (!validation.ok) return validation;

  const hasQuery = args.query !== undefined && args.query.length > 0;
  if (hasQuery) {
    const parsed = parseAndNormalizeSearchQuery(args.query!, root);
    if (!parsed.ok) return parsed;
    return { ok: true, kind: "query", parsed: parsed.parsed };
  }
  const inPath =
    args.in !== undefined && args.in.length > 0
      ? toProjectPath(root, args.in)
      : undefined;
  return { ok: true, kind: "exact", name: args.name!, inPath };
}
