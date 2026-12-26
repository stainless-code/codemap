import type { CodemapDatabase } from "../db";
import { createOwnPackages } from "../own-packages";
import { isSelectedTest } from "./affected-engine";
import { AFFECTED_DEFAULT_MAX_DEPTH } from "./affected-tests-query";
import {
  createPackageDependents,
  indexedGraph,
  walkWithPackages,
} from "./package-fallback";

export interface NearestTest {
  file_path: string;
  imports: number;
  in_change: boolean;
}

export function createNearestTest(
  db: CodemapDatabase,
  root: string,
  changedPaths: ReadonlySet<string>,
): (path: string) => NearestTest | null {
  const graph = indexedGraph(db, root);
  const isTest = (file: string): boolean =>
    isSelectedTest(file, {}, () => graph.hasTestSuite(file));
  const changedTests = [...changedPaths].filter(
    (path) => graph.isProjectFile(path) && isTest(path),
  );
  const known: Map<string, NearestTest | null> = findReachedFiles(
    db,
    changedTests,
  );
  let packageDependents: ReturnType<typeof createPackageDependents> | undefined;

  const walk = (
    path: string,
    dependents: ReturnType<typeof createPackageDependents>,
  ): NearestTest | null => {
    const reached = walkWithPackages(
      graph,
      dependents,
      [path],
      AFFECTED_DEFAULT_MAX_DEPTH,
      new Map(),
      isTest,
    );
    let nearest: NearestTest | null = null;
    for (const [file, { depth }] of reached) {
      if (!isTest(file)) continue;
      if (nearest === null || file < nearest.file_path) {
        nearest = { file_path: file, imports: depth, in_change: false };
      }
    }
    return nearest;
  };

  return (path) => {
    let nearest = known.get(path);
    if (nearest === undefined) {
      nearest =
        walk(path, () => []) ??
        walk(
          path,
          (packageDependents ??= createPackageDependents(
            root,
            createOwnPackages(root),
            graph,
          )),
        );
      known.set(path, nearest);
    }
    return nearest;
  };
}

function findReachedFiles(
  db: CodemapDatabase,
  tests: readonly string[],
): Map<string, NearestTest> {
  const importsOf = db.query<{ path: string; test: string }>(
    `SELECT d.to_path AS path, MIN(json_extract(reached.value, '$[1]')) AS test
     FROM json_each(?) reached
     CROSS JOIN dependencies d ON d.from_path = json_extract(reached.value, '$[0]')
     GROUP BY d.to_path`,
  );
  const reached = new Map<string, NearestTest>();
  let next = tests.map((test) => ({ path: test, test }));
  for (let imports = 0; imports <= AFFECTED_DEFAULT_MAX_DEPTH; imports++) {
    const found = next.filter(({ path }) => !reached.has(path));
    if (found.length === 0) break;
    for (const { path, test } of found) {
      reached.set(path, { file_path: test, imports, in_change: true });
    }
    next = importsOf.all(
      JSON.stringify(found.map(({ path, test }) => [path, test])),
    );
  }
  return reached;
}
