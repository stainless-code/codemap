import { basename } from "node:path";

import type { Project } from "./go-steps";

export const isJava = (path: string): boolean => path.endsWith(".java");

const TYPE = /\b(?:class|interface|enum|record) (\w+)/;
const METHOD =
  /^\s+(?:(?:public|protected|private|static|final) )*[\w<>[\]]+ (\w+)\(/gm;

/** Edits that decide which methods calls in Java find. */
export function javaSteps(project: Project): Record<string, () => string> {
  const { pick, read, write } = project;
  let made = 0;
  const sources = () => project.files().filter(isJava);
  const typeIn = (path: string) =>
    TYPE.exec(read(path))?.[1] ?? basename(path, ".java");
  const methodsIn = (path: string) =>
    [...read(path).matchAll(METHOD)].map((match) => match[1]!);
  /** In front of the last bracket, which ends the class. */
  const insert = (path: string, lines: string) => {
    const text = read(path);
    const end = Math.max(text.lastIndexOf("}"), 0);
    write(path, `${text.slice(0, end)}\n${lines}\n${text.slice(end)}`);
  };
  return {
    "add a method": () => {
      const path = pick(sources());
      const name = pick([`made${made++}`, "run", "get", "size"]);
      insert(path, `  public void ${name}() { run(); }`);
      return `${path} ${name}`;
    },
    "rename a method in one file": () => {
      const path = pick(sources());
      const names = methodsIn(path);
      if (names.length === 0) return `${path} (none)`;
      const name = pick(names);
      const word = new RegExp(`\\b${name}\\b`, "g");
      write(path, read(path).replaceAll(word, `${name}X`));
      return `${path} ${name}`;
    },
    "call a method of another class": () => {
      const [path, target] = [pick(sources()), pick(sources())];
      const type = typeIn(target);
      const method = pick([...methodsIn(target), "run"]);
      const from = /^package ([\w.]+);/m.exec(read(target))?.[1];
      const line = pick([
        `  void use${made++}(${type} one) { one.${method}(); }`,
        `  ${type} one${made++}; void go${made}() { one${made - 1}.${method}(); }`,
        `  void use${made++}() { new ${type}().${method}(); ${type}.${method}(); }`,
      ]);
      insert(path, line);
      const clause = /^package .*\n/m.exec(read(path));
      if (from !== undefined && clause !== null) {
        const at = clause.index + clause[0].length;
        const text = read(path);
        write(
          path,
          `${text.slice(0, at)}import ${from}.${type};\n${text.slice(at)}`,
        );
      }
      return `${path} ${line.trim()}`;
    },
    "extend another class": () => {
      const [path, target] = [pick(sources()), pick(sources())];
      const [own, base] = [typeIn(path), typeIn(target)];
      const text = read(path);
      const head = new RegExp(`\\bclass ${own}\\b(?: extends \\w+)?`);
      write(path, text.replace(head, `class ${own} extends ${base}`));
      return `${path} ${own} extends ${base}`;
    },
  };
}
