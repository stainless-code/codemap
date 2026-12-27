import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import { readUtf8Strict } from "../jsonc";
import { isWithinProjectRoot } from "../path-containment";

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readIfThere(file: string): string | undefined {
  return existsSync(file) ? readUtf8Strict(file) : undefined;
}

export function removeEmptyFolders(boundary: string, file: string): void {
  let folder = dirname(file);
  while (folder !== boundary && isWithinProjectRoot(boundary, folder)) {
    const stat = lstatSync(folder, { throwIfNoEntry: false });
    if (stat !== undefined) {
      if (!stat.isDirectory() || readdirSync(folder).length > 0) return;
      rmdirSync(folder);
    }
    folder = dirname(folder);
  }
}

export function writeOrDelete(
  boundary: string,
  file: string,
  content: string | Buffer | undefined,
): void {
  if (content === undefined) {
    rmSync(file, { force: true });
    removeEmptyFolders(boundary, file);
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

export interface Change {
  file: string;
  content: string | undefined;
}

export function writeAllOrNothing(
  boundary: string,
  changes: readonly Change[],
): void {
  const before = changes.map(({ file }) => ({
    file,
    content: existsSync(file) ? readFileSync(file) : undefined,
  }));
  try {
    for (const { file, content } of changes) {
      writeOrDelete(boundary, file, content);
    }
  } catch (error) {
    for (const { file, content } of before) {
      writeOrDelete(boundary, file, content);
    }
    throw error;
  }
}
