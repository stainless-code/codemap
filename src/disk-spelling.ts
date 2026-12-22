import { lstatSync, readdirSync } from "node:fs";
import type { Stats } from "node:fs";
import { join } from "node:path";

/** Project-relative path as the disk spells it; the path itself when unknown. */
export type DiskSpelling = (path: string) => string;

/** Equal for names that a case-insensitive disk treats as one. */
export function foldPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

function readNames(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/** The entry itself: a link can lead nowhere, or to itself. */
function entryAt(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function ignoresCase(root: string, names: readonly string[]): boolean {
  const entries = new Set(names);
  for (const name of names) {
    const upper = name.toUpperCase();
    const other = name === upper ? name.toLowerCase() : upper;
    // Two entries can be hard links to one file.
    if (other === name || entries.has(other)) continue;
    const stat = entryAt(join(root, name));
    if (stat === undefined) continue;
    const otherStat = entryAt(join(root, other));
    return stat.ino === otherStat?.ino && stat.dev === otherStat.dev;
  }
  return false;
}

/**
 * On a disk that ignores case, Git, an import, the watcher or a user can spell
 * a path differently than the disk, for example after a rename that only
 * changes case. `undefined` on a case-sensitive disk, where that is another
 * file. Folders are read once: create a new one for each run.
 */
export function createDiskSpelling(root: string): DiskSpelling | undefined {
  const rootNames = readNames(root);
  if (!ignoresCase(root, rootNames)) return undefined;

  const folders = new Map([["", namesOf(rootNames)]]);
  const spelled = new Map([["", ""]]);

  function namesOf(names: readonly string[]) {
    const exact = new Set(names);
    let folded: Map<string, string> | undefined;
    return (name: string): string => {
      if (exact.has(name)) return name;
      folded ??= new Map(names.map((entry) => [foldPath(entry), entry]));
      return folded.get(foldPath(name)) ?? name;
    };
  }

  function spellFolder(folder: string): string {
    let result = spelled.get(folder);
    if (result === undefined) {
      result = spell(folder);
      spelled.set(folder, result);
    }
    return result;
  }

  function spell(path: string): string {
    const slash = path.lastIndexOf("/");
    const folder = slash < 0 ? "" : spellFolder(path.slice(0, slash));
    let nameOf = folders.get(folder);
    if (nameOf === undefined) {
      nameOf = namesOf(readNames(join(root, folder)));
      folders.set(folder, nameOf);
    }
    const name = nameOf(path.slice(slash + 1));
    return folder === "" ? name : `${folder}/${name}`;
  }

  return spell;
}
