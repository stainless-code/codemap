import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ImpactResult } from "../application/impact-engine";
import { fixtureGitEnv } from "../test-helpers/git-env";

const indexTs = join(import.meta.dir, "..", "index.ts");

let root: string;

function down(target: string): string[] {
  const proc = Bun.spawnSync(
    [
      process.execPath,
      indexTs,
      "impact",
      target,
      "--direction",
      "down",
      "--depth",
      "0",
      "--json",
    ],
    {
      env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return (JSON.parse(proc.stdout.toString()) as ImpactResult).matches
    .map((m) => `${m.depth} ${m.name}`)
    .sort((a, b) => a.localeCompare(b));
}

function up(target: string, file: string): string[] {
  const proc = Bun.spawnSync(
    [
      process.execPath,
      indexTs,
      "impact",
      target,
      "--in",
      file,
      "--direction",
      "up",
      "--json",
    ],
    { env: { ...fixtureGitEnv(), CODEMAP_ROOT: root }, stdout: "pipe" },
  );
  return (JSON.parse(proc.stdout.toString()) as ImpactResult).matches
    .map((m) => `${m.name} ${m.file_path}`)
    .sort((a, b) => a.localeCompare(b));
}

const FILES: Record<string, string> = {
  "n1.ts": `export function next() { return stepOne(); }
export function onSave() { return stepOne(); }
export function load() { return stepOne(); }
export function stepOne() {}
`,
  "n2.ts": `export function next() { return stepTwo(); }
export function stepTwo() {}
`,
  "callback.ts": `export function handler(req: unknown, next: () => void) { return next(); }
export function destructured({ next }: { next(): void }) { next(); }
export function loop(all: (() => void)[]) { for (const next of all) next(); }
`,
  "constant.ts": `const next = makeNext();
export function top() { next(); }
export function local() { const onSave = useCallback(); onSave(); }
export function wrapped() { const load = memo(() => {}); load(); }
export function member(store: any) { const { next } = store; next(); }
export function onlyOne(store: any) { const { onSave } = store; onSave(); }
export function plain(store: any) { const stepTwo = store.pick(); stepTwo(); }
`,
  "roles-a.ts": `export const Roles = decorator();
`,
  "roles-b.ts": `export const Roles = decorator();
`,
  "cats-a.ts": `import { Roles } from "./roles-a";
export class CatsA { @Roles() create() {} }
export function cats() { return Roles(); }
`,
  "cats-b.ts": `import { Roles } from "./roles-b";
export class CatsB { @Roles() create() {} }
export function dogs() { return Roles(); }
`,
  "alias.ts": `import * as steps from "./n1";
export const stepOne = steps.stepOne;
`,
  "use-alias.ts": `import { stepOne } from "./alias";
export function viaAlias() { stepOne(); }
`,
  "same-name.ts": `export function reached() {}
export function first() {
  const callback = () => reached();
  return [1].map(callback);
}
export function each(callback: () => void) { callback(); }
`,
  "required.js": `function fromRequire() {
  const {
    load,
  } = require("./n1");
  load();
}
`,
  "imported.ts": `export async function fromImport() {
  const { load } = await import("./n1");
  load();
}
export function fromThen() {
  return import("./n1").then(({ load }) => load());
}
`,
  "raw.ts": `const config = (s: string) => inside(s);
function inside(s: string) { return s; }
export = config;
`,
  "use.ts": `import renamed from "./raw";
export function w() { renamed("z"); }
`,
  "use-ns.ts": `import * as ns from "./raw";
export function callNs() { ns("c"); }
`,
  "use-cjs.js": `const cjs = require("./raw");
export function callCjs() { cjs("d"); }
export function callInside() {
  const local = require("./raw");
  local("e");
}
const member = require("./raw").inside;
export function callMember() { member("f"); }
const made = wrap(require("./raw"));
export function callWrapped() { made("g"); }
`,
  "use-equals.ts": `import tsReq = require("./raw");
export function callEquals() { tsReq("b"); }
`,
  "use-two.ts": `export namespace A {
  import same = require("./raw");
  export function callA() { same("a"); }
}
export namespace B {
  import same = require("./n1");
  export function callB() { same("b"); }
}
`,
  "mixed.ts": `import { stepOne } from "./n1";
export function middleware(next: () => void) { stepOne(); next(); }
export class Router { reset() { stepLocal(); } }
export function stepLocal() {}
export function withMethodName(reset: () => void) { reset(); }
export function constMethodName() { const reset = useReset(); reset(); }
export function unimported() { const next = makeNext(); next(); }
`,
  "shadow.ts": `import { next } from "./n1";
export function shadowed(next: () => void) { next(); }
`,
  "renamed-import.ts": `import { load as original } from "./n1";
export function retry() { const load = withRetry(original); load(); }
`,
  "namespace.ts": `import * as one from "./n1";
export function fromNamespace() { const { next } = one; next(); }
`,
  "hook.ts": `export function useCopy() {
  const onCopy = () => copied();
  return { onCopy };
}
export function copied() {}
`,
  "other-copy.ts": `export function onCopy() {}
`,
  "view.ts": `import { useCopy } from "./hook";
export function view() { const { onCopy } = useCopy(); onCopy(); }
`,
  "lines.ts": `export function fromThenLines() {
  return import("./n1").then(
    ({ load }) => load(),
  );
}
`,
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "impact-values-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), "{}\n");
  for (const [name, source] of Object.entries(FILES)) {
    writeFileSync(join(root, "src", name), source);
  }
  const index = Bun.spawnSync([process.execPath, indexTs, "--full"], {
    env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (index.exitCode !== 0) throw new Error(index.stderr.toString());
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("impact down: a call to a value the index doesn't know", () => {
  it.each(["handler", "destructured", "loop"])(
    "lists what %s calls and ends there",
    (name) => {
      expect(down(name)).toEqual(["1 next"]);
    },
  );

  it("ends at a constant of the same file", () => {
    expect(down("top")).toEqual(["1 next"]);
    expect(down("local")).toEqual(["1 onSave", "1 useCallback"]);
    expect(down("wrapped")).toEqual(["1 load", "1 memo"]);
  });

  it("goes on from a destructured name that one function has", () => {
    expect(down("member")).toEqual(["1 next"]);
    expect(down("plain")).toEqual(["1 stepTwo", "1 store.pick"]);
    expect(down("onlyOne")).toEqual(["1 onSave", "2 stepOne"]);
  });

  it("takes no import for a parameter", () => {
    expect(down("middleware")).toEqual(["1 next", "1 stepOne"]);
    expect(down("shadowed")).toEqual(["1 next"]);
  });

  it("takes no method for a bare call", () => {
    expect(down("withMethodName")).toEqual(["1 reset"]);
    expect(down("constMethodName")).toEqual(["1 reset", "1 useReset"]);
  });

  it("takes only the names that the file imports for a constant", () => {
    expect(down("unimported")).toEqual(["1 makeNext", "1 next"]);
    expect(down("retry")).toContain("2 stepOne");
    expect(down("fromNamespace")).toContain("2 stepOne");
  });

  it("goes on from a destructured name whose module the file imports", () => {
    expect(down("view")).toContain("2 copied");
  });

  it.each(["fromRequire", "fromImport", "fromThen", "fromThenLines"])(
    "goes on when %s loads the value",
    (name) => {
      expect(down(name)).toContain("2 stepOne");
    },
  );
});

describe("impact: an export = function under another name", () => {
  it("finds its callers, and its callees from them", () => {
    expect(up("config", "src/raw.ts")).toEqual([
      "callCjs src/use-cjs.js",
      "callEquals src/use-equals.ts",
      "callInside src/use-cjs.js",
      "callNs src/use-ns.ts",
      "w src/use.ts",
    ]);
    for (const [caller, name] of [
      ["w", "renamed"],
      ["callNs", "ns"],
      ["callCjs", "cjs"],
      ["callEquals", "tsReq"],
    ]) {
      expect(down(caller!)).toEqual([`1 ${name}`, "2 inside"]);
    }
  });

  it("takes no guess when one name stands for two modules", () => {
    expect(up("config", "src/raw.ts").join()).not.toMatch(/callA|callB/);
  });

  it("renames the function without its other names", () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        indexTs,
        "rename",
        "config",
        "settings",
        "--dry-run",
        "--json",
      ],
      { env: { ...fixtureGitEnv(), CODEMAP_ROOT: root }, stdout: "pipe" },
    );
    const files = JSON.parse(proc.stdout.toString()).files as {
      file_path: string;
    }[];
    expect(files.map((file) => file.file_path)).toEqual(["src/raw.ts"]);
  });
});

describe("impact and a value with a shared name", () => {
  it("keeps constants of one name in two files apart", () => {
    expect(up("Roles", "src/roles-a.ts")).toEqual([
      "cats src/cats-a.ts",
      "create src/cats-a.ts",
    ]);
  });

  it("still follows a constant that is another name of the function", () => {
    expect(up("stepOne", "src/n1.ts")).toContain("viaAlias src/use-alias.ts");
  });

  it("takes a parameter for no call of the function with its name", () => {
    expect(up("reached", "src/same-name.ts")).toEqual([
      "callback src/same-name.ts",
    ]);
  });
});
