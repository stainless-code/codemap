import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { createRandom, pick } from "./random";

/** Runs codemap with these arguments and reads its JSON. */
export type Ask = (...args: string[]) => unknown;

/** How many names and files are asked about, for each claim. */
const ASKED = 30;

interface Import {
  from: string;
  /** The file that it means, going by the text alone. */
  to: string;
  names: string[];
  /** `export … from` only passes a name on. */
  isPassedOn: boolean;
}

const IMPORT =
  /\b(import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?(?:\{([^}]*)\}\s*from\s*|\*[^'"`;]*from\s*|[\w$]+\s+from\s*)?["']([^"'\n]+)["']/g;
const LOADED = /\b(?:require|import)\s*\(\s*["']([^"'\n]+)["']/g;
/** Code in a template is code of a test, not of the project. */
const NOT_CODE = /\/\*[\s\S]*?\*\/|^\s*\/\/.*$|`(?:[^`\\]|\\[\s\S])*`/gm;
const CODE = /\.[cm]?[jt]sx?$/;
const ENDINGS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cjs", ".d.ts"];
const TEST = /(?:\.(?:test|spec)|_test)\.[cm]?[jt]sx?$/;

/**
 * Looks for the opposite of what codemap claims, with a plain search in the
 * text. Nobody else reads the code for that, so a mistake of the parser or of
 * the links shows up here, also one that every version makes.
 */
export class Claims {
  readonly #ask: Ask;
  readonly #random: ReturnType<typeof createRandom>;
  readonly #texts = new Map<string, string>();
  readonly #files: Set<string>;
  readonly #functions: { name: string; file: string }[];
  /** Constants, types, enums and the like. */
  readonly #values: { name: string; file: string }[];
  readonly #nowhere: { file: string; source: string }[];
  /** `<file> <name>` of all that the index itself links to an import. */
  readonly #linked: Map<string, string>;
  readonly #imports: Import[] = [];
  readonly #importers = new Map<string, Import[]>();
  /** `@std/assert/equals` and the file that a `deno.json` names for it. */
  readonly #exported = new Map<string, string>();

  constructor(root: string, seed: number, ask: Ask) {
    this.#ask = ask;
    this.#random = createRandom(seed);
    using db = new Database(join(root, ".codemap/index.db"));
    const all = db.query<{ path: string }, []>("SELECT path FROM files").all();
    this.#files = new Set(all.map(({ path }) => path));
    for (const { path } of all) {
      if (path.split("/").at(-1) === "deno.json") this.#readExports(root, path);
    }
    this.#functions = db
      .query<{ name: string; file: string }, []>(
        `SELECT name, file_path AS file FROM symbols
         WHERE kind = 'function' AND parent_name IS NULL AND is_exported = 1
         GROUP BY name HAVING COUNT(*) = 1 ORDER BY file_path, name`,
      )
      .all();
    this.#values = db
      .query<{ name: string; file: string }, []>(
        `SELECT name, file_path AS file FROM symbols
         WHERE kind IN ('const', 'let', 'var', 'type', 'interface', 'enum')
           AND parent_name IS NULL AND is_exported = 1
         GROUP BY name HAVING COUNT(*) = 1 ORDER BY file_path, name`,
      )
      .all();
    this.#nowhere = db
      .query<{ file: string; source: string }, []>(
        `SELECT file_path AS file, source FROM imports
         WHERE resolved_path IS NULL AND source GLOB '.*'`,
      )
      .all();
    const linked = db
      .query<{ name: string; file: string; from: string }, []>(
        `SELECT s.imported_name AS name, i.resolved_path AS file, i.file_path AS "from"
         FROM import_specifiers s JOIN imports i ON i.id = s.import_id
         WHERE i.resolved_path IS NOT NULL
         UNION
         SELECT re_export_imported_name, re_export_resolved_path, file_path
         FROM exports WHERE re_export_resolved_path IS NOT NULL
           AND re_export_imported_name IS NOT NULL`,
      )
      .all();
    this.#linked = new Map(
      linked.map(({ name, file, from }) => [`${file} ${name}`, from]),
    );
    for (const path of this.#files) {
      if (!CODE.test(path) || !existsSync(join(root, path))) continue;
      const text = readFileSync(join(root, path), "utf8");
      this.#texts.set(path, text.replace(NOT_CODE, ""));
    }
    for (const [from, text] of this.#texts) this.#readImports(from, text);
    for (const one of this.#imports) {
      const others = this.#importers.get(one.to);
      if (others === undefined) this.#importers.set(one.to, [one]);
      else others.push(one);
    }
  }

  /** Each with the place that says otherwise. */
  findWrong(): string[] {
    if (this.#texts.size === 0) return [];
    return [
      ...this.#leadsNowhere(),
      ...this.#isUnreached(),
      ...this.#isUnused(),
      ...this.#hasNoCaller(),
      ...this.#hasNoUse(),
      ...this.#hasNoImporter(),
      ...this.#hasNoTest(),
      ...this.#isInNoCycle(),
    ];
  }

  #readExports(root: string, path: string): void {
    let config: { name?: string; exports?: string | Record<string, string> };
    try {
      config = JSON.parse(readFileSync(join(root, path), "utf8"));
    } catch {
      return;
    }
    const { name, exports = {} } = config;
    if (name === undefined) return;
    const entries = typeof exports === "string" ? { ".": exports } : exports;
    for (const [entry, file] of Object.entries(entries)) {
      this.#exported.set(name + entry.slice(1), join(dirname(path), file));
    }
  }

  #fileOf(from: string, source: string): string | undefined {
    if (!source.startsWith(".")) return this.#exported.get(source);
    const named = join(dirname(from), source.split("?")[0]!);
    const stem = named.replace(CODE, "");
    return [
      named,
      ...ENDINGS.map((ending) => named + ending),
      ...ENDINGS.map((ending) => join(named, `index${ending}`)),
      // TypeScript has it import `./a.js` for `a.ts`, but no `./a.mjs`.
      ...(/\.jsx?$/.test(named)
        ? [".ts", ".tsx", ".d.ts"].map((ending) => stem + ending)
        : []),
    ].find((path) => this.#files.has(path));
  }

  #readImports(from: string, text: string): void {
    const add = (source: string, names: string[], isPassedOn: boolean) => {
      const to = this.#fileOf(from, source);
      if (to === undefined || to === from) return;
      this.#imports.push({ from, to, names, isPassedOn });
    };
    for (const [, word, names = "", source] of text.matchAll(IMPORT)) {
      const imported = names
        .split(",")
        .map((name) => name.trim().replace(/^type\s+/, ""))
        .map((name) => name.split(/\s+as\s+/)[0]!)
        .filter(Boolean);
      add(source!, imported, word === "export");
    }
    for (const [, source] of text.matchAll(LOADED)) add(source!, [], false);
  }

  #importersOf = (path: string): Import[] => this.#importers.get(path) ?? [];

  #some<T>(items: readonly T[]): T[] {
    if (items.length <= ASKED) return [...items];
    const picked = Array.from({ length: ASKED }, () =>
      pick(this.#random, items),
    );
    return [...new Set(picked)];
  }

  #rows(recipe: string, param: string): Record<string, unknown>[] {
    const args = ["query", "--json", "--recipe", recipe, "--params", param];
    const rows = this.#ask(...args);
    // The sweep itself reports a recipe that gives an error.
    return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
  }

  #leadsNowhere(): string[] {
    return this.#nowhere.flatMap(({ file, source }) => {
      const there = CODE.test(file) ? this.#fileOf(file, source) : undefined;
      return there === undefined
        ? []
        : [`${file} imports ${source}, which leads nowhere: ${there}`];
    });
  }

  #isUnreached(): string[] {
    const rows = this.#rows("unreached-files", "row_limit=-1");
    const unreached = new Set(rows.map((row) => String(row["file_path"])));
    return [...unreached].flatMap((path) => {
      const found = this.#importersOf(path).find(
        ({ from }) => !unreached.has(from),
      );
      return found === undefined
        ? []
        : [`unreached-files has ${path}, and ${found.from} imports it`];
    });
  }

  #isUnused(): string[] {
    const rows = this.#rows("unimported-exports", "row_limit=-1");
    return rows.flatMap(({ name, file_path, used }) => {
      // The names behind an `export *` are asked about in their own file.
      if (used !== "no" || name === "*") return [];
      const path = String(file_path);
      const found = this.#importersOf(path).find(
        (one) => !one.isPassedOn && one.names.includes(String(name)),
      );
      const from = this.#linked.get(`${path} ${String(name)}`) ?? found?.from;
      return from === undefined || from === path
        ? []
        : [
            `unimported-exports has ${String(name)} of ${path}, and ${from} takes it`,
          ];
    });
  }

  /** Nothing if the answer names something that it can't know. */
  #sureAnswer(target: string): string | undefined {
    const args = ["impact", target, "--direction", "up", "--json"];
    const answer = this.#ask(...args) as Record<string, any>;
    const isSure =
      answer["matches"]?.length === 0 &&
      answer["summary"].terminated_by === "exhausted" &&
      ["note", "warning", "not_checked", "possible_calls"].every(
        (field) => answer[field] === undefined,
      );
    return isSure ? String(answer["answer"]) : undefined;
  }

  #hasNoCaller(): string[] {
    return this.#some(this.#functions).flatMap(({ name, file }) => {
      const answer = this.#sureAnswer(name);
      if (answer === undefined || answer.includes("itself")) return [];
      const plain = name.replaceAll("$", String.raw`\$`);
      const used = new RegExp(
        String.raw`(?<![\w$.#]|function\*?\s)${plain}\s*\(|<${plain}[\s/>]`,
      );
      const places = [
        file,
        ...this.#importersOf(file)
          .filter((one) => !one.isPassedOn && one.names.includes(name))
          .map(({ from }) => from),
      ];
      const found = places.find((path) =>
        used.test(this.#texts.get(path) ?? ""),
      );
      return found === undefined
        ? []
        : [`impact ${name} knows of no caller, and ${found} seems to have one`];
    });
  }

  #hasNoUse(): string[] {
    const taken = this.#values.flatMap(({ name, file }) => {
      const found = this.#importersOf(file).find(
        (one) =>
          !one.isPassedOn &&
          one.names.includes(name) &&
          // Not only in the import.
          this.#texts.get(one.from)!.split(name).length > 2,
      );
      return found === undefined ? [] : [{ name, from: found.from }];
    });
    return this.#some(taken).flatMap(({ name, from }) =>
      this.#sureAnswer(name)?.includes("no use")
        ? [`impact ${name} knows of no use, and ${from} takes it`]
        : [],
    );
  }

  #hasNoImporter(): string[] {
    return this.#some([...this.#importers.keys()]).flatMap((path) => {
      if (this.#sureAnswer(path) === undefined) return [];
      const [found] = this.#importersOf(path);
      return [`impact ${path} knows of no importer, and ${found!.from} is one`];
    });
  }

  #hasNoTest(): string[] {
    return this.#some([...this.#texts.keys()]).flatMap((path) => {
      const args = ["affected", path, "--json", "--with-summary"];
      const { summary } = this.#ask(...args) as Record<string, any>;
      if (summary.tests > 0 || summary.terminated_by !== "exhausted") return [];
      const reached = new Set([path]);
      for (const file of reached) {
        for (const { from } of this.#importersOf(file)) reached.add(from);
      }
      const test = [...reached].find((file) => TEST.test(file));
      return test === undefined
        ? []
        : [`affected ${path} knows of no test, and ${test} leads to it`];
    });
  }

  #isInNoCycle(): string[] {
    const rows = this.#rows("circular-imports", "include_type_only=true");
    const known = new Set(rows.map((row) => String(row["file_path"])));
    const candidates = [...this.#importers.keys()].filter(
      (path) => !known.has(path),
    );
    return this.#some(candidates).flatMap((path) => {
      const reached = new Set(this.#importersOf(path).map(({ from }) => from));
      for (const file of reached) {
        if (file === path) break;
        for (const { from } of this.#importersOf(file)) reached.add(from);
      }
      return reached.has(path)
        ? [`circular-imports doesn't have ${path}, and it leads to itself`]
        : [];
    });
  }
}
