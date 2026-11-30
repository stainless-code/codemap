import { describe, expect, it } from "bun:test";

import { parseSync } from "oxc-parser";

import type { TypeHeritageRow } from "../db";
import { extractFileData } from "../parser";

/**
 * Heritage rows the real extraction pipeline emits. The unit tests used to run
 * their own visitor over a bare `Program` with a hard-coded `scope_local_id:
 * 0`, which could disagree with the symbol row the resolver looks the child up
 * by — a namespace-nested `Child` is written at its namespace scope, not 0.
 */
function heritageOf(source: string, relPath = "x.ts"): TypeHeritageRow[] {
  return extractFileData(`/proj/${relPath}`, source, relPath).typeHeritage;
}

describe("heritage extractor", () => {
  it("records multi-base interface extends with generics", () => {
    const src = `
interface Both extends Animal, Map<string, Pet> {}
`;
    const rows = heritageOf(src);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.base_simple_name).sort()).toEqual([
      "Animal",
      "Map",
    ]);
    expect(rows.find((r) => r.base_simple_name === "Map")?.type_args).toBe(
      "string, Pet",
    );
  });

  it("records class superClass and implements", () => {
    const src = `
class Dog extends Mammal implements Pet {}
`;
    const rows = heritageOf(src);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.relation, r.base_simple_name])).toEqual(
      expect.arrayContaining([
        ["extends", "Mammal"],
        ["implements", "Pet"],
      ]),
    );
  });

  it("records class superClass generics from superTypeArguments", () => {
    const src = `
class Dog extends Animal<string> {}
`;
    const rows = heritageOf(src);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.type_args).toBe("string");
  });

  it("skips invalid interface extends that oxc recovers as a dummy expression", () => {
    const src = `
interface Weird extends (A | B) {}
`;
    const result = parseSync("x.ts", src, {
      lang: "ts",
      preserveParens: false,
    });
    expect(heritageOf(src)).toHaveLength(0);
    expect(
      result.errors.some((e) =>
        e.message.includes("only extend an identifier/qualified-name"),
      ),
    ).toBe(true);
  });

  it("records an unresolved row for a real complex class extends expression", () => {
    const src = `
class C extends (foo()) {}
`;
    const rows = heritageOf(src);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.base_qualified_name).toBe("(expression)");
    expect(rows[0]?.resolution_kind).toBe("unresolved");
  });

  it("marks qualified extends as qualified-unresolved", () => {
    const src = `
namespace pkg {
  export interface Base {}
}
interface Child extends pkg.Base {}
`;
    const rows = heritageOf(src);
    const edge = rows.find((r) => r.child_name === "Child");
    expect(edge?.base_qualified_name).toBe("pkg.Base");
    expect(edge?.resolution_kind).toBe("qualified-unresolved");
  });

  it("records the child's declaration scope, not module scope", () => {
    const src = `
namespace N {
  export class Child extends Base {}
}
`;
    const { typeHeritage, symbols } = extractFileData(
      "/proj/x.ts",
      src,
      "x.ts",
    );
    const child = symbols.find((symbol) => symbol.name === "Child");
    expect(child?.scope_local_id).toBe(1);
    expect(typeHeritage[0]?.child_scope_local_id).toBe(child?.scope_local_id);
  });
});
