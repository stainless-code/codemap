import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  codeownersGlobToRegex,
  discoverWorkspaceRoots,
  firstDirectory,
  groupRowsBy,
  isGroupByMode,
  loadCodeowners,
  makePackageBucketizer,
} from "./group-by";

describe("isGroupByMode", () => {
  it("accepts owner / directory / package", () => {
    expect(isGroupByMode("owner")).toBe(true);
    expect(isGroupByMode("directory")).toBe(true);
    expect(isGroupByMode("package")).toBe(true);
  });
  it("rejects everything else", () => {
    expect(isGroupByMode("file")).toBe(false);
    expect(isGroupByMode("")).toBe(false);
  });
});

describe("firstDirectory", () => {
  it("returns the first segment", () => {
    expect(firstDirectory("src/cli/foo.ts")).toBe("src");
    expect(firstDirectory("docs/architecture.md")).toBe("docs");
  });
  it("returns the path itself when there is no slash", () => {
    expect(firstDirectory("README.md")).toBe("README.md");
  });
});

describe("groupRowsBy", () => {
  it("groups rows by directory and sorts by count desc, key asc", () => {
    const rows = [
      { file_path: "src/a.ts" },
      { file_path: "src/b.ts" },
      { file_path: "docs/x.md" },
      { file_path: "src/c.ts" },
    ];
    const grouped = groupRowsBy(rows, firstDirectory);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ key: "src", count: 3 });
    expect(grouped[1]).toMatchObject({ key: "docs", count: 1 });
  });

  it("uses PATH_COLUMNS in order — picks the first present", () => {
    const rows = [{ from_path: "src/a.ts", to_path: "docs/b.md" }];
    const grouped = groupRowsBy(rows, firstDirectory);
    expect(grouped[0]?.key).toBe("src");
  });

  it("buckets path-less rows under <unknown>", () => {
    const grouped = groupRowsBy([{ count: 5 }, { count: 9 }], firstDirectory);
    expect(grouped[0]?.key).toBe("<unknown>");
    expect(grouped[0]?.count).toBe(2);
  });

  it("uses the noBucketLabel when bucketize returns undefined", () => {
    const grouped = groupRowsBy(
      [{ file_path: "src/a.ts" }],
      () => undefined,
      "<no-owner>",
    );
    expect(grouped[0]?.key).toBe("<no-owner>");
  });
});

describe("codeownersGlobToRegex", () => {
  it("matches a directory and everything beneath it for a trailing '/**'", () => {
    const re = codeownersGlobToRegex("/docs/**");
    expect(re.test("docs")).toBe(true);
    expect(re.test("docs/plans/x.md")).toBe(true);
    expect(re.test("docs.md")).toBe(false);
  });
  it("matches anchored directory patterns", () => {
    const re = codeownersGlobToRegex("/src/cli/");
    expect(re.test("src/cli/foo.ts")).toBe(true);
    expect(re.test("src/other.ts")).toBe(false);
  });
  it("matches '*' as a single-segment wildcard", () => {
    const re = codeownersGlobToRegex("*.md");
    expect(re.test("README.md")).toBe(true);
    expect(re.test("docs/x.md")).toBe(true);
    expect(re.test("docs.txt")).toBe(false);
  });
  it("matches '**' as multi-segment", () => {
    const re = codeownersGlobToRegex("/src/**/*.test.ts");
    expect(re.test("src/cli/foo.test.ts")).toBe(true);
    expect(re.test("src/foo.test.ts")).toBe(true);
    expect(re.test("docs/cli/foo.test.ts")).toBe(false);
  });

  it.each<[pattern: string, matching: string[], others: string[]]>([
    ["*", ["a.js", "docs/a/b.md"], []],
    ["*.js", ["a.js", "src/deep/a.js"], ["a.jsx"]],
    ["docs/*", ["docs/a.md"], ["docs/build/a.md", "pkg/docs/a.md"]],
    ["docs/*.md", ["docs/a.md"], ["docs/build/a.md", "pkg/docs/a.md"]],
    ["docs/api/", ["docs/api/v1/a.md"], ["docs/api", "pkg/docs/api/a.md"]],
    ["src/**/gen", ["src/gen/a.ts", "src/x/y/gen/a.ts"], ["pkg/src/gen/a.ts"]],
    ["apps/", ["apps/web/a.ts", "pkg/apps/a.ts"], ["myapps/a.ts"]],
    ["apps", ["apps/web/a.ts", "pkg/apps/a.ts"], ["myapps/a.ts"]],
    [
      "/apps/github",
      ["apps/github", "apps/github/x/a.ts"],
      ["apps/github2/a.ts", "pkg/apps/github/a.ts"],
    ],
    ["/packages/*/src", ["packages/a/src/i.ts"], ["packages/a/b/src/i.ts"]],
    ["/packages/a*", ["packages/ab.ts", "packages/ab/i.ts"], ["packages/b.ts"]],
    ["**/logs", ["logs/a.md", "deeply/nested/logs/x/a.md"], ["mylogs/a.md"]],
    ["docs/**.md", ["docs/a.md"], ["docs/build/a.md"]],
    ["src/**", ["src/a.ts", "src/x/y/a.ts"], ["pkg/src/a.ts"]],
    ["a/**/**/b.ts", ["a/b.ts", "a/x/y/b.ts"], ["b.ts"]],
    ["file?.ts", ["file1.ts"], ["file12.ts", "file.ts"]],
  ])("matches %s like GitHub", (pattern, matching, others) => {
    const paths = [...matching, ...others];
    const re = codeownersGlobToRegex(pattern);
    expect(paths.filter((path) => re.test(path))).toEqual(matching);
  });
});

describe("loadCodeowners", () => {
  it("falls back to the repository root CODEOWNERS, matched repo-relative", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-co-"));
    try {
      mkdirSync(join(dir, ".git"));
      writeFileSync(
        join(dir, "CODEOWNERS"),
        "* @everyone\n/packages/app/src/ @app-team\n",
      );
      const project = join(dir, "packages", "app");
      mkdirSync(project, { recursive: true });
      const match = loadCodeowners(project)!;
      expect(match("src/a.ts")).toBe("@app-team");
      expect(match("other.ts")).toBe("@everyone");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers the project's own CODEOWNERS over the repository's", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-co-"));
    try {
      mkdirSync(join(dir, ".git"));
      writeFileSync(join(dir, "CODEOWNERS"), "* @repo\n");
      const project = join(dir, "packages", "app");
      mkdirSync(project, { recursive: true });
      writeFileSync(join(project, "CODEOWNERS"), "* @project\n");
      expect(loadCodeowners(project)!("src/a.ts")).toBe("@project");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the place order at the repository root too", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-co-"));
    try {
      mkdirSync(join(dir, ".git"));
      mkdirSync(join(dir, ".github"));
      writeFileSync(join(dir, ".github", "CODEOWNERS"), "* @github\n");
      writeFileSync(join(dir, "CODEOWNERS"), "* @root\n");
      const project = join(dir, "packages", "app");
      mkdirSync(project, { recursive: true });
      expect(loadCodeowners(project)!("src/a.ts")).toBe("@github");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names every place looked at when no CODEOWNERS exists anywhere", async () => {
    const { resolveBucketizer } = await import("./application/query-engine");
    const dir = mkdtempSync(join(tmpdir(), "codemap-co-"));
    try {
      mkdirSync(join(dir, ".git"));
      const project = join(dir, "packages", "app");
      mkdirSync(project, { recursive: true });
      const result = resolveBucketizer("owner", project);
      expect("error" in result).toBe(true);
      if ("error" in result) {
        expect(result.error).toContain(join(project, ".github", "CODEOWNERS"));
        expect(result.error).toContain(join(project, "CODEOWNERS"));
        expect(result.error).toContain(join(dir, ".github", "CODEOWNERS"));
        expect(result.error).toContain(join(dir, "CODEOWNERS"));
        expect(result.error).toContain(join(dir, "docs", "CODEOWNERS"));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("returns null when no CODEOWNERS file is present", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-co-"));
    try {
      expect(loadCodeowners(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefers .github/CODEOWNERS, then the root file, then docs/CODEOWNERS", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-co-"));
    try {
      for (const [folder, owner] of [
        ["docs", "@docs"],
        [".", "@root"],
        [".github", "@github"],
      ] as const) {
        mkdirSync(join(dir, folder), { recursive: true });
        writeFileSync(join(dir, folder, "CODEOWNERS"), `* ${owner}`);
        expect(loadCodeowners(dir)!("a.ts")).toBe(owner);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses .github/CODEOWNERS and returns last-match-wins owner", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-co-"));
    try {
      mkdirSync(join(dir, ".github"));
      writeFileSync(
        join(dir, ".github/CODEOWNERS"),
        [
          "# Default catch-all",
          "* @core",
          "/src/cli/ @cli-team @core",
          "*.md @docs",
        ].join("\n"),
      );
      const match = loadCodeowners(dir);
      expect(match).not.toBeNull();
      expect(match!("src/cli/foo.ts")).toBe("@cli-team");
      expect(match!("README.md")).toBe("@docs");
      expect(match!("src/db.ts")).toBe("@core");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("loadCodeowners with a pattern without owners", () => {
  it.each(["/apps/github", "/apps/github # nobody"])(
    "takes the owner away from what %s matches",
    (rule) => {
      const dir = mkdtempSync(join(tmpdir(), "codemap-co-"));
      try {
        writeFileSync(join(dir, "CODEOWNERS"), `/apps/ @octocat\n${rule}\n`);
        const ownerOf = loadCodeowners(dir)!;
        expect(ownerOf("apps/github/a.ts")).toBeUndefined();
        expect(ownerOf("apps/web/a.ts")).toBe("@octocat");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("makePackageBucketizer", () => {
  it("returns the longest matching workspace prefix", () => {
    const b = makePackageBucketizer([
      "packages/api",
      "packages/api/plugins/auth",
      "packages/api-core",
    ]);
    expect(b("packages/api/src/x.ts")).toBe("packages/api");
    expect(b("packages/api/plugins/auth/x.ts")).toBe(
      "packages/api/plugins/auth",
    );
    expect(b("packages/api-core/src/x.ts")).toBe("packages/api-core");
  });
  it("buckets out-of-workspace paths to <root>", () => {
    const b = makePackageBucketizer(["packages/api"]);
    expect(b("README.md")).toBe("<root>");
  });
});

describe("discoverWorkspaceRoots", () => {
  it("expands package.json workspaces patterns", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-ws-"));
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ workspaces: ["packages/*"] }),
      );
      mkdirSync(join(dir, "packages/api"), { recursive: true });
      mkdirSync(join(dir, "packages/web"), { recursive: true });
      const roots = discoverWorkspaceRoots(dir);
      expect(roots).toContain("packages/api");
      expect(roots).toContain("packages/web");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses pnpm-workspace.yaml packages list", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-ws-"));
    try {
      mkdirSync(join(dir, "apps/web"), { recursive: true });
      writeFileSync(
        join(dir, "pnpm-workspace.yaml"),
        ["packages:", '  - "apps/*"', "  - libs/shared"].join("\n"),
      );
      mkdirSync(join(dir, "libs/shared"), { recursive: true });
      const roots = discoverWorkspaceRoots(dir);
      expect(roots).toContain("apps/web");
      expect(roots).toContain("libs/shared");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves # inside quoted pnpm package paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-ws-"));
    try {
      mkdirSync(join(dir, "packages/core#legacy"), { recursive: true });
      writeFileSync(
        join(dir, "pnpm-workspace.yaml"),
        ["packages:", '  - "packages/core#legacy"'].join("\n"),
      );
      expect(discoverWorkspaceRoots(dir)).toContain("packages/core#legacy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("follows `**` to folders with a manifest and leaves out what `!` excludes", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-ws-"));
    try {
      for (const path of [
        "libs/a",
        "libs/b/c",
        "libs/b/fixtures/d",
        "libs/a/node_modules/e",
      ]) {
        mkdirSync(join(dir, path), { recursive: true });
        writeFileSync(join(dir, path, "package.json"), "{}");
      }
      mkdirSync(join(dir, "libs/no-manifest"));
      writeFileSync(join(dir, "libs/no-manifest/index.ts"), "");
      const workspaces = ["!**/fixtures/**", "./libs/**/", "!libs/none"];
      writeFileSync(join(dir, "package.json"), JSON.stringify({ workspaces }));
      expect(discoverWorkspaceRoots(dir)).toEqual(["libs/b/c", "libs/a"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns [] when no workspaces are declared", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-ws-"));
    try {
      writeFileSync(join(dir, "package.json"), JSON.stringify({}));
      expect(discoverWorkspaceRoots(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
