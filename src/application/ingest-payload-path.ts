import { isAbsolute, resolve } from "node:path";

import {
  projectRelativePathFromResolved,
  rejectUnsafeProjectRelativePath,
} from "../path-containment";
import type { UnsafeProjectPathReason } from "../path-containment";

export type ConfinedPayloadPath =
  | { ok: true; absPath: string }
  | { ok: false; reason: UnsafeProjectPathReason };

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
