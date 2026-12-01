import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

/**
 * A payload file that lives outside the project root, for the ingest
 * confinement tests (#397).
 *
 * Every call gets its own scratch directory under `tmpdir()` so the escape
 * path stays unique — parallel test workers share `tmpdir()` and a literal
 * `../outside.json` would collide.
 */
export interface OutsidePayload {
  /** Scratch directory holding the file; remove it when the test ends. */
  dir: string;
  /** Absolute path — the "absolute path outside the root" argument. */
  absPath: string;
  /** Root-relative escape path, e.g. `../codemap-outside-payload-abc/churn.json`. */
  escapePath: string;
}

export function createOutsidePayload(
  projectRoot: string,
  name: string,
  content: string,
): OutsidePayload {
  const dir = mkdtempSync(join(tmpdir(), "codemap-outside-payload-"));
  const escapePath = relative(projectRoot, dir);
  // A TMPDIR inside the project root would put the "outside" payload inside
  // it, and every escape test would pass without testing an escape.
  if (!escapePath.startsWith("..") && !isAbsolute(escapePath)) {
    throw new Error(
      `createOutsidePayload: scratch dir ${dir} is inside ${projectRoot}; point TMPDIR outside the project root.`,
    );
  }
  const absPath = join(dir, name);
  writeFileSync(absPath, content);
  return { dir, absPath, escapePath: relative(projectRoot, absPath) };
}

/** Create `<projectRoot>/<linkName>` as a symlink to `target` (outside). */
export function linkOutside(
  projectRoot: string,
  linkName: string,
  target: string,
): string {
  const link = join(projectRoot, linkName);
  symlinkSync(target, link);
  return link;
}
