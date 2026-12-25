import { existsSync } from "node:fs";

import { includeNoMatchMessage, isDefaultInclude } from "../config";
import {
  closeDb,
  getMeta,
  META_CLONES_ENABLED_KEY,
  META_FTS5_ENABLED_KEY,
  openReadonlyDb,
} from "../db";
import type { CodemapDatabase } from "../db";
import { getChurnFilePath, getCodemapConfig } from "../runtime";
import type { QueryBindValue } from "./query-engine";
import { getQueryRecipeParams } from "./query-recipes";
import type { RecipeParam } from "./query-recipes";
import { sqlSources } from "./sql-sources";

export interface MissingData {
  message: string;
  isBlind: boolean;
}

export const EXPORT_RECIPES: ReadonlySet<string> = new Set([
  "find-export-sites",
  "public-api",
  "unimported-exports",
  "exported-functions-without-callers",
  "exports-by-coverage",
]);

const SOURCES: readonly {
  tables: readonly string[];
  isMissing: (db: CodemapDatabase) => boolean;
  message: string;
}[] = [
  {
    tables: ["clone_groups", "clone_instances", "clone_token_streams"],
    isMissing: (db) => getMeta(db, META_CLONES_ENABLED_KEY) !== "1",
    message:
      'Copied-code detection is off, so this answer says nothing about copies. Turn it on with "clones": { "enabled": true } in the Codemap config, then run `codemap`.',
  },
  {
    tables: ["source_fts"],
    isMissing: (db) => getMeta(db, META_FTS5_ENABLED_KEY) !== "1",
    message:
      'Full-text search is off, so this answer says nothing about the text of files. Turn it on with "fts5": true in the Codemap config, then run `codemap`.',
  },
  {
    tables: ["coverage"],
    isMissing: (db) => isEmpty(db, "coverage"),
    message:
      "No coverage data is loaded, so coverage is not measured in this answer (null or left out). Run the tests with coverage, then `codemap ingest-coverage <coverage-final.json|lcov.info>`.",
  },
  {
    tables: ["file_churn"],
    isMissing: (db) => isEmpty(db, "file_churn"),
    message:
      "The index has no Git history, so this answer says nothing about changes. Run Codemap in a Git repository, or load the history with `codemap ingest-churn <file>`.",
  },
];

const RULE_RECIPE = "rule-violations";

const RULE_KINDS = {
  boundary: {
    table: "boundary_rules",
    find: "SELECT 1 FROM boundary_rules WHERE action = 'deny' LIMIT 1",
    missing: "No boundaries are configured that forbid an import",
    option: '"boundaries"',
  },
  "banned-import": {
    table: "banned_import_rules",
    find: "SELECT 1 FROM banned_import_rules LIMIT 1",
    missing: "No banned-import rules are configured",
    option: '"rules"',
  },
  "banned-call": {
    table: "banned_call_rules",
    find: "SELECT 1 FROM banned_call_rules LIMIT 1",
    missing: "No banned-call rules are configured",
    option: '"rules"',
  },
} as const;

export function findMissingData(
  db: CodemapDatabase,
  {
    sql,
    recipeId,
    bindValues,
    params = getQueryRecipeParams(RULE_RECIPE),
  }: {
    sql: string;
    recipeId: string | undefined;
    bindValues: readonly QueryBindValue[];
    params?: readonly RecipeParam[] | undefined;
  },
): MissingData[] {
  const sources = sqlSources(sql);
  const tables = new Set(
    sources.filter(({ isOptional }) => !isOptional).map(({ table }) => table),
  );
  const reported =
    recipeId === undefined
      ? tables
      : new Set(sources.map(({ table }) => table));
  const missingChurnFile = missingChurnFilePath();
  const missing: MissingData[] = SOURCES.filter(
    (source) =>
      source.tables.some((table) => reported.has(table)) &&
      source.isMissing(db),
  ).map((source) => ({
    message:
      source.tables.includes("file_churn") && missingChurnFile !== null
        ? `The configured churn file ${missingChurnFile} does not exist, and the index has no churn rows, so this answer says nothing about changes. Run Codemap in a Git repository, or load the history with \`codemap ingest-churn <file>\`.`
        : source.message,
    isBlind: source.tables.some((table) => tables.has(table)),
  }));
  const rules = missingRules(
    db,
    tables,
    recipeId === RULE_RECIPE ? askedRuleKind(bindValues, params) : undefined,
  );
  if (rules !== undefined) missing.push({ message: rules, isBlind: true });
  const include = missingInclude(db);
  if (include !== undefined) missing.push(include);
  if (recipeId !== undefined && EXPORT_RECIPES.has(recipeId)) {
    const unreadable = findUnreadableExports(db);
    if (unreadable !== undefined) missing.push(unreadable);
  }
  return missing;
}

export interface CountedQuery {
  sql: string;
  recipeId?: string | null | undefined;
  bindValues?: readonly QueryBindValue[] | undefined;
}

export function isMeasured(
  db: CodemapDatabase,
  { sql, recipeId, bindValues }: CountedQuery,
): boolean {
  return findMissingData(db, {
    sql,
    recipeId: recipeId ?? undefined,
    bindValues: bindValues ?? [],
  }).every(({ isBlind }) => !isBlind);
}

export function readIsMeasured(query: CountedQuery): boolean {
  const db = openReadonlyDb();
  try {
    return isMeasured(db, query);
  } finally {
    closeDb(db, { readonly: true });
  }
}

function missingInclude(db: CodemapDatabase): MissingData | undefined {
  const config = getCodemapConfig();
  if (isDefaultInclude(config.include)) return undefined;
  if (db.query("SELECT 1 FROM files LIMIT 1").get() != null) return undefined;
  return {
    message: includeNoMatchMessage(config.include),
    isBlind: true,
  };
}

function missingChurnFilePath(): string | null {
  const churnFile = getChurnFilePath();
  return churnFile !== null && !existsSync(churnFile) ? churnFile : null;
}

function isEmpty(db: CodemapDatabase, table: "coverage" | "file_churn") {
  return db.query(`SELECT 1 FROM ${table} LIMIT 1`).get() == null;
}

function askedRuleKind(
  bindValues: readonly QueryBindValue[],
  params: readonly RecipeParam[] = [],
): string | undefined {
  const position = params.findIndex(({ name }) => name === "kind");
  const kind = bindValues[position];
  return typeof kind === "string" && kind !== "" ? kind : undefined;
}

function missingRules(
  db: CodemapDatabase,
  tables: ReadonlySet<string>,
  kind: string | undefined,
): string | undefined {
  if (kind !== undefined && !Object.hasOwn(RULE_KINDS, kind)) {
    return `"${kind}" is no kind of rule, so this answer is empty. The kinds are ${Object.keys(RULE_KINDS).join(", ")}.`;
  }
  const read = Object.entries(RULE_KINDS)
    .filter(
      ([name, { table }]) =>
        tables.has(table) && (kind === undefined || kind === name),
    )
    .map(([, rules]) => rules);
  const [first] = read;
  if (
    first === undefined ||
    read.some(({ find }) => db.query(find).get() != null)
  ) {
    return undefined;
  }
  const missing = read.length === 1 ? first.missing : "No rules are configured";
  const options = [...new Set(read.map(({ option }) => option))].join(" or ");
  return `${missing}, so this answer says nothing about the code. Add ${options} to the Codemap config; the next index run reads them.`;
}

const NAMED_FILES = 3;

function findUnreadableExports(db: CodemapDatabase): MissingData | undefined {
  const files = db
    .query<{ file_path: string }>(
      `SELECT r.file_path
       FROM "references" r JOIN bindings b ON b.reference_id = r.id
       WHERE r.name = 'exports' AND r.kind = 'value'
         AND b.resolution_kind IN ('global', 'unresolved')
       UNION
       SELECT r.file_path
       FROM "references" r
       JOIN "references" m
         ON m.name = 'module' AND m.file_path = r.file_path
           AND m.kind = 'value' AND m.line_start = r.line_start
           AND m.column_end = r.column_start - 1
       JOIN bindings b ON b.reference_id = m.id
       WHERE r.name = 'exports' AND r.kind = 'member'
         AND b.resolution_kind IN ('global', 'unresolved')
       ORDER BY 1`,
    )
    .all()
    .map(({ file_path }) => file_path)
    .filter((file) => !isToolConfig(file));
  if (files.length === 0) return undefined;
  const readable = db
    .query<{ file_path: string }>("SELECT DISTINCT file_path FROM exports")
    .all()
    .filter(({ file_path }) => !isToolConfig(file_path)).length;
  const named = files.slice(0, NAMED_FILES).join(", ");
  const others = files.length - NAMED_FILES;
  const rest = others > 0 ? ` and ${others} more` : "";
  return {
    message: `${files.length} ${files.length === 1 ? "file exports" : "files export"} with \`module.exports\` or \`exports.name\`, which Codemap can't read, so what they export is missing here: ${named}${rest}. \`codemap affected\` still follows their imports. To get their exports too, write them with ES \`export\`.`,
    isBlind: files.length > readable,
  };
}

function isToolConfig(file: string): boolean {
  return /(?:^|\/)(?:\.[^/]+|[^/]+\.config)\.[cm]?[jt]s$/.test(file);
}
