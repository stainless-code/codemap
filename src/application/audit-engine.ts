import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

import { loadUserConfig, resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { clearRecordedData, getQueryBaseline } from "../db";
import type { CodemapDatabase } from "../db";
import { diffRows } from "../diff-rows";
import { createModuleResolver } from "../resolver";
import { getCodemapConfig } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import {
  isGitRepo,
  resolveSha,
  withWorktreeSnapshot,
  worktreeDatabasePath,
} from "./audit-cache";
import type { WorktreeError } from "./audit-cache";
import { findArchive, mirrorRemaps } from "./audit-mirrors";
import { getCurrentCommit } from "./index-engine";
import type { IndexContext } from "./index-engine";
import { computeIndexFingerprint } from "./index-fingerprint";
import { inspectForArchive } from "./index-inspection";
import type { IndexCheck } from "./index-inspection";
import { projectRow, rowKey } from "./row-identity";
import { runCodemapIndex } from "./run-index";

export interface AuditDelta {
  base: AuditBase;
  added: unknown[];
  removed: unknown[];
}

export type AuditBase = AuditBaseFromBaseline | AuditBaseFromRef;

export interface AuditBaseFromBaseline {
  source: "baseline";
  name: string;
  sha: string | null;
  indexed_at: number;
}

export interface AuditBaseFromRef {
  source: "ref";
  ref: string;
  sha: string;
  indexed_at: number;
}

export interface AuditHead {
  sha: string | null;
  indexed_at: number;
}

export interface AuditEnvelope {
  head: AuditHead;
  deltas: Record<string, AuditDelta>;
}

export interface AuditError {
  error: string;
}

export interface AuditDeltaSpec {
  key: string;
  sql: string;
  requiredColumns: string[];
  recipeIdHint: string;
}

const deprecatedTag = `doc_comment LIKE '%@deprecated%'
  AND (' ' || replace(replace(doc_comment, char(10), ' '), char(9), ' ') || ' ')
  GLOB '* @deprecated[^A-Za-z0-9_]*'`;

const deprecatedSql = `WITH tagged AS (
  SELECT
    s.name, s.kind, s.file_path, s.parent_name, s.scope_local_id, s.line_start,
    s.kind IN ('method', 'property', 'getter', 'setter')
      OR EXISTS (
        SELECT 1 FROM symbols n
        WHERE n.file_path = s.file_path AND n.kind = 'namespace' AND n.name = s.parent_name
      ) AS is_member
  FROM symbols s
  WHERE ${deprecatedTag} AND s.kind NOT IN ('param', 'type-param')
)
SELECT name, kind, file_path FROM tagged t
WHERE NOT is_member AND NOT EXISTS (
  SELECT 1 FROM tagged first
  WHERE first.file_path = t.file_path AND first.name = t.name
    AND first.scope_local_id = t.scope_local_id AND first.kind = t.kind
    AND first.line_start < t.line_start
)
UNION ALL
SELECT CASE WHEN parent_name IS NULL THEN name ELSE parent_name || '.' || name END, kind, file_path
FROM tagged WHERE is_member
UNION ALL
SELECT symbol_name || '.' || name, 'member', file_path FROM type_members WHERE ${deprecatedTag}
  AND NOT EXISTS (
    SELECT 1 FROM symbols s
    WHERE s.name = type_members.name AND s.file_path = type_members.file_path
      AND s.line_start = type_members.line_start
      AND s.parent_name = type_members.symbol_name
  )
ORDER BY file_path, name`;

/** Removing one is harder (consumer config breaks); defer-by-default. */
export const V1_DELTAS: readonly AuditDeltaSpec[] = [
  {
    key: "files",
    sql: "SELECT path FROM files ORDER BY path",
    requiredColumns: ["path"],
    recipeIdHint:
      'a query that returns `path` (e.g. `"SELECT path FROM files"`)',
  },
  {
    key: "dependencies",
    sql: "SELECT from_path, to_path FROM dependencies ORDER BY from_path, to_path",
    requiredColumns: ["from_path", "to_path"],
    recipeIdHint:
      'a query that returns `from_path` and `to_path` (e.g. `"SELECT from_path, to_path FROM dependencies"`)',
  },
  {
    key: "deprecated",
    sql: deprecatedSql,
    requiredColumns: ["name", "kind", "file_path"],
    recipeIdHint:
      "the `deprecated-symbols` recipe (`--recipe deprecated-symbols`)",
  },
] as const;

export function findingKey(row: unknown, spec: AuditDeltaSpec): string {
  return rowKey(row, spec.requiredColumns);
}

export type AuditAttribution = "introduced" | "inherited";

export function buildFindingKeySet(
  rows: unknown[],
  spec: AuditDeltaSpec,
): Set<string> {
  const set = new Set<string>();
  for (const row of rows) {
    set.add(findingKey(row, spec));
  }
  return set;
}

export function tagAddedWithAttribution(
  added: unknown[],
  baseKeySet: Set<string>,
  spec: AuditDeltaSpec,
): Array<Record<string, unknown> & { attribution: AuditAttribution }> {
  return added.map((row) => {
    const projected = projectRow(row, spec.requiredColumns) as Record<
      string,
      unknown
    >;
    const key = findingKey(row, spec);
    return {
      ...projected,
      attribution: baseKeySet.has(key) ? "inherited" : "introduced",
    };
  });
}

export function summarizeAttributedDelta(delta: AuditDelta): {
  base: AuditDelta["base"];
  added: number;
  removed: number;
  added_introduced?: number;
  added_inherited?: number;
} {
  const removed = delta.removed.length;
  const added = delta.added.length;
  const base = delta.base;
  if (base.source !== "ref") {
    return { base, added, removed };
  }
  let introduced = 0;
  let inherited = 0;
  for (const row of delta.added) {
    if (typeof row === "object" && row !== null && "attribution" in row) {
      const a = (row as { attribution?: string }).attribution;
      if (a === "introduced") introduced++;
      else if (a === "inherited") inherited++;
    }
  }
  return {
    base,
    added,
    removed,
    added_introduced: introduced,
    added_inherited: inherited,
  };
}

export function collapseAuditEnvelopeForSummary(envelope: AuditEnvelope): {
  head: AuditHead;
  deltas: Record<string, ReturnType<typeof summarizeAttributedDelta>>;
} {
  const deltas: Record<
    string,
    ReturnType<typeof summarizeAttributedDelta>
  > = {};
  for (const [key, delta] of Object.entries(envelope.deltas)) {
    deltas[key] = summarizeAttributedDelta(delta);
  }
  return { head: envelope.head, deltas };
}

export type AuditBaselineMap = Partial<Record<string, string>>;

export function resolveAuditBaselines(opts: {
  db: CodemapDatabase;
  baselinePrefix: string | undefined;
  perDelta: Record<string, string>;
}): AuditBaselineMap {
  const map: AuditBaselineMap = {};
  for (const spec of V1_DELTAS) {
    if (opts.baselinePrefix !== undefined) {
      const candidate = `${opts.baselinePrefix}-${spec.key}`;
      if (getQueryBaseline(opts.db, candidate) !== undefined) {
        map[spec.key] = candidate;
      }
    }
  }
  for (const [key, name] of Object.entries(opts.perDelta)) {
    map[key] = name;
  }
  return map;
}

export function runAudit(opts: {
  db: CodemapDatabase;
  baselines: AuditBaselineMap;
}): AuditEnvelope | AuditError {
  const requested = Object.keys(opts.baselines);
  if (requested.length === 0) {
    return {
      error:
        "codemap audit: no delta baselines provided. Pass --baseline <prefix> (auto-resolves <prefix>-files / <prefix>-dependencies / <prefix>-deprecated) or --<delta>-baseline <name> per delta.",
    };
  }

  const deltas: Record<string, AuditDelta> = {};
  for (const spec of V1_DELTAS) {
    const baselineName = opts.baselines[spec.key];
    if (baselineName === undefined) continue;

    const baseline = getQueryBaseline(opts.db, baselineName);
    if (baseline === undefined) {
      return {
        error: `codemap audit: no baseline named "${baselineName}" (requested for delta "${spec.key}"). Use \`codemap query --baselines\` to list saved baselines.`,
      };
    }

    let baselineRows: unknown[];
    try {
      const parsed = JSON.parse(baseline.rows_json) as unknown;
      if (!Array.isArray(parsed)) {
        return {
          error: `codemap audit: baseline "${baseline.name}" (delta "${spec.key}") has invalid rows_json (expected JSON array, got ${parsed === null ? "null" : typeof parsed}) — drop and re-save.`,
        };
      }
      baselineRows = parsed;
    } catch {
      return {
        error: `codemap audit: baseline "${baseline.name}" (delta "${spec.key}") has corrupt rows_json — drop and re-save.`,
      };
    }

    const diff = computeDelta(opts.db, baseline.name, baselineRows, spec);
    if ("error" in diff) return diff;

    deltas[spec.key] = {
      base: {
        source: "baseline",
        name: baseline.name,
        sha: baseline.git_ref,
        indexed_at: baseline.created_at,
      },
      ...diff,
    };
  }

  return {
    head: {
      sha: tryGetGitRef(),
      indexed_at: Date.now(),
    },
    deltas,
  };
}

export function computeDelta(
  db: CodemapDatabase,
  baselineName: string,
  baselineRows: unknown[],
  spec: AuditDeltaSpec,
): { added: unknown[]; removed: unknown[] } | AuditError {
  if (baselineRows.length > 0) {
    const sample = baselineRows[0];
    if (typeof sample !== "object" || sample === null) {
      return {
        error: `codemap audit: baseline "${baselineName}" rows are not objects; delta "${spec.key}" needs columns [${spec.requiredColumns.join(", ")}]. Re-save with: codemap query --save-baseline=${baselineName} ${spec.recipeIdHint}`,
      };
    }
    const got = Object.keys(sample as object);
    const missing = spec.requiredColumns.filter((c) => !got.includes(c));
    if (missing.length > 0) {
      return {
        error: `codemap audit: baseline "${baselineName}" is missing required columns for delta "${spec.key}": got [${got.join(", ")}], need [${spec.requiredColumns.join(", ")}]. Re-save with: codemap query --save-baseline=${baselineName} ${spec.recipeIdHint}`,
      };
    }
  }

  const projectedBaseline = baselineRows.map((row) =>
    projectRow(row, spec.requiredColumns),
  );
  const currentRows = db.query(spec.sql).all() as unknown[];
  const projectedCurrent = currentRows.map((row) =>
    projectRow(row, spec.requiredColumns),
  );

  return diffRows(projectedBaseline, projectedCurrent);
}

function tryGetGitRef(): string | null {
  try {
    const sha = getCurrentCommit();
    return sha || null;
  } catch {
    return null;
  }
}

/**
 * `commit` is the resolved sha; production passes it through so the cache DB's
 * `meta.last_indexed_commit` is stamped without shelling out to
 * `git rev-parse HEAD` in the (`.git`-less) cache dir.
 */
export type ReindexFn = (
  worktreePath: string,
  commit?: string,
) => Promise<void>;

export function makeWorktreeReindex(userConfig?: CodemapUserConfig): ReindexFn {
  return async (worktreePath, commit) => {
    const config = resolveCodemapConfig(
      worktreePath,
      userConfig ?? (await loadUserConfig(worktreePath)),
    );
    const { root } = getCodemapConfig();
    const archive = findArchive(root, config.root);
    const context: IndexContext = {
      config,
      resolver: createModuleResolver(config.root, config.tsconfigPath, {
        remapPrefixes: mirrorRemaps(root, archive),
      }),
      archive,
    };
    const databasePath = worktreeDatabasePath(worktreePath);
    for (const end of ["", "-wal", "-shm"]) {
      rmSync(`${databasePath}${end}`, { force: true });
    }
    const check = copyProjectIndex(databasePath, context);
    const db = openCodemapDatabase(databasePath);
    try {
      if (check.mode !== "full") clearRecordedData(db);
      await runCodemapIndex(db, { ...check, quiet: true, commit }, context);
    } finally {
      db.close();
    }
  };
}

function copyProjectIndex(copyPath: string, context: IndexContext): IndexCheck {
  const { databasePath } = getCodemapConfig();
  if (!existsSync(databasePath)) return { mode: "full" };
  const db = openCodemapDatabase(databasePath, true);
  const readVersion = () =>
    db.query<{ data_version: number }>("PRAGMA data_version").get()!
      .data_version;
  try {
    const version = readVersion();
    const check = inspectForArchive(db, context);
    if (check.mode === "full") return check;
    mkdirSync(dirname(copyPath), { recursive: true });
    db.run("VACUUM INTO ?", [copyPath]);
    return readVersion() === version ? check : { mode: check.mode };
  } finally {
    db.close();
  }
}

export function withBaseIndex<T>(
  { sha, userConfig }: { sha: string; userConfig: CodemapUserConfig },
  read: (
    db: CodemapDatabase,
    root: string,
    databasePath: string,
  ) => T | Promise<T>,
): Promise<T | WorktreeError> {
  const indexed = getCodemapConfig();
  return withWorktreeSnapshot(
    {
      projectRoot: indexed.root,
      sha,
      settings: JSON.stringify([
        computeIndexFingerprint(indexed, sha, {
          fingerprint: "",
          installed: "",
          tsconfigFiles: [],
        }),
        indexed.clones,
      ]),
      reindex: makeWorktreeReindex(userConfig),
    },
    async (entry) => {
      const db = openCodemapDatabase(entry.dbPath);
      try {
        db.run("PRAGMA query_only = 1");
        return await read(db, entry.worktreePath, entry.dbPath);
      } finally {
        db.close();
      }
    },
  );
}

export interface RunAuditFromRefOpts {
  db: CodemapDatabase;
  ref: string;
  perDeltaOverrides?: AuditBaselineMap;
  projectRoot: string;
  reindex: ReindexFn;
}

export async function runAuditFromRef(
  opts: RunAuditFromRefOpts,
): Promise<AuditEnvelope | AuditError> {
  if (!isGitRepo(opts.projectRoot)) {
    return { error: "codemap audit: --base requires a git repository." };
  }

  const resolved = resolveSha(opts.ref, opts.projectRoot);
  if ("error" in resolved) return { error: resolved.error };
  const sha = resolved.sha;

  const result = await withWorktreeSnapshot(
    { projectRoot: opts.projectRoot, sha, reindex: opts.reindex },
    (entry): AuditEnvelope | AuditError => {
      const baseDb = openCodemapDatabase(entry.dbPath);
      try {
        const deltas: Record<string, AuditDelta> = {};
        const overrides = opts.perDeltaOverrides ?? {};
        for (const spec of V1_DELTAS) {
          const overrideName = overrides[spec.key];
          if (overrideName !== undefined) {
            const baselineDelta = computeDeltaFromBaseline(
              opts.db,
              overrideName,
              spec,
            );
            if ("error" in baselineDelta) return baselineDelta;
            deltas[spec.key] = baselineDelta;
            continue;
          }

          const baseRows = baseDb.query(spec.sql).all() as unknown[];
          const projectedBase = baseRows.map((row) =>
            projectRow(row, spec.requiredColumns),
          );
          const headRows = opts.db.query(spec.sql).all() as unknown[];
          const projectedHead = headRows.map((row) =>
            projectRow(row, spec.requiredColumns),
          );
          const diff = diffRows(projectedBase, projectedHead);
          const baseKeySet = buildFindingKeySet(projectedBase, spec);

          deltas[spec.key] = {
            base: {
              source: "ref",
              ref: opts.ref,
              sha,
              indexed_at: entry.indexedAt,
            },
            added: tagAddedWithAttribution(diff.added, baseKeySet, spec),
            removed: diff.removed,
          };
        }

        return {
          head: {
            sha: tryGetGitRef(),
            indexed_at: Date.now(),
          },
          deltas,
        };
      } finally {
        baseDb.close();
      }
    },
  );
  return "error" in result ? { error: result.error } : result;
}

function computeDeltaFromBaseline(
  db: CodemapDatabase,
  baselineName: string,
  spec: AuditDeltaSpec,
): AuditDelta | AuditError {
  const baseline = getQueryBaseline(db, baselineName);
  if (baseline === undefined) {
    return {
      error: `codemap audit: no baseline named "${baselineName}" (requested for delta "${spec.key}"). Use \`codemap query --baselines\` to list saved baselines.`,
    };
  }
  let baselineRows: unknown[];
  try {
    const parsed = JSON.parse(baseline.rows_json) as unknown;
    if (!Array.isArray(parsed)) {
      return {
        error: `codemap audit: baseline "${baseline.name}" (delta "${spec.key}") has invalid rows_json — drop and re-save.`,
      };
    }
    baselineRows = parsed;
  } catch {
    return {
      error: `codemap audit: baseline "${baseline.name}" (delta "${spec.key}") has corrupt rows_json — drop and re-save.`,
    };
  }
  const diff = computeDelta(db, baseline.name, baselineRows, spec);
  if ("error" in diff) return diff;
  return {
    base: {
      source: "baseline",
      name: baseline.name,
      sha: baseline.git_ref,
      indexed_at: baseline.created_at,
    },
    ...diff,
  };
}
