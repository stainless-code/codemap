import { expect, it } from "bun:test";

import { CopyLineWriter } from "./copy-lines";
import type { CopyLines } from "./copy-lines";
import { findCopies } from "./find-copies";

const ASSIGNMENT = /^(\s*)(\w+) = (\w+)\((.*)\)$/;

function linesOfIndentedLanguage(source: string): CopyLines {
  const writer = new CopyLineWriter((line) => line);
  writer.scopeOfNames(0, 0, () => {
    source.split("\n").forEach((text, at) => {
      const [, , target, called, inputs] = ASSIGNMENT.exec(text)!;
      writer.line(at + 1, at + 1, () => {
        writer.name(target!, "declared");
        writer.logic(called!);
        for (const input of inputs!.split(", ")) {
          if (/^\d/.test(input)) writer.value("number", input);
          else writer.name(input, "used");
        }
      });
    });
  });
  return writer.finish();
}

it("finds copies in the lines of any language", () => {
  const script = (input: string) =>
    [
      `${input} = read(10)`,
      ...Array.from(
        { length: 12 },
        (_, at) => `step${at + 1} = call${at}(${input}, ${at}, step${at})`,
      ),
    ].join("\n");
  const [copy] = findCopies(
    new Map([
      ["a.lang", linesOfIndentedLanguage(script("order"))],
      ["b.lang", linesOfIndentedLanguage(script("entry"))],
    ]),
  );
  expect(copy).toMatchObject({
    fileA: "a.lang",
    fileB: "b.lang",
    a: { startLine: 1, endLine: 13 },
    b: { startLine: 1, endLine: 13 },
    tokens: 63,
    logic: 13,
    similarity: 1,
    changedNames: 1,
  });
});
