import type { CodemapDatabase } from "../db";
import { readFilesChangedToWorkingTree } from "../git-changed";
import type { ChangedFile } from "../git-changed";
import { isInFolder } from "../own-packages";
import { toProjectPath } from "../repo-paths";
import { getCodemapConfig, getStateDir } from "../runtime";
import { resolveMergeBase } from "./base-cache";
import { withBaseIndex } from "./base-index";
import { compareDeclarations, readSide } from "./change-declarations";
import type {
  ComparedSide,
  Declaration,
  DeclarationChange,
} from "./change-declarations";
import {
  comparePackageNames,
  findDeclarationsOf,
  findNewImportCycles,
  findRemovedExportsInUse,
  readPackageEntries,
} from "./change-exports";
import type {
  ImportCycle,
  PackageNames,
  RemovedExport,
} from "./change-exports";
import { CHANGE_FACTS } from "./change-facts-name";
import {
  compareText,
  findFilesWithoutChange,
  sortChangedFiles,
} from "./change-files";
import { findChangedPackages } from "./change-packages";
import type { ChangedPackage } from "./change-packages";
import { readSettingsOfLoadedConfig } from "./change-settings";
import type { SettingsOfChange } from "./change-settings";
import { readUses } from "./change-uses";
import type { CallPlace, FoundUses, Uses } from "./change-uses";
import { findLostUses } from "./lost-uses";
import type { LostUse } from "./lost-uses";
import { createNearestTest } from "./nearest-test";
import type { NearestTest } from "./nearest-test";
import { readSnapshot } from "./read-snapshot";
import { readFunctionPositions } from "./recipe-measure";
import { createExternalImportCheck } from "./resolution-coverage";
import { STATE_DIR_DEFAULT } from "./state-dir";
import { createUnreadSearch } from "./unread-files";

export const DEFAULT_CHANGE_BASE = "HEAD";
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
  renamed_from: string | null;
  signature_changed: boolean;
  export: "added" | "kept" | "none" | "removed";
  package_entries: string[];
  lines: Measured;
  cognitive_complexity: Measured & {
    base_function: string | null;
    now_function: string | null;
  };
  used_in: Uses;
  possible_uses: { count: number; first: CallPlace[] };
  nearest_test?: NearestTest | null;
  coverage_pct: number | null;
  methods?: DeclarationFacts[];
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
  changed_settings: string[] | null;
  package_names: PackageNames[];
  removed_exports_in_use: RemovedExport[];
  import_cycles: ImportCycle[];
  declared_packages: ChangedPackage[];
  lost_last_use: LostUse[];
  list: DeclarationFacts[];
  left_out: number;
  removed_without_use_outside: {
    name: string;
    file_path: string;
    methods?: string[];
  }[];
  unknown: {
    settings: string | null;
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
  settings?: SettingsOfChange | undefined;
}

export async function withChangeFacts<T>(
  { base, limit, root, settings: known }: ChangeFactsOptions,
  answer: (read: (db: CodemapDatabase) => ChangeFacts) => Promise<T>,
): Promise<T> {
  const settings =
    known ??
    (await readSettingsOfLoadedConfig(resolveBaseOfChange(base, root)));
  const { sha } = settings;
  const result = await withBaseIndex(
    { sha, userConfig: getCodemapConfig().origin.user },
    async (baseDb, baseRoot) => ({
      answered: await answer((db) =>
        readSnapshot(db, () =>
          describeChange(
            readSide(db, root),
            readSide(baseDb, baseRoot),
            { ref: base, commit: sha },
            settings,
            limit,
          ),
        ),
      ),
    }),
  );
  if ("error" in result) throw changeFactsError(result.error);
  return result.answered;
}

export function resolveBaseOfChange(base: string, root: string): string {
  const commit = resolveMergeBase(base, root);
  if (!("error" in commit)) return commit.sha;
  throw commit.code === "not-git-repo"
    ? new Error(`codemap: ${CHANGE_FACTS} needs a Git repository.`)
    : changeFactsError(commit.error);
}

const changeFactsError = (message: string): Error =>
  new Error(`codemap: ${message.replace(/^--base: /, "")}`);

function describeChange(
  now: ComparedSide,
  before: ComparedSide,
  base: ChangeFacts["base"],
  settings: SettingsOfChange,
  limit: number,
): ChangeFacts {
  const { db, root } = now;
  const baseDb = before.db;
  const { files: all, outside_project } = readFilesChangedToWorkingTree(
    base.commit,
    root,
  );
  const stateDir = toProjectPath(root, getStateDir());
  const files = all.filter(({ before, after }) => {
    const path = (after ?? before)!;
    return (
      !isInFolder(stateDir, path) &&
      !`/${path}`.includes(`/${STATE_DIR_DEFAULT}/`)
    );
  });
  const changedPaths = new Set(
    files.flatMap(({ before, after }) => [before ?? [], after ?? []].flat()),
  );
  const searchUnread = createUnreadSearch(root, db, changedPaths);
  const packages = findChangedPackages(before, now, files, searchUnread);
  const comparedManifests = new Set(
    packages.flatMap(({ package_files }) =>
      package_files.map(({ file_path }) => file_path),
    ),
  );
  const { compared, tests, ...unread } = sortChangedFiles(
    now,
    before,
    files,
    comparedManifests,
  );
  const { changes, only_comments } = compareDeclarations(before, now, compared);
  const ranked = rankChanges(now, before, changes, changedPaths);
  const removedInUse = findRemovedExportsInUse(baseDb, db, changedPaths);
  const settled = findSettled(baseDb, ranked, removedInUse, changedPaths);
  const worthListing = ranked.filter((change) => !settled.has(change));
  const listed = limit < 0 ? worthListing : worthListing.slice(0, limit);
  const allChanges = withMethods(changes);
  const count = (kind: DeclarationChange["change"]): number =>
    allChanges.filter(({ change }) => change === kind).length;

  return {
    base,
    files: {
      changed: files.length,
      compared: compared.length + comparedManifests.size,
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
    changed_settings: settings.changed,
    package_names: comparePackageNames(baseDb, db),
    removed_exports_in_use: removedInUse,
    import_cycles: findNewImportCycles(baseDb, db, compared),
    declared_packages: packages,
    lost_last_use: findLostUses(before, now, files, changes, searchUnread),
    list: describeListed(db, root, listed, changedPaths),
    left_out: withMethods(worthListing.slice(listed.length)).length,
    removed_without_use_outside: [...settled].map(
      ({ declaration: { name, file_path }, methods }) => ({
        name,
        file_path,
        ...(methods && {
          methods: methods.map(({ declaration }) => declaration.name),
        }),
      }),
    ),
    unknown: {
      settings: settings.unknown,
      ...unread,
      outside_project,
      unresolved_imports: readUnresolvedImports(db, root, compared),
      is_coverage_measured: isCoverageMeasured(db),
    },
  };
}

interface RankedChange extends DeclarationChange, FoundUses {
  declaration: Declaration;
  package_entries: string[];
  methods?: RankedChange[];
}

export const withMethods = <T extends { methods?: T[] }>(
  changes: readonly T[],
): T[] => changes.flatMap((change) => [change, ...(change.methods ?? [])]);

export const isAddedWithoutUseOutside = (
  { change, package_entries }: Pick<RankedChange, "change" | "package_entries">,
  { files_outside_change }: Uses,
): boolean =>
  change === "added" &&
  files_outside_change === 0 &&
  package_entries.length === 0;

function findSettled(
  baseDb: CodemapDatabase,
  ranked: readonly RankedChange[],
  removedInUse: readonly RemovedExport[],
  changedPaths: ReadonlySet<string>,
): Set<RankedChange> {
  const removed = ranked.filter(({ change }) => change === "removed");
  const stillImported = findDeclarationsOf(
    baseDb,
    removed.flatMap(({ declaration }) => declaration.ids),
    removedInUse,
  );
  return new Set(
    removed.filter(
      ({ declaration, uses, possible_uses, methods = [] }) =>
        !declaration.ids.some((id) => stillImported.has(id)) &&
        [
          ...uses.test_files,
          ...uses.places.map(({ file_path }) => file_path),
          ...possible_uses.map(({ file_path }) => file_path),
          ...methods.flatMap(({ used_directly_in }) => [...used_directly_in]),
        ].every((path) => changedPaths.has(path)),
    ),
  );
}

function rankChanges(
  now: ComparedSide,
  base: ComparedSide,
  changes: readonly DeclarationChange[],
  changedPaths: ReadonlySet<string>,
): RankedChange[] {
  const [gone, present] = [true, false].map((isGone) =>
    withMethods(changes)
      .filter(({ change }) => (change === "removed") === isGone)
      .map(declarationOf),
  ) as [Declaration[], Declaration[]];
  const uses = new Map([
    ...readUses(base, gone, changedPaths),
    ...readUses(now, present, changedPaths),
  ]);
  const entriesOf = readPackageEntries(now.db, present);
  const rank = (change: DeclarationChange): RankedChange => {
    const declaration = declarationOf(change);
    const { methods, ...rest } = change;
    return {
      ...rest,
      ...uses.get(declaration)!,
      declaration,
      package_entries:
        change.after === undefined ? [] : entriesOf(change.after),
      ...(methods && { methods: methods.map(rank).sort(byComplexityThenSize) }),
    };
  };
  return changes.map(rank).sort(byUsesThenSize);
}

const declarationOf = ({ before, after }: DeclarationChange): Declaration =>
  (after ?? before)!;

function byComplexityThenSize(
  { declaration: a }: RankedChange,
  { declaration: b }: RankedChange,
): number {
  const complexity = ({ most_complex }: Declaration): number =>
    most_complex?.cognitive_complexity ?? 0;
  return (
    complexity(b) - complexity(a) ||
    b.lines - a.lines ||
    a.line_start - b.line_start
  );
}

function byUsesThenSize(a: RankedChange, b: RankedChange): number {
  const grown = ({ before, after }: RankedChange): number =>
    Math.abs((after?.lines ?? 0) - (before?.lines ?? 0));
  const isLast = (change: RankedChange): number =>
    isAddedWithoutUseOutside(change, change.uses) ? 1 : 0;
  return (
    isLast(a) - isLast(b) ||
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
  changedPaths: ReadonlySet<string>,
): DeclarationFacts[] {
  const positionOf = readFunctionPositions(db);
  const nearestTest = createNearestTest(db, root, changedPaths);
  const coverageOf = readCoverage(db, withMethods(listed));
  const mostComplexOf = (
    side: Declaration | undefined,
    { name }: Declaration,
  ): string | null => {
    const local = side?.most_complex?.name ?? null;
    return local === side?.name ? name : local;
  };

  const describe = ({
    change,
    before,
    after,
    declaration,
    uses,
    methods,
    ...rest
  }: RankedChange): DeclarationFacts => {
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
      renamed_from: rest.renamed_from,
      signature_changed: rest.signature_changed,
      export: describeExport(before, after),
      package_entries: rest.package_entries,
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
        base_function: mostComplexOf(before, declaration),
        now_function: mostComplexOf(after, declaration),
      },
      used_in: uses,
      possible_uses: {
        count: rest.possible_uses.length,
        first: rest.possible_uses
          .slice(0, 3)
          .map(({ file_path, line_start }) => ({ file_path, line_start })),
      },
      ...(needsNearestTest && { nearest_test: nearestTest(after.file_path) }),
      coverage_pct: after === undefined ? null : coverageOf(after),
      ...(methods && { methods: methods.map(describe) }),
    };
  };
  return listed.map(describe);
}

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

function readCoverage(
  db: CodemapDatabase,
  listed: readonly RankedChange[],
): (declaration: Declaration) => number | null {
  const coverage = new Map(
    db
      .query<{ id: number; coverage_pct: number | null }>(
        `SELECT s.id, c.coverage_pct
         FROM json_each(?) wanted
         CROSS JOIN symbols s ON s.id = wanted.value
         CROSS JOIN coverage c ON c.file_path = s.file_path
           AND c.name = s.name AND c.line_start = s.line_start`,
      )
      .all(JSON.stringify(listed.flatMap(({ after }) => after?.ids ?? [])))
      .map((row) => [row.id, row.coverage_pct]),
  );
  return ({ ids }) =>
    ids.map((id) => coverage.get(id)).find((pct) => pct !== undefined) ?? null;
}
