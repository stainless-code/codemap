import type { CodemapDatabase } from "../db";
import type { ChangedFile } from "../git-changed";
import type { Declaration } from "./change-declarations";

export interface PackageNames {
  entry: string;
  added: string[];
  removed: string[];
}

export interface RemovedExport {
  name: string;
  file_path: string;
  files_outside_change: string[];
}

export function comparePackageNames(
  baseDb: CodemapDatabase,
  db: CodemapDatabase,
): PackageNames[] {
  const base = readPackageNames(baseDb);
  const now = readPackageNames(db);
  return [...new Set([...base.keys(), ...now.keys()])]
    .sort()
    .map((entry) => {
      const before = base.get(entry) ?? new Set();
      const after = now.get(entry) ?? new Set();
      return {
        entry,
        added: [...after].filter((name) => !before.has(name)).sort(),
        removed: [...before].filter((name) => !after.has(name)).sort(),
      };
    })
    .filter(({ added, removed }) => added.length + removed.length > 0)
    .sort(
      (a, b) =>
        b.removed.length - a.removed.length || b.added.length - a.added.length,
    );
}

export const ENTRY_NAME_SQL = `e.package_name || CASE e.subpath WHEN '.' THEN '' ELSE substr(e.subpath, 2) END`;

export const OFFERS_SQL = `WITH RECURSIVE wanted(id) AS (SELECT value FROM json_each(?)),
offers(id, name, file_path) AS MATERIALIZED (
  SELECT s.id, e.name, s.file_path
  FROM wanted
  CROSS JOIN symbols s ON s.id = wanted.id AND s.is_exported = 1
  CROSS JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
    AND COALESCE(e.re_export_imported_name, e.name) = s.name
  UNION
  SELECT s.id, r.from_name, r.from_file
  FROM wanted
  CROSS JOIN symbols s ON s.id = wanted.id AND s.is_exported = 1
  CROSS JOIN re_export_chains r ON r.to_file = s.file_path
    AND (r.to_name = s.name OR s.is_default_export AND r.to_name = 'default')
)`;

function readPackageNames(db: CodemapDatabase): Map<string, Set<string>> {
  const names = new Map<string, Set<string>>();
  const rows = db
    .query<{ entry: string; name: string }>(
      `WITH entries AS MATERIALIZED (
         SELECT DISTINCT ${ENTRY_NAME_SQL} AS entry, e.file_path
         FROM package_entries e
         WHERE e.kind = 'export' AND e.file_path IS NOT NULL AND e.package_name IS NOT NULL
       )
       SELECT entry, x.name FROM entries CROSS JOIN exports x USING (file_path)
       WHERE x.name != '*'
       UNION
       SELECT entry, r.from_name FROM entries
       CROSS JOIN re_export_chains r ON r.from_file = entries.file_path`,
    )
    .all();
  for (const { entry, name } of rows) {
    const known = names.get(entry);
    if (known === undefined) names.set(entry, new Set([name]));
    else known.add(name);
  }
  return names;
}

export function readPackageEntries(
  db: CodemapDatabase,
  declarations: readonly Pick<Declaration, "ids">[],
): (declaration: Pick<Declaration, "ids">) => string[] {
  const entries = Map.groupBy(
    db
      .query<{ id: number; entry: string }>(
        `${OFFERS_SQL}
         SELECT DISTINCT o.id, ${ENTRY_NAME_SQL} AS entry
         FROM offers o
         CROSS JOIN package_entries e ON e.file_path = o.file_path
         WHERE e.kind = 'export' AND e.package_name IS NOT NULL
         ORDER BY entry`,
      )
      .all(JSON.stringify(declarations.flatMap(({ ids }) => ids))),
    ({ id }) => id,
  );
  return ({ ids }) => [
    ...new Set(
      ids.flatMap((id) => (entries.get(id) ?? []).map(({ entry }) => entry)),
    ),
  ];
}

interface NamedImport {
  importer: string;
  source: string;
  name: string;
  file_path: string | null;
}

const NAMED_IMPORTS_SQL = `
  SELECT i.file_path AS importer, i.source, s.imported_name AS name, i.resolved_path AS file_path
  FROM imports i
  CROSS JOIN import_specifiers s ON s.import_id = i.id AND s.kind IN ('named', 'default')
  UNION
  SELECT file_path, re_export_source, re_export_imported_name, re_export_resolved_path
  FROM exports
  WHERE is_re_export = 1 AND re_export_imported_name IS NOT NULL`;

const offerOf = (path: string | null, name: string): string =>
  `${path}\0${name}`;

function readOffers(
  db: CodemapDatabase,
  paths: Iterable<string | null>,
): Set<string> {
  const rows = db
    .query<{ file_path: string; name: string }>(
      `WITH wanted(path) AS (SELECT value FROM json_each(?))
       SELECT x.file_path, x.name
       FROM wanted CROSS JOIN exports x ON x.file_path = wanted.path
       UNION
       SELECT r.from_file, r.from_name
       FROM wanted CROSS JOIN re_export_chains r ON r.from_file = wanted.path`,
    )
    .all(JSON.stringify([...new Set(paths)]));
  return new Set(rows.map(({ file_path, name }) => offerOf(file_path, name)));
}

export function findRemovedExportsInUse(
  baseDb: CodemapDatabase,
  db: CodemapDatabase,
  changedPaths: ReadonlySet<string>,
): RemovedExport[] {
  const paths = JSON.stringify([...changedPaths]);
  const barrels = baseDb
    .query<{ path: string }>(
      `SELECT DISTINCT r.from_file AS path
       FROM json_each(?) changed
       CROSS JOIN re_export_chains r ON r.to_file = changed.value`,
    )
    .all(paths)
    .map(({ path }) => path);
  const offeredBefore = readOffers(baseDb, [...changedPaths, ...barrels]);
  const offeredNow = readOffers(db, barrels);
  const filesWithLoss = new Set(changedPaths);
  for (const offer of offeredBefore) {
    if (!offeredNow.has(offer)) filesWithLoss.add(offer.split("\0")[0]!);
  }
  const imports = baseDb
    .query<NamedImport & { file_path: string }>(
      `WITH changed(path) AS (SELECT value FROM json_each(?))
       SELECT * FROM (${NAMED_IMPORTS_SQL})
       WHERE file_path IN (SELECT value FROM json_each(?))
         AND importer NOT IN (SELECT path FROM changed)
       ORDER BY file_path, name, importer`,
    )
    .all(paths, JSON.stringify([...filesWithLoss]))
    .filter(({ file_path, name }) =>
      offeredBefore.has(offerOf(file_path, name)),
    );
  if (imports.length === 0) return [];

  const importOf = ({ importer, source, name }: NamedImport): string =>
    `${importer}\0${source}\0${name}`;
  const current = new Map(
    db
      .query<NamedImport>(
        `SELECT * FROM (${NAMED_IMPORTS_SQL})
         WHERE importer IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify([...new Set(imports.map((row) => row.importer))]))
      .map((row) => [importOf(row), row.file_path]),
  );
  const offered = readOffers(db, current.values());
  const removed = new Map<string, RemovedExport>();
  for (const row of imports) {
    const { file_path, name, importer } = row;
    const path = current.get(importOf(row)) ?? null;
    if (offered.has(offerOf(path, name))) continue;
    const offer = offerOf(file_path, name);
    const known = removed.get(offer);
    if (known === undefined) {
      removed.set(offer, { name, file_path, files_outside_change: [importer] });
    } else if (!known.files_outside_change.includes(importer)) {
      known.files_outside_change.push(importer);
    }
  }
  return [...removed.values()];
}

export function findDeclarationsOf(
  db: CodemapDatabase,
  symbolIds: readonly number[],
  exports: readonly RemovedExport[],
): Set<number> {
  const wanted = new Set(
    exports.map(({ file_path, name }) => offerOf(file_path, name)),
  );
  return new Set(
    db
      .query<{ id: number; name: string; file_path: string }>(
        `${OFFERS_SQL} SELECT id, name, file_path FROM offers`,
      )
      .all(JSON.stringify(symbolIds))
      .filter(({ name, file_path }) => wanted.has(offerOf(file_path, name)))
      .map(({ id }) => id),
  );
}

export interface ImportCycle {
  kind: string;
  files: number;
  path: string;
}

export function findNewImportCycles(
  baseDb: CodemapDatabase,
  db: CodemapDatabase,
  files: readonly ChangedFile[],
): ImportCycle[] {
  const pathNow = new Map(files.map(({ before, after }) => [before, after]));
  const before = new Set(
    baseDb
      .query<{ file_path: string; kind: string }>(
        "SELECT file_path, kind FROM module_cycles WHERE kind != 'type'",
      )
      .all()
      .map(
        ({ file_path, kind }) =>
          `${kind}\0${pathNow.get(file_path) ?? file_path}`,
      ),
  );
  const cycles = new Map<number, ImportCycle>();
  for (const row of db
    .query<{
      cycle_id: number;
      file_path: string;
      kind: string;
      cycle_size: number;
      path: string;
    }>(
      `SELECT cycle_id, file_path, kind, cycle_size, path FROM module_cycles
       WHERE kind != 'type' ORDER BY file_path`,
    )
    .all()) {
    const { cycle_id, file_path, kind, cycle_size, path } = row;
    if (cycles.has(cycle_id) || before.has(`${kind}\0${file_path}`)) continue;
    cycles.set(cycle_id, { kind, files: cycle_size, path });
  }
  return [...cycles.values()];
}
