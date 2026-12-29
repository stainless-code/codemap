import type { CodemapDatabase } from "../db";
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
  ImpactSummary,
  ImpactTarget,
  WalkedImpact,
  WalkedNode,
  WalkOptions,
} from "./impact-engine";
import { groupDirectRows, groupOf } from "./impact-groups";
import type { DirectRows } from "./impact-groups";
import {
  leftOutCodeNotes,
  importedByItselfNote,
  missingCallersWarnings,
  outdatedIndexNote,
  placeOf,
  privateNamesakesNote,
  privatePropertyNote,
  SKIPPED_BASES_NOTE,
  objectKeysNote,
  uncheckedNote,
  uncheckedOfTarget,
  unfollowedImportsNote,
  unresolvedSubtypesNote,
  usesOfOthersNote,
} from "./impact-notes";
import { describeReach } from "./impact-reach";
import { createCodeReader } from "./line-code";
import type { CodePlace, LeftOut } from "./line-code";
import { findPossibleCalls } from "./possible-calls";
import type { NotChecked, PossibleCalls } from "./possible-calls";
import { findPropertyUses } from "./property-uses";
import type { PropertyUses } from "./property-uses";
import { readSnapshot } from "./read-snapshot";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import { findUnresolvedSubtypes } from "./subtypes";
import { readNoFunction } from "./target-kind";
import type { NoFunction } from "./target-kind";
import { findTestFiles } from "./test-files";

const DEFAULT_SHOWN = 50;
const WALKED_AT_LEAST = 500;
const FEW_ROWS = 10;
const LINES_NAMED = 5;

export interface ImpactMatch extends ImpactNode {
  call_lines?: number[];
  calls?: number;
  call?: string;
  code?: string;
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
    const most = Math.max(limit, WALKED_AT_LEAST);
    const files = inPath ? definingFiles(db, opts.target, inPath) : undefined;
    const { result: walk, callers } = walkImpact(db, {
      ...opts,
      files,
      limit: most,
    });
    const { matches: walked, summary, warning, ...rest } = walk;
    const { certain, via_base, by_name } = groupDirectRows(walked);
    const { target } = walk;
    const propertyUses =
      callers && target.property_kind && !target.is_private
        ? findPropertyUses(
            db,
            new Set(callers.fileOfTarget.keys()),
            most,
            placesOfCalls(walked),
          )
        : undefined;
    const isGraphBroken = walked.length === 0 && warning !== undefined;
    if (
      target.kind === "symbol" &&
      walked.length + target.matched_in.length === 0
    ) {
      throw notDefined(db, target.name);
    }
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
            propertyUses,
            gaps: [
              ...gaps,
              walked.length > 0 ? unfollowedCallersNote(db) : undefined,
            ],
          });
    const all = [...walked, ...doubts.uses];
    const tests = findTestFiles(
      db,
      all.map(({ file_path }) => file_path),
    );
    const rows = all.toSorted(nearestFirst(target, tests));
    const direct = groupDirectRows(rows);
    const shown = isSummary ? [] : nearestRows(rows, limit);
    const { matches, leftOut } = withCode(db, shown, root);
    const answer = [
      describeReach({
        walk,
        rows,
        direct,
        tests,
        fileOfTarget: callers?.fileOfTarget ?? new Map(),
        isIndexed,
        isRecursive: callers?.isRecursive ?? false,
        isSure:
          isIndexed &&
          !isGraphBroken &&
          doubts.ofTarget.length + doubts.uses.length === 0,
        noFunction,
        areUsesCut: propertyUses?.isCut ?? false,
      }),
      ...(isSummary || shown.length === rows.length
        ? []
        : [
            doubts.terminated_by === "limit"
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
      summary: {
        ...countUses(summary, doubts.uses, propertyUses !== undefined),
        terminated_by: doubts.terminated_by,
      },
      ...(doubts.possible_calls && { possible_calls: doubts.possible_calls }),
      ...(doubts.not_checked && { not_checked: doubts.not_checked }),
    };
  });
}

const placesOfCalls = (rows: readonly WalkedNode[]): ReadonlySet<string> =>
  new Set(
    rows.flatMap(({ depth, edge, file_path, calls }) =>
      depth === 1 && edge !== "created_by" && calls !== undefined
        ? calls.lines.map((line_start) => placeOf({ file_path, line_start }))
        : [],
    ),
  );

function countUses(
  summary: ImpactSummary,
  uses: readonly WalkedNode[],
  isOfProperty: boolean,
): ImpactSummary {
  if (uses.length === 0) return summary;
  const nodes = summary.nodes + uses.length;
  return {
    ...summary,
    nodes,
    ...(isOfProperty
      ? {
          uses: uses.length,
          uses_by_name: uses.filter(({ by_name }) => by_name).length,
        }
      : { uses_without_call: uses.length }),
    max_depth_reached: Math.max(summary.max_depth_reached, 1),
    by_kind: { symbol: nodes },
  };
}

const rowOfUse = (
  use: NonNullable<WalkedNode["use"]>,
  isByName: boolean,
): WalkedNode => ({
  depth: 1,
  direction: "up",
  edge: "used_by",
  kind: "symbol",
  file_path: use.file_path,
  line_start: use.line_start,
  ...(isByName && { by_name: true }),
  use,
});

const joined = (
  key: "note" | "warning",
  texts: readonly (string | undefined)[],
): Pick<ImpactResult, "note" | "warning"> => {
  const text = texts.filter(Boolean).join(" ");
  return text === "" ? {} : { [key]: text };
};

interface Doubts extends Pick<ImpactResult, "not_checked" | "possible_calls"> {
  uses: readonly WalkedNode[];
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
    propertyUses,
    gaps,
  }: {
    noFunction: NoFunction | undefined;
    propertyUses: PropertyUses | undefined;
    gaps: readonly (string | undefined)[];
  },
): Doubts {
  if (noFunction?.mayHoldFunction === false) {
    return { uses: [], ofTarget: [], warnings: [], notes: gaps, terminated_by };
  }
  const isOpen = terminated_by === "exhausted";
  const { possible_calls, not_checked, uses, mayBeImportedByItself } =
    findPossibleCalls(db, callers, { isListCut: !isOpen });
  const mayMissOne =
    possible_calls !== undefined ||
    matches.some(({ not_followed }) => not_followed);
  const unread = [
    callers.hasSkippedBases ? SKIPPED_BASES_NOTE : undefined,
    mayBeImportedByItself ? importedByItselfNote(target.name) : undefined,
    target.is_private ? privatePropertyNote(target) : undefined,
    target.also_private_in &&
      privateNamesakesNote(target.name, target.also_private_in),
    propertyUses?.linesOfOtherClasses
      ? usesOfOthersNote(target.name, propertyUses)
      : undefined,
    propertyUses && target.property_kind === "property"
      ? objectKeysNote(target.name)
      : undefined,
    ...gaps,
  ].filter((text) => text !== undefined);
  const warnings = possible_calls ? missingCallersWarnings(possible_calls) : [];
  const unchecked = uncheckedOfTarget(
    target.name,
    not_checked ?? {},
    matches.filter((row) => row.depth === 1 && !isOwnClass(db, row, callers)),
  );
  const [first, ...others] = findUnresolvedSubtypes(
    db,
    target.name,
    callers.fileOfTarget.keys(),
  );
  return {
    uses: propertyUses
      ? propertyUses.uses.map(({ by_name, ...place }) =>
          rowOfUse({ ...place, name: target.name }, by_name),
        )
      : uses.map((use) =>
          rowOfUse(use, callers.idsFromObject.has(use.symbol_id)),
        ),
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
    terminated_by: propertyUses?.isCut
      ? "limit"
      : isOpen && mayMissOne
        ? "callers_may_be_missing"
        : isOpen &&
            (not_checked || propertyUses || uses.length + unread.length > 0)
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
  return { uses: [], ofTarget: notes, warnings: [], notes, terminated_by };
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
    firstLineOf(a) - firstLineOf(b) ||
    (a.name ?? "").localeCompare(b.name ?? "");
}

function nearestRows(
  rows: readonly WalkedNode[],
  limit: number,
): readonly WalkedNode[] {
  if (rows.length <= limit) return rows;
  const { uses = [], others = [] } = Object.groupBy(rows, ({ use }) =>
    use === undefined ? "others" : "uses",
  );
  const { up = [], down = [] } = Object.groupBy(
    others.slice(0, limit),
    ({ direction }) => direction,
  );
  const kept = new Set([...up, ...uses, ...down].slice(0, limit));
  return rows.filter((row) => kept.has(row));
}

const firstLineOf = ({ calls, use }: WalkedNode): number =>
  calls?.lines[0] ?? use?.line_start ?? 0;

const AFTER_CALLERS = ["holders", "subtypes", "uses"];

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

function withCode(
  db: CodemapDatabase,
  rows: readonly WalkedNode[],
  root: string | undefined,
): { matches: ImpactMatch[]; leftOut: Map<string, LeftOut> } {
  const direct = rows.filter(
    ({ depth, calls, use }) => depth === 1 && (calls ?? use) !== undefined,
  );
  const readCode =
    root === undefined || direct.length === 0
      ? undefined
      : createCodeReader(
          db,
          root,
          direct.map(({ file_path }) => file_path),
        );
  const leftOut = new Map<string, LeftOut>();
  const read = (place: CodePlace): string | undefined => {
    const found = readCode?.(place);
    if (found === undefined || "code" in found) return found?.code;
    leftOut.set(place.file_path, found.leftOut);
    return undefined;
  };
  const matches = rows.map(({ symbolId: _symbolId, calls, use, ...node }) => {
    if (use !== undefined) {
      const code = read(use);
      return { ...node, ...(code !== undefined && { code }) };
    }
    if (calls === undefined || node.depth > 1) return node;
    const { lines, first } = calls;
    const call = read({ ...first, name: first.callee_name });
    return {
      ...node,
      call_lines: [...new Set(lines)].slice(0, LINES_NAMED),
      ...(lines.length > 1 && { calls: lines.length }),
      ...(call !== undefined && { call }),
    };
  });
  return { matches, leftOut };
}
