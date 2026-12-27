import { findImpact } from "../application/impact-engine";
import type {
  ImpactBackend,
  ImpactDirection,
  ImpactResult,
} from "../application/impact-engine";
import type { PossibleCalls } from "../application/possible-calls";
import {
  readFreshLookup,
  reportQueryFreshness,
} from "../application/query-freshness";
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
  console.log(`Usage: codemap impact <target> [--in <path>] [--direction <d>] [--depth <N>] [--via <b>] [--limit <N>] [--summary] [--json]

Walk the dependency / calls / imports graph from <target> and return the
blast radius — every symbol or file reachable in N hops. Replaces composing
\`WITH RECURSIVE\` queries by hand.

Args:
  <target>            Symbol name (exact, case-sensitive) OR project-relative
                      file path (auto-detected by '/' or by matching an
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
  --summary           Return only target + summary (skip per-node matches).
  --json              Emit the JSON envelope. Required for --summary
                      consumption in CI.
  --help, -h          Show this help.

Output (JSON, all cases):
  { "warning"?: "Callers may be missing from this list. ...",
    "target": {...}, "direction": "...", "via": [...], "depth_limit": N,
    "matches": [ {depth, direction, edge, kind, name?, file_path, line_start?}, ... ],
    "summary": { "nodes": N, "max_depth_reached": N, "by_kind": {...},
                 "terminated_by": "depth|limit|callers_may_be_missing|exhausted" },
    "skipped_backends"?: [ {backend, reason}, ... ],
    "via_base"?: [ {member, file_path, line_start}, ... ],
    "possible_calls"?: {
      "places": [ {caller_name, callee_name, file_path, line_start, calls, may_call}, ... ],
      "more_places"?: N,
      "steps": [ {name, file_path, calls, more_calls?, places}, ... ], "more_steps"?: N } }

"line_start" is where the match itself is defined. For the line of each call:
codemap query --recipe find-call-sites --params callee=<name>

For a method: a caller through the interface it implements, or through the base
method it overrides, has the edge "called_via_base", because the call may run
another class.

"exhausted" means that no call was left out. Passing a function on without a
call is no caller: recipe find-symbol-references has all uses.
"callers_may_be_missing" means that calls have the name of a function of the
list, and codemap can't tell what they call. "possible_calls" has them: "places"
are those in files that import the function, its class or its file, code before
tests, 30 at most. "steps" counts the calls of each function in the whole
project, up to 100. Read the places before you take the list for complete.

A scoped (partial) index covers only the files earlier scoped runs needed; the
walk needs edges for the whole tree, so impact refuses and asks for a complete
index (\`codemap --full\`) instead.

Examples:
  codemap impact handleQuery
  codemap impact dup --in src/a.ts --via calls
  codemap impact src/db.ts --direction up
  codemap impact handleAudit --depth 1 --via calls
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
      if (next === undefined || next.startsWith("-")) {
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
      console.log(`  [${m.depth}] ${m.direction} ${m.edge} ${label}`);
    }
  }
  if (result.possible_calls !== undefined) {
    renderPossibleCalls(result.possible_calls);
  }
  console.log(
    `# nodes=${summary.nodes} max_depth=${summary.max_depth_reached} terminated_by=${summary.terminated_by}`,
  );
  if (result.warning !== undefined) console.log(`# ${result.warning}`);
}

function renderPossibleCalls(possible: PossibleCalls): void {
  const { places, more_places, steps, more_steps } = possible;
  if (places.length > 0) console.log("# possible_calls");
  for (const place of places) {
    const { caller_name, callee_name, file_path, line_start, may_call } = place;
    console.log(
      `  ${file_path}:${line_start} ${caller_name}: ${callee_name}() may call ${may_call.join(", ")}`,
    );
  }
  if (more_places !== undefined)
    console.log(`  and ${more_places} more places`);
  console.log(
    `# calls of that name on an unknown object: ${steps.map(({ name, calls, more_calls }) => `${name} ${calls}${more_calls ? "+" : ""}`).join(", ")}${more_steps === undefined ? "" : ` and ${more_steps} more functions`}`,
  );
}

function emitErrorMaybeJson(message: string, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ error: message }));
  } else {
    console.error(message);
  }
  process.exitCode = 1;
}
