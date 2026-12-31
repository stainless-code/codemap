#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const USAGE = `usage: bun rust/tasks/refute-lists.ts <project>... [--out <folder>] [--before <program>]
       bun rust/tasks/refute-lists.ts --table <folder> [--list <recipe>]
       bun rust/tasks/refute-lists.ts --show <folder> <reason> [--count <number>]

       bun rust/tasks/refute-lists.ts --compare <before> <after> [--count <number>]

Tries to refute each row of the lists of unused code that says "no": it searches
all text files that Git knows for the name, the path, the parts of a template and
what a published package offers. A hit is a suspicion, not a proof.

A project is a folder or a repository on GitHub, which is cloned and deleted
afterwards. Nothing of a project is run, and its own settings of codemap are left
out. With --before, another program is asked about the same files, and its results
go into <folder>-before. --table counts the suspicions of all projects by their pattern, --show
prints rows of one reason with the line that speaks against each. --compare is
for the results of two programs: which rows are gone, and for which of these
nothing speaks, so that a new rule may hide what is really unused.`;

const PROGRAM = resolve(
  process.env["CODEMAP_PROGRAM"] ??
    join(import.meta.dir, "../target/fast/codemap"),
);
const LISTS = [
  "unimported-exports",
  "exported-functions-without-callers",
  "unreached-files",
] as const;
type List = (typeof LISTS)[number];

const MOST_BYTES = 1_000_000;
const CODE = /\.[cm]?[jt]sx?$/;
const ENDING = /(?:\.d)?\.[cm]?[jt]sx?$/;
const BUILD =
  /^(?:dist|build|esm|cjs|es|out|src|types|module|production|development|lib(?:[-_]\w+)?|dist[-_]\w+|commonjs)$/;
/** Nobody reads these as a use, or a tool wrote them from the code. */
const NOT_SEARCHED =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|deno\.lock|Cargo\.lock)$|\.(?:map|snap|tsbuildinfo|svg|lock)$/;
/** Names that many things have, so that a text with one says nothing. */
const ORDINARY_FILE =
  /^(?:index|main|types?|utils?|helpers?|constants?|config|common|shared|client|server|app|api|test|tests|setup|styles?|theme|context|hooks?|store|schema|models?|errors?|logger|data|base|core|lib|mod|page|layout|route|routes|router|plugin|plugins|global|globals|env|init|run|build|dev|start|script|scripts|example|demo|user|users|auth|home|header|footer|button|card|input|form|table|list|item|image|icon|link|nav|menu|modal|dialog|select|label|badge|avatar|tabs|toast|tooltip|sidebar|settings|search|login|profile|post|posts|message|messages|event|events|state|actions?|reducers?|selectors?|middleware|handler|handlers|service|services|repository|controller|module|request|response|options|props|interface|interfaces|enums?|version|package|readme|license|changelog)$/i;

interface Row {
  list: List;
  name?: string;
  file: string;
  why: string;
  kind?: string | undefined;
}

interface Suspicion {
  pattern: string;
  place: string;
  code: string;
}

interface Result {
  project: string;
  commit: string;
  codeFiles: number;
  rows: (Row & { suspicions: Suspicion[] })[];
  /** What the program holds back, and why: `possibly named_in_text src/a.ts:3`. */
  doubted: Record<string, string>;
}

const withoutGit = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

function run(command: string, args: string[], cwd?: string): string {
  const env = { ...withoutGit, GIT_LFS_SKIP_SMUDGE: "1" };
  const options = { cwd, env, encoding: "utf8", maxBuffer: 1 << 30 } as const;
  const { stdout, stderr, status } = spawnSync(command, args, options);
  if (status !== 0) throw new Error(`${command} ${args[0]}: ${stderr}`);
  return stdout;
}

const stemOf = (path: string) => path.replace(ENDING, "");
/** `DevOnly` is `dev-only` in a template and in many file names. */
const kebab = (name: string) =>
  name
    .replaceAll(/([a-z\d])([A-Z])/g, "$1-$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
/** `createLazy`, `dev-only` or `MAX_SIZE`, but not `run` or `Button`. */
const isTelling = (name: string) =>
  name.length > 4 && /[a-z\d][A-Z]|[A-Z]{2}|[_$-]|\d/.test(name);

function kindOfFile(path: string): string {
  const name = basename(path);
  if (/(?:^|\/)(?:changelog|history|releases?)[^/]*\.mdx?$/i.test(path))
    return "changelog";
  if (/\.(?:md|mdx|mdc|rst|adoc|txt)$/i.test(name)) return "docs";
  if (name === "package.json") return "package.json";
  if (/\.jsonc?5?$/.test(name)) return "json";
  if (/\.ya?ml$|\.toml$/.test(name)) return "yaml";
  if (/\.(?:vue|svelte|astro)$/.test(name)) return "component";
  if (/\.(?:html?|hbs|ejs|njk|liquid|pug|tpl|tmpl|mustache|eta)$/.test(name))
    return "template";
  if (/\.(?:css|scss|sass|less)$/.test(name)) return "style";
  if (/\.(?:sh|bash|zsh|ps1|bat|cmd)$|^(?:Dockerfile|Makefile)/.test(name))
    return "script";
  if (CODE.test(name)) {
    if (/\.d\.[cm]?ts$/.test(name)) return "declaration";
    if (/\.config\.[cm]?[jt]s$|rc\.[cm]?[jt]s$/.test(name)) return "config";
    if (
      /(?:^|\/)(?:__tests__|tests?|e2e|specs?)\/|[._](?:test|spec)\./.test(path)
    )
      return "test";
    return "code";
  }
  return "other";
}

/** What stands around a name in a line. */
function contextOf(
  line: string,
  at: number,
  length: number,
  file: string,
): string {
  const before = line.slice(0, at);
  const after = line.slice(at + length);
  const left = before.at(-1) ?? "";
  const right = after[0] ?? "";
  const quoted = /["'`]/.test(left) && left === right;
  const inQuotes =
    quoted || (before.split(/["'`]/).length % 2 === 0 && /["'`]/.test(after));
  const isProse = /\.(?:md|mdx|mdc|rst|adoc|txt)$/i.test(file);
  if (
    /\b(?:import|export)\b[^;]*\{[^}]*$/.test(before) &&
    /\bfrom\b/.test(after)
  )
    return "import";
  if (/\brequire\s*\(/.test(after) && /\{[^}]*$/.test(before)) return "import";
  if (!isProse && /^\s*(?:\/\/|\/?\*|#|<!--)|\s\/\/\s/.test(before))
    return "comment";
  if (isProse && left === "`" && /[`(<]/.test(right)) return "code in prose";
  if (quoted) return "whole string";
  if (/<\/?$/.test(before)) return "tag";
  if (inQuotes) return "in a string";
  if (left === ".") return "member";
  if (right === "(" || /^<[^>]*>\(/.test(after)) return "call";
  if (/^\s*:/.test(after) && /[{,]\s*$|^\s*$/.test(before)) return "key";
  if (isProse) return "prose";
  return "word";
}

/** The parts of `./locales/${name}.ts`, or of `"./parts/" + name`. */
interface Template {
  parts: string[];
  /** A variable can hold several folders: `${slug.join("/")}`. */
  isDeep?: boolean;
  file: string;
  line: number;
  code: string;
}

function templatesIn(text: string, file: string): Template[] {
  const found: Template[] = [];
  const lineAt = (at: number) => text.slice(0, at).split("\n").length;
  const add = (parts: string[], at: number, code: string) =>
    found.push({ parts, file, line: lineAt(at), code });
  for (const match of text.matchAll(/`([^`\n]*\$\{[^`\n]*)`/g)) {
    const parts = match[1]!.split(/\$\{[^}]*\}/);
    const isLoaded = /\b(?:import|require)\(\s*$/.test(
      text.slice(Math.max(0, match.index - 40), match.index),
    );
    if (isLoaded && /^\.{1,2}\//.test(match[1]!))
      found.push({
        parts,
        isDeep: true,
        file,
        line: lineAt(match.index),
        code: match[0],
      });
    else if (parts.some((part) => /[\w-]{4}/.test(part)))
      add(parts, match.index, match[0]);
  }
  for (const match of text.matchAll(/(["'])([\w@./-]{4,})\1\s*\+/g))
    add([match[2]!, ""], match.index, match[0]);
  return found;
}

function fits(parts: readonly string[], text: string): boolean {
  let at = 0;
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      if (!text.startsWith(part)) return false;
      at = part.length;
    } else if (index === parts.length - 1) {
      return text.length >= at + part.length && text.endsWith(part);
    } else {
      const next = text.indexOf(part, at);
      if (next < 0) return false;
      at = next + part.length;
    }
  }
  return true;
}

interface Manifest {
  folder: string;
  name?: string;
  isPrivate: boolean;
  targets: string[];
  hasExports: boolean;
}

function manifestOf(root: string, path: string): Manifest | undefined {
  try {
    const json = JSON.parse(readFileSync(join(root, path), "utf8"));
    const targets: string[] = [];
    const visit = (value: unknown) => {
      if (typeof value === "string") targets.push(value);
      else if (typeof value === "object" && value !== null)
        Object.values(value).forEach(visit);
    };
    for (const field of [
      "exports",
      "main",
      "module",
      "types",
      "typings",
      "bin",
    ])
      visit(json[field]);
    return {
      folder: dirname(path),
      name: json.name,
      isPrivate:
        json.private === true ||
        json.publish === false ||
        json.name === undefined,
      targets,
      hasExports: json.exports !== undefined,
    };
  } catch {
    return undefined;
  }
}

/** `dist/esm/a.d.ts` and `src/a.ts` are the same without what a build adds. */
const withoutBuild = (path: string) => {
  const parts = stemOf(path.replace(/^\.\//, "")).split("/");
  while (parts.length > 1 && BUILD.test(parts[0]!)) parts.shift();
  return parts.join("/");
};

function examine(root: string, project: string, program: string): Result {
  const ask = (...args: string[]) => run(program, args, root);
  ask("--full");
  const doubted: Record<string, string> = {};
  const rows = LISTS.flatMap((list) => {
    const args = ["query", "--json", "--recipe", list, "--params"];
    const found: Record<string, unknown>[] = JSON.parse(
      ask(...args, "row_limit=-1,include_uncertain=true"),
    );
    for (const row of found)
      if (row["used"] !== "no")
        doubted[`${list} ${row["name"] ?? ""} ${row["file_path"]}`] =
          `${row["used"]} ${row["why"]} ${row["seen_at"] ?? ""}`;
    return found
      .filter((row) => row["used"] === "no")
      .map((row): Row => ({
        list,
        ...(list === "unreached-files" ? {} : { name: String(row["name"]) }),
        file: String(row["file_path"]),
        why: String(row["why"]),
        kind: row["kind"] as string | undefined,
      }));
  });
  using db = new Database(join(root, ".codemap/index.db"));
  const all = <T>(sql: string) => db.query<T, []>(sql).all();

  const byName = new Map<string, Row[]>();
  const byKebab = new Map<string, Row[]>();
  const byStem = new Map<string, Row[]>();
  const byEnd = new Map<string, Row[]>();
  const byFile = Map.groupBy(rows, ({ file }) => file);
  const byPlainStem = new Map<string, Row[]>();
  /** By the last two names of each folder around an unreached file. */
  const byFolder = new Map<string, Row[]>();
  const byFolderName = new Map<string, Row[]>();
  const put = (map: Map<string, Row[]>, key: string, row: Row) => {
    const known = map.get(key);
    if (known === undefined) map.set(key, [row]);
    else known.push(row);
  };
  const suspicions = new Map<Row, Map<string, Suspicion>>();
  const accuse = (row: Row, pattern: string, place: string, code: string) => {
    const known = suspicions.get(row) ?? new Map<string, Suspicion>();
    suspicions.set(row, known);
    if (!known.has(pattern))
      known.set(pattern, { pattern, place, code: code.trim().slice(0, 220) });
  };
  for (const row of rows) {
    if (row.name !== undefined && !["*", "default"].includes(row.name)) {
      put(byName, row.name, row);
      if (/^[A-Z][a-z]+[A-Z]/.test(row.name))
        put(byKebab, kebab(row.name), row);
    }
    const parts = stemOf(row.file).split("/");
    const isEntry = existsSync(join(root, dirname(row.file), "package.json"));
    const last =
      parts.at(-1) === "index" && !isEntry ? parts.slice(0, -1) : parts;
    const stem = last.at(-1) ?? "";
    if (parts.at(-1) !== "index") put(byPlainStem, parts.at(-1)!, row);
    if (
      row.list === "unreached-files" &&
      isTelling(stem) &&
      !ORDINARY_FILE.test(stem)
    )
      put(byStem, stem, row);
    if (row.list === "unreached-files")
      for (let end = parts.length - 1; end > 0; end--) {
        put(byFolderName, parts[end - 1]!, row);
        if (end > 1) put(byFolder, parts.slice(end - 2, end).join("/"), row);
      }
    // Every folder has an `index`, so it needs the folder too.
    for (const one of new Set([parts, last]))
      if (one.length > 1) put(byEnd, one.slice(-2).join("/"), row);
  }

  // The index knows what these names mean, and it isn't the row.
  const knownElsewhere = new Set<string>();
  const declaredIn = new Set<string>();
  const seenAt = (file: string, name: string) => `${file}\0${name}`;
  const rowPlaces = new Set(
    rows.flatMap(({ file, name }) => (name ? [seenAt(file, name)] : [])),
  );
  for (const { file, name } of all<{ file: string; name: string }>(
    "SELECT DISTINCT file_path AS file, name FROM symbols",
  ))
    if (byName.has(name)) declaredIn.add(seenAt(file, name));
  for (const one of all<{
    file: string;
    line: number;
    name: string;
    to: string;
    as: string;
  }>(
    `SELECT n.path AS file, r.line_start AS line, r.name, s.file_path AS "to", s.name AS "as"
     FROM "references" r JOIN file_numbers n ON n.id = r.file JOIN bindings b ON b.reference_id = r.id
     JOIN symbols s ON s.id = b.resolved_symbol_id`,
  ))
    if (byName.has(one.name) && !rowPlaces.has(seenAt(one.to, one.as)))
      knownElsewhere.add(`${one.file}:${one.line}\0${one.name}`);
  const manifests: Manifest[] = [];
  const packageFolders = new Map<string, string>();
  const packageAround = (path: string): string => {
    const folder = dirname(path);
    const known = packageFolders.get(folder);
    if (known !== undefined) return known;
    const found =
      folder === "." || existsSync(join(root, folder, "package.json"))
        ? folder
        : packageAround(folder);
    packageFolders.set(folder, found);
    return found;
  };
  const where = (row: Row, path: string) =>
    packageAround(row.file) === packageAround(path)
      ? ""
      : " of another package";
  /** Whether `from "…"` in a line of `path` can mean the file of the row. */
  const canMean = (row: Row, line: string, path: string): boolean => {
    const source = /\b(?:from|import|require\()\s*\\?["'`]([^"'`\\]+)/.exec(
      line,
    )?.[1];
    if (source === undefined) return false;
    const folder = packageAround(row.file);
    const inside =
      folder === "." ? row.file : row.file.slice(folder.length + 1);
    const own = withoutBuild(inside).replace(/\/index$/, "");
    const isOwn = packageAround(path) === folder;
    if (source.startsWith(".")) {
      const to = join(dirname(path), source);
      const from = folder === "." ? to : to.slice(folder.length + 1);
      return isOwn && withoutBuild(from).replace(/\/index$/, "") === own;
    }
    const last = withoutBuild(source.replace(/^[@~#$]+[^/]*\//, "")).replace(
      /\/index$/,
      "",
    );
    if (/^[~#$]|^@\//.test(source))
      return isOwn && (own === last || own.endsWith(`/${last}`));
    const named = manifests.find(
      ({ name }) => name && (source === name || source.startsWith(`${name}/`)),
    );
    if (named?.folder !== folder) return false;
    const rest = source.slice(named.name!.length + 1);
    return rest === "" || own === rest || own.endsWith(`/${rest}`);
  };
  const externals = new Map<string, Set<string>>();
  for (const { file, name } of all<{ file: string; name: string }>(
    `SELECT s.file_path AS file, s.local_name AS name
     FROM import_specifiers s JOIN imports i ON i.id = s.import_id
     WHERE i.source NOT GLOB '.*' AND i.resolved_path IS NULL
       OR i.resolved_path GLOB '*node_modules/*'`,
  )) {
    const known = externals.get(file) ?? new Set<string>();
    externals.set(file, known.add(name));
  }
  const passedOn = new Set(
    all<{ place: string }>(
      `SELECT file_path || ':' || line_start || char(10) || COALESCE(re_export_imported_name, name) AS place
       FROM exports WHERE is_re_export = 1
       UNION SELECT file_path || ':' || line_start || char(10) || name FROM exports`,
    ).map(({ place }) => place.replace("\n", "\0")),
  );
  const importTargets = new Map(
    all<{ file: string; source: string; to: string | null }>(
      `SELECT file_path AS file, source, resolved_path AS "to" FROM imports
       UNION SELECT file_path, re_export_source, re_export_resolved_path FROM exports
         WHERE re_export_source IS NOT NULL
       UNION SELECT file_path, source_text, resolved_path FROM dynamic_imports
         WHERE source_text IS NOT NULL`,
    ).map(({ file, source, to }) => [seenAt(file, source), to]),
  );

  const paths = run(
    "git",
    ["ls-files", "-z", "-co", "--exclude-standard"],
    root,
  )
    .split("\0")
    .filter((path) => path !== "" && !path.startsWith(".codemap/"));
  const templates: Template[] = [];
  const sameName = new Map<string, string[]>();
  for (const path of paths)
    if (["package.json", "jsr.json", "deno.json"].includes(basename(path))) {
      const manifest = manifestOf(root, path);
      if (manifest) manifests.push(manifest);
    }
  for (const path of paths) {
    const known = sameName.get(basename(path));
    if (known === undefined) sameName.set(basename(path), [path]);
    else known.push(path);
    if (NOT_SEARCHED.test(path)) continue;
    const full = join(root, path);
    let text: string;
    try {
      const stat = statSync(full);
      if (!stat.isFile() || stat.size > MOST_BYTES) continue;
      text = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    if (text.slice(0, 4000).includes("\0")) continue;
    const kind = kindOfFile(path);
    if (CODE.test(path) || kind === "component")
      templates.push(...templatesIn(text, path));
    const lines = text.split("\n");
    for (const [index, line] of lines.entries()) {
      const place = `${path}:${index + 1}`;
      if (line.length > 5000 || /\\n.*\\n/.test(line)) continue;
      if (!CODE.test(path) && /\.[cm]?[jt]sx?\b/.test(line))
        for (const match of line.matchAll(
          /\.{1,2}\/[\w@./()[\]-]+\.[cm]?[jt]sx?\b/g,
        ))
          for (const row of byFile.get(join(dirname(path), match[0])) ?? []) {
            const isKey = /^\s*[\w-]+:\s*["']?$/.test(
              line.slice(0, match.index),
            );
            const how = isKey ? "beside a key" : "in a line";
            accuse(
              row,
              `file: by its path from here, ${how} in ${kind}`,
              place,
              line,
            );
          }
      const isTitle =
        /\b(?:describe|it|test|suite|bench)(?:\.\w+)?\s*\(\s*["'`]/.test(line);
      for (const match of line.matchAll(/[A-Za-z_$][\w$]*/g)) {
        const name = match[0];
        for (const row of byName.get(name) ?? []) {
          if (row.file === path || declaredIn.has(seenAt(path, name))) continue;
          if (passedOn.has(`${place}\0${name}`)) continue;
          if (knownElsewhere.has(`${place}\0${name}`)) continue;
          if (externals.get(path)?.has(name)) continue;
          const context = contextOf(line, match.index, name.length, path);
          const isStrong = ["import", "tag"].includes(context);
          if (!isTelling(name) && !isStrong) continue;
          if (context === "import" && !canMean(row, line, path)) continue;
          if (isTitle && context !== "import") continue;
          const far = context === "import" ? "" : where(row, path);
          accuse(row, `name: ${context} in ${kind}${far}`, place, line);
        }
      }
      for (const match of line.matchAll(/<([a-z][a-z\d]*(?:-[a-z\d]+)+)/g))
        for (const row of byKebab.get(match[1]!) ?? [])
          accuse(row, `name: <kebab-case> in ${kind}`, place, line);
      for (const match of line.matchAll(
        /[\w@.$~#()[\]-]+(?:\/[\w@.$()[\]-]+)+/g,
      )) {
        const written = match[0].replace(/[.)\]]+$/, "");
        const target = importTargets.get(seenAt(path, written));
        const token = stemOf(written)
          .split("/")
          .filter((part) => !/^(?:\.{1,2}|[@~#]|~~|@@|)$/.test(part));
        if (token.length < 2) continue;
        if (kind !== "docs" && kind !== "changelog" && target === undefined)
          for (const row of byFolder.get(token.slice(-2).join("/")) ?? []) {
            const context = contextOf(line, match.index, match[0].length, path);
            const isWhole = `/${dirname(row.file)}/`.includes(
              `/${token.join("/")}/`,
            );
            const named = token.join("/");
            const isOwnPlace =
              /"(?:directory|url|homepage|sourceRoot|subfolder|root)"\s*:/.test(
                line,
              ) ||
              `${packageAround(row.file)}/`.endsWith(`${named}/`) ||
              packageAround(row.file).includes(`${named}/`) ||
              /(?:^|\/)[\w.-]*tsconfig[\w.-]*\.json$|(?:^|\/)package\.json$/.test(
                path,
              );
            if (
              isWhole &&
              !isOwnPlace &&
              where(row, path) === "" &&
              context !== "comment"
            )
              accuse(row, `folder: ${context} in ${kind}`, place, line);
          }
        for (const row of byEnd.get(token.slice(-2).join("/")) ?? []) {
          if (row.file === path || (target && target !== row.file)) continue;
          const own = stemOf(row.file).split("/");
          const known =
            own.at(-1) === "index" && token.at(-1) !== "index"
              ? own.slice(0, -1)
              : own;
          let same = 0;
          while (
            same < Math.min(token.length, known.length) &&
            token.at(-1 - same) === known.at(-1 - same)
          )
            same++;
          if (token.at(-1) === "index" && same < 3) continue;
          const rest = token.slice(0, token.length - same);
          if (rest.length > 0 && !rest.every((part) => BUILD.test(part))) {
            const isPackage = manifests.some(
              ({ name }) => name && written.startsWith(`${name}/`),
            );
            if (!isPackage && !/^[@~#$]/.test(written)) continue;
          }
          const context = contextOf(line, match.index, match[0].length, path);
          const around = line.slice(0, match.index);
          const call = /([\w$.]+)\s*\([^()]*$/
            .exec(around)?.[1]
            ?.split(".")
            .at(-1);
          const how =
            context === "comment" || kind === "docs" || kind === "changelog"
              ? context
              : target === row.file
                ? "an import that the index has"
                : call && CODE.test(path)
                  ? `${/^(?:join|resolve)$/.test(call) ? "join or resolve" : "a call"}`
                  : context;
          const isListed =
            /(?:^|\/)[\w.-]*tsconfig[\w.-]*\.json$/.test(path) ||
            (kind === "package.json" && context === "whole string");
          const what = isListed ? "a tsconfig or exports" : how;
          accuse(
            row,
            `path: ${what} in ${kind}${where(row, path)}`,
            place,
            line,
          );
        }
      }
      if (CODE.test(path))
        for (const match of line.matchAll(
          /\b\w*(?:[rR]esolve|join|[pP]ath|URL)\w*\([^()]*["'`](?:\.\/)?([\w.-]+)["'`]\s*[),]/g,
        ))
          for (const row of [
            ...(byPlainStem.get(stemOf(match[1]!)) ?? []),
            ...(byFolderName.get(match[1]!) ?? []),
          ])
            if (row.file !== path && where(row, path) === "") {
              const isFolder = stemOf(basename(row.file)) !== stemOf(match[1]!);
              const what = isFolder ? "folder: join" : "path: join";
              accuse(row, `${what} with its name in ${kind}`, place, line);
            }
      for (const match of line.matchAll(/[A-Za-z_$][\w$]*(?:[-.][\w$]+)*/g)) {
        const word = match[0].replace(ENDING, "");
        for (const row of byStem.get(word) ?? []) {
          if (row.file === path || declaredIn.has(seenAt(path, word))) continue;
          const context = contextOf(line, match.index, match[0].length, path);
          if (
            ["member", "key", "call", "word"].includes(context) &&
            !word.includes("-")
          )
            continue;
          if (context === "in a string" && match[0] === word) continue;
          const isImport = /\b(?:from|import|require)\b/.test(line);
          if (isImport && CODE.test(path)) continue;
          accuse(
            row,
            `file name: ${context} in ${kind}${where(row, path)}`,
            place,
            line,
          );
        }
      }
    }
  }

  for (const { parts, isDeep, file, line, code } of templates) {
    if (isDeep) {
      const [start, ...others] = parts;
      const slash = start!.lastIndexOf("/") + 1;
      const folder = join(dirname(file), start!.slice(0, slash)).replace(
        /\/$/,
        "",
      );
      const fixed = [start!.slice(slash), ...others];
      for (const row of rows) {
        const inside =
          folder === "." ? row.file : row.file.slice(folder.length + 1);
        if (
          row.file === file ||
          (folder !== "." && !row.file.startsWith(`${folder}/`))
        )
          continue;
        const isMeant = fits(fixed, inside) || fits(fixed, stemOf(inside));
        if (isMeant)
          accuse(
            row,
            "path: import() with a variable",
            `${file}:${line}`,
            code,
          );
      }
      continue;
    }
    const size = parts.join("").replaceAll(/[^\w]/g, "").length;
    const kind = kindOfFile(file);
    if (!parts.some((part) => part.includes("/")) && size >= 5) {
      for (const [name, found] of byName)
        if (isTelling(name) && fits(parts, name) && !parts.includes(name))
          for (const row of found)
            if (row.file !== file)
              accuse(
                row,
                `name: template in ${kind}${where(row, file)}`,
                `${file}:${line}`,
                code,
              );
    }
    // `/charts/${id}` is a page.
    if (
      !parts[0]!.startsWith("/") &&
      parts.some((part) => /[\w-]\/|\/[\w-]/.test(part))
    ) {
      const start = parts[0]!.replace(/^(?:\.{1,2}\/|[@~#]\/|\/)+/, "");
      const fixed = [start, ...parts.slice(1)];
      if (/\s|:/.test(fixed.join("")) || !/\w{3}/.test(fixed.join("")))
        continue;
      const escaped = fixed.map((part) =>
        part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`),
      );
      // A variable is one name, and the text has a folder or the name itself.
      const wanted = new RegExp(
        `(?:^|/)${escaped.join("[^/]+").replace(/^\[\^\/\]\+\//, "")}$`,
      );
      const isShort = !wanted.source.slice(6).includes("/");
      for (const row of rows) {
        if (row.file === file || isShort || where(row, file)) continue;
        if (wanted.test(row.file) || wanted.test(stemOf(row.file)))
          accuse(row, `path: template in ${kind}`, `${file}:${line}`, code);
      }
    }
  }

  const exported = new Map<
    string,
    { name: string; from: string | null; as: string | null }[]
  >();
  for (const one of all<{
    file: string;
    name: string;
    from: string | null;
    as: string | null;
  }>(
    `SELECT file_path AS file, name, re_export_resolved_path AS "from",
       re_export_imported_name AS "as" FROM exports`,
  )) {
    const known = exported.get(one.file);
    if (known === undefined) exported.set(one.file, [one]);
    else known.push(one);
  }
  // Codemap also counts the packages of a private workspace.
  const isPrivate = new Map(
    all<{ path: string; is: number }>(
      `SELECT declared_in AS path, is_private AS "is" FROM package_entries WHERE kind = 'package'`,
    ).map(({ path, is }) => [dirname(path), is === 1]),
  );
  for (const manifest of manifests)
    manifest.isPrivate ||= isPrivate.get(manifest.folder) ?? false;
  manifests.sort((a, b) => b.folder.length - a.folder.length);
  const isIn = (folder: string, file: string) =>
    folder === "." || file.startsWith(`${folder}/`);
  const packageOf = (file: string) =>
    manifests.find(({ folder }) => isIn(folder, file));
  const files = new Set(
    all<{ path: string }>("SELECT path FROM files").map(({ path }) => path),
  );
  const offers = new Map<string, string>();
  for (const manifest of manifests.filter(({ isPrivate }) => !isPrivate)) {
    const wanted = new Set(manifest.targets.map(withoutBuild));
    const stars = [...wanted].filter((path) => path.includes("*"));
    const entries = [...files].filter((file) => {
      if (!CODE.test(file) || packageOf(file)?.folder !== manifest.folder)
        return false;
      const inside =
        manifest.folder === "." ? file : file.slice(manifest.folder.length + 1);
      const plain = withoutBuild(inside);
      return (
        wanted.has(plain) ||
        wanted.has(plain.replace(/\/index$/, "")) ||
        stars.some((star) => fits(star.split("*"), plain))
      );
    });
    const visit = (
      file: string,
      name: string | undefined,
      entry: string,
      depth: number,
    ) => {
      for (const one of exported.get(file) ?? []) {
        if (name !== undefined && one.name !== name && one.name !== "*")
          continue;
        const key = seenAt(file, one.name);
        if (one.name !== "*" && offers.has(key)) continue;
        if (one.name !== "*") offers.set(key, entry);
        if (one.from && depth < 12)
          visit(
            one.from,
            one.name === "*" ? name : (one.as ?? one.name),
            entry,
            depth + 1,
          );
      }
    };
    // A bundler, Bazel or ng-packagr has made the build out of something else.
    const isGuess = entries.length === 0;
    if (isGuess)
      entries.push(
        ...[...files].filter((file) => {
          const inside =
            manifest.folder === "."
              ? file
              : file.slice(manifest.folder.length + 1);
          return (
            packageOf(file)?.folder === manifest.folder &&
            /^(?:src\/)?(?:index|main|mod|public[-_]api)\.[cm]?[jt]sx?$/.test(
              inside,
            )
          );
        }),
      );
    for (const entry of entries) {
      const by = `${manifest.name} by ${entry}${isGuess ? ", as it seems" : ""}`;
      offers.set(seenAt(entry, ""), by);
      visit(entry, undefined, by, 0);
    }
  }
  const inFolder = Map.groupBy(
    rows.filter(({ list }) => list === "unreached-files"),
    ({ file }) => dirname(file),
  );
  for (const [folder, listed] of inFolder) {
    const isBeside = (path: string) =>
      CODE.test(path) && dirname(path) === folder;
    const count = [...files].filter(isBeside).length;
    if (listed.length >= 3 && listed.length >= count * 0.7)
      for (const row of listed)
        accuse(
          row,
          "folder: all of it is in the list",
          folder,
          `${listed.length} of ${count} files`,
        );
  }
  for (const row of rows) {
    const offered = offers.get(seenAt(row.file, row.name ?? ""));
    if (offered)
      accuse(
        row,
        offered.endsWith("seems")
          ? "package: a published one offers it, as it seems"
          : "package: a published one offers it",
        row.file,
        offered,
      );
    const manifest = packageOf(row.file);
    if (!offered && manifest && !manifest.isPrivate && !manifest.hasExports)
      accuse(
        row,
        "package: published without exports",
        row.file,
        String(manifest.name),
      );
    if (row.list !== "unreached-files") continue;
    const twins = sameName.get(basename(row.file)) ?? [];
    const beside = twins.filter((path) =>
      existsSync(join(root, dirname(path), "package.json")),
    );
    if (beside.length > 2 && beside.includes(row.file))
      accuse(
        row,
        "file: one in each package",
        row.file,
        `${beside.length} of them`,
      );
    else if (
      twins.length > 4 &&
      !ORDINARY_FILE.test(stemOf(basename(row.file)))
    )
      accuse(
        row,
        "file: the same name in many folders",
        row.file,
        `${twins.length} of them`,
      );
  }
  return {
    project,
    doubted,
    commit: run("git", ["rev-parse", "--short=12", "HEAD"], root).trim(),
    codeFiles: [...files].filter((file) => CODE.test(file)).length,
    rows: rows.map((row) => ({
      ...row,
      suspicions: [...(suspicions.get(row)?.values() ?? [])],
    })),
  };
}

/** One result for each program. */
function fetchAndExamine(project: string, programs: string[]): Result[] {
  const folder = mkdtempSync(join(tmpdir(), "codemap-refute-"));
  const root = join(folder, "project");
  try {
    if (existsSync(project)) {
      const flags = process.platform === "darwin" ? "-cR" : "-R";
      run("cp", [flags, resolve(project), root]);
      run("git", ["status"], root);
    } else {
      const url = `https://github.com/${project}`;
      run("git", ["clone", "-q", "--depth", "1", url, root]);
    }
    return programs.map((program) => {
      for (const name of [".codemap", ".agents"])
        rmSync(join(root, name), { recursive: true, force: true });
      return examine(root, project, program);
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * What may speak against a row, the strongest first. A row counts only for the
 * first one that it has. The others are no sign of a use: prose, comments, a
 * member of something else, or an import that the index knows.
 */
const REASONS: readonly (readonly [reason: string, patterns: RegExp])[] = [
  ["a published package offers it", /^package: a published one offers it$/],
  [
    "a published package offers it, but nobody knows its entry",
    /^package: a published one offers it, as/,
  ],
  ["import() has a path with a variable that fits", /^path: import\(\) with/],
  [
    "a document or a config names it by its path from there",
    /^file: by its path from here, (?:beside a key in|in a line in (?:config|json|yaml|script|other))/,
  ],
  [
    "code in a text or a component imports it",
    /^name: import in (?:code|component|test|declaration|config|template)/,
  ],
  [
    "code joins a folder with the file",
    /^path: (?:join or resolve|join with its name) in (?:code|config|component)/,
  ],
  [
    "a call gets the path of the file",
    /^path: a call in (?:code|config|component)/,
  ],
  [
    "a config or a script names the file",
    /^path: (?:whole string|in a string|word|key) in (?:config|json|package\.json|yaml|script)$/,
  ],
  [
    "code has the path of the file in a text",
    /^path: (?:whole string|in a string) in (?:code|component|template)$/,
  ],
  [
    "code puts the path of the file together",
    /^path: template in (?:code|config|component)/,
  ],
  [
    "code or a config names the folder of the file",
    /^folder: (?!all).* in (?:code|config|json|package\.json|yaml|script|component)$/,
  ],
  ["all files of the folder are in the list", /^folder: all/],
  ["each package has a file with this name", /^file: one in each package/],
  [
    "code or a config has the name as a text",
    /^name: whole string in (?:code|config|component|json|package\.json|yaml|template)$/,
  ],
  [
    "code or a config of another package has the name as a text",
    /^name: whole string in (?:code|config|component|json|package\.json|yaml|template) of/,
  ],
  [
    "code puts the name together",
    /^name: template in (?:code|config|component)/,
  ],
  [
    "a component or a template has it as a tag or a call",
    /^name: (?:tag|<kebab-case>|call) in (?:component|template|declaration)/,
  ],
  [
    "code or a config has the name of the file",
    /^file name: (?:whole string|in a string|word) in (?:code|config|component|json|package\.json|yaml|script|template)$/,
  ],
  [
    "code of another package has the name of the file as a text",
    /^file name: whole string in (?:code|config) of/,
  ],
  ["docs show an import of it", /^name: import in docs/],
  [
    "code calls it or has it as a tag",
    /^name: (?:call|tag) in (?:code|config)$/,
  ],
  ["a test names the file by its path", /^path: (?!a tsconfig).* in test$/],
  [
    "a test has the name as a text or calls it",
    /^name: (?:whole string|template|call|tag) in test$/,
  ],
  [
    "docs name it in code",
    /^name: (?:call|tag|code in prose|whole string) in docs/,
  ],
  ["the package is published without exports", /^package: published without/],
];
const NOTHING = "nothing, or only comments and prose";

const reasonFor = (row: { suspicions: Suspicion[] }) =>
  REASONS.find(([, patterns]) =>
    row.suspicions.some(({ pattern }) => patterns.test(pattern)),
  );

const readResults = (folder: string): Result[] =>
  readdirSync(folder)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(folder, name), "utf8")));

function table(folder: string, list: string | undefined): void {
  const results = readResults(folder);
  for (const one of LISTS.filter((one) => list === undefined || one === list)) {
    const groups = new Map<string, { rows: number; projects: Set<string> }>();
    let rows = 0;
    for (const { project, rows: found } of results)
      for (const row of found.filter((row) => row.list === one)) {
        rows++;
        const reason = reasonFor(row)?.[0] ?? NOTHING;
        const group = groups.get(reason) ?? { rows: 0, projects: new Set() };
        group.rows++;
        groups.set(reason, group);
        group.projects.add(project);
      }
    console.log(`\n${one}: ${rows} rows in ${results.length} projects`);
    console.log("  rows  projects  what speaks against them first");
    for (const [reason, { rows, projects }] of [...groups].toSorted(
      (a, b) => b[1].rows - a[1].rows,
    ))
      console.log(
        `${String(rows).padStart(6)} ${String(projects.size).padStart(9)}  ${reason}`,
      );
  }
}

/** Takes turns between the projects, so that one of them doesn't fill the page. */
function show(
  folder: string,
  reason: string,
  count: number,
  list: string | undefined,
): void {
  const queues = readResults(folder).map(({ project, rows }) =>
    rows
      .filter((row) => list === undefined || row.list === list)
      .filter((row) => (reasonFor(row)?.[0] ?? NOTHING).includes(reason))
      .map((row) => ({ project, row })),
  );
  for (
    let shown = 0;
    shown < count && queues.some((queue) => queue.length > 0);
  )
    for (const queue of queues) {
      // From the middle, because rows of one folder stand side by side.
      const next = queue.splice(Math.floor(queue.length / 2), 1)[0];
      if (next === undefined || shown >= count) continue;
      shown++;
      const { project, row } = next;
      const patterns = reasonFor(row)?.[1];
      const one = row.suspicions.find(({ pattern }) => patterns?.test(pattern));
      console.log(
        `${project} | ${row.list} | ${row.name ?? ""} ${row.file} (${row.why})`,
      );
      if (one) console.log(`    ${one.place}: ${one.code}`);
    }
}

/** Only projects that both have at the same commit. */
function compare(before: string, after: string, count: number): void {
  const now = new Map(readResults(after).map((one) => [one.project, one]));
  const key = ({ list, name, file }: Row) => `${list}\0${name}\0${file}`;
  const hidden: string[] = [];
  /** By the line that the second program gives as its reason. */
  const reasons = new Map<string, string[]>();
  const total = { before: 0, after: 0, spoken: 0, projects: 0, added: 0 };
  console.log(
    "before  after  gone against a sign of use  gone without one  new",
  );
  for (const old of readResults(before)) {
    const found = now.get(old.project);
    if (found === undefined || found.commit !== old.commit) continue;
    const known = new Set(found.rows.map(key));
    const were = new Set(old.rows.map(key));
    const gone = old.rows.filter((row) => !known.has(key(row)));
    for (const row of gone) {
      const { list, name, file } = row;
      const doubt = found.doubted[`${list} ${name ?? ""} ${file}`] ?? "in use";
      const reason = `${old.project} | ${list} | ${doubt}`;
      const sign = reasonFor(row) === undefined ? " (no sign of use)" : "";
      reasons.set(reason, [
        ...(reasons.get(reason) ?? []),
        `${name ?? ""} ${file}${sign}`,
      ]);
    }
    const silent = gone.filter((row) => reasonFor(row) === undefined);
    const added = found.rows.filter((row) => !were.has(key(row))).length;
    total.projects++;
    total.before += old.rows.length;
    total.after += found.rows.length;
    total.spoken += gone.length - silent.length;
    total.added += added;
    for (const { list, name, file, why } of silent)
      hidden.push(`${old.project} | ${list} | ${name ?? ""} ${file} (${why})`);
    if (gone.length + added > 0)
      console.log(
        [
          old.rows.length,
          found.rows.length,
          gone.length - silent.length,
          silent.length,
          added,
        ]
          .map((amount) => String(amount).padStart(6))
          .join(" "),
        ` ${old.project}`,
      );
  }
  console.log(
    `\n${total.projects} projects: ${total.before} rows before, ${total.after} after. Gone: ${total.spoken} with a sign of use, ${hidden.length} without. New: ${total.added}.`,
  );
  console.log("\nLines that hold back the most rows, to be read:");
  const byRows = [...reasons].toSorted((a, b) => b[1].length - a[1].length);
  for (const [reason, held] of byRows.slice(0, count)) {
    console.log(`${String(held.length).padStart(6)}  ${reason}`);
    console.log(
      `          such as ${held[Math.floor(held.length / 2)]!.trim()}`,
    );
  }
  const step = Math.max(1, Math.floor(hidden.length / count));
  console.log("\nGone without a sign of use, to be read:");
  for (const [index, line] of hidden.entries())
    if (index % step === 0) console.log(`  ${line}`);
}

const args = process.argv.slice(2);
const take = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const list = take("--list");
const count = Number(take("--count") ?? 10);
const before = take("--before");
const out = resolve(take("--out") ?? join(tmpdir(), "codemap-refute"));
if (args[0] === "--table" && args[1]) table(args[1], list);
else if (args[0] === "--compare" && args[1] && args[2])
  compare(args[1], args[2], count);
else if (args[0] === "--show" && args[1] && args[2])
  show(args[1], args[2], count, list);
else if (args.length === 0 || args[0]!.startsWith("-")) {
  console.error(USAGE);
  process.exit(2);
} else {
  const folders = before === undefined ? [out] : [out, `${out}-before`];
  for (const folder of folders) mkdirSync(folder, { recursive: true });
  const programs =
    before === undefined ? [PROGRAM] : [PROGRAM, resolve(before)];
  for (const project of args) {
    const start = performance.now();
    try {
      const name = `${project.replaceAll(/[^\w.-]+/g, "_").slice(-80)}.json`;
      const amounts: number[] = [];
      for (const [at, result] of fetchAndExamine(project, programs).entries()) {
        writeFileSync(
          join(folders[at]!, name),
          JSON.stringify(result, null, 1),
        );
        amounts.push(result.rows.length);
      }
      const took = ((performance.now() - start) / 1000).toFixed(0);
      const was = amounts[1] === undefined ? "" : `, ${amounts[1]} before`;
      console.log(`${project}: ${amounts[0]} rows${was}, ${took} s`);
    } catch (error) {
      console.log(`${project}: ${String(error).slice(0, 300)}`);
    }
  }
}
