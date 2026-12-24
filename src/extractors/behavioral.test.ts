import { describe, expect, it } from "bun:test";

import { extractFileData } from "../parser";
import { parseJsDocTags } from "./behavioral";

describe("parseJsDocTags", () => {
  it("parses bare @returns, @throws, and @tag lines", () => {
    expect(parseJsDocTags("@returns\n@throws\n@deprecated")).toEqual([
      {
        tag: "@returns",
        name: null,
        type_text: null,
        description: null,
      },
      {
        tag: "@throws",
        name: null,
        type_text: null,
        description: null,
      },
      {
        tag: "@deprecated",
        name: null,
        type_text: null,
        description: null,
      },
    ]);
  });

  it("parses typed tags with descriptions", () => {
    expect(
      parseJsDocTags("@returns {Promise<void>} resolved\n@throws {Error} boom"),
    ).toEqual([
      {
        tag: "@returns",
        name: null,
        type_text: "Promise<void>",
        description: "resolved",
      },
      {
        tag: "@throws",
        name: null,
        type_text: "Error",
        description: "boom",
      },
    ]);
  });
});

describe("behavioralExtractor try/catch", () => {
  it("does not set catch_rethrows when throw is inside nested function", () => {
    const src = `
export function innerArrowCatch() {
  try {
    void 0;
  } catch (e) {
    const relay = () => {
      throw e;
    };
    relay();
  }
}
`;
    const data = extractFileData("/proj/x.ts", src, "x.ts");
    expect(data.tryCatchRows).toHaveLength(1);
    expect(data.tryCatchRows[0]?.catch_rethrows).toBe(0);
  });

  it("sets catch_rethrows when catch body directly rethrows the param", () => {
    const src = `
export function directRethrow(): never {
  try {
    void 0;
  } catch (err) {
    throw err;
  }
}
`;
    const data = extractFileData("/proj/x.ts", src, "x.ts");
    expect(data.tryCatchRows).toHaveLength(1);
    expect(data.tryCatchRows[0]?.catch_rethrows).toBe(1);
  });
});

describe("multi-declarator function scopes", () => {
  it("keeps distinct scope_local_id for sibling arrow declarators", () => {
    const src = `
const a = () => { console.log('a'); }, b = () => { console.log('b'); };
`;
    const data = extractFileData("/proj/scopes.ts", src, "scopes.ts");
    const markers = data.runtimeMarkers.filter((m) => m.kind === "console");
    const scopeIds = new Set(markers.map((m) => m.scope_local_id));
    expect(scopeIds.size).toBe(2);
  });

  it("keeps distinct scope_local_id for sibling function declarators", () => {
    const src = `
const a = function () { console.log('a'); }, b = function () { console.log('b'); };
`;
    const data = extractFileData("/proj/scopes.ts", src, "scopes.ts");
    const markers = data.runtimeMarkers.filter((m) => m.kind === "console");
    const scopeIds = new Set(markers.map((m) => m.scope_local_id));
    expect(scopeIds.size).toBe(2);
  });
});

describe("referencesExtractor", () => {
  it("suppresses read on uninitialized let and marks destructuring writes", () => {
    const src = `
let x;
const { a } = obj;
`;
    const data = extractFileData("/proj/refs.ts", src, "refs.ts");
    const xRefs = data.references.filter((r) => r.name === "x");
    expect(xRefs.some((r) => r.is_write === 1)).toBe(false);
    const aRefs = data.references.filter((r) => r.name === "a");
    expect(aRefs.some((r) => r.is_write === 1)).toBe(true);
  });

  it("marks for-of destructuring bindings as writes without spurious reads", () => {
    const src = `
for (const { a } of items) {}
`;
    const data = extractFileData("/proj/forof.ts", src, "forof.ts");
    const aRefs = data.references.filter((r) => r.name === "a");
    expect(aRefs.some((r) => r.is_write === 1)).toBe(true);
    expect(aRefs.some((r) => r.is_write === 0)).toBe(false);
  });
});

describe("decorator args_text", () => {
  it("is null for zero-arg calls and omits callee for multi-arg", () => {
    const src = `
function log() {}
function route() {}
class C {
  @log()
  m1() {}
  @route('GET', '/users')
  m2() {}
}
`;
    const data = extractFileData("/proj/dec.ts", src, "dec.ts");
    const logDec = data.decorators.find((d) => d.name === "log");
    const routeDec = data.decorators.find((d) => d.name === "route");
    expect(logDec?.args_text).toBeNull();
    expect(routeDec?.args_text).toBe("'GET', '/users'");
  });
});

describe("decorator target_line_start", () => {
  it("matches the symbol start line for multi-line class and member targets", () => {
    const src = `function dec(..._a: unknown[]) {}
@dec
class A {}
class B {
  @dec
  method(x: number) {}
  @dec
  get g() { return 1 } set g(v) {}
}
`;
    const data = extractFileData("/proj/dec.ts", src, "dec.ts");
    const kinds: Record<string, string> = {
      class: "class",
      method: "method",
      accessor: "getter",
    };
    expect(data.decorators).toHaveLength(3);
    for (const d of data.decorators) {
      const sym = data.symbols.find(
        (s) => s.name === d.target_name && s.kind === kinds[d.target_kind],
      );
      expect(sym).toBeDefined();
      expect(d.target_line_start).toBe(sym!.line_start);
    }
  });
});

describe("module side effects", () => {
  it("marks top-level new and update expressions", () => {
    const src = `
new Registry();
let n = 0;
n++;
`;
    const data = extractFileData("/proj/side.ts", src, "side.ts");
    expect(data.hasSideEffects).toBe(1);
  });
});

describe("testsExtractor", () => {
  it("records test.each curried calls", () => {
    const src = `
import { test } from "bun:test";
test.each([[1]])("case %p", () => {});
`;
    const data = extractFileData("/proj/t.ts", src, "t.ts");
    expect(data.testSuites).toHaveLength(1);
    expect(data.testSuites[0]?.name).toBe("case %p");
    expect(data.testSuites[0]?.kind).toBe("test");
  });

  it("describe.each does not corrupt sibling parent_index", () => {
    const src = `
import { describe, it } from "bun:test";
describe.each([[1]])("group %p", () => { it("inner", () => {}); });
it("sibling", () => {});
`;
    const data = extractFileData("/proj/t.ts", src, "t.ts");
    const sibling = data.testSuites.find((r) => r.name === "sibling");
    expect(sibling?.parent_index).toBeNull();
  });
});

describe("runtimeMarkers process.env", () => {
  it("records bare and bracket env reads", () => {
    const src = `
const env = process.env;
const key = process.env["NODE_ENV"];
`;
    const data = extractFileData("/proj/env.ts", src, "env.ts");
    const kinds = data.runtimeMarkers
      .filter((m) => m.kind === "process-env")
      .map((m) => m.detail);
    expect(kinds).toContain(null);
    expect(kinds).toContain("NODE_ENV");
  });
});

describe("behavioralExtractor await in a loop", () => {
  it("does not count the part of a loop that runs once", () => {
    const src = `async function f() {
  for (const x of await list()) await use(x);
  for (let i = await first(); i < 3; i++) {}
}`;
    const { asyncCalls } = extractFileData("/proj/x.ts", src, "x.ts");
    expect(
      asyncCalls.map((row) => [row.awaited_callee_name, row.in_loop]),
    ).toEqual([
      ["list", 0],
      ["use", 1],
      ["first", 0],
    ]);
  });
});

describe("runtimeMarkersExtractor", () => {
  it("shortens a long thrown expression to 200 characters", () => {
    const src = `throw new Error("${"x".repeat(300)}");`;
    const { runtimeMarkers } = extractFileData("/proj/x.ts", src, "x.ts");
    expect(runtimeMarkers[0]?.detail).toHaveLength(200);
    expect(runtimeMarkers[0]?.detail).toEndWith("xxx...");
  });
});
