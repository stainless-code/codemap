import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Directory snapshot: every entry (files, dirs, dotfiles, WAL/SHM sidecars)
 * keyed by project-relative path, with size, mtime, and content hash.
 *
 * mtime is part of the value so a same-content rewrite — exactly what the
 * self-healing reconcilers do on drift — still reads as a change, instead of
 * comparing equal to a no-op run.
 */
export function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const abs = join(dir, entry.name);
      const rel = relative(root, abs).split(sep).join("/");
      if (entry.isDirectory()) {
        out[`${rel}/`] = `dir:${statSync(abs).mtimeMs}`;
        walk(abs);
        continue;
      }
      const stat = statSync(abs);
      const hash = createHash("sha256").update(readFileSync(abs)).digest("hex");
      out[rel] = `${stat.size}:${stat.mtimeMs}:${hash}`;
    }
  };
  walk(root);
  return out;
}
