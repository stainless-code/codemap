import { extname } from "node:path";

import type { ChangedFile } from "../git-changed";
import type { ComparedSide, DeclarationChange } from "./change-declarations";
import { findManifests } from "./missing-data";
import { isManifest } from "./package-manifests";

const CODE_FILE = /\.[cm]?[jt]sx?$/;

export const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

interface IndexedFile {
  in_tests: boolean;
  is_broken: boolean;
}

function readIndexedFiles(
  { db, testFiles }: ComparedSide,
  paths: readonly string[],
): Map<string, IndexedFile> {
  const rows = db
    .query<{ path: string; is_broken: number }>(
      `SELECT f.path, f.path IN (SELECT file_path FROM parse_errors) AS is_broken
       FROM json_each(?) wanted CROSS JOIN files f ON f.path = wanted.value`,
    )
    .all(JSON.stringify(paths));
  const brokenManifests = paths.some(isManifest)
    ? findManifests(db).broken
    : [];
  return new Map(
    rows.map(({ path, is_broken }) => [
      path,
      {
        in_tests: testFiles.has(path) && !isManifest(path),
        is_broken: is_broken === 1 || brokenManifests.includes(path),
      },
    ]),
  );
}

export function sortChangedFiles(
  now: ComparedSide,
  before: ComparedSide,
  files: readonly ChangedFile[],
  comparedManifests: ReadonlySet<string>,
) {
  const inBase = readIndexedFiles(
    before,
    files.flatMap((file) => file.before ?? []),
  );
  const inNow = readIndexedFiles(
    now,
    files.flatMap(({ after }) => after ?? []),
  );
  const compared: ChangedFile[] = [];
  const byExtension = new Map<string, number>();
  const not_indexed: string[] = [];
  const not_parsed: string[] = [];
  const not_in_base_index: string[] = [];
  let tests = 0;
  const countWithoutCode = (path: string): void => {
    const extension = extname(path);
    byExtension.set(extension, (byExtension.get(extension) ?? 0) + 1);
  };
  for (const file of files) {
    const path = (file.after ?? file.before)!;
    const old = inBase.get(file.before ?? "");
    const current = inNow.get(file.after ?? "");
    const indexed = current ?? old;
    if (comparedManifests.has(path)) continue;
    if (!CODE_FILE.test(path) && !isManifest(path)) countWithoutCode(path);
    else if (indexed === undefined) not_indexed.push(path);
    else if (indexed.in_tests) tests++;
    else if (old?.is_broken || current?.is_broken) {
      not_parsed.push(path);
    } else if (file.before !== undefined && old === undefined) {
      not_in_base_index.push(path);
    } else if (isManifest(path)) countWithoutCode(path);
    else compared.push(file);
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
