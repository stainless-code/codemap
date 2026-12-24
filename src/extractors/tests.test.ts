import { describe, expect, it } from "bun:test";

import { extractFileData } from "../parser";

function suitesOf(source: string, path = "src/a.test.ts") {
  return extractFileData(`/proj/${path}`, source, path).testSuites;
}

describe("testsExtractor", () => {
  it("records a test behind a condition once, by its title", () => {
    const rows = suitesOf('test.skipIf(isWindows)("adds", () => {});');
    expect(rows.map(({ name }) => name)).toEqual(["adds"]);
  });

  it("takes a title that is no string only in a test file with a function or modifier", () => {
    const source = "test(title, () => {}); test.skip(other, fn); it(value);";
    expect(suitesOf(source).map(({ name }) => name)).toEqual([
      "title",
      "other",
    ]);
    expect(suitesOf(source, "src/a.ts")).toEqual([]);
  });

  it("does not take Playwright's test.skip(condition, reason) for a test", () => {
    expect(suitesOf('test.skip(isMobile, "no hover on touch");')).toEqual([]);
  });

  it("marks the expressions in a template title", () => {
    const [row] = suitesOf("test(`adds ${a} and ${b}`, () => {});");
    expect(row?.name).toBe("adds ${…} and ${…}");
  });

  it("prefers vitest when a file imports several frameworks", () => {
    const [row] = suitesOf(
      'import "mocha"; import "@jest/globals"; import "vitest"; it("a", f);',
    );
    expect(row?.framework).toBe("vitest");
  });
});
