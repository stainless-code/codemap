import { describe, expect, it } from "bun:test";

import { getAdapterForExtension } from "./adapters/builtin";

const FENCE = "```";

function read(path: string, ...lines: string[]) {
  const adapter = getAdapterForExtension(path.slice(path.lastIndexOf(".")));
  if (adapter === undefined) throw new Error(`no adapter for ${path}`);
  return adapter.parse({
    absPath: `/proj/${path}`,
    relPath: path,
    source: lines.join("\n"),
  });
}

const importsIn = (path: string, ...lines: string[]) =>
  read(path, ...lines).imports?.map(
    ({ line_number, source }) => `${line_number} ${source}`,
  );

describe("the script parts of .vue and .svelte files", () => {
  it("give imports, re-exports and literal import() with their place, and nothing else", () => {
    const parsed = read(
      "A.vue",
      '<script lang="ts">',
      'export { total as sum } from "./sum";',
      "export const own = 1;",
      "</script>",
      '<script setup lang="ts">',
      'import B, { type C, d as e } from "./b"; // TODO: later',
      'const lazy = () => import("./lazy");',
      "const other = import(`./${own}`);",
      "</script>",
      "<template><B /></template>",
    );
    expect(parsed.imports).toMatchObject([{ source: "./b", line_number: 6 }]);
    expect(
      parsed.importSpecifiers?.map((row) => [
        row.imported_name,
        row.local_name,
        row.line,
        row.column_start,
      ]),
    ).toEqual([
      ["default", "B", 6, 7],
      ["C", "C", 6, 17],
      ["d", "e", 6, 25],
    ]);
    expect(parsed.exports).toMatchObject([
      { name: "sum", re_export_source: "./sum", line_start: 2 },
    ]);
    expect(parsed.dynamicImports).toMatchObject([
      { source_text: "./lazy", line_start: 7, column_start: 26 },
    ]);
    expect(parsed.markers).toMatchObject([{ kind: "TODO", line_number: 6 }]);
    expect(parsed.symbols).toBeUndefined();
    expect(parsed.references).toBeUndefined();
    expect(parsed.parseErrors).toEqual([]);
  });

  it.each([
    ["ts", "const a = <T,>(b: T) => b as T;"],
    ["tsx", "const a: object = <b>{1}</b>;"],
    ["jsx", "const a = <b>{1}</b>;"],
    ["js", "const a = 1 < 2;"],
  ])("are read in their language: %s", (lang, code) => {
    const parsed = read(
      "A.vue",
      `<script lang="${lang}">`,
      code,
      'import "./b";',
      "</script>",
    );
    expect(parsed.imports).toMatchObject([{ source: "./b", line_number: 3 }]);
    expect(parsed.parseErrors).toEqual([]);
  });

  it("are not looked for in comments, templates, strings and other blocks", () => {
    expect(
      importsIn(
        "A.vue",
        '<!-- <script>import "comment"</script> -->',
        "<template>",
        '  <template v-if="a > b"><p>it\'s</p></template>',
        '  <script>import "template"</script>',
        "</template>",
        '<docs><script>import "docs"</script></docs>',
        "<script>",
        "const text = '<script>import \"string\"';",
        'import "./b";',
        "</script>",
      ),
    ).toEqual(["9 ./b"]);
    expect(
      importsIn(
        "A.svelte",
        "<svelte:head>",
        '  {@html `<script>import "string"<\\/script>`}',
        "</svelte:head>",
        "<br>",
        '<script module>import "./a";</script>',
        '<script>import "./b";</script>',
      ),
    ).toEqual(["5 ./a", "6 ./b"]);
  });

  it("don't run into each other", () => {
    const parsed = read(
      "A.svelte",
      '<script module>const a = 1</script><script>import "./b"</script>',
    );
    expect(parsed.imports).toMatchObject([{ source: "./b" }]);
    expect(parsed.parseErrors).toEqual([]);
  });

  it("count `src` as an import when it is a path or a package", () => {
    expect(
      importsIn(
        "A.vue",
        '<script src="./a.ts" lang="ts"></script>',
        "<script src=./b.ts></script>",
        "<script src='pkg/c' />",
        '<script src="https://example.com/d.js"></script>',
        '<script src="/public.js"></script>',
      ),
    ).toEqual(["1 ./a.ts", "2 ./b.ts", "3 pkg/c"]);
  });

  it("keep their places with CRLF", () => {
    const parsed = read(
      "A.svelte",
      "<p>a</p>\r",
      "<script>\r",
      '  import { b } from "./b";\r',
      "</script>\r",
    );
    expect(parsed.importSpecifiers).toMatchObject([
      { imported_name: "b", line: 3, column_start: 11 },
    ]);
  });

  it("are read in a file that somebody is still writing", () => {
    expect(
      importsIn("A.vue", "<template>", "<script>", 'import "./a";'),
    ).toEqual(["3 ./a"]);
    expect(
      read("A.vue", "<p/>", "<script>", 'import "./a";', "const = 1;")
        .parseErrors,
    ).toMatchObject([{ line: 4 }]);
    expect(importsIn("A.vue", "")).toEqual([]);
  });
});

it("text in {@html …} at the top of a .svelte file is no script", () => {
  expect(
    importsIn(
      "A.svelte",
      `{@html "<script>import './text';</script>"}`,
      '<script>import "./code";</script>',
    ),
  ).toEqual(["2 ./code"]);
});

it.each(["A.vue", "a.astro"])(
  "the source of a script tag over several lines keeps its place in %s",
  (path) => {
    const lines = ["<script", '  src="./b.ts"', "></script>"];
    expect(read(path, ...lines).importSpecifiers).toMatchObject([
      { source: "./b.ts", line: 2, column_start: 6, column_end: 14 },
    ]);
  },
);

describe("the script parts of .astro files", () => {
  it("are found quickly behind many comments", () => {
    const comments = Array.from({ length: 26 }, (_, i) => `<!-- ${i} -->`);
    const script = '<script>import "./a";</script>';
    const start = performance.now();
    expect(importsIn("a.astro", ...comments, script)).toEqual(["27 ./a"]);
    expect(performance.now() - start).toBeLessThan(300);
  });

  it("have no frontmatter behind markup between two comments", () => {
    const lines = ["<!-- a -->", "<p>b</p>", "<!-- c -->", "---"];
    expect(importsIn("a.astro", ...lines, 'import "./d";')).toEqual([]);
  });

  it("are the frontmatter and the scripts that Astro bundles", () => {
    const parsed = read(
      "a.astro",
      "---",
      'import A from "./A.astro";',
      'if (A) return Astro.redirect("/");',
      "---",
      "<A />",
      '{/* <script>import "comment"</script> */}',
      '{`<script>import "string"</script>`}',
      `{'<script>import "quoted"</script>'}`,
      `<p title="<script>import 'attribute'</script>">it's</p>`,
      '<div><script>import "./client";</script></div>',
      '<script src="./b.ts"></script>',
      '<script is:inline>import "inline";</script>',
      '<script type="module">import "browser";</script>',
    );
    expect(
      parsed.imports?.map((row) => `${row.line_number} ${row.source}`),
    ).toEqual(["2 ./A.astro", "10 ./client", "11 ./b.ts"]);
    expect(parsed.parseErrors).toEqual([]);
  });

  it("are read without frontmatter", () => {
    expect(
      importsIn("a.astro", "<p>it's</p>", '<script>import "./b";</script>'),
    ).toEqual(["2 ./b"]);
  });
});

describe("the script parts of .mdx files", () => {
  it("begin after a byte order mark", () => {
    expect(importsIn("a.mdx", '\uFEFFimport A from "./A";', "", "# T")).toEqual(
      ["1 ./A"],
    );
  });

  const page = [
    "---",
    'import: "yaml"',
    "import yaml from 'yaml'",
    "---",
    'import A from "./A"',
    'export * from "./z"',
    "",
    "text goes on",
    "import paragraph from 'paragraph'",
    "",
    `${FENCE}js`,
    "",
    'import fence from "fence"',
    FENCE,
    "{/*",
    "",
    'import comment from "comment"',
    "*/}",
    "",
    "export const f = () => {",
    "",
    '  return import("./lazy")',
    "}",
    "",
    "# Title",
    "import {",
    "  b,",
    '} from "./b"',
  ];

  it.each([
    ["LF", page],
    ["CRLF", page.map((line) => `${line}\r`)],
  ])("are the imports and exports between the text: %s", (_, lines) => {
    const parsed = read("a.mdx", ...lines);
    expect(
      parsed.imports?.map((row) => `${row.line_number} ${row.source}`),
    ).toEqual(["5 ./A", "26 ./b"]);
    expect(parsed.exports).toMatchObject([
      { name: "*", re_export_source: "./z", line_start: 6 },
    ]);
    expect(parsed.dynamicImports).toMatchObject([
      { source_text: "./lazy", line_start: 22, column_start: 16 },
    ]);
    expect(parsed.parseErrors).toEqual([]);
  });

  it("say that a block doesn't parse", () => {
    const parsed = read("a.mdx", 'import "./a"', "", "import {", "", "Words.");
    expect(parsed.imports?.[0]?.source).toBe("./a");
    expect(parsed.parseErrors).toHaveLength(1);
  });
});
