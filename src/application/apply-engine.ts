/**
 * Pure transport-agnostic engine for `codemap apply <recipe-id>` — substrate-
 * shaped fix executor over the `{file_path, line_start, before_pattern,
 * after_pattern}` row contract `buildDiffJson` emits.
 *
 * Phase 1 validates every row against current disk; phase 2 (gated on
 * `!dryRun && conflicts.length === 0`) writes each modified file via
 * sibling temp + `rename` for crash-safe per-file atomicity. Full design
 * (Q1–Q10 locks, semantics, exit codes) at
 * [`docs/architecture.md`](../../docs/architecture.md) § Apply wiring.
 *
 * Four behaviours called out here because the code alone won't betray them:
 *
 * - **Same-line edits.** Several rows may target one line; each row claims a
 *   distinct occurrence (`column_start` when the row carries it, leftmost
 *   otherwise — `src/line-edits.ts`). Rows carrying a `column_start` claim
 *   first on each line, so an unhinted row cannot steal the exact span a
 *   later hinted row addresses. Claims are applied right-to-left by
 *   column so a longer replacement never shifts a pending offset. A row
 *   whose only remaining candidate span is already owned by an earlier row
 *   (identical or overlapping) is still refused with
 *   `duplicate edit on same line` — that conflict is what keeps a genuinely
 *   ambiguous row set from silently editing the wrong occurrence.
 * - **Phase-2 I/O failures are NOT transactional across files.** Q2 (c)
 *   guarantees no partial state when phase 1 collects a conflict — phase 2
 *   doesn't run. But once phase 2 starts, a `writeFileSync` / `renameSync`
 *   crash on file N leaves files `1..N-1` already renamed with no rollback.
 *   Per-file atomicity (temp + rename) is preserved; cross-file rollback
 *   would require pre-write backups + a restore loop and is deferred.
 * - **TOCTOU.** Phase-1 caches the source it validated; phase-2 transforms
 *   the cache and writes. The read→rename window is a v1 simplification
 *   (apply isn't adversarial; no lock files).
 * - **EOL.** Phase-2 splits on raw `"\n"` (NOT `/\r?\n/`) so CRLF lines
 *   keep their trailing `\r` and round-trip on rejoin. Patterns containing
 *   `\r` are out of scope for v1.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { hashContent } from "../hash";
import { applyLineClaims, claimLineEdit } from "../line-edits";
import type { LineEditClaim } from "../line-edits";
import {
  canonicalFsPath,
  canonicalizeProjectFilePath,
  isWithinProjectRoot,
  pathTraversesSymlinkOutsideRoot,
} from "../path-containment";

/** Required input columns on every recipe row. */
export interface ApplyInputRow extends Record<string, unknown> {
  file_path: string;
  line_start: number;
  before_pattern: string;
  after_pattern: string;
  /**
   * Optional 0-based column of `before_pattern` on `line_start` — a hint that
   * picks which occurrence the row edits. When it no longer holds the pattern
   * (hand-built index, shifted line) the row falls back to the leftmost
   * occurrence no other row on that line owns. See `src/line-edits.ts`.
   */
  column_start?: number;
  if_hash?: string;
}

export interface ApplyDiffPayloadOpts {
  /** Recipe / SQL row set. Rows missing required keys are silently skipped. */
  rows: Record<string, unknown>[];
  /** Absolute or process-cwd-relative root used when reading `file_path` from disk. */
  projectRoot: string;
  /** `true` previews; `false` writes (gated on a clean phase 1). */
  dryRun: boolean;
  indexedContentHash?: (filePath: string) => string | undefined;
}

/**
 * Per-file roll-up. `rows_applied` is `0` in dry-run mode and `0` in apply
 * mode when phase 1 collected any conflicts (Q2 (c) — all-or-nothing per
 * recipe-run aborts before any writes).
 */
export interface ApplyFile {
  file_path: string;
  rows_applied: number;
  warnings?: string[];
}

/** One conflict emitted by phase-1 validation. */
export interface ConflictRow {
  file_path: string;
  line_start: number;
  before_pattern: string;
  /** Disk content at `line_start` (1-indexed); `""` if file missing / line out of range. */
  actual_at_line: string;
  /** Human-readable reason; one of the fixed strings below. */
  reason: ConflictReason;
}

export type ConflictReason =
  | "file missing"
  | "line out of range"
  | "line content drifted"
  | "path escapes project root"
  | "path is a symlink"
  | "path targets Git metadata"
  | "file content changed since rows were computed"
  | "invalid if_hash"
  | "duplicate edit on same line";

/** Q5 envelope shape — single shape across `dry-run` and `apply` modes. */
export interface ApplyJsonPayload {
  mode: "dry-run" | "apply";
  /** `true` only when `mode === "apply"` AND zero conflicts AND at least one row applied. */
  applied: boolean;
  files: ApplyFile[];
  conflicts: ConflictRow[];
  /** Set when `--until-empty` runs the fixpoint loop. */
  passes?: number;
  terminated_by?: "empty" | "cap" | "conflicts" | "complete";
  summary: {
    /** Distinct `file_path`s in the input row set. */
    files: number;
    /** `0` in dry-run; equals `files[].length` post-apply when conflict-free. */
    files_modified: number;
    /** Total well-shaped input rows (rows missing required keys are skipped). */
    rows: number;
    /** `0` in dry-run; sum of `files[].rows_applied` post-apply. */
    rows_applied: number;
    conflicts: number;
    /** Distinct `file_path`s with at least one conflict. */
    files_with_conflicts: number;
  };
}

/** Internal — one validated, column-addressed edit collected during phase 1. */
interface PendingEdit {
  line_start: number;
  claim: LineEditClaim;
}

/** Internal — a phase-1 conflict tagged with its input-row index. */
interface SequencedConflict extends ConflictRow {
  seq: number;
}

/** Internal — a validated row awaiting its column claim. */
interface ReadyRow {
  seq: number;
  canonicalPath: string;
  lineStart: number;
  before: string;
  after: string;
  columnStart: number | undefined;
  actual: string;
}

/**
 * Run the apply pipeline. Always runs phase 1 (validation); phase 2 (write)
 * is gated on `!dryRun && conflicts.length === 0`.
 */
export function applyDiffPayload(opts: ApplyDiffPayloadOpts): ApplyJsonPayload {
  const { rows, projectRoot, dryRun } = opts;

  // Phase-1 conflicts, tagged with their input-row index so the claim pass
  // (below) can report them in row order even though it resolves hinted rows
  // first.
  const sequencedConflicts: SequencedConflict[] = [];
  const pending = new Map<string, PendingEdit[]>();
  // Phase-1 reads each file at most once; phase 2 reuses the cached source.
  const sourceCache = new Map<string, { source: string; hash: string }>();
  const resolvedRoot = resolve(projectRoot);
  const realRoot = canonicalFsPath(resolvedRoot);
  // Validated rows waiting to claim a column span, in row order. Claiming
  // happens after this loop, hinted rows first per line, so a row without
  // `column_start` cannot steal the span a later hinted row names.
  const ready: ReadyRow[] = [];
  let rowSeq = 0;
  let validRows = 0;
  const distinctInputFiles = new Set<string>();

  for (const row of rows) {
    const seq = rowSeq++;
    const filePath = readString(row, "file_path");
    const lineStart = readPositiveInt(row, "line_start");
    const before = readString(row, "before_pattern");
    // `after_pattern: ""` is the deletion case — `actual.replace(before, "")`
    // strips the leftmost match. Empty `before_pattern` stays disallowed
    // (would match anywhere on the line, including the start).
    const after = readStringAllowEmpty(row, "after_pattern");
    const columnStart = readColumnStart(row, "column_start");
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
      });
    };
    if (!target.ok) {
      conflict(target.reason);
      continue;
    }

    let cached = sourceCache.get(canonicalPath);
    if (cached === undefined) {
      try {
        const source = readFileSync(resolve(realRoot, canonicalPath), "utf8");
        cached = { source, hash: hashContent(source) };
      } catch {
        conflict("file missing");
        continue;
      }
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
    // Phase-1 splits on `/\r?\n/` so `actual_at_line` is `\r`-free; phase-2
    // re-splits on raw `\n` for round-trip-safe writes (module docstring § EOL).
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
      });
      continue;
    }

    // Defer column claiming to the pass below so rows carrying a
    // `column_start` resolve before unhinted rows on the same line.
    ready.push({
      seq,
      canonicalPath,
      lineStart,
      before,
      after,
      columnStart,
      actual,
    });
  }

  // Claim pass: per `(file_path, line_start)`, resolve hinted rows before
  // unhinted ones (stable within each class), so an unhinted row takes a
  // free occurrence instead of stealing the span a hinted row addresses.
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
    const ordered = [...bucket].sort(
      (a, b) => columnHintRank(a.columnStart) - columnHintRank(b.columnStart),
    );
    for (const entry of ordered) {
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
        });
        continue;
      }
      if (outcome.kind === "already-claimed") {
        // Every candidate span for this row is already owned by another row on
        // this line (identical or overlapping). Keep refusing: silently picking
        // a neighbouring span would edit the wrong occurrence.
        sequencedConflicts.push({
          file_path: entry.canonicalPath,
          line_start: entry.lineStart,
          before_pattern: entry.before,
          actual_at_line: entry.actual,
          reason: "duplicate edit on same line",
          seq: entry.seq,
        });
        continue;
      }
      const edit: PendingEdit = {
        line_start: entry.lineStart,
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

  // Report conflicts in input-row order, as if claiming were inline.
  sequencedConflicts.sort((a, b) => a.seq - b.seq);
  const conflicts: ConflictRow[] = sequencedConflicts.map(
    ({ seq: _seq, ...rest }) => rest,
  );

  const filesWithConflicts = new Set(conflicts.map((c) => c.file_path)).size;

  // Q2 (c) — any conflict aborts the run; dry-run never writes. Same Q5 envelope.
  if (dryRun || conflicts.length > 0) {
    const files: ApplyFile[] =
      conflicts.length === 0
        ? [...pending.keys()].sort().map((file_path) => ({
            file_path,
            rows_applied: 0,
          }))
        : [];
    return {
      mode: dryRun ? "dry-run" : "apply",
      applied: false,
      files,
      conflicts,
      summary: {
        files: distinctInputFiles.size,
        files_modified: 0,
        rows: validRows,
        rows_applied: 0,
        conflicts: conflicts.length,
        files_with_conflicts: filesWithConflicts,
      },
    };
  }

  // Phase 2 — write each modified file via sibling temp + `rename`.
  const writtenFiles: ApplyFile[] = [];
  let appliedRows = 0;
  for (const filePath of [...pending.keys()].sort()) {
    const edits = pending.get(filePath)!;
    const cachedSource = sourceCache.get(filePath)!.source;
    const fileLines = cachedSource.split("\n");
    // Group by line so every claim lands exactly once, then apply each line's
    // claims right-to-left by column (`applyLineClaims`) — offsets stay valid
    // when a replacement is longer than the pattern it overwrites.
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
    const mode = lstatSync(absPath).mode & 0o7777;
    // POSIX-atomic when src + dst share a filesystem (true for siblings) —
    // concurrent readers see pre- or post-rename content, never a torn write.
    const tempPath = `${absPath}.codemap-apply-${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tempPath, newContent, "utf8");
    chmodSync(tempPath, mode);
    renameSync(tempPath, absPath);

    writtenFiles.push({ file_path: filePath, rows_applied: edits.length });
    appliedRows += edits.length;
  }

  return {
    mode: "apply",
    applied: writtenFiles.length > 0,
    files: writtenFiles,
    conflicts: [],
    summary: {
      files: distinctInputFiles.size,
      files_modified: writtenFiles.length,
      rows: validRows,
      rows_applied: appliedRows,
      conflicts: 0,
      files_with_conflicts: 0,
    },
  };
}

type ApplyTarget =
  | { ok: true; path: string; inputPath: string }
  | { ok: false; path: string; reason: ConflictReason };

function isGitMetadata(path: string): boolean {
  // Either separator: callers may pass resolve() output or POSIX-style rows.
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

/** Like {@link readString} but admits `""` — used for `after_pattern` (deletion). */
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

/** Hinted rows claim before unhinted ones (lower rank wins). */
function columnHintRank(columnStart: number | undefined): number {
  return columnStart === undefined ? 1 : 0;
}

/** Optional non-negative 0-based column (`column_start`); `0` is valid. */
function readColumnStart(
  row: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = row[key];
  if (value === undefined || value === null) return undefined;
  return Number.isInteger(value) && typeof value === "number" && value >= 0
    ? value
    : undefined;
}
