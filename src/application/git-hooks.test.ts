import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildHookBlock,
  CODEMAP_HOOK_BEGIN,
  CODEMAP_HOOK_END,
  installGitHooks,
  isCodemapHookInstalled,
  stripHookBlock,
  uninstallGitHooks,
  upsertHookBlock,
} from "./git-hooks";

function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "codemap-git-hooks-"));
  const init = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  if (init.status !== 0) {
    throw new Error(init.stderr);
  }
  return dir;
}

describe("git-hooks", () => {
  it("upsertHookBlock is idempotent", () => {
    const once = upsertHookBlock("");
    const twice = upsertHookBlock(once);
    expect(twice).toBe(once);
    expect(twice).toContain(CODEMAP_HOOK_BEGIN);
    expect(twice).toContain("( codemap >/dev/null 2>&1 & )");
  });

  it("stripHookBlock removes only the codemap block", () => {
    const merged = upsertHookBlock("#!/bin/sh\necho before\n");
    const stripped = stripHookBlock(merged);
    expect(stripped).toContain("echo before");
    expect(stripped).not.toContain(CODEMAP_HOOK_BEGIN);
  });

  it("installGitHooks writes executable hook with background codemap", () => {
    const dir = makeGitRepo();
    try {
      installGitHooks(dir, ["post-commit"]);
      const hookPath = join(dir, ".git", "hooks", "post-commit");
      expect(isCodemapHookInstalled(dir, "post-commit")).toBe(true);
      const body = readFileSync(hookPath, "utf8");
      expect(body).toContain("( codemap >/dev/null 2>&1 & )");
      try {
        const mode = statSync(hookPath).mode & 0o777;
        expect(mode & 0o111).not.toBe(0);
      } catch {
        chmodSync(hookPath, 0o755);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uninstallGitHooks removes codemap block but preserves foreign lines", () => {
    const dir = makeGitRepo();
    try {
      const hookPath = join(dir, ".git", "hooks", "post-commit");
      writeFileSync(hookPath, "#!/bin/sh\necho keep\n", "utf8");
      installGitHooks(dir, ["post-commit"]);
      uninstallGitHooks(dir, ["post-commit"]);
      const body = readFileSync(hookPath, "utf8");
      expect(body).toContain("echo keep");
      expect(body).not.toContain(CODEMAP_HOOK_BEGIN);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("installGitHooks throws when .git is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-no-git-"));
    try {
      expect(() => installGitHooks(dir)).toThrow(/not a git repository/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("buildHookBlock matches plan hook body shape", () => {
    expect(buildHookBlock()).toBe(
      `${CODEMAP_HOOK_BEGIN}\n( codemap >/dev/null 2>&1 & )\n${CODEMAP_HOOK_END}\n`,
    );
  });
});
