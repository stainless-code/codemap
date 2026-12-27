import type { CodemapDatabase } from "../db";
import { cutLine } from "./cut-line";
import { topFolders } from "./folder-counts";
import {
  compareCertainty,
  definingFiles,
  notDefined,
  walkImpact,
} from "./impact-engine";
import type {
  CallerWalk,
  ImpactNode,
  ImpactTarget,
  WalkedImpact,
  WalkedNode,
  WalkOptions,
} from "./impact-engine";
import {
  changedFilesNote,
  describeReach,
  isDirectCaller,
  isDirectImporter,
  missingCallersWarnings,
  SKIPPED_BASES_NOTE,
  uncheckedNote,
  uncheckedOfTarget,
  unfollowedImportsNote,
  unresolvedSubtypesNote,
} from "./impact-notes";
import { findPossibleCalls } from "./possible-calls";
import type { NotChecked, PossibleCalls } from "./possible-calls";
import { readSnapshot } from "./read-snapshot";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import { createSourceReader } from "./show-engine";
import { findUnresolvedSubtypes, isSubtype } from "./subtypes";
import { findTestFiles } from "./test-files";

const DEFAULT_SHOWN = 50;
const WALKED_AT_LEAST = 500;
const FEW_ROWS = 10;
const CALL_CHARS = 100;
const LINES_NAMED = 5;

export interface ImpactMatch extends ImpactNode {
  call_lines?: number[];
  calls?: number;
  call?: string;
}

export interface ImpactResult extends Omit<
  WalkedImpact,
  "matches" | "warning"
> {
  answer: string;
  warning?: string;
  note?: string;
  folders?: { folder: string; direct: number }[];
  matches: ImpactMatch[];
  possible_calls?: PossibleCalls;
  not_checked?: NotChecked;
}

export interface FindImpactOpts extends Omit<WalkOptions, "files"> {
  inPath?: string | undefined;
  root?: string | undefined;
  readUnreadFilesNotice?:
    | ((db: CodemapDatabase) => string | undefined)
    | undefined;
}

export function findImpact(
  db: CodemapDatabase,
  {
    inPath,
    root,
    readUnreadFilesNotice,
    limit = DEFAULT_SHOWN,
    ...opts
  }: FindImpactOpts,
): ImpactResult {
  return readSnapshot(db, () => {
    const files = inPath ? definingFiles(db, opts.target, inPath) : undefined;
    const { result: walk, callers } = walkImpact(db, {
      ...opts,
      files,
      limit: Math.max(limit, WALKED_AT_LEAST),
    });
    const { matches: walked, summary, warning, ...rest } = walk;
    const { target } = walk;
    const isGraphBroken = walked.length === 0 && warning !== undefined;
    if (
      target.kind === "symbol" &&
      walked.length + target.matched_in.length === 0
    ) {
      throw notDefined(target.name);
    }
    const tests = findTestFiles(
      db,
      walked.map(({ file_path }) => file_path),
    );
    const rows = walked.toSorted(nearestFirst(target, tests));
    const shown = rows.slice(0, limit);
    const isIndexed =
      target.kind === "symbol" || isFileIndexed(db, target.name);
    const doubts =
      callers === undefined
        ? checkImporters(db, walk, isIndexed)
        : checkCallers(db, walk, callers, [
            readUnreadFilesNotice?.(db),
            walked.length > 0 ? unfollowedCallersNote(db) : undefined,
          ]);
    const { matches, changedFiles } = withCalls(db, shown, root);
    const answer = [
      describeReach({
        walk,
        rows,
        tests,
        isIndexed,
        selfCall: callers?.isRecursive
          ? callers.targetIds.size === 1
            ? "itself"
            : "a namesake"
          : undefined,
        isSure: isIndexed && !isGraphBroken && doubts.ofTarget.length === 0,
      }),
      ...(shown.length < rows.length
        ? [
            summary.terminated_by === "limit"
              ? `Shown: the nearest ${shown.length} of at least ${rows.length} rows, a higher \`limit\` shows more.`
              : `Shown: the nearest ${shown.length} of ${rows.length} rows, \`limit\` ${rows.length} shows all.`,
          ]
        : []),
    ];
    const warnings = [...doubts.warnings, warning];
    const notes = [
      ...doubts.notes,
      changedFiles.length > 0 ? changedFilesNote(changedFiles) : undefined,
    ];
    const folders = countFolders(rows);
    return {
      answer: answer.join(" "),
      ...joined("warning", warnings),
      ...joined("note", notes),
      ...(folders.length > 0 && { folders }),
      ...rest,
      matches,
      summary: { ...summary, terminated_by: doubts.terminated_by },
      ...(doubts.possible_calls && { possible_calls: doubts.possible_calls }),
      ...(doubts.not_checked && { not_checked: doubts.not_checked }),
    };
  });
}

const joined = (
  key: "note" | "warning",
  texts: readonly (string | undefined)[],
): Pick<ImpactResult, "note" | "warning"> => {
  const text = texts.filter(Boolean).join(" ");
  return text === "" ? {} : { [key]: text };
};

interface Doubts extends Pick<ImpactResult, "not_checked" | "possible_calls"> {
  ofTarget: readonly string[];
  warnings: readonly string[];
  notes: readonly (string | undefined)[];
  terminated_by: ImpactResult["summary"]["terminated_by"];
}

function checkCallers(
  db: CodemapDatabase,
  { matches, target, summary: { terminated_by } }: WalkedImpact,
  callers: CallerWalk,
  gaps: readonly (string | undefined)[],
): Doubts {
  const isOpen = terminated_by === "exhausted";
  const { possible_calls, not_checked } = findPossibleCalls(db, callers, {
    isListCut: !isOpen,
  });
  const mayMissOne =
    possible_calls !== undefined ||
    matches.some(({ not_followed }) => not_followed);
  const unread = [
    callers.hasSkippedBases ? SKIPPED_BASES_NOTE : undefined,
    ...gaps,
  ].filter((text) => text !== undefined);
  const warnings = possible_calls ? missingCallersWarnings(possible_calls) : [];
  const unchecked = uncheckedOfTarget(
    target.name,
    not_checked ?? {},
    matches.filter(
      (row) =>
        row.depth === 1 &&
        !callers.steps.some(
          ({ is_target, holder, file_path }) =>
            is_target && holder === row.name && file_path === row.file_path,
        ),
    ),
  );
  const [first, ...others] = findUnresolvedSubtypes(
    db,
    target.name,
    callers.targetIds,
  );
  return {
    ofTarget: [
      ...(possible_calls?.direct ? warnings : []),
      ...unchecked,
      ...unread,
    ],
    warnings,
    notes: [
      unchecked.length > 0
        ? uncheckedNote(unchecked, (possible_calls?.direct ?? 0) > 0)
        : undefined,
      ...unread,
      first && unresolvedSubtypesNote(target.name, [first, ...others]),
    ],
    terminated_by:
      isOpen && mayMissOne
        ? "callers_may_be_missing"
        : isOpen && (not_checked || unread.length > 0)
          ? "not_everything_checked"
          : terminated_by,
    ...(possible_calls && { possible_calls }),
    ...(not_checked && { not_checked }),
  };
}

function unfollowedCallersNote(db: CodemapDatabase): string | undefined {
  const coverage = readResolutionCoverage(db);
  return graphEmptyWarning(coverage) === null
    ? undefined
    : unfollowedImportsNote("caller", coverage);
}

function checkImporters(
  db: CodemapDatabase,
  { target, direction, summary: { terminated_by } }: WalkedImpact,
  isIndexed: boolean,
): Doubts {
  const coverage = readResolutionCoverage(db);
  const notes =
    target.kind === "file" &&
    direction !== "down" &&
    isIndexed &&
    coverage.unresolved > 0
      ? [unfollowedImportsNote("importer", coverage)]
      : [];
  return { ofTarget: notes, warnings: [], notes, terminated_by };
}

const isFileIndexed = (db: CodemapDatabase, path: string): boolean =>
  db.query("SELECT 1 FROM files WHERE path = ?").get(path) != null;

function nearestFirst(
  { matched_in }: ImpactTarget,
  tests: ReadonlySet<string>,
): (a: WalkedNode, b: WalkedNode) => number {
  const targets = matched_in.map((file) => file.split("/"));
  const known = new Map<string, number>();
  const foldersInCommon = (file: string): number => {
    let most = known.get(file);
    if (most === undefined) {
      const folders = file.split("/");
      most = Math.max(
        0,
        ...targets.map((target) => {
          const parting = folders.findIndex((name, at) => name !== target[at]);
          return parting === -1 ? folders.length : parting;
        }),
      );
      known.set(file, most);
    }
    return most;
  };
  return (a, b) =>
    a.depth - b.depth ||
    Number(a.direction === "down") - Number(b.direction === "down") ||
    Number(!isCall(a)) - Number(!isCall(b)) ||
    Number(isSubtype(a)) - Number(isSubtype(b)) ||
    compareCertainty(a, b) ||
    Number(tests.has(a.file_path)) - Number(tests.has(b.file_path)) ||
    foldersInCommon(b.file_path) - foldersInCommon(a.file_path) ||
    a.file_path.localeCompare(b.file_path) ||
    (a.calls?.lines[0] ?? 0) - (b.calls?.lines[0] ?? 0) ||
    (a.name ?? "").localeCompare(b.name ?? "");
}

const isCall = (row: ImpactNode): boolean =>
  row.edge !== "created_by" && !isSubtype(row);

function countFolders(
  rows: readonly WalkedNode[],
): NonNullable<ImpactResult["folders"]> {
  const direct = rows.filter(
    (row) => isDirectCaller(row) || isDirectImporter(row),
  );
  if (direct.length <= FEW_ROWS) return [];
  return topFolders(
    direct,
    ({ file_path }) => file_path,
    (inside) => inside.length,
  ).map(({ folder, items }) => ({ folder, direct: items.length }));
}

function withCalls(
  db: CodemapDatabase,
  rows: readonly WalkedNode[],
  root: string | undefined,
): { matches: ImpactMatch[]; changedFiles: string[] } {
  const readLine =
    root === undefined ? undefined : createSourceReader(db, root);
  const changed = new Set<string>();
  const matches = rows.map(({ symbolId: _symbolId, calls, ...node }) => {
    if (calls === undefined || node.depth > 1) return node;
    const { lines, callee_name } = calls;
    const line_start = lines[0]!;
    const match: ImpactMatch = {
      ...node,
      call_lines: [...new Set(lines)].slice(0, LINES_NAMED),
      ...(lines.length > LINES_NAMED && { calls: lines.length }),
    };
    const code = readLine?.({
      file_path: node.file_path,
      line_start,
      line_end: line_start,
    });
    if (code === undefined) return match;
    if (code.stale || code.source === undefined) {
      changed.add(node.file_path);
      return match;
    }
    return { ...match, call: shorten(code.source.trim(), callee_name) };
  });
  return { matches, changedFiles: [...changed] };
}

function shorten(line: string, calleeName: string): string {
  const name = calleeName.split(".").at(-1)!;
  const { text, cut } = cutLine(line, line.indexOf(name), CALL_CHARS);
  if (cut === undefined) return text;
  const isCutAtEnd = cut.column_start + text.length < cut.line_length;
  return `${cut.column_start > 0 ? "…" : ""}${text}${isCutAtEnd ? "…" : ""}`;
}
