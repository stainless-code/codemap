import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";
import { tempDirs } from "../test-helpers/temp-dirs";

const indexTs = join(import.meta.dir, "..", "index.ts");
const tempDir = tempDirs();

function project(files: Record<string, string>) {
  const root = tempDir("codemap-owners-");
  for (const [name, source] of Object.entries({
    "package.json": "{}\n",
    ...files,
  })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), source);
  }
  const codemap = (...args: string[]): string => {
    const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
      cwd: root,
      env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(`${args.join(" ")}: ${proc.stderr.toString()}`);
    }
    return proc.stdout.toString();
  };
  codemap("--full");
  const rows = (sql: string) =>
    JSON.parse(codemap("query", "--json", sql)) as Record<string, unknown>[];
  return { codemap, rows };
}

describe("a function in a class property", () => {
  const source = `export class Editor {
  private save = async (value: string[], retries = 1): Promise<void> => {
    if (retries) {
      for (const item of value) {
        leaf(item);
      }
    }
  };

  static make = function () {
    return leaf("made");
  };

  @logged run = () => {};

  count = 0;
  label: string = "editor";
}
`;

  it("has the symbol of a method", () => {
    const { rows } = project({ "src/editor.ts": source });
    expect(
      rows(`SELECT name, kind, signature, parent_name, param_count, is_async,
                   return_type, complexity, cognitive_complexity, nesting_depth,
                   body_line_count, body_hash IS NOT NULL AS hashed
            FROM symbols WHERE name = 'save'`),
    ).toEqual([
      {
        name: "save",
        kind: "method",
        signature: "private async save(value, retries): Promise<void>",
        parent_name: "Editor",
        param_count: 2,
        is_async: 1,
        return_type: "Promise<void>",
        complexity: 3,
        cognitive_complexity: 3,
        nesting_depth: 2,
        body_line_count: 7,
        hashed: 1,
      },
    ]);
    expect(
      rows(
        `SELECT name, kind, signature FROM symbols
         WHERE parent_name = 'Editor' ORDER BY line_start`,
      ),
    ).toMatchObject([
      { name: "save", kind: "method" },
      { name: "make", kind: "method", signature: "static make()" },
      { name: "run", kind: "method" },
      { name: "count", kind: "property", signature: "count" },
      { name: "label", kind: "property", signature: "label: string" },
    ]);
  });

  it("is in the rankings of functions, and keeps its callers and decorator", () => {
    const { codemap, rows } = project({
      "src/editor.ts": source,
      "lcov.info":
        "SF:src/editor.ts\nFN:2,save\nFNDA:0,save\nDA:2,0\nend_of_record\n",
    });
    codemap("ingest-coverage", "lcov.info");
    const ranked = JSON.parse(
      codemap(
        "query",
        "--json",
        "--recipe",
        "symbols-by-crap-score",
        "--params",
        "min_crap=10",
      ),
    ) as { name: string }[];
    expect(ranked.map((row) => row.name)).toContain("save");
    expect(codemap("impact", "leaf", "--direction", "up")).toContain(
      "Direct callers:\nsrc/editor.ts\n  5 save: leaf(item);",
    );
    expect(
      rows(`SELECT s.name, s.kind FROM decorators d
            JOIN symbols s ON s.id = d.target_symbol_id`),
    ).toEqual([{ name: "run", kind: "method" }]);
  });
});

describe("a function wrapped in a call", () => {
  const source = `import React, { forwardRef, memo, useCallback } from "react";

export const Card = memo(({ price }: Props) => {
  const [open] = useState(false);
  return <div>{format(price)}</div>;
});
export const Button = React.forwardRef(function ButtonImpl(props, ref) {
  track();
  return <button ref={ref} />;
});
export const Both = memo(
  forwardRef((props: Props, ref) => {
    both();
    return <b />;
  }),
) as typeof Base;
export const Store = observer(() => {
  watched();
  return <i />;
});
export const Same = memo(Base, (a, b) => equal(a, b));
export const Other = wrap(() => other());
export default memo(() => anonymous());

export function Outer({ items }: Props) {
  const onClick = useCallback(async (id: string) => {
    if (id) clicked(id);
  }, []);
  const send = debounce(() => sent(), 100);
  const Row = useCallback(() => <li />, []);
  const total = items.map((item) => price(item));
  const memoized = useMemo(() => computed(), []);
  useEffect(() => effected());
  return <div onClick={onClick} />;
}

export class Panel {
  resize = throttle(() => resized(), 10);
}

export const slice = createSlice({
  name: "items",
  reducers: {
    add(state) {
      added(state);
    },
  },
});
`;

  it("belongs to the variable or class field that holds the call", () => {
    const { rows } = project({ "src/app.tsx": source });
    const callers = rows(
      `SELECT callee_name, caller_name FROM calls
       WHERE provenance = 'ast' ORDER BY line_start`,
    ).map((row) => `${row.callee_name} ${row.caller_name}`);
    for (const expected of [
      "format Card",
      "track Button",
      "both Both",
      "watched Store",
      "equal <module>",
      "other <module>",
      "anonymous <module>",
      "clicked onClick",
      "sent send",
      "items.map Outer",
      "price Outer",
      "computed Outer",
      "effected Outer",
      "useCallback Outer",
      "resized resize",
      "added add",
      "memo <module>",
    ]) {
      expect(callers).toContain(expected);
    }
    expect(
      rows(
        `SELECT name, kind, signature, complexity, param_count FROM symbols
         WHERE name IN ('Card', 'Same', 'Other', 'onClick', 'total', 'memoized', 'resize')
         ORDER BY line_start`,
      ),
    ).toEqual([
      {
        name: "Card",
        kind: "function",
        signature: "Card(...)",
        complexity: 1,
        param_count: 1,
      },
      {
        name: "Same",
        kind: "const",
        signature: "const Same",
        complexity: null,
        param_count: null,
      },
      {
        name: "Other",
        kind: "const",
        signature: "const Other",
        complexity: null,
        param_count: null,
      },
      {
        name: "onClick",
        kind: "function",
        signature: "onClick(id)",
        complexity: 2,
        param_count: 1,
      },
      {
        name: "total",
        kind: "const",
        signature: "const total",
        complexity: null,
        param_count: null,
      },
      {
        name: "memoized",
        kind: "const",
        signature: "const memoized",
        complexity: null,
        param_count: null,
      },
      {
        name: "resize",
        kind: "method",
        signature: "resize()",
        complexity: 1,
        param_count: 0,
      },
    ]);
  });

  it("is a component with its hooks", () => {
    const { rows } = project({ "src/app.tsx": source });
    expect(
      rows(`SELECT name, props_type, hooks_used FROM components ORDER BY name`),
    ).toEqual([
      { name: "Both", props_type: "Props", hooks_used: "[]" },
      { name: "Button", props_type: null, hooks_used: "[]" },
      { name: "Card", props_type: "Props", hooks_used: '["useState"]' },
      {
        name: "Outer",
        props_type: "Props",
        hooks_used: '["useCallback","useMemo","useEffect"]',
      },
      { name: "Row", props_type: null, hooks_used: "[]" },
      { name: "Store", props_type: null, hooks_used: "[]" },
    ]);
  });
});

describe("a method of a class expression", () => {
  const source = `import { leaf, other } from "./b";
export const A = class {
  save() { leaf(); }
};
export const B = class Named {
  save() { leaf(); }
  "a.b"(): void { leaf(); }
  static load = async () => { leaf(); };
  count = 0;
};
export function make() { return class { run() { other(); } }; }
export function save() { return 1; }
export class C {
  "c.d"() { leaf(); }
  [other]() { leaf(); }
  [other.name] = () => {};
  ["e"]() {}
}
`;
  const files = {
    "src/a.ts": source,
    "src/b.ts": "export function leaf() {}\nexport function other() {}\n",
  };

  it("has a symbol named after the class that holds it", () => {
    const { rows } = project(files);
    expect(
      rows(
        `SELECT name, kind, parent_name, line_start, signature FROM symbols
         WHERE file_path = 'src/a.ts' AND kind IN ('method', 'property')
         ORDER BY line_start`,
      ),
    ).toEqual(
      [
        ["save", "A", 3, "save()"],
        ["save", "B", 6, "save()"],
        ["a.b", "B", 7, "a.b(): void"],
        ["load", "B", 8, "static async load()"],
        ["run", "make", 11, "run()"],
        ["c.d", "C", 14, "c.d()"],
        ["e", "C", 17, "e()"],
      ].map(([name, parent_name, line_start, signature]) => ({
        name,
        kind: "method",
        parent_name,
        line_start,
        signature,
      })),
    );
  });

  it("is the caller of the calls in it, each on its own line", () => {
    const { codemap, rows } = project(files);
    expect(
      rows(
        `SELECT c.caller_name, c.callee_name, s.parent_name, s.line_start
         FROM calls c LEFT JOIN symbols s ON s.id = c.caller_symbol_id
         WHERE c.file_path = 'src/a.ts' AND c.provenance = 'ast'
         ORDER BY c.line_start`,
      ),
    ).toEqual(
      [
        ["save", "leaf", "A", 3],
        ["save", "leaf", "B", 6],
        ["a.b", "leaf", "B", 7],
        ["load", "leaf", "B", 8],
        ["run", "other", "make", 11],
        ["c.d", "leaf", "C", 14],
        ["C", "leaf", null, 13],
      ].map(([caller_name, callee_name, parent_name, line_start]) => ({
        caller_name,
        callee_name,
        parent_name,
        line_start,
      })),
    );
    const up = JSON.parse(
      codemap("impact", "leaf", "--direction", "up", "--json"),
    ) as { matches: { name: string; line_start?: number }[] };
    expect(
      up.matches.filter((m) => m.name === "save").map((m) => m.line_start),
    ).toEqual([3, 6]);
  });

  it("isn't the function that an import of the same name means", () => {
    const { rows } = project({
      "src/c.ts": `export const X = class {
  run() {}
};
function run() {}
export { run };
`,
      "src/d.ts": `import { run } from "./c";
export function use() { run(); }
`,
    });
    expect(
      rows(
        `SELECT s.kind, s.line_start FROM calls c
         JOIN symbols s ON s.id = c.callee_symbol_id
         WHERE c.callee_name = 'run'`,
      ),
    ).toEqual([{ kind: "function", line_start: 4 }]);
  });
});
