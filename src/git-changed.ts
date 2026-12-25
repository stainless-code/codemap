import { spawnSync } from "node:child_process";

import {
  GIT_PATH_BUFFER_BYTES,
  missingFilesMessage,
} from "./application/git-tree";
import { createDiskSpelling } from "./disk-spelling";
import { gitSpawnEnv } from "./git-env";

export function getFilesChangedSince(
  ref: string,
  root: string,
  env?: NodeJS.ProcessEnv,
  options?: { renamesAsChanges?: boolean },
): { ok: true; files: Set<string> } | { ok: false; error: string } {
  if (!ref || ref.trim() === "") {
    return { ok: false, error: "--changed-since requires a non-empty ref" };
  }

  const runEnv = env ?? gitSpawnEnv(root);
  const verify = spawnSync(
    "git",
    ["rev-parse", "--show-prefix", "--verify", `${ref}^{commit}`],
    {
      cwd: root,
      env: runEnv,
    },
  );
  if (verify.status !== 0) {
    const stderr = verify.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: cannot resolve "${ref}" to a commit${stderr ? ` (${stderr})` : ""}`,
    };
  }

  const diff = spawnSync(
    "git",
    [
      "diff",
      "--name-only",
      "-z",
      "--relative",
      ...(options?.renamesAsChanges === true ? ["--no-renames"] : []),
      `${ref}...HEAD`,
    ],
    {
      cwd: root,
      env: runEnv,
      maxBuffer: GIT_PATH_BUFFER_BYTES,
    },
  );
  if (diff.status !== 0) {
    const stderr = diff.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: ${missingFilesMessage(ref, stderr) ?? `git diff failed${stderr ? ` (${stderr})` : ""}`}`,
    };
  }

  const status = spawnSync(
    "git",
    ["status", "--porcelain", "-z", "--no-renames", "-uall", "--", "."],
    {
      cwd: root,
      maxBuffer: GIT_PATH_BUFFER_BYTES,
      env: { ...runEnv, GIT_OPTIONAL_LOCKS: "0" },
    },
  );
  if (status.status !== 0) {
    const stderr = status.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: git status failed${stderr ? ` (${stderr})` : ""}`,
    };
  }

  const [prefix = ""] = verify.stdout.toString().split("\n");
  const diffFiles = diff.stdout.toString().split("\0").filter(Boolean);
  const statusFiles = status.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((line) => line.slice("XY ".length + prefix.length));

  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  return {
    ok: true,
    files: new Set([...diffFiles, ...statusFiles].map(spell)),
  };
}

export const PATH_COLUMNS = [
  "path",
  "file_path",
  "from_path",
  "to_path",
  "resolved_path",
] as const;

export function filterRowsByChangedFiles(
  rows: unknown[],
  changed: Set<string>,
): unknown[] {
  return rows.filter((row) => {
    if (typeof row !== "object" || row === null) return true;
    const obj = row as Record<string, unknown>;
    let sawPathColumn = false;
    for (const col of PATH_COLUMNS) {
      const v = obj[col];
      if (typeof v === "string") {
        sawPathColumn = true;
        if (changed.has(v)) return true;
      }
    }
    return !sawPathColumn;
  });
}
