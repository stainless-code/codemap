import { describe, expect, it } from "bun:test";

import { describeGroups, groupsIn } from "../test-helpers/copies";
import { hasOtherContent } from "./compare";

const steps = (name: string, from: number, count: number): string =>
  Array.from(
    { length: count },
    (_, at) => `  ${name}${from + at}(input.first, input.last, input.next);`,
  ).join("\n");

const code = (own: number, name = "run"): string =>
  `function ${name}(input) {\n${steps("same", 0, 10 - own)}\n${steps(name, 0, own)}\n}`;

const placesOf = (files: Record<string, string>): string[][] =>
  groupsIn(files).map(({ reference, places }) =>
    [reference, ...places].map(
      ({ file, startLine, endLine }) => `${file}:${startLine}-${endLine}`,
    ),
  );

describe("groupCopies", () => {
  it("names one place and all others that have its code", () => {
    const files = { "a.ts": code(0), "b.ts": code(0), "c.ts": code(0) };
    expect(placesOf(files)).toEqual([["a.ts:1-13", "b.ts:1-13", "c.ts:1-13"]]);
  });

  it("takes the largest place as reference and compares each place with all of it", () => {
    const [group, ...others] = groupsIn({
      "a.ts": code(0),
      "b.ts": code(0),
      "c.ts": code(0).replace("\n}", `\n${steps("more", 0, 2)}\n}`),
    });
    expect(others).toEqual([]);
    expect(group!.reference.file).toBe("c.ts");
    expect(group!.places.map(({ copy }) => copy.similarity)).toEqual([
      83 / 99,
      83 / 99,
    ]);
  });

  it("makes no chains", () => {
    const part = (from: number) =>
      `function run(input) {\n${steps("step", from, 20)}\n}`;
    const files = { "a.ts": part(0), "b.ts": part(5), "c.ts": part(10) };
    const groups = groupsIn(files).map(({ reference, places }) => [
      reference.file,
      ...places.map(({ file }) => file),
    ]);
    expect(groups).toEqual([
      ["a.ts", "b.ts"],
      ["b.ts", "a.ts", "c.ts"],
    ]);
  });

  it("lists a smaller piece on its own when it is in more places", () => {
    const small = steps("small", 0, 8);
    const large = (name: string) =>
      `function ${name}(input) {\n${steps("large", 0, 12)}\n  if (input.isOpen) {\n${small}\n  }\n}`;
    expect(
      placesOf({
        "a.ts": large("run"),
        "b.ts": large("run"),
        "c.ts": `function other(input, more) {\n  start(more);\n${small}\n}`,
      }),
    ).toEqual([
      ["a.ts:1-24", "b.ts:1-24"],
      ["a.ts:15-22", "b.ts:15-22", "c.ts:3-10"],
    ]);
  });

  it("gives the same groups whatever the order of the files", () => {
    const sources: [string, string][] = [
      ["a.ts", code(0)],
      ["b.ts", code(1)],
      ["c.ts", code(2, "go")],
      ["d.ts", `${code(0)}\n${code(1, "again")}`],
    ];
    const inOrder = describeGroups(groupsIn(Object.fromEntries(sources)));
    const reversed = Object.fromEntries(sources.toReversed());
    expect(inOrder.length).toBeGreaterThan(0);
    expect(describeGroups(groupsIn(reversed))).toEqual(inOrder);
  });

  it("keeps equal places apart from places with other content", () => {
    const messages = (language: string) =>
      `function message(issue) {\n${Array.from(
        { length: 12 },
        (_, at) =>
          `  if (issue.is${at}) return text${at}("${language} ${at}");`,
      ).join("\n")}\n}`;
    const files = {
      "at.ts": messages("German"),
      "de.ts": messages("German"),
      "fr.ts": messages("French"),
    };
    const listed = groupsIn(files, (copy) => !hasOtherContent(copy));
    const leftOut = groupsIn(files, hasOtherContent);
    const filesOf = (groups: typeof listed) =>
      groups.map(({ reference, places }) =>
        [reference, ...places].map(({ file }) => file),
      );
    expect(filesOf(listed)).toEqual([["at.ts", "de.ts"]]);
    expect(filesOf(leftOut)).toEqual([
      ["at.ts", "fr.ts"],
      ["de.ts", "fr.ts"],
    ]);
  });
});
