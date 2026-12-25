import type { CopyLines } from "../../src/copies/copy-lines";
import { findCopies } from "../../src/copies/find-copies";
import { groupCopies } from "../../src/copies/group-copies";
import { CopiesOfProject } from "../../src/copies/project-copies";
import {
  CopyIndexInMemory,
  describeGroups,
} from "../../src/test-helpers/copies";
import { copyLinesOf, isListed } from "./corpus";
import type { Corpus } from "./corpus";
import { functionsOf } from "./functions";
import { pick, seededRandom } from "./syntax";

function fromScratch(files: ReadonlyMap<string, CopyLines>): string[] {
  const inOtherOrder = new Map([...files].toReversed());
  const copies = findCopies(inOtherOrder);
  return describeGroups(
    groupCopies(copies, (file) => files.get(file)!, isListed),
  );
}

function changedSource(
  corpus: Corpus,
  file: string,
  random: () => number,
): string | undefined {
  const source = corpus.sources.get(file)!;
  const functions = functionsOf(file, source, corpus.lines.get(file)!);
  const other = pick([...corpus.sources.values()], random);
  const kind = Math.floor(random() * 4);
  if (kind === 0) return undefined;
  if (kind === 1) return `${source}\n${other}`;
  if (kind === 2 || functions.length === 0) return other;
  const { start, end } = pick(functions, random);
  return source.slice(0, start) + source.slice(end);
}

export function countWrongUpdates(corpus: Corpus, count: number): number {
  const random = seededRandom(3);
  const index = new CopyIndexInMemory(corpus.lines);
  const project = new CopiesOfProject(
    index,
    findCopies(corpus.lines),
    isListed,
  );
  const files = [...corpus.sources.keys()];
  let wrong = 0;
  for (let at = 0; at < count; at++) {
    const file = pick(files, random);
    const source = changedSource(corpus, file, random);
    const after = source === undefined ? undefined : copyLinesOf(file, source);
    const before = index.replace(file, after);
    project.update(file, before, after);
    const updated = describeGroups(project.groups());
    if (updated.join("\n") !== fromScratch(index.all()).join("\n")) wrong++;
  }
  return wrong;
}
