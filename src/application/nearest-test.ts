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
}

export function createNearestTest(
  db: CodemapDatabase,
  root: string,
): (path: string) => NearestTest | null {
  const graph = indexedGraph(db, root);
  const isTest = (file: string): boolean =>
    isSelectedTest(file, {}, () => graph.hasTestSuite(file));
  const known = new Map<string, NearestTest | null>();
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
        nearest = { file_path: file, imports: depth };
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
