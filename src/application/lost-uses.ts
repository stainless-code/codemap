import type { CodemapDatabase } from "../db";
import type { ChangedFile } from "../git-changed";
import { isSelectedTest } from "./affected-engine";
import type {
  ComparedSide,
  Declaration,
  DeclarationChange,
} from "./change-declarations";
import {
  ENTRY_NAME_SQL,
  OFFERS_SQL,
  readPackageEntries,
} from "./change-exports";
import { compareText } from "./change-files";
import { readUses } from "./change-uses";
import type { CallPlace, Uses } from "./change-uses";
import { NAMESPACES_SQL, NOT_IMPORT_OR_EXPORT_SQL } from "./module-object-uses";
import { createExternalImportCheck } from "./resolution-coverage";
import { createUnreadSearch } from "./unread-files";
import type { SearchUnread } from "./unread-files";

export interface Users {
  files: string[];
  test_files: string[];
}

export interface LostUse {
  kind: string;
  name: string | null;
  file_path: string;
  line_start: number | null;
  used_before: Users;
  test_files: string[];
  possible_uses: CallPlace[];
  package_entries: string[];
  is_framework_entry: boolean;
}

interface Change {
  before: ComparedSide;
  now: ComparedSide;
  oldPaths: string[];
  newPaths: string[];
  searchUnread: SearchUnread;
  placeNow: (file_path: string, name?: string) => string;
}

type Candidate = Omit<LostUse, "is_framework_entry">;

interface ExportName {
  file_path: string;
  name: string;
}

type Export = Pick<
  Declaration,
  "file_path" | "ids" | "is_member" | "kind" | "line_start" | "name" | "ranges"
>;

const keyOf = ({ file_path, name }: ExportName): string =>
  `${file_path}\0${name}`;

export function findLostUses(
  before: ComparedSide,
  now: ComparedSide,
  files: readonly ChangedFile[],
  changes: readonly DeclarationChange[],
): LostUse[] {
  const pathNow = new Map(files.map((file) => [file.before, file.after]));
  const movedTo = new Map(
    changes.flatMap(({ before: old, after }) =>
      old && after ? [[keyOf(old), after.file_path]] : [],
    ),
  );
  const change: Change = {
    before,
    now,
    searchUnread: createUnreadSearch(now.root, () => readBrokenFiles(now.db)),
    oldPaths: files.flatMap((file) => file.before ?? []),
    newPaths: files.flatMap(({ after }) => after ?? []),
    placeNow: (file_path, name = "") =>
      movedTo.get(keyOf({ file_path, name })) ??
      pathNow.get(file_path) ??
      file_path,
  };
  const lostFiles = findLostFiles(change);
  const testsOfFile = new Map(
    lostFiles.map(({ file_path, test_files }) => [
      file_path,
      test_files.length,
    ]),
  );
  const lost = [
    ...lostFiles,
    ...findLostExports(change).filter(({ file_path, test_files }) => {
      const tests = testsOfFile.get(file_path);
      return tests === undefined || (tests > 0 && test_files.length === 0);
    }),
  ];
  if (lost.length === 0) return [];
  const frameworkEntries = readFrameworkEntries(now.db, lost);
  return lost
    .map((row) => ({
      ...row,
      possible_uses: firstInEachFile(row.possible_uses),
      is_framework_entry: frameworkEntries.has(row.file_path),
    }))
    .sort(
      (a, b) =>
        compareText(a.file_path, b.file_path) ||
        (a.line_start ?? 0) - (b.line_start ?? 0) ||
        compareText(a.name ?? "", b.name ?? ""),
    );
}

const hasLostUse = (before: Users, now: Users): boolean =>
  now.files.length === 0 &&
  (before.files.length > 0 ||
    (before.test_files.length > 0 && now.test_files.length === 0));

function toUsers({ testFiles }: ComparedSide, paths: readonly string[]): Users {
  const [test_files, files] = [true, false].map((inTests) =>
    [...new Set(paths)]
      .filter((path) => testFiles.has(path) === inTests)
      .sort(),
  ) as [string[], string[]];
  return { files, test_files };
}

function firstInEachFile(places: readonly CallPlace[]): CallPlace[] {
  const sorted = places.toSorted(
    (a, b) =>
      compareText(a.file_path, b.file_path) || a.line_start - b.line_start,
  );
  return sorted
    .filter(
      ({ file_path }, index) => sorted[index - 1]?.file_path !== file_path,
    )
    .map(({ file_path, line_start }) => ({ file_path, line_start }));
}

function findLostFiles({
  before,
  now,
  oldPaths,
  newPaths,
  placeNow,
  searchUnread,
}: Change): Candidate[] {
  const importedBefore = before.db
    .query<{ path: string }>(
      `SELECT DISTINCT d.to_path AS path
       FROM json_each(?) changed CROSS JOIN dependencies d ON d.from_path = changed.value`,
    )
    .all(JSON.stringify(oldPaths));
  const oldPath = new Map(
    importedBefore.map(({ path }) => [placeNow(path), path]),
  );
  const present = now.db
    .query<{ path: string }>(
      `SELECT f.path FROM json_each(?) wanted CROSS JOIN files f ON f.path = wanted.value
       EXCEPT
       SELECT d.to_path FROM json_each(?) changed
       CROSS JOIN dependencies d ON d.from_path = changed.value`,
    )
    .all(
      JSON.stringify([...oldPath.keys()]),
      JSON.stringify(newPaths.filter((path) => !now.testFiles.has(path))),
    )
    .map(({ path }) => path);
  const importersNow = readImporters(now, present);
  const testSuite = now.db.query(
    "SELECT 1 FROM test_suites WHERE file_path = ?",
  );
  const unused = present.filter(
    (path) =>
      importersNow(path).files.length === 0 &&
      !isSelectedTest(path, {}, () => Boolean(testSuite.get(path))),
  );
  const importersBefore = readImporters(
    before,
    unused.map((path) => oldPath.get(path)!),
  );
  const entriesOf = readGrouped<{ entry: string }, string>(
    now.db,
    FILE_ENTRIES_SQL,
    unused,
  );
  return unused.flatMap((file_path) => {
    const used_before = importersBefore(oldPath.get(file_path)!);
    const used_now = importersNow(file_path);
    if (!hasLostUse(used_before, used_now)) return [];
    return {
      kind: "file",
      name: null,
      file_path,
      line_start: null,
      used_before,
      test_files: used_now.test_files,
      possible_uses: searchUnread(["default"], file_path),
      package_entries: entriesOf(file_path).map(({ entry }) => entry),
    };
  });
}

function readImporters(
  side: ComparedSide,
  paths: readonly string[],
): (path: string) => Users {
  const rowsOf = readGrouped<{ file_path: string }, string>(
    side.db,
    IMPORTERS_SQL,
    paths,
  );
  return (path) =>
    toUsers(
      side,
      rowsOf(path).map(({ file_path }) => file_path),
    );
}

const IMPORTERS_SQL = `
WITH paths(path) AS (SELECT value FROM json_each(?))
SELECT path AS wanted, file_path
FROM (
  SELECT p.path, d.from_path AS file_path
  FROM paths p CROSS JOIN dependencies d ON d.to_path = p.path
  UNION
  SELECT p.path, i.file_path
  FROM paths p
  CROSS JOIN package_entries e ON e.file_path = p.path AND e.kind = 'export'
  CROSS JOIN imports i ON i.source = ${ENTRY_NAME_SQL} AND i.resolved_path IS NULL
)
WHERE file_path != path`;

const FILE_ENTRIES_SQL = `
SELECT DISTINCT e.file_path AS wanted, ${ENTRY_NAME_SQL} AS entry
FROM json_each(?) w CROSS JOIN package_entries e ON e.file_path = w.value
WHERE e.kind = 'export' AND e.package_name IS NOT NULL
ORDER BY entry`;

const WHOLE_MODULE = "*";

const TAKEN_SQL = `
WITH changed(path) AS (SELECT value FROM json_each(?)),
entries(source, module) AS MATERIALIZED (
  SELECT ${ENTRY_NAME_SQL}, e.file_path
  FROM package_entries e
  WHERE e.kind = 'export' AND ${ENTRY_NAME_SQL} IN (
    SELECT i.source FROM changed c CROSS JOIN imports i ON i.file_path = c.path
    WHERE i.resolved_path IS NULL
  )
),
specifiers(module, name) AS (
  SELECT COALESCE(i.resolved_path, e.module),
         IIF(s.kind = 'namespace', '${WHOLE_MODULE}', s.imported_name)
  FROM changed c
  CROSS JOIN import_specifiers s ON s.file_path = c.path
  CROSS JOIN imports i ON i.id = s.import_id
  LEFT JOIN entries e ON i.resolved_path IS NULL AND e.source = i.source
  UNION
  SELECT i.resolved_path, '${WHOLE_MODULE}'
  FROM changed c
  CROSS JOIN imports i ON i.file_path = c.path AND i.kind = 'require'
  UNION
  SELECT d.resolved_path, '${WHOLE_MODULE}'
  FROM changed c CROSS JOIN dynamic_imports d ON d.file_path = c.path
)
SELECT module AS file_path, name FROM specifiers WHERE module IS NOT NULL`;

const DECLARED_SQL = `
WITH RECURSIVE taken(module, name) AS (
  SELECT json_extract(value, '$.file_path'), json_extract(value, '$.name')
  FROM json_each(?)
),
changed(path) AS (SELECT value FROM json_each(?)),
${NAMESPACES_SQL},
whole(module) AS (
  SELECT module FROM taken WHERE name = '${WHOLE_MODULE}'
  UNION
  SELECT n.module
  FROM taken t CROSS JOIN namespaces n ON n.file_path = t.module AND n.name = t.name
  UNION
  SELECT n.module FROM whole w CROSS JOIN namespaces n ON n.file_path = w.module
),
offers(file_path, name) AS (
  SELECT module, name FROM taken
  UNION
  SELECT r.to_file, r.to_name
  FROM taken t
  CROSS JOIN re_export_chains r ON r.from_file = t.module AND r.from_name = t.name
  UNION
  SELECT e.file_path, e.name
  FROM whole w CROSS JOIN exports e ON e.file_path = w.module
  WHERE EXISTS (
    SELECT 1 FROM changed c CROSS JOIN "references" m ON m.name = e.name AND m.file_path = c.path
  )
  UNION
  SELECT r.to_file, r.to_name
  FROM whole w CROSS JOIN re_export_chains r ON r.from_file = w.module
  WHERE EXISTS (
    SELECT 1 FROM changed c CROSS JOIN "references" m ON m.name = r.from_name AND m.file_path = c.path
  )
)
SELECT DISTINCT e.file_path, COALESCE(e.re_export_imported_name, e.name) AS name
FROM offers o
CROSS JOIN exports e ON e.file_path = o.file_path AND e.name = o.name
WHERE e.is_re_export = 0`;

const USED_IN_OWN_FILE_SQL = `
SELECT s.file_path, s.name
FROM json_each(?) changed
CROSS JOIN symbols s ON s.file_path = changed.value
WHERE s.is_exported = 1 AND s.scope_local_id = 0 AND EXISTS (
  SELECT 1 FROM "references" r
  WHERE r.name = s.name AND r.file_path = s.file_path
    AND r.line_start NOT BETWEEN s.line_start AND s.line_end
    AND ${NOT_IMPORT_OR_EXPORT_SQL}
)`;

const IMPORTS_SQL = `
${OFFERS_SQL}
SELECT DISTINCT o.id AS wanted, i.file_path
FROM offers o
CROSS JOIN imports i ON i.resolved_path = o.file_path
CROSS JOIN import_specifiers s ON s.imported_name = o.name AND s.file_path = i.file_path
  AND s.import_id = i.id AND s.kind IN ('named', 'default')
WHERE NOT EXISTS (
  SELECT 1 FROM exports e
  WHERE e.file_path = i.file_path AND e.is_re_export = 1
    AND e.re_export_source = i.source AND e.re_export_imported_name = s.imported_name
)`;

const NAMES_SQL = `${OFFERS_SQL} SELECT id AS wanted, name FROM offers`;

const UNCLEAR_SQL = `
${OFFERS_SQL}
SELECT o.id AS wanted, i.source, i.file_path, i.line_number AS line_start
FROM offers o
CROSS JOIN import_specifiers s ON s.imported_name = o.name AND s.kind = 'named'
CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NULL
UNION
SELECT o.id, NULL, r.file_path, r.line_start
FROM offers o
CROSS JOIN "references" r ON r.name = o.name AND r.kind = 'type'
CROSS JOIN bindings b ON b.reference_id = r.id AND b.resolution_kind = 'unresolved'`;

function findLostExports({
  before,
  now,
  oldPaths,
  newPaths,
  placeNow,
  searchUnread,
}: Change): Candidate[] {
  const placed = ({ file_path, name }: ExportName): ExportName => ({
    file_path: placeNow(file_path, name),
    name,
  });
  const readGone = (sql: string): ExportName[] => {
    const left = new Set<string>();
    const read = (
      { db, testFiles }: ComparedSide,
      paths: readonly string[],
      inTests: boolean,
    ) =>
      db
        .query<ExportName>(sql)
        .all(
          JSON.stringify(
            paths.filter((path) => testFiles.has(path) === inTests),
          ),
        );
    return [false, true].flatMap((inTests) => {
      for (const used of read(now, newPaths, inTests)) left.add(keyOf(used));
      return read(before, oldPaths, inTests).filter(
        (used) => used.name === WHOLE_MODULE || !left.has(keyOf(placed(used))),
      );
    });
  };
  const usedBefore = [
    ...before.db
      .query<ExportName>(DECLARED_SQL)
      .all(JSON.stringify(readGone(TAKEN_SQL)), JSON.stringify(oldPaths)),
    ...readGone(USED_IN_OWN_FILE_SQL),
  ];
  const oldPlaces = new Map(
    usedBefore.map((used) => [keyOf(placed(used)), used]),
  );
  const candidates = [...readExports(now.db, usedBefore.map(placed))];
  const importsNow = readImportsOf(
    now.db,
    candidates.map(([, declaration]) => declaration),
  );
  const notImported = candidates.flatMap(([key, declaration]) => {
    const importers = importsNow(declaration);
    return importers.every((path) => now.testFiles.has(path))
      ? [{ old: oldPlaces.get(key)!, declaration, importers }]
      : [];
  });
  if (notImported.length === 0) return [];
  const usesNow = readUses(
    now,
    notImported.map(({ declaration }) => declaration),
    new Set(),
  );
  const unused = notImported.flatMap(({ old, declaration, importers }) => {
    const { uses, possible_uses } = usesNow.get(declaration)!;
    const { files, test_files } = toUsers(now, [
      ...pathsOf(uses),
      ...importers,
    ]);
    return files.length === 0
      ? [{ old, declaration, test_files, possible_uses }]
      : [];
  });
  const exportsBefore = readExports(
    before.db,
    unused.map(({ old }) => old),
  );
  const declaredBefore = [...exportsBefore.values()];
  const usesBefore = readUses(before, declaredBefore, new Set());
  const importsBefore = readImportsOf(before.db, declaredBefore);
  const lost = unused.flatMap(({ old, ...row }) => {
    const declaration = exportsBefore.get(keyOf(old));
    if (declaration === undefined) return [];
    const used_before = toUsers(before, [
      ...pathsOf(usesBefore.get(declaration)!.uses),
      ...importsBefore(declaration),
    ]);
    const used_now = { files: [], test_files: row.test_files };
    return hasLostUse(used_before, used_now) ? [{ ...row, used_before }] : [];
  });
  if (lost.length === 0) return [];
  const declarations = lost.map(({ declaration }) => declaration);
  const entriesOf = readPackageEntries(now.db, declarations);
  const namesOf = readOfDeclarations<{ name: string }>(
    now.db,
    NAMES_SQL,
    declarations,
  );
  const unclearOf = readOfDeclarations<CallPlace & { source: string | null }>(
    now.db,
    UNCLEAR_SQL,
    declarations,
  );
  const isExternal = createExternalImportCheck({ root: now.root });
  return lost.map(({ declaration, possible_uses, ...users }) => ({
    kind: declaration.kind,
    name: declaration.name,
    file_path: declaration.file_path,
    line_start: declaration.line_start,
    ...users,
    possible_uses: [
      ...possible_uses,
      ...unclearOf(declaration).filter(
        ({ file_path, source }) =>
          source === null ||
          !isExternal({ file_path, source, resolved_path: null }),
      ),
      ...searchUnread(
        namesOf(declaration).map(({ name }) => name),
        declaration.file_path,
      ),
    ],
    package_entries: entriesOf(declaration),
  }));
}

const pathsOf = ({ places, test_files }: Uses): string[] => [
  ...places.map(({ file_path }) => file_path),
  ...test_files,
];

function readExports(
  db: CodemapDatabase,
  wanted: readonly ExportName[],
): Map<string, Export> {
  const parts = db
    .query<
      Pick<Export, "file_path" | "kind" | "line_start" | "name"> & {
        id: number;
        line_end: number;
      }
    >(
      `SELECT s.id, s.file_path, s.name, s.line_start, s.line_end,
              IIF(EXISTS (
                SELECT 1 FROM components c
                WHERE c.file_path = s.file_path AND c.name = s.name
              ), 'component', s.kind) AS kind
       FROM json_each(?) wanted
       CROSS JOIN symbols s ON s.name = json_extract(wanted.value, '$.name')
         AND s.file_path = json_extract(wanted.value, '$.file_path')
       WHERE s.is_exported = 1 AND s.scope_local_id = 0
       ORDER BY s.line_start, s.id`,
    )
    .all(JSON.stringify(wanted));
  return new Map(
    [...Map.groupBy(parts, keyOf)].map(([key, same]) => [
      key,
      {
        ...same[0]!,
        ids: same.map(({ id }) => id),
        is_member: false,
        ranges: same.map(({ line_start, line_end }) => [line_start, line_end]),
      },
    ]),
  );
}

function readGrouped<Row, Key extends number | string>(
  db: CodemapDatabase,
  sql: string,
  wanted: readonly Key[],
): (key: Key) => Row[] {
  const rows = Map.groupBy(
    db.query<Row & { wanted: Key }>(sql).all(JSON.stringify(wanted)),
    (row) => row.wanted,
  );
  return (key) => rows.get(key) ?? [];
}

function readOfDeclarations<Row>(
  db: CodemapDatabase,
  sql: string,
  declarations: readonly Export[],
): (declaration: Export) => Row[] {
  const ids = declarations.flatMap((declaration) => declaration.ids);
  const rowsOf = readGrouped<Row, number>(db, sql, ids);
  return (declaration) => declaration.ids.flatMap((id) => rowsOf(id));
}

function readImportsOf(
  db: CodemapDatabase,
  declarations: readonly Export[],
): (declaration: Export) => string[] {
  const importsOf = readOfDeclarations<{ file_path: string }>(
    db,
    IMPORTS_SQL,
    declarations,
  );
  return (declaration) =>
    importsOf(declaration).map(({ file_path }) => file_path);
}

const readBrokenFiles = (db: CodemapDatabase): string[] =>
  db
    .query<{ file_path: string }>("SELECT DISTINCT file_path FROM parse_errors")
    .all()
    .map(({ file_path }) => file_path);

function readFrameworkEntries(
  db: CodemapDatabase,
  lost: readonly Candidate[],
): Set<string> {
  return new Set(
    db
      .query<{ path: string }>(
        `SELECT path FROM framework_entry_files
         WHERE path IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(lost.map(({ file_path }) => file_path)))
      .map(({ path }) => path),
  );
}
