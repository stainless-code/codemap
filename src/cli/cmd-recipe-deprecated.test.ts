import { beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";
import { tempDirs } from "../test-helpers/temp-dirs";

const indexTs = join(import.meta.dir, "..", "index.ts");
const tempDir = tempDirs();

let root: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    cwd: root,
    env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`${args.join(" ")}: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString();
}

interface Row {
  name: string;
  kind: string;
  uses: number | null;
  files: number | null;
  reason: string;
  file_path: string;
  line_start: number;
  defined_in: string;
  first_use: string | null;
  used_in: string | null;
  component: string | null;
}

const rows = (...args: string[]) =>
  JSON.parse(
    codemap(
      "query",
      "--format",
      "json",
      "--recipe",
      "deprecated-symbols",
      ...args,
    ),
  ) as Row[];

const files: Record<string, string> = {
  "package.json": "{}\n",
  "src/old.tsx": `/** @deprecated Use New. */
export function Old() {
  return null;
}

/** The old shape. @deprecated */
export type OldShape = { id: number };

/** @deprecated */
export const OLD_LIMIT = 10;

export const same = OLD_LIMIT + 1;

/** @deprecated */
export function countdown(n: number): number {
  return n > 0 ? countdown(n - 1) : 0;
}

/** @deprecated */
export function gone(): void {}

/** @deprecated */
export function apply(): void {}

/** Mentions \`@deprecated\` without being it. */
export const current = 1;

export interface Props {
  /** @deprecated Use label. */
  title?: string;
  label: string;
}

export type Options = Props & {
  /** @deprecated */
  onOld(): void;
};

export class Store {
  /** @deprecated */
  reset(): void {}
}

/** @deprecated */
export function partly(): void {}
partly();
`,
  "src/merged.ts": `/** @deprecated */
export interface Merged {
  a: string;
}

export interface Merged {
  b: string;
}

export const merged: Merged = { a: "", b: "" };
`,
  "src/loose.ts": `export interface Loose {
  /** @deprecated */
  before?: string
  after?: string
}
`,
  "src/index.ts": `export * from "./old";
`,
  "src/app.tsx": `import { Old, OLD_LIMIT } from "./old";
import type { OldShape } from "./index";

export function App(props: { run: () => void }) {
  const shape: OldShape = { id: OLD_LIMIT };
  props.run.apply(null);
  return (
    <div>
      <Old />
      <Old></Old>
    </div>
  );
}
`,
  "src/globals.d.ts": `/** @deprecated */
declare function ambient(): void;
`,
  "src/space.ts": `export namespace Space {
  /** @deprecated */
  export function inside(): void {}
}
ambient();
Space.inside();
`,
  "src/late.ts": `/** @deprecated */
export function late(): void {}
`,
  "src/load.ts": `export async function load() {
  const { late } = await import("./late");
  late();
}
`,
  "src/pass.ts": `import { OLD_LIMIT } from "./old";
import type { OldShape } from "./old";

export { OLD_LIMIT };
export type { OldShape };
`,
  "src/ns.ts": `import * as old from "./index";

export function read() {
  return old.OLD_LIMIT;
}

export { OLD_LIMIT } from "./old";
`,
  "src/wrapped.ts": `import * as old from "./old";

declare function wrap(value: unknown): { countdown(): number };

export const near = [wrap(old).countdown(), old?.OLD_LIMIT];
`,
  "src/outside.ts": `import { gone, partly } from "@elsewhere/old";

gone();
partly();
`,
};

beforeAll(() => {
  root = tempDir("codemap-deprecated-");
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), source);
  }
  codemap("--full");
});

describe("deprecated-symbols", () => {
  it("counts every kind of use, most used first, and says when it cannot", () => {
    expect(rows().map((r) => [r.name, r.kind, r.uses, r.reason])).toEqual([
      ["OLD_LIMIT", "const", 4, "used"],
      ["Old", "function", 2, "used"],
      ["Merged", "interface", 1, "used"],
      ["OldShape", "type", 1, "used"],
      ["partly", "function", 1, "unfollowed_import"],
      ["countdown", "function", 0, "unused"],
      ["apply", "function", 0, "unused"],
      ["ambient", "function", null, "global"],
      ["late", "function", null, "unfollowed_import"],
      ["Loose.before", "property", null, "member"],
      ["gone", "function", null, "unfollowed_import"],
      ["Props.title", "property", null, "member"],
      ["Options.onOld", "member", null, "member"],
      ["Store.reset", "method", null, "member"],
      ["Space.inside", "function", null, "member"],
    ]);
  });

  it("points at the declaration and at a first use", () => {
    expect(rows()[0]).toMatchObject({
      file_path: "src/old.tsx",
      line_start: 10,
      defined_in: "src/old.tsx:10",
      files: 4,
      first_use: "src/app.tsx:5",
      used_in: null,
      component: null,
    });
  });

  it("lists every place with what is around it", () => {
    expect(
      rows("--params", "places=true").map((r) => [
        r.name,
        `${r.file_path}:${r.line_start}`,
        r.used_in,
        r.component,
      ]),
    ).toEqual([
      ["OLD_LIMIT", "src/app.tsx:5", "App", "App"],
      ["OLD_LIMIT", "src/ns.ts:4", "read", null],
      ["OLD_LIMIT", "src/old.tsx:12", null, null],
      ["OLD_LIMIT", "src/wrapped.ts:5", null, null],
      ["Old", "src/app.tsx:9", "App", "App"],
      ["Old", "src/app.tsx:10", "App", "App"],
      ["Merged", "src/merged.ts:10", null, null],
      ["OldShape", "src/app.tsx:5", "App", "App"],
      ["partly", "src/old.tsx:46", null, null],
    ]);
  });

  it("saves a baseline that audit finds unchanged", () => {
    codemap(
      "query",
      "--save-baseline=before",
      "--recipe",
      "deprecated-symbols",
    );
    const audit = JSON.parse(
      codemap("audit", "--deprecated-baseline", "before", "--json"),
    ) as {
      deltas: { deprecated: { added: unknown[]; removed: unknown[] } };
    };
    expect(audit.deltas.deprecated).toMatchObject({ added: [], removed: [] });
  });

  it("is what the deprecated command runs", () => {
    expect(codemap("deprecated", "--format", "json")).toBe(
      codemap("query", "--format", "json", "--recipe", "deprecated-symbols"),
    );
  });
});
