import { describe, expect, it } from "bun:test";

import { extractFileData } from "../parser";

function hooksOf(source: string) {
  const { components } = extractFileData("/proj/x.tsx", source, "x.tsx");
  return components
    .map((row) => [row.name, JSON.parse(row.hooks_used)])
    .toSorted();
}

describe("componentsExtractor", () => {
  it("gives a hook after a nested component to the outer one", () => {
    expect(
      hooksOf(`function Outer() {
        function Inner() { useInner(); return <i />; }
        useOuter();
        return <Inner />;
      }`),
    ).toEqual([
      ["Inner", ["useInner"]],
      ["Outer", ["useOuter"]],
    ]);
  });

  it("gives a hook after two components of one declaration to the outer one", () => {
    expect(
      hooksOf(`function Outer() {
        const A = () => <a />, B = () => <b />;
        useOuter();
        return <i />;
      }`),
    ).toContainEqual(["Outer", ["useOuter"]]);
  });

  it("counts a component inside memo() once, with its own hooks", () => {
    expect(
      hooksOf("const C = memo(() => { useInner(); return <a />; });"),
    ).toEqual([["C", ["useInner"]]]);
  });
});
