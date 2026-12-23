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
  SELECT ?, ?, ?, ?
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
-- One row per depth, so an import cycle costs nothing extra. 'files' lists every
-- file found so far; those from index 'known' on were found at this depth.
levels(depth, known, files) AS (
  SELECT 0, 0, (SELECT json_group_array(path) FROM changed_files)
  UNION ALL
  SELECT
    l.depth + 1,
    json_array_length(l.files),
    (
      SELECT json_group_array(path)
      FROM (
        SELECT value AS path FROM json_each(l.files)
        UNION ALL
        SELECT path
        FROM (
          SELECT d.from_path AS path
          FROM json_each(l.files) f
          CROSS JOIN dependencies d ON d.to_path = f.value
          WHERE f.key >= l.known
          EXCEPT
          SELECT value FROM json_each(l.files)
        )
      )
    )
  FROM levels l
  CROSS JOIN params p
  WHERE l.depth < p.max_depth
    AND l.known < json_array_length(l.files)
),
impact_walk(file_path, depth) AS MATERIALIZED (
  SELECT f.value, l.depth
  FROM levels l
  CROSS JOIN json_each(l.files) f
  WHERE f.key >= l.known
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
  iw.depth AS impact_depth
FROM impact_walk iw
JOIN test_files tf ON tf.path = iw.file_path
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
