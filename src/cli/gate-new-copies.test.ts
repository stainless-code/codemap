import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../..");
const cliEntry = join(repoRoot, "src/index.ts");

let root: string;

function blockLines(count: number, start = 0): string {
  return Array.from(
    { length: count },
    (_, i) =>
      `export const step${start + i} = runStep(${start + i}, ${start + i});`,
  ).join("\n");
}

const fullBlock = blockLines(16);

function git(...args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const result = Bun.spawnSync(["git", ...args], { cwd: root, env });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function commit(message: string) {
  git("add", "-A");
  git(
    "-c",
    "user.name=Gate Test",
    "-c",
    "user.email=gate@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    message,
  );
  return git("rev-parse", "HEAD");
}

function writeConfig(clonesEnabled: boolean) {
  mkdirSync(join(root, ".codemap"), { recursive: true });
  writeFileSync(
    join(root, ".codemap/config.json"),
    JSON.stringify({
      ...(clonesEnabled ? { clones: { enabled: true } } : {}),
      gates: [
        {
          name: "No new copies",
          recipe: "new-copies",
          params: { min_tokens: 8 },
          scope: "introduced",
          max: 0,
          level: "error",
        },
      ],
    }),
  );
}

function run(...args: string[]) {
  const result = Bun.spawnSync(
    [process.execPath, cliEntry, "--root", root, ...args],
    { env: { ...process.env } },
  );
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

function setup(baseFiles: Record<string, string>, clonesEnabled = true) {
  git("init");
  for (const [path, content] of Object.entries(baseFiles))
    writeFileSync(join(root, path), content);
  writeConfig(clonesEnabled);
  commit("base");
  return git("rev-parse", "HEAD");
}

function gate(base: string) {
  expect(run("--full").code).toBe(0);
  const result = run("gate", "--base", base, "--json");
  return { ...result, payload: JSON.parse(result.out) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-new-copies-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("fails a first copy and names the new file in SARIF", () => {
  const base = setup({ "a.ts": `${fullBlock}\n` });
  writeFileSync(
    join(root, "b.ts"),
    `export function wrapped() {\n${fullBlock}\n}\n`,
  );
  commit("add copy");
  const result = gate(base);
  expect(result.payload.error).toBeUndefined();
  expect(result.payload.status).toBe("fail");
  const rows = result.payload.gates[0].rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    file_path: "b.ts",
    line_start: 2,
    line_end: 17,
    another_file_path: "a.ts",
    another_line_start: 1,
    another_line_end: 16,
  });
  expect(rows[0].copied_tokens).toBeGreaterThan(8);

  const sarif = JSON.parse(
    run("gate", "--base", base, "--format", "sarif").out,
  );
  const uris = sarif.runs[0].results.map(
    (r: {
      locations: Array<{
        physicalLocation: { artifactLocation: { uri: string } };
      }>;
    }) => r.locations[0]?.physicalLocation.artifactLocation.uri,
  );
  expect(uris).toEqual(["b.ts"]);
}, 30_000);

it("fails a third copy", () => {
  const base = setup({ "a.ts": `${fullBlock}\n`, "m.ts": `${fullBlock}\n` });
  writeFileSync(join(root, "z.ts"), `${fullBlock}\n`);
  commit("third copy");
  const result = gate(base);
  expect(result.payload.status).toBe("fail");
  expect(result.payload.gates[0].rows).toHaveLength(1);
  expect(result.payload.gates[0].rows[0].file_path).toBe("z.ts");
}, 30_000);

it("fails a copy that gets longer and names the file that grew", () => {
  const base = setup({
    "a.ts": `${fullBlock}\n`,
    "b.ts": `${blockLines(8)}\n`,
  });
  writeFileSync(join(root, "b.ts"), `${fullBlock}\n`);
  commit("grow copy");
  const result = gate(base);
  expect(result.payload.status).toBe("fail");
  expect(result.payload.gates[0].rows).toHaveLength(1);
  expect(result.payload.gates[0].rows[0].file_path).toBe("b.ts");
}, 30_000);

it("counts a copy with a changed line in the middle as two blocks", () => {
  const base = setup({ "a.ts": `${fullBlock}\n` });
  writeFileSync(
    join(root, "b.ts"),
    `${fullBlock}\n`.replace("runStep(8, 8)", "runStep(8, 99)"),
  );
  commit("copy with a changed line");
  const result = gate(base);
  expect(result.payload.error).toBeUndefined();
  expect(result.payload.status).toBe("fail");
  expect(result.payload.gates[0].rows).toHaveLength(2);
}, 30_000);

it("keeps the signal id when lines above the block move", () => {
  const base = setup({ "a.ts": `${fullBlock}\n` });
  writeFileSync(
    join(root, "b.ts"),
    `export function wrapped() {\n${fullBlock}\n}\n`,
  );
  commit("add copy");
  const before = gate(base).payload.gates[0].rows;
  expect(before).toHaveLength(1);
  writeFileSync(
    join(root, "b.ts"),
    `\n\n\nexport function wrapped() {\n${fullBlock}\n}\n`,
  );
  commit("shift lines");
  const after = gate(base).payload.gates[0].rows;
  expect(after).toHaveLength(1);
  expect(after[0].line_start).toBe(before[0].line_start + 3);
  expect(after[0].signal_id).toBe(before[0].signal_id);
}, 30_000);

it("passes a renamed file holding an old copy", () => {
  const base = setup({ "a.ts": `${fullBlock}\n`, "old.ts": `${fullBlock}\n` });
  git("mv", "old.ts", "new.ts");
  commit("rename");
  const result = gate(base);
  expect(result.payload.error).toBeUndefined();
  expect(result.payload.status).toBe("pass");
  expect(result.payload.gates[0].count).toBe(0);
}, 30_000);

it("passes a bug fix inside one copy", () => {
  const base = setup({ "a.ts": `${fullBlock}\n`, "b.ts": `${fullBlock}\n` });
  writeFileSync(
    join(root, "b.ts"),
    `${fullBlock}\n`.replace("runStep(3, 3)", "runStep(3, 99)"),
  );
  commit("fix");
  const result = gate(base);
  expect(result.payload.error).toBeUndefined();
  expect(result.payload.status).toBe("pass");
}, 30_000);

it("passes a shorter copy", () => {
  const base = setup({ "a.ts": `${fullBlock}\n`, "b.ts": `${fullBlock}\n` });
  writeFileSync(join(root, "b.ts"), `${blockLines(9)}\n`);
  commit("shorten");
  const result = gate(base);
  expect(result.payload.status).toBe("pass");
}, 30_000);

it("passes lines that only move", () => {
  const lines = fullBlock.split("\n");
  const moved = [...lines.slice(8), ...lines.slice(0, 8)].join("\n");
  const base = setup({ "a.ts": `${fullBlock}\n`, "b.ts": `${fullBlock}\n` });
  writeFileSync(join(root, "b.ts"), `${moved}\n`);
  commit("move lines");
  const result = gate(base);
  expect(result.payload.status).toBe("pass");
}, 30_000);

it("passes old copies in the PR that turns clone detection on", () => {
  const base = setup(
    { "a.ts": `${fullBlock}\n`, "b.ts": `${fullBlock}\n` },
    false,
  );
  writeConfig(true);
  writeFileSync(join(root, "c.ts"), "export const other = 1;\n");
  commit("enable clones");
  const result = gate(base);
  expect(result.payload.error).toBeUndefined();
  expect(result.payload.status).toBe("pass");
}, 30_000);

it("fails a new copy in the PR that turns clone detection on", () => {
  const base = setup(
    { "a.ts": `${fullBlock}\n`, "b.ts": `${fullBlock}\n` },
    false,
  );
  writeConfig(true);
  writeFileSync(join(root, "z.ts"), `${fullBlock}\n`);
  commit("enable clones and copy");
  const result = gate(base);
  expect(result.payload.error).toBeUndefined();
  expect(result.payload.status).toBe("fail");
}, 30_000);

it("rebuilds a cached base snapshot that was built without token streams", () => {
  const base = setup(
    { "a.ts": `${fullBlock}\n`, "b.ts": `${fullBlock}\n` },
    false,
  );
  writeFileSync(
    join(root, ".codemap/config.json"),
    JSON.stringify({
      gates: [
        {
          name: "symbols",
          sql: "SELECT name FROM symbols WHERE name = 'step0'",
          scope: "introduced",
          level: "error",
        },
      ],
    }),
  );
  writeFileSync(join(root, "c.ts"), "export const other = 1;\n");
  commit("head");
  expect(run("--full").code).toBe(0);
  const first = run("gate", "--base", base, "--json");
  expect(JSON.parse(first.out).error).toBeUndefined();

  writeConfig(true);
  expect(run("--full").code).toBe(0);
  const result = run("gate", "--base", base, "--json");
  const payload = JSON.parse(result.out);
  expect(payload.error).toBeUndefined();
  expect(payload.status).toBe("pass");
}, 30_000);

it("reports clone detection being off instead of passing silently", () => {
  const base = setup({ "a.ts": `${fullBlock}\n` });
  writeConfig(false);
  writeFileSync(join(root, "b.ts"), `${fullBlock}\n`);
  commit("copy without clones");
  expect(run("--full").code).toBe(0);
  const result = run("gate", "--base", base, "--json");
  expect(result.code).toBe(1);
  const payload = JSON.parse(result.out);
  expect(payload.error).toBeUndefined();
  expect(payload.status).toBe("fail");
  expect(payload.gates[0].error).toMatch(/clone/i);
  expect(payload.gates[0].rows).toEqual([]);
}, 30_000);

it("fails only the new-copies gate when clones are off; other gates still report", () => {
  const base = setup({ "a.ts": `${fullBlock}\n` });
  writeFileSync(
    join(root, ".codemap/config.json"),
    JSON.stringify({
      gates: [
        {
          name: "No new copies",
          recipe: "new-copies",
          params: { min_tokens: 8 },
          scope: "introduced",
          max: 0,
          level: "error",
        },
        {
          name: "step0 exists",
          sql: "SELECT name, file_path FROM symbols WHERE name = 'step0'",
          max: 0,
          level: "error",
        },
      ],
    }),
  );
  writeFileSync(join(root, "b.ts"), `${fullBlock}\n`);
  commit("copy without clones");
  expect(run("--full").code).toBe(0);
  const result = run("gate", "--base", base, "--json");
  expect(result.code).toBe(1);
  const payload = JSON.parse(result.out);
  expect(payload.error).toBeUndefined();
  expect(payload.gates).toHaveLength(2);
  expect(payload.gates[0].error).toMatch(/clone/i);
  expect(payload.gates[1].status).toBe("fail");
  expect(payload.gates[1].count).toBeGreaterThan(0);
  const sarif = JSON.parse(
    run("gate", "--base", base, "--format", "sarif").out,
  );
  expect(sarif.runs[0].results.length).toBeGreaterThan(0);
}, 30_000);

it("fails a changed-scope new-copies gate when clones are off", () => {
  const base = setup({ "a.ts": `${fullBlock}\n` });
  writeFileSync(
    join(root, ".codemap/config.json"),
    JSON.stringify({
      gates: [
        {
          name: "Changed copies",
          recipe: "new-copies",
          params: { min_tokens: 8 },
          scope: "changed",
          max: 0,
          level: "error",
        },
      ],
    }),
  );
  writeFileSync(join(root, "b.ts"), `${fullBlock}\n`);
  commit("copy without clones");
  expect(run("--full").code).toBe(0);
  const result = run("gate", "--base", base, "--json");
  expect(result.code).toBe(1);
  const payload = JSON.parse(result.out);
  expect(payload.error).toBeUndefined();
  expect(payload.gates[0].error).toMatch(/clone/i);
}, 30_000);
