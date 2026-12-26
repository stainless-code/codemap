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
  const importsOf = db.query<{ path: string }>(
    "SELECT to_path AS path FROM dependencies WHERE from_path = ?",
  );
  const reached = new Map<string, NearestTest>();
  let frontier = tests.toSorted().map((test) => ({ path: test, test }));
  for (let imports = 0; imports <= AFFECTED_DEFAULT_MAX_DEPTH; imports++) {
    const next: typeof frontier = [];
    for (const { path, test } of frontier) {
      if (reached.has(path)) continue;
      reached.set(path, { file_path: test, imports, in_change: true });
      for (const imported of importsOf.all(path)) {
        next.push({ path: imported.path, test });
      }
    }
    frontier = next;
  }
  return reached;
}
