import { describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCleanGitEnv } from "../test/clean-git-env";
import {
  buildHookBlock,
  canInstallGitHooks,
  CODEMAP_HOOK_BEGIN,
  CODEMAP_HOOK_END,
  installGitHooks,
  isCodemapHookInstalled,
  stripHookBlock,
  uninstallGitHooks,
  upsertHookBlock,
} from "./git-hooks";

installCleanGitEnv();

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

  it("stripHookBlock exactly inverts upsertHookBlock, several trailing breaks included", () => {
    for (const user of [
      "echo x\n",
      "echo x\n\n",
      "echo x\n\n\n",
      "#!/bin/sh\necho x\n",
    ]) {
      expect(stripHookBlock(upsertHookBlock(user))).toBe(user);
    }
  });

  it("stripHookBlock ignores a marker quoted mid-line", () => {
    const s = "echo '# CODEMAP_HOOK_BEGIN'\n";
    expect(stripHookBlock(s)).toBe(s);
  });

  it("stripHookBlock matches whole marker lines with spaces and CR", () => {
    const spaced =
      "#!/bin/sh\r\n  # CODEMAP_HOOK_BEGIN  \r\n( codemap >/dev/null 2>&1 & )\r\n\t# CODEMAP_HOOK_END\t\r\necho keep\r\n";
    expect(stripHookBlock(spaced)).toBe("#!/bin/sh\r\necho keep\r\n");
    const comment =
      "#!/bin/sh\n# CODEMAP_HOOK_BEGIN is added by codemap\necho keep\n";
    expect(stripHookBlock(comment)).toBe(comment);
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

  it.skipIf(process.platform === "win32")(
    "does not report installed when chmod fails on a non-executable hook",
    () => {
      const dir = makeGitRepo();
      const chmod = spyOn(fs, "chmodSync").mockImplementation(() => {
        throw new Error("EPERM");
      });
      try {
        const result = installGitHooks(dir, ["post-commit"]);
        expect(result.installed).toBe(false);
        if (!result.installed) {
          expect(result.warnings.join("\n")).toContain("Git will ignore it");
        }
      } finally {
        chmod.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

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

  it("canInstallGitHooks is false where Git refuses or core.hooksPath is set", () => {
    const dir = makeGitRepo();
    const plain = mkdtempSync(join(tmpdir(), "codemap-no-git-hooks-"));
    const sub = join(dir, "pkg");
    mkdirSync(sub);
    try {
      expect(canInstallGitHooks(plain)).toBe(false);
      expect(canInstallGitHooks(dir)).toBe(true);
      expect(canInstallGitHooks(sub)).toBe(false);
      spawnSync("git", ["config", "core.hooksPath", ".husky/_"], {
        cwd: dir,
      });
      expect(canInstallGitHooks(dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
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
