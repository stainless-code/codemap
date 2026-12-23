import { afterAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const indexTs = join(import.meta.dir, "..", "index.ts");
const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "codemap-css-imports-"));
  roots.push(root);
  write(root, { "package.json": '{"name":"css-app"}', ...files });
  return root;
}

function run(root: string, command: string, ...args: string[]): string {
  const proc = Bun.spawnSync([command, ...args], {
    cwd: root,
    env: process.env,
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString();
}

function codemap(root: string, ...args: string[]): string {
  return run(root, process.execPath, indexTs, "--root", root, ...args);
}

function query<T>(root: string, sql: string): T[] {
  return JSON.parse(codemap(root, "query", "--json", sql)) as T[];
}

function targets(root: string): Record<string, string | null> {
  const rows = query<{ source: string; resolved_path: string | null }>(
    root,
    "SELECT source, resolved_path FROM imports",
  );
  return Object.fromEntries(rows.map((r) => [r.source, r.resolved_path]));
}

function edges(root: string): string[] {
  const sql = "SELECT from_path, to_path FROM dependencies ORDER BY 1, 2";
  return query<{ from_path: string; to_path: string }>(root, sql).map(
    (row) => `${row.from_path} > ${row.to_path}`,
  );
}

function graph(root: string) {
  return {
    imports: query(
      root,
      "SELECT file_path, source, resolved_path, line_number FROM imports ORDER BY file_path, line_number",
    ),
    edges: edges(root),
    coverage: coverage(root),
  };
}

function coverage(root: string) {
  return JSON.parse(codemap(root, "context")).resolution_coverage;
}

describe("CSS @import edges", () => {
  it("links every relative form to the indexed stylesheet", () => {
    const root = project({
      "src/main.css": [
        '@import "./a.css";',
        '@import "../shared.css";',
        "@import url(./url.css) screen;",
        '@import "bare.css";',
        '@import "theme/dark.css" layer(theme);',
        '@import "./a.css" print;',
      ].join("\n"),
      "src/a.css": "",
      "shared.css": "",
      "src/url.css": "",
      "src/bare.css": "",
      "src/theme/dark.css": "",
    });

    expect(codemap(root, "--full")).toContain(
      "100.0% of local imports resolved",
    );
    expect(targets(root)).toEqual({
      "./a.css": "src/a.css",
      "../shared.css": "shared.css",
      "./url.css": "src/url.css",
      "bare.css": "src/bare.css",
      "theme/dark.css": "src/theme/dark.css",
    });
    expect(edges(root)).toEqual([
      "src/main.css > shared.css",
      "src/main.css > src/a.css",
      "src/main.css > src/bare.css",
      "src/main.css > src/theme/dark.css",
      "src/main.css > src/url.css",
    ]);
  }, 60_000);

  it("counts missing files as unresolved, but not packages or URLs", () => {
    const outside = [
      "tailwindcss",
      "@scope/pkg/x.css",
      "bootstrap/dist/css/bootstrap.css",
      "theme/a.css",
      "css-app/a.css",
      "normalize.css",
      "https://example.com/a.css",
      "//example.com/a.css",
      "data:text/css,a.css",
    ];
    const missing = ["./gone.css", "../gone.css", "gone.css"];
    const root = project({
      "src/main.css": [...outside, ...missing]
        .map((source) => `@import "${source}";`)
        .join("\n"),
      "tsconfig.json": '{"compilerOptions":{"paths":{"theme/*":["./src/*"]}}}',
      "src/tailwindcss": "",
      "node_modules/tailwindcss/index.css": "",
      "node_modules/normalize.css/normalize.css": "",
    });
    codemap(root, "--full");

    expect(targets(root)).toEqual(
      Object.fromEntries([...outside, ...missing].map((s) => [s, null])),
    );
    expect(edges(root)).toEqual([]);
    expect(coverage(root)).toMatchObject({
      external: outside.length,
      unresolved: missing.length,
      not_indexed: 0,
      top_unresolved: missing
        .toSorted((a, b) => a.localeCompare(b))
        .map((specifier) => ({ specifier, count: 1 })),
    });
  }, 60_000);

  it("takes the file name literally instead of trying script extensions", () => {
    const root = project({
      "src/main.css": '@import "./a";\n@import "./b.js";\n@import "./dir";\n',
      "src/a.ts": "export {};",
      "src/a.css": "",
      "src/b.ts": "export {};",
      "src/dir/index.css": "",
    });
    codemap(root, "--full");

    expect(targets(root)).toEqual({
      "./a": null,
      "./b.js": null,
      "./dir": null,
    });
  }, 60_000);

  it("leads to the file with a query, like a script import does", () => {
    const imports = ["./a.css?inline", "./a.css#top"];
    for (const [importer, keyword] of [
      ["src/main.css", "@import"],
      ["src/main.ts", "import"],
    ]) {
      const root = project({
        [importer!]: imports.map((s) => `${keyword} "${s}";`).join("\n"),
        "src/a.css": "",
      });
      codemap(root, "--full");
      expect(targets(root)).toEqual({
        "./a.css?inline": "src/a.css",
        "./a.css#top": "src/a.css#top",
      });
      expect(edges(root)).toEqual([`${importer} > src/a.css`]);
    }
  }, 60_000);

  it("links a stylesheet that is indexed after its importer", () => {
    const root = project({
      "src/main.css": '@import "./a.css";\n',
      "src/a.css": "",
    });
    expect(codemap(root, "--files", "src/main.css")).toMatch(
      /dependencies:\s+0/,
    );

    codemap(root, "--files", "src/a.css");
    const incremental = graph(root);
    expect(incremental.edges).toEqual(["src/main.css > src/a.css"]);
    codemap(root, "--full");
    expect(incremental).toEqual(graph(root));
  }, 60_000);

  it("keeps incremental rows equal to a full index", () => {
    const root = project({
      "src/main.css": '@import "./a.css";\n@import "b.css";\n',
      ".codemap/config.json": '{"include":["**/*.css","**/*.CSS"]}',
      "src/QUERY.CSS": '@import "./a.css?inline";\n@import "./c.css?inline";\n',
      "src/a.css": "",
    });
    for (const args of [
      "init -q",
      "add .",
      "-c user.name=t -c user.email=t@example.com commit -qm init",
    ]) {
      run(root, "git", ...args.split(" "));
    }
    codemap(root, "--full");

    const steps: [change: () => void, expected: string[]][] = [
      [
        () => write(root, { "src/b.css": "", "src/c.css": "" }),
        [
          "src/QUERY.CSS > src/a.css",
          "src/QUERY.CSS > src/c.css",
          "src/main.css > src/a.css",
          "src/main.css > src/b.css",
        ],
      ],
      [
        () => rmSync(join(root, "src/a.css")),
        ["src/QUERY.CSS > src/c.css", "src/main.css > src/b.css"],
      ],
      [
        () => renameSync(join(root, "src/b.css"), join(root, "src/a.css")),
        [
          "src/QUERY.CSS > src/a.css",
          "src/QUERY.CSS > src/c.css",
          "src/main.css > src/a.css",
        ],
      ],
      [
        () => write(root, { "src/main.css": '\n@import "./c.css";\n' }),
        [
          "src/QUERY.CSS > src/a.css",
          "src/QUERY.CSS > src/c.css",
          "src/main.css > src/c.css",
        ],
      ],
    ];
    for (const [change, expected] of steps) {
      change();
      codemap(root);
      const incremental = graph(root);
      expect(incremental.edges).toEqual(expected);
      codemap(root, "--full");
      expect(incremental).toEqual(graph(root));
    }
  }, 120_000);
});
