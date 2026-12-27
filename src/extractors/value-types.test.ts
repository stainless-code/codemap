import { expect, it } from "bun:test";

import { extractFileData } from "../parser";

const parse = (source: string) => extractFileData("/proj/x.ts", source, "x.ts");

it("keeps a long chain of calls from holding itself again for every call", () => {
  const { calls } = parse(`start()${".next()".repeat(1000)};`);
  expect(calls).toHaveLength(1001);
  const receivers = JSON.stringify(calls.map((call) => call.receiver_type));
  expect(receivers.length).toBeLessThan(10_000);
});

it("stops writing out names that double with every step", () => {
  const steps = Array.from(
    { length: 40 },
    (_, n) => `const v${n + 1} = { a: v${n}, b: v${n} };`,
  );
  const { symbols } = parse(
    `function f() { const v0 = outer; ${steps.join(" ")} return v40; }`,
  );
  const type = symbols.find(({ name }) => name === "f")?.value_type;
  expect(JSON.stringify(type).length).toBeLessThan(5000);
});

it("reads what a function returns, with the names inside of it written out", () => {
  const { symbols } = parse(`
    function services(given: Store, { cache }: Deps) {
      const made = new Store();
      function inner() { return 1; }
      return { made, given, cache, outer, inner, n: 1 };
    }
    async function later() { return services(outer); }
    function over(a: string): Store;
    function over(a: any) { return new Store(); }
    function two(a: boolean) { if (a) return outer; return outer; }
  `);
  const typeOf = (name: string) =>
    symbols.find((symbol) => symbol.name === name)?.value_type;
  expect(typeOf("services")).toEqual({
    made: ["Store", "new"],
    given: "Store",
    cache: [{ type: "Deps" }, ".cache"],
    outer: ["outer"],
  });
  expect(typeOf("later")).toEqual([
    "services",
    [["outer"]],
    "await",
    "promise",
  ]);
  expect(typeOf("over")).toBeUndefined();
  expect(typeOf("two")).toBeUndefined();
});
