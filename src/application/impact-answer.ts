import type { CodemapDatabase } from "../db";
import { cutLine } from "./cut-line";
import { FOLDERS_NAMED, groupByFolder } from "./folder-counts";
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
import { groupDirectRows, groupOf } from "./impact-groups";
import type { DirectRows } from "./impact-groups";
import {
  HOLDS_FUNCTION_NOTE,
  leftOutCodeNotes,
  missingCallersWarnings,
  outdatedIndexNote,
  SKIPPED_BASES_NOTE,
  uncheckedNote,
  uncheckedOfTarget,
  unfollowedImportsNote,
  unresolvedSubtypesNote,
} from "./impact-notes";
import { describeReach } from "./impact-reach";
import { findPossibleCalls } from "./possible-calls";
import type { NotChecked, PossibleCalls } from "./possible-calls";
import { readSnapshot } from "./read-snapshot";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import { createSourceReader } from "./show-engine";
import { findUnresolvedSubtypes } from "./subtypes";
import { readNoFunction } from "./target-kind";
import type { NoFunction } from "./target-kind";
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

interface CallerCount {
  direct: number;
  uncertain?: number;
}

export interface ImpactResult extends Omit<
  WalkedImpact,
  "matches" | "warning"
> {
  answer: string;
  warning?: string;
  note?: string;
  folders?: ({ folder: string } & CallerCount)[];
  more_folders?: { folders: number } & CallerCount;
  matches: ImpactMatch[];
  possible_calls?: PossibleCalls;
  not_checked?: NotChecked;
}

export interface FindImpactOpts extends Omit<WalkOptions, "files"> {
  inPath?: string | undefined;
  root?: string | undefined;
  summary?: boolean | undefined;
  indexWarning?: string | undefined;
  readUnreadFilesNotice?:
    | ((db: CodemapDatabase) => string | undefined)
    | undefined;
}

export function findImpact(
  db: CodemapDatabase,
  {
    inPath,
    root,
    summary: isSummary = false,
    indexWarning,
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
    const direct = groupDirectRows(rows);
    const { certain, via_base, by_name } = direct;
    const noFunction =
      callers && !certain && !via_base && !by_name
        ? readNoFunction(db, callers.fileOfTarget.keys())
        : undefined;
    const isIndexed =
      target.kind === "symbol" || isFileIndexed(db, target.name);
    const gaps = [
      indexWarning && outdatedIndexNote(indexWarning),
      callers && readUnreadFilesNotice?.(db),
    ];
    const doubts =
      callers === undefined
        ? checkImporters(db, walk, { isIndexed, gaps })
        : checkCallers(db, walk, callers, {
            noFunction,
            gaps: [
              ...gaps,
              walked.length > 0 ? unfollowedCallersNote(db) : undefined,
            ],
          });
    const shown = isSummary ? [] : rows.slice(0, limit);
    const { matches, leftOut } = withCalls(db, shown, root);
    const answer = [
      describeReach({
        walk,
        rows,
        direct,
        tests,
        fileOfTarget: callers?.fileOfTarget ?? new Map(),
        isIndexed,
        isRecursive: callers?.isRecursive ?? false,
        isSure: isIndexed && !isGraphBroken && doubts.ofTarget.length === 0,
        noFunction,
      }),
      ...(isSummary || shown.length === rows.length
        ? []
        : [
            summary.terminated_by === "limit"
              ? `Shown: the nearest ${shown.length} of at least ${rows.length} rows, a higher \`limit\` shows more.`
              : `Shown: the nearest ${shown.length} of ${rows.length} rows, \`limit\` ${rows.length} shows all.`,
          ]),
    ];
    return {
      answer: answer.join(" "),
      ...joined("warning", [...doubts.warnings, warning]),
      ...joined("note", [...doubts.notes, ...leftOutCodeNotes(leftOut)]),
      ...countFolders(direct),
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
  {
    noFunction,
    gaps,
  }: {
    noFunction: NoFunction | undefined;
    gaps: readonly (string | undefined)[];
  },
): Doubts {
  if (noFunction?.mayHoldFunction === false) {
    return { ofTarget: [], warnings: [], notes: gaps, terminated_by };
  }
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
    noFunction ? { ...not_checked, passed_on: [] } : (not_checked ?? {}),
    matches.filter((row) => row.depth === 1 && !isOwnClass(db, row, callers)),
  );
  const [first, ...others] = findUnresolvedSubtypes(
    db,
    target.name,
    callers.fileOfTarget.keys(),
  );
  return {
    ofTarget: [
      ...(possible_calls?.direct ? warnings : []),
      ...unchecked,
      ...unread,
    ],
    warnings,
    notes: [
      noFunction && noFunction.uses.length > 0
        ? HOLDS_FUNCTION_NOTE
        : undefined,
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

const isOwnClass = (
  db: CodemapDatabase,
  { name, file_path, symbolId = -1 }: WalkedNode,
  { steps }: CallerWalk,
): boolean =>
  steps.some(
    (step) =>
      step.is_target && step.holder === name && step.file_path === file_path,
  ) &&
  db
    .query("SELECT 1 FROM symbols WHERE id = ? AND kind = 'class'")
    .get(symbolId) != null;

function unfollowedCallersNote(db: CodemapDatabase): string | undefined {
  const coverage = readResolutionCoverage(db);
  return graphEmptyWarning(coverage) === null
    ? undefined
    : unfollowedImportsNote("caller", coverage);
}

function checkImporters(
  db: CodemapDatabase,
  { target, direction, summary: { terminated_by } }: WalkedImpact,
  {
    isIndexed,
    gaps,
  }: { isIndexed: boolean; gaps: readonly (string | undefined)[] },
): Doubts {
  const coverage = readResolutionCoverage(db);
  const isOpen =
    target.kind === "file" &&
    direction !== "down" &&
    isIndexed &&
    coverage.unresolved > 0;
  const notes = [
    ...gaps,
    isOpen ? unfollowedImportsNote("importer", coverage) : undefined,
  ].filter((text) => text !== undefined);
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
    rankOf(a) - rankOf(b) ||
    compareCertainty(a, b) ||
    Number(tests.has(a.file_path)) - Number(tests.has(b.file_path)) ||
    foldersInCommon(b.file_path) - foldersInCommon(a.file_path) ||
    a.file_path.localeCompare(b.file_path) ||
    (a.calls?.lines[0] ?? 0) - (b.calls?.lines[0] ?? 0) ||
    (a.name ?? "").localeCompare(b.name ?? "");
}

const AFTER_CALLERS = ["holders", "subtypes"];

const rankOf = (row: ImpactNode): number => AFTER_CALLERS.indexOf(groupOf(row));

function countFolders({
  certain = [],
  via_base = [],
  by_name = [],
  importers = [],
}: DirectRows<WalkedNode>): Pick<ImpactResult, "folders" | "more_folders"> {
  const all = [...certain, ...via_base, ...by_name, ...importers];
  if (all.length <= FEW_ROWS) return {};
  const folders = groupByFolder(
    all,
    ({ file_path }) => file_path,
    (inside) => inside.length,
  );
  const others = folders.slice(FOLDERS_NAMED);
  return {
    folders: folders
      .slice(0, FOLDERS_NAMED)
      .map(({ folder, items }) => ({ folder, ...countCertain(items) })),
    ...(others.length > 0 && {
      more_folders: {
        folders: others.length,
        ...countCertain(others.flatMap(({ items }) => items)),
      },
    }),
  };
}

function countCertain(rows: readonly WalkedNode[]): CallerCount {
  const uncertain = rows.filter(({ edge }) =>
    ["called_via_base", "called_by_name"].includes(edge),
  ).length;
  return {
    direct: rows.length - uncertain,
    ...(uncertain > 0 && { uncertain }),
  };
}

function withCalls(
  db: CodemapDatabase,
  rows: readonly WalkedNode[],
  root: string | undefined,
): { matches: ImpactMatch[]; leftOut: Map<string, "changed" | "gone"> } {
  const readLine =
    root === undefined ? undefined : createSourceReader(db, root);
  const leftOut = new Map<string, "changed" | "gone">();
  const matches = rows.map(({ symbolId: _symbolId, calls, ...node }) => {
    if (calls === undefined || node.depth > 1) return node;
    const { lines, first_column } = calls;
    const line_start = lines[0]!;
    const match: ImpactMatch = {
      ...node,
      call_lines: [...new Set(lines)].slice(0, LINES_NAMED),
      ...(lines.length > 1 && { calls: lines.length }),
    };
    const code = readLine?.({
      file_path: node.file_path,
      line_start,
      line_end: line_start,
    });
    if (code === undefined) return match;
    if (code.stale || code.source === undefined) {
      leftOut.set(node.file_path, code.missing ? "gone" : "changed");
      return match;
    }
    return { ...match, call: shorten(code.source, first_column) };
  });
  return { matches, leftOut };
}

function shorten(source: string, column: number): string {
  const line = source.trimStart();
  const { text, cut } = cutLine(
    line.trimEnd(),
    column - (source.length - line.length),
    CALL_CHARS,
  );
  if (cut === undefined) return text;
  const isCutAtEnd = cut.column_start + text.length < cut.line_length;
  return `${cut.column_start > 0 ? "…" : ""}${text}${isCutAtEnd ? "…" : ""}`;
}
