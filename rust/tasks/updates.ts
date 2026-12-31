#!/usr/bin/env bun
/**
 * Changes a project at random, step by step. After each step, the updated
 * index has to have the same rows as a new one.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { CodemapDatabase } from "../../src/db";
import { openCodemapDatabase } from "../../src/sqlite-db";
import { rowReader, beginningAndHash } from "../../src/test-helpers/index-rows";
import {
  seededRandom,
  WORKSPACE_VARIANTS,
} from "../../src/test-helpers/workspace-variants";
import COMPONENT_VARIANTS from "../crates/codemap_index/tests/updates/components.json";
import GO_VARIANTS from "../crates/codemap_index/tests/updates/go.json";
import JAVA_VARIANTS from "../crates/codemap_index/tests/updates/java.json";
import PYTHON_VARIANTS from "../crates/codemap_index/tests/updates/python.json";
import RUST_VARIANTS from "../crates/codemap_index/tests/updates/rust.json";
import { goSteps, isGo } from "./go-steps";
import { isJava, javaSteps } from "./java-steps";
import { isPython, pythonSteps } from "./python-steps";
import { isRust, rustSteps } from "./rust-steps";

const USAGE = `usage: bun rust/tasks/updates.ts <folder | small | small-go | small-java | small-python | small-rust | components> <seed> <seconds> [program]

The project is copied first. "small" is a workspace of a few files, where each
step takes little time, the others are the same in these languages, and
"components" with Vue and Nuxt. A project gets the steps for the
language that most of its files have. UPDATES=<n> compares only after n updates,
for large projects. KEEP=<folder> keeps the state before and after a step that
went wrong. ONLY=<regex> takes only the steps with such a name. SERVER=1 asks a
server after each step, which runs and watches all the time.`;

const [given, seedText, seconds, program] = process.argv.slice(2);
if (!given || !seedText || !seconds) throw new Error(USAGE);
const VARIANTS = {
  small: WORKSPACE_VARIANTS,
  "small-go": GO_VARIANTS as Record<string, string[]>,
  "small-java": JAVA_VARIANTS as Record<string, string[]>,
  "small-python": PYTHON_VARIANTS as Record<string, string[]>,
  "small-rust": RUST_VARIANTS as Record<string, string[]>,
  components: COMPONENT_VARIANTS as Record<string, string[]>,
}[given];
const isSmall = VARIANTS !== undefined;
if (!isSmall && !existsSync(given)) throw new Error(`There is no ${given}`);
const PROGRAM = resolve(
  program ?? join(import.meta.dirname, "../target/fast/codemap"),
);
const next = seededRandom(Number(seedText));
const pick = <T>(items: readonly T[]): T => items[next(items.length)]!;

/** For another look: the project and its index before and after the last step. */
const KEEP = process.env["KEEP"];
const UPDATES = Number(process.env["UPDATES"] ?? 1);
function keepAs(name: string): void {
  const to = join(KEEP!, name);
  rmSync(to, { recursive: true, force: true });
  cpSync(folder, to, { recursive: true, verbatimSymlinks: true });
}

const folder = mkdtempSync(join(tmpdir(), "codemap-updates-"));
const root = join(folder, "project");
const at = (path: string) => join(root, path);
const read = (path: string) => readFileSync(at(path), "utf8");
const write = (path: string, text: string) => {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), text);
};

function run(command: string, args: string[], stateDir?: string): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    env: { ...env, ...(stateDir && { CODEMAP_STATE_DIR: stateDir }) },
  });
  if (status !== 0) {
    throw new Error(`${command} ${args.join(" ")}: ${status}\n${stderr}`);
  }
  return stdout;
}
const git = (...args: string[]) =>
  run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);

if (isSmall) {
  mkdirSync(root);
  for (const [path, [text]] of Object.entries(VARIANTS)) {
    write(path, text!);
  }
  git("init", "-q");
} else {
  // On APFS a clone takes no room.
  const flags = process.platform === "darwin" ? ["-cR"] : ["-R"];
  spawnSync("cp", [...flags, resolve(given), root]);
}
if (!existsSync(at(".git"))) git("init", "-q");
if (isSmall) {
  git("add", "-A");
  git("commit", "-q", "-m", "first");
}

const isScript = (path: string) => /\.(?:[cm]?[jt]sx?|vue)$/.test(path);
const files = () =>
  git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
    .split("\0")
    // Git also names the folder of a submodule.
    .filter(
      (path) =>
        path !== "" &&
        statSync(at(path), { throwIfNoEntry: false })?.isFile() === true,
    );
const LANGUAGES = [
  { isCode: isScript, again: ["again.ts", "export const again = 1;\n"] },
  { isCode: isGo, preview: "go", again: ["again.go", "package again\n"] },
  { isCode: isPython, preview: "python", again: ["again.py", "again = 1\n"] },
  { isCode: isRust, preview: "rust", again: ["again.rs", "fn again() {}\n"] },
  {
    isCode: isJava,
    preview: "moreLanguages",
    again: ["Again.java", "class Again {}\n"],
  },
];
const count = ({ isCode }: { isCode: (path: string) => boolean }) =>
  files().filter(isCode).length;
const { isCode, preview, again } = LANGUAGES.reduce((best, language) =>
  count(language) > count(best) ? language : best,
);
const codeFiles = () => files().filter(isCode);
const pathTo = (from: string, to: string) => {
  const path = relative(dirname(from), to).replace(/\.[cm]?[jt]sx?$/, "");
  return path.startsWith(".") ? path : `./${path}`;
};
const changeLine = (path: string, change: (line: string) => string) => {
  const lines = read(path).split("\n");
  const index = next(lines.length);
  lines[index] = change(lines[index]!);
  write(path, lines.join("\n"));
};
const NAME = /\bexport (?:const|function|class|interface|type) (\w+)/g;

const PACKAGES = ["@w/core", "@w/ui", "@w/new", "@w/core/a"];
/** A folder that has a manifest, or gets one. */
const pickPackage = () => {
  const manifests = files().filter((path) => /(^|\/)package\.json$/.test(path));
  const isNew = manifests.length === 0 || next(4) === 0;
  return dirname(pick(isNew ? codeFiles() : manifests));
};
const readJson = (path: string): Record<string, unknown> => {
  try {
    return Object(JSON.parse(read(path)));
  } catch {
    return {};
  }
};

/** Many files have these, so nothing but the way to them says who is meant. */
const EVERYDAY = ["data", "id"];
/** Files with a module as a value. Only the last few get edits, so that they add up. */
const handedOn: { path: string; name: string; module: string }[] = [];

let made = 0;
/** For a project in any language. */
const STEPS: Record<string, () => string> = {
  "delete a line": () => {
    const path = pick(codeFiles());
    changeLine(path, () => "");
    return path;
  },
  "add a line at the top": () => {
    const path = pick(codeFiles());
    write(path, `${preview === "python" ? "#" : "//"} a note\n${read(path)}`);
    return path;
  },
  "take the content of another file": () => {
    const [path, target] = [pick(codeFiles()), pick(codeFiles())];
    write(path, read(target));
    return `${path} <- ${target}`;
  },
  "delete a file": () => {
    const path = pick(files());
    rmSync(at(path));
    return path;
  },
  "move a file": () => {
    const path = pick(files());
    const other = join(
      dirname(pick(files())),
      `moved${made++}_${path.split("/").at(-1)}`,
    );
    mkdirSync(dirname(at(other)), { recursive: true });
    renameSync(at(path), at(other));
    return `${path} -> ${other}`;
  },
  "write a file as it was": () => {
    const path = pick(files());
    const now = new Date();
    utimesSync(at(path), now, now);
    return path;
  },
  "undo with Git": () => {
    const path = pick(files());
    spawnSync("git", ["checkout", "--", path], { cwd: root });
    return path;
  },
  commit: () => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "--no-verify", "-m", "step");
    return "";
  },
  "go back one commit": () => {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "--no-verify", "-m", "before");
    spawnSync("git", ["checkout", "-q", "HEAD~1"], { cwd: root });
    return "";
  },
};
const TYPESCRIPT_STEPS: Record<string, () => string> = {
  "add or delete an export with an everyday name": () => {
    const isNear = handedOn.length > 0 && next(3) > 0;
    const path = isNear ? pick(handedOn.slice(-4)).module : pick(codeFiles());
    if (!existsSync(at(path))) return `${path} (gone)`;
    const name = pick(EVERYDAY);
    const text = read(path);
    const old = new RegExp(
      `^.*\\bexport (const|function) ${name}\\b.*\\n`,
      "m",
    );
    const value = pick([
      `class Of${name} { run() {} } export const ${name} = new Of${name}();`,
      `export function ${name}() {}`,
    ]);
    const isThere = old.test(text);
    write(path, isThere ? text.replace(old, "") : `${value}\n${text}`);
    return `${path} ${isThere ? "without" : "with"} ${name}`;
  },
  "hand on a module": () => {
    const [path, module] = [pick(codeFiles()), pick(codeFiles())];
    const name = `whole${made++}`;
    const from = `"${pathTo(path, module)}"`;
    const inner = `import * as inner${name} from ${from};`;
    const text = pick([
      `${inner}\nexport const ${name} = inner${name};`,
      `${inner}\nexport class Of${name} { static ${name} = inner${name}; }\nexport const ${name} = Of${name}.${name};`,
      `export const ${name} = await import(${from});`,
      `export * as ${name} from ${from};`,
    ]);
    write(path, `${text}\n${read(path)}`);
    handedOn.push({ path, name, module });
    return `${path} ${text}`;
  },
  "use a module that is handed on": () => {
    if (handedOn.length === 0) return "(none)";
    const { path: from, name } = pick(handedOn.slice(-4));
    const path = pick(codeFiles());
    const one = pick(EVERYDAY);
    const own = `got${made++}`;
    const text = `import { ${name} } from "${pathTo(path, from)}";
export const ${own} = ${name}.${one};
${next(2) === 0 ? `${name}.${one}();\n` : ""}`;
    write(path, text + read(path));
    // Whoever imports this one comes to the module through two files.
    const last = pick(codeFiles());
    const use = `import { ${own} } from "${pathTo(last, path)}";\n${own}.run();\n`;
    write(last, use + read(last));
    return `${path} ${name}.${one}, ${last} ${own}.run`;
  },
  "add a function": () => {
    const path = pick(codeFiles());
    const n = made++;
    write(path, `${read(path)}\nexport function made${n}() { return ${n}; }\n`);
    return path;
  },
  "rename an export": () => {
    const path = pick(codeFiles());
    const names = [...read(path).matchAll(NAME)].map((match) => match[1]!);
    if (names.length === 0) return `${path} (none)`;
    const name = pick(names);
    const text = read(path).replaceAll(
      new RegExp(`\\b${name}\\b`, "g"),
      `${name}X`,
    );
    write(path, text);
    return `${path} ${name}`;
  },
  "make a type of a value": () => {
    const path = pick(codeFiles());
    const kinds = [
      ["interface ", "class "],
      ["class ", "interface "],
      ["import {", "import type {"],
      ["import type {", "import {"],
      ["export const ", "const "],
      ["export function ", "function "],
      ["export {", "export type {"],
    ] as const;
    const [from, to] = pick(kinds);
    write(path, read(path).replace(from, to));
    return `${path} ${from}-> ${to}`;
  },
  "import another file": () => {
    const [path, target] = [pick(codeFiles()), pick(codeFiles())];
    const how = pick(["* as other", "{ made0 }", "other", "type { Made }"]);
    const text = `import ${how} from "${pathTo(path, target)}";\n`;
    write(path, text + read(path));
    return `${path} ${text.trim()}`;
  },
  "export from another file": () => {
    const [path, target] = [pick(codeFiles()), pick(codeFiles())];
    const how = pick(["*", "* as inner", "{ made1 }", "{ default }"]);
    const text = `\nexport ${how} from "${pathTo(path, target)}";\n`;
    write(path, read(path) + text);
    return `${path} ${text.trim()}`;
  },
  "add a file that may be imported": () => {
    const wanted = codeFiles().flatMap((path) =>
      [...read(path).matchAll(/from "(\.[^"]+)"/g)].map((match) =>
        join(dirname(path), match[1]!),
      ),
    );
    const base = wanted.length > 0 ? pick(wanted) : "added";
    const path = base + pick([".ts", ".tsx", ".js", ".d.ts", "/index.ts"]);
    // An import can name a file with its ending, and nothing can be inside of it.
    const isInFile =
      path.endsWith("/index.ts") &&
      statSync(at(base), { throwIfNoEntry: false })?.isFile();
    if (existsSync(at(path)) || isInFile) return `${path} (there)`;
    write(path, `export const made0 = 1;\nexport default 2;\n`);
    return path;
  },
  "edit a manifest": () => {
    const folder = pickPackage();
    const path = join(folder, "package.json");
    const manifest = readJson(path);
    const built = `./dist/${pick(["index", "main", "a/b"])}`;
    const source = pathTo(path, pick(codeFiles()));
    const [field, value] = pick<[string, unknown]>([
      ["name", pick(PACKAGES)],
      ["main", pick([`${built}.js`, source, `${source}.ts`])],
      ["types", `${built}.d.ts`],
      ["source", `${source}.ts`],
      ["exports", { ".": `${built}.js`, "./*": "./dist/*.js" }],
      ["exports", { ".": { types: `${built}.d.ts`, default: `${source}.ts` } }],
      ["exports", { ".": { types: "./hand.d.ts", default: `${built}.js` } }],
      ["imports", { "#inner/*": pick(["./dist/*.js", "./src/*.ts"]) }],
      ["workspaces", pick([["packages/*"], ["*"], []])],
      ["dependencies", pick([{ "react-native": "1.0.0" }, undefined])],
      [pick(["main", "types", "source", "exports", "name"]), undefined],
    ]);
    write(path, JSON.stringify({ ...manifest, [field]: value }, null, 2));
    return `${path} ${field}: ${JSON.stringify(value)}`;
  },
  "edit a tsconfig": () => {
    const path = join(pickPackage(), "tsconfig.json");
    const config = readJson(path);
    const target = dirname(pathTo(path, pick(codeFiles())));
    const [field, value] = pick<[string, unknown]>([
      ["paths", { "~/*": [`${target}/*`], "@w/core": [`${target}/index`] }],
      ["paths", undefined],
      ["rootDir", pick(["src", "code", "."])],
      ["outDir", pick(["dist", "build"])],
      ["baseUrl", pick([".", "src", undefined])],
      ["moduleSuffixes", pick([[".gen", ""], [".ios"], undefined])],
    ]);
    const compilerOptions = { ...Object(config["compilerOptions"]) };
    compilerOptions[field] = value;
    write(path, JSON.stringify({ ...config, compilerOptions }, null, 2));
    return `${path} ${field}: ${JSON.stringify(value)}`;
  },
  "import a package": () => {
    const path = pick(codeFiles());
    const inner = pick(["", "", "/a/b", "/index", "/src/index"]);
    const source = pick([
      `${pick(PACKAGES)}${inner}`,
      "~/index",
      "#inner/index",
    ]);
    const how = pick(["import * as own from", "export * from", "import"]);
    write(path, `${how} "${source}";\n${read(path)}`);
    return `${path} ${how} ${source}`;
  },
  // Git ignores them, or they are new. Either way the index leaves them out.
  "build, move or delete a folder": () => {
    const folder = pickPackage();
    const [dist, other] = [join(folder, "dist"), join(folder, "build")];
    const how = next(3);
    if (how === 0 && existsSync(at(dist))) {
      rmSync(at(dist), { recursive: true });
      return `delete ${dist}`;
    }
    if (how === 1 && existsSync(at(dist)) && !existsSync(at(other))) {
      renameSync(at(dist), at(other));
      return `${dist} -> ${other}`;
    }
    const path = join(
      dist,
      pick(["index", "main", "a/b"]) + pick([".js", ".d.ts"]),
    );
    write(path, "export const made0 = 1;\n");
    return `build ${path}`;
  },
  "add a package that is built": () => {
    const [name, folder] = [pick(PACKAGES), `packages/built${next(3)}`];
    const main = pick(["./dist/index.js", "dist/main.js", "./dist/a/b.js"]);
    write(join(folder, "package.json"), JSON.stringify({ name, main }));
    const source = main.replace(/^(\.\/)?dist/, "src").replace(/js$/, "ts");
    write(join(folder, source), "export const made0 = 1;\n");
    const user = pick(codeFiles());
    write(user, `import { made0 } from "${name}";\n${read(user)}`);
    return `${folder} ${name} ${main} for ${user}`;
  },
  // Two of them leave open which is meant, and without one that is clear again.
  "add or delete a twin": () => {
    const sources = codeFiles().filter((path) => path.includes("/src/"));
    const isSource = sources.length > 0 && next(3) > 0;
    const path = pick(isSource ? sources : codeFiles());
    const ending = pick([
      ".ts",
      ".tsx",
      ".js",
      ".mts",
      "/index.ts",
      ".css",
      ".json",
      ".ios.ts",
      ".native.tsx",
      ".web.js",
      "/index.ios.ts",
      ".gen.ts",
    ]);
    const twin = path.replace(
      /(\.d|\.ios|\.native|\.web|\.gen)?\.[^./]+$/,
      ending,
    );
    // `Card.vue.ts` has the twin `Card.vue/index.ts`, and nothing fits into a file.
    if (statSync(at(dirname(twin)), { throwIfNoEntry: false })?.isFile()) {
      return `${twin} (in a file)`;
    }
    if (existsSync(at(twin))) rmSync(at(twin));
    else write(twin, "export const made0 = 1;\n");
    return twin;
  },
  // Then the index leaves it out, although it is still there.
  "minify a file, or format it": () => {
    const scripts = files().filter((path) => /\.[cm]?js$/.test(path));
    const path = pick(scripts.length > 0 ? scripts : ["app/wide.js"]);
    const isLong = existsSync(at(path)) && /^.{5000}/m.test(read(path));
    const long = `export const made0 = [${"1,".repeat(3000)}];\n`;
    write(path, isLong ? "export const made0 = 1;\n" : long);
    return path;
  },
};
const has = (path: string) => existsSync(at(path));
const remove = (path: string) => rmSync(at(path));
const move = (from: string, to: string) => {
  mkdirSync(dirname(at(to)), { recursive: true });
  // `price.py` becomes `price/__init__.py`.
  renameSync(at(from), at(to));
};
const stepsOfLanguage = () => {
  if (preview === "go")
    return goSteps({ next, pick, read, write, files, remove, exists: has });
  if (preview === "moreLanguages")
    return javaSteps({ next, pick, read, write, files, remove, exists: has });
  if (preview === "python")
    return pythonSteps({ files, has, read, write, move, remove, next });
  if (preview === "rust")
    return rustSteps({
      next,
      pick,
      read,
      write,
      files,
      move,
      remove,
      exists: has,
    });
  return TYPESCRIPT_STEPS;
};
Object.assign(STEPS, stepsOfLanguage());
if (isSmall) {
  STEPS["take another variant"] = () => {
    const path = pick(Object.keys(VARIANTS));
    const variant = next(VARIANTS[path]!.length);
    write(path, VARIANTS[path]![variant]!);
    return `${path} ${variant}`;
  };
  const others = Object.keys(STEPS);
  for (const name of others) STEPS[`${name} `] = STEPS[name]!;
  // What a manifest names has to fit together, so they come more often.
  for (const name of [
    "add a package that is built",
    "add or delete a twin",
    "add or delete an export with an everyday name",
    "hand on a module",
    "use a module that is handed on",
    "add or delete a name that many have",
    "use a name of the same package",
    "import a package and use it",
    "move a definition to another file of the package",
  ].filter((name) => name in STEPS)) {
    for (let more = 0; more < 5; more++)
      STEPS[`${name} ${more}`] = STEPS[name]!;
  }
  for (let more = 0; more < 12; more++) {
    STEPS[`take another variant ${more}`] = STEPS["take another variant"]!;
  }
}

const only = new RegExp(process.env["ONLY"] ?? "");
const stepNames = Object.keys(STEPS).filter((name) => only.test(name));

const stateOf = (name: string) => join(folder, name);
const NOT_COMPARED =
  /^(indexed_at|files_listed_at|import_folders|index_settings|project_root|run)$/;
interface Tables {
  names: string[];
  rowsOf: (table: string) => string[];
}
/** One table after the other, because all rows of a large project take gigabytes. */
function tablesOf(db: CodemapDatabase): Tables {
  const { tables, rowsOf } = rowReader(
    db,
    isSmall ? (row) => row : beginningAndHash,
  );
  const recorded: Record<string, () => string[]> = {
    meta: () =>
      db
        .query<{ key: string; value: string }>(
          "SELECT * FROM meta ORDER BY key",
        )
        .all()
        .filter(({ key }) => !NOT_COMPARED.test(key))
        .map((row) => `${row.key}: ${row.value}`),
    file_churn: () =>
      db
        .query<object>("SELECT * FROM file_churn ORDER BY file_path")
        .all()
        .map((row) => JSON.stringify({ ...row, computed_at: 0 })),
    import_folders: () => {
      const { value } = db
        .query<{ value: string }>(
          "SELECT value FROM meta WHERE key = 'import_folders'",
        )
        .get()!;
      return (JSON.parse(value) as [string][]).map(([path]) => path).sort();
    },
  };
  return {
    names: [...tables, ...Object.keys(recorded)],
    rowsOf: (table) => recorded[table]?.() ?? rowsOf(table),
  };
}

/** Says which rows differ. */
function differences(): string[] {
  const [updated, fresh] = ["updated", "new"].map((name) =>
    openCodemapDatabase(join(stateOf(name), "index.db"), true),
  );
  try {
    const [ours, wanted] = [tablesOf(updated!), tablesOf(fresh!)];
    return wanted.names.flatMap((table) => {
      let a = ours.rowsOf(table);
      const b = wanted.rowsOf(table);
      // An update never forgets a folder, which only costs a look.
      if (table === "import_folders") a = a.filter((path) => b.includes(path));
      if (a.length === b.length && a.every((row, index) => row === b[index])) {
        return [];
      }
      const [inOurs, inWanted] = [new Set(a), new Set(b)];
      const extra = a.filter((row) => !inWanted.has(row)).slice(0, 3);
      const missing = b.filter((row) => !inOurs.has(row)).slice(0, 3);
      return [
        table,
        ...extra.map((row) => `  + ${row.slice(0, 600)}`),
        ...missing.map((row) => `  - ${row.slice(0, 600)}`),
      ];
    });
  } finally {
    updated!.close();
    fresh!.close();
  }
}

for (const name of ["updated", "new"]) {
  mkdirSync(stateOf(name));
  // With so few tokens there are copies in small files, too.
  const clones = { enabled: true, ...(isSmall && { minTokens: 4 }) };
  writeFileSync(
    join(stateOf(name), "config.json"),
    JSON.stringify({ clones, ...(preview && { [preview]: true }) }),
  );
}
run(PROGRAM, ["--root", root, "--full"], stateOf("updated"));
const PORT = 20_000 + (process.pid % 20_000);
const server = process.env["SERVER"]
  ? spawn(PROGRAM, ["--root", root, "serve", "--port", `${PORT}`], {
      stdio: "ignore",
      env: { ...process.env, CODEMAP_STATE_DIR: stateOf("updated") },
    })
  : undefined;
async function askServer(path: string, body?: object): Promise<string> {
  const answer = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    ...(body && { method: "POST", body: JSON.stringify(body) }),
    headers: { "content-type": "application/json" },
  });
  if (!answer.ok) throw new Error(`${path}: ${await answer.text()}`);
  return answer.text();
}
for (let tries = 0; server; tries++) {
  try {
    await askServer("/health");
    break;
  } catch (error) {
    if (tries === 100) throw error;
    await Bun.sleep(100);
  }
}
const end = performance.now() + Number(seconds) * 1000;
let steps = 0;
let updates = 0;
const history: string[] = [];
try {
  while (performance.now() < end) {
    if (KEEP) keepAs("before");
    history.push(`-- step ${steps + 1}`);
    for (let edits = pick([1, 1, 1, 2, 5]); edits > 0; edits--) {
      // The edit before may have deleted the last one.
      if (codeFiles().length === 0) {
        write(again[0]!, again[1]!);
      }
      const name = pick(stepNames);
      history.push(`${name}: ${STEPS[name]!()}`);
      // So that the server begins an update in the middle of the edits.
      if (server && next(2) === 0) await sleep(next(500));
    }
    const question = "SELECT 1, 'churn'";
    const args = steps % 3 === 2 ? ["query", question] : [];
    const said = server
      ? await askServer("/tool/query", { sql: question })
      : run(PROGRAM, ["--root", root, ...args], stateOf("updated"));
    if (/Incremental/.test(said) && !/full rebuild/.test(said)) updates++;
    if (++steps % UPDATES !== 0 && performance.now() < end) continue;
    run(PROGRAM, ["--root", root, "--full"], stateOf("new"));
    const wrong = differences();
    if (wrong.length === 0) continue;
    console.log(`seed ${seedText}, step ${steps}: tables differ`);
    for (const line of history.slice(-9 * UPDATES)) console.log(`  ${line}`);
    for (const line of wrong) console.log(`  ${line}`);
    if (KEEP) keepAs("after");
    process.exitCode = 1;
    break;
  }
} finally {
  if (server) {
    const ended = new Promise((resolve) => server.once("exit", resolve));
    server.kill();
    await ended;
  }
  rmSync(folder, { recursive: true, force: true });
}
console.log(`seed ${seedText}: ${steps} steps, ${updates} updates`);
