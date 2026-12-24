import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import type { ResolvedCodemapConfig } from "../config";

const BUNDLED_PATH_RE =
  /(?:^|\/)(?:\.yarn\/releases\/[^/]+\.[cm]?js|\.pnp\.[^/]*)$|\.min\.(?:[cm]?js|css)$/i;
const MAY_BE_MINIFIED_RE = /\.(?:[cm]?js|css)$/i;
const HEAD_BYTES = 64 * 1024;
const MINIFIED_FROM_BYTES = 4 * 1024;
const MINIFIED_MEAN_LINE_BYTES = 500;

const head = Buffer.alloc(HEAD_BYTES);

export function isBundledFile(
  { root, skipBundledFiles }: ResolvedCodemapConfig,
  path: string,
): boolean {
  if (!skipBundledFiles) return false;
  if (BUNDLED_PATH_RE.test(path.replaceAll("\\", "/"))) return true;
  return MAY_BE_MINIFIED_RE.test(path) && hasVeryLongLines(join(root, path));
}

function hasVeryLongLines(file: string): boolean {
  let length: number;
  try {
    if (statSync(file).size < MINIFIED_FROM_BYTES) return false;
    const fd = openSync(file, "r");
    try {
      length = readSync(fd, head, 0, HEAD_BYTES, 0);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  const text = head.subarray(0, length);
  let lines = text[length - 1] === 10 ? 0 : 1;
  for (let at = text.indexOf(10); at !== -1; at = text.indexOf(10, at + 1)) {
    lines++;
  }
  return length / lines > MINIFIED_MEAN_LINE_BYTES;
}
