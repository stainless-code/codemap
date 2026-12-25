import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkStatement, sourcesIn } from "./check-copies";

const A = `function total(orders) {
  let sum = 0;
  for (const order of orders) sum += order.price;
  log("total", sum);
  return sum;
}`;
const B = `function total(items) {
  let sum = 0;
  if (items.isOpen) {
    for (const order of items) sum += order.price;
  }
  log("sum", sum);
  return sum;
}`;

const at = (source, text) => ({
  start: source.indexOf(text),
  end: source.indexOf(text) + text.length,
});

const TRUE = {
  a: {
    file: "a.ts",
    start: 0,
    end: A.length,
    startLine: 1,
    endLine: 6,
    onlyHere: [],
    linesOnlyHere: 0,
  },
  b: {
    file: "b.ts",
    start: 0,
    end: B.length,
    startLine: 1,
    endLine: 8,
    onlyHere: [
      {
        start: B.indexOf("if ("),
        end: B.indexOf("  log") - 1,
        except: [at(B, "for (const order of items) sum += order.price;")],
      },
    ],
    linesOnlyHere: 2,
  },
  names: [["orders", "items"]],
  values: [["total", "sum"]],
};

function problemsOf(statement) {
  const folder = mkdtempSync(join(tmpdir(), "check-copies-"));
  try {
    writeFileSync(join(folder, "a.ts"), A);
    writeFileSync(join(folder, "b.ts"), B);
    return checkStatement(statement, sourcesIn(folder));
  } finally {
    rmSync(folder, { recursive: true });
  }
}

it("confirms a true statement", () => {
  expect(problemsOf(TRUE)).toEqual([]);
});

it.each([
  ["a name is missing", { names: [] }, 'name not listed: ["orders","items"]'],
  [
    "a name is made up",
    { names: [...TRUE.names, ["sum", "all"]] },
    'name listed, but not there: ["sum","all"]',
  ],
  ["a text is missing", { values: [] }, 'value not listed: ["total","sum"]'],
  [
    "a text is listed twice",
    { values: [...TRUE.values, ...TRUE.values] },
    "value listed twice",
  ],
  [
    "code is missing",
    { b: { ...TRUE.b, onlyHere: [], linesOnlyHere: 0 } },
    "different code: body ForOfStatement in line 3 and body IfStatement in line 3",
  ],
  [
    "the number of lines is wrong",
    { b: { ...TRUE.b, linesOnlyHere: 3 } },
    "3 lines are said to be only here, but it is 2",
  ],
  [
    "the place has other lines",
    { a: { ...TRUE.a, endLine: 5 } },
    "the lines don't belong to the place",
  ],
  [
    "the place ends inside a statement",
    { a: { ...TRUE.a, end: A.length - 1 } },
    "the place cuts through BlockStatement in lines 1 to 6",
  ],
  [
    "a listed piece is no code",
    {
      a: {
        ...TRUE.a,
        onlyHere: [{ start: 24, end: 25, except: [] }],
      },
    },
    "a listed piece holds no code",
  ],
])("objects when %s", (_, change, problem) => {
  expect(problemsOf({ ...TRUE, ...change })).toContain(problem);
});

it("objects when equal code is listed as different", () => {
  const line = "return sum;";
  const problems = problemsOf({
    ...TRUE,
    a: {
      ...TRUE.a,
      onlyHere: [{ ...at(A, line), except: [] }],
      linesOnlyHere: 1,
    },
    b: {
      ...TRUE.b,
      onlyHere: [...TRUE.b.onlyHere, { ...at(B, line), except: [] }],
      linesOnlyHere: 3,
    },
  });
  expect(problems).toHaveLength(1);
  expect(problems[0]).toStartWith("listed as different, but equal");
});
