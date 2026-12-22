import { ingestChurnFromJsonFile } from "../application/ingest-churn-run";
import type { IngestChurnRunOk } from "../application/ingest-churn-run";
import { closeDb, createSchema, openDb } from "../db";
import { bootstrapCodemap } from "./bootstrap-codemap";

interface IngestChurnOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  path: string;
  json: boolean;
}

export function printIngestChurnCmdHelp(): void {
  console.log(`Usage: codemap ingest-churn <path> [--json]

Import precomputed git churn metrics into \`file_churn\` for non-git
repositories or CI fixtures (same JSON shape as config \`churn.file\`).
Replaces the ingested set: rows you ingest are preserved as manual churn
and fill \`file_churn\` only where no derived row exists — a Git/config
row is never overridden, and the output reports how many rows are
shadowed that way. Re-ingesting updates the values immediately and a
smaller set removes only manual rows. Rows for paths the current index
does not list are still preserved and apply once the path is indexed
again. Enables \`churn-complexity-hotspots\`.
Values ingested with codemap 0.11 or older are kept on the first rebuild,
unless codemap computes a value for the same file itself: from
\`churn.file\` if that is configured, otherwise from Git history.
\`file_path\` values are normalized to project-relative POSIX keys (an
absolute path under the root, a \`./\` prefix, or Windows separators all
work); paths resolving outside the root are dropped. A payload that
names no indexed file (with a partial index: no file of the project) is
refused with the ingested set untouched — check the paths are
project-relative.
JSON must be an array of objects with \`file_path\`, \`commit_count\`,
\`weighted_commits\`, optional \`lines_added\` / \`lines_removed\` (default
0), \`last_commit_at\` / \`churn_trend\` (\`accelerating\` | \`stable\` |
\`cooling\`) / \`computed_at\` (defaults to current time). Run \`codemap\`
(index) first — an empty index has nothing to apply the rows to.

Args:
  <path>          Path to JSON file (relative to project root or absolute)

Flags:
  --json          Emit result envelope on stdout
  --help, -h      Show this help

Output (JSON):
  { "ingested": N, "preserved_unindexed": K, "skipped_unindexed": K,
    "shadowed": M, "dropped_paths": D, "sourcePath": "..." }
  \`skipped_unindexed\` is a deprecated alias of \`preserved_unindexed\`
  (same value, kept for callers that read the pre-#380 field name).
  \`shadowed\` counts preserved rows a Git/config row currently covers.
  \`dropped_paths\` counts payload rows normalization discarded (paths
  outside the project root, and repeat spellings of an already-seen path).

Examples:
  codemap ingest-churn metrics/churn.json
  codemap ingest-churn metrics/churn.json --json
`);
}

export function parseIngestChurnRest(
  rest: string[],
):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "run"; path: string; json: boolean } {
  if (rest[0] !== "ingest-churn") {
    throw new Error("parseIngestChurnRest: expected ingest-churn");
  }
  let path: string | undefined;
  let json = false;
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--json") {
      json = true;
      continue;
    }
    if (a.startsWith("-")) {
      return {
        kind: "error",
        message: `codemap ingest-churn: unknown option "${a}"`,
      };
    }
    if (path !== undefined) {
      return {
        kind: "error",
        message: "codemap ingest-churn: unexpected extra path argument",
      };
    }
    path = a;
  }
  if (!path) {
    return {
      kind: "error",
      message: "codemap ingest-churn: missing <path> argument",
    };
  }
  return { kind: "run", path, json };
}

/** Fields of a successful ingest the output surfaces read. */
export type IngestChurnOutput = Pick<
  IngestChurnRunOk,
  | "ingested"
  | "preserved_unindexed"
  | "shadowed"
  | "dropped_paths"
  | "sourcePath"
>;

/**
 * Result envelope for `--json`, and the shape the MCP `ingest_churn` tool and
 * the HTTP `ingest_churn` route publish.
 *
 * Rows outside the current index snapshot are **preserved**, not dropped, so
 * `preserved_unindexed` is the honest name. `skipped_unindexed` stays as a
 * deprecated alias of the same value: pre-#380 callers read it.
 */
export function ingestChurnEnvelope(result: IngestChurnOutput) {
  return {
    ingested: result.ingested,
    preserved_unindexed: result.preserved_unindexed,
    skipped_unindexed: result.preserved_unindexed,
    shadowed: result.shadowed,
    dropped_paths: result.dropped_paths,
    sourcePath: result.sourcePath,
  };
}

/**
 * Human-readable line. Never calls a preserved row "skipped": the row is
 * stored in `file_churn_ingest` and applies as soon as the path is indexed.
 */
export function ingestChurnSummary(result: IngestChurnOutput): string {
  const notes: string[] = [];
  if (result.preserved_unindexed > 0) {
    notes.push(
      `${result.preserved_unindexed} rows preserved outside the current index`,
    );
  }
  if (result.shadowed > 0) {
    notes.push(`${result.shadowed} shadowed by a Git/config row`);
  }
  if (result.dropped_paths > 0) {
    notes.push(`${result.dropped_paths} rows dropped by path normalization`);
  }
  const head = `  Stored ${result.ingested} churn rows from ${result.sourcePath}`;
  return notes.length > 0 ? `${head} (${notes.join(", ")})` : head;
}

export async function runIngestChurnCmd(opts: IngestChurnOpts): Promise<void> {
  await bootstrapCodemap(opts);
  const db = openDb();
  try {
    createSchema(db);
    const indexedCount =
      db.query<{ n: number }>("SELECT COUNT(*) AS n FROM files").get()?.n ?? 0;
    if (indexedCount === 0) {
      console.error(
        "codemap ingest-churn: no indexed files — run `codemap` or `codemap --full` first",
      );
      process.exit(1);
    }
    const result = ingestChurnFromJsonFile(db, {
      projectRoot: opts.root,
      path: opts.path,
      manual: true,
    });
    if (!result.ok) {
      console.error(result.error);
      process.exit(1);
    }
    if (opts.json) {
      console.log(JSON.stringify(ingestChurnEnvelope(result)));
    } else {
      console.log(ingestChurnSummary(result));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    closeDb(db);
  }
}
