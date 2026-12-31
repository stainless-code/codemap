import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Item = string | string[];

const [project, links] = process.argv.slice(2);
if (!project || !links) {
  console.error(
    "bun scripts/known-answers/java/judge/draw.ts <project> <links.txt>",
  );
  process.exit(1);
}
const cases = join(import.meta.dir, "../cases");
const FOUND =
  "javac's analysis (JDK 17.0.21, judge/Links.java), drawn by judge/draw.ts";
const IS_TEST = /(^|\/)(test|testFixtures|jupiter-tests|platform-tests)\//;
const TEST = /@(\w*Test|TestFactory|TestTemplate)\b/;

const facts = Object.groupBy(
  readFileSync(links, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t")),
  ([kind]) => kind!,
);
const all = (kind: string) => facts[kind] ?? [];

function inFixedOrder<T>(items: T[], key: (item: T) => string): T[] {
  const place = (item: T) => Bun.hash(`2026-12-31 ${key(item)}`);
  return items.toSorted((a, b) => (place(a) < place(b) ? -1 : 1));
}

function group<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  return Map.groupBy(items, key);
}

function callerOrMethodAround(file: string, path: string): Item {
  const parts = path.split(".");
  if (parts.length < 3) return `${file}#${path}`;
  const outer = parts.slice(0, 2).join(".");
  return [
    `${file}#${outer}`,
    `${file}#${path}`,
    `${file}#${parts.slice(-2).join(".")}`,
  ];
}

const unique = (items: Item[]) =>
  [
    ...new Map(items.map((item) => [JSON.stringify(item), item])).values(),
  ].toSorted((a, b) => (String(a) < String(b) ? -1 : 1));

let written = 0;
function write(name: string, known: object) {
  const slug = name
    .replaceAll(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replaceAll(/[^A-Za-z0-9]+/g, "-")
    .toLowerCase();
  const file = join(cases, `${project}-${slug}.json`);
  if (existsSync(file) && !readFileSync(file, "utf8").includes("draw.ts"))
    throw new Error(`${file} is another case`);
  writeFileSync(file, `${JSON.stringify(known, null, 2)}\n`);
  written += 1;
}

const undecided = new Set(all("unknown").map(([, , , , name]) => name!));
const methods = group(
  all("method").filter(
    ([, file, , , , words]) =>
      !IS_TEST.test(file!) && !words!.includes("constructor"),
  ),
  ([, file, , name]) => `${file}#${name}`,
);
const short = (key: string) => key.split(".").pop()!;
const owners = new Map<string, Set<string>>();
for (const [, , , name] of all("method")) {
  const [owner, method] = name!.split(".") as [string, string];
  if (!owners.has(method)) owners.set(method, new Set());
  owners.get(method)!.add(owner);
}
const target = ([, , , , file, name]: string[]) => `${file}#${name}`;
const calls = group(all("call"), target);
const references = group(all("reference"), target);
const kinds = new Map(
  all("type").map(([, file, , name, kind]) => [`${file}#${name}`, kind!]),
);

const askable = [...methods.keys()].filter((key) => {
  const callers = calls.get(key) ?? [];
  const count = new Set(callers.map(([, file, , path]) => `${file}#${path}`))
    .size;
  return count >= 1 && count <= 15 && !undecided.has(short(key));
});
const isOfInterface = (key: string) =>
  kinds.get(key.slice(0, key.lastIndexOf("."))) === "interface";
const taken = new Set<string>();
function draw(
  many: number,
  what: string,
  fits: (key: string) => boolean,
  question: (method: string, file: string) => string,
) {
  const found = inFixedOrder(
    askable.filter((key) => !taken.has(key) && fits(key)),
    String,
  );
  for (const key of found.slice(0, many)) {
    taken.add(key);
    const [file, method] = key.split("#") as [string, string];
    write(`${what} ${method}`, {
      kind: "callers",
      question: question(method, file),
      project,
      ask: {
        codemap: [
          "impact",
          method,
          "--in",
          file,
          "--direction",
          "up",
          "--depth",
          "1",
          "--limit",
          "1000",
          "--json",
        ],
      },
      unit: "functions",
      answer: usersOf(key),
      found: FOUND,
      with_tests: true,
    });
  }
}

/**
 * All that call the method, or pass it on. Overloads count as one, so none of them is a
 * caller of the others. Where nobody calls it, codemap names the line and not the function.
 */
function usersOf(key: string): Item[] {
  const isOther = ([, from, , path]: string[]) =>
    `${from}#${path!.split(".").slice(0, 2).join(".")}` !== key;
  const users = new Map<string, Item>();
  for (const [, from, , path] of (calls.get(key) ?? []).filter(isOther))
    users.set(`${from}#${path}`, callerOrMethodAround(from!, path!));
  const callers = new Set(users.keys());
  for (const [, from, line, path] of references.get(key) ?? []) {
    const user = `${from}#${path}`;
    if (callers.has(user)) continue;
    const known = users.get(user) ?? callerOrMethodAround(from!, path!);
    users.set(user, [known, `${from}:${line}`].flat());
  }
  return unique([...users.values()]);
}

const isShared = (key: string) => owners.get(short(key))!.size > 1;
draw(
  4,
  "reference to",
  (key) => references.has(key),
  (method, file) =>
    `Who calls \`${method}\` (${file}) or passes it on as \`Type::method\`, with tests?`,
);
draw(
  5,
  "interface",
  isOfInterface,
  (method, file) =>
    `Who calls the method \`${method}\` of this interface (${file}), with tests? A call of a class that implements it isn't one of the interface.`,
);
draw(
  5,
  "overloads",
  (key) => methods.get(key)!.length > 1 && !isOfInterface(key),
  (method, file) =>
    `Who calls any of the overloads of \`${method}\` (${file}), with tests?`,
);
draw(
  7,
  "shared name",
  (key) => isShared(key) && !isOfInterface(key),
  (method, file) =>
    `Who calls \`${method}\` (${file}), with tests? Other types have a method with this name too.`,
);
draw(
  4,
  "callers",
  (key) => !isOfInterface(key),
  (method, file) => `Who calls \`${method}\` (${file}), with tests?`,
);

const below = group(all("base"), ([, , , file, name]) => `${file}#${name}`);
const bases = inFixedOrder(
  [...below].filter(([key, types]) => {
    const names = new Set(types.map(([, file, name]) => `${file}#${name}`));
    return names.size <= 15 && !IS_TEST.test(key) && kinds.has(key);
  }),
  ([key]) => key,
);
for (const [key, types] of bases.slice(0, 5)) {
  const [file, name] = key.split("#") as [string, string];
  write(`implementers ${name}`, {
    kind: "implementers",
    question: `Which types with a name extend or implement \`${name}\` (${file}) themselves, with tests?`,
    project,
    ask: {
      codemap: [
        "query",
        "--json",
        "--recipe",
        "type-descendants",
        "--params",
        `symbol_name=${name},file_path=${file},max_depth=1,row_limit=-1`,
      ],
    },
    unit: "functions",
    answer: unique(types.map(([, from, type]) => `${from}#${type}`)),
    found: FOUND,
    with_tests: true,
  });
}

const users = group(all("uses"), ([, , file]) => file!);
const drawn = inFixedOrder(
  [...users].filter(([file, by]) => by.length <= 20 && !IS_TEST.test(file)),
  ([file]) => file,
);
for (const [file, by] of drawn.slice(0, 5)) {
  write(`users ${file.split("/").pop()!.replace(".java", "")}`, {
    kind: "imports",
    question: `Which files name a type or a member that ${file} declares, in the same package or in another one, with tests?`,
    project,
    ask: {
      codemap: [
        "query",
        "--json",
        "--recipe",
        "importers-of-file",
        "--params",
        `target=${file},row_limit=-1`,
      ],
    },
    unit: "files",
    answer: unique(by.map(([, from]) => from!)),
    found: FOUND,
    with_tests: true,
  });
}

const tests = new Set(
  all("method")
    .filter(([, , , , , words]) => TEST.test(words!))
    .map(([, file]) => file!),
);
function reached(file: string): string[] {
  const seen = new Set([file]);
  for (const one of seen)
    for (const [, by] of users.get(one) ?? []) seen.add(by!);
  return [...seen].filter((one) => tests.has(one));
}
const changed = inFixedOrder(
  [...users.keys()].filter((file) => !IS_TEST.test(file)),
  (file) => `affected ${file}`,
)
  .map((file) => [file, reached(file)] as const)
  .filter(([, by]) => by.length > 0 && by.length <= 40);
for (const [file, by] of changed.slice(0, 4)) {
  write(`affected ${file.split("/").pop()!.replace(".java", "")}`, {
    kind: "tests",
    question: `Which files with tests does a change in ${file} reach, over any number of uses?`,
    project,
    ask: { codemap: ["affected", file, "--json"] },
    unit: "files",
    answer: unique(by),
    found: `${FOUND}. A file reaches another one if it names a type or a member of it`,
    with_tests: true,
  });
}
console.log(`${project}: ${written} cases`);
