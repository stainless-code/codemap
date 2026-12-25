import { extname } from "node:path";

import type { CodemapDatabase } from "../db";
import type { ChangedFile } from "../git-changed";
import type { DeclarationChange } from "./change-declarations";

const CODE_FILE = /\.[cm]?[jt]sx?$/;

export const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

interface IndexedFile {
  in_tests: number;
  is_broken: number;
}

function readIndexedFiles(
  db: CodemapDatabase,
  paths: readonly string[],
): Map<string, IndexedFile> {
  const rows = db
    .query<IndexedFile & { path: string }>(
      `SELECT f.path,
              f.path IN (SELECT path FROM test_files) AS in_tests,
              f.path IN (SELECT file_path FROM parse_errors) AS is_broken
       FROM json_each(?) wanted CROSS JOIN files f ON f.path = wanted.value`,
    )
    .all(JSON.stringify(paths));
  return new Map(rows.map((row) => [row.path, row]));
}

export function sortChangedFiles(
  db: CodemapDatabase,
  baseDb: CodemapDatabase,
  files: readonly ChangedFile[],
) {
  const inBase = readIndexedFiles(
    baseDb,
    files.flatMap(({ before }) => before ?? []),
  );
  const inNow = readIndexedFiles(
    db,
    files.flatMap(({ after }) => after ?? []),
  );
  const compared: ChangedFile[] = [];
  const byExtension = new Map<string, number>();
  const not_indexed: string[] = [];
  const not_parsed: string[] = [];
  const not_in_base_index: string[] = [];
  let tests = 0;
  for (const file of files) {
    const path = (file.after ?? file.before)!;
    const old = inBase.get(file.before ?? "");
    const current = inNow.get(file.after ?? "");
    const indexed = current ?? old;
    if (!CODE_FILE.test(path)) {
      const extension = extname(path);
      byExtension.set(extension, (byExtension.get(extension) ?? 0) + 1);
    } else if (indexed === undefined) not_indexed.push(path);
    else if (indexed.in_tests === 1) tests++;
    else if (old?.is_broken === 1 || current?.is_broken === 1) {
      not_parsed.push(path);
    } else if (file.before !== undefined && old === undefined) {
      not_in_base_index.push(path);
    } else compared.push(file);
  }
  return {
    compared,
    tests,
    not_indexed: not_indexed.sort(),
    without_code: [...byExtension]
      .map(([extension, count]) => ({ extension, files: count }))
      .sort(
        (a, b) => b.files - a.files || compareText(a.extension, b.extension),
      ),
    not_parsed: not_parsed.sort(),
    not_in_base_index: not_in_base_index.sort(),
  };
}

export function findFilesWithoutChange(
  files: readonly ChangedFile[],
  changes: readonly DeclarationChange[],
): string[] {
  const withChange = new Set(
    changes.flatMap(({ before, after }) => [
      before?.file_path,
      after?.file_path,
    ]),
  );
  return files
    .filter(
      ({ before, after }) => !withChange.has(before) && !withChange.has(after),
    )
    .map(({ before, after }) => (after ?? before)!)
    .sort();
}
