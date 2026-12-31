import { basename, dirname, join } from "node:path";

/** What `updates.ts` gives to the steps of a language. */
export interface Project {
  /** A number below this one. */
  next(end: number): number;
  pick<T>(items: readonly T[]): T;
  read(path: string): string;
  write(path: string, text: string): void;
  move(from: string, to: string): void;
  remove(path: string): void;
  exists(path: string): boolean;
  files(): string[];
}

/** A function, a method or a type at the top of a file, with its lines. */
const DEFINED =
  /^(?:func (?:\([^)]*\) )?(\w+)[^\n]*\{(?:\}|\n[\s\S]*?\n\})|type (\w+)[^\n]*\{(?:\}|\n[\s\S]*?\n\}))\n/gm;
/** Many packages have these, so only the way to them says who is meant. */
const EVERYDAY = ["Data", "Run", "Get"];
const SYSTEMS = ["linux", "windows", "darwin"];

export const isGo = (path: string): boolean => path.endsWith(".go");

/** Edits that decide where imports of Go lead, and what names mean. */
export function goSteps(project: Project): Record<string, () => string> {
  const { next, pick, read, write, exists } = project;
  let made = 0;
  const sources = () => project.files().filter(isGo);
  const folders = () => [...new Set(sources().map((path) => dirname(path)))];
  const besides = (path: string) =>
    sources().filter((one) => dirname(one) === dirname(path) && one !== path);
  const packageOf = (path: string) =>
    /^package (\w+)/m.exec(read(path))?.[1] ?? "main";
  const nameOf = (folder: string) =>
    folder === "." ? "main" : basename(folder).replaceAll(/\W/g, "");
  const packageIn = (folder: string) => {
    const there = sources().filter(
      (path) => dirname(path) === folder && !path.endsWith("_test.go"),
    );
    return there.length > 0 ? packageOf(pick(there)) : nameOf(folder);
  };
  const addBehindPackage = (path: string, lines: string) => {
    const text = read(path);
    const clause = /^package \w+.*\n/m.exec(text);
    const at = clause === null ? 0 : clause.index + clause[0].length;
    write(path, `${text.slice(0, at)}\n${lines}\n${text.slice(at)}`);
  };
  const append = (path: string, lines: string) =>
    write(path, `${read(path).trimEnd()}\n\n${lines}\n`);
  /** By the nearest `go.mod` above the folder, as the language does it. */
  const importOf = (folder: string) => {
    for (let top = folder; ; top = dirname(top)) {
      const manifest = join(top, "go.mod");
      if (exists(manifest)) {
        const name = /^module (\S+)/m.exec(read(manifest))?.[1] ?? "made";
        const rest =
          folder === top ? "" : folder.slice(top === "." ? 0 : top.length + 1);
        return rest === "" || rest === "." ? name : `${name}/${rest}`;
      }
      if (top === ".") return folder;
    }
  };
  const definitionsIn = (path: string) =>
    [...read(path).matchAll(DEFINED)].map((match) => ({
      name: (match[1] ?? match[2])!,
      text: match[0],
      isMethod: match[0].startsWith("func ("),
    }));
  const definition = (name: string) =>
    pick([
      `func ${name}() {}`,
      `func ${name}() {\n\tprintln("${name}")\n}`,
      `type ${name} struct{}\n\nfunc (d ${name}) Run() {}`,
      `type ${name} struct {\n\tnext *${name}\n}`,
      `type ${name} interface {\n\tRun()\n}`,
      `const ${name} = 1`,
      `var ${name} = 1`,
    ]);

  return {
    "add a definition": () => {
      const path = pick(sources());
      const name = pick([`Made${made}`, `made${made}`]);
      made++;
      append(path, definition(name));
      return `${path} ${name}`;
    },
    "add or delete a name that many have": () => {
      const path = pick(sources());
      const name = pick(EVERYDAY);
      const old = definitionsIn(path).find((one) => one.name === name);
      if (old !== undefined) write(path, read(path).replace(old.text, ""));
      else append(path, definition(name));
      return `${path} ${old === undefined ? "with" : "without"} ${name}`;
    },
    "move a definition to another file of the package": () => {
      const path = pick(sources());
      const [others, all] = [besides(path), definitionsIn(path)];
      if (others.length === 0 || all.length === 0) return `${path} (none)`;
      const [to, { name, text }] = [pick(others), pick(all)];
      write(path, read(path).replace(text, ""));
      append(to, text.trimEnd());
      return `${path} -> ${to} ${name}`;
    },
    "rename a definition": () => {
      const path = pick(sources());
      const all = definitionsIn(path);
      if (all.length === 0) return `${path} (none)`;
      const { name } = pick(all);
      const word = new RegExp(`\\b${name}\\b`, "g");
      write(path, read(path).replaceAll(word, `${name}X`));
      return `${path} ${name}`;
    },
    "import a package and use it": () => {
      const [path, target] = [pick(sources()), pick(sources())];
      const folder = dirname(target);
      const from = importOf(folder);
      const name = pick([
        ...definitionsIn(target).map((one) => one.name),
        ...EVERYDAY,
      ]);
      const n = made++;
      const own = packageIn(folder);
      const [line, use] = pick([
        [`import "${from}"`, `${own}.${name}`],
        [`import other${n} "${from}"`, `other${n}.${name}`],
        [`import . "${from}"`, name],
        [`import _ "${from}"`, "1"],
      ]);
      addBehindPackage(path, line);
      const text = pick([
        `func use${n}() {\n\t${use}()\n}`,
        `func use${n}(x ${use}) {\n\tx.Run()\n}`,
        `func use${n}(x ${use}) {\n\tprintln(x.Run)\n}`,
        `type Use${n} struct {\n\t${use}\n}\n\nfunc (u Use${n}) Go() {\n\tu.Run()\n}`,
        `var use${n} = ${use}`,
      ]);
      append(path, text);
      return `${path} ${line}, ${use}`;
    },
    "use a name of the same package": () => {
      const path = pick(sources());
      const names = besides(path).flatMap((one) =>
        definitionsIn(one).map(({ name }) => name),
      );
      const name = pick([...names, ...EVERYDAY]);
      const n = made++;
      append(
        path,
        pick([
          `func near${n}() {\n\t${name}()\n}`,
          `func near${n}(x ${name}) {\n\tx.Run()\n}`,
          `func near${n}(x ${name}) {\n\tprintln(x.Run)\n}`,
          `func (d ${name}) Near${n}() {}`,
        ]),
      );
      return `${path} ${name}`;
    },
    "add or delete a file for one system": () => {
      const path = pick(sources());
      const stem = path.replace(/(?:_test)?\.go$/, "");
      const to = `${stem}_${pick(SYSTEMS)}.go`;
      if (exists(to)) {
        project.remove(to);
        return `without ${to}`;
      }
      const tag = next(2) === 0 ? `//go:build ${pick(SYSTEMS)}\n\n` : "";
      const name = pick(EVERYDAY);
      write(to, `${tag}package ${packageOf(path)}\n\nfunc ${name}() {}\n`);
      return `${to} ${name}`;
    },
    "add or delete a test": () => {
      const path = pick(sources());
      if (path.endsWith("_test.go")) {
        project.remove(path);
        return `without ${path}`;
      }
      const to = path.replace(/\.go$/, "_test.go");
      const own = packageOf(path);
      const name = pick([
        ...definitionsIn(path).map((one) => one.name),
        ...EVERYDAY,
      ]);
      const isOutside = next(2) === 0;
      const [clause, line, use] = isOutside
        ? [
            `${own}_test`,
            `import "testing"\nimport "${importOf(dirname(path))}"`,
            `${own}.${name}()`,
          ]
        : [own, `import "testing"`, `${name}()`];
      const test = `func Test${made++}(t *testing.T) {\n\t${use}\n}`;
      write(to, `package ${clause}\n\n${line}\n\n${test}\n`);
      return `${to} ${use}`;
    },
    "give a file or a folder another package name": () => {
      const path = pick(sources());
      const name = pick(["other", nameOf(dirname(path)), "main"]);
      const all = next(2) === 0 ? [path, ...besides(path)] : [path];
      for (const one of all)
        write(one, read(one).replace(/^package \w+/m, `package ${name}`));
      return `${all.join(", ")} ${name}`;
    },
    "add or delete an `init`": () => {
      const path = pick(sources());
      const old = /^func init\(\) \{\}\n/m;
      const text = read(path);
      if (old.test(text)) write(path, text.replace(old, ""));
      else append(path, "func init() {}");
      return path;
    },
    "edit a `go.mod`": () => {
      const folder = pick([".", ".", ...folders()]);
      const path = join(folder, "go.mod");
      if (folder !== "." && exists(path) && next(3) === 0) {
        project.remove(path);
        return `without ${path}`;
      }
      const name = pick(["example.com/shop", "example.com/made", "shop"]);
      const other = pick(folders());
      const replace = pick([
        "",
        "",
        `\nreplace example.com/made => ./${other}\n`,
        "\nreplace example.com/made => example.com/fork v1.0.0\n",
      ]);
      write(path, `module ${name}\n\ngo 1.23\n${replace}`);
      return `${path} ${name}${replace.trim()}`;
    },
    "edit a `go.work`": () => {
      if (exists("go.work") && next(2) === 0) {
        project.remove("go.work");
        return "without go.work";
      }
      const uses = [".", pick(folders())].map((folder) =>
        folder === "." ? "use ." : `use ./${folder}`,
      );
      write("go.work", `go 1.23\n\n${[...new Set(uses)].join("\n")}\n`);
      return `go.work ${uses.join(", ")}`;
    },
  };
}
