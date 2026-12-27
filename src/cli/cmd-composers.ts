import type { z } from "zod";

import {
  exploreArgsSchema,
  handleExplore,
  handleTrace,
  traceArgsSchema,
} from "../application/tool-handlers";
import { getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitToolResult } from "./emit-tool-result";

interface ComposerBootstrapOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
}

function parsePositiveIntFlag(
  flag: string,
  value: string | undefined,
  verb: string,
): { ok: true; n: number } | { ok: false; message: string } {
  if (value === undefined) {
    return {
      ok: false,
      message: `codemap ${verb}: "${flag}" requires a positive integer.`,
    };
  }
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    return {
      ok: false,
      message: `codemap ${verb}: "${flag} ${value}" must be a positive integer.`,
    };
  }
  return { ok: true, n };
}

function firstZodIssue(error: z.ZodError): string {
  return error.issues[0]?.message ?? error.message;
}

export function printTraceCmdHelp(): void {
  console.log(`Usage: codemap trace --from <symbol> --to <symbol> [--max-depth <N>] [--via calls|dependencies|all] [--budget-chars <N>] [--compact]

Shortest call path between two functions, with their code. A name that isn't in
the index is an error. Class.method works when nothing else has the name of the
method. When there is no path, "note" says what was looked for.
Always prints JSON, the same as the MCP tool \`trace\` / HTTP \`POST /tool/trace\`.

Flags:
  --from <symbol>       Start symbol (required).
  --to <symbol>         End symbol (required).
  --max-depth <N>       Longest path to look for, in steps (default 10).
  --via <b>             calls (default) | dependencies (file imports) | all (calls,
                        and file imports when no call path exists).
  --budget-chars <N>    Size limit of the code in characters (default 6000 to 15000,
                        by project size).
  --compact             Minify JSON (default: pretty-printed).
  --help, -h            Show this help.

Examples:
  codemap trace --from handleQuery --to executeQuery
  codemap trace --from foo --to bar --via calls --budget-chars 8000 --compact
`);
}

export function parseTraceRest(rest: string[]):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      from: string;
      to: string;
      maxDepth: number | undefined;
      via: "calls" | "dependencies" | "all" | undefined;
      budgetChars: number | undefined;
      compact: boolean;
    } {
  if (rest[0] !== "trace") {
    throw new Error("parseTraceRest: expected trace");
  }

  let from: string | undefined;
  let to: string | undefined;
  let maxDepth: number | undefined;
  let via: "calls" | "dependencies" | "all" | undefined;
  let budgetChars: number | undefined;
  let compact = false;

  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--compact") {
      compact = true;
      continue;
    }
    if (a === "--from") {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) {
        return {
          kind: "error",
          message: 'codemap trace: "--from" requires a symbol name.',
        };
      }
      from = v;
      i++;
      continue;
    }
    if (a === "--to") {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) {
        return {
          kind: "error",
          message: 'codemap trace: "--to" requires a symbol name.',
        };
      }
      to = v;
      i++;
      continue;
    }
    if (a === "--max-depth") {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) {
        return {
          kind: "error",
          message:
            'codemap trace: "--max-depth" requires a non-negative integer.',
        };
      }
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) {
        return {
          kind: "error",
          message: `codemap trace: "--max-depth ${v}" must be a non-negative integer.`,
        };
      }
      maxDepth = n;
      i++;
      continue;
    }
    if (a === "--via") {
      const v = rest[i + 1];
      if (v !== "calls" && v !== "dependencies" && v !== "all") {
        return {
          kind: "error",
          message:
            'codemap trace: "--via" must be calls, dependencies, or all.',
        };
      }
      via = v;
      i++;
      continue;
    }
    if (a === "--budget-chars") {
      const v = rest[i + 1];
      const parsed = parsePositiveIntFlag("--budget-chars", v, "trace");
      if (!parsed.ok) return { kind: "error", message: parsed.message };
      budgetChars = parsed.n;
      i++;
      continue;
    }
    return {
      kind: "error",
      message: `codemap trace: unknown option "${a}". Run codemap trace --help for usage.`,
    };
  }

  if (from === undefined || to === undefined) {
    return {
      kind: "error",
      message:
        "codemap trace: --from and --to are required. Run codemap trace --help for usage.",
    };
  }

  return {
    kind: "run",
    from,
    to,
    maxDepth,
    via,
    budgetChars,
    compact,
  };
}

export async function runTraceCmd(
  opts: ComposerBootstrapOpts & {
    from: string;
    to: string;
    maxDepth: number | undefined;
    via: "calls" | "dependencies" | "all" | undefined;
    budgetChars: number | undefined;
    compact: boolean;
  },
): Promise<void> {
  try {
    await bootstrapCodemap(opts);
    const validated = traceArgsSchema.safeParse({
      from: opts.from,
      to: opts.to,
      max_depth: opts.maxDepth,
      via: opts.via,
      budget_chars: opts.budgetChars,
    });
    if (!validated.success) {
      emitToolResult(
        { ok: false, error: firstZodIssue(validated.error) },
        { json: true },
      );
      return;
    }
    const root = getProjectRoot();
    const result = await handleTrace(validated.data, root);
    emitToolResult(result, { json: true, pretty: !opts.compact });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitToolResult({ ok: false, error: msg }, { json: true });
  }
}

export function printExploreCmdHelp(): void {
  console.log(`Usage: codemap explore <name>... [--in <path>] [--depth <N>] [--kind <k>] [--budget-chars <N>] [--compact]

One or more symbols with their source, callers, callees and neighbouring files.
Finds the same callers and callees as codemap impact. Same payload as the MCP \`explore\` tool / HTTP \`POST /tool/explore\`. Always emits JSON.

Args:
  <name>...             One or more symbol names, also Class.method (required).

Flags:
  --in <path>           Only definitions in this file or folder.
  --depth <N>           How many calls to follow (default 1; 0 = unbounded).
  --kind <k>            Only neighbours of this kind (function, file, …).
  --budget-chars <N>    Size limit of the answer in characters (default 18000 to
                        45000, by project size). A cut answer says so.
  --compact             Minify JSON.
  --help, -h            Show this help.

Examples:
  codemap explore handleQuery executeQuery
  codemap explore foo --in src/db.ts --depth 2 --kind function --compact
`);
}

export function parseExploreRest(rest: string[]):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      names: string[];
      inPath: string | undefined;
      depth: number | undefined;
      kindFilter: string | undefined;
      budgetChars: number | undefined;
      compact: boolean;
    } {
  if (rest[0] !== "explore") {
    throw new Error("parseExploreRest: expected explore");
  }

  const names: string[] = [];
  let inPath: string | undefined;
  let depth: number | undefined;
  let kindFilter: string | undefined;
  let budgetChars: number | undefined;
  let compact = false;

  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--compact") {
      compact = true;
      continue;
    }
    if (a === "--depth") {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) {
        return {
          kind: "error",
          message:
            'codemap explore: "--depth" requires a non-negative integer.',
        };
      }
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) {
        return {
          kind: "error",
          message: `codemap explore: "--depth ${v}" must be a non-negative integer.`,
        };
      }
      depth = n;
      i++;
      continue;
    }
    if (a === "--in") {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) {
        return {
          kind: "error",
          message: 'codemap explore: "--in" requires a path.',
        };
      }
      inPath = v;
      i++;
      continue;
    }
    if (a === "--kind") {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) {
        return {
          kind: "error",
          message: 'codemap explore: "--kind" requires a value.',
        };
      }
      kindFilter = v;
      i++;
      continue;
    }
    if (a === "--budget-chars") {
      const v = rest[i + 1];
      const parsed = parsePositiveIntFlag("--budget-chars", v, "explore");
      if (!parsed.ok) return { kind: "error", message: parsed.message };
      budgetChars = parsed.n;
      i++;
      continue;
    }
    if (a.startsWith("-")) {
      return {
        kind: "error",
        message: `codemap explore: unknown option "${a}". Run codemap explore --help for usage.`,
      };
    }
    names.push(a);
  }

  if (names.length === 0) {
    return {
      kind: "error",
      message:
        "codemap explore: pass at least one symbol name. Run codemap explore --help for usage.",
    };
  }

  return {
    kind: "run",
    names,
    inPath,
    depth,
    kindFilter,
    budgetChars,
    compact,
  };
}

export async function runExploreCmd(
  opts: ComposerBootstrapOpts & {
    names: string[];
    inPath: string | undefined;
    depth: number | undefined;
    kindFilter: string | undefined;
    budgetChars: number | undefined;
    compact: boolean;
  },
): Promise<void> {
  try {
    await bootstrapCodemap(opts);
    const validated = exploreArgsSchema.safeParse({
      names: opts.names,
      in: opts.inPath,
      depth: opts.depth,
      kind: opts.kindFilter,
      budget_chars: opts.budgetChars,
    });
    if (!validated.success) {
      emitToolResult(
        { ok: false, error: firstZodIssue(validated.error) },
        { json: true },
      );
      return;
    }
    const root = getProjectRoot();
    const result = await handleExplore(validated.data, root);
    emitToolResult(result, { json: true, pretty: !opts.compact });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitToolResult({ ok: false, error: msg }, { json: true });
  }
}
