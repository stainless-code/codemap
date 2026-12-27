import { describe, expect, test } from "bun:test";

import { compilePattern, findNeededText } from "./text-search-pattern";
import type { PatternRequest } from "./text-search-pattern";

function find(line: string, request: PatternRequest): string | undefined {
  const pattern = compilePattern(request);
  const match = pattern.findIn(line);
  const mayMatch = pattern.mayMatch(Buffer.from(line), () => line);
  if (match && !mayMatch) throw new Error("the file would be left out");
  return match && line.slice(match.start, match.end);
}

describe("a fixed text", () => {
  test("has no special characters", () => {
    expect(find("await Cannot ${method}", { texts: ["Cannot ${"] })).toBe(
      "Cannot ${",
    );
    expect(find("a.b", { texts: ["a.b"] })).toBe("a.b");
    expect(find("axb", { texts: ["a.b"] })).toBeUndefined();
  });

  test("counts the case, unless any case is asked for", () => {
    expect(find("ÄPFEL", { texts: ["äpfel"] })).toBeUndefined();
    expect(find("ÄPFEL", { texts: ["äpfel"], ignoreCase: true })).toBe("ÄPFEL");
  });

  test("of several the first one in the line counts", () => {
    expect(find("one two", { texts: ["two", "one"] })).toBe("one");
    expect(find("one two", { texts: ["one", "two"] })).toBe("one");
    expect(find("only two", { texts: ["one", "two"] })).toBe("two");
  });

  test("as a whole word isn't part of a longer one, in any script", () => {
    const wholeWord = true;
    expect(find("idea", { texts: ["id"], wholeWord })).toBeUndefined();
    expect(find("grid", { texts: ["id"], wholeWord })).toBeUndefined();
    expect(find("größe", { texts: ["gr"], wholeWord })).toBeUndefined();
    expect(find("(id)", { texts: ["id"], wholeWord })).toBe("id");
    expect(find("id_1 id", { texts: ["id"], wholeWord })).toBe("id");
    expect(find("a --x b", { texts: ["--x"], wholeWord })).toBe("--x");
  });
});

describe("a regular expression", () => {
  const regex = true;

  test("matches in one line", () => {
    expect(find("x-powered-by", { texts: ["x-?powered-?by"], regex })).toBe(
      "x-powered-by",
    );
    expect(find("  end", { texts: ["^end|end$"], regex })).toBe("end");
  });

  test("takes the escapes of other tools", () => {
    expect(find('a-b "c"', { texts: ['a\\-b\\ \\"c\\"'], regex })).toBe(
      'a-b "c"',
    );
  });

  test("keeps its choices together as a whole word", () => {
    const wholeWord = true;
    expect(find("cats dog", { texts: ["cat|dog"], regex, wholeWord })).toBe(
      "dog",
    );
  });

  test("keeps the numbers of its groups as a whole word", () => {
    expect(
      find("say abab", { texts: ["(ab)\\1"], regex, wholeWord: true }),
    ).toBe("abab");
  });

  test("that isn't valid is named", () => {
    expect(() => compilePattern({ texts: ["("], regex })).toThrow(
      "Not a valid regular expression: (",
    );
    expect(() => compilePattern({ texts: ["\\<a"], regex })).toThrow(
      "Not a valid regular expression: \\<a",
    );
  });
});

test("an empty text and a text with a line break are refused", () => {
  expect(() => compilePattern({ texts: [""] })).toThrow(
    "An empty text is on every line.",
  );
  expect(() => compilePattern({ texts: ["a\nb"] })).toThrow(
    "Search goes line by line: a text can't have line breaks.",
  );
});

test.each([
  ["collab_mode", "collab_mode"],
  ["\\w+Error", "Error"],
  ["\\bdebounce\\(", "debounce("],
  ["x-?powered-?by", "powered"],
  ["ab*c", "a"],
  ["abc+d", "abc"],
  ["ab{0,2}cd", "cd"],
  ["(?:abc)?de", "de"],
  ["(abc)", ""],
  ["one|two", ""],
  ["[abc]d", "d"],
  ["[)]a(b)c", "a"],
  ["a.b", "a"],
  ["\\x41bc", "bc"],
  ["\\u0041\\u{42}\\p{L}cd", "cd"],
  ["(?<!abc)de", "de"],
  ["(?<abc>x)\\k<abc>y", "y"],
  ["😀+a", "😀"],
  ["a😀?bc", "bc"],
  ["\\.env\\d", ".env"],
])("every match of %s contains %j", (source, needed) => {
  expect(findNeededText(source)).toBe(needed);
});
