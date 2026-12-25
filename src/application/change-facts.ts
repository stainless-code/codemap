import type { CodemapDatabase } from "../db";
import { readFilesChangedToWorkingTree } from "../git-changed";
import type { ChangedFile } from "../git-changed";
import { isInFolder } from "../own-packages";
import { toProjectPath } from "../repo-paths";
import { getStateDir } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { resolveMergeBase, withWorktreeSnapshot } from "./audit-cache";
import type { PopulatedCacheEntry } from "./audit-cache";
import { makeWorktreeReindex } from "./audit-engine";
import { compareDeclarations } from "./change-declarations";
import type { Declaration, DeclarationChange } from "./change-declarations";
import {
  comparePackageNames,
  ENTRY_NAME_SQL,
  findNewImportCycles,
  findRemovedExportsInUse,
} from "./change-exports";
import type {
  ImportCycle,
  PackageNames,
  RemovedExport,
} from "./change-exports";
import {
  compareText,
  findFilesWithoutChange,
  sortChangedFiles,
} from "./change-files";
import { findCallsOnUnknownClass, readUses } from "./change-uses";
import type { CallPlace, Uses } from "./change-uses";
import { createNearestTest } from "./nearest-test";
import type { NearestTest } from "./nearest-test";
import { readSnapshot } from "./read-snapshot";
import { readFunctionPositions } from "./recipe-measure";
import { createExternalImportCheck } from "./resolution-coverage";

export const DEFAULT_CHANGE_LIMIT = 30;

const TYPE_KINDS: ReadonlySet<string> = new Set([
  "interface",
  "namespace",
  "type",
]);

export interface Measured {
  base: number | null;
  now: number | null;
  position_pct: number | null;
}

export interface DeclarationFacts {
  change: DeclarationChange["change"];
  name: string;
  kind: string;
  file_path: string;
  line_start: number;
  kind_before: string | null;
  moved_from: string | null;
  signature_changed: boolean;
  export: "added" | "kept" | "none" | "removed";
  package_entries: string[];
  lines: Measured;
  cognitive_complexity: Measured & {
    base_function: string | null;
    now_function: string | null;
  };
  used_in: Uses;
  possible_calls: { count: number; first: CallPlace[] };
  nearest_test?: NearestTest | null;
  coverage_pct: number | null;
}

export interface ChangeFacts {
  base: { ref: string; commit: string };
  files: {
    changed: number;
    compared: number;
    tests: number;
    without_changed_declarations: string[];
  };
  declarations: Record<DeclarationChange["change"], number> & {
    only_comments: number;
  };
  package_names: PackageNames[];
  removed_exports_in_use: RemovedExport[];
  import_cycles: ImportCycle[];
  list: DeclarationFacts[];
  left_out: number;
  removed_without_use_outside: { name: string; file_path: string }[];
  unknown: {
    without_code: { extension: string; files: number }[];
    not_indexed: string[];
    not_parsed: string[];
    not_in_base_index: string[];
    outside_project: number;
    unresolved_imports: { file_path: string; source: string }[];
    is_coverage_measured: boolean;
  };
}

export interface ChangeFactsOptions {
  base: string;
  limit: number;
  root: string;
}

export async function withChangeFacts<T>(
  { base, limit, root }: ChangeFactsOptions,
  answer: (read: (db: CodemapDatabase) => ChangeFacts) => Promise<T>,
): Promise<T> {
  const commit = resolveMergeBase(base, root);
  if ("error" in commit) throw changeFactsError(commit.error);
  const result = await withWorktreeSnapshot(
    {
      projectRoot: root,
      sha: commit.sha,
      reindex: makeWorktreeReindex({
        pinDatabaseToCache: true,
        headRoot: root,
      }),
    },
    async (entry) => ({
      answered: await answer((db) =>
        readChangeFacts(db, entry, { base, limit, root }),
      ),
    }),
  );
  if ("error" in result) throw changeFactsError(result.error);
  return result.answered;
}

const changeFactsError = (message: string): Error =>
  new Error(message.replace(/^codemap audit: /, "codemap: "));

function readChangeFacts(
  db: CodemapDatabase,
  entry: PopulatedCacheEntry,
  opts: ChangeFactsOptions,
): ChangeFacts {
  const baseDb = openCodemapDatabase(entry.dbPath, true);
  try {
    return readSnapshot(db, () => describeChange(db, baseDb, entry, opts));
  } finally {
    baseDb.close();
  }
}

function describeChange(
  db: CodemapDatabase,
  baseDb: CodemapDatabase,
  entry: PopulatedCacheEntry,
  { base, limit, root }: ChangeFactsOptions,
): ChangeFacts {
  const { files: all, outside_project } = readFilesChangedToWorkingTree(
    entry.sha,
    root,
  );
  const stateDir = toProjectPath(root, getStateDir());
  const files = all.filter(
    ({ before, after }) => !isInFolder(stateDir, (after ?? before)!),
  );
  const changedPaths = new Set(
    files.flatMap(({ before, after }) => [before ?? [], after ?? []].flat()),
  );
  const { compared, tests, ...unread } = sortChangedFiles(db, baseDb, files);
  const { changes, only_comments } = compareDeclarations(
    { db: baseDb, root: entry.worktreePath },
    { db, root },
    compared,
  );
  const ranked = rankChanges(db, baseDb, changes, changedPaths);
  const isSettled = ({ change, uses }: RankedChange): boolean =>
    change === "removed" && uses.files_outside_change === 0;
  const worthListing = ranked.filter((change) => !isSettled(change));
  const listed = limit < 0 ? worthListing : worthListing.slice(0, limit);
  const count = (kind: DeclarationChange["change"]): number =>
    changes.filter(({ change }) => change === kind).length;

  return {
    base: { ref: base, commit: entry.sha },
    files: {
      changed: files.length,
      compared: compared.length,
      tests,
      without_changed_declarations: findFilesWithoutChange(compared, changes),
    },
    declarations: {
      changed: count("changed"),
      added: count("added"),
      removed: count("removed"),
      moved: count("moved"),
      only_comments,
    },
    package_names: comparePackageNames(baseDb, db),
    removed_exports_in_use: findRemovedExportsInUse(baseDb, db, changedPaths),
    import_cycles: findNewImportCycles(baseDb, db, compared),
    list: describeListed(db, root, listed),
    left_out: worthListing.length - listed.length,
    removed_without_use_outside: ranked
      .filter(isSettled)
      .map(({ declaration: { name, file_path } }) => ({ name, file_path })),
    unknown: {
      ...unread,
      outside_project,
      unresolved_imports: readUnresolvedImports(db, root, compared),
      is_coverage_measured: isCoverageMeasured(db),
    },
  };
}

interface RankedChange extends DeclarationChange {
  declaration: Declaration;
  uses: Uses;
}

function rankChanges(
  db: CodemapDatabase,
  baseDb: CodemapDatabase,
  changes: readonly DeclarationChange[],
  changedPaths: ReadonlySet<string>,
): RankedChange[] {
  const ranked = changes.map((change) => ({
    ...change,
    declaration: (change.after ?? change.before)!,
  }));
  const [gone, present] = [true, false].map((isGone) =>
    ranked
      .filter(({ change }) => (change === "removed") === isGone)
      .map(({ declaration }) => declaration),
  ) as [Declaration[], Declaration[]];
  const uses = new Map([
    ...readUses(baseDb, gone, changedPaths),
    ...readUses(db, present, changedPaths),
  ]);
  return ranked
    .map((change) => ({ ...change, uses: uses.get(change.declaration)! }))
    .sort(byUsesThenSize);
}

function byUsesThenSize(a: RankedChange, b: RankedChange): number {
  const grown = ({ before, after }: RankedChange): number =>
    Math.abs((after?.lines ?? 0) - (before?.lines ?? 0));
  return (
    b.uses.files_outside_change - a.uses.files_outside_change ||
    grown(b) - grown(a) ||
    compareText(a.declaration.file_path, b.declaration.file_path) ||
    a.declaration.line_start - b.declaration.line_start ||
    compareText(a.declaration.name, b.declaration.name)
  );
}

function readUnresolvedImports(
  db: CodemapDatabase,
  root: string,
  files: readonly ChangedFile[],
): { file_path: string; source: string }[] {
  const isExternal = createExternalImportCheck({ root });
  return db
    .query<{ file_path: string; source: string; resolved_path: null }>(
      `SELECT DISTINCT i.file_path, i.source, i.resolved_path
       FROM json_each(?) wanted CROSS JOIN imports i ON i.file_path = wanted.value
       WHERE i.resolved_path IS NULL
       ORDER BY i.file_path, i.source`,
    )
    .all(JSON.stringify(files.flatMap(({ after }) => after ?? [])))
    .filter((row) => !isExternal(row))
    .map(({ file_path, source }) => ({ file_path, source }));
}

const isCoverageMeasured = (db: CodemapDatabase): boolean =>
  db.query("SELECT 1 FROM coverage LIMIT 1").get() != null;

function describeListed(
  db: CodemapDatabase,
  root: string,
  listed: readonly RankedChange[],
): DeclarationFacts[] {
  const positionOf = readFunctionPositions(db);
  const nearestTest = createNearestTest(db, root);
  const possibleCalls = findCallsOnUnknownClass(
    db,
    listed.flatMap(({ after }) =>
      after?.is_member === true ? memberName(after) : [],
    ),
  );
  const { coverageOf, entriesOf } = readContext(db, listed);

  return listed.map(({ change, before, after, declaration, uses, ...rest }) => {
    const possible =
      after?.is_member === true
        ? (possibleCalls.get(memberName(after)) ?? [])
        : [];
    const needsNearestTest =
      after !== undefined &&
      uses.test_files.length === 0 &&
      !TYPE_KINDS.has(after.kind);
    return {
      change,
      name: declaration.name,
      kind: declaration.kind,
      file_path: declaration.file_path,
      line_start: declaration.line_start,
      kind_before: before?.kind ?? null,
      moved_from: rest.moved_from,
      signature_changed: rest.signature_changed,
      export: describeExport(before, after),
      package_entries: after === undefined ? [] : entriesOf(after),
      lines: {
        base: before?.lines ?? null,
        now: after?.lines ?? null,
        position_pct:
          after?.is_function === true ? positionOf("lines", after.lines) : null,
      },
      cognitive_complexity: {
        base: before?.most_complex?.cognitive_complexity ?? null,
        now: after?.most_complex?.cognitive_complexity ?? null,
        position_pct: positionOf(
          "cognitive_complexity",
          after?.most_complex?.cognitive_complexity ?? null,
        ),
        base_function: before?.most_complex?.name ?? null,
        now_function: after?.most_complex?.name ?? null,
      },
      used_in: uses,
      possible_calls: {
        count: possible.length,
        first: possible
          .slice(0, 3)
          .map(({ file_path, line_start }) => ({ file_path, line_start })),
      },
      ...(needsNearestTest && { nearest_test: nearestTest(after.file_path) }),
      coverage_pct: after === undefined ? null : coverageOf(after),
    };
  });
}

const memberName = ({ name }: Declaration): string =>
  name.slice(name.lastIndexOf(".") + 1);

function describeExport(
  before: Declaration | undefined,
  after: Declaration | undefined,
): DeclarationFacts["export"] {
  const was = before?.is_exported === true;
  const is = after?.is_exported === true;
  if (was && is) return "kept";
  if (is) return "added";
  return was ? "removed" : "none";
}

function readContext(db: CodemapDatabase, listed: readonly RankedChange[]) {
  const ids = JSON.stringify(
    listed.flatMap(({ after }) => (after === undefined ? [] : after.ids)),
  );
  const coverage = new Map(
    db
      .query<{ id: number; coverage_pct: number | null }>(
        `SELECT s.id, c.coverage_pct
         FROM json_each(?) wanted
         CROSS JOIN symbols s ON s.id = wanted.value
         CROSS JOIN coverage c ON c.file_path = s.file_path
           AND c.name = s.name AND c.line_start = s.line_start`,
      )
      .all(ids)
      .map((row) => [row.id, row.coverage_pct]),
  );
  const entries = Map.groupBy(
    db
      .query<{ id: number; entry: string }>(
        `WITH wanted(id) AS (SELECT value FROM json_each(?)),
         offered(id, file_path) AS (
           SELECT s.id, s.file_path
           FROM wanted
           CROSS JOIN symbols s ON s.id = wanted.id AND s.is_exported = 1
           UNION
           SELECT s.id, r.from_file
           FROM wanted
           CROSS JOIN symbols s ON s.id = wanted.id AND s.is_exported = 1
           CROSS JOIN re_export_chains r ON r.to_file = s.file_path AND r.to_name = s.name
         )
         SELECT DISTINCT o.id, ${ENTRY_NAME_SQL} AS entry
         FROM offered o
         CROSS JOIN package_entries e ON e.file_path = o.file_path
         WHERE e.kind = 'export' AND e.package_name IS NOT NULL
         ORDER BY entry`,
      )
      .all(ids),
    ({ id }) => id,
  );
  return {
    coverageOf: ({ ids }: Declaration) =>
      ids.map((id) => coverage.get(id)).find((pct) => pct !== undefined) ??
      null,
    entriesOf: ({ ids }: Declaration) => [
      ...new Set(
        ids.flatMap((id) => (entries.get(id) ?? []).map(({ entry }) => entry)),
      ),
    ],
  };
}
