import { expect, it } from "bun:test";

import {
  copyLinesFrom,
  CopyIndexInMemory,
  describeGroups,
  groupsIn,
  linesOfFiles,
} from "../test-helpers/copies";
import { COMMON_FROM, findCopies } from "./find-copies";
import { CopiesOfProject } from "./project-copies";

const code = (name: string, changed = 0): string =>
  Array.from(
    { length: 10 },
    (_, at) =>
      `${name}${at < changed ? "Other" : ""}${at}(state.first, state.last, state.next);`,
  ).join("\n");

function updated(
  files: Record<string, string>,
  ...changes: [file: string, source: string | undefined][]
) {
  const sources = { ...files };
  const index = new CopyIndexInMemory(linesOfFiles(files));
  const project = new CopiesOfProject(index, findCopies(index.all()));
  for (const [file, source] of changes) {
    const after = source === undefined ? undefined : copyLinesFrom(source);
    project.update(file, index.replace(file, after), after);
    if (source === undefined) delete sources[file];
    else sources[file] = source;
  }
  return {
    groups: describeGroups(project.groups()),
    fromScratch: describeGroups(groupsIn(sources)),
  };
}

const FILES = {
  "a.ts": code("run"),
  "b.ts": code("run", 1),
  "c.ts": `${code("go")}\n${code("run", 2)}`,
  "d.ts": code("go", 1),
};

it.each([
  ["a new file", ["e.ts", code("go")]],
  ["a removed file", ["a.ts", undefined]],
  ["a changed file", ["c.ts", `start(1);\n${code("run")}`]],
  ["a file that lost its copies", ["c.ts", "start(1);"]],
] as [string, [string, string | undefined]][])(
  "gives the same groups as from scratch after %s",
  (_, change) => {
    const { groups, fromScratch } = updated(FILES, change);
    expect(groups.length).toBeGreaterThan(0);
    expect(groups).toEqual(fromScratch);
  },
);

it("gives the same groups after code becomes common and rare again", () => {
  const many = Object.fromEntries(
    Array.from({ length: COMMON_FROM }, (_, at) => [`${at}.ts`, code("run")]),
  );
  const common = updated(many, ["new.ts", code("run")]);
  expect(common.groups).toEqual([]);
  expect(common.fromScratch).toEqual([]);
  const rare = updated(many, ["new.ts", code("run")], ["7.ts", "start(1);"]);
  expect(rare.groups).toHaveLength(1);
  expect(rare.groups).toEqual(rare.fromScratch);
});
