import { labelOf } from "./impact-engine";
import type { WalkedImpact, WalkedNode } from "./impact-engine";
import { groupOf } from "./impact-groups";
import type { DirectRows } from "./impact-groups";
import { placeOf } from "./impact-notes";
import { count } from "./name-paths";
import type { NoFunction } from "./target-kind";

const DEFINITIONS_NAMED = 4;
const NAMED_OF_MANY = 3;

export interface Reach {
  walk: WalkedImpact;
  rows: readonly WalkedNode[];
  direct: DirectRows<WalkedNode>;
  tests: ReadonlySet<string>;
  fileOfTarget: ReadonlyMap<number, string>;
  isIndexed: boolean;
  isRecursive: boolean;
  isSure: boolean;
  noFunction: NoFunction | undefined;
  areUsesCut: boolean;
}

export function describeReach(reach: Reach): string {
  const { walk, direct, noFunction } = reach;
  const { target, direction, skipped_backends = [] } = walk;
  const [skipped] = skipped_backends;
  if (skipped !== undefined) return `Nothing to follow: ${skipped.reason}.`;
  const isFile = target.kind === "file";
  return [
    ...describeDefinitions(reach),
    ...(direction === "down"
      ? []
      : [
          ...(isFile
            ? describeImporters(reach)
            : noFunction
              ? describeNoFunction(labelOf(target), noFunction, direct.uses)
              : target.property_kind
                ? describeProperty(reach)
                : describeCallers(reach)),
          ...(target.property_kind ? [] : describeUses(reach)),
          ...describeSubtypes(reach),
          ...describeBehind(reach),
        ]),
    ...(direction === "up" ? [] : describeNext(reach)),
  ].join(" ");
}

function describeDefinitions({ walk, direct, fileOfTarget }: Reach): string[] {
  const { matched_in } = walk.target;
  const name = labelOf(walk.target);
  if (matched_in.length < 2) return [];
  const callers = new Map(matched_in.map((file) => [file, 0]));
  for (const { calls } of direct.certain ?? []) {
    const files = new Set(
      [...(calls?.callee_ids ?? [])].map((id) => fileOfTarget.get(id!)),
    );
    for (const file of files) {
      if (file !== undefined) callers.set(file, callers.get(file)! + 1);
    }
  }
  const all = [...callers].sort(([, a], [, b]) => b - a);
  const hasCallers = all[0]![1] > 0;
  const named = all.slice(
    0,
    all.length <= DEFINITIONS_NAMED ? DEFINITIONS_NAMED : NAMED_OF_MANY,
  );
  const files = named.map(([file, amount]) =>
    hasCallers ? `${file} (${count(amount, "caller")})` : file,
  );
  const others = all.slice(named.length);
  const inOthers = others.reduce((sum, [, amount]) => sum + amount, 0);
  const more =
    others.length === 0
      ? ""
      : ` and ${count(others.length, "more file")}${inOthers > 0 ? ` (${count(inOthers, "caller")})` : ""}`;
  return [
    `${count(all.length, "file")} define \`${name}\`: ${files.join(", ")}${more}. This covers all of them, \`--in <file>\` picks one (\`in\` over MCP and HTTP).`,
  ];
}

function describeCallers(reach: Reach): string[] {
  const { walk, direct, tests, isRecursive, isSure, fileOfTarget } = reach;
  const name = labelOf(walk.target);
  const { certain = [], via_base = [], by_name = [] } = direct;
  const calls = certain.reduce(
    (sum, row) => sum + (row.calls?.lines.length ?? 1),
    0,
  );
  const isFound = certain.length + via_base.length + by_name.length > 0;
  const caller = certain.length === 0 ? "caller" : "more caller";
  return [
    certain.length === 0
      ? `\`${name}\` has no ${isFound ? "certain " : ""}direct caller.`
      : `\`${name}\` has ${count(certain.length, "direct caller")}${calls === certain.length ? "" : ` (${count(calls, "call")})`} in ${inFiles(certain, tests)}.`,
    via_base.length === 0
      ? ""
      : `${count(via_base.length, caller)} ${via_base.length === 1 ? "calls" : "call"} an interface or a base class of it and may run another class (\`via_base\`).`,
    by_name.length === 0
      ? ""
      : `${count(by_name.length, caller)} ${by_name.length === 1 ? "calls" : "call"} something with that name that codemap can't resolve, so it may be something else (\`by_name\`).`,
    !isRecursive
      ? ""
      : fileOfTarget.size === 1
        ? "It also calls itself."
        : "Functions with that name also call one another or themselves.",
    !isSure
      ? ""
      : isFound
        ? "codemap knows of no missing one."
        : "codemap knows of no place that may call it.",
  ].filter(Boolean);
}

function describeNoFunction(
  name: string,
  { what, mayHoldFunction, uses }: NoFunction,
  usesWithoutCall: Reach["direct"]["uses"] = [],
): string[] {
  if (mayHoldFunction) {
    const isUsed = uses.length + usesWithoutCall.length > 0;
    return [
      `\`${name}\` is ${what}, and codemap knows of no ${isUsed ? "call" : "use"} of it.`,
    ];
  }
  const files = new Set(uses.map(({ file_path }) => file_path)).size;
  const [first] = uses;
  return [
    `\`${name}\` is ${what}, so nothing calls it.`,
    first === undefined
      ? "codemap knows of no use of it."
      : `${count(uses.length, "line")} in ${count(files, "file")} ${uses.length === 1 ? "uses" : "use"} it, first ${placeOf(first)}.`,
  ];
}

function describeProperty({
  walk: { target },
  direct,
  tests,
  areUsesCut,
}: Reach): string[] {
  const { uses = [], certain = [], via_base = [], by_name = [] } = direct;
  const callers = certain.length + via_base.length + by_name.length;
  const guesses = uses.filter((row) => row.by_name).length;
  const sure = uses.length - guesses;
  const kind =
    target.property_kind === "getter and setter"
      ? "getter and a setter"
      : target.property_kind;
  const what = `\`${labelOf(target)}\` is a ${target.is_private ? "private " : ""}${kind}`;
  const calls =
    callers === 0
      ? []
      : [
          `${count(callers, "function")} ${callers === 1 ? "calls" : "call"} what it holds.`,
        ];
  if (target.is_private) {
    return [
      `${what}. Only its class can use it, and codemap doesn't list its uses.`,
      ...calls,
    ];
  }
  if (uses.length === 0) {
    return calls.length > 0
      ? [`${what}.`, ...calls]
      : [`${what}, and codemap knows of no use of it.`];
  }
  const isOne = uses.length === 1;
  return [
    `${what}.`,
    `${guesses === 0 ? "It" : "The name"} is used in ${areUsesCut ? "at least " : ""}${count(uses.length, "line")} of ${inFiles(uses, tests)}.`,
    ...(guesses === 0
      ? []
      : [
          sure === 0
            ? `Only the name fits, so ${isOne ? "it" : "they"} may use another one.`
            : `For ${sure} of them codemap knows that ${sure === 1 ? "it uses" : "they use"} this one, for the other${guesses === 1 ? "" : "s"} only the name fits.`,
        ]),
    ...calls,
  ];
}

function describeImporters(reach: Reach): string[] {
  const { walk, direct, tests, isIndexed, isSure } = reach;
  const { name } = walk.target;
  if (!isIndexed) return [`\`${name}\` is not in the index.`];
  const { importers } = direct;
  return [
    importers === undefined
      ? `No file imports \`${name}\`.`
      : `\`${name}\` has direct imports in ${inFiles(importers, tests)}.`,
    !isSure
      ? ""
      : importers === undefined
        ? "codemap knows of no place that may import it."
        : "codemap knows of no missing one.",
  ].filter(Boolean);
}

function inFiles(
  rows: readonly WalkedNode[],
  tests: ReadonlySet<string>,
): string {
  const files = new Set(rows.map(({ file_path }) => file_path));
  const inTests = [...files].filter((file) => tests.has(file)).length;
  const all = count(files.size, "file");
  if (inTests === 0) return all;
  if (inTests < files.size) {
    return `${all}, ${inTests} of them ${inTests === 1 ? "a test file" : "test files"}`;
  }
  return files.size === 1 ? "1 test file" : `${files.size} files, all tests`;
}

function describeUses({ direct, tests }: Reach): string[] {
  const { uses = [] } = direct;
  return uses.length === 0
    ? []
    : [
        `It is used without a call in ${count(uses.length, "line")} of ${inFiles(uses, tests)}.`,
      ];
}

function describeSubtypes({ rows, direct }: Reach): string[] {
  const { subtypes = [] } = direct;
  if (subtypes.length === 0) return [];
  const extending = subtypes.filter(({ edge }) => edge === "extended_by");
  const implementing = subtypes.length - extending.length;
  const behind = rows.filter(
    (row) => row.depth > 1 && groupOf(row) === "subtypes",
  ).length;
  const verb = (amount: number, one: string, many: string): string =>
    `${amount} ${amount === 1 ? one : many}`;
  return [
    `Classes and interfaces: ${[
      extending.length > 0
        ? `${verb(extending.length, "extends", "extend")} it`
        : "",
      implementing > 0
        ? `${verb(implementing, "implements", "implement")} it`
        : "",
      behind > 0
        ? `${verb(behind, "more extends or implements", "more extend or implement")} one of those`
        : "",
    ]
      .filter(Boolean)
      .join(", ")}.`,
  ];
}

function describeBehind({ walk, rows }: Reach): string[] {
  const { summary, target, depth_limit } = walk;
  const behind = rows.filter(
    (row) =>
      row.direction === "up" && row.depth > 1 && groupOf(row) !== "subtypes",
  );
  if (behind.length === 0) return [];
  const steps = Math.max(...behind.map(({ depth }) => depth));
  const isOpen = summary.terminated_by === "limit";
  const what = target.kind === "file" ? "file" : "caller";
  const end = isOpen
    ? ". The walk stopped there, because there are many"
    : steps === depth_limit
      ? ", where the walk stops"
      : "";
  return [
    `${isOpen ? "At least " : ""}${count(behind.length, `more ${what}`)} ${behind.length === 1 ? "is" : "are"} behind these, up to ${steps} steps away${end}.`,
    ...(target.kind === "file"
      ? []
      : [
          `codemap doesn't know whether a caller further up runs \`${labelOf(target)}\`, because it reads no conditions.`,
        ]),
  ];
}

function describeNext({ walk, direct }: Reach): string[] {
  const { target, direction } = walk;
  const isFile = target.kind === "file";
  const next = (isFile ? direct.imports : direct.callees)?.length ?? 0;
  const verb = isFile ? "imports" : "calls";
  const what = count(next, isFile ? "file" : "function");
  if (direction === "down") {
    return [
      `\`${labelOf(target)}\` ${verb} ${next === 0 ? "nothing in the index" : what}.`,
    ];
  }
  return next === 0 ? [] : [`It ${verb} ${what}.`];
}
