import { findImpact } from "../application/impact-answer";
import type {
  ImpactBackend,
  ImpactDirection,
} from "../application/impact-engine";
import { formatImpact } from "../application/impact-text";
import {
  readFreshLookup,
  reportQueryFreshness,
} from "../application/query-freshness";
import { missingCallsNotice } from "../application/unread-files";
import { closeDb, openReadonlyDb } from "../db";
import { toProjectPath } from "../repo-paths";
import { getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";

interface ImpactOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  target: string;
  direction: ImpactDirection;
  via: ImpactBackend;
  depth: number;
  limit: number | undefined;
  inPath: string | undefined;
  skipViaBase: boolean;
  summary: boolean;
  json: boolean;
}

const DIRECTIONS: ReadonlySet<ImpactDirection> = new Set([
  "up",
  "down",
  "both",
]);
const BACKENDS: ReadonlySet<ImpactBackend> = new Set([
  "dependencies",
  "calls",
  "imports",
  "all",
]);

export function printImpactCmdHelp(): void {
  console.log(`Usage: codemap impact <target> [--in <path>] [--direction <d>] [--depth <N>] [--via <b>] [--limit <N>] [--skip-via-base] [--summary] [--json]

Who calls or uses a function, component or property, which classes extend or
implement a type, which files import a file, and what is behind them. The answer
starts with how many, how sure and where. Then comes each direct caller with the
line and the code of its call, each use without a call, and the steps behind the
callers by name.

Args:
  <target>            Symbol name (exact, case-sensitive), Class.method,
                      Class.property, OR file path, from the current folder or
                      the project (auto-detected by '/' or by matching an
                      indexed files.path row). Symbol homonyms (same name in
                      multiple files): unscoped walks union per-defining-file
                      call graphs; use --in to pick one definition.

Flags:
  --direction <d>     up=callers/dependents, down=callees/dependencies,
                      both (default).
  --depth <N>         Max hops. Default 3. 0 = unbounded (still cycle-detected
                      and limit-capped).
  --via <b>           Graph backend: dependencies | calls | imports | all
                      (default). Symbol targets default to calls; file
                      targets default to dependencies + imports. Mismatched
                      explicit choices land in skipped_backends.
  --limit <N>         How many rows to list, nearest first. Default 50. The
                      counts are of all rows, and the answer says how to list
                      them all.
  --in <path>         The definition in this file or folder, when several files
                      define the name. A plain file name is enough when one of
                      them has it. Without a match, the error names the files.
  --skip-via-base     Leave out the callers that only call an interface or a base
                      class that the method stands in for.
  --summary           Leave the rows out.
  --json              The same answer as JSON.
  --help, -h          Show this help.

Output with --json:
  { "answer": "\`save\` has 14 direct callers in 9 files. ...",
    "warning"?: "2 more places may call it, codemap can't tell: ...",
    "note"?: "No missing caller was found, but ...",
    "folders"?: [ {folder, direct, uncertain?}, ... ],
    "more_folders"?: {folders, direct, uncertain?},
    "target": {...}, "direction": "...", "via": [...], "depth_limit": N,
    "matches": [ {depth, direction, edge, kind, name?, file_path, line_start?,
                  via_base?, by_name?, not_followed?, call_lines?, calls?,
                  call?, code?}, ... ],
    "summary": { "nodes": N, "uses_without_call"?: N, "uses"?: N, "uses_by_name"?: N,
                 "max_depth_reached": N, "by_kind": {...},
                 "terminated_by": "depth|limit|callers_may_be_missing|
                                   not_everything_checked|exhausted" },
    "skipped_backends"?: [ {backend, reason}, ... ],
    "base_members"?: [ {member, file_path, line_start}, ... ],
    "possible_calls"?: {
      "total": N, "direct": N,
      "places": [ {caller_name, callee_name, file_path, line_start, calls, may_call}, ... ],
      "more_places"?: [ "src/a.ts:12,45", ... ] },
    "not_checked"?: {
      "same_name"?: [ {name, uses, more_uses?}, ... ],
      "passed_on"?: [ {name, first_use, uses, only_tests?}, ... ],
      "module_passed_on"?: [ {name, uses, places: [ "src/a.ts:12,45", ... ],
                              more_uses?, only_tests?}, ... ],
      "creators"?: [ {name, file_path, line_start}, ... ],
      "own_versions"?: [ {name, file_path, line_start, calls, first_call}, ... ],
      "in_components"?: [ {name, first_import, files}, ... ],
      "imports_to_no_file"?: [ {name, first_import, files}, ... ] } }

"line_start" is where the row itself is defined. "call_lines" are the lines where
a direct caller calls, up to 5 of them, and "calls" is the number of its calls
when there is more than one. "call" is the code in the first line. It is left out
when the file changed after the last index or is gone, and the note names the
file. "folders" counts the direct callers by folder when there are more than 10,
"more_folders" those of the folders it doesn't name. "uncertain" are callers that
only call an interface or a base class, or that were found by name only.
"summary.nodes" counts all rows, also those that --limit leaves out.

"used_by" is a use without a call, one row for each line: <Save />, a function
that is passed on (list.map(save)), or a component that lazy(), dynamic() or
loadable() loads. "line_start" is the line of the use and "code" what is written
there. The walk doesn't follow it. "summary.uses_without_call" is the number of
these rows, and "summary.nodes" includes them. When --limit cuts the list, callers
come first.

For a property, a getter or a setter, "used_by" is any line that uses it: a read,
a write, a call, const { scope } = wrapper or { scope }. Without "by_name" codemap
knows that the object is of this class or interface, with it only the name fits.
"summary.uses" counts these lines, "summary.uses_by_name" the guesses among them.
"target.property_kind" says what it is. A line that builds an object with
"scope: …" isn't in the index: the note names the search that finds it. The
same goes for the uses of a private #name ("target.is_private").

When several files define the name, the answer names them with the callers of
each. For a type, an enum or a constant it says so and counts the lines that use
it.

"extended_by" and "implemented_by" are the classes and interfaces that extend or
implement the target.

"via_base": true marks a caller that is only reachable through a call of an
interface or a base class. That call has the edge "called_via_base" and may run
another class. "base_members" names the interface or base members that the target
stands in for. When more than 5 classes implement such a member, its callers are
listed with "not_followed": true and the walk ends there: run impact for the
caller to go on.

"by_name": true marks a caller that is only reachable through a call codemap
can't resolve and that has the name of the function, such as save() after
const { save } = useStore(). That call has the edge "called_by_name" and may call
something else. In each step, rows without a mark come first, and those with
"by_name" last.

"codemap knows of no missing one" is about the direct callers. "terminated_by" is
about the whole list:
  exhausted               Codemap knows of no missing call. It doesn't see a
                          call through a key that is only known at run time on
                          an object of unknown class, such as any[key](), or on
                          an object passed as an interface its class doesn't
                          name, unless a file uses both.
  callers_may_be_missing  Look at "possible_calls": calls that may lead to a
                          function of the list, where codemap can't tell. The
                          first ones, "direct" says how many, may call the
                          target itself. Code comes before tests. Or at the rows
                          with "not_followed".
  not_everything_checked  No such call was found. "not_checked" says what else
                          could hide one: the same name on unknown objects or
                          on an interface that an object may stand in for, a
                          function, its whole module or its object passed on
                          without a call, a function or class that creates an
                          object with a function of the list, a .vue, .svelte,
                          .astro or .mdx file that imports one, whose calls
                          codemap doesn't read, or an import of the name whose
                          path leads to no file. The note says so when
                          --skip-via-base left callers out, or when Nuxt or
                          unplugin-auto-import can import the function.
  depth                   The walk stopped at --depth.
  limit                   The walk stopped after 500 rows, or --limit when that
                          is more. The direct callers are complete, the uses of
                          a property may not be.

A scoped (partial) index covers only the files earlier scoped runs needed; the
walk needs edges for the whole tree, so impact refuses and asks for a complete
index (\`codemap --full\`) instead.

Examples:
  codemap impact handleQuery
  codemap impact dup --in src/a.ts --via calls
  codemap impact src/db.ts --direction up
  codemap impact handleGate --depth 1 --via calls
  codemap impact runWatchLoop --json --summary
`);
}

export function parseImpactRest(rest: string[]):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      target: string;
      direction: ImpactDirection;
      via: ImpactBackend;
      depth: number;
      limit: number | undefined;
      inPath: string | undefined;
      skipViaBase: boolean;
      summary: boolean;
      json: boolean;
    } {
  if (rest[0] !== "impact") {
    throw new Error("parseImpactRest: expected impact");
  }

  let target: string | undefined;
  let direction: ImpactDirection = "both";
  let via: ImpactBackend = "all";
  let depth = 3;
  let limit: number | undefined;
  let inPath: string | undefined;
  let skipViaBase = false;
  let summary = false;
  let json = false;

  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--json") {
      json = true;
      continue;
    }
    if (a === "--summary") {
      summary = true;
      continue;
    }
    if (a === "--skip-via-base") {
      skipViaBase = true;
      continue;
    }
    if (a === "--direction") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return {
          kind: "error",
          message: `codemap impact: "--direction" requires a value (up|down|both).`,
        };
      }
      if (!DIRECTIONS.has(next as ImpactDirection)) {
        return {
          kind: "error",
          message: `codemap impact: unknown --direction "${next}". Expected: up | down | both.`,
        };
      }
      direction = next as ImpactDirection;
      i++;
      continue;
    }
    if (a === "--via") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return {
          kind: "error",
          message: `codemap impact: "--via" requires a value (dependencies|calls|imports|all).`,
        };
      }
      if (!BACKENDS.has(next as ImpactBackend)) {
        return {
          kind: "error",
          message: `codemap impact: unknown --via "${next}". Expected: dependencies | calls | imports | all.`,
        };
      }
      via = next as ImpactBackend;
      i++;
      continue;
    }
    if (a === "--depth") {
      const next = rest[i + 1];
      if (next === undefined) {
        return {
          kind: "error",
          message: `codemap impact: "--depth" requires a non-negative integer (0 = unbounded).`,
        };
      }
      const n = Number(next);
      if (!Number.isInteger(n) || n < 0) {
        return {
          kind: "error",
          message: `codemap impact: "--depth ${next}" must be a non-negative integer.`,
        };
      }
      depth = n;
      i++;
      continue;
    }
    if (a === "--in") {
      const next = rest[i + 1];
      if (!next || next.startsWith("-")) {
        return {
          kind: "error",
          message: `codemap impact: "--in" requires a path prefix or file path.`,
        };
      }
      inPath = next;
      i++;
      continue;
    }
    if (a === "--limit") {
      const next = rest[i + 1];
      if (next === undefined) {
        return {
          kind: "error",
          message: `codemap impact: "--limit" requires a positive integer.`,
        };
      }
      const n = Number(next);
      if (!Number.isInteger(n) || n <= 0) {
        return {
          kind: "error",
          message: `codemap impact: "--limit ${next}" must be a positive integer.`,
        };
      }
      limit = n;
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      return {
        kind: "error",
        message: `codemap impact: unknown option "${a}". Run \`codemap impact --help\` for usage.`,
      };
    }
    if (target !== undefined) {
      return {
        kind: "error",
        message: `codemap impact: unexpected extra argument "${a}". Pass exactly one target (symbol name or file path).`,
      };
    }
    target = a;
  }

  if (target === undefined) {
    return {
      kind: "error",
      message: `codemap impact: missing <target>. Run \`codemap impact --help\` for usage.`,
    };
  }

  return {
    kind: "run",
    target,
    direction,
    via,
    depth,
    limit,
    inPath,
    skipViaBase,
    summary,
    json,
  };
}

/**
 * Sets `process.exitCode` (no `process.exit`) so piped stdout isn't
 * truncated. Errors emit `{"error":"…"}` on stdout under `--json`,
 * plain message on stderr otherwise.
 */
export async function runImpactCmd(opts: ImpactOpts): Promise<void> {
  try {
    await bootstrapCodemap(opts);

    // The walk needs the tree's edges, which a scoped index never wrote for
    // most files; the shared guard upgrades or refuses.
    const answer = await readFreshLookup("codemap impact", (freshness) => {
      reportQueryFreshness(
        opts.json || freshness === null
          ? freshness
          : { ...freshness, warning: null },
      );
      const db = openReadonlyDb();
      try {
        const inPath =
          opts.inPath !== undefined && opts.inPath.length > 0
            ? toProjectPath(getProjectRoot(), opts.inPath)
            : undefined;
        return findImpact(db, {
          target: opts.target,
          direction: opts.direction,
          via: opts.via,
          depth: opts.depth,
          limit: opts.limit,
          inPath,
          skipViaBase: opts.skipViaBase,
          summary: opts.summary,
          root: getProjectRoot(),
          indexWarning: freshness?.warning ?? undefined,
          readUnreadFilesNotice: missingCallsNotice,
        });
      } finally {
        closeDb(db, { readonly: true });
      }
    });

    console.log(opts.json ? JSON.stringify(answer) : formatImpact(answer));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitErrorMaybeJson(msg, opts.json);
  }
}

function emitErrorMaybeJson(message: string, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ error: message }));
  } else {
    console.error(message);
  }
  process.exitCode = 1;
}
