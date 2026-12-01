import { isAbsolute, resolve } from "node:path";

import {
  projectRelativePathFromResolved,
  rejectUnsafeProjectRelativePath,
} from "../path-containment";
import type { UnsafeProjectPathReason } from "../path-containment";

export type ConfinedPayloadPath =
  | { ok: true; absPath: string }
  | { ok: false; reason: UnsafeProjectPathReason };

/**
 * Confine a path the ingest payload layer resolved — a transport-supplied
 * payload path (`ingest_churn` / `ingest_coverage` on MCP and HTTP) or a path a
 * payload's *content* names (a V8 `script.url`, which `ingestV8` opens).
 *
 * Callers pass `path` straight through from an agent or an HTTP client, so the
 * path may be relative, absolute, or a symlink: it is resolved against the
 * root, then checked with the same string / symlink / realpath helpers
 * `validate` uses. Returns an absolute path only when it is inside the root;
 * otherwise the rejection reason, so the caller can refuse before any read.
 *
 * CLI commands do not confine the payload path they are given — a local user
 * can already read those files — but payload-*named* read paths are confined
 * on every transport, since a file outside the project root can never map to an
 * indexed one.
 */
export function resolveConfinedPayloadPath(
  projectRoot: string,
  inputPath: string,
): ConfinedPayloadPath {
  const absolute = isAbsolute(inputPath)
    ? resolve(inputPath)
    : resolve(projectRoot, inputPath);
  const relativePath = projectRelativePathFromResolved(projectRoot, absolute);
  if (relativePath === null) {
    return { ok: false, reason: "path escapes project root" };
  }
  const reason = rejectUnsafeProjectRelativePath(projectRoot, relativePath);
  if (reason !== undefined) return { ok: false, reason };
  return { ok: true, absPath: resolve(projectRoot, relativePath) };
}
