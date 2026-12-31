import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

import ts from "typescript";

const [project, folder, seed, count, indexEvery = "1"] = process.argv.slice(2);
if (!project || !folder || !seed || !count) {
  console.error(
    `Usage: bun tasks/moves.ts <project> <own folder> <seed> <count> [<compare the index every n moves>]

Moves random files and folders in a copy of a Git project, and back again. After
each move, TypeScript has to find the same file behind every import, and may have
no error that the answer doesn't name. The index has to be the same as a new one.
Exit code 1 if something is wrong.`,
  );
  process.exit(2);
}

const PROGRAM =
  process.env.CODEMAP_PROGRAM ??
  resolve(import.meta.dirname, "../target/fast/codemap");
const COMPARE = resolve(import.meta.dirname, "compare.ts");
mkdirSync(folder, { recursive: true });
const root = join(realpathSync(folder), basename(project));
const CODE = /\.(?:[cm]?[jt]sx?)$/;
const WITH_SCRIPTS = /\.(?:vue|svelte)$/;

interface Place {
  file_path: string;
  line_start: number;
}
interface Answer {
  applied?: boolean;
  error?: string;
  moved: { from: string; to: string }[];
  changed: (Place & { before: string; after: string })[];
  left_alone: (Place & { text: string; reason: string })[];
  conflicts: unknown[];
}
interface Import {
  line: number;
  name: string;
  target: string | undefined;
}

let state = Number(seed);
function random(below: number): number {
  state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
  return Math.floor((state / 2 ** 32) * below);
}
const pick = <T>(list: readonly T[]): T => list[random(list.length)]!;

function git(...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 2 ** 28,
  });
}

if (!existsSync(root)) {
  mkdirSync(dirname(root), { recursive: true });
  const clone =
    process.platform === "darwin" ? ["-cR"] : ["-R", "--reflink=auto"];
  execFileSync("cp", [...clone, resolve(project), root]);
  execFileSync(PROGRAM, ["--full"], { cwd: root, stdio: "ignore" });
}
const outside = (): string =>
  git("status", "--porcelain", "--", ".", ":!.codemap");
const atFirst = outside();

const below = (path: string): string => relative(root, path);
const isOwn = (path: string): boolean =>
  !path.startsWith("..") && !path.includes("node_modules/");

const optionsOf = new Map<string, ts.CompilerOptions>();
function compilerOptions(file: string): ts.CompilerOptions {
  const config = ts.findConfigFile(dirname(file), ts.sys.fileExists);
  const known = optionsOf.get(config ?? "");
  if (known) return known;
  const read = config && ts.readConfigFile(config, ts.sys.readFile).config;
  const parsed = ts.parseJsonConfigFileContent(
    { ...read, files: [], include: [], references: undefined },
    ts.sys,
    config ? dirname(config) : root,
    {},
    config,
  );
  const options = {
    ...parsed.options,
    allowJs: true,
    noEmit: true,
    skipLibCheck: true,
    incremental: false,
    composite: false,
    noCheck: false,
    importHelpers: false,
    rootDir: undefined,
  };
  optionsOf.set(config ?? "", options);
  return options;
}

/** The scripts of a Vue or Svelte file at their places, and nothing else. */
function onlyScripts(text: string): string {
  const blank = (part: string): string => part.replace(/[^\n]/g, " ");
  let done = 0;
  let scripts = "";
  for (const script of text.matchAll(
    /(<script\b[^>]*>)([\s\S]*?)<\/script>/g,
  )) {
    const start = script.index + script[1]!.length;
    scripts += blank(text.slice(done, start)) + script[2];
    done = start + script[2]!.length;
  }
  return scripts + blank(text.slice(done));
}

const parsed = new Map<
  string,
  { changed: number; names: { line: number; name: string }[] }
>();
function namesIn(file: string): { line: number; name: string }[] {
  const path = join(root, file);
  const changed = statSync(path).mtimeMs;
  const known = parsed.get(file);
  if (known?.changed === changed) return known.names;
  const whole = readFileSync(path, "utf8");
  const text = WITH_SCRIPTS.test(file) ? onlyScripts(whole) : whole;
  const names = ts
    .preProcessFile(text, true, true)
    .importedFiles.map(({ fileName, pos }) => ({
      name: fileName,
      line: text.slice(0, pos).split("\n").length,
    }));
  parsed.set(file, { changed, names });
  return names;
}

/** What TypeScript finds behind every import of the project. */
function importsNow(): Map<string, Import[]> {
  const caches = new Map<ts.CompilerOptions, ts.ModuleResolutionCache>();
  const files = git(
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  )
    .split("\0")
    .filter(
      (file) =>
        (CODE.test(file) || WITH_SCRIPTS.test(file)) &&
        existsSync(join(root, file)),
    );
  return new Map(
    files.map((file) => {
      const path = join(root, file);
      const options = compilerOptions(path);
      const cache =
        caches.get(options) ??
        ts.createModuleResolutionCache(root, (name) => name, options);
      caches.set(options, cache);
      const imports = namesIn(file).map(({ line, name }) => {
        const found = ts.resolveModuleName(name, path, options, ts.sys, cache)
          .resolvedModule?.resolvedFileName;
        const plain = name.replace(/[?#].*$/, "");
        const asset = plain.startsWith(".")
          ? resolve(dirname(path), plain)
          : undefined;
        const target =
          found ??
          (asset && existsSync(asset) && statSync(asset).isFile()
            ? asset
            : undefined);
        return { line, name, target: target && below(target) };
      });
      return [file, imports];
    }),
  );
}

interface Sources extends Map<
  string,
  { changed: number; file: ts.SourceFile }
> {}
/** What a file looks like depends on the settings. */
const sourcesOf = new Map<ts.CompilerOptions, Sources>();
const lastPrograms = new Map<ts.CompilerOptions, ts.Program>();

/**
 * The errors in these files, as `line code text`. Before and after a move with the
 * same settings, so that only an import can make a new one.
 */
function errorsIn(
  files: ReadonlyMap<string, ts.CompilerOptions>,
): Map<string, string[]> {
  const groups = new Map<ts.CompilerOptions, string[]>();
  for (const [file, options] of files) {
    groups.set(options, [...(groups.get(options) ?? []), file]);
  }
  return new Map(
    [...groups].flatMap(([options, group]) => [...errorsWith(options, group)]),
  );
}

const mixed = new Map<ts.CompilerOptions, Map<unknown, ts.CompilerOptions>>();
/** The same settings, with the aliases that `file` has. */
function withPaths(
  options: ts.CompilerOptions,
  file: string,
): ts.CompilerOptions {
  const { baseUrl, configFilePath, paths, pathsBasePath } = compilerOptions(
    join(root, file),
  );
  const known = mixed.get(options) ?? new Map<unknown, ts.CompilerOptions>();
  mixed.set(options, known);
  const both = known.get(configFilePath) ?? {
    ...options,
    baseUrl,
    configFilePath,
    paths,
    pathsBasePath,
  };
  known.set(configFilePath, both);
  return both;
}

function errorsWith(
  options: ts.CompilerOptions,
  files: readonly string[],
): Map<string, string[]> {
  const paths = files
    .filter((file) => CODE.test(file))
    .map((file) => join(root, file));
  if (paths.length === 0) return new Map();
  const sources: Sources = sourcesOf.get(options) ?? new Map();
  sourcesOf.set(options, sources);
  const host = ts.createCompilerHost(options);
  const read = host.getSourceFile.bind(host);
  host.getSourceFile = (path, ...more) => {
    const changed = ts.sys.getModifiedTime!(path)?.getTime() ?? 0;
    const known = sources.get(path);
    if (known?.changed === changed) return known.file;
    const file = read(path, ...more);
    if (file) sources.set(path, { changed, file });
    return file;
  };
  const program = ts.createProgram(
    paths,
    options,
    host,
    lastPrograms.get(options),
  );
  lastPrograms.set(options, program);
  return new Map(
    paths.map((path) => {
      const file = program.getSourceFile(path);
      const errors = file
        ? [
            ...program.getSyntacticDiagnostics(file),
            ...program.getSemanticDiagnostics(file),
          ]
        : [];
      const lines = errors.map(({ start = 0, code, messageText }) => {
        const { line } = ts.getLineAndCharacterOfPosition(file!, start);
        const text = ts.flattenDiagnosticMessageText(messageText, " ");
        return `${line + 1} TS${code} ${text}`;
      });
      return [below(path), lines];
    }),
  );
}

function move(from: string, to: string): Answer {
  const { stdout, stderr } = spawnSync(
    PROGRAM,
    ["move", from, to, "--yes", "--json"],
    { cwd: root, encoding: "utf8", maxBuffer: 2 ** 28 },
  );
  try {
    return JSON.parse(stdout) as Answer;
  } catch {
    throw new Error(`codemap move ${from} ${to}\n${stdout}${stderr}`);
  }
}

/** Corrects the paths that the answer names in a tsconfig, and says how to undo it. */
function correctSettings(
  { left_alone }: Answer,
  oldPlaceOf: (file: string) => string,
  placeOf: (path: string) => string,
): () => void {
  const before = new Map<string, string>();
  for (const { file_path, line_start, text, reason } of left_alone) {
    if (
      !/tsconfig[^/]*\.json$/.test(file_path) ||
      !/^it (?:names|leads to) /.test(reason)
    )
      continue;
    const path = join(root, file_path);
    const now = readFileSync(path, "utf8");
    if (!before.has(file_path)) before.set(file_path, now);
    const place = placeOf(join(dirname(oldPlaceOf(file_path)), text));
    const name = relative(dirname(file_path), place);
    const lines = now.split("\n");
    lines[line_start - 1] = lines[line_start - 1]!.replace(
      text,
      name.startsWith(".") ? name : `./${name}`,
    );
    writeFileSync(path, lines.join("\n"));
  }
  const forget = (): void => {
    if (before.size === 0) return;
    optionsOf.clear();
    mixed.clear();
  };
  forget();
  return () => {
    for (const [file, text] of before) writeFileSync(join(root, file), text);
    forget();
  };
}

function randomMove(files: readonly string[]): [string, string] {
  const file = pick(files);
  const parts = file.split("/");
  const name = parts.at(-1)!;
  const [stem, ...endings] = name.split(".");
  const ending = `.${endings.join(".")}`;
  const elsewhere = dirname(pick(files));
  const fresh = `moved${random(1000)}`;
  const kind = random(10);
  if (kind < 3 && parts.length > 2) {
    const depth = 1 + random(parts.length - 1);
    const from = parts.slice(0, depth).join("/");
    const parent = random(2) === 0 ? dirname(from) : elsewhere;
    return [from, join(parent, `${fresh}-folder`)];
  }
  if (kind === 3)
    return [file, join(dirname(file), stem!.toUpperCase() + ending)];
  if (kind === 4) return [file, join(dirname(file), stem!, `index${ending}`)];
  if (kind === 5) return [file, join(dirname(file), `${fresh}${ending}`)];
  if (kind === 6) return [file, join(dirname(file), fresh, name)];
  if (kind === 7) return [file, join(elsewhere, fresh, name)];
  return [file, join(elsewhere, `${stem}-${fresh}${ending}`)];
}

let faults = 0;
function fault(what: string, lines: readonly string[]): void {
  faults++;
  console.log(`WRONG ${what}`);
  for (const line of lines.slice(0, 12)) console.log(`  ${line}`);
  if (lines.length > 12) console.log(`  … ${lines.length - 12} more`);
}

function checkIndex(what: string): void {
  const updated = join(root, ".codemap/index.db");
  const kept = join(resolve(folder), "updated.db");
  execFileSync(PROGRAM, ["query", "SELECT count(*) FROM files"], {
    cwd: root,
    stdio: "ignore",
  });
  for (const end of ["", "-wal", "-shm"]) {
    if (existsSync(updated + end)) renameSync(updated + end, kept + end);
  }
  execFileSync(PROGRAM, ["--full"], { cwd: root, stdio: "ignore" });
  const { status, stdout } = spawnSync(
    process.execPath,
    [COMPARE, updated, kept],
    { encoding: "utf8", maxBuffer: 2 ** 28 },
  );
  // Its key has the number of the element around, which an update changes.
  const wrong = stdout
    .split("\n")
    .filter(
      (line) => / differ /.test(line) && !/^\s*jsx_attributes:/.test(line),
    );
  if (status !== 0 && wrong.length > 0) {
    fault(`the index after ${what}`, stdout.split("\n"));
  }
}

/** Without an install, only the settings of the old place may find them. */
const ownPackages = new Set(
  git("ls-files", "-z", "--", "package.json", "**/package.json")
    .split("\0")
    .filter(Boolean)
    .map((file) => {
      try {
        return String(JSON.parse(readFileSync(join(root, file), "utf8")).name);
      } catch {
        return "";
      }
    }),
);
const isOwnPackage = (name: string): boolean =>
  ownPackages.has(
    name
      .split("/")
      .slice(0, name.startsWith("@") ? 2 : 1)
      .join("/"),
  );

/** Imports that led somewhere before, and lead somewhere else now. */
function lostImports(
  after: Map<string, Import[]>,
  placeOf: (file: string) => string,
  named: Set<string>,
): string[] {
  // Git still has the old spelling of a name that only changed its case.
  const inAnyCase = new Map(
    [...after].map(([file, imports]) => [file.toLowerCase(), imports]),
  );
  const isSame = (a: string | undefined, b: string): boolean =>
    a?.toLowerCase() === b.toLowerCase();
  return [...before].flatMap(([file, imports]) => {
    const place = placeOf(file);
    const now = inAnyCase.get(place.toLowerCase());
    // What Git ignores at its new place isn't listed, but named.
    if (!now) return named.has(`${place}:1`) ? [] : [`${place} is gone`];
    return imports.flatMap(({ line, name, target }, at) => {
      if (!target || named.has(`${place}:${line}`)) return [];
      const found = now[at];
      if (!found?.target && isOwnPackage(name)) return [];
      return isSame(found?.target, placeOf(target))
        ? []
        : [
            `${place}:${line} ${name} -> ${found?.name} leads to ${found?.target}, not to ${placeOf(target)}`,
          ];
    });
  });
}

const kinds = {
  moved: 0,
  refused: 0,
  names: 0,
  left: 0,
  notTheSame: 0,
  noWayBack: 0,
};
const times: number[] = [];
let before = importsNow();
for (let done = 0; done < Number(count); done++) {
  const files = [...before.keys()].filter((file) => isOwn(file));
  const [from, to] = randomMove(files);
  if (from === to || from === ".") continue;
  const what = `codemap move ${from} ${to}`;

  const preview = JSON.parse(
    spawnSync(PROGRAM, ["move", from, to, "--dry-run", "--json"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 2 ** 28,
    }).stdout || "{}",
  ) as Partial<Answer>;
  if (!preview.moved) {
    kinds.refused++;
    console.log(`refused ${what}: ${preview.error}`);
    continue;
  }
  const newPlaces = new Map(preview.moved.map((file) => [file.from, file.to]));
  // An import can have the wrong case, which some disks don't mind.
  const inAnyCase = new Map(
    preview.moved.map((file) => [file.from.toLowerCase(), file.to]),
  );
  const placeOf = (file: string): string =>
    newPlaces.get(file) ?? inAnyCase.get(file.toLowerCase()) ?? file;
  const oldPlaces = new Map(preview.moved.map((file) => [file.to, file.from]));
  const touched = [
    ...new Set([
      ...preview.moved.map((file) => file.to),
      ...preview.changed!.map((name) => name.file_path),
    ]),
  ]
    .filter((file) => CODE.test(file))
    .slice(0, 40);
  const touchedNow = new Map(
    touched.map((file) => {
      const old = oldPlaces.get(file) ?? file;
      return [old, compilerOptions(join(root, old))] as const;
    }),
  );
  const oldErrors = errorsIn(touchedNow);

  const started = performance.now();
  const answer = move(from, to);
  times.push(performance.now() - started);
  if (!answer.applied) {
    fault(what, [JSON.stringify(answer).slice(0, 500)]);
    continue;
  }
  kinds.moved++;
  kinds.names += answer.changed.length;
  kinds.left += answer.left_alone.length;
  const named = new Set(
    answer.left_alone.map((it) => `${it.file_path}:${it.line_start}`),
  );

  const undo = correctSettings(
    answer,
    (file) => oldPlaces.get(file) ?? file,
    (path) =>
      path === from || path.startsWith(`${from}/`)
        ? to + path.slice(from.length)
        : path,
  );
  const after = importsNow();
  const lost = lostImports(after, placeOf, named);
  const newErrors = errorsIn(
    new Map(
      [...touchedNow].map(
        ([old, options]) =>
          [placeOf(old), withPaths(options, placeOf(old))] as const,
      ),
    ),
  );
  // One import that leads nowhere makes more errors in its file.
  const isExcused = new Set(
    answer.left_alone
      .filter(({ reason }) => !reason.startsWith("it names "))
      .map((it) => it.file_path),
  );
  for (const [file, errors] of newErrors) {
    if (isExcused.has(file)) continue;
    const known = (oldErrors.get(oldPlaces.get(file) ?? file) ?? []).map(
      (error) => error.split(" ").slice(0, 2).join(" "),
    );
    for (const error of errors) {
      const [line, code] = error.split(" ");
      if (known.includes(`${line} ${code}`)) continue;
      if (named.has(`${file}:${line}`)) continue;
      lost.push(`${file}:${error}`);
    }
  }
  undo();
  if (lost.length > 0) fault(what, lost);
  if (done % Number(indexEvery) === 0) checkIndex(what);

  // What the answer asks for, so that Git knows the files on the way back.
  const forced = answer.left_alone
    .filter(({ reason }) => reason.includes("git add --force"))
    .map((it) => it.file_path);
  if (forced.length > 0) git("add", "--force", "--", ...forced);
  const back = move(to, from);
  if (forced.length > 0) git("reset", "-q");
  if (!back.applied) {
    // The old place of a file that Git tracks although a rule ignores it.
    if (back.error?.includes("Git ignores")) kinds.noWayBack++;
    else fault(`back: ${what}`, [JSON.stringify(back).slice(0, 500)]);
    git("reset", "-q", "--hard");
    git("clean", "-fdq", "-e", ".codemap");
  }
  if (outside() !== atFirst) {
    kinds.notTheSame++;
    const lostOnTheWay = lostImports(
      importsNow(),
      (file) => file,
      new Set(back.left_alone.map((it) => `${it.file_path}:${it.line_start}`)),
    );
    if (lostOnTheWay.length > 0) fault(`back: ${what}`, lostOnTheWay);
    const texts = git("diff", "-U0", "--", ".", ":!.codemap")
      .split("\n")
      .filter((line) => /^[-+][^-+]/.test(line));
    console.log(`not the same after ${what} and back:`);
    console.log(texts.slice(0, 4).join("\n"));
    git("reset", "-q", "--hard");
    git("clean", "-fdq", "-e", ".codemap");
  }
  before = importsNow();
}
const median = times.toSorted((a, b) => a - b)[times.length >> 1] ?? 0;
console.log(
  JSON.stringify({ ...kinds, faults, medianMilliseconds: Math.round(median) }),
);
process.exit(faults > 0 ? 1 : 0);
