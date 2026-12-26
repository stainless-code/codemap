import { existsSync } from "node:fs";

import { includeNoMatchMessage, isDefaultInclude } from "../config";
import { getMeta, META_CLONES_ENABLED_KEY, META_FTS5_ENABLED_KEY } from "../db";
import type { CodemapDatabase } from "../db";
import { getChurnFilePath, getCodemapConfig } from "../runtime";
import { hasNoFileLists } from "./churn-ingest";
import type { QueryBindValue } from "./query-engine";
import { getQueryRecipeParams } from "./query-recipes";
import type { RecipeParam } from "./query-recipes";
import { sqlSources, sqlTokens } from "./sql-sources";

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
  message: string | ((db: CodemapDatabase) => string);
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
    message: noHistoryMessage,
  },
  {
    tables: ["declared_packages", "package_mentions"],
    isMissing: (db) => findManifests(db).readable === 0,
    message:
      "No package.json is indexed that Codemap can read, so this answer says nothing about declared packages.",
  },
];

const CURRENT_CODE_ONLY_TABLES: ReadonlySet<string> = new Set([
  "coverage",
  "file_churn",
]);

export function whyNoBase(sql: string): string | undefined {
  const source = sqlSources(sql).find(
    ({ table, isOptional }) =>
      !isOptional && CURRENT_CODE_ONLY_TABLES.has(table),
  );
  return source === undefined
    ? undefined
    : `it reads ${source.table}, which Codemap has for the current code only`;
}

const COMPLETE_CLONE =
  "complete the clone with `git config --unset remote.origin.partialclonefilter` and `git fetch --refetch`, then run `codemap --full`";

export const NO_FILE_LISTS = `This clone lacks the file lists of old commits, so Codemap didn't read the Git history and this answer says nothing about changes. To read it, ${COMPLETE_CLONE}. Or load the history with \`codemap ingest-churn <file>\`.`;

const NO_CHANGED_LINES = `This clone lacks the contents of old files, so added and removed lines are not measured in this answer (null). Commit counts and dates are complete. To measure the lines, ${COMPLETE_CLONE}.`;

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
    params,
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
  const missing: MissingData[] = SOURCES.filter(
    (source) =>
      source.tables.some((table) => reported.has(table)) &&
      source.isMissing(db),
  ).map((source) => ({
    message:
      typeof source.message === "string" ? source.message : source.message(db),
    isBlind: source.tables.some((table) => tables.has(table)),
  }));
  const lines = reported.has("file_churn") ? changedLinesIn(sql) : undefined;
  if (lines !== undefined && hasUnmeasuredLines(db)) {
    missing.push({
      message: NO_CHANGED_LINES,
      isBlind: lines === "used" && tables.has("file_churn"),
    });
  }
  const rules = missingRules(
    db,
    tables,
    recipeId === RULE_RECIPE
      ? askedRuleKind(bindValues, params ?? getQueryRecipeParams(RULE_RECIPE))
      : undefined,
  );
  if (rules !== undefined) missing.push({ message: rules, isBlind: true });
  if (reported.has("framework_entry_files")) {
    const unmatched = findUnmatchedEntryFiles(db);
    if (unmatched !== undefined) {
      missing.push({ message: unmatched, isBlind: false });
    }
  }
  if (reported.has("declared_packages")) {
    const { readable, broken } = findManifests(db);
    if (readable > 0 && broken.length > 0) {
      missing.push({
        message: `Codemap can't read ${nameFiles(broken)}, so the packages declared there are missing in this answer. Fix the JSON.`,
        isBlind: false,
      });
    }
  }
  if (reported.has("package_mentions")) {
    const uninstalled = uninstalledPackagesMessage(db);
    if (uninstalled !== undefined) {
      missing.push({ message: uninstalled, isBlind: false });
    }
  }
  const include = missingInclude(db);
  if (include !== undefined) missing.push(include);
  if (recipeId !== undefined && EXPORT_RECIPES.has(recipeId)) {
    const unreadable = findUnreadableExports(db);
    if (unreadable !== undefined) missing.push(unreadable);
  }
  return missing;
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

function findManifests(db: CodemapDatabase): {
  readable: number;
  broken: string[];
} {
  const manifests = db
    .query<{ path: string; is_readable: number }>(
      `SELECT path, path IN (SELECT declared_in FROM package_entries) AS is_readable
       FROM files
       WHERE path = 'package.json' OR path GLOB '*/package.json'
       ORDER BY path`,
    )
    .all();
  const broken = manifests.filter(({ is_readable }) => is_readable === 0);
  return {
    readable: manifests.length - broken.length,
    broken: broken.map(({ path }) => path),
  };
}

function uninstalledPackagesMessage(db: CodemapDatabase): string | undefined {
  const { missing, declared } = db
    .query<{ missing: number | null; declared: number }>(
      `SELECT COUNT(*) AS declared, SUM(is_missing) AS missing
       FROM (SELECT MAX(commands IS NULL) AS is_missing FROM declared_packages GROUP BY declared_in, package)`,
    )
    .get()!;
  if (missing === null || missing === 0) return undefined;
  return `${missing.toLocaleString("en-US")} of ${declared.toLocaleString("en-US")} declared packages aren't installed, so their commands aren't known. A script that runs such a command is not counted as a use, unless the command has the name of the package. Install them, then ask again.`;
}

function findUnmatchedEntryFiles(db: CodemapDatabase): string | undefined {
  const globs = db
    .query<{ glob: string }>(
      `SELECT glob FROM entry_file_globs g
       WHERE NOT EXISTS (SELECT 1 FROM files f WHERE f.path GLOB g.glob)
       ORDER BY glob`,
    )
    .all()
    .map(({ glob }) => `"${glob}"`);
  if (globs.length === 0) return undefined;
  const isOne = globs.length === 1;
  return `The "entryFiles" ${isOne ? "pattern" : "patterns"} ${globs.join(", ")} ${isOne ? "matches" : "match"} no indexed file. Fix or remove ${isOne ? "it" : "them"} in the Codemap config.`;
}

function noHistoryMessage(db: CodemapDatabase): string {
  const churnFile = getChurnFilePath();
  if (churnFile !== null && !existsSync(churnFile)) {
    return `The configured churn file ${churnFile} does not exist, and the index has no churn rows, so this answer says nothing about changes. Run Codemap in a Git repository, or load the history with \`codemap ingest-churn <file>\`.`;
  }
  return hasNoFileLists(db)
    ? NO_FILE_LISTS
    : "The index has no Git history, so this answer says nothing about changes. Run Codemap in a Git repository, or load the history with `codemap ingest-churn <file>`.";
}

function hasUnmeasuredLines(db: CodemapDatabase): boolean {
  const row = db
    .query(
      "SELECT 1 FROM file_churn WHERE source = 'git' AND lines_added IS NULL LIMIT 1",
    )
    .get();
  return row != null;
}

function changedLinesIn(sql: string): "used" | "shown" | undefined {
  const text = sqlTokens(sql).join(" ");
  if (/\blines_(?:added|removed)\b/i.test(text)) return "used";
  const showsAll = text
    .split(/\bSELECT /i)
    .some((select) =>
      /(?:^|[.,] |\b(?:DISTINCT|ALL) )\* .*\bfile_churn\b/is.test(select),
    );
  return showsAll ? "shown" : undefined;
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
  return {
    message: `${files.length} ${files.length === 1 ? "file exports" : "files export"} with \`module.exports\` or \`exports.name\`, which Codemap can't read, so what they export is missing here: ${nameFiles(files)}. \`codemap affected\` still follows their imports. To get their exports too, write them with ES \`export\`.`,
    isBlind: files.length > readable,
  };
}

function nameFiles(files: readonly string[]): string {
  const named = files.slice(0, NAMED_FILES).join(", ");
  const others = files.length - NAMED_FILES;
  return others > 0 ? `${named} and ${others} more` : named;
}

function isToolConfig(file: string): boolean {
  return /(?:^|\/)(?:\.[^/]+|[^/]+\.config)\.[cm]?[jt]s$/.test(file);
}
