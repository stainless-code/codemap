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
 *   distinct occurrence (`column_start` when the row carries it — only at
 *   that exact column — leftmost otherwise; `src/line-edits.ts`). Rows
 *   carrying a `column_start` claim first on each line, so an unhinted row
 *   cannot steal the exact span a later hinted row addresses; a hinted row
 *   whose column no longer holds the pattern is `line content drifted`,
 *   never a scan to another occurrence (a string literal, a second call).
 *   Claims are applied right-to-left by column so a longer replacement
 *   never shifts a pending offset. A row whose only remaining candidate
 *   span is already owned by an earlier row (identical or overlapping) is
 *   still refused with `duplicate edit on same line` — that conflict is
 *   what keeps a genuinely ambiguous row set from silently editing the
 *   wrong occurrence.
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

/** Required input columns on every recipe row. */
export interface ApplyInputRow extends Record<string, unknown> {
  file_path: string;
  line_start: number;
  before_pattern: string;
  after_pattern: string;
  /**
   * Optional 0-based column of `before_pattern` on `line_start` — the exact
   * occurrence the row edits. A stale column (hand-built index, shifted line)
   * is `line content drifted`; the row never falls back to another
   * occurrence. See `src/line-edits.ts`.
   */
  column_start?: number;
  if_hash?: string;
  /** Citation id of the row this edit came from — reporting only (see `evidence_hash`). */
  signal_id?: string;
  /**
   * Evidence hash the row was computed from (`query --surface`). When present,
   * phase 1 recomputes it against the current index and refuses the row if it
   * no longer matches. Absent → the row behaves exactly as before.
   */
  evidence_hash?: string;
}

export interface ApplyDiffPayloadOpts {
  /** Recipe / SQL row set. Rows missing required keys are silently skipped. */
  rows: Record<string, unknown>[];
  /** Absolute or process-cwd-relative root used when reading `file_path` from disk. */
  projectRoot: string;
  /** `true` previews; `false` writes (gated on a clean phase 1). */
  dryRun: boolean;
  indexedContentHash?: (filePath: string) => string | undefined;
  /**
   * Called with the canonical files this run would write, after planning
   * and before any write (also on dry runs). Throwing aborts the run with
   * nothing written. Used by the `--commit` clean-tree guard.
   */
  beforeWrite?: (files: string[]) => void;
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
  /** `signal_id` of the refused row, set whenever the row carried one. */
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

/** Conflict reasons that mean "this row's recorded evidence no longer holds". */
const EVIDENCE_REASONS: ReadonlySet<ConflictReason> = new Set<ConflictReason>([
  "evidence stale",
  "evidence unverifiable",
]);

/**
 * How to get back to a clean run after an evidence refusal. One hint for the
 * batch: every refused row has the same remedy, and repeating it per row would
 * bury the row list.
 */
function evidenceHint(conflicts: readonly ConflictRow[]): string | undefined {
  const refused = conflicts.filter((c) => EVIDENCE_REASONS.has(c.reason));
  if (refused.length === 0) return undefined;
  if (refused.some((c) => c.reason === "evidence unverifiable")) {
    return `codemap apply: ${refused.length} row(s) carry an evidence_hash this run cannot check — no index is available, or a cited path is not an indexed file. Build or refresh the index with \`codemap\`; if a cited path is spelled differently from the index (e.g. \`./src/a.ts\` for \`src/a.ts\`), fix the recipe to emit indexed project-relative paths. Then re-run the recipe and apply the fresh rows.`;
  }
  return `codemap apply: ${refused.length} row(s) are anchored to evidence that changed. Re-run the recipe (or \`codemap query --surface\`) against the current index and apply the fresh rows.`;
}

/** A possible use the recipe did not rename (`wrap(L).fn` may be another `fn`) — reported, never edited. */
export interface SkippedUseRow {
  file_path: string;
  line_start: number;
}

/** Q5 envelope shape — single shape across `dry-run` and `apply` modes. */
export interface ApplyJsonPayload {
  mode: "dry-run" | "apply";
  /** `true` only when `mode === "apply"` AND zero conflicts AND at least one row applied. */
  applied: boolean;
  files: ApplyFile[];
  conflicts: ConflictRow[];
  /**
   * Possible uses of the renamed symbol that got no edit row (namespace-member
   * spellings `rename-preview` deliberately skips). Set only by
   * `rename-preview` recipe runs, and only when non-empty. Reporting only —
   * a skipped use never fails the run.
   */
  skipped_uses?: SkippedUseRow[];
  /** Set only when a row was refused over stale evidence: how to refresh the rows. */
  hint?: string;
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
  /** `signal_id` of the anchored surface row, carried onto its conflicts. */
  signalId: string | undefined;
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

  for (const input of rows) {
    const seq = rowSeq++;
    // An anchored row may be a surface row verbatim (`row` holds the recipe
    // columns, the anchor sits beside it) or the flattened form. Rows without
    // `evidence_hash` are read exactly as before.
    const { row, signalId, evidenceHash } = readEvidenceAnchor(input);
    const filePath = readString(row, "file_path");
    const lineStart = readPositiveInt(row, "line_start");
    const before = readString(row, "before_pattern");
    // `after_pattern: ""` is the deletion case — `actual.replace(before, "")`
    // strips the leftmost match. Empty `before_pattern` stays disallowed
    // (would match anywhere on the line, including the start).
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

    // Evidence anchor before claiming: the line-level checks above report the
    // more actionable problem when both are wrong, and an anchored row that
    // fails here must not claim a column span (a later clean row on the same
    // line is then judged on its own merits).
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

    // Defer column claiming to the pass below so rows carrying a
    // `column_start` resolve before unhinted rows on the same line.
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
          ...(entry.signalId === undefined
            ? {}
            : { signal_id: entry.signalId }),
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
  const hint = evidenceHint(conflicts);

  if (conflicts.length === 0 && opts.beforeWrite !== undefined) {
    opts.beforeWrite([...pending.keys()].sort());
  }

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
      ...(hint === undefined ? {} : { hint }),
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

/**
 * Split one input row into the row body phase 1 works on and its anchor.
 *
 * `codemap query --surface` writes `{signal_id, evidence_hash, row_key, row,
 * files}`, so the columns live under `row`; `apply --rows` also accepts that
 * shape verbatim (surface rows are copied, not reshaped). A flattened row
 * (`{...row, signal_id, evidence_hash}`) keeps its columns at the top level.
 * The nested form only applies to anchored rows — a row without
 * `evidence_hash` is read as-is, exactly as before.
 */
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
  // A recipe column that happens to be named `row` is not an envelope: when
  // the top level already carries the edit fields, the row lives there and
  // the nested object is just metadata. Unwrap only a real nested envelope —
  // top level lacks the edit fields and `row` holds them.
  const row =
    nestedRecord !== undefined &&
    !hasEditFields(input) &&
    hasEditFields(nestedRecord)
      ? nestedRecord
      : input;
  // A non-string `evidence_hash` still anchors the row — it is refused as
  // malformed by {@link checkEvidence} instead of silently losing its anchor.
  return {
    row,
    signalId,
    evidenceHash: typeof rawEvidence === "string" ? rawEvidence : "",
  };
}

/** The four columns a row needs before phase 1 can act on it. */
function hasEditFields(row: Record<string, unknown>): boolean {
  return (
    readString(row, "file_path") !== undefined &&
    readPositiveInt(row, "line_start") !== undefined &&
    readString(row, "before_pattern") !== undefined &&
    readStringAllowEmpty(row, "after_pattern") !== undefined
  );
}

/**
 * Recompute an anchored row's evidence and compare it with the hash the row
 * was computed from.
 *
 * The recomputation is the same one `query --surface` ran: {@link citedColumns}
 * of the row (positions and anchors excluded) plus the current
 * `files.content_hash` of every file the row cites. Nothing is re-run — the row
 * itself is the evidence. Positions alone never stale a row, while any edit to
 * a cited file — including one that only moved lines — changes its
 * `content_hash` after a reindex and stales it.
 *
 * The index is the file-hash source, not the working tree: phase 1 already
 * refuses a row whose target drifted on disk (`if_hash` / `files.content_hash`
 * check), so the only thing left to catch here is the index itself having moved
 * — a reindex after an edit, or rows carried over from an older index.
 */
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
  // `if_hash` needs no delete here: {@link citedColumns} excludes it in the
  // producer, so the recomputation hashes the same columns the surface did.
  const fileHashes = new Map<string, string>();
  for (const path of referencedFiles(opts.row)) {
    const hash = opts.indexedContentHash(path);
    // Fail closed: a cited path that resolves to no indexed file (a spelling
    // the index never keys on, e.g. `./a.ts`) hashes `null` at both ends, so
    // a stale row would match vacuously. Refuse instead — the evidence
    // cannot be proven unchanged.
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

/** Optional non-negative 0-based column (`column_start`); `0` is valid. */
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
