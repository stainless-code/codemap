import { describe, expect, it } from "bun:test";

import { extractFileData } from "../parser";

describe("cognitive complexity", () => {
  it("nested if chain: cognitive_complexity > cyclomatic complexity", () => {
    const src = `export function nested(level: number): number {
  if (level > 0) {
    if (level > 1) {
      if (level > 2) {
        return level;
      }
      return 2;
    }
    return 1;
  }
  return 0;
}
`;
    const d = extractFileData("/proj/x.ts", src, "x.ts");
    const sym = d.symbols.find((s) => s.name === "nested");
    expect(sym?.complexity).toBe(4);
    expect(sym?.cognitive_complexity).toBeGreaterThan(sym!.complexity!);
  });

  it("flat if-else-if chain: cognitive ≈ cyclomatic, below nested peer", () => {
    const flatSrc = `export function flat(n: number): number {
  if (n % 2 === 0) return 1;
  else if (n % 3 === 0) return 2;
  else if (n % 5 === 0) return 3;
  return 0;
}
`;
    const nestedSrc = `export function nested(level: number): number {
  if (level > 0) {
    if (level > 1) {
      if (level > 2) {
        return level;
      }
      return 2;
    }
    return 1;
  }
  return 0;
}
`;
    const flat = extractFileData("/proj/x.ts", flatSrc, "x.ts").symbols.find(
      (s) => s.name === "flat",
    );
    const nested = extractFileData(
      "/proj/x.ts",
      nestedSrc,
      "x.ts",
    ).symbols.find((s) => s.name === "nested");
    expect(flat?.complexity).toBe(4);
    expect(nested?.complexity).toBe(4);
    expect(flat?.cognitive_complexity).toBe(3);
    expect(nested?.cognitive_complexity).toBe(6);
    expect(flat!.cognitive_complexity!).toBeLessThan(
      nested!.cognitive_complexity!,
    );
  });

  it("named arrow and function expression: cognitive_complexity populated", () => {
    const src = `export const arrow = (level: number): number => {
  if (level > 0) {
    if (level > 1) {
      if (level > 2) return level;
    }
  }
  return 0;
};
export const bind = function (n: number): number {
  if (n % 2 === 0) return 1;
  return 0;
};
`;
    const d = extractFileData("/proj/x.ts", src, "x.ts");
    const arrow = d.symbols.find((s) => s.name === "arrow");
    const bind = d.symbols.find((s) => s.name === "bind");
    expect(arrow?.complexity).toBe(4);
    expect(arrow?.cognitive_complexity).toBeGreaterThan(arrow!.complexity!);
    expect(bind?.complexity).toBe(2);
    expect(bind?.cognitive_complexity).toBe(1);
  });

  it("class method: both complexity and cognitive_complexity populated", () => {
    const src = `export class Svc {
  run(level: number): void {
    if (level > 0) {
      if (level > 1) {
        if (level > 2) {
          return;
        }
      }
    }
  }
}
`;
    const d = extractFileData("/proj/x.ts", src, "x.ts");
    const run = d.symbols.find((s) => s.name === "run");
    expect(run?.kind).toBe("method");
    expect(run?.complexity).toBeGreaterThan(1);
    expect(run?.cognitive_complexity).toBeGreaterThan(run!.complexity!);
  });

  it("counts an arrow function in a class field for the field", () => {
    const src =
      "class A { handler = (n: number) => { if (n > 0) return n; return 0; }; }";
    const { symbols } = extractFileData("/proj/x.ts", src, "x.ts");
    const handler = symbols.find(({ name }) => name === "handler");
    expect(handler?.complexity).toBe(2);
    expect(handler?.cognitive_complexity).toBe(1);
  });

  it("non-function symbols stay NULL for cognitive_complexity", () => {
    const src = `export interface Row { id: string }\nexport const X = 1;\n`;
    const d = extractFileData("/proj/x.ts", src, "x.ts");
    for (const sym of d.symbols) {
      expect(sym.cognitive_complexity ?? null).toBeNull();
    }
  });

  it("does not nest what stands in the condition of a loop", () => {
    const src = "function f() { while (a ? b : c) {} }";
    const { symbols } = extractFileData("/proj/x.ts", src, "x.ts");
    expect(symbols[0]?.cognitive_complexity).toBe(2);
  });

  it("does not nest what stands in the condition of a ternary", () => {
    const src = "function f() { return (a ? b : c) ? 1 : 2; }";
    const { symbols } = extractFileData("/proj/x.ts", src, "x.ts");
    expect(symbols[0]?.cognitive_complexity).toBe(2);
  });
});
