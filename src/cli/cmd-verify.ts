import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import type { DecisionSurfaceDocument } from "../application/decision-surface";
import { getCurrentCommit } from "../application/index-engine";
import { readPreparedQuery } from "../application/query-freshness";
import {
  citationExitCode,
  collectCitations,
  loadSurfaceForVerify,
  VERIFY_NO_INPUT_ERROR,
  VERIFY_NO_TOKENS_ERROR,
  parseCitationTokens,
  signalIdError,
  verifySurface,
} from "../application/verify-engine";
import type {
  CitedSignal,
  VerifiedCitation,
  VerifyReport,
} from "../application/verify-engine";
import type { BootstrapCodemapOpts } from "./bootstrap-codemap";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitJsonPayload } from "./emit-tool-result";

export interface VerifyRunOptions {
  surface: string;
  cites: string[];
  docs: string[];
  json: boolean;
  noAutoIndex: boolean;
}

export type ParsedVerifyRest =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | ({ kind: "run" } & VerifyRunOptions);

export function parseVerifyRest(rest: string[]): ParsedVerifyRest {
  if (rest[0] !== "verify") {
    throw new Error("parseVerifyRest: expected verify");
  }
  if (rest.includes("--help") || rest.includes("-h")) return { kind: "help" };

  let surface: string | undefined;
  let cites: string[] = [];
  let docs: string[] = [];
  let json = false;
  let noAutoIndex = false;
  try {
    const { values } = parseArgs({
      args: rest.slice(1),
      options: {
        surface: { type: "string" },
        cite: { type: "string", multiple: true },
        doc: { type: "string", multiple: true },
        json: { type: "boolean" },
        "no-auto-index": { type: "boolean" },
      },
      allowPositionals: false,
    });
    surface = values.surface;
    cites = values.cite ?? [];
    docs = values.doc ?? [];
    json = values.json === true;
    noAutoIndex = values["no-auto-index"] === true;
  } catch (err) {
    return {
      kind: "error",
      message: `codemap verify: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (surface === undefined || surface.trim() === "") {
    return {
      kind: "error",
      message:
        "codemap verify: --surface <file> is required. Write one with `codemap query --recipe <id> --surface <file>`.",
    };
  }
  for (const cite of cites) {
    const problem = signalIdError(cite);
    if (problem !== null) {
      return { kind: "error", message: problem };
    }
  }
  for (const doc of docs) {
    if (doc.trim() === "") {
      return {
        kind: "error",
        message: "codemap verify: --doc requires a path.",
      };
    }
  }
  if (cites.length === 0 && docs.length === 0) {
    return { kind: "error", message: VERIFY_NO_INPUT_ERROR };
  }
  return { kind: "run", surface, cites, docs, json, noAutoIndex };
}

export function printVerifyCmdHelp(): void {
  console.log(`Usage: codemap verify --surface <file> (--cite <signal_id> | --doc <path>)... [--json] [--no-auto-index]

Check citations against a decision surface and the current index.
  --surface <file>    Decision surface written by \`codemap query --surface <file>\`.
  --cite <signal_id>  Citation to check (repeatable).
  --doc <path>        Document to scan for citation tokens (repeatable). A token is
                      a \`sig_\` id as it appears in prose — \`[codemap:sig_…]\` scans.
  --json              Print the report as one JSON object.
  --no-auto-index     Verify against the existing index without refreshing it.

Each citation is reported as:
  valid    The row is still returned and its evidence hash is unchanged.
  stale    The row is still returned, but its evidence changed (edited or moved code).
  unknown  The id is malformed, not in the surface, or the row is no longer returned.

Exit codes:
  0  every citation is valid
  1  at least one citation is stale or unknown
  2  usage or config error (bad flags, unreadable surface, params or schema mismatch)`);
}

function emitVerifyError(message: string, json: boolean): void {
  if (json) emitJsonPayload({ error: message }, { pretty: false });
  else console.error(message);
  process.exitCode = 2;
}

export function collectCitedSignals(opts: {
  cites: readonly string[];
  docs: readonly string[];
}): { ok: true; cited: CitedSignal[] } | { ok: false; error: string } {
  const entries: {
    signal_id: string;
    source: string;
    malformed?: boolean;
  }[] = [];
  for (const cite of opts.cites) {
    entries.push({ signal_id: cite, source: "--cite" });
  }
  for (const doc of opts.docs) {
    let text: string;
    try {
      text = readFileSync(doc, "utf8");
    } catch (err) {
      return {
        ok: false,
        error: `codemap verify: cannot read --doc "${doc}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    for (const token of parseCitationTokens(text)) {
      entries.push({
        signal_id: token.signal_id,
        source: doc,
        malformed: token.malformed,
      });
    }
  }
  const cited = collectCitations(entries);
  if (cited.length === 0) {
    return { ok: false, error: VERIFY_NO_TOKENS_ERROR };
  }
  return { ok: true, cited };
}

function describeCitation(citation: VerifiedCitation): string {
  if (citation.reason === "malformed") return "malformed citation id";
  if (citation.reason === "not-in-surface") return "not in this surface";
  const recipe = citation.recipe_id ?? "(ad-hoc SQL)";
  const anchor = `${recipe} ${citation.row_key ?? ""}`.trim();
  if (citation.reason === "missing")
    return `${anchor} - no longer in the index`;
  if (citation.status === "stale") return `${anchor} - evidence changed`;
  return anchor;
}

export function renderVerifyText(report: VerifyReport): void {
  const lines = [
    `Decision surface: ${report.surface} (version ${report.surface_version})`,
    "",
    `${"STATUS".padEnd(8)}${"SIGNAL ID".padEnd(38)}DETAIL`,
  ];
  for (const citation of report.citations) {
    lines.push(
      `${citation.status.padEnd(8)}${citation.signal_id.padEnd(38)}${describeCitation(citation)}`,
    );
  }
  lines.push("");
  lines.push(
    `${report.counts.total} citation(s): ${report.counts.valid} valid, ${report.counts.stale} stale, ${report.counts.unknown} unknown.`,
  );
  console.log(lines.join("\n"));
}

export async function runVerifyCmd(
  opts: BootstrapCodemapOpts & VerifyRunOptions,
): Promise<void> {
  let surface: DecisionSurfaceDocument;
  try {
    surface = loadSurfaceForVerify(opts.surface);
  } catch (err) {
    emitVerifyError(
      err instanceof Error ? err.message : String(err),
      opts.json,
    );
    return;
  }
  const collected = collectCitedSignals(opts);
  if (!collected.ok) {
    emitVerifyError(collected.error, opts.json);
    return;
  }

  try {
    await bootstrapCodemap(opts);
    // `readPreparedQuery` runs its callback at most once, so the statement
    // runs once and the report is printed once. The cache keeps that true
    // even if the freshness contract ever widens.
    let verified: Promise<VerifyRunOutcome> | undefined;
    const verify = (): Promise<VerifyRunOutcome> => {
      verified ??= runVerification(surface, collected.cited, opts.surface);
      return verified;
    };
    let reportedAutoIndex = false;
    const outcome = await readPreparedQuery((freshness) => {
      if (!reportedAutoIndex && freshness?.auto_indexed !== undefined) {
        reportedAutoIndex = true;
        const auto = freshness.auto_indexed;
        console.error(
          `Auto-indexed (${auto.mode}) ${auto.files} file(s) in ${auto.elapsed_ms}ms.`,
        );
      }
      return verify();
    }, opts.noAutoIndex);
    if (!outcome.ok) {
      emitVerifyError(outcome.error, opts.json);
      return;
    }
    if (opts.json) emitJsonPayload(outcome.report);
    else renderVerifyText(outcome.report);
    const code = citationExitCode(outcome.report);
    if (code !== 0) process.exitCode = code;
  } catch (err) {
    emitVerifyError(
      err instanceof Error ? err.message : String(err),
      opts.json,
    );
  }
}

type VerifyRunOutcome =
  | { ok: true; report: VerifyReport }
  | { ok: false; error: string };

function runVerification(
  surface: DecisionSurfaceDocument,
  cited: readonly CitedSignal[],
  surfacePath: string,
): Promise<VerifyRunOutcome> {
  return verifySurface({
    surface,
    cited,
    commit: tryGetGitRef() ?? "",
    label: surfacePath,
  });
}

function tryGetGitRef(): string | null {
  try {
    return getCurrentCommit() || null;
  } catch {
    return null;
  }
}
