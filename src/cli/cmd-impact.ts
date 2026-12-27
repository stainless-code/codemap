import { findImpact } from "../application/impact-engine";
import type {
  ImpactBackend,
  ImpactDirection,
  ImpactResult,
} from "../application/impact-engine";
import type { NotChecked, PossibleCalls } from "../application/possible-calls";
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
  limit: number;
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

Walk the dependency / calls / imports graph from <target> and return the
blast radius — every symbol or file reachable in N hops. Replaces composing
\`WITH RECURSIVE\` queries by hand.

Args:
  <target>            Symbol name (exact, case-sensitive) OR file path, from
                      the current folder or the project (auto-detected by '/' or by matching an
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
  --limit <N>         Cap total result rows. Default 500. Truncation reports
                      \`terminated_by: "limit"\` in summary.
  --in <path>         The definition in this file or folder, when several files
                      define the name. A plain file name is enough when one of
                      them has it. Without a match, the error names the files.
  --skip-via-base     Leave out the callers that only call an interface or a base
                      class that the method stands in for.
  --summary           Return only target + summary (skip per-node matches).
  --json              Emit the JSON envelope. Required for --summary
                      consumption in CI.
  --help, -h          Show this help.

Output (JSON, all cases):
  { "warning"?: "Callers may be missing from this list. ...",
    "note"?: "No missing call was found, but ...",
    "target": {...}, "direction": "...", "via": [...], "depth_limit": N,
    "matches": [ {depth, direction, edge, kind, name?, file_path, line_start?,
                  via_base?, by_name?, not_followed?}, ... ],
    "summary": { "nodes": N, "max_depth_reached": N, "by_kind": {...},
                 "terminated_by": "depth|limit|callers_may_be_missing|
                                   not_everything_checked|exhausted" },
    "skipped_backends"?: [ {backend, reason}, ... ],
    "base_members"?: [ {member, file_path, line_start}, ... ],
    "possible_calls"?: {
      "places": [ {caller_name, callee_name, file_path, line_start, calls, may_call}, ... ],
      "more_places"?: [ "src/a.ts:12,45", ... ], "places_left_out"?: N },
    "not_checked"?: {
      "same_name"?: [ {name, uses, more_uses?}, ... ],
      "passed_on"?: [ {name, first_use, uses}, ... ],
      "creators"?: [ {name, file_path, line_start}, ... ],
      "in_components"?: [ {name, first_import, files}, ... ] } }

"line_start" is where the match itself is defined. For the line of each call:
codemap query --recipe find-call-sites --params callee=<name>

"via_base": true marks a caller that is only reachable through a call of an
interface or a base class. That call has the edge "called_via_base" and may run
another class. "base_members" names the interface or base members that the target
stands in for. When more than 5 classes implement such a member, its callers are
listed with "not_followed": true and the walk ends there: run impact for the
caller to go on.

"by_name": true marks a caller that is only reachable through a call codemap
can't resolve and that has the name of the function, such as save() after
const { save } = useStore(). That call has the edge "called_by_name" and may call
something else. Rows without a mark come first, and those with "by_name" last.

"terminated_by" says how far to trust the list:
  exhausted               Codemap knows of no missing call. It doesn't see a
                          call through a key that is only known at run time on
                          an object of unknown class, such as any[key](), or on
                          an object passed as an interface its class doesn't
                          name, unless a file uses both.
  callers_may_be_missing  Look at "possible_calls": calls that may lead to a
                          function of the list, where codemap can't tell.
                          Code comes before tests. Or at the rows with
                          "not_followed".
  not_everything_checked  No such call was found. "not_checked" says what else
                          could hide one: the same name on unknown objects or
                          on an interface that an object may stand in for, a
                          function passed on without a call, a function or
                          class that creates an object with a function of the
                          list, a .vue, .svelte, .astro or .mdx file that
                          imports one. codemap reads no calls in these files. The
                          note says so when --skip-via-base left callers out.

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
      limit: number;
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
  let limit = 500;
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
    const result: ImpactResult = await readFreshLookup(
      "codemap impact",
      (freshness) => {
        reportQueryFreshness(freshness);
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
            readUnreadFilesNotice: missingCallsNotice,
          });
        } finally {
          closeDb(db, { readonly: true });
        }
      },
    );

    const payload = opts.summary
      ? { ...result, matches: [] as typeof result.matches }
      : result;

    if (opts.json) {
      console.log(JSON.stringify(payload));
      return;
    }
    renderTerminal(payload, opts.summary);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitErrorMaybeJson(msg, opts.json);
  }
}

function renderTerminal(result: ImpactResult, summaryOnly: boolean): void {
  const { target, direction, via, depth_limit, summary } = result;
  console.log(
    `# impact ${target.kind}:${target.name} direction=${direction} via=${via.join("+") || "(none)"} depth=${depth_limit}`,
  );
  for (const line of [result.warning, result.note]) {
    if (line !== undefined) console.log(`# ${line}`);
  }
  if (target.kind === "symbol" && target.matched_in.length === 0) {
    console.error(`# no symbol named "${target.name}" found in symbols table.`);
  }
  if (result.skipped_backends !== undefined) {
    for (const s of result.skipped_backends) {
      console.error(`# skipped backend "${s.backend}": ${s.reason}`);
    }
  }
  if (!summaryOnly) {
    for (const m of result.matches) {
      const label =
        m.kind === "symbol" ? `${m.name} (${m.file_path || "?"})` : m.file_path;
      const marks = [
        m.via_base ? " (via base)" : "",
        m.by_name ? " (by name)" : "",
        m.not_followed ? " (not followed)" : "",
      ].join("");
      console.log(`  [${m.depth}] ${m.direction} ${m.edge} ${label}${marks}`);
    }
  }
  if (result.possible_calls !== undefined) {
    renderPossibleCalls(result.possible_calls);
  }
  if (result.not_checked !== undefined) renderNotChecked(result.not_checked);
  console.log(
    `# nodes=${summary.nodes} max_depth=${summary.max_depth_reached} terminated_by=${summary.terminated_by}`,
  );
}

function renderNotChecked(notChecked: NotChecked): void {
  const {
    same_name = [],
    passed_on = [],
    creators = [],
    in_components = [],
  } = notChecked;
  console.log("# not_checked");
  for (const { name, uses, more_uses } of same_name) {
    console.log(
      `  ${name}: ${uses}${more_uses ? "+" : ""} uses of this name on objects codemap doesn't know`,
    );
  }
  for (const { name, first_use, uses } of passed_on) {
    console.log(
      `  ${name}: used without a call ${uses}x, first in ${first_use}`,
    );
  }
  for (const { name, file_path, line_start } of creators) {
    console.log(
      `  ${name} (${file_path}:${line_start}) creates an object with a function of the list: run impact for it`,
    );
  }
  for (const { name, first_import, files } of in_components) {
    console.log(
      `  ${name}: imported by ${files} files whose calls codemap doesn't read, first in ${first_import}`,
    );
  }
  const {
    more_same_name = 0,
    more_passed_on = 0,
    more_creators = 0,
    more_in_components = 0,
  } = notChecked;
  const more =
    more_same_name + more_passed_on + more_creators + more_in_components;
  if (more > 0) console.log(`  and ${more} more`);
}

function renderPossibleCalls(possible: PossibleCalls): void {
  const { places, more_places = [], places_left_out } = possible;
  console.log("# possible_calls");
  for (const place of places) {
    const { caller_name, callee_name, file_path, line_start, may_call } = place;
    console.log(
      `  ${file_path}:${line_start} ${caller_name}: ${callee_name}() may call ${may_call.join(", ")}`,
    );
  }
  for (const place of more_places) console.log(`  ${place}`);
  if (places_left_out !== undefined) {
    console.log(`  and ${places_left_out} more`);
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
