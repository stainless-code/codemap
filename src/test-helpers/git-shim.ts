import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * Runs `script` (POSIX shell) for every `git log --numstat` until the returned
 * function is called. All other commands go to Git.
 */
export function replaceGitLog(script: string): () => void {
  const dir = mkdtempSync(join(tmpdir(), "codemap-git-shim-"));
  const shim = join(dir, "git");
  writeFileSync(
    shim,
    `#!/bin/sh
case "$*" in *--numstat*) ${script} ;; esac
exec '${Bun.which("git")}' "$@"
`,
  );
  chmodSync(shim, 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  return () => {
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  };
}
