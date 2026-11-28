import { readFileSync } from "node:fs";

import { z } from "zod";

import {
  prepareQueryIndex,
  reportQueryFreshness,
  withQueryFreshness,
} from "../application/query-freshness";
import {
  handleQueryBatch,
  queryBatchArgsSchema,
} from "../application/tool-handlers";
import type { QueryBatchArgs } from "../application/tool-handlers";
import type { GroupByMode } from "../group-by";
import { GROUP_BY_MODES, isGroupByMode } from "../group-by";
import { getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitToolResult } from "./emit-tool-result";
import { readJsonFromStdin } from "./read-json-stdin";

interface QueryBatchOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  compact: boolean;
  noAutoIndex?: boolean | undefined;
}

export function printQueryBatchCmdHelp(): void {
  console.log(`Usage: codemap query batch [--stdin | --file <path>] [--summary | --no-summary] [--changed-since <ref>] [--group-by owner|directory|package] [--compact]

Run N read-only SQL statements in one bootstrap. Same payload as the MCP
\`query_batch\` tool / HTTP \`POST /tool/query_batch\`.

Input (required — pick one):
  --stdin               JSON from stdin.
  --file <path>         JSON file.

JSON shapes (both accepted):
  { "statements": [ "SELECT …", { "sql": "…", "summary": true }, … ],
    "summary"?: bool, "changed_since"?: string, "group_by"?: string }
  [ "SELECT …", … ]     — batch-wide flags apply from CLI options.

Flags:
  --no-auto-index       Query the existing index without building or refreshing it.
  --summary             Batch-wide summary default for bare string items.
  --no-summary          Batch-wide summary off for bare string items.
  --changed-since <ref> Batch-wide changed_since default.
  --group-by <mode>     Batch-wide group_by (${GROUP_BY_MODES.join(" | ")}).
  --compact             Minify JSON output.
  --help, -h            Show this help.

Examples:
  echo '{"statements":["SELECT 1"]}' | codemap query batch --stdin
  codemap query batch --file queries.json --summary --compact
`);
}

export function parseQueryBatchRest(rest: string[]):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      stdin: boolean;
      filePath: string | undefined;
      summary: boolean | undefined;
      changedSince: string | undefined;
      groupBy: GroupByMode | undefined;
      compact: boolean;
      noAutoIndex?: true;
    } {
  if (rest[0] !== "query" || rest[1] !== "batch") {
    throw new Error("parseQueryBatchRest: expected query batch");
  }

  let stdin = false;
  let filePath: string | undefined;
  let summary: boolean | undefined;
  let changedSince: string | undefined;
  let groupBy: GroupByMode | undefined;
  let compact = false;
  let noAutoIndex: true | undefined;

  for (let i = 2; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--stdin") {
      stdin = true;
      continue;
    }
    if (a === "--file") {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) {
        return {
          kind: "error",
          message: 'codemap query batch: "--file" requires a path.',
        };
      }
      filePath = v;
      i++;
      continue;
    }
    if (a === "--no-auto-index") {
      noAutoIndex = true;
      continue;
    }
    if (a === "--summary") {
      summary = true;
      continue;
    }
    if (a === "--no-summary") {
      summary = false;
      continue;
    }
    if (a === "--changed-since") {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith("--")) {
        return {
          kind: "error",
          message: 'codemap query batch: "--changed-since" requires a git ref.',
        };
      }
      changedSince = v;
      i++;
      continue;
    }
    if (a === "--group-by") {
      const v = rest[i + 1];
      if (v === undefined || !isGroupByMode(v)) {
        return {
          kind: "error",
          message: `codemap query batch: "--group-by" must be one of: ${GROUP_BY_MODES.join(", ")}.`,
        };
      }
      groupBy = v;
      i++;
      continue;
    }
    if (a === "--compact") {
      compact = true;
      continue;
    }
    return {
      kind: "error",
      message: `codemap query batch: unknown option "${a}". Run codemap query batch --help for usage.`,
    };
  }

  if (!stdin && filePath === undefined) {
    return {
      kind: "error",
      message:
        "codemap query batch: pass --stdin or --file. Run codemap query batch --help for usage.",
    };
  }
  if (stdin && filePath !== undefined) {
    return {
      kind: "error",
      message:
        "codemap query batch: --stdin and --file are mutually exclusive.",
    };
  }

  return {
    kind: "run",
    stdin,
    filePath,
    summary,
    changedSince,
    groupBy,
    compact,
    ...(noAutoIndex === undefined ? {} : { noAutoIndex }),
  };
}

export function parseQueryBatchInput(
  raw: unknown,
  cliDefaults: {
    summary?: boolean | undefined;
    changedSince?: string | undefined;
    groupBy?: GroupByMode | undefined;
  },
): QueryBatchArgs | { error: string } {
  let body: unknown = raw;
  if (Array.isArray(raw)) {
    body = {
      statements: raw,
      summary: cliDefaults.summary,
      changed_since: cliDefaults.changedSince,
      group_by: cliDefaults.groupBy,
    };
  }

  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return {
      error:
        "codemap query batch: input must be a JSON object or statements array.",
    };
  }

  const obj = body as Record<string, unknown>;
  const merged: Record<string, unknown> = { statements: obj.statements };

  if (obj.summary !== undefined) merged.summary = obj.summary;
  else if (cliDefaults.summary !== undefined)
    merged.summary = cliDefaults.summary;

  if (obj.changed_since !== undefined) merged.changed_since = obj.changed_since;
  else if (cliDefaults.changedSince !== undefined) {
    merged.changed_since = cliDefaults.changedSince;
  }

  if (obj.group_by !== undefined) merged.group_by = obj.group_by;
  else if (cliDefaults.groupBy !== undefined)
    merged.group_by = cliDefaults.groupBy;

  const parsed = z.object(queryBatchArgsSchema).safeParse(merged);
  if (!parsed.success) {
    return {
      error: `codemap query batch: invalid input — ${parsed.error.message}`,
    };
  }

  return parsed.data;
}

export async function runQueryBatchCmd(
  opts: QueryBatchOpts & {
    stdin: boolean;
    filePath: string | undefined;
    summary: boolean | undefined;
    changedSince: string | undefined;
    groupBy: GroupByMode | undefined;
  },
): Promise<void> {
  try {
    let raw: unknown;
    if (opts.stdin) {
      raw = await readJsonFromStdin();
    } else {
      raw = JSON.parse(readFileSync(opts.filePath!, "utf8")) as unknown;
    }

    const parsed = parseQueryBatchInput(raw, {
      summary: opts.summary,
      changedSince: opts.changedSince,
      groupBy: opts.groupBy,
    });
    if ("error" in parsed) {
      emitToolResult({ ok: false, error: parsed.error }, { json: true });
      return;
    }

    await bootstrapCodemap(opts);
    const root = getProjectRoot();
    const freshness = await prepareQueryIndex(opts.noAutoIndex);
    reportQueryFreshness(freshness);
    const result = handleQueryBatch(parsed, root);
    if (result.ok && result.format === "json") {
      result.payload = withQueryFreshness(result.payload, freshness);
    }
    emitToolResult(result, { json: true, pretty: !opts.compact });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitToolResult({ ok: false, error: msg }, { json: true });
  }
}
