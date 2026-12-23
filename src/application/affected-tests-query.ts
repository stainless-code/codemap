import type { RecipeParamValues } from "./recipe-params";
import type { PreparedQueryScope } from "./scoped-index";

export const AFFECTED_DEFAULT_MAX_DEPTH = 50;

export const AFFECTED_TEST_ACTIONS = [
  {
    type: "run-affected-tests",
    description:
      "Test file paths only — CI composes the exit policy and runner command.",
  },
];

/**
 * Test files that reach the changed files through `dependencies`. Binds, in
 * order: the changed paths joined by ASCII RS, the test GLOB or null, the depth
 * cap, and 1 to select by file name only.
 */
export const AFFECTED_TESTS_SQL = `
WITH RECURSIVE
params(changed_raw, test_glob, max_depth, test_glob_only) AS (
  -- No shortest path has more hops than there are files. Without this cap, a
  -- large max_depth would keep walking an import cycle.
  SELECT ?, ?, MIN(?, (SELECT COUNT(*) FROM files)), ?
),
split(value, remainder) AS (
  SELECT
    CASE
      WHEN instr(p.changed_raw, char(30)) > 0 THEN substr(
        p.changed_raw,
        1,
        instr(p.changed_raw, char(30)) - 1
      )
      ELSE p.changed_raw
    END,
    CASE
      WHEN instr(p.changed_raw, char(30)) > 0 THEN substr(
        p.changed_raw,
        instr(p.changed_raw, char(30)) + 1
      )
      ELSE ''
    END
  FROM params p
  UNION ALL
  SELECT
    CASE
      WHEN instr(s.remainder, char(30)) > 0 THEN substr(
        s.remainder,
        1,
        instr(s.remainder, char(30)) - 1
      )
      ELSE s.remainder
    END,
    CASE
      WHEN instr(s.remainder, char(30)) > 0 THEN substr(
        s.remainder,
        instr(s.remainder, char(30)) + 1
      )
      ELSE ''
    END
  FROM split s
  WHERE length(s.remainder) > 0
),
changed_files(path) AS (
  SELECT DISTINCT trim(value) AS path
  FROM split
  WHERE length(trim(value)) > 0
),
-- UNION keeps one row per file and depth. A column that differs per path would
-- make this follow every path again.
impact_walk(file_path, depth) AS (
  SELECT cf.path, 0
  FROM changed_files cf
  UNION
  SELECT
    d.from_path,
    iw.depth + 1
  FROM dependencies d
  JOIN impact_walk iw ON d.to_path = iw.file_path
  CROSS JOIN params p
  WHERE iw.depth < p.max_depth
),
test_files(path) AS (
  SELECT DISTINCT f.path
  FROM files f
  CROSS JOIN params p
  WHERE (
      (p.test_glob_only IS NULL OR p.test_glob_only = 0)
      AND EXISTS (
        SELECT 1
        FROM test_suites ts
        WHERE ts.file_path = f.path
      )
    )
    OR (
      p.test_glob IS NOT NULL
      AND f.path GLOB p.test_glob
    )
    OR (
      -- The newer suffixes count only under test_glob_only, so results with
      -- the option off are exactly what they were before it existed.
      p.test_glob IS NULL
      AND (p.test_glob_only IS NULL OR p.test_glob_only = 0)
      AND (
        f.path GLOB '*.test.ts'
        OR f.path GLOB '*.test.tsx'
        OR f.path GLOB '*.spec.ts'
        OR f.path GLOB '*.spec.tsx'
        OR f.path GLOB '*.test.js'
        OR f.path GLOB '*.spec.js'
        OR f.path GLOB '*.test.jsx'
        OR f.path GLOB '*.spec.jsx'
      )
    )
    OR (
      p.test_glob IS NULL
      AND p.test_glob_only = 1
      AND (
        f.path GLOB '*.test.ts'
        OR f.path GLOB '*.test.tsx'
        OR f.path GLOB '*.spec.ts'
        OR f.path GLOB '*.spec.tsx'
        OR f.path GLOB '*.test.js'
        OR f.path GLOB '*.spec.js'
        OR f.path GLOB '*.test.jsx'
        OR f.path GLOB '*.spec.jsx'
        OR f.path GLOB '*.test.mts'
        OR f.path GLOB '*.spec.mts'
        OR f.path GLOB '*.test.cts'
        OR f.path GLOB '*.spec.cts'
        OR f.path GLOB '*.test.mjs'
        OR f.path GLOB '*.spec.mjs'
        OR f.path GLOB '*.test.cjs'
        OR f.path GLOB '*.spec.cjs'
      )
    )
)
SELECT
  tf.path AS test_path,
  MIN(iw.depth) AS impact_depth
FROM impact_walk iw
JOIN test_files tf ON tf.path = iw.file_path
GROUP BY tf.path
ORDER BY impact_depth ASC, tf.path ASC
`;

/** What a scoped index must cover for {@link AFFECTED_TESTS_SQL}. */
export function affectedTestsScope(
  params: RecipeParamValues & { changed_files: string; max_depth: number },
): PreparedQueryScope {
  return {
    anchor: "file",
    params,
    sql: AFFECTED_TESTS_SQL,
    plan: { scope: "importers", depthParam: "max_depth", prefixParams: [] },
  };
}
