import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** Asks for all rows of a recipe. */
export type Ask = (recipe: string) => Record<string, unknown>[];

interface Import {
  from: string;
  source: string;
  names: string[];
  /** `export … from` only passes a name on. */
  isPassedOn: boolean;
}

const IMPORT =
  /\b(import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?(?:\{([^}]*)\}\s*from\s*|\*[^'"`;]*from\s*|[\w$]+\s+from\s*)?["']([^"'\n]+)["']/g;
const LOADED = /\b(?:require|import)\s*\(\s*["']([^"'\n]+)["']/g;
const ENDINGS = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cjs"];
const COMMENTS = /\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm;

const withoutEnding = (path: string) =>
  path.replace(/(?:\.d)?\.[cm]?[jt]sx?$/, "");

/** Whether a relative import means this file, going by its text alone. */
function leadsTo({ from, source }: Import, path: string): boolean {
  if (!source.startsWith(".")) return false;
  const named = join(dirname(from), source.split("?")[0]!);
  return (
    named === path ||
    withoutEnding(named) === withoutEnding(path) ||
    join(named, "index") === withoutEnding(path)
  );
}

function readImports(root: string, files: readonly string[]): Import[] {
  const found: Import[] = [];
  for (const from of files.filter((path) => /\.[cm]?[jt]sx?$/.test(path))) {
    if (!existsSync(join(root, from))) continue;
    const text = readFileSync(join(root, from), "utf8").replace(COMMENTS, "");
    for (const [, word, names = "", source] of text.matchAll(IMPORT)) {
      found.push({
        from,
        source: source!,
        names: names
          .split(",")
          .map((name) => name.trim().replace(/^type\s+/, ""))
          .map((name) => name.split(/\s+as\s+/)[0]!)
          .filter(Boolean),
        isPassedOn: word === "export",
      });
    }
    for (const [, source] of text.matchAll(LOADED)) {
      found.push({ from, source: source!, names: [], isPassedOn: false });
    }
  }
  return found;
}

/**
 * Looks for the opposite of what the lists of unused code claim, with a plain
 * search in the text. Nobody else reads the code for that, so a mistake of the
 * parser or of the links shows up here.
 */
export function findWrongClaims(root: string, ask: Ask): string[] {
  using db = new Database(join(root, ".codemap/index.db"));
  const files = db
    .query<{ path: string }, []>("SELECT path FROM files")
    .all()
    .map(({ path }) => path);
  const isIndexed = new Set(files);
  const wrong: string[] = [];

  const nowhere = db
    .query<{ file_path: string; source: string }, []>(
      `SELECT file_path, source FROM imports
       WHERE resolved_path IS NULL AND source GLOB '.*'
         AND file_path GLOB '*.[jtcm]*s*'`,
    )
    .all();
  for (const { file_path, source } of nowhere) {
    const named = join(dirname(file_path), source);
    const there = ENDINGS.map((ending) => named + ending).find(
      (path) => isIndexed.has(path) && statSync(join(root, path)).isFile(),
    );
    if (there === undefined) continue;
    wrong.push(`${file_path} imports ${source}, which leads nowhere: ${there}`);
  }

  const imports = readImports(root, files);
  const unreached = new Set(
    ask("unreached-files").map((row) => String(row["file_path"])),
  );
  for (const path of unreached) {
    const found = imports.find(
      (one) => !unreached.has(one.from) && leadsTo(one, path),
    );
    if (found === undefined) continue;
    wrong.push(`unreached-files has ${path}, and ${found.from} imports it`);
  }

  const unused = ask("unimported-exports").filter(({ used }) => used === "no");
  for (const { name, file_path } of unused) {
    const path = String(file_path);
    const found = imports.find(
      (one) =>
        !one.isPassedOn &&
        one.from !== path &&
        one.names.includes(String(name)) &&
        leadsTo(one, path),
    );
    if (found === undefined) continue;
    wrong.push(
      `unimported-exports has ${String(name)} of ${path}, and ${found.from} imports it`,
    );
  }
  return wrong;
}
