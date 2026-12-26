import { firstRows, fitComment } from "./fit-comment";
import type { CommentParts } from "./fit-comment";
import { describeGateCount } from "./gate-changes";
import type { GateEnvelope } from "./gate-engine";
import { code } from "./markdown-code";
import { signalIdSuffix } from "./output-formatters";

interface SarifResult {
  ruleId: string;
  level?: string;
  message: { text: string };
  locations?: Array<{
    physicalLocation: {
      artifactLocation: { uri: string };
      region?: { startLine?: number; endLine?: number };
    };
  }>;
  partialFingerprints?: Record<string, unknown>;
  properties?: Record<string, unknown>;
}

interface SarifRule {
  id: string;
  name: string;
  shortDescription?: { text: string };
  fullDescription?: { text: string };
}

interface SarifDocument {
  version: string;
  runs: Array<{
    tool: { driver: { name: string; rules: SarifRule[] } };
    invocations?: Array<{
      toolConfigurationNotifications?: Array<{ message: { text: string } }>;
    }>;
    results: SarifResult[];
  }>;
}

interface AuditDelta {
  base: { source: string; ref?: string; sha?: string; name?: string };
  added: Record<string, unknown>[];
  removed: Record<string, unknown>[];
}

interface AuditEnvelope {
  head: { sha?: string; commit?: string };
  deltas: Record<string, AuditDelta>;
}

const AUDIT_COMMAND = "codemap audit --json";
const GATE_COMMAND = "codemap gate --json";

export interface RenderedComment {
  markdown: string;
  findings_count: number;
  kind: "audit" | "sarif" | "empty";
}

export function detectCommentInputShape(
  obj: unknown,
): "audit" | "sarif" | "empty" | "unknown" {
  if (typeof obj !== "object" || obj === null) return "unknown";
  const o = obj as Record<string, unknown>;
  if (Array.isArray(o["runs"])) return "sarif";
  if (typeof o["deltas"] === "object" && o["deltas"] !== null) return "audit";
  if (Object.keys(o).length === 0) return "empty";
  return "unknown";
}

export function renderAuditComment(envelope: AuditEnvelope): RenderedComment {
  const lines: CommentParts = ["## codemap audit", ""];

  const deltaEntries = Object.entries(envelope.deltas);
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const [, delta] of deltaEntries) {
    totalAdded += delta.added.length;
    totalRemoved += delta.removed.length;
  }

  if (totalAdded === 0 && totalRemoved === 0) {
    lines.push("✅ No structural drift across audited deltas.");
    return {
      markdown: fitComment(lines),
      findings_count: 0,
      kind: "audit",
    };
  }

  const summaryParts = deltaEntries
    .map(([key, delta]) => {
      const a = delta.added.length;
      const r = delta.removed.length;
      if (a === 0 && r === 0) return null;
      return `**${key}**: +${a} / -${r}`;
    })
    .filter((s): s is string => s !== null);
  lines.push(summaryParts.join(" · "));
  lines.push("");

  for (const [key, delta] of deltaEntries) {
    if (delta.added.length === 0 && delta.removed.length === 0) continue;
    lines.push(`### ${key}`);
    lines.push("");
    lines.push(`Baseline: ${describeBase(delta.base)}`);
    lines.push("");
    if (delta.added.length > 0) {
      lines.push(`<details><summary>➕ ${delta.added.length} added</summary>`);
      lines.push("");
      lines.push(firstRows(delta.added, formatRowLine, AUDIT_COMMAND));
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
    if (delta.removed.length > 0) {
      lines.push(
        `<details><summary>➖ ${delta.removed.length} removed</summary>`,
      );
      lines.push("");
      lines.push(firstRows(delta.removed, formatRowLine, AUDIT_COMMAND));
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }
  }

  return {
    markdown: fitComment(lines, AUDIT_COMMAND),
    findings_count: totalAdded,
    kind: "audit",
  };
}

export function renderSarifComment(doc: SarifDocument): RenderedComment {
  const lines: CommentParts = ["## codemap findings", ""];

  const runs = doc.runs ?? [];
  const notices = runs
    .flatMap((run) => run.invocations ?? [])
    .flatMap((run) => run.toolConfigurationNotifications ?? []);
  if (notices.length > 0) {
    lines.push(...notices.map(({ message }) => `- ${code(message.text)}`), "");
  }

  const results = runs.flatMap((run) => run.results ?? []);
  const [firstResult] = results;
  if (firstResult === undefined) {
    lines.push("✅ No findings.");
    return {
      markdown: fitComment(lines),
      findings_count: 0,
      kind: "sarif",
    };
  }

  const byRule = new Map<string, SarifResult[]>();
  for (const r of results) {
    const list = byRule.get(r.ruleId) ?? [];
    list.push(r);
    byRule.set(r.ruleId, list);
  }

  const gateCounts = new Map(
    runs
      .flatMap((run) => run.tool?.driver?.rules ?? [])
      .filter(({ id }) => id.startsWith("codemap.gate."))
      .map(({ id, fullDescription }) => [id, fullDescription?.text]),
  );
  const summaryParts: string[] = [];
  for (const [ruleId, ruleResults] of byRule) {
    summaryParts.push(`${code(ruleId)}: ${ruleResults.length}`);
  }
  lines.push(summaryParts.join(" · "));
  lines.push("");

  for (const [ruleId, ruleResults] of byRule) {
    lines.push(`### ${code(ruleId)} (${ruleResults.length})`);
    lines.push("");
    const count = gateCounts.get(ruleId);
    if (count !== undefined) lines.push(code(count), "");
    lines.push(
      `<details><summary>${ruleResults.length} finding${ruleResults.length === 1 ? "" : "s"}</summary>`,
    );
    lines.push("");
    lines.push(firstRows(ruleResults, formatSarifLine, commandOf(ruleId)));
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  return {
    markdown: fitComment(lines, commandOf(firstResult.ruleId)),
    findings_count: results.length,
    kind: "sarif",
  };
}

function commandOf(ruleId: string): string | undefined {
  if (ruleId.startsWith("codemap.gate.")) return GATE_COMMAND;
  if (ruleId.startsWith("codemap.audit.")) return AUDIT_COMMAND;
  const [, recipe] = /^codemap\.(?!adhoc$)(.+)$/.exec(ruleId) ?? [];
  return recipe && `codemap query --recipe ${recipe} --json`;
}

function describeBase(base: AuditDelta["base"]): string {
  if (base.source === "ref") {
    return `${code(base.ref ?? "(unknown ref)")} (${(base.sha ?? "").slice(0, 8)})`;
  }
  if (base.source === "baseline") {
    return `saved baseline ${code(base.name ?? "(unknown)")}`;
  }
  return code(base.source);
}

function formatRowLine(row: Record<string, unknown>, isGate = false): string {
  const text = (column: string): string | undefined =>
    row[column] == null ? undefined : String(row[column]);
  const path = text("file_path") ?? text("path") ?? text("to_path");
  const fromPath = text("from_path");
  const name = text("name");
  const kind = text("kind");
  const lineStart = row["line_start"];
  const suffix = isGate ? codeSuffix(signalIdSuffix(row)) : "";
  if (fromPath !== undefined && path !== undefined) {
    return `${code(fromPath)} → ${code(path)}${suffix}`;
  }
  if (path !== undefined) {
    const loc =
      typeof lineStart === "number" && lineStart > 0
        ? `${path}:${lineStart}`
        : path;
    if (name !== undefined) {
      const nameLabel =
        kind === undefined ? code(name) : `${code(name)} (${code(kind)})`;
      return `${nameLabel} — ${code(loc)}${suffix}`;
    }
    return `${code(loc)}${suffix}`;
  }
  return code(JSON.stringify(row));
}

function sarifSignalSuffix(r: SarifResult): string {
  if (!r.ruleId?.startsWith("codemap.gate.")) return "";
  const signal = r.partialFingerprints?.["signal_id"];
  return typeof signal === "string" && signal.length > 0 ? ` ${signal}` : "";
}

function formatSarifLine(r: SarifResult): string {
  const loc = r.locations?.[0]?.physicalLocation;
  const uri = sarifPath(loc?.artifactLocation?.uri);
  const startLine = loc?.region?.startLine;
  const where =
    uri === undefined
      ? ""
      : startLine === undefined
        ? ` — ${code(uri)}`
        : ` — ${code(`${uri}:${startLine}`)}`;
  return `${code(r.message.text)}${where}${codeSuffix(sarifSignalSuffix(r))}`;
}

const codeSuffix = (text: string): string =>
  text === "" ? "" : ` ${code(text.trim())}`;

export function renderGateComment(
  status: GateEnvelope["status"],
  orderedGates: GateEnvelope["gates"],
  notices: readonly string[],
): string {
  const lines: CommentParts = [`## codemap gates\n\nStatus: ${status}`];
  if (notices.length > 0)
    lines.push("", ...notices.map((notice) => `- ${code(notice)}`));
  for (const gate of orderedGates) {
    lines.push(
      "",
      `### ${code(gate.name)}`,
      "",
      `${gate.status} (${gate.level}): ${describeGateCount(gate)}`,
    );
    if (gate.status === "pass") continue;
    lines.push(
      "",
      firstRows(gate.rows, (row) => formatRowLine(row, true), GATE_COMMAND),
    );
  }
  return fitComment(lines, GATE_COMMAND);
}

function sarifPath(uri: string | undefined): string | undefined {
  if (uri === undefined) return undefined;
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}
