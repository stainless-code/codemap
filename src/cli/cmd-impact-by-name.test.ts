import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import type { ImpactResult } from "../application/impact-answer";
import type { ExploreComposeResult } from "../application/trace-engine";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import { createRenameProject } from "../test-helpers/rename-project";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const FILES: Record<string, string> = {
  "package.json": "{}",

  "store.ts": `export function setDays() {}
export function sure() { setDays(); }
export function behindSure() { sure(); }`,
  "form.ts": `import { useStore } from "some-package";
const { setDays } = useStore();
export function onChange() { setDays(); }
export function page() { onChange(); }
export function both() { onChange(); behindBoth(); }
export function behindBoth() { onChange(); }`,
  "sure-too.ts": `import { sure } from "./store";
import { onChange } from "./form";
export function mixed() { onChange(); sure(); }`,

  "nightly.ts": `import type { Job } from "./job";
export class Nightly implements Job { start() {} }`,
  "job.ts": `export interface Job { start(): void; }
export function begin(job: Job) { job.start(); }`,
  "scheduler.ts": `import { useJobs } from "some-package";
const { begin } = useJobs();
export function schedule() { begin(); }`,

  "alias/hooks.ts": `export function save() {}
export function load() {}
export function keep() {}
export function late() {}
export function chained() {}
export function own() {}`,
  "alias/use.ts": `import { makeHooks } from "some-package";
const hooks = makeHooks();
const save = hooks.save;
export function viaProperty() { save(); }
const load = hooks["load"];
export function viaKey() { load(); }
export function viaLocal() { const keep = hooks.keep; keep(); }
let late;
export function start() { late = hooks.late; }
export function viaAssignment() { late(); }
const chained = makeHooks()?.all[0].chained.bind(hooks) ?? stop;
export function viaChain() { chained(); }`,
  "alias/own.ts": `const own = wrap(() => { hooks.own(); });
export function viaOwn() { own(); }`,
  "alias/filled.ts": `const filled = (exports["filled"] = function () { return filled(); });
export function viaFilled() { filled(); }`,

  "twins/first.ts": "export function twin() {} export function shared() {}",
  "twins/second.ts": "export function twin() {} export function shared() {}",
  "twins/use.ts": `import { makeHooks } from "some-package";
export function viaAlias() { const twin = makeHooks().twin; twin(); }
export function viaPattern() { const { twin } = makeHooks(); twin(); }
export function viaParameter(shared) { shared(); }`,
  "twins/many.ts": Array.from(
    { length: 6 },
    (_, n) =>
      `export function many${n}(hooks) { const { crowd } = hooks; crowd(); }`,
  ).join("\n"),
  "twins/crowd.ts": "export function crowd() {}",
  "twins/crowd-too.ts": "export function crowd() {}",

  "alone.ts": `export function alone() {}
export function callsAlone() { alone(); }`,
};

let project: ReturnType<typeof createRenameProject>;

const ask = async <T>(...args: string[]): Promise<T> =>
  JSON.parse((await project.run(args)).out) as T;

const impact = (target: string, ...args: string[]) =>
  ask<ImpactResult>("impact", target, "--direction", "up", "--json", ...args);

const rows = ({ matches }: Pick<ImpactResult, "matches">) =>
  matches.map(({ depth, edge, name, via_base, by_name }) =>
    [depth, edge, name, via_base && "via base", by_name && "by name"]
      .filter(Boolean)
      .join(" "),
  );

const CALLERS_OF_SET_DAYS = [
  "1 called_by sure",
  "1 called_by_name onChange by name",
  "2 called_by behindSure",
  "2 called_by mixed",
  "2 called_by page by name",
  "2 called_by both by name",
  "2 called_by behindBoth by name",
];

beforeAll(async () => {
  project = createRenameProject();
  await project.index(FILES);
});

afterAll(() => project.remove());

describe("callers that only have the name in common with the target", () => {
  it("are marked with the callers behind them, after the certain ones of the same step", async () => {
    expect(rows(await impact("setDays"))).toEqual(CALLERS_OF_SET_DAYS);
    expect(rows(await impact("setDays", "--in", "store.ts"))).toEqual(
      CALLERS_OF_SET_DAYS,
    );
  });

  it("are certain when the target is the local name itself", async () => {
    const result = await impact("setDays", "--in", "form.ts", "--depth", "1");
    expect(rows(result)).toEqual(["1 called_by onChange"]);
    expect(result.answer).not.toContain("by_name");
  });

  it("are certain when the project doesn't define the name", async () => {
    const result = await impact("useJobs");
    expect(rows(result)).toEqual(["1 called_by <module>"]);
    expect(result.answer).not.toContain("by_name");
  });

  it("come after the callers through an interface", async () => {
    expect(rows(await impact("start", "--in", "nightly.ts"))).toEqual([
      "1 called_via_base begin via base",
      "2 called_by_name schedule by name",
    ]);
  });

  it("aren't listed behind an interface that is left out", async () => {
    const { matches } = await impact(
      "start",
      "--in",
      "nightly.ts",
      "--skip-via-base",
    );
    expect(matches).toEqual([]);
  });

  it("are named at the start of the answer, which can still be complete", async () => {
    const { out } = await project.run([
      "impact",
      "setDays",
      "--direction",
      "up",
    ]);
    expect(out).toStartWith(
      "2 files define `setDays`: store.ts (1 caller), form.ts (0 callers). This covers all of them, `--in <file>` picks one (`in` over MCP and HTTP). `setDays` has 1 direct caller in 1 file. 1 more caller calls something with that name that codemap can't resolve, so it may be something else (`by_name`). codemap knows of no missing one.",
    );
    expect(out).toContain(`Direct callers:
store.ts
  2 sure: export function sure() { setDays(); }

Only the name fits, may call something else:
form.ts
  3 onChange: export function onChange() { setDays(); }

Callers, step 2:
store.ts behindSure
sure-too.ts mixed
form.ts page (by name), both (by name), behindBoth (by name)`);
    const { answer, summary } = await impact("begin");
    expect(answer).toContain(
      "`begin` has no certain direct caller. 1 caller calls something with that name",
    );
    expect(summary.terminated_by).toBe("exhausted");
  });

  it("aren't named when there are none", async () => {
    const result = await impact("alone");
    expect(rows(result)).toEqual(["1 called_by callsAlone"]);
    expect(result.answer).toBe(
      "`alone` has 1 direct caller in 1 file. codemap knows of no missing one.",
    );
  });

  it("have the mark in explore, over MCP and over HTTP", async () => {
    const { rows: neighbours } = await ask<ExploreComposeResult>(
      "explore",
      "setDays",
      "--in",
      "store.ts",
    );
    expect(
      neighbours.flatMap(({ name, by_name }) => (by_name ? [name] : [])),
    ).toEqual(["onChange"]);

    const args = { target: "setDays", direction: "up", format: "json" };
    const [mcp] = await askMcp(project.root, "impact", args);
    expect(rows(JSON.parse(mcp!) as ImpactResult)).toEqual(CALLERS_OF_SET_DAYS);
    const http = await askHttp(project.root, "impact", args);
    expect(rows(JSON.parse(http.body) as ImpactResult)).toEqual(
      CALLERS_OF_SET_DAYS,
    );
  });
});

describe("a function under a local name that comes from an object", () => {
  it.each([
    ["save", "viaProperty"],
    ["load", "viaKey"],
    ["keep", "viaLocal"],
    ["late", "viaAssignment"],
    ["chained", "viaChain"],
  ])("%s has the caller %s, by name", async (target, caller) => {
    expect(rows(await impact(target, "--in", "alias/hooks.ts"))).toEqual([
      `1 called_by_name ${caller} by name`,
    ]);
    expect(rows(await impact(target))).toEqual([
      `1 called_by_name ${caller} by name`,
    ]);
  });

  it("isn't found when only the function in the value uses the name", async () => {
    const { matches } = await impact("own", "--in", "alias/hooks.ts");
    expect(matches).toEqual([]);
  });

  it("is certain when the value itself is the function", async () => {
    const { matches } = await impact("filled");
    expect(matches.map(({ name, by_name }) => [name, by_name])).toContainEqual([
      "viaFilled",
      undefined,
    ]);
  });

  it("is a place to look at when several functions have the name", async () => {
    const { summary, possible_calls } = await impact(
      "twin",
      "--in",
      "twins/first.ts",
    );
    expect(summary.terminated_by).toBe("callers_may_be_missing");
    expect(
      possible_calls?.places.map(({ caller_name }) => caller_name),
    ).toEqual(["viaAlias", "viaPattern"]);
    const shared = await impact("shared", "--in", "twins/first.ts");
    expect(shared.summary.terminated_by).toBe("exhausted");
  });

  it("is counted when there are many such calls", async () => {
    const { summary, possible_calls, not_checked } = await impact(
      "crowd",
      "--in",
      "twins/crowd.ts",
    );
    expect(summary.terminated_by).toBe("not_everything_checked");
    expect(possible_calls).toBeUndefined();
    expect(not_checked).toEqual({ same_name: [{ name: "crowd", uses: 6 }] });
  });
});
