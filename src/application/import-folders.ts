import { readdirSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";

import { getMeta, setMeta } from "../db";
import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import type { ImportTarget } from "../import-places";
import type { ModuleResolver } from "../resolver";
import { CHANGED_SINCE_READ, fileState, fileStateBefore } from "./outer-files";

const META_IMPORT_FOLDERS = "import_folders";
const NOT_READ = "not read";
const EDITOR_OR_SYSTEM_FILE = /^\.DS_Store$|^\.#|[~#]$|\.sw[a-p]$/;

interface FolderState {
  state: string;
  otherNames: string;
}

type KnownFolders = Map<string, FolderState>;

export interface FoldersLook {
  known: KnownFolders;
  newStates: Map<string, string | undefined>;
}

export interface ImportFolders {
  known: KnownFolders;
  isStale: boolean;
  changed: ReadonlySet<string>;
}

function readImportFolders(db: CodemapDatabase): KnownFolders {
  const stored = JSON.parse(getMeta(db, META_IMPORT_FOLDERS) ?? "[]") as [
    string,
    string,
    string,
  ][];
  return new Map(
    stored.map(([folder, state, otherNames]) => [
      folder,
      { state, otherNames },
    ]),
  );
}

function readOtherNames(
  root: string,
  folder: string,
  isIndexed: (path: string) => boolean,
): string {
  const absolute = pathOf(root, folder);
  const prefix = folder === "." ? "" : `${folder}/`;
  try {
    const names = readdirSync(absolute, { withFileTypes: true })
      .filter(
        ({ name }) =>
          !EDITOR_OR_SYSTEM_FILE.test(name) && !isIndexed(prefix + name),
      )
      .map((entry) => {
        if (entry.isDirectory()) return `${entry.name}/`;
        return entry.isSymbolicLink()
          ? `${entry.name}>${readlinkSync(join(absolute, entry.name))}`
          : entry.name;
      });
    return hashContent([realpathSync(absolute), ...names.sort()].join("\n"));
  } catch {
    return CHANGED_SINCE_READ;
  }
}

export function lookAtImportFolders(
  db: CodemapDatabase,
  root: string,
): FoldersLook {
  const readAt = Date.now();
  const known = readImportFolders(db);
  const newStates: FoldersLook["newStates"] = new Map();
  for (const [folder, { state }] of known) {
    const path = pathOf(root, folder);
    if (fileState(path) === state) continue;
    newStates.set(folder, fileStateBefore(path, readAt));
  }
  return { known, newStates };
}

export function compareImportFolders(
  root: string,
  { known, newStates }: FoldersLook,
  isIndexed: (path: string) => boolean,
): ImportFolders {
  const changed = new Set<string>();
  for (const [folder, state] of newStates) {
    if (state === undefined) {
      known.delete(folder);
      changed.add(folder);
      continue;
    }
    const otherNames = readOtherNames(root, folder, isIndexed);
    if (otherNames !== known.get(folder)?.otherNames) changed.add(folder);
    known.set(folder, { state, otherNames });
  }
  return { known, isStale: newStates.size > 0, changed };
}

export function takeOverImportFolders({
  known,
  newStates,
}: FoldersLook): ImportFolders {
  for (const [folder, state] of newStates) {
    if (state === undefined) known.delete(folder);
    else known.set(folder, { state, otherNames: NOT_READ });
  }
  return { known, isStale: newStates.size > 0, changed: new Set() };
}

export function importFolderStates(
  db: CodemapDatabase,
  root: string,
): Map<string, string> {
  return new Map(
    [...readImportFolders(db)].map(([folder, { state }]) => [
      pathOf(root, folder),
      state,
    ]),
  );
}

function pathOf(root: string, folder: string): string {
  return isAbsolute(folder) ? folder : `${root}/${folder}`;
}

const IMPORT_TARGETS = `
  WITH changed AS (SELECT value AS file_path FROM json_each(?)),
  targets AS (
    SELECT file_path, source, resolved_path FROM imports
    UNION ALL SELECT file_path, source_text, resolved_path FROM dynamic_imports
    WHERE source_kind = 'literal' AND source_text <> ''
    UNION ALL
    SELECT file_path, re_export_source, re_export_resolved_path FROM exports
    WHERE is_re_export = 1 AND re_export_source <> ''
  )
  SELECT targets.*, files.path IS NOT NULL AS is_indexed
  FROM changed CROSS JOIN targets USING (file_path)
  LEFT JOIN files ON files.path = resolved_path`;

export function persistImportFolders(
  db: CodemapDatabase,
  root: string,
  resolver: ModuleResolver,
  known: KnownFolders,
  {
    resolvedFiles,
    removedFiles,
    readAt,
  }: {
    resolvedFiles: readonly string[];
    removedFiles: readonly string[];
    readAt: number;
  },
): void {
  const isIndexed = createIndexedCheck(db);
  for (const folder of new Set(
    removedFiles.map((path) => posix.dirname(path)),
  )) {
    if (known.has(folder)) known.set(folder, lookAnew(folder));
  }
  const rows = db
    .query<ImportTarget & { is_indexed: number }>(IMPORT_TARGETS)
    .all(JSON.stringify(resolvedFiles));
  if (rows.length > 0) {
    const foldersOf = resolver.createImportFolders();
    for (const row of rows) {
      for (const folder of foldersOf(row, row.is_indexed === 1)) {
        if (!known.has(folder)) known.set(folder, lookAnew(folder));
      }
    }
  }
  storeImportFolders(db, known);

  function lookAnew(folder: string): FolderState {
    const state =
      fileStateBefore(pathOf(root, folder), readAt) ?? CHANGED_SINCE_READ;
    const otherNames =
      state === CHANGED_SINCE_READ
        ? state
        : readOtherNames(root, folder, isIndexed);
    return { state, otherNames };
  }
}

function createIndexedCheck(db: CodemapDatabase): (path: string) => boolean {
  const query = db.query("SELECT 1 FROM files WHERE path = ?");
  return (path) => query.get(path) != null;
}

export function storeImportFolders(
  db: CodemapDatabase,
  folders: KnownFolders,
): void {
  setMeta(
    db,
    META_IMPORT_FOLDERS,
    JSON.stringify(
      [...folders].map(([folder, { state, otherNames }]) => [
        folder,
        state,
        otherNames,
      ]),
    ),
  );
}
