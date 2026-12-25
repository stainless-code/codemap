import { describe, expect, it } from "bun:test";

import { copyLinesFrom } from "../test-helpers/copies";

const hashes = (source: string): number[] => [...copyLinesFrom(source).hashes];
const values = (source: string): number[] => [...copyLinesFrom(source).values];

describe("extractCopyLines", () => {
  it("writes one line for each statement, branch, class member and property of a larger object", () => {
    const lines = copyLinesFrom(
      [
        "class Cart {",
        "  add(item) {",
        "    if (item.free) return;",
        "    else this.items.push(item);",
        "  }",
        "}",
        "const options = {",
        "  a: 1,",
        "  b: 2,",
        "  c: 3,",
        "};",
      ].join("\n"),
    );
    expect([...lines.startLines]).toEqual([1, 2, 3, 3, 3, 4, 7, 8, 9, 10]);
    expect([...lines.endLines]).toEqual([6, 5, 4, 3, 4, 4, 11, 8, 9, 10]);
    expect([...lines.parents]).toEqual([-1, 0, 1, 2, 2, 4, -1, 6, 6, 6]);
    expect([...lines.lastInside]).toEqual([5, 5, 5, 3, 5, 5, 9, 7, 8, 9]);
  });

  it("counts names, members, operators, calls and values as tokens, and what the code does as logic", () => {
    const lines = copyLinesFrom(
      'const price = order.price * 2;\nsave("price", price);',
    );
    expect([...lines.tokens]).toEqual([6, 4]);
    expect([...lines.logic]).toEqual([1, 1]);
  });

  it("counts a component as logic, but not an element", () => {
    expect([...copyLinesFrom('<Field size="1" />;').logic]).toEqual([0, 1]);
    expect([...copyLinesFrom('<input size="1" />;').logic]).toEqual([0, 0]);
  });

  it("is the same for the same code in another format", () => {
    const narrow = [
      "export const Row = ({ item, onSelect }) => {",
      "  if (!item) {",
      "    return null",
      "  }",
      "  return (",
      "    <li",
      "      className='row'",
      "      onClick={() => onSelect(item.id, { 'keep': true, })}",
      "    >",
      "      Item{' '}",
      "      {item.name} of the",
      "      list",
      "    </li>",
      "  )",
      "}",
    ].join("\n");
    const wide = [
      "export const Row = ({ item, onSelect }) => {",
      "  if (!item) return null;",
      '  return <li className="row" onClick={() => onSelect(item.id, { keep: true })}>Item {item.name} of the list</li>;',
      "};",
    ].join("\n");
    expect(hashes(narrow)).toEqual(hashes(wide));
    expect(values(narrow)).toEqual(values(wide));
  });

  it("writes nothing for imports, exports of names and types", () => {
    expect(
      hashes(`
        import { a } from "./a";
        const b = require("./b");
        export { a };
        export * from "./c";
        interface Shape { size: number }
        type Name = string;
        declare function later(): void;
      `),
    ).toEqual([]);
    expect(hashes("const total = sum<number>(a as number, b!);")).toEqual(
      hashes("const total = sum(a, b);"),
    );
  });

  it("reads the code inside a namespace", () => {
    const [namespace, ...inside] = hashes("namespace Text { save(1); }");
    expect(inside).toEqual(hashes("save(1);"));
    expect(hashes("namespace Text { load(1); }")[0]).toBe(namespace!);
  });

  it("ignores which local names a function has, but not in which pattern", () => {
    const twice = "function run(first, second) { save(first, first); }";
    expect(hashes("function go(a, b) { save(a, a); }")).toEqual(hashes(twice));
    expect(hashes("function go(a, b) { save(a, b); }")).not.toEqual(
      hashes(twice),
    );
  });

  it.each([
    ["a called function", "save(1);", "load(1);"],
    ["a member", "user.name;", "user.mail;"],
    ["an operator", "a + b;", "a * b;"],
    ["an optional member", "user.name;", "user?.name;"],
    [
      "yield and yield*",
      "function* a() { yield b; }",
      "function* a() { yield* b; }",
    ],
    ["++ before and after", "run(a++);", "run(++a);"],
    ["an optional call", "run();", "run?.();"],
    ["true and false", "run(true);", "run(false);"],
    ["a name of the module", "run(total);", "run(sum);"],
    ["the number of arguments", "run(a, b);", "run(a);"],
    ["else if", "if (a) b(); else if (c) d();", "if (a) b(); if (c) d();"],
    ["await", "run();", "await run();"],
    [
      "a method and a function",
      "run({ a() {} });",
      "run({ a: function () {} });",
    ],
    ["an object and a block", "run(() => ({}));", "run(() => {});"],
    ["a fragment", "<><Row /></>;", "<Row />;"],
    ["text before and after an element", "<p>a<b /></p>;", "<p><b />a</p>;"],
    ["an enum member", "enum Size { Small }", "enum Size { Large }"],
    [
      "names after one of them is declared again",
      "function a(x, y) { (x) => run(x, y); }",
      "function a(x, y) { (x) => run(x, x); }",
    ],
  ])("sees a difference in %s", (_, before, after) => {
    expect(hashes(before)).not.toEqual(hashes(after));
  });

  it("puts the branches of a statement into different blocks", () => {
    const { parents, slots } = copyLinesFrom(
      "if (a) { b(); } else { c(); } try { d(); } catch { e(); } finally { f(); }",
    );
    expect([...parents]).toEqual([-1, 0, 0, 2, -1, 4, 4, 6, 4, 8]);
    expect([...slots]).toEqual([2, 2, 4, 2, 2, 2, 4, 2, 6, 2]);
  });

  it("ends the block of an element inside an expression", () => {
    const { parents, slots } = copyLinesFrom(
      "<div>{isOpen && <Row />}<Field /></div>;",
    );
    expect([...parents]).toEqual([-1, 0, 1, 2, 1]);
    expect([...slots]).toEqual([2, 2, 2, 3, 2]);
  });

  it("puts large items next to each other in a list into one slot", () => {
    const large = (name: string) => `${name}(a, b, c, d, e, f, g)`;
    const slotsOf = (source: string) => [...copyLinesFrom(source).slots];
    const [x, y] = [large("x"), large("y")];
    expect(slotsOf(`run(${x}, ${y});`)).toEqual([2, 3, 3]);
    expect(slotsOf(`run(${x} as any, ${y});`)).toEqual([2, 3, 3]);
    expect(slotsOf(`run(${x}, 1, ${y});`)).toEqual([2, 3, 5]);
    expect(slotsOf(`run([${x}], ${y});`)).toEqual([2, 3, 5]);
    expect(slotsOf(`run(a - ${x} - ${y});`)).toEqual([2, 3, 3]);
    expect(slotsOf(`a = b ? ${x} : ${y};`)).toEqual([2, 2, 4]);
  });

  it.each([
    ["class A { accessor x = 1 }", "class A { x = 1 }"],
    ["export default class A {}", "export default (class A {});"],
    ["load(import.defer('x'));", "load(import('x'));"],
    ["a?.b();", "a.b();"],
    ["(a?.b).c;", "a?.b.c;"],
    ["namespace A { run(); }", "namespace B { run(); }"],
    ["class A { #x = 1 }", "class A { '#x' = 1 }"],
  ])("keeps %p apart from %p", (one, other) => {
    expect(hashes(one)).not.toEqual(hashes(other));
  });

  it("writes a chain of the same operator as one list", () => {
    expect([...copyLinesFrom("a + b + c + d;").logic]).toEqual([1]);
    expect([...copyLinesFrom("a + b * c + d;").logic]).toEqual([2]);
  });

  it("keeps texts and numbers apart from the line", () => {
    expect(hashes('run("a", 1);')).toEqual(hashes('run("b", 2);'));
    expect(values('run("a", 1);')).not.toEqual(values('run("b", 2);'));
    expect(values("<b>one</b>;")).not.toEqual(values("<b>two</b>;"));
  });

  it("gives a large expression a line of its own, so that a change in it leaves the rest", () => {
    const call = (last: string) =>
      `render(first(a.b, a.c, a.d, a.e), second(b.a, b.c, b.d, b.${last}));`;
    const before = hashes(call("e"));
    const after = hashes(call("f"));
    expect(before).toHaveLength(3);
    expect(after.map((hash, at) => hash === before[at])).toEqual([
      true,
      true,
      false,
    ]);
  });
});
