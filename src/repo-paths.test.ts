import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";

import {
  createProjectPathNormalizer,
  findGitTop,
  projectRepoPrefix,
  resolveProjectPath,
  toProjectPath,
} from "./repo-paths";
import { tempDirs } from "./test-helpers/temp-dirs";

const tempDir = tempDirs();
let repo = "";
let web = "";

beforeEach(() => {
  repo = tempDir("codemap-repo-paths-");
  web = join(repo, "apps", "web");
  mkdirSync(join(web, "src"), { recursive: true });
  mkdirSync(join(repo, "apps", "api", "src"), { recursive: true });
  mkdirSync(join(repo, ".git"), { recursive: true });
  writeFileSync(join(web, "src", "main.ts"), "export const main = 1;\n");
  writeFileSync(
    join(repo, "apps", "api", "src", "index.ts"),
    "export const api = 1;\n",
  );
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("findGitTop", () => {
  it("finds a .git directory above the project", () => {
    expect(findGitTop(web)).toBe(repo);
  });

  it("finds a .git file above the project (linked worktree)", () => {
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    writeFileSync(join(repo, ".git"), "gitdir: elsewhere\n");
    expect(findGitTop(web)).toBe(repo);
  });

  it("returns undefined outside a repository", () => {
    const lone = join(repo, "..", "lone");
    mkdirSync(lone, { recursive: true });
    try {
      expect(findGitTop(lone)).toBeUndefined();
    } finally {
      rmSync(lone, { recursive: true, force: true });
    }
  });
});

describe("projectRepoPrefix", () => {
  it("names the project folder inside the repository", () => {
    expect(projectRepoPrefix(web)).toBe("apps/web");
    expect(projectRepoPrefix(repo)).toBe("");
  });
});

describe("toProjectPath", () => {
  it("keeps a project-relative path that exists as it is", () => {
    expect(toProjectPath(web, "src/main.ts")).toBe("src/main.ts");
  });

  it("strips the repository prefix from a repository-relative path", () => {
    expect(toProjectPath(web, "apps/web/src/main.ts")).toBe("src/main.ts");
  });

  it("strips the prefix for a deleted file that exists nowhere", () => {
    expect(toProjectPath(web, "apps/web/src/gone.ts")).toBe("src/gone.ts");
  });

  it("leaves paths of sibling packages unchanged", () => {
    expect(toProjectPath(web, "apps/api/src/index.ts")).toBe(
      "apps/api/src/index.ts",
    );
  });

  it("leaves unknown relative paths unchanged", () => {
    expect(toProjectPath(web, "elsewhere/x.ts")).toBe("elsewhere/x.ts");
    expect(toProjectPath(web, "../outside.ts")).toBe("../outside.ts");
  });

  it("resolves an absolute path inside the project", () => {
    expect(toProjectPath(web, join(web, "src", "main.ts"))).toBe("src/main.ts");
  });

  it("resolves an absolute path that reaches the project through a link", () => {
    const link = join(tempDir("codemap-repo-link-"), "repo");
    symlinkSync(repo, link, "junction");
    const through = join(link, "apps", "web", "src", "main.ts");
    expect(toProjectPath(web, through)).toBe("src/main.ts");
    expect(createProjectPathNormalizer(web)(through)).toBe("src/main.ts");
  });

  it("keeps an absolute path outside the project relative with ..", () => {
    expect(toProjectPath(web, join(repo, "README.md"))).toBe("../../README.md");
  });

  it("prefers the as-is path when the index knows it", () => {
    mkdirSync(join(web, "apps", "web", "src"), { recursive: true });
    const known = new Set(["apps/web/src/main.ts"]);
    expect(
      toProjectPath(web, "apps/web/src/main.ts", { knownPaths: known }),
    ).toBe("apps/web/src/main.ts");
  });

  it("prefers the as-is path when it exists on disk", () => {
    mkdirSync(join(web, "apps", "web", "src"), { recursive: true });
    writeFileSync(join(web, "apps", "web", "src", "main.ts"), "nested\n");
    expect(toProjectPath(web, "apps/web/src/main.ts")).toBe(
      "apps/web/src/main.ts",
    );
  });

  it("does not strip at the repository root", () => {
    expect(toProjectPath(repo, "apps/web/src/main.ts")).toBe(
      "apps/web/src/main.ts",
    );
  });

  it("normalises ./ and duplicate slashes as before", () => {
    expect(toProjectPath(web, "./src/main.ts")).toBe("src/main.ts");
    expect(toProjectPath(web, "src//main.ts")).toBe("src/main.ts");
    expect(toProjectPath(web, "apps/web/./src/main.ts")).toBe("src/main.ts");
  });

  it("keeps a trailing slash as before", () => {
    expect(toProjectPath(web, "src/")).toBe("src/");
  });

  it("converts backslashes on Windows", () => {
    if (sep !== "\\") return;
    expect(toProjectPath(web, "apps\\web\\src\\main.ts")).toBe("src/main.ts");
    expect(toProjectPath(web, "src\\main.ts")).toBe("src/main.ts");
  });

  it("the normalizer closure computes the prefix once", () => {
    const normalize = createProjectPathNormalizer(web);
    expect(normalize("apps/web/src/main.ts")).toBe("src/main.ts");
    expect(normalize("apps/web/src/gone.ts")).toBe("src/gone.ts");
    expect(normalize("src/main.ts")).toBe("src/main.ts");
  });
});

describe("preserveUnchanged", () => {
  it("returns the input exactly when no prefix is stripped", () => {
    expect(
      toProjectPath(web, "https://a//b", { preserveUnchanged: true }),
    ).toBe("https://a//b");
    expect(toProjectPath(web, "./x", { preserveUnchanged: true })).toBe("./x");
    expect(toProjectPath(web, "@scope/pkg/", { preserveUnchanged: true })).toBe(
      "@scope/pkg/",
    );
    expect(
      toProjectPath(web, "apps/web/src/main.ts", {
        preserveUnchanged: true,
      }),
    ).toBe("src/main.ts");
  });

  it("keeps an absolute path outside the project as it was", () => {
    const outside = join(repo, "elsewhere.ts");
    expect(toProjectPath(web, outside, { preserveUnchanged: true })).toBe(
      outside,
    );
  });
});

describe("resolveProjectPath", () => {
  it("reports ambiguity when both spellings exist", () => {
    mkdirSync(join(web, "apps", "web", "src"), { recursive: true });
    writeFileSync(join(web, "apps", "web", "src", "main.ts"), "nested\n");
    const resolved = resolveProjectPath(web, "apps/web/src/main.ts");
    expect(resolved.path).toBe("apps/web/src/main.ts");
    expect(resolved.ambiguous).toBe(true);
  });

  it("is not ambiguous when only the stripped path exists", () => {
    const resolved = resolveProjectPath(web, "apps/web/src/main.ts");
    expect(resolved).toEqual({ path: "src/main.ts", ambiguous: false });
  });

  it("is not ambiguous for deleted files", () => {
    const resolved = resolveProjectPath(web, "apps/web/src/gone.ts");
    expect(resolved).toEqual({ path: "src/gone.ts", ambiguous: false });
  });
});
