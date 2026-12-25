import { describe, expect, it } from "bun:test";

import { copiesIn, placesOf } from "../test-helpers/copies";
import { hasOtherContent } from "./compare";

const TOTAL = `export function totalOf(orders, rate) {
  let total = 0;
  for (const order of orders) {
    if (order.cancelled) continue;
    const price = order.price * order.amount;
    total += price - order.discount;
  }
  const tax = total * rate;
  log.info("total", total);
  if (tax > 100) {
    notify(total, tax);
    archive.store(orders.first, orders.last, total);
  }
  return Math.round(total + tax);
}
`;

const edited = (...edits: [from: string, to: string][]): string =>
  edits.reduce((source, [from, to]) => {
    if (!source.includes(from)) throw new Error(`"${from}" is not in the code`);
    return source.replaceAll(from, to);
  }, TOTAL);

const save = (kind: string): string => `function save(input) {
  if (input.title) store.title("${kind}", input.title, input.id);
  if (input.owner) store.owner("${kind}", input.owner, input.id);
  if (input.state) store.state("${kind}", input.state, input.id);
  if (input.price) store.price("${kind}", input.price, input.id);
  if (input.size) store.size("${kind}", input.size, input.id);
}`;

describe("findCopies", () => {
  it("finds the same function in two files and says where it is", () => {
    const [copy, ...others] = copiesIn({
      "a.ts": TOTAL,
      "b.ts": `// a comment\n\n${TOTAL}`,
    });
    expect(others).toEqual([]);
    expect(placesOf(copy!)).toEqual(["a.ts:1-15", "b.ts:3-17"]);
    expect(copy).toMatchObject({
      similarity: 1,
      changedNames: 0,
      changedValues: 0,
    });
  });

  it("counts other names, values and lines instead of losing the copy", () => {
    const [copy] = copiesIn({
      "a.ts": TOTAL,
      "b.ts": edited(
        ["totalOf", "sumOf"],
        ["order.", "entry."],
        ["const order ", "const entry "],
        ['"total"', '"sum"'],
        ["100", "50"],
        ["  const tax", "  audit.push(total);\n  const tax"],
      ),
    });
    expect(copy).toMatchObject({
      changedNames: 2,
      changedValues: 2,
      similarity: 59 / 65,
    });
    expect(placesOf(copy!)).toEqual(["a.ts:1-15", "b.ts:1-16"]);
  });

  it("counts the same change of a text once", () => {
    const [copy] = copiesIn({ "a.ts": save("order"), "b.ts": save("invoice") });
    expect(copy).toMatchObject({
      tokens: 58,
      similarity: 53 / 58,
      changedValues: 1,
      changedContent: 1 / 58,
    });
  });

  it("wants one name to stand for one name", () => {
    const [copy] = copiesIn({
      "a.ts": TOTAL,
      "b.ts": edited(["notify(total, tax)", "notify(tax, total)"]),
    });
    expect(copy).toMatchObject({ changedNames: 0, similarity: 57 / 61 });
  });

  it("lets a name stand for another one once it is declared again", () => {
    const loops = (first: string, second: string) => `
      function scan(rows, columns) {
        for (const ${first} of rows) report.addRow(${first}.id, ${first}.size, ${first}.title, ${first}.owner, ${first}.age, ${first}.state);
        for (const ${second} of columns) report.addColumn(${second}.id, ${second}.size, ${second}.title, ${second}.owner, ${second}.age, ${second}.state);
        for (const ${first} of rows) report.closeRow(${first}.id, ${first}.size, ${first}.title, ${first}.owner, ${first}.age, ${first}.state);
      }`;
    const [copy] = copiesIn({
      "a.ts": loops("item", "item"),
      "b.ts": loops("row", "column"),
    });
    expect(copy).toMatchObject({ similarity: 1, changedNames: 2 });
  });

  it("frees a name when its partner is declared again", () => {
    const fields = (name: string) =>
      ["id", "size", "title", "owner", "age", "state"]
        .map((field) => `${name}.${field}`)
        .join(", ");
    const rows = (outer: string, first: string, second: string) => `
      function scan(rows, ${outer}) {
        rows.forEach((${first}) => report.open(${fields(first)}));
        rows.forEach((${second}) => report.close(${fields(second)}));
        report.save(${fields(outer)});
      }`;
    const [one, other] = [
      rows("entry", "entry", "other"),
      rows("outer", "item", "item"),
    ];
    for (const files of [
      { "a.ts": one, "b.ts": other },
      { "a.ts": other, "b.ts": one },
    ]) {
      expect(copiesIn(files)).toMatchObject([{ similarity: 1 }]);
    }
  });

  it("goes back to the beginning of a copy whose first lines changed", () => {
    const [copy] = copiesIn({
      "a.ts": TOTAL,
      "b.ts": edited(["let total = 0;", "let total = start();"]),
    });
    expect(copy).toMatchObject({ similarity: 58 / 62 });
    expect(placesOf(copy!)).toEqual(["a.ts:1-15", "b.ts:1-15"]);
  });

  it("finds a block inside a larger function", () => {
    const body = TOTAL.split("\n").slice(1, -2).join("\n");
    const [copy] = copiesIn({
      "a.ts": TOTAL,
      "b.ts": `function report(input) {\n  const { orders, rate } = open(input.file, input.mode);\n${body}\n}`,
    });
    expect(placesOf(copy!)).toEqual(["a.ts:2-14", "b.ts:3-15"]);
  });

  it("finds two copies in one file", () => {
    const copies = copiesIn({
      "a.ts": `${TOTAL}${edited(["totalOf", "sumOf"])}`,
    });
    expect(copies.map(placesOf)).toEqual([["a.ts:1-15", "a.ts:16-30"]]);
  });

  it("doesn't let the two sides of a copy in one file overlap", () => {
    const copies = copiesIn({
      "a.ts": ["one", "two", "three", "four"]
        .map((name) => edited(["totalOf", name]))
        .join(""),
    });
    expect(copies.length).toBeGreaterThan(0);
    for (const { a, b } of copies) {
      expect(a.endLine).toBeLessThan(b.startLine);
    }
  });

  it("doesn't call a place a copy of itself", () => {
    const list = (...added: number[]) =>
      `  new Words([${[...Array(60).keys(), ...added].join(", ")}]),`;
    const copies = copiesIn({
      "a.ts": `use([\n${[list(), list(1), list(2), list(), list(3)].join("\n")}\n]);`,
    });
    expect(copies.length).toBeGreaterThan(0);
    for (const { a, b } of copies) expect(a.lastLine).toBeLessThan(b.firstLine);
  });

  it("doesn't call code a copy of the code around it", () => {
    const nested = (inner: string) => `if (a.b(c, d, e, f, g)) {
      ${Array.from({ length: 10 }, (_, at) => `h.step${at}(a, c, d);`).join("\n")}
      ${inner}
    }`;
    expect(copiesIn({ "a.ts": nested(nested("")) }).map(placesOf)).toEqual([
      ["a.ts:2-11", "a.ts:13-22"],
    ]);
  });

  it("ends a copy that began inside a block with the block", () => {
    const wrapped = (start: string, condition: string) => `
      function check(${start}) {
        if (${condition}) {
          log.info("start", total.before, total.after, rate.id, rate.name);
          notify(orders.first, orders.last, total.before, total.after);
          store.write(rate.id, orders.first.id, orders.last.id, tax.id);
          queue.push(tax.first, tax.last, total.before, total.after);
          cache.drop(orders.first.key, orders.last.key, rate.key);
        }
        close(total.before, total.after, orders.first, rate.key);
      }`;
    const [copy] = copiesIn({
      "a.ts": wrapped("orders, rate, tax, total", "orders.length > rate.limit"),
      "b.ts": wrapped("{ orders, rate, tax, total }", "isOpen(tax)"),
    });
    expect(placesOf(copy!)).toEqual(["a.ts:4-8", "b.ts:4-8"]);
  });

  const steps = (count: number, ...inputs: [string, string]) =>
    Array.from(
      { length: count },
      (_, at) => `run${at}(${inputs[0]}.first, ${inputs[1]}.last, state.next);`,
    );

  it("ends a copy before a line that is the same by chance", () => {
    const code = (own: string) =>
      [
        ...steps(8, "queue", "queue"),
        ...steps(3, own, own),
        "save(state.first, state.last);",
      ].join("\n");
    const [copy] = copiesIn({ "a.ts": code("left"), "b.ts": code("right") });
    expect(placesOf(copy!)).toEqual(["a.ts:1-8", "b.ts:1-8"]);
  });

  it("counts a tiny line that is the same between two changed ones", () => {
    const code = (...changed: string[]) =>
      [
        ...steps(8, "queue", "queue"),
        ...changed,
        ...steps(8, "list", "list"),
      ].join("\n");
    const [copy] = copiesIn({
      "a.ts": code("left.open(1, 2, 3);", "stop();"),
      "b.ts": code("stop();", "right.close(1, 2, 3);"),
    });
    expect(copy).toMatchObject({ tokens: 130, similarity: 130 / 136 });
  });

  it("finds a copy after a line that ties the names in another way", () => {
    const code = (params: string, first: string, rest: string) =>
      [
        `function run(${params}) {`,
        `  prepare(${first});`,
        ...steps(9, rest, rest),
        "}",
      ].join("\n");
    const [copy] = copiesIn({
      "a.ts": code("left", "left", "left"),
      "b.ts": code("right, other", "right", "other"),
    });
    expect(placesOf(copy!)).toEqual(["a.ts:3-11", "b.ts:3-11"]);
  });

  it("finds nothing below 50 tokens", () => {
    const body = (calls: number) =>
      `function run(queue) {\n${Array.from(
        { length: calls },
        (_, at) => `  queue.step${at}(queue.first, queue.last);`,
      ).join("\n")}\n}`;
    expect(copiesIn({ "a.ts": body(6), "b.ts": body(6) })).toEqual([]);
    expect(copiesIn({ "a.ts": body(7), "b.ts": body(7) })).toMatchObject([
      { tokens: 52 },
    ]);
  });

  it("finds nothing when less than 70 % of the longer side is the same", () => {
    const mixed = (own: string) =>
      Array.from(
        { length: 8 },
        (_, at) =>
          `same.step${at}(same.first, same.last, same.next);\n${own}${at}.go(${own}.x, 1);`,
      ).join("\n");
    expect(copiesIn({ "a.ts": mixed("left"), "b.ts": mixed("right") })).toEqual(
      [],
    );
  });

  it("finds nothing in different or half-changed code", () => {
    const other = `export function parse(text) {
      const words = text.split(" ");
      for (const word of words) dictionary.add(word.toLowerCase());
      while (stack.length > 0) emit(stack.pop());
      return words.map((word) => dictionary.get(word) ?? unknown(word));
    }`;
    const half = edited(
      ["order.price * order.amount", "lookUp(order)"],
      ["total += price - order.discount", "total = Math.max(total, price)"],
      ["log.info", "console.warn"],
      ["total * rate", "taxFor(total)"],
      ["Math.round(total + tax)", "{ total, tax }"],
    );
    expect(copiesIn({ "a.ts": TOTAL, "b.ts": other })).toEqual([]);
    expect(copiesIn({ "a.ts": TOTAL, "b.ts": half })).toEqual([]);
  });

  it("finds plain data only with the same values", () => {
    const table = (unit: string) =>
      `export const sizes = {\n${Array.from(
        { length: 30 },
        (_, at) => `  size${at}: { width: ${at}, unit: "${unit}" },`,
      ).join("\n")}\n};`;
    expect(
      copiesIn({ "a.ts": table("px"), "b.ts": table("px") }).map(placesOf),
    ).toEqual([["a.ts:1-32", "b.ts:1-32"]]);
    expect(copiesIn({ "a.ts": table("px"), "b.ts": table("em") })).toEqual([]);
  });

  it("finds plain data with one other value", () => {
    const table = (last: number) =>
      `export const sizes = {\n${Array.from(
        { length: 30 },
        (_, at) => `  size${at}: ${at === 29 ? last : at},`,
      ).join("\n")}\n};`;
    expect(copiesIn({ "a.ts": table(1), "b.ts": table(2) })).toMatchObject([
      { changedValues: 1, similarity: 60 / 62 },
    ]);
  });

  it("finds plain data built from another variable", () => {
    const build = (input: string) =>
      `function build(${input}) { return { ${Array.from({ length: 30 }, (_, at) => `field${at}: ${input}.field${at}`).join(", ")} }; }`;
    expect(
      copiesIn({ "a.ts": build("input"), "b.ts": build("row") }),
    ).toMatchObject([{ changedNames: 1, changedValues: 0 }]);
  });

  it("finds no list of other names", () => {
    const list = (own: string) => {
      const names = Array.from({ length: 60 }, (_, at) => `${own}${at}`);
      return `export function all(${names.join(", ")}) { return ${names.join(" + ")}; }`;
    };
    expect(copiesIn({ "a.ts": list("a"), "b.ts": list("b") })).toEqual([]);
  });

  it("wants the same code in the same block", () => {
    const code = (inner: number) => {
      const lines = steps(8, "state", "state");
      return `function run(state) { if (state.isOpen) { ${lines.slice(0, inner).join(" ")} } ${lines.slice(inner).join(" ")} }`;
    };
    const [copy] = copiesIn({ "a.ts": code(4), "b.ts": code(7) });
    expect(copy).toBeUndefined();
  });

  it("reports whole statements", () => {
    const code = (own: string) =>
      `function first(state) {\n${steps(9, "state", "state").join("\n")}\n${Array.from({ length: 30 }, (_, at) => `${own}${at}(${own});`).join("\n")}\n}`;
    const [copy] = copiesIn({ "a.ts": code("left"), "b.ts": code("right") });
    expect(placesOf(copy!)).toEqual(["a.ts:2-10", "b.ts:2-10"]);
  });

  it("counts calls that differ only in their values once", () => {
    const calls = (offset: number) =>
      Array.from(
        { length: 30 },
        (_, at) => `queue.add(queue.first, queue.last, ${at + offset});`,
      ).join("\n");
    expect(copiesIn({ "a.ts": calls(0), "b.ts": calls(100) })).toEqual([]);
  });

  it("gives the same answer whatever the order of the files", () => {
    const sources: [string, string][] = [
      ["a.ts", TOTAL],
      ["b.ts", edited(["rate", "share"])],
      ["c.ts", edited(["log.info", "log.debug"])],
    ];
    const inOrder = copiesIn(Object.fromEntries(sources));
    const reversed = copiesIn(Object.fromEntries(sources.toReversed()));
    const byPlace = (x: string[], y: string[]) =>
      x.join().localeCompare(y.join());
    expect(inOrder).toHaveLength(3);
    expect(reversed.map(placesOf).toSorted(byPlace)).toEqual(
      inOrder.map(placesOf).toSorted(byPlace),
    );
  });
});

describe("hasOtherContent", () => {
  it("tells translated messages from a function with another text", () => {
    const codes = ["type", "size", "format", "key", "value", "union", "date"];
    const messages = (language: string) => `function message(issue) {
      switch (issue.code) {
        ${codes.map((code) => `case "${code}": return format(\`${language} ${code}\`, issue.${code});`).join("\n")}
      }
    }`;
    const [translated] = copiesIn({
      "de.ts": messages("German"),
      "fr.ts": messages("French"),
    });
    const [adapted] = copiesIn({ "a.ts": save("order"), "b.ts": save("bill") });
    expect(translated).toMatchObject({ changedValues: 7, similarity: 55 / 62 });
    expect(hasOtherContent(translated!)).toBe(true);
    expect(hasOtherContent(adapted!)).toBe(false);
  });

  it("starts at one other text or number in ten tokens", () => {
    const [copy] = copiesIn({ "a.ts": TOTAL, "b.ts": TOTAL });
    expect(hasOtherContent({ ...copy!, changedContent: 0.1 })).toBe(true);
    expect(hasOtherContent({ ...copy!, changedContent: 0.099 })).toBe(false);
  });
});
