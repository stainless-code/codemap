/**
 * Phase 1 validates every row against current disk; phase 2 (gated on
 * `!dryRun && conflicts.length === 0`) writes each modified file via
 * sibling temp + `rename` for crash-safe per-file atomicity. Full design
 * (Q1–Q10 locks, semantics, exit codes) at
 * [`docs/architecture.md`](../../docs/architecture.md) § Apply wiring.
 *
 * - **Phase-2 I/O failures are NOT transactional across files.** Q2 (c)
 *   guarantees no partial state when phase 1 collects a conflict — phase 2
 *   doesn't run. But once phase 2 starts, a `writeFileSync` / `renameSync`
 *   crash on file N leaves files `1..N-1` already renamed with no rollback.
 * - **Evidence anchors.** A row that carries `evidence_hash` (a decision
 *   surface row, [#337](https://github.com/stainless-code/codemap/issues/337))
 *   is recomputed against the current index and refused when the hash no
 *   longer matches ([#341](https://github.com/stainless-code/codemap/issues/341))
 *   — see {@link checkEvidence}. Rows without the column are untouched.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { TextDecoder } from "node:util";

import { hashContent } from "../hash";
import { applyLineClaims, claimLineEdit, orderForClaim } from "../line-edits";
import type { LineEditClaim } from "../line-edits";
import {
  canonicalFsPath,
  canonicalizeProjectFilePath,
  isWithinProjectRoot,
  pathTraversesSymlinkOutsideRoot,
} from "../path-containment";
import { computeEvidenceHash, referencedFiles } from "./decision-surface";

export interface ApplyInputRow extends Record<string, unknown> {
  file_path: string;
  line_start: number;
  before_pattern: string;
  after_pattern: string;
  column_start?: number;
  if_hash?: string;
  signal_id?: string;
  evidence_hash?: string;
}

export interface ApplyDiffPayloadOpts {
  rows: Record<string, unknown>[];
  projectRoot: string;
  dryRun: boolean;
  indexedContentHash?: (filePath: string) => string | undefined;
  beforeWrite?: (files: string[]) => void;
}

export interface ApplyFile {
  file_path: string;
  rows_applied: number;
  warnings?: string[];
}

export interface ConflictRow {
  file_path: string;
  line_start: number;
  before_pattern: string;
  actual_at_line: string;
  reason: ConflictReason;
  signal_id?: string;
}

export type ConflictReason =
  | "file missing"
  | "line out of range"
  | "line content drifted"
  | "path escapes project root"
  | "path is a symlink"
  | "path targets Git metadata"
  | "file content changed since rows were computed"
  | "file is not valid UTF-8"
  | "invalid if_hash"
  | "invalid column_start"
  | "duplicate edit on same line"
  | "evidence stale"
  | "evidence unverifiable"
  | "invalid evidence_hash";

const EVIDENCE_REASONS: ReadonlySet<ConflictReason> = new Set<ConflictReason>([
  "evidence stale",
  "evidence unverifiable",
]);

function evidenceHint(conflicts: readonly ConflictRow[]): string | undefined {
  const refused = conflicts.filter((c) => EVIDENCE_REASONS.has(c.reason));
  if (refused.length === 0) return undefined;
  if (refused.some((c) => c.reason === "evidence unverifiable")) {
    return `codemap apply: ${refused.length} row(s) carry an evidence_hash this run cannot check — no index is available, or a cited path is not an indexed file. Build or refresh the index with \`codemap\`; if a cited path is spelled differently from the index (e.g. \`./src/a.ts\` for \`src/a.ts\`), fix the recipe to emit indexed project-relative paths. Then re-run the recipe and apply the fresh rows.`;
  }
  return `codemap apply: ${refused.length} row(s) are anchored to evidence that changed. Re-run the recipe (or \`codemap query --surface\`) against the current index and apply the fresh rows.`;
}

export interface SkippedUseRow {
  file_path: string;
  line_start: number;
}

export interface ApplyJsonPayload {
  mode: "dry-run" | "apply";
  applied: boolean;
  files: ApplyFile[];
  conflicts: ConflictRow[];
  skipped_uses?: SkippedUseRow[];
  hint?: string;
  passes?: number;
  terminated_by?: "empty" | "cap" | "conflicts" | "complete";
  summary: {
    files: number;
    files_modified: number;
    rows: number;
    rows_applied: number;
    conflicts: number;
    files_with_conflicts: number;
  };
}

interface PendingEdit {
  line_start: number;
  before_pattern: string;
  signal_id: string | undefined;
  claim: LineEditClaim;
}

interface SequencedConflict extends ConflictRow {
  seq: number;
}

interface ReadyRow {
  seq: number;
  signalId: string | undefined;
  canonicalPath: string;
  lineStart: number;
  before: string;
  after: string;
  columnStart: number | undefined;
  actual: string;
}

export function applyDiffPayload(opts: ApplyDiffPayloadOpts): ApplyJsonPayload {
  const { rows, projectRoot, dryRun } = opts;

  const sequencedConflicts: SequencedConflict[] = [];
  const pending = new Map<string, PendingEdit[]>();
  const sourceCache = new Map<string, { source: string; hash: string }>();
  const resolvedRoot = resolve(projectRoot);
  const realRoot = canonicalFsPath(resolvedRoot);
  const ready: ReadyRow[] = [];
  let rowSeq = 0;
  let validRows = 0;
  const distinctInputFiles = new Set<string>();

  for (const input of rows) {
    const seq = rowSeq++;
    const { row, signalId, evidenceHash } = readEvidenceAnchor(input);
    const filePath = readString(row, "file_path");
    const lineStart = readPositiveInt(row, "line_start");
    const before = readString(row, "before_pattern");
    const after = readStringAllowEmpty(row, "after_pattern");
    const column = readColumnStart(row, "column_start");
    if (
      filePath === undefined ||
      lineStart === undefined ||
      before === undefined ||
      after === undefined
    ) {
      continue;
    }
    validRows++;
    const target = resolveApplyTarget(resolvedRoot, realRoot, filePath);
    const canonicalPath = target.path;
    distinctInputFiles.add(canonicalPath);
    const conflict = (reason: ConflictReason, actual_at_line = "") => {
      sequencedConflicts.push({
        file_path: target.ok ? canonicalPath : filePath,
        line_start: lineStart,
        before_pattern: before,
        actual_at_line,
        reason,
        seq,
        ...(signalId === undefined ? {} : { signal_id: signalId }),
      });
    };
    if (!target.ok) {
      conflict(target.reason);
      continue;
    }
    if (!column.ok) {
      conflict("invalid column_start");
      continue;
    }
    const columnStart = column.value;

    let cached = sourceCache.get(canonicalPath);
    if (cached === undefined) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(resolve(realRoot, canonicalPath));
      } catch {
        conflict("file missing");
        continue;
      }
      let source: string;
      try {
        source = new TextDecoder("utf-8", {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
      } catch {
        conflict("file is not valid UTF-8");
        continue;
      }
      cached = { source, hash: hashContent(source) };
      sourceCache.set(canonicalPath, cached);
    }

    const explicitHash = row.if_hash;
    if (
      explicitHash !== undefined &&
      (typeof explicitHash !== "string" ||
        !/^[a-f0-9]{64}$/i.test(explicitHash))
    ) {
      conflict("invalid if_hash");
      continue;
    }
    const expectedHash =
      explicitHash?.toLowerCase() ??
      opts.indexedContentHash?.(target.inputPath) ??
      (canonicalPath === target.inputPath
        ? undefined
        : opts.indexedContentHash?.(canonicalPath));
    if (expectedHash !== undefined && expectedHash !== cached.hash) {
      conflict("file content changed since rows were computed");
      continue;
    }
    const { source } = cached;
    const lines = source.split(/\r?\n/);
    const actual = lines[lineStart - 1];
    if (actual === undefined) {
      sequencedConflicts.push({
        file_path: canonicalPath,
        line_start: lineStart,
        before_pattern: before,
        actual_at_line: "",
        reason: "line out of range",
        seq,
        ...(signalId === undefined ? {} : { signal_id: signalId }),
      });
      continue;
    }
    if (!actual.includes(before)) {
      sequencedConflicts.push({
        file_path: canonicalPath,
        line_start: lineStart,
        before_pattern: before,
        actual_at_line: actual,
        reason: "line content drifted",
        seq,
        ...(signalId === undefined ? {} : { signal_id: signalId }),
      });
      continue;
    }

    if (evidenceHash !== undefined) {
      const evidence = checkEvidence({
        row,
        recorded: evidenceHash,
        indexedContentHash: opts.indexedContentHash,
      });
      if (!evidence.ok) {
        conflict(evidence.reason);
        continue;
      }
    }

    ready.push({
      seq,
      signalId,
      canonicalPath,
      lineStart,
      before,
      after,
      columnStart,
      actual,
    });
  }

  const readyByLine = new Map<string, ReadyRow[]>();
  for (const entry of ready) {
    const key = JSON.stringify([entry.canonicalPath, entry.lineStart]);
    const bucket = readyByLine.get(key);
    if (bucket === undefined) {
      readyByLine.set(key, [entry]);
    } else {
      bucket.push(entry);
    }
  }
  for (const bucket of readyByLine.values()) {
    const claimsForLine: LineEditClaim[] = [];
    for (const entry of orderForClaim(bucket, (row) => row.columnStart)) {
      const outcome = claimLineEdit(
        entry.actual,
        {
          before_pattern: entry.before,
          after_pattern: entry.after,
          column_start: entry.columnStart,
        },
        claimsForLine,
      );
      if (outcome.kind === "not-found") {
        sequencedConflicts.push({
          file_path: entry.canonicalPath,
          line_start: entry.lineStart,
          before_pattern: entry.before,
          actual_at_line: entry.actual,
          reason: "line content drifted",
          seq: entry.seq,
          ...(entry.signalId === undefined
            ? {}
            : { signal_id: entry.signalId }),
        });
        continue;
      }
      if (outcome.kind === "already-claimed") {
        sequencedConflicts.push({
          file_path: entry.canonicalPath,
          line_start: entry.lineStart,
          before_pattern: entry.before,
          actual_at_line: entry.actual,
          reason: "duplicate edit on same line",
          seq: entry.seq,
          ...(entry.signalId === undefined
            ? {}
            : { signal_id: entry.signalId }),
        });
        continue;
      }
      const edit: PendingEdit = {
        line_start: entry.lineStart,
        before_pattern: entry.before,
        signal_id: entry.signalId,
        claim: outcome.claim,
      };
      const edits = pending.get(entry.canonicalPath);
      if (edits === undefined) {
        pending.set(entry.canonicalPath, [edit]);
      } else {
        edits.push(edit);
      }
    }
  }

  sequencedConflicts.sort((a, b) => a.seq - b.seq);
  const conflicts: ConflictRow[] = sequencedConflicts.map(
    ({ seq: _seq, ...rest }) => rest,
  );

  const filesWithConflicts = () =>
    new Set(conflicts.map((c) => c.file_path)).size;
  const hint = evidenceHint(conflicts);
  const filesToWrite = [...pending.keys()].sort();
  const findLateConflicts = (file_path: string): ConflictRow[] => {
    const source = readIfThere(resolve(realRoot, file_path));
    if (source === sourceCache.get(file_path)!.source) return [];
    const lines = source?.split(/\r?\n/) ?? [];
    return pending
      .get(file_path)!
      .map(({ line_start, before_pattern, signal_id }) => ({
        file_path,
        line_start,
        before_pattern,
        actual_at_line: lines[line_start - 1] ?? "",
        reason:
          source === undefined
            ? "file missing"
            : "file content changed since rows were computed",
        ...(signal_id === undefined ? {} : { signal_id }),
      }));
  };

  if (conflicts.length === 0) {
    opts.beforeWrite?.(filesToWrite);
    if (!dryRun) conflicts.push(...filesToWrite.flatMap(findLateConflicts));
  }

  if (dryRun || conflicts.length > 0) {
    const files: ApplyFile[] =
      conflicts.length === 0
        ? filesToWrite.map((file_path) => ({ file_path, rows_applied: 0 }))
        : [];
    return {
      mode: dryRun ? "dry-run" : "apply",
      applied: false,
      files,
      conflicts,
      ...(hint === undefined ? {} : { hint }),
      summary: {
        files: distinctInputFiles.size,
        files_modified: 0,
        rows: validRows,
        rows_applied: 0,
        conflicts: conflicts.length,
        files_with_conflicts: filesWithConflicts(),
      },
    };
  }

  const writtenFiles: ApplyFile[] = [];
  let appliedRows = 0;
  for (const filePath of filesToWrite) {
    const edits = pending.get(filePath)!;
    const cachedSource = sourceCache.get(filePath)!.source;
    const fileLines = cachedSource.split("\n");
    const claimsByEditLine = new Map<number, LineEditClaim[]>();
    for (const edit of edits) {
      const lineClaims = claimsByEditLine.get(edit.line_start);
      if (lineClaims === undefined) {
        claimsByEditLine.set(edit.line_start, [edit.claim]);
      } else {
        lineClaims.push(edit.claim);
      }
    }
    for (const [lineStart, lineClaims] of claimsByEditLine) {
      const idx = lineStart - 1;
      const actual = fileLines[idx];
      if (actual === undefined) {
        throw new Error(
          `apply-engine: phase-2 invariant violated at ${filePath}:${lineStart} — phase-1 cache out of sync.`,
        );
      }
      fileLines[idx] = applyLineClaims(actual, lineClaims);
    }

    const newContent = fileLines.join("\n");
    const absPath = resolve(realRoot, filePath);
    const stats = lstatSync(absPath, { throwIfNoEntry: false });
    const tempPath = `${absPath}.codemap-apply-${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tempPath, newContent, "utf8");
    if (stats !== undefined) chmodSync(tempPath, stats.mode & 0o7777);
    const lateConflicts = findLateConflicts(filePath);
    if (lateConflicts.length > 0) {
      rmSync(tempPath);
      conflicts.push(...lateConflicts);
      continue;
    }
    renameSync(tempPath, absPath);

    writtenFiles.push({ file_path: filePath, rows_applied: edits.length });
    appliedRows += edits.length;
  }

  return {
    mode: "apply",
    applied: writtenFiles.length > 0,
    files: writtenFiles,
    conflicts,
    summary: {
      files: distinctInputFiles.size,
      files_modified: writtenFiles.length,
      rows: validRows,
      rows_applied: appliedRows,
      conflicts: conflicts.length,
      files_with_conflicts: filesWithConflicts(),
    },
  };
}

function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

type ApplyTarget =
  | { ok: true; path: string; inputPath: string }
  | { ok: false; path: string; reason: ConflictReason };

function readEvidenceAnchor(input: Record<string, unknown>): {
  row: Record<string, unknown>;
  signalId: string | undefined;
  evidenceHash: string | undefined;
} {
  const signalId =
    typeof input.signal_id === "string" ? input.signal_id : undefined;
  const rawEvidence = input.evidence_hash;
  if (rawEvidence === undefined)
    return { row: input, signalId, evidenceHash: undefined };
  const nested = input.row;
  const nestedRecord =
    typeof nested === "object" && nested !== null && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : undefined;
  const row =
    nestedRecord !== undefined &&
    !hasEditFields(input) &&
    hasEditFields(nestedRecord)
      ? nestedRecord
      : input;
  return {
    row,
    signalId,
    evidenceHash: typeof rawEvidence === "string" ? rawEvidence : "",
  };
}

function hasEditFields(row: Record<string, unknown>): boolean {
  return (
    readString(row, "file_path") !== undefined &&
    readPositiveInt(row, "line_start") !== undefined &&
    readString(row, "before_pattern") !== undefined &&
    readStringAllowEmpty(row, "after_pattern") !== undefined
  );
}

function checkEvidence(opts: {
  row: Record<string, unknown>;
  recorded: string;
  indexedContentHash: ((filePath: string) => string | undefined) | undefined;
}): { ok: true } | { ok: false; reason: ConflictReason } {
  if (!/^[a-f0-9]{64}$/i.test(opts.recorded)) {
    return { ok: false, reason: "invalid evidence_hash" };
  }
  if (opts.indexedContentHash === undefined) {
    return { ok: false, reason: "evidence unverifiable" };
  }
  const fileHashes = new Map<string, string>();
  for (const path of referencedFiles(opts.row)) {
    const hash = opts.indexedContentHash(path);
    if (hash === undefined) {
      return { ok: false, reason: "evidence unverifiable" };
    }
    fileHashes.set(path, hash);
  }
  const actual = computeEvidenceHash({ row: opts.row, fileHashes });
  return actual === opts.recorded.toLowerCase()
    ? { ok: true }
    : { ok: false, reason: "evidence stale" };
}

function isGitMetadata(path: string): boolean {
  return path
    .split(/[\\/]/)
    .some((segment) => segment.toLowerCase() === ".git");
}

function resolveApplyTarget(
  root: string,
  realRoot: string,
  filePath: string,
): ApplyTarget {
  if (isAbsolute(filePath) || !isWithinProjectRoot(root, filePath)) {
    return { ok: false, path: filePath, reason: "path escapes project root" };
  }
  if (isGitMetadata(filePath)) {
    return { ok: false, path: filePath, reason: "path targets Git metadata" };
  }
  const inputPath = canonicalizeProjectFilePath(root, filePath);
  if (isGitMetadata(inputPath)) {
    return { ok: false, path: inputPath, reason: "path targets Git metadata" };
  }

  const absPath = resolve(root, inputPath);
  if (pathTraversesSymlinkOutsideRoot(root, absPath)) {
    return { ok: false, path: inputPath, reason: "path escapes project root" };
  }
  try {
    const realPath = canonicalFsPath(absPath);
    if (!isWithinProjectRoot(realRoot, realPath)) {
      return {
        ok: false,
        path: inputPath,
        reason: "path escapes project root",
      };
    }
    const path = canonicalizeProjectFilePath(realRoot, realPath);
    if (isGitMetadata(path)) {
      return {
        ok: false,
        path: inputPath,
        reason: "path targets Git metadata",
      };
    }
    if (lstatSync(absPath).isSymbolicLink()) {
      return { ok: false, path: inputPath, reason: "path is a symlink" };
    }
    return { ok: true, path, inputPath };
  } catch {
    return { ok: false, path: inputPath, reason: "file missing" };
  }
}

function readString(
  row: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readStringAllowEmpty(
  row: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = row[key];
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

function readColumnStart(
  row: Record<string, unknown>,
  key: string,
): { ok: true; value: number | undefined } | { ok: false } {
  const value = row[key];
  if (value === undefined || value === null)
    return { ok: true, value: undefined };
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? { ok: true, value }
    : { ok: false };
}
