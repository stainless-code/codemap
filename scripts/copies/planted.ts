import { extname } from "node:path";

import type { Node } from "oxc-parser";

import type { CopyLines } from "../../src/copies/copy-lines";
import { copiesOf, indexCopyLines } from "../../src/copies/find-copies";
import type { CopyIndex } from "../../src/copies/find-copies";
import { walkPattern } from "../../src/extractors/params";
import { copyLinesOf, isTest, parse } from "./corpus";
import type { Corpus } from "./corpus";
import { functionsOf, namesDeclaredIn } from "./functions";
import type { Original } from "./functions";
import {
  applyEdits,
  nodesIn,
  pick,
  renameLocals,
  seededRandom,
  shuffled,
} from "./syntax";
import type { Edit } from "./syntax";

const PER_REPOSITORY = 100;
const PASTED_FILE = "~pasted";
const ENDS_BLOCK = /^(?:Return|Throw|Break|Continue)/;
const SURROUNDING_STATEMENTS = 8;

export const KINDS = [
  "same names",
  "other names",
  "inside another function",
] as const;
type Kind = (typeof KINDS)[number];

interface Material {
  statements: string[];
  members: string[];
}

export interface PlantedCopy {
  repository: string;
  kind: Kind;
  changes: number;
  originalTokens: number;
  foundTokens: number;
}

const isOneLine = (source: string, { start, end }: Node): boolean =>
  !source.slice(start, end).includes("\n");

function materialOf(corpus: Corpus, random: () => number): Material {
  const statements = new Set<string>();
  const members = new Set<string>();
  for (const [file, source] of shuffled([...corpus.sources], random).slice(
    0,
    200,
  )) {
    for (const node of nodesIn(parse(file, source)!)) {
      if (
        node.type === "ExpressionStatement" &&
        node.expression.type === "CallExpression" &&
        isOneLine(source, node) &&
        !/\b(?:await|super|yield)\b/.test(source.slice(node.start, node.end))
      ) {
        statements.add(source.slice(node.start, node.end).replace(/;?$/, ";"));
      }
      if (
        node.type === "MemberExpression" &&
        node.property.type === "Identifier" &&
        !node.computed
      ) {
        members.add(node.property.name);
      }
    }
  }
  return { statements: [...statements], members: [...members] };
}

interface Change {
  sourceLine: number;
  edit: Edit;
}

function possibleChanges(
  { source, node }: Original,
  { statements, members }: Material,
  random: () => number,
): Change[][] {
  const change = (at: number, end: number, text: string): Change => ({
    sourceLine: source.slice(0, at).split("\n").length,
    edit: { start: at, end, text },
  });
  const inner = [...nodesIn(node)];
  const statementsInside = inner.flatMap((block) =>
    block.type === "BlockStatement" ? block.body : [],
  );
  const added = statementsInside
    .filter(({ type }) => !ENDS_BLOCK.test(type))
    .map(({ end }) => change(end, end, `\n${pick(statements, random)}`));
  const removed = statementsInside
    .filter((statement) => statement.type === "ExpressionStatement")
    .filter((statement) => isOneLine(source, statement))
    .map(({ start, end }) => change(start, end, ""));
  const edited = inner.flatMap((access) => {
    if (access.type !== "MemberExpression" || access.computed) return [];
    if (access.property.type !== "Identifier") return [];
    const { start, end } = access.property;
    return [change(start, end, `${pick(members, random)}Changed`)];
  });
  return [added, removed, edited].filter((changes) => changes.length > 0);
}

function chooseChanges(
  original: Original,
  count: number,
  material: Material,
  random: () => number,
): Edit[] | undefined {
  const possible = possibleChanges(original, material, random);
  const chosen = new Map<number, Edit>();
  for (let tries = 0; tries < 100 && chosen.size < count; tries++) {
    if (possible.length === 0) return undefined;
    const { sourceLine, edit } = pick(pick(possible, random), random);
    if (!chosen.has(sourceLine)) chosen.set(sourceLine, edit);
  }
  return chosen.size === count ? [...chosen.values()] : undefined;
}

function paste(
  original: Original,
  kind: Kind,
  changes: readonly Edit[],
  { statements }: Material,
  random: () => number,
): string {
  const { source, node, isMethod } = original;
  const locals = namesDeclaredIn(node);
  const renames = kind === "same names" ? [] : renameLocals(node, locals);
  const isRemoved = ({ start, end }: Edit) =>
    changes.some(
      (change) =>
        change.text === "" && start >= change.start && end <= change.end,
    );
  const edits = [...changes, ...renames.filter((edit) => !isRemoved(edit))];
  const edited = (start: number, end: number): string =>
    applyEdits(
      source.slice(start, end),
      edits
        .filter((edit) => edit.start >= start && edit.end <= end)
        .map(({ start: from, end: to, text }) => ({
          start: from - start,
          end: to - start,
          text,
        })),
    );
  if (kind !== "inside another function") {
    const code = edited(original.start, original.end);
    return isMethod ? `class Pasted {\n${code}\n}` : code;
  }
  const around = () =>
    Array.from({ length: SURROUNDING_STATEMENTS }, () =>
      pick(statements, random),
    ).join("\n");
  const params = node.params.flatMap((param) =>
    [...walkPattern(param)].map(({ id }) => `${id.name}Renamed`),
  );
  const declared = params.length === 0 ? "" : `let ${params.join(", ")};\n`;
  const body = edited(node.body!.start + 1, node.body!.end - 1);
  return `async function surrounding() {\n${around()}\n${declared}${body}\n${around()}\n}`;
}

function tokensFound(
  { file, firstLine, lastLine }: Original,
  pasted: CopyLines,
  index: CopyIndex,
): number {
  const copies = copiesOf(PASTED_FILE, {
    lines: (name) => (name === PASTED_FILE ? pasted : index.lines(name)),
    findUncommon: (keys) => index.findUncommon(keys),
  });
  return Math.max(
    0,
    ...copies
      .filter(({ fileA, a }) => {
        const isOriginal = a.firstLine <= lastLine && a.lastLine >= firstLine;
        return fileA === file && isOriginal;
      })
      .map(({ tokens }) => tokens),
  );
}

export function plantCopies(corpus: Corpus): PlantedCopy[] {
  const random = seededRandom(1);
  const originals = shuffled(
    [...corpus.sources].flatMap(([file, source]) =>
      isTest(file) ? [] : functionsOf(file, source, corpus.lines.get(file)!),
    ),
    random,
  ).slice(0, PER_REPOSITORY);
  const material = materialOf(corpus, random);
  const index = indexCopyLines(corpus.lines);
  const results: PlantedCopy[] = [];
  for (const original of originals) {
    for (const kind of KINDS) {
      for (const changes of [0, 1, 2, 3]) {
        const edits = chooseChanges(original, changes, material, random);
        if (edits === undefined) continue;
        const code = paste(original, kind, edits, material, random);
        const pasted = copyLinesOf(
          `${PASTED_FILE}${extname(original.file)}`,
          code,
        );
        if (pasted === undefined) continue;
        results.push({
          repository: corpus.name,
          kind,
          changes,
          originalTokens: original.tokens,
          foundTokens: tokensFound(original, pasted, index),
        });
      }
    }
  }
  return results;
}
