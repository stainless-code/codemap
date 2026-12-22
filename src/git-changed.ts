import { spawnSync } from "node:child_process";

/**
 * Files changed between `ref` and the working tree — union of:
 * - `git diff --name-only -z <ref>...HEAD` (committed deltas since the merge base)
 * - `git status --porcelain -z --no-renames` (staged + unstaged changes not in the diff)
 *
 * Paths are returned **project-relative, POSIX-style** (matching how `files.path`
 * is stored in the index). The `ref` can be any committish (`origin/main`,
 * `HEAD~5`, `<sha>`, a tag, …).
 *
 * Returns an `{ error }` object — never throws — so the caller can surface a
 * clean CLI message instead of a stack trace.
 */
export function getFilesChangedSince(
  ref: string,
  root: string,
  env?: NodeJS.ProcessEnv,
): { ok: true; files: Set<string> } | { ok: false; error: string } {
  if (!ref || ref.trim() === "") {
    return { ok: false, error: "--changed-since requires a non-empty ref" };
  }

  const verify = spawnSync(
    "git",
    ["rev-parse", "--verify", `${ref}^{commit}`],
    {
      cwd: root,
      env,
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
    ["diff", "--name-only", "-z", `${ref}...HEAD`],
    {
      cwd: root,
      env,
    },
  );
  if (diff.status !== 0) {
    const stderr = diff.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: git diff failed${stderr ? ` (${stderr})` : ""}`,
    };
  }

  const status = spawnSync(
    "git",
    ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"],
    {
      cwd: root,
      env,
    },
  );
  if (status.status !== 0) {
    const stderr = status.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: git status failed${stderr ? ` (${stderr})` : ""}`,
    };
  }

  const diffFiles = diff.stdout.toString().split("\0").filter(Boolean);
  // Porcelain -z records are NUL-terminated; paths are unquoted (no C-style quoting).
  const statusFiles = status.stdout
    .toString()
    .split("\0")
    .filter(Boolean)
    .map((line) => line.slice(3));

  return { ok: true, files: new Set([...diffFiles, ...statusFiles]) };
}

/**
 * Lines this change added relative to `ref`, per project-relative path —
 * rename-aware (`git diff --find-renames` against the working tree, so a
 * renamed file contributes only the lines actually edited in it). Untracked
 * files are returned separately in `addedFiles`; every line of theirs counts
 * as added. Never throws, like {@link getFilesChangedSince}.
 */
export function getAddedLinesSince(
  ref: string,
  root: string,
  env?: NodeJS.ProcessEnv,
):
  | {
      ok: true;
      addedLines: Map<string, Set<number>>;
      addedFiles: Set<string>;
    }
  | { ok: false; error: string } {
  if (!ref || ref.trim() === "") {
    return { ok: false, error: "--changed-since requires a non-empty ref" };
  }
  const verify = spawnSync(
    "git",
    ["rev-parse", "--verify", `${ref}^{commit}`],
    {
      cwd: root,
      env,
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
    ["diff", "--find-renames", "--unified=0", "--no-color", "-z", ref],
    { cwd: root, env },
  );
  if (diff.status !== 0) {
    const stderr = diff.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: git diff failed${stderr ? ` (${stderr})` : ""}`,
    };
  }
  const addedLines = new Map<string, Set<number>>();
  let current: string | null = null;
  for (const line of diff.stdout
    .toString()
    .replaceAll("\0", "\n")
    .split("\n")) {
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      current = target === "/dev/null" ? null : target.replace(/^b\//, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      let set = addedLines.get(current);
      if (!set) {
        set = new Set<number>();
        addedLines.set(current, set);
      }
      for (let ln = start; ln < start + count; ln++) set.add(ln);
    }
  }

  const status = spawnSync(
    "git",
    ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"],
    { cwd: root, env },
  );
  if (status.status !== 0) {
    const stderr = status.stderr.toString().trim();
    return {
      ok: false,
      error: `--changed-since: git status failed${stderr ? ` (${stderr})` : ""}`,
    };
  }
  const addedFiles = new Set<string>();
  for (const record of status.stdout.toString().split("\0").filter(Boolean)) {
    if (record.startsWith("?? ")) addedFiles.add(record.slice(3));
  }
  return { ok: true, addedLines, addedFiles };
}

/**
 * Column names on indexed rows that hold a project-relative POSIX file path.
 * Order doesn't matter — a row is kept if any one of these columns matches a
 * member of the changed-file set.
 */
export const PATH_COLUMNS = [
  "path",
  "file_path",
  "from_path",
  "to_path",
  "resolved_path",
] as const;

/**
 * Filter `rows` to those touching at least one file in `changed`. Rows that
 * carry none of the recognised path columns are passed through unchanged
 * (the filter cannot decide, so it does not hide them — `--summary` on top
 * gives a row count when that ambiguity matters).
 */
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
