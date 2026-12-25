import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { GateConfig } from "../config";
import {
  applyLineClaims,
  claimLineEdit,
  occurrenceColumns,
  orderForClaim,
} from "../line-edits";
import type { LineEdit, LineEditClaim } from "../line-edits";
import {
  canonicalizeProjectFilePath,
  pathEscapesProjectRoot,
} from "../path-containment";
import { CODEMAP_VERSION } from "../version";
import { describeGateCount } from "./gate-changes";
import { getQueryRecipeCatalogEntry } from "./query-recipes";

const LOCATION_COLUMNS = ["file_path", "path", "to_path", "from_path"] as const;

export function partialFingerprintsForRow(
  row: Record<string, unknown>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  const signal = row["signal_id"];
  const evidence = row["evidence_hash"];
  if (typeof signal === "string" && signal.length > 0) {
    out["signal_id"] = signal;
  }
  if (typeof evidence === "string" && evidence.length > 0) {
    out["evidence_hash"] = evidence;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

export function signalIdSuffix(row: Record<string, unknown>): string {
  const signal = row["signal_id"];
  return typeof signal === "string" && signal.length > 0 ? ` ${signal}` : "";
}

export interface FormatOpts {
  rows: Record<string, unknown>[];
  recipeId: string | undefined;
  recipeDescription?: string | undefined;
  recipeBody?: string | undefined;
}

export function detectLocationColumn(
  row: Record<string, unknown>,
): (typeof LOCATION_COLUMNS)[number] | null {
  for (const col of LOCATION_COLUMNS) {
    const v = row[col];
    if (typeof v === "string" && v.length > 0) return col;
  }
  return null;
}

function locationPath(row: Record<string, unknown>): string | undefined {
  const column = detectLocationColumn(row);
  return column === null ? undefined : readString(row, column);
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && value > 0 ? value : undefined;
}

export function hasLocatableRows(rows: Record<string, unknown>[]): boolean {
  return rows.some((r) => detectLocationColumn(r) !== null);
}

export function noLocatableFindingsWarning(
  format: string,
  rows: Record<string, unknown>[],
  opts?: { ci?: boolean },
): string | undefined {
  if (opts?.ci === true) return undefined;
  if (format === "mermaid") return undefined;
  if (rows.length === 0 || hasLocatableRows(rows)) return undefined;
  return `codemap: --format ${format}: recipe / SQL emitted ${rows.length} row(s) with no file_path / path / to_path / from_path column — these aren't findings, skipping. (Aggregate recipes like index-summary don't map to ${format} v1.)`;
}

export function unusableRowsWarning(
  format: string,
  rows: Record<string, unknown>[],
): string | undefined {
  if (rows.length === 0) return undefined;
  if (format === "mermaid") {
    const hasEdge = rows.some(
      (row) =>
        readString(row, "from") !== undefined &&
        readString(row, "to") !== undefined,
    );
    if (hasEdge) return undefined;
    return `codemap: --format mermaid: ${rows.length} row(s) have no from/to columns — these aren't edges, skipping. Mermaid needs rows shaped as {from, to, label?, kind?}.`;
  }
  if (format === "diff") {
    const hasEdit = rows.some(
      (row) =>
        readString(row, "file_path") !== undefined &&
        readPositiveInt(row, "line_start") !== undefined &&
        readString(row, "before_pattern") !== undefined &&
        readDiffAfterPattern(row) !== undefined,
    );
    if (hasEdit) return undefined;
    return `codemap: --format diff: ${rows.length} row(s) have no file_path/line_start/before_pattern/after_pattern columns — these aren't edits, skipping.`;
  }
  return undefined;
}

export function formattedOutputIncompatibility(
  incompatibleWith: string,
  offenders: readonly string[],
): string | undefined {
  if (offenders.length === 0) return undefined;
  return `${incompatibleWith} cannot be combined with ${offenders.join(", ")} (different output shapes — formatted outputs only support flat row lists).`;
}

export type FormattedRowsFormat =
  | "sarif"
  | "annotations"
  | "mermaid"
  | "diff"
  | "diff-json"
  | "codeclimate"
  | "badge";

export function formatQueryRows(opts: {
  rows: Record<string, unknown>[];
  format: FormattedRowsFormat;
  recipeId: string | undefined;
  badgeStyle?: BadgeStyle | undefined;
  projectRoot: string;
}):
  | { ok: true; text: string; badgeStyle?: BadgeStyle }
  | { ok: false; error: string } {
  const { rows, format, recipeId } = opts;
  if (format === "sarif") {
    const catalog =
      recipeId !== undefined ? getQueryRecipeCatalogEntry(recipeId) : undefined;
    return {
      ok: true,
      text: formatSarif({
        rows,
        recipeId,
        recipeDescription: catalog?.description,
        recipeBody: catalog?.body,
      }),
    };
  }
  if (format === "mermaid") {
    try {
      return { ok: true, text: formatMermaid({ rows, recipeId }) };
    } catch (e) {
      return {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
  }
  if (format === "diff") {
    return {
      ok: true,
      text: formatDiff({ rows, projectRoot: opts.projectRoot }),
    };
  }
  if (format === "diff-json") {
    return {
      ok: true,
      text: formatDiffJson({ rows, projectRoot: opts.projectRoot }),
    };
  }
  if (format === "codeclimate") {
    return { ok: true, text: formatCodeClimate({ rows, recipeId }) };
  }
  if (format === "badge") {
    const badgeStyle = opts.badgeStyle ?? "markdown";
    return {
      ok: true,
      badgeStyle,
      text:
        badgeStyle === "json"
          ? formatBadgeJson({ rows, recipeId })
          : formatBadge({ rows, recipeId }),
    };
  }
  return { ok: true, text: formatAnnotations({ rows }) };
}

const NO_MESSAGE = "(no message)";

export function buildMessageText(
  row: Record<string, unknown>,
  opts: { isGate?: boolean } = {},
): string {
  const out: string[] = [];
  const name = row["name"];
  const kind = row["kind"];
  if (typeof name === "string" && name.length > 0) {
    if (typeof kind === "string" && kind.length > 0) {
      out.push(`${name} (${kind})`);
    } else {
      out.push(name);
    }
  }
  const skip = new Set<string>([
    ...LOCATION_COLUMNS,
    "name",
    "kind",
    "line_start",
    "line_end",
    ...(opts.isGate === true ? ["signal_id", "evidence_hash"] : []),
  ]);
  const extras: string[] = [];
  for (const [k, v] of Object.entries(row)) {
    if (skip.has(k)) continue;
    if (v === null || v === undefined) continue;
    extras.push(`${k}=${typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  if (extras.length > 0) {
    out.push(extras.join(", "));
  }
  if (out.length === 0) return NO_MESSAGE;
  return out.join(": ");
}

function sarifUri(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function sarifLocations(row: Record<string, unknown>, path: string) {
  const region: Record<string, number> = {};
  const startLine = positiveNumber(row["line_start"]);
  const endLine = positiveNumber(row["line_end"]);
  if (startLine !== undefined) region["startLine"] = startLine;
  if (endLine !== undefined) region["endLine"] = endLine;
  const physicalLocation: Record<string, unknown> = {
    artifactLocation: { uri: sarifUri(path) },
  };
  if (startLine !== undefined || endLine !== undefined) {
    physicalLocation["region"] = region;
  }
  return [{ physicalLocation }];
}

function sarifDocument(
  rules: unknown[],
  results: unknown[],
  notices: readonly string[] = [],
): string {
  const sarif = {
    $schema:
      "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/Schemata/sarif-schema-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "codemap",
            informationUri: "https://github.com/stainless-code/codemap",
            version: CODEMAP_VERSION,
            rules,
          },
        },
        ...(notices.length > 0 && {
          invocations: [
            {
              executionSuccessful: true,
              toolConfigurationNotifications: notices.map((text) => ({
                level: "note",
                message: { text },
              })),
            },
          ],
        }),
        results,
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}

export function formatSarif(opts: FormatOpts): string {
  const ruleId = opts.recipeId ? `codemap.${opts.recipeId}` : "codemap.adhoc";
  const ruleShortDescription =
    opts.recipeDescription ?? opts.recipeId ?? "Ad-hoc SQL query";
  const rule: Record<string, unknown> = {
    id: ruleId,
    name: opts.recipeId ?? "adhoc",
    shortDescription: { text: ruleShortDescription },
    defaultConfiguration: { level: "note" },
  };
  if (opts.recipeBody !== undefined && opts.recipeBody.length > 0) {
    rule["fullDescription"] = { text: opts.recipeBody };
  }

  const results = opts.rows.flatMap((row) => {
    const path = locationPath(row);
    if (path === undefined) return [];
    return [
      {
        ruleId,
        level: "note",
        message: { text: buildMessageText(row) },
        locations: sarifLocations(row, path),
      },
    ];
  });

  return sarifDocument([rule], results);
}

export function countLocatableFindings(
  rows: Record<string, unknown>[],
): number {
  return rows.filter((row) => detectLocationColumn(row) !== null).length;
}

export function buildCodeClimateFingerprint(
  recipeId: string | undefined,
  filePath: string,
  lineStart: number | undefined,
  checkName: string,
  rowSignature: string,
): string {
  const begin = lineStart !== undefined && lineStart > 0 ? lineStart : 1;
  const key = `${recipeId ?? "adhoc"}\0${filePath}\0${String(begin)}\0${checkName}\0${rowSignature}`;
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

export function formatCodeClimate(opts: FormatOpts): string {
  const checkName = opts.recipeId ?? "adhoc";
  const issues = opts.rows.flatMap((row) => {
    const path = locationPath(row);
    if (path === undefined) return [];
    const lineStart = positiveNumber(row["line_start"]);
    // External: GitLab requires `location.lines.begin`.
    const begin = lineStart ?? 1;
    const location: { path: string; lines: { begin: number } } = {
      path,
      lines: { begin },
    };
    const description = buildMessageText(row);
    return [
      {
        description,
        check_name: checkName,
        fingerprint: buildCodeClimateFingerprint(
          opts.recipeId,
          path,
          lineStart,
          checkName,
          description,
        ),
        severity: "minor" as const,
        location,
      },
    ];
  });
  return JSON.stringify(issues, null, 2);
}

export type BadgeStyle = "markdown" | "json";

export interface BadgeSummary {
  label: "codemap";
  message: string;
  count: number;
  status: "pass" | "fail";
}

export interface CodemapBadgeV1 extends BadgeSummary {
  schema: "codemap-badge/v1";
}

export function buildBadgeSummary(opts: FormatOpts): BadgeSummary {
  const count = countLocatableFindings(opts.rows);
  const message =
    count === 0 ? "clean" : count === 1 ? "1 issue" : `${count} issues`;
  return {
    label: "codemap",
    message,
    count,
    status: count === 0 ? "pass" : "fail",
  };
}

export function formatBadge(opts: FormatOpts): string {
  const summary = buildBadgeSummary(opts);
  return `codemap: ${summary.message}`;
}

export function formatBadgeJson(opts: FormatOpts): string {
  const summary = buildBadgeSummary(opts);
  const doc: CodemapBadgeV1 = { schema: "codemap-badge/v1", ...summary };
  return JSON.stringify(doc, null, 2);
}

export interface AuditSarifDelta {
  key: string;
  added: Record<string, unknown>[];
}

export function formatAuditSarif(deltas: AuditSarifDelta[]): string {
  return formatFindingSarif(
    deltas.map(({ key, added }) => ({
      id: `codemap.audit.${key}-added`,
      name: `audit-${key}-added`,
      description: `New ${key} since baseline`,
      level: "warning",
      rows: added,
      fallback: `new ${key}`,
    })),
  );
}

interface SarifFindingGroup {
  id: string;
  name: string;
  description: string;
  level: GateConfig["level"];
  rows: Record<string, unknown>[];
  fallback?: string;
  messagePrefix?: string;
  gate?: Pick<GateFindingGroup, "count" | "max">;
}

export function formatGateSarif(
  gates: GateFindingGroup[],
  notices: readonly string[],
): string {
  return formatFindingSarif(
    gates.map(({ name, level, count, max, rows }) => ({
      id: `codemap.gate.${name}`,
      name,
      description: name,
      level,
      rows,
      messagePrefix: name,
      gate: { count, max },
    })),
    notices,
  );
}

function formatFindingSarif(
  groups: SarifFindingGroup[],
  notices?: readonly string[],
): string {
  const rules = groups.map(({ id, name, description, level, gate }) => ({
    id,
    name,
    shortDescription: { text: description },
    ...(gate && {
      fullDescription: { text: `${name}: ${describeGateCount(gate)}` },
      properties: gate,
    }),
    defaultConfiguration: { level },
  }));

  const results = groups.flatMap(
    ({ id, level, rows, fallback, messagePrefix }) =>
      rows.map((row) => {
        const path = locationPath(row);
        const isGate = messagePrefix !== undefined;
        const builtText = buildMessageText(row, { isGate });
        const messageText =
          builtText === NO_MESSAGE &&
          path !== undefined &&
          fallback !== undefined
            ? `${fallback}: ${path}`
            : builtText;
        const result: Record<string, unknown> = {
          ruleId: id,
          level,
          message: {
            text:
              messagePrefix === undefined
                ? messageText
                : `${messagePrefix}: ${messageText}`,
          },
        };
        const fingerprints = isGate
          ? partialFingerprintsForRow(row)
          : undefined;
        if (fingerprints !== undefined)
          result["partialFingerprints"] = fingerprints;
        if (path !== undefined) {
          result["locations"] = sarifLocations(row, path);
        }
        return result;
      }),
  );

  return sarifDocument(rules, results, notices);
}

interface GateFindingGroup {
  name: string;
  level: GateConfig["level"];
  count: number;
  max: number;
  rows: Record<string, unknown>[];
}

export function formatGateAnnotations(
  gates: GateFindingGroup[],
  notices: readonly string[],
): string {
  return [
    ...notices.map((text) => `::notice::${escapeAnnotationData(text)}`),
    ...gates.flatMap((gate) => {
      const level = gate.level === "note" ? "notice" : gate.level;
      const count = `${gate.name}: ${describeGateCount(gate)}`;
      return [
        `::${level}::${escapeAnnotationData(count)}`,
        formatAnnotations({
          rows: gate.rows,
          level,
          messagePrefix: gate.name,
        }),
      ];
    }),
  ].join("\n");
}

export interface AnnotationsOpts {
  messagePrefix?: string;
  rows: Record<string, unknown>[];
  level?: "notice" | "warning" | "error";
}

/** External: [workflow-command escaping](https://github.com/actions/toolkit/blob/master/packages/core/src/command.ts). */
export function escapeAnnotationData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

export function escapeAnnotationProperty(value: string): string {
  return escapeAnnotationData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

export const MERMAID_MAX_EDGES = 50;

export interface MermaidOpts {
  rows: Record<string, unknown>[];
  recipeId: string | undefined;
}

export interface DiffOpts {
  rows: Record<string, unknown>[];
  projectRoot: string;
}

export interface DiffLine {
  type: "remove" | "add";
  text: string;
}

export interface DiffHunk {
  old_start: number;
  old_count: number;
  new_start: number;
  new_count: number;
  lines: DiffLine[];
  ambiguity_count: number;
}

export interface DiffFile {
  file_path: string;
  hunks: DiffHunk[];
  stale?: boolean;
  missing?: boolean;
  warnings?: string[];
}

export interface DiffJsonPayload {
  files: DiffFile[];
  warnings: string[];
  summary: {
    files: number;
    hunks: number;
    insertions: number;
    deletions: number;
    skipped: number;
  };
}

export function formatMermaid(opts: MermaidOpts): string {
  if (opts.rows.length > MERMAID_MAX_EDGES) {
    const recipe = opts.recipeId ?? "(ad-hoc SQL)";
    throw new Error(
      `[mermaid] ${recipe} produced ${opts.rows.length} edges (> ${MERMAID_MAX_EDGES}). ` +
        `Auto-truncation is out of scope (would be a verdict, not an output mode). ` +
        `Scope the input via 'LIMIT ${MERMAID_MAX_EDGES}', '--via <backend>' (impact), or 'WHERE from_path LIKE …' (recipe / ad-hoc).`,
    );
  }

  const ids = new Map<string, string>();
  let nextId = 0;
  function nodeId(name: string): string {
    const cached = ids.get(name);
    if (cached !== undefined) return cached;
    const id = `n${nextId++}`;
    ids.set(name, id);
    return id;
  }

  const lines: string[] = ["flowchart LR"];
  const seen = new Set<string>();
  for (const row of opts.rows) {
    const from = readString(row, "from");
    const to = readString(row, "to");
    if (from === undefined || to === undefined) continue;

    const fromId = nodeId(from);
    const toId = nodeId(to);
    if (!seen.has(from)) {
      lines.push(`  ${fromId}[${quoteMermaidLabel(from)}]`);
      seen.add(from);
    }
    if (!seen.has(to)) {
      lines.push(`  ${toId}[${quoteMermaidLabel(to)}]`);
      seen.add(to);
    }

    const labelRaw = row["label"];
    const label =
      typeof labelRaw === "string" && labelRaw.length > 0
        ? `|${quoteMermaidLabel(labelRaw)}|`
        : "";
    lines.push(`  ${fromId} --> ${label} ${toId}`.replace(/\s+$/, ""));
  }
  return lines.join("\n");
}

export function buildDiffJson(opts: DiffOpts): DiffJsonPayload {
  const files = new Map<string, DiffFile>();
  const warnings: string[] = [];
  const resolvedRoot = resolve(opts.projectRoot);

  const pending = new Map<
    string,
    { file: DiffFile; rows: { lineStart: number; edit: LineEdit }[] }
  >();

  for (const row of opts.rows) {
    const filePath = readString(row, "file_path");
    const lineStart = readPositiveInt(row, "line_start");
    const before = readString(row, "before_pattern");
    const after = readDiffAfterPattern(row);
    if (
      filePath === undefined ||
      lineStart === undefined ||
      before === undefined ||
      after === undefined
    ) {
      continue;
    }

    if (pathEscapesProjectRoot(resolvedRoot, filePath)) {
      const file = ensureDiffFile(files, filePath);
      markSkipped(
        file,
        warnings,
        "missing",
        `${filePath}: path escapes project root`,
      );
      continue;
    }

    const canonicalPath = canonicalizeProjectFilePath(resolvedRoot, filePath);
    const file = ensureDiffFile(files, canonicalPath);
    const columnStart = readDiffColumnStart(row);
    const bucket = pending.get(canonicalPath);
    const queued = {
      lineStart,
      edit: {
        before_pattern: before,
        after_pattern: after,
        column_start: columnStart,
      },
    };
    if (bucket === undefined) {
      pending.set(canonicalPath, { file, rows: [queued] });
    } else {
      bucket.rows.push(queued);
    }
  }

  for (const [canonicalPath, { file, rows }] of pending) {
    let source: string;
    try {
      source = readFileSync(join(resolvedRoot, canonicalPath), "utf8");
    } catch {
      markSkipped(
        file,
        warnings,
        "missing",
        `${canonicalPath}: missing or unreadable`,
      );
      continue;
    }
    const lines = source.split(/\r?\n/);
    const perLine = new Map<
      number,
      { actual: string; claims: LineEditClaim[]; patterns: Set<string> }
    >();
    const entries = rows.map(({ lineStart, edit }) => {
      const actual = lines[lineStart - 1];
      let line = perLine.get(lineStart);
      if (line === undefined && actual !== undefined) {
        line = { actual, claims: [], patterns: new Set() };
        perLine.set(lineStart, line);
      }
      return { lineStart, edit, line };
    });
    const outcomes = new Map(
      orderForClaim(entries, (entry) => entry.edit.column_start).map(
        (entry) => [
          entry,
          entry.line &&
            claimLineEdit(entry.line.actual, entry.edit, entry.line.claims),
        ],
      ),
    );
    for (const entry of entries) {
      const { lineStart, edit, line } = entry;
      const outcome = outcomes.get(entry);
      if (
        line === undefined ||
        outcome === undefined ||
        outcome.kind === "not-found"
      ) {
        markSkipped(
          file,
          warnings,
          "stale",
          `${canonicalPath}:${lineStart}: stale line range`,
        );
        continue;
      }
      if (outcome.kind === "already-claimed") {
        markSkipped(
          file,
          warnings,
          "stale",
          `${canonicalPath}:${lineStart}: duplicate edit on same line (every ${JSON.stringify(edit.before_pattern)} occurrence is already claimed)`,
        );
        continue;
      }
      line.patterns.add(edit.before_pattern);
    }

    for (const [lineStart, { actual, claims, patterns }] of perLine) {
      if (claims.length === 0) continue;
      const updated = applyLineClaims(actual, claims);
      let ambiguityCount = 0;
      let occurrenceTotal = 0;
      for (const before of patterns) {
        const columns = occurrenceColumns(actual, before);
        occurrenceTotal += columns.length;
        const isEdited = (start: number) =>
          claims.some(
            (c) =>
              start < c.column_end && c.column_start < start + before.length,
          );
        ambiguityCount += columns.filter((start) => !isEdited(start)).length;
      }
      if (ambiguityCount > 0) {
        warnings.push(
          `${canonicalPath}:${lineStart}: before_pattern appears ${occurrenceTotal} times on line; ${ambiguityCount} unaddressed (rows edit their addressed occurrences only)`,
        );
      }
      file.hunks.push({
        old_start: lineStart,
        old_count: 1,
        new_start: lineStart,
        new_count: 1,
        lines: [
          { type: "remove", text: actual },
          { type: "add", text: updated },
        ],
        ambiguity_count: ambiguityCount,
      });
    }
  }

  const fileList = [...files.values()];
  let hunks = 0;
  let insertions = 0;
  let deletions = 0;
  let skipped = 0;
  for (const file of fileList) {
    hunks += file.hunks.length;
    for (const hunk of file.hunks) {
      insertions += hunk.lines.filter((l) => l.type === "add").length;
      deletions += hunk.lines.filter((l) => l.type === "remove").length;
    }
    if (file.stale === true || file.missing === true) skipped++;
  }

  return {
    files: fileList,
    warnings,
    summary: {
      files: fileList.filter((f) => f.hunks.length > 0).length,
      hunks,
      insertions,
      deletions,
      skipped,
    },
  };
}

export function formatDiff(opts: DiffOpts): string {
  const payload = buildDiffJson(opts);
  const lines: string[] = [];
  // External: git apply skips lines before the first file header.
  for (const warning of payload.warnings) {
    lines.push(`# WARNING: ${warning}`);
  }
  for (const file of payload.files) {
    if (file.hunks.length === 0) continue;
    lines.push(`--- a/${file.file_path}`);
    lines.push(`+++ b/${file.file_path}`);
    for (const hunk of file.hunks) {
      lines.push(
        `@@ -${hunk.old_start},${hunk.old_count} +${hunk.new_start},${hunk.new_count} @@`,
      );
      for (const line of hunk.lines) {
        lines.push(`${line.type === "remove" ? "-" : "+"}${line.text}`);
      }
    }
  }
  return lines.join("\n");
}

export function formatDiffJson(opts: DiffOpts): string {
  return JSON.stringify(buildDiffJson(opts), null, 2);
}

function ensureDiffFile(
  files: Map<string, DiffFile>,
  filePath: string,
): DiffFile {
  const existing = files.get(filePath);
  if (existing !== undefined) return existing;
  const next: DiffFile = { file_path: filePath, hunks: [] };
  files.set(filePath, next);
  return next;
}

function markSkipped(
  file: DiffFile,
  warnings: string[],
  kind: "stale" | "missing",
  warning: string,
): void {
  if (kind === "stale") file.stale = true;
  else file.missing = true;
  if (file.warnings === undefined) file.warnings = [];
  file.warnings.push(warning);
  warnings.push(warning);
}

function readString(
  row: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readDiffColumnStart(row: Record<string, unknown>): number | undefined {
  const value = row["column_start"];
  if (value === undefined || value === null) return undefined;
  return typeof value === "number" ? value : Number.NaN;
}

function readDiffAfterPattern(
  row: Record<string, unknown>,
): string | undefined {
  const value = row["after_pattern"];
  return typeof value === "string" ? value : undefined;
}

function readPositiveInt(
  row: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = row[key];
  return Number.isInteger(value) && typeof value === "number" && value > 0
    ? value
    : undefined;
}

function quoteMermaidLabel(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** External: [GitHub Actions workflow commands](https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions#setting-an-error-message). */
export function formatAnnotations(opts: AnnotationsOpts): string {
  const level = opts.level ?? "notice";
  const lines: string[] = [];
  for (const row of opts.rows) {
    const path = locationPath(row);
    if (path === undefined && opts.messagePrefix === undefined) continue;
    const line = positiveNumber(row["line_start"]);
    const params: string[] = [];
    if (path !== undefined) {
      params.push(`file=${escapeAnnotationProperty(path)}`);
      if (line !== undefined) params.push(`line=${line}`);
    }
    const isGate = opts.messagePrefix !== undefined;
    const rowMessage = buildMessageText(row, { isGate });
    const base =
      opts.messagePrefix === undefined
        ? rowMessage
        : `${opts.messagePrefix}: ${rowMessage}`;
    const text = isGate ? `${base}${signalIdSuffix(row)}` : base;
    const message = escapeAnnotationData(text.replace(/\s+/g, " ").trim());
    const properties = params.length === 0 ? "" : ` ${params.join(",")}`;
    lines.push(`::${level}${properties}::${message}`);
  }
  return lines.join("\n");
}
