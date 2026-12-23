import { getMeta, META_CLONES_ENABLED_KEY, META_FTS5_ENABLED_KEY } from "../db";
import type { CodemapDatabase } from "../db";
import { sqlSources } from "./sql-sources";

/** Why the rows of a query can't be trusted to be all there is. */
export interface MissingData {
  message: string;
  /** Nothing can be concluded from the rows, so no gate may pass on them. */
  isBlind: boolean;
}

/** Recipes that read coverage, but give rows without it that look measured. */
const COVERAGE_RECIPES: ReadonlySet<string> = new Set([
  "high-complexity-untested",
  "worst-covered-exports",
]);

/** Recipes that answer from the exports of a file. */
export const EXPORT_RECIPES: ReadonlySet<string> = new Set([
  "barrel-chains",
  "barrel-files",
  "find-export-sites",
  "refactor-risk-ranking",
  "unimported-exports",
  "untested-and-dead",
  "unused-type-members",
  "worst-covered-exports",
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
      'Copied-code detection is off, so this answer says nothing about copies. Turn it on with "clones": { "enabled": true } in the Codemap config; the next index run fills it.',
  },
  {
    tables: ["source_fts"],
    isMissing: (db) => getMeta(db, META_FTS5_ENABLED_KEY) !== "1",
    message:
      'Full-text search is off, so this answer says nothing about the text of files. Turn it on with "fts5": true in the Codemap config; the next index run fills it.',
  },
  {
    tables: ["coverage"],
    isMissing: (db) => isEmpty(db, "coverage"),
    message:
      "No coverage data is loaded, so this answer can't tell tested code from untested code. Run the tests with coverage, then `codemap ingest-coverage <coverage-final.json|lcov.info>`.",
  },
  {
    tables: ["file_churn"],
    isMissing: (db) => isEmpty(db, "file_churn"),
    message:
      "The index has no Git history, so this answer says nothing about changes. Run Codemap in a Git repository, or load the history with `codemap ingest-churn <file>`.",
  },
];

/** Names the data that a query needs and the index doesn't have. */
export function findMissingData(
  db: CodemapDatabase,
  sql: string,
  recipeId: string | undefined,
): MissingData[] {
  const tables = new Set(
    sqlSources(sql)
      .filter(({ isOptional }) => !isOptional)
      .map(({ table }) => table),
  );
  if (recipeId !== undefined && COVERAGE_RECIPES.has(recipeId)) {
    tables.add("coverage");
  }
  const missing: MissingData[] = SOURCES.filter(
    (source) =>
      source.tables.some((table) => tables.has(table)) && source.isMissing(db),
  ).map(({ message }) => ({ message, isBlind: true }));
  if (recipeId !== undefined && EXPORT_RECIPES.has(recipeId)) {
    const unreadable = findUnreadableExports(db);
    if (unreadable !== undefined) missing.push(unreadable);
  }
  return missing;
}

function isEmpty(db: CodemapDatabase, table: "coverage" | "file_churn") {
  return db.query(`SELECT 1 FROM ${table} LIMIT 1`).get() == null;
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

/** `jest.config.js`, `.eslintrc.cjs`: a tool loads these, not the project. */
function isToolConfig(file: string): boolean {
  return /(?:^|\/)(?:\.[^/]+|[^/]+\.config)\.[cm]?[jt]s$/.test(file);
}
