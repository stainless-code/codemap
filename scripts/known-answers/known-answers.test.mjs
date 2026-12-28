import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isJudged, judge, KINDS, readCodemap, whyWorse } from "./judge";

const known = (answer, rest = {}) => ({ unit: "functions", answer, ...rest });
const read = (reply, unit = "functions") =>
  readCodemap(JSON.stringify(reply), unit);
const caller = (file_path, name) => ({ file_path, name });

const onUnix = it.skipIf(process.platform === "win32");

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

  it("excuses a missing function only when a place names it or its line", () => {
    const place = { file_path: "a.ts", caller_name: "go", line_start: 3 };
    const reply = read({
      matches: [],
      warning: "Callers may be missing.",
      possible_calls: { places: [place], more_places: ["b.ts:12,45"] },
    });
    const answer = ["a.ts#A.go", "a.ts#A.run", "b.ts#x", ["b.ts#y", "b.ts:45"]];
    const score = judge(known(answer), reply);
    expect(score.warned).toEqual(["a.ts#A.go", "b.ts#y"]);
    expect(score.silent).toEqual(["a.ts#A.run", "b.ts#x"]);
  });

  it("excuses one item with one place, and none with a count", () => {
    const place = { file_path: "a.ts", caller_name: "go", line_start: 3 };
    const one = read({ matches: [], possible_calls: { places: [place] } });
    const twoMethods = judge(known(["a.ts#A.go", "a.ts#B.go"]), one);
    expect(twoMethods.warned).toEqual(["a.ts#A.go"]);
    expect(twoMethods.silent).toEqual(["a.ts#B.go"]);

    const passed_on = [{ name: "Box", first_use: "a.tsx:3", uses: 11 }];
    const same_name = [{ name: "Box", uses: 5 }];
    const counted = { matches: [], not_checked: { passed_on, same_name } };
    const files = { unit: "files", answer: ["a.tsx", "b.tsx", "c.tsx"] };
    const score = judge(files, read(counted, "files"));
    expect(score.warned).toEqual(["a.tsx"]);
    expect(score.silent).toEqual(["b.tsx", "c.tsx"]);
  });

  it("takes any name of one item and counts it once", () => {
    const reply = read([caller("a.tsx", "Link"), caller("a.tsx", "submit")]);
    const either = known([["a.tsx#Link", "a.tsx#submit"]]);
    expect(judge(either, reply)).toMatchObject({ right: 1, wrong: [] });
  });

  it("counts one listed function for one item only", () => {
    const answer = known(["a.ts#A.go", "a.ts#B.go"]);
    const bare = judge(answer, read([caller("a.ts", "go")]));
    expect(bare).toMatchObject({ right: 1, silent: ["a.ts#B.go"], wrong: [] });
    const named = read([caller("a.ts", "go"), caller("a.ts", "A.go")]);
    expect(judge(answer, named)).toMatchObject({ right: 2, silent: [] });
    const at = (line_start) => ({ ...caller("a.ts", "go"), line_start });
    expect(judge(answer, read([at(3), at(9)])).right).toBe(2);
    expect(judge(answer, read([at(3), at(3)])).right).toBe(1);
  });

  it("doesn't take a row that says it is no call for a caller", () => {
    const creator = { ...caller("a.ts", "App"), edge: "created_by" };
    const score = judge(known(["a.ts#App"]), read([creator]));
    expect(score).toMatchObject({ right: 0, silent: ["a.ts#App"], wrong: [] });
  });

  it("takes a use without a call for a place when callers are asked for", () => {
    const use = { file_path: "a.ts", line_start: 3, edge: "used_by" };
    const score = judge(known([["a.ts#A.go", "a.ts:3"]]), read([use]));
    expect(score).toMatchObject({ right: 0, warned: ["a.ts#A.go"], wrong: [] });
    const files = { unit: "files", answer: ["a.ts"] };
    expect(judge(files, read([use], "files")).right).toBe(1);
  });

  it("counts a place that a warning names twice only once", () => {
    const place = { file_path: "a.ts", caller_name: "go", line_start: 3 };
    const twice = read({ matches: [], possible_calls: [place, place] });
    const score = judge(known(["a.ts#A.go", "a.ts#B.go"]), twice);
    expect(score.warned).toEqual(["a.ts#A.go"]);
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

  it.each([
    "src/test-utils.ts",
    "src/testUtils.ts",
    "src/test-utils/render.ts",
    "cypress/login.ts",
  ])("counts %s as a test", (path) => {
    expect(isJudged(known([]), path)).toBe(false);
    expect(isJudged(known([]), "src/latest-utility.ts")).toBe(true);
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
    const entry = readJson(`cases/${file}`);
    const { kind, question, project, ask, unit, answer, found } = entry;
    expect(KINDS).toContain(kind);
    expect(projects).toContain(project);
    expect(["functions", "files", "lines", "names"]).toContain(unit);
    expect(question && found && ask.codemap.length > 0).toBeTruthy();
    const names = answer.map((item) => [item].flat()[0]);
    expect(new Set(names).size).toBe(names.length);
    expect(answer.flat().filter((item) => !isJudged(entry, item))).toEqual([]);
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
  const json = (path, value) =>
    writeFileSync(file(path), JSON.stringify(value));
  const runWith = (env, ...args) =>
    spawnSync(
      process.execPath,
      // prettier-ignore
      [join(import.meta.dirname, "run.ts"), "--data", folder, "--package", file("package"), ...args],
      { encoding: "utf8", env: { ...process.env, TMPDIR: folder, ...env } },
    );
  const run = (...args) => runWith({}, ...args);
  const saved = () =>
    JSON.parse(readFileSync(file("last-release.json"), "utf8"));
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
    json("projects.json", { small: { url: file("origin"), commit } });
    json("package/package.json", { version: "9.9.9" });
    const small = { kind: "uses", project: "small", unit: "names" };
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

  it("says when there is nothing to compare with", () => {
    const { status, stderr } = run();
    expect(status).toBe(2);
    expect(stderr).toContain("last-release.json to compare with");
  });

  it("ends with 1, names the case and keeps the old numbers when an answer gets worse", () => {
    answerWith(["one", "two"]);
    expect(run("--save").status).toBe(0);
    const good = {
      version: "9.9.9",
      cases: {
        fails: null,
        finds: { right: 2, warned: 0, silent: 0, wrong: 0 },
      },
    };
    expect(saved()).toEqual(good);
    expect(run().status).toBe(0);

    answerWith(["one", "three"]);
    const worse = run("--save");
    expect(worse.status).toBe(1);
    expect(worse.stdout).toContain(
      "WORSE than 9.9.9: finds: right 2 → 1, silent 0 → 1, wrong 0 → 1",
    );
    expect(worse.stdout).toContain("silent: two");
    expect(worse.stdout).toContain("fails: no answer: oops");
    expect(worse.stderr).toContain("Not saved.");
    expect(saved()).toEqual(good);

    expect(run("--save", "--accept-worse").status).toBe(0);
    expect(saved().cases.finds).toMatchObject({ right: 1, wrong: 1 });
  });

  it("prints null, not 0, when nothing was measured", () => {
    writeFileSync(file("package/dist/index.mjs"), "process.exit(1);");
    const { kinds, projects, worse } = JSON.parse(run("--json").stdout);
    expect(kinds.map(({ kind }) => kind)).toEqual(["uses", "total"]);
    expect(kinds[0]).toMatchObject({ "no answer": 2, "missing, SILENT": null });
    expect(projects).toEqual([{ project: "small", "index s": null }]);
    expect(worse).toEqual([{ id: "finds", why: "no answer" }]);
  });

  it("stops a question that takes too long", () => {
    const hang = `if (process.argv.at(-1) === "ask") setTimeout(() => {}, 60_000);`;
    writeFileSync(file("package/dist/index.mjs"), hang);
    const { stdout } = run("--timeout", "1");
    expect(stdout).toContain("finds: no answer: stopped after 1 s");
  });

  it("refuses a case of an unknown project", () => {
    json("cases/stray.json", { project: "nowhere" });
    const { status, stderr } = run();
    rmSync(file("cases/stray.json"));
    expect(status).toBe(2);
    expect(stderr).toContain("stray: no project nowhere, only small.");
  });

  onUnix("installs a tag each time and an exact version once", () => {
    answerWith([]);
    mkdirSync(file("bin"));
    const script = (name, text) =>
      writeFileSync(file("bin", name), `#!/bin/sh\n${text}\n`, {
        mode: 0o755,
      });
    script("sfw", 'exec "$@"');
    script(
      "npm",
      `echo "$6" >> "${file("installs")}"
mkdir -p "$5/node_modules/@stainless-code"
cp -R "${file("package")}" "$5/node_modules/@stainless-code/codemap"
echo {} > "$5/package-lock.json"`,
    );
    const PATH = `${file("bin")}:${process.env.PATH}`;
    for (const version of ["latest", "latest", "1.2.3", "1.2.3"]) {
      runWith({ PATH }, "--package", version);
    }
    expect(readFileSync(file("installs"), "utf8").split("\n")).toEqual([
      "@stainless-code/codemap@latest",
      "@stainless-code/codemap@latest",
      "@stainless-code/codemap@1.2.3",
      "",
    ]);
  });

  onUnix(
    "doesn't follow a link that somebody put in the place of its folder",
    () => {
      mkdirSync(file("victim/packages/1.2.3"), { recursive: true });
      renameSync(file("codemap-known-answers"), file("moved"));
      symlinkSync(file("victim"), file("codemap-known-answers"), "junction");
      const { status, stderr } = run("--package", "1.2.3");
      expect(status).toBe(2);
      expect(stderr).toContain("isn't a folder of yours");
      expect(existsSync(file("victim/packages/1.2.3"))).toBe(true);
    },
  );

  onUnix("doesn't follow such a link inside of its folder", () => {
    mkdirSync(file("victim/1.2.3"), { recursive: true });
    mkdirSync(file("codemap-known-answers"), { recursive: true });
    rmSync(file("codemap-known-answers/packages"), {
      recursive: true,
      force: true,
    });
    const link = file("codemap-known-answers/packages");
    symlinkSync(file("victim"), link, "junction");
    const { status, stderr } = run("--package", "1.2.3");
    expect(status).toBe(2);
    expect(stderr).toContain("isn't a folder of yours");
    expect(existsSync(file("victim/1.2.3"))).toBe(true);
  });
});
