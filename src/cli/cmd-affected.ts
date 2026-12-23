import { existsSync } from "node:fs";
import { stdin as input } from "node:process";

import {
  affectedMaxDepth,
  executeAffectedTests,
  joinChangedPaths,
  normalizeChangedPathList,
  resolveAffectedChangedPaths,
  summarizeAffected,
} from "../application/affected-engine";
import { stderrNotes } from "../application/answer-notes";
import type { ImportGraph } from "../application/package-fallback";
import {
  readPreparedQuery,
  reportQueryFreshness,
} from "../application/query-freshness";
import { buildRecipeScope } from "../application/query-recipes";
import { tryRecordRecipeRun } from "../application/recipe-recency";
import { getCodemapConfig, getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";

export {
  CHANGED_PATH_DELIM,
  joinChangedPaths,
} from "../application/affected-engine";

export interface AffectedOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  changedPaths: string[];
  testGlob: string | undefined;
  maxDepth: number | undefined;
  testGlobOnly?: boolean | undefined;
  json: boolean;
  /** Print `{matches, summary}` instead of the row array. Needs `json`. */
  withSummary?: boolean | undefined;
  /**
   * Read the existing index and never write it: no scoped index, no refresh,
   * and no recipe-recency bump. Mirrors `codemap query --no-auto-index`.
   */
  noAutoIndex?: boolean | undefined;
}

/**
 * Read newline-delimited paths from stdin (ignores empty lines).
 */
export async function readChangedPathsFromStdin(): Promise<string[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return normalizeChangedPathList(
    text.split(/\r?\n/).map((line) => line.trim()),
  );
}

export function printAffectedCmdHelp(): void {
  console.log(`Usage: codemap affected [--stdin] [--changed-since <ref>] [--params k=v] [--test-glob-only] [--no-auto-index] [--json [--with-summary]] [<path>...]

List test files transitively impacted by changed source files (reverse BFS on
\`dependencies\`). Output is file paths only — CI composes the runner command.
With no index yet, a scoped index of the changed files' importer closure answers
the run; partial coverage is reported on stderr. Pass \`--no-auto-index\` to read
the existing index only (no scoped index, no refresh — for read-only CI).

Path sources (first match wins):
  1. Positional <path>... arguments
  2. --stdin            newline-delimited paths from a pipe
  3. --changed-since    git diff + working tree vs <ref>
  4. (default)          same as --changed-since HEAD

Flags:
  --params key=value    Pass recipe params (repeatable). Supported: test_glob,
                        max_depth, test_glob_only. changed_files is built
                        automatically.
  --test-glob-only      Return only files matching test_glob (or the default
                        *.test.* / *.spec.* suffixes), excluding files the
                        index knows only as test suites. Same as
                        --params test_glob_only=true.
  --no-auto-index       Read the existing index without building or refreshing it.
                        A partial index answers only a plan it already covers;
                        anything else refuses with the \`codemap --full\` hint, and
                        a missing index is reported instead of created.
  --json                Emit JSON array of {test_path, impact_depth,
                        package_fallback?}. package_fallback names an
                        import of one of the project's packages that leads to a
                        build or nowhere: the test counts as dependent on that
                        package as a whole, or on its entry files if all are
                        TypeScript. Actions come once, on stderr.
  --with-summary        With --json, emit {actions?, matches, summary}
                        instead: the same rows, plus {tests, max_depth_reached, terminated_by,
                        coverage}. terminated_by is "depth" when max_depth left
                        files unvisited, "unresolved" when an import could
                        not be checked against a deleted file or a package.json
                        could not be read, else "exhausted".
  --help, -h            Show this help.

Examples:
  codemap affected --json
  git diff --name-only origin/main | codemap affected --stdin --json
  codemap affected src/lib/cache.ts --json
  codemap affected --params test_glob='src/**/__tests__/*' --json
  codemap affected src/lib/cache.ts --no-auto-index --json
  codemap affected --changed-since origin/main --json --with-summary
`);
}

export function parseAffectedRest(rest: string[]):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      stdin: boolean;
      changedSince: string | undefined;
      positionalPaths: string[];
      testGlob: string | undefined;
      maxDepth: number | undefined;
      testGlobOnly?: boolean | undefined;
      json: boolean;
      withSummary?: true | undefined;
      noAutoIndex: true | undefined;
    } {
  if (rest[0] !== "affected") {
    throw new Error("parseAffectedRest: expected affected");
  }

  if (rest.includes("--help") || rest.includes("-h")) {
    return { kind: "help" };
  }

  let stdin = false;
  let changedSince: string | undefined;
  let testGlob: string | undefined;
  let maxDepth: number | undefined;
  let testGlobOnly: boolean | undefined;
  let json = false;
  let withSummary: true | undefined;
  let noAutoIndex: true | undefined;
  const positionalPaths: string[] = [];

  for (let i = 1; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--stdin") {
      stdin = true;
      continue;
    }
    if (a === "--json") {
      json = true;
      continue;
    }
    if (a === "--with-summary") {
      withSummary = true;
      continue;
    }
    if (a === "--no-auto-index") {
      noAutoIndex = true;
      continue;
    }
    if (a === "--test-glob-only") {
      testGlobOnly = true;
      continue;
    }
    if (a === "--changed-since") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return {
          kind: "error",
          message:
            'codemap affected: "--changed-since" requires a git ref (e.g. origin/main).',
        };
      }
      changedSince = next;
      i++;
      continue;
    }
    if (a === "--params") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return {
          kind: "error",
          message: 'codemap affected: "--params" requires key=value.',
        };
      }
      for (const part of next.split(",")) {
        const eq = part.indexOf("=");
        const key = eq === -1 ? part : part.slice(0, eq);
        const value = eq === -1 ? "" : part.slice(eq + 1);
        if (key === "test_glob") testGlob = value;
        else if (key === "max_depth") {
          const n = Number(value);
          if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) {
            return {
              kind: "error",
              message: `codemap affected: --params max_depth="${value}" must be a non-negative integer.`,
            };
          }
          maxDepth = n;
        } else if (key === "test_glob_only") {
          if (value === "true" || value === "1") testGlobOnly = true;
          else if (value === "false" || value === "0") testGlobOnly = false;
          else {
            return {
              kind: "error",
              message: `codemap affected: --params test_glob_only="${value}" must be true or false.`,
            };
          }
        } else if (key === "changed_files") {
          return {
            kind: "error",
            message:
              "codemap affected: changed_files is built from stdin/git/positional paths — omit from --params.",
          };
        } else if (key.length > 0) {
          return {
            kind: "error",
            message: `codemap affected: unknown --params key "${key}" (supported: test_glob, max_depth, test_glob_only).`,
          };
        }
      }
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      return {
        kind: "error",
        message: `codemap affected: unknown option "${a}". Run \`codemap affected --help\` for usage.`,
      };
    }
    positionalPaths.push(a.trim().replace(/^\.\/+/, ""));
  }

  if (stdin && positionalPaths.length > 0) {
    return {
      kind: "error",
      message: "codemap affected: pass positional paths OR --stdin, not both.",
    };
  }

  if (withSummary === true && !json) {
    return {
      kind: "error",
      message: "codemap affected: --with-summary requires --json.",
    };
  }

  return {
    kind: "run",
    stdin,
    changedSince,
    positionalPaths,
    testGlob,
    maxDepth,
    testGlobOnly,
    json,
    withSummary,
    noAutoIndex,
  };
}

async function resolveChangedPaths(opts: {
  root: string;
  stdin: boolean;
  changedSince: string | undefined;
  positionalPaths: string[];
}): Promise<{ ok: true; paths: string[] } | { ok: false; error: string }> {
  if (opts.positionalPaths.length > 0) {
    return { ok: true, paths: normalizeChangedPathList(opts.positionalPaths) };
  }
  if (opts.stdin) {
    return { ok: true, paths: await readChangedPathsFromStdin() };
  }
  return resolveAffectedChangedPaths({
    root: opts.root,
    changedSince: opts.changedSince,
  });
}

/**
 * Run `codemap affected`. Bootstraps, then executes the `affected-tests` recipe
 * against a prepared index: with no usable index the run is answered from a
 * scoped index of the changed files' importer closure, so the first call in an
 * unindexed repo succeeds instead of erroring. `--no-auto-index` keeps the run
 * read-only: bootstrap skips the state-dir reconcilers, and the existing index
 * answers, or the run refuses and says why.
 */
export async function runAffectedCmd(opts: AffectedOpts): Promise<void> {
  try {
    await bootstrapCodemap({ ...opts, readOnly: opts.noAutoIndex === true });
    if (opts.changedPaths.length === 0) {
      runRecipeAndPrintRows(opts);
      return;
    }
    assertIndexExistsForReadOnlyRun(opts);
    // The summary looks one hop past the cap, so a scoped index covers it too.
    const planDepth =
      opts.withSummary === true
        ? affectedMaxDepth(opts.maxDepth) + 1
        : opts.maxDepth;
    const scope = buildRecipeScope("affected-tests", {
      changed_files: joinChangedPaths(opts.changedPaths),
      ...(opts.testGlob !== undefined ? { test_glob: opts.testGlob } : {}),
      ...(opts.testGlobOnly !== undefined
        ? { test_glob_only: opts.testGlobOnly }
        : {}),
      ...(planDepth !== undefined ? { max_depth: planDepth } : {}),
    });
    await readPreparedQuery(
      (freshness) => {
        reportQueryFreshness(freshness);
        runRecipeAndPrintRows(opts, scope?.scannedGraph);
      },
      {
        scope,
        ...(opts.noAutoIndex === true ? { noAutoIndex: true } : {}),
      },
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      console.log(JSON.stringify({ error: message }));
    } else {
      console.error(message);
    }
    process.exitCode = 1;
  }
}

/**
 * A read-only `affected` run has nothing to fall back on: say there is no index
 * instead of letting the recipe trip over a missing table.
 */
function assertIndexExistsForReadOnlyRun(opts: AffectedOpts): void {
  if (opts.noAutoIndex !== true) return;
  const { databasePath } = getCodemapConfig();
  if (databasePath === ":memory:" || existsSync(databasePath)) return;
  throw new Error(
    `codemap affected: no index to read at ${databasePath}, and --no-auto-index forbids building one. Run \`codemap\` once to build the index, then re-run with --no-auto-index.`,
  );
}

/** Execute `affected-tests` and render its rows (the body of `runAffectedCmd`). */
function runRecipeAndPrintRows(
  opts: AffectedOpts,
  scannedGraph?: ImportGraph,
): void {
  const result = executeAffectedTests({
    root: getProjectRoot(),
    changedPaths: opts.changedPaths,
    testGlob: opts.testGlob,
    maxDepth: opts.maxDepth,
    testGlobOnly: opts.testGlobOnly,
    scannedGraph,
  });
  if (!result.ok) {
    throw new Error(result.error);
  }

  if (opts.changedPaths.length > 0 && opts.noAutoIndex !== true) {
    // Recency is a write; a read-only run must not attempt one.
    tryRecordRecipeRun("affected-tests");
  }

  const rows = result.rows;
  const { actions, ...warnings } = result;
  const isList = opts.json && opts.withSummary !== true;
  for (const line of stderrNotes(isList ? result : warnings)) {
    console.error(line);
  }

  if (opts.json) {
    const payload =
      opts.withSummary === true
        ? {
            ...(actions === undefined ? {} : { actions }),
            matches: rows,
            summary: summarizeAffected({
              changedPaths: opts.changedPaths,
              maxDepth: opts.maxDepth,
              tests: rows.length,
              scannedGraph,
            }),
          }
        : rows;
    console.log(JSON.stringify(payload));
    return;
  }

  if (rows.length === 0) {
    console.log(
      opts.changedPaths.length === 0
        ? "(no changed files — no affected tests)"
        : "(no affected test files)",
    );
    return;
  }

  for (const row of rows) {
    if (typeof row === "object" && row !== null && "test_path" in row) {
      const r = row as {
        test_path: string;
        impact_depth?: number;
        package_fallback?: string;
      };
      const depth =
        r.impact_depth === undefined ? "" : `\t(depth ${r.impact_depth})`;
      const fallback =
        r.package_fallback === undefined
          ? ""
          : `\twhole package: ${r.package_fallback}`;
      console.log(`${r.test_path}${depth}${fallback}`);
    }
  }
}

export async function runAffectedFromParsed(opts: {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  parsed: Extract<ReturnType<typeof parseAffectedRest>, { kind: "run" }>;
}): Promise<void> {
  const pathsResult = await resolveChangedPaths({
    root: opts.root,
    stdin: opts.parsed.stdin,
    changedSince: opts.parsed.changedSince,
    positionalPaths: opts.parsed.positionalPaths,
  });
  if (!pathsResult.ok) {
    if (opts.parsed.json) {
      console.log(JSON.stringify({ error: pathsResult.error }));
    } else {
      console.error(pathsResult.error);
    }
    process.exitCode = 1;
    return;
  }

  await runAffectedCmd({
    root: opts.root,
    configFile: opts.configFile,
    stateDir: opts.stateDir,
    changedPaths: pathsResult.paths,
    testGlob: opts.parsed.testGlob,
    maxDepth: opts.parsed.maxDepth,
    testGlobOnly: opts.parsed.testGlobOnly,
    json: opts.parsed.json,
    withSummary: opts.parsed.withSummary,
    noAutoIndex: opts.parsed.noAutoIndex,
  });
}
