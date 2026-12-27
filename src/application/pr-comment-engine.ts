import type { ChangeFacts } from "./change-facts";
import {
  CHANGES_COMMAND,
  describeChanges,
  describeCycle,
  isWithoutFacts,
} from "./change-facts-markdown";
import { firstRows, fitComment } from "./fit-comment";
import type { CommentParts, CommentRows } from "./fit-comment";
import { describeGateCount, describeGateNotices } from "./gate-changes";
import type { CountedGate, GateEnvelope } from "./gate-engine";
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
  properties?: { count?: number };
}

interface SarifNotification {
  message: { text: string };
}

interface SarifDocument {
  version: string;
  runs: Array<{
    tool: { driver: { name: string; rules: SarifRule[] } };
    invocations?: Array<{
      toolExecutionNotifications?: SarifNotification[];
      toolConfigurationNotifications?: SarifNotification[];
    }>;
    results: SarifResult[];
  }>;
}

const GATE_COMMAND = "codemap gate --json";

interface CommentSection {
  parts: CommentParts;
  command: string | undefined;
  isEmpty: boolean;
}

export interface RenderedComment {
  markdown: string;
  is_empty: boolean;
}

export function renderReports(reports: readonly unknown[]): RenderedComment {
  const withGates = reports.filter((report) => !isWithoutGates(report));
  const shown = withGates.length > 0 ? withGates : reports;
  const inGates = new Set(shown.flatMap(settingsNamedByGates));
  const [first, ...others] = shown
    .toSorted((a, b) => Number(hasFailedGate(b)) - Number(hasFailedGate(a)))
    .map((report) => describeReport(report, inGates));
  if (first === undefined) throw new Error("no report to render.");
  const parts: CommentParts = [
    ...first.parts,
    ...others.flatMap((section) => ["", ...section.parts]),
  ];
  return {
    markdown: fitComment(parts, first.command),
    is_empty: [first, ...others].every(({ isEmpty }) => isEmpty),
  };
}

const hasKey = <Key extends string>(
  report: unknown,
  key: Key,
): report is Record<Key, unknown> =>
  typeof report === "object" && report !== null && key in report;

const isGateReport = (report: unknown): report is GateEnvelope =>
  hasKey(report, "gates") && Array.isArray(report.gates);

const isFailed = ({ status }: GateEnvelope["gates"][number]): boolean =>
  status === "fail";

const hasFailedGate = (report: unknown): boolean =>
  isGateReport(report) && report.gates.some(isFailed);

function isWithoutGates(report: unknown): boolean {
  if (!isGateReport(report) || report.gates.length > 0) return false;
  const { changes } = report;
  return changes === undefined || "unread" in changes
    ? true
    : changes.gates.length === 0;
}

const settingsNamedByGates = (report: unknown): string[] =>
  isGateReport(report) && report.changes && "gates" in report.changes
    ? report.changes.settings
    : [];

function describeReport(
  report: unknown,
  namedByGates: ReadonlySet<string>,
): CommentSection {
  if (isGateReport(report)) return describeGates(report);
  if (hasKey(report, "runs") && Array.isArray(report.runs))
    return describeSarif(report as unknown as SarifDocument);
  if (hasKey(report, "declarations") && hasKey(report, "lost_last_use")) {
    const all = report as unknown as ChangeFacts;
    const settings = all.changed_settings?.filter(
      (name) => !namedByGates.has(name),
    );
    const facts = { ...all, changed_settings: settings ?? null };
    return {
      parts: describeChanges(facts),
      command: CHANGES_COMMAND,
      isEmpty: isWithoutFacts(facts),
    };
  }
  if (hasKey(report, "error") && typeof report.error === "string") {
    return {
      parts: [`## codemap could not finish\n\n${code(report.error)}`],
      command: undefined,
      isEmpty: false,
    };
  }
  throw new Error(
    "a report must be the output of `codemap changes --json`, `codemap gate --json`, or a command with `--format sarif`.",
  );
}

function describeSarif(doc: SarifDocument): CommentSection {
  const parts: CommentParts = ["## codemap findings", ""];

  const { runs } = doc;
  const invocations = runs.flatMap((run) => run.invocations ?? []);
  const errors = invocations.flatMap(
    (run) => run.toolExecutionNotifications ?? [],
  );
  if (errors.length > 0) {
    parts.push(
      ...errors.map(({ message }) => `- ❌ ${code(message.text)}`),
      "",
    );
  }
  const notices = invocations.flatMap(
    (run) => run.toolConfigurationNotifications ?? [],
  );
  if (notices.length > 0) {
    parts.push(...notices.map(({ message }) => `- ${code(message.text)}`), "");
  }

  const results = runs.flatMap((run) => run.results ?? []);
  const [firstResult] = results;
  if (firstResult === undefined) {
    if (errors.length === 0) parts.push("✅ No findings.");
    const isEmpty = errors.length + notices.length === 0;
    return { parts, command: undefined, isEmpty };
  }

  const byRule = Map.groupBy(results, ({ ruleId }) => ruleId);
  const gateRules = new Map(
    runs
      .flatMap((run) => run.tool?.driver?.rules ?? [])
      .filter(({ id }) => id.startsWith("codemap.gate."))
      .map((rule) => [rule.id, rule]),
  );
  const countOf = (ruleId: string, rows: readonly SarifResult[]): number =>
    gateRules.get(ruleId)?.properties?.count ?? rows.length;
  parts.push(
    [...byRule]
      .map(([ruleId, rows]) => `${code(ruleId)}: ${countOf(ruleId, rows)}`)
      .join(" · "),
    "",
  );

  for (const [ruleId, ruleResults] of byRule) {
    parts.push(`### ${code(ruleId)} (${countOf(ruleId, ruleResults)})`, "");
    const limit = gateRules.get(ruleId)?.fullDescription?.text;
    if (limit !== undefined) parts.push(code(limit), "");
    parts.push(
      `<details><summary>${ruleResults.length} row${ruleResults.length === 1 ? "" : "s"}</summary>`,
      "",
      firstRows(ruleResults, formatSarifLine, commandOf(ruleId)),
      "",
      "</details>",
      "",
    );
  }
  return { parts, command: commandOf(firstResult.ruleId), isEmpty: false };
}

function commandOf(ruleId: string): string | undefined {
  if (ruleId.startsWith("codemap.gate.")) return GATE_COMMAND;
  const [, recipe] = /^codemap\.(?!adhoc$)(.+)$/.exec(ruleId) ?? [];
  return recipe && `codemap query --recipe ${recipe} --json`;
}

function formatGateRow(row: Record<string, unknown>): string {
  const text = (column: string): string | undefined =>
    row[column] == null ? undefined : String(row[column]);
  const path = text("file_path") ?? text("path") ?? text("to_path");
  const fromPath = text("from_path");
  const name = text("name");
  const kind = text("kind");
  const lineStart = row["line_start"];
  const suffix = codeSuffix(signalIdSuffix(row));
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

type ReportedGate = GateEnvelope["gates"][number];

function describeGates(result: GateEnvelope): CommentSection {
  const { status, gates, changes } = result;
  const failed = gates.filter(isFailed);
  const passed = gates.filter((gate) => !isFailed(gate));
  const notices = describeGateNotices(result);
  const parts: CommentParts = [
    `## codemap gates\n\nStatus: ${status}`,
    ...failed.flatMap(describeGate),
    ...(notices.length > 0
      ? ["", ...notices.map((notice) => `- ${code(notice)}`)]
      : []),
    ...passed.flatMap(describeGate),
  ];
  const isChanged =
    changes !== undefined &&
    "gates" in changes &&
    changes.gates.length + changes.settings.length > 0;
  return {
    parts,
    command: GATE_COMMAND,
    isEmpty: failed.length === 0 && !isChanged,
  };
}

function describeGate(gate: ReportedGate): (string | CommentRows)[] {
  const heading = ["", `### ${code(gate.name)}`, ""];
  const verdict = `${gate.status} (${gate.level})`;
  if ("error" in gate) {
    return [...heading, `${verdict}: can't run: ${code(gate.error)}`];
  }
  const counted = [...heading, `${verdict}: ${describeGateCount(gate)}`];
  if (!isFailed(gate)) return counted;
  const message = gate.message === undefined ? [] : ["", code(gate.message)];
  return [...counted, ...message, "", gateRows(gate.rows)];
}

function gateRows(rows: CountedGate["rows"]): CommentRows {
  if (rows.length === 0 || !rows.every(isCycleRow)) {
    return firstRows(rows, formatGateRow, GATE_COMMAND);
  }
  const cycles = Map.groupBy(rows, ({ cycle_id }) => cycle_id);
  return firstRows(
    [...cycles.values()].map(([row]) => row!),
    formatCycle,
    GATE_COMMAND,
  );
}

interface CycleRow {
  [column: string]: unknown;
  cycle_id: number;
  cycle_size: number;
  kind: string;
  path: string;
}

const isCycleRow = (row: Record<string, unknown>): row is CycleRow =>
  typeof row["cycle_id"] === "number" &&
  typeof row["cycle_size"] === "number" &&
  typeof row["path"] === "string";

const formatCycle = (row: CycleRow): string =>
  `${describeCycle({ kind: row.kind, files: row.cycle_size, path: row.path })}${codeSuffix(signalIdSuffix(row))}`;

export function renderGateComment(result: GateEnvelope): string {
  return fitComment(describeGates(result).parts, GATE_COMMAND);
}

function sarifPath(uri: string | undefined): string | undefined {
  if (uri === undefined) return undefined;
  try {
    return decodeURIComponent(uri);
  } catch {
    return uri;
  }
}
