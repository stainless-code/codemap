import { basename, dirname, join } from "node:path";

import type { Project } from "./go-steps";

const DEFINED =
  /^(?:pub(?:\([a-z]+\))? )?(?:async )?(?:fn|struct|enum|trait|const|type) (\w+)/gm;
/** Many modules have these, so only the way to them says who is meant. */
const EVERYDAY = ["Store", "new", "run", "Kind"];

export const isRust = (path: string): boolean => path.endsWith(".rs");

/** Edits that decide where paths of Rust lead, and what calls find. */
export function rustSteps(
  project: Project & { move(from: string, to: string): void },
): Record<string, () => string> {
  const { next, pick, read, write, exists } = project;
  let made = 0;
  const modules = () => project.files().filter(isRust);
  const append = (path: string, text: string) =>
    write(path, `${read(path).trimEnd()}\n\n${text}\n`);
  /** `crate::a::b` of `src/a/b.rs`, and sometimes a way that leads nowhere. */
  const nameFor = (module: string) => {
    const [, inside = module] = module.split(/(?:^|\/)src\//);
    const parts = inside
      .replace(/(\/mod)?\.rs$/, "")
      .split("/")
      .filter((part) => part !== "lib" && part !== "main");
    const start = pick(["crate", "crate", "crate", "super", "self"]);
    return [start, ...parts.slice(start === "crate" ? 0 : -1)].join("::");
  };
  const namesIn = (path: string) => [
    ...[...read(path).matchAll(DEFINED)].map((match) => match[1]!),
    ...EVERYDAY,
  ];

  return {
    "add a function": () => {
      const path = pick(modules());
      const n = made++;
      append(path, `pub fn made${n}() -> usize {\n    ${n}\n}`);
      return path;
    },
    "add or delete a type that many have": () => {
      const path = pick(modules());
      const old = /\n\n(?:pub struct Store;|pub enum Kind \{ Small \})\n$/;
      const text = `${read(path).trimEnd()}\n`;
      const value = pick(["pub struct Store;", "pub enum Kind { Small }"]);
      const isThere = old.test(text);
      write(path, isThere ? text.replace(old, "\n") : `${text}\n${value}\n`);
      return `${path} ${isThere ? "without" : "with"} ${value}`;
    },
    "rename an item": () => {
      const path = pick(modules());
      const name = pick(namesIn(path));
      const word = new RegExp(`\\b${name}\\b`, "g");
      write(path, read(path).replaceAll(word, `${name}X`));
      return `${path} ${name}`;
    },
    "use a module and call it": () => {
      const [path, target] = [pick(modules()), pick(modules())];
      const [module, n] = [nameFor(target), made++];
      const name = pick(namesIn(target));
      const last = module.split("::").at(-1)!;
      const lines = pick([
        `use ${module}::${name} as Other${n};\nfn call${n}() { Other${n}(); Other${n}::new(); }`,
        `pub use ${module}::${name};\nfn call${n}() { ${name}(); }`,
        `pub use ${module}::*;\nfn call${n}() { ${name}(); }`,
        `use ${module};\nfn call${n}() { ${last}::${name}(); ${last}::Store::new(); }`,
        `fn call${n}() {\n    use ${module}::${name};\n    ${name}();\n}`,
        `fn call${n}() { ${module}::${name}(); ${module}::Store::run(); }`,
      ]);
      append(path, lines);
      return `${path} ${lines}`;
    },
    "add or delete an `impl`": () => {
      const [path, target] = [pick(modules()), pick(modules())];
      const old = /\n\nimpl [^\n]*\{ fn (?:new|run)\(\) \{\} \}\n/;
      const text = read(path);
      if (old.test(text) && next(2) === 0) {
        write(path, text.replace(old, "\n"));
        return `${path} without one`;
      }
      const of = pick(["Store", `${nameFor(target)}::Store`]);
      const block = pick([
        `impl ${of} { fn new() {} }`,
        `impl ${of} { fn run() {} }`,
        `impl Runs for ${of} { fn run() {} }`,
        `pub trait Runs { fn run() {} fn new() {} }`,
      ]);
      append(
        path,
        `${block}\nfn own${made++}() { Store::new(); Store::run(); }`,
      );
      return `${path} ${block}`;
    },
    "add or delete a `mod` line": () => {
      const path = pick(modules());
      const lines = [...read(path).matchAll(/^(?:pub )?mod \w+;\n/gm)];
      if (lines.length > 0 && next(2) === 0) {
        const line = pick(lines)[0];
        write(path, read(path).replace(line, ""));
        return `${path} without ${line}`;
      }
      const name = basename(pick(modules())).replace(/\.rs$/, "");
      write(path, `${pick(["", "#[macro_use]\n"])}mod ${name};\n${read(path)}`);
      return `${path} with ${name}`;
    },
    "write a module into a file, or take it out": () => {
      const path = pick(modules());
      const old = /\n\nmod inner \{[^}]*\}\n/;
      const text = read(path);
      const isThere = old.test(text);
      const inner =
        "mod inner {\n    use super::*;\n    pub use self::Kind as Again;\n}";
      if (isThere) write(path, text.replace(old, "\n"));
      else append(path, inner);
      return `${path} ${isThere ? "without" : "with"} inner`;
    },
    "`a.rs` to `a/mod.rs`, or the other way around": () => {
      const path = pick(modules());
      const isFolder = basename(path) === "mod.rs";
      const to = isFolder
        ? `${dirname(path)}.rs`
        : path.replace(/\.rs$/, "/mod.rs");
      if (exists(to)) return `${to} (there)`;
      project.move(path, to);
      return `${path} -> ${to}`;
    },
    "add or delete a macro": () => {
      const path = pick(modules());
      const old = /\n\n(?:#\[macro_export\]\n)?macro_rules! warn [^\n]*\n/;
      const text = read(path);
      if (old.test(text)) {
        write(path, text.replace(old, "\n"));
        return `${path} without warn`;
      }
      const first = pick(["", "#[macro_export]\n"]);
      append(path, `${first}macro_rules! warn { () => { run() } }`);
      append(
        pick(modules()),
        `fn says${made++}() { warn!(); crate::warn!(); }`,
      );
      return `${path} with ${first}warn`;
    },
    "say another type of a field, a result or an alias": () => {
      const path = pick(modules());
      const typ = `${pick(["", "", `${nameFor(pick(modules()))}::`])}${pick(["Store", "Kind", "Shop", "Held"])}`;
      const around = pick([
        "T",
        "Option<T>",
        "Vec<T>",
        "Held<T>",
        "&'static T",
      ]);
      const written = around.replace("T", typ);
      const old =
        /\n\n(?:pub struct Shop \{ pub store: |pub fn shop\(\) -> |pub type Held<T> = )[^\n]*\n/;
      const line = pick([
        `pub struct Shop { pub store: ${written} }`,
        `pub fn shop() -> ${written} { todo!() }`,
        `pub type Held<T> = ${pick(["T", "Option<T>", "Vec<T>"])};`,
      ]);
      const text = read(path);
      if (old.test(text)) write(path, text.replace(old, `\n\n${line}\n`));
      else append(path, line);
      return `${path} ${line}`;
    },
    "call a method on an object": () => {
      const [path, target] = [pick(modules()), pick(modules())];
      const [module, n] = [nameFor(target), made++];
      const lines = pick([
        `fn on${n}(one: ${module}::Shop) { one.store.save(); one.store.run(); }`,
        `fn on${n}() { ${module}::shop().save(); }`,
        `use ${module}::*;\nfn on${n}(all: Vec<Shop>) { for one in all { one.store.save(); } }`,
        `fn on${n}() { if let Some(one) = ${module}::shop() { one.save(); } }`,
        `impl Store { pub fn save(&self) -> Shop { todo!() } }`,
        `impl ${module}::Store { pub fn save(&self) {} }`,
        `pub trait Saves { fn save(&self) {} }\nimpl<T> Saves for T {}`,
      ]);
      append(path, lines);
      return `${path} ${lines}`;
    },
    "move an `impl` to another file": () => {
      const [path, target] = [pick(modules()), pick(modules())];
      const block = /\n\nimpl [^\n]*\{(?:[^\n]*\}|\n[\s\S]*?\n\})\n/.exec(
        read(path),
      )?.[0];
      if (block === undefined) return `${path} (none)`;
      write(path, read(path).replace(block, "\n"));
      append(target, block.trim());
      return `${path} -> ${target}`;
    },
    "rename a module with its file": () => {
      const path = pick(modules());
      const name = basename(path).replace(/\.rs$/, "");
      if (["mod", "lib", "main"].includes(name)) return `${path} (stays)`;
      const to = `${dirname(path)}/${name}X.rs`;
      if (exists(to)) return `${to} (there)`;
      project.move(path, to);
      const line = new RegExp(`^((?:pub )?mod )${name};`, "gm");
      for (const other of modules())
        if (line.test(read(other)))
          write(other, read(other).replaceAll(line, `$1${name}X;`));
      return `${path} -> ${to}`;
    },
    "turn on another feature": () => {
      const manifests = project
        .files()
        .filter((path) => basename(path) === "Cargo.toml");
      const path = pick(manifests);
      const old = /\n\n\[features\]\ndefault = [^\n]*\n/;
      const line = `[features]\ndefault = ["${pick(["rt", "net", "full"])}"]`;
      const text = read(path);
      if (old.test(text)) write(path, text.replace(old, `\n\n${line}\n`));
      else append(path, line);
      return `${path} ${line}`;
    },
    "edit a `Cargo.toml`": () => {
      const manifests = project
        .files()
        .filter((path) => basename(path) === "Cargo.toml");
      if (manifests.length < 2) return "(one manifest)";
      const [path, other] = [pick(manifests), pick(manifests)];
      const name = pick(["other", "store"]);
      const up =
        dirname(path) === "." ? "" : "../".repeat(path.split("/").length - 1);
      const line = `[dependencies.${name}]\npath = "${join(up, dirname(other))}"\n`;
      const text = read(path);
      const old = new RegExp(`\\[dependencies\\.${name}\\]\\n[^\\n]*\\n`);
      const isThere = old.test(text);
      write(
        path,
        isThere ? text.replace(old, "") : `${text.trimEnd()}\n\n${line}`,
      );
      if (!isThere)
        append(pick(modules()), `fn far${made++}() { ${name}::run(); }`);
      return `${path} ${isThere ? "without" : "with"} ${name}`;
    },
  };
}
