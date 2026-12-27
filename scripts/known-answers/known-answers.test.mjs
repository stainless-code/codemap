import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { judge, readCodemap, whyWorse } from "./judge";

const known = (answer, rest = {}) => ({ unit: "functions", answer, ...rest });
const read = (reply, unit = "functions") =>
  readCodemap(JSON.stringify(reply), unit);
const caller = (file_path, name) => ({ file_path, name });

describe("judge", () => {
  it("counts right, silent and wrong items", () => {
    const reply = read({
      matches: [caller("a.ts", "go"), caller("b.ts", "x")],
    });
    expect(judge(known(["a.ts#A.go", "c.ts#C.run"]), reply)).toEqual({
      right: 1,
      warned: [],
      silent: ["c.ts#C.run"],
      wrong: ["b.ts#x"],
    });
  });

  it("calls a wrong item in a clean case wrong", () => {
    const reply = read({ matches: [caller("a.ts", "<module>")] });
    expect(judge(known([]), reply).wrong).toEqual(["a.ts#(top)"]);
  });

  it("doesn't fit a method of another file or a name that only ends alike", () => {
    const reply = read([caller("b.ts", "go"), caller("a.ts", "o")]);
    expect(judge(known(["a.ts#A.go"]), reply).silent).toEqual(["a.ts#A.go"]);
  });

  it("excuses a missing item only when the warning names its file", () => {
    const reply = read({
      matches: [],
      warning: "Callers may be missing.",
      possible_calls: { more_places: ["a.ts:12,45"], places_left_out: 9 },
      not_checked: { same_name: [{ name: "go", uses: 5 }] },
    });
    const score = judge(known(["a.ts#A.go", "b.ts#B.go"]), reply);
    expect(score.warned).toEqual(["a.ts#A.go"]);
    expect(score.silent).toEqual(["b.ts#B.go"]);
  });

  it("excuses as many items as a warning counts without a place", () => {
    const passed_on = [{ name: "go", first_use: "a.ts:3", uses: 2 }];
    const reply = read({ matches: [], not_checked: { passed_on } });
    const score = judge(known(["a.ts#a", "b.ts#b", "c.ts#c"]), reply);
    expect(score.warned).toEqual(["a.ts#a", "b.ts#b"]);
    expect(score.silent).toEqual(["c.ts#c"]);
  });

  it("takes any name of one item and counts it once", () => {
    const reply = read([caller("a.tsx", "Link"), caller("a.tsx", "submit")]);
    const either = known([["a.tsx#Link", "a.tsx#submit"]]);
    expect(judge(either, reply)).toMatchObject({ right: 1, wrong: [] });
  });

  it("judges tests and rows outside the case only when asked to", () => {
    const rows = [caller("src/a.test.ts", "x"), caller("lib/b.ts", "y")];
    const files = { unit: "files" };
    const wrong = (rest) =>
      judge(known([], { ...files, ...rest }), read(rows, "files")).wrong;
    expect(wrong({})).toEqual(["lib/b.ts"]);
    expect(wrong({ with_tests: true })).toHaveLength(2);
    expect(wrong({ only: "^src/" })).toEqual([]);
    expect(wrong({ among: ["src/c.ts"] })).toEqual([]);
  });

  it("refuses a reply without a list", () => {
    expect(() => read({ error: "unknown recipe" })).toThrow("no list");
  });
});

describe("whyWorse", () => {
  const before = { right: 2, warned: 1, silent: 1, wrong: 0 };

  it("names what got worse", () => {
    const now = { right: 1, warned: 0, silent: 2, wrong: 1 };
    expect(whyWorse(before, now)).toBe(
      "right 2 → 1, silent 1 → 2, wrong 0 → 1",
    );
    expect(whyWorse(before, null)).toBe("no answer");
  });

  it("accepts the same, better and new numbers", () => {
    expect(whyWorse(before, before)).toBeUndefined();
    expect(
      whyWorse(before, { ...before, warned: 2, silent: 0 }),
    ).toBeUndefined();
    expect(whyWorse(null, before)).toBeUndefined();
  });
});

describe("the cases", () => {
  const readJson = (file) =>
    JSON.parse(readFileSync(join(import.meta.dirname, file), "utf8"));
  const projects = Object.keys(readJson("projects.json"));

  it.each(readdirSync(join(import.meta.dirname, "cases")))("%s", (file) => {
    const { question, project, ask, unit, answer, found, among } = readJson(
      `cases/${file}`,
    );
    expect(projects).toContain(project);
    expect(["functions", "files", "lines", "names"]).toContain(unit);
    expect(question && found && ask.codemap.length > 0).toBeTruthy();
    const names = answer.map((item) => [item].flat()[0]);
    expect(new Set(names).size).toBe(names.length);
    if (among) expect(among).toEqual(expect.arrayContaining(answer.flat()));
  });
});

describe("run", () => {
  let folder = "";
  const file = (...path) => join(folder, ...path);
  const git = (...args) => {
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const result = spawnSync("git", [...identity, ...args], {
      cwd: file("origin"),
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const run = (...args) =>
    spawnSync(
      process.execPath,
      // prettier-ignore
      [join(import.meta.dirname, "run.ts"), "--data", folder, "--package", file("package"), ...args],
      { encoding: "utf8", env: { ...process.env, TMPDIR: folder } },
    );
  const answerWith = (names) => {
    const rows = names.map((name) => ({ name, file_path: "a.ts" }));
    const reply = `console.log(process.argv.at(-1) === "broken" ? "oops" : ${JSON.stringify(JSON.stringify(rows))});`;
    writeFileSync(file("package/dist/index.mjs"), reply);
  };

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "codemap-known-answers-test-"));
    for (const path of ["origin", "package/dist", "cases"]) {
      mkdirSync(file(path), { recursive: true });
    }
    writeFileSync(file("origin/a.ts"), "export const a = 1;\n");
    git("init", "-q");
    git("config", "uploadpack.allowAnySHA1InWant", "true");
    git("config", "uploadpack.allowFilter", "true");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    const commit = git("rev-parse", "HEAD");
    const json = (path, value) =>
      writeFileSync(file(path), JSON.stringify(value));
    json("projects.json", { small: { url: file("origin"), commit } });
    json("package/package.json", { version: "9.9.9" });
    const small = { project: "small", unit: "names" };
    json("cases/finds.json", {
      ...small,
      ask: { codemap: ["ask"] },
      answer: ["one", "two"],
    });
    json("cases/fails.json", {
      ...small,
      ask: { codemap: ["broken"] },
      answer: ["one"],
    });
  });

  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("ends with 1 and names the case when an answer gets worse", () => {
    answerWith(["one", "two"]);
    expect(run("--save").status).toBe(0);
    expect(JSON.parse(readFileSync(file("last-release.json"), "utf8"))).toEqual(
      {
        version: "9.9.9",
        cases: {
          fails: null,
          finds: { right: 2, warned: 0, silent: 0, wrong: 0 },
        },
      },
    );
    expect(run().status).toBe(0);

    answerWith(["one", "three"]);
    const worse = run();
    expect(worse.status).toBe(1);
    expect(worse.stdout).toContain(
      "WORSE than 9.9.9: finds: right 2 → 1, silent 0 → 1, wrong 0 → 1",
    );
    expect(worse.stdout).toContain("silent: two");
    expect(worse.stdout).toContain("fails: no answer: oops");
  });

  it("prints null, not 0, when nothing was measured", () => {
    writeFileSync(file("package/dist/index.mjs"), "process.exit(1);");
    const { projects, worse } = JSON.parse(run("--json").stdout);
    expect(projects[0]).toMatchObject({
      "no answer": 2,
      "missing, SILENT": null,
      "index s": null,
    });
    expect(worse).toEqual([{ id: "finds", why: "no answer" }]);
  });
});
