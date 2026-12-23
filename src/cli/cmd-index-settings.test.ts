import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const indexTs = join(import.meta.dir, "..", "index.ts");
const LIMIT_MS = 60_000;

const copy = (name: string) => `export function ${name}(rows: any[]) {
  let sum = 0;
  const names: string[] = [];
  for (const row of rows) {
    if (row.x > 0 && row.y > 0) {
      sum += row.x * row.y * 2;
      names.push(row.name.trim().toLowerCase());
    } else if (row.x < 0) sum -= row.y * Math.abs(row.x);
  }
  return { sum, average: sum / names.length, label: names.join(", ") };
}
`;

let root: string;
const env = () => ({ ...process.env, CODEMAP_ROOT: root });

function write(path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const configure = (config: object) =>
  write(".codemap/config.json", JSON.stringify(config));

function git(...args: string[]): void {
  const flags = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
  // Without `env`, Bun hands down the variables of a Git hook that runs this test.
  const proc = Bun.spawnSync(["git", ...flags, ...args], {
    cwd: root,
    env: process.env,
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
}

function codemap(...args: string[]): { out: string; err: string } {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: env(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const err = proc.stderr.toString();
  if (proc.exitCode !== 0) throw new Error(`codemap ${args.join(" ")}: ${err}`);
  return { out: proc.stdout.toString(), err };
}

const COUNTS =
  "SELECT (SELECT COUNT(*) FROM clone_groups) AS clones, (SELECT COUNT(*) > 0 FROM source_fts) AS fts";
const query = () => {
  const { out, err } = codemap("query", "--json", COUNTS);
  return {
    ...(JSON.parse(out)[0] as { clones: number; fts: number }),
    rebuilt: err.includes("Auto-indexed (full)"),
  };
};

let edits = 0;
const edit = () =>
  write("src/edited.ts", `export const edited = ${(edits += 1)};\n`);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-settings-")));
  write(".gitignore", ".codemap/\n");
  write("src/a.ts", copy("a"));
  write("src/b.ts", copy("b"));
  edit();
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "one");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("--with-clones and --with-fts", () => {
  it(
    "last for the queries and updates after them",
    () => {
      codemap("--full", "--with-clones", "--with-fts");
      expect(query()).toEqual({ clones: 1, fts: 1, rebuilt: false });
      edit();
      expect(query()).toEqual({ clones: 1, fts: 1, rebuilt: false });
      codemap();
      codemap("--full");
      expect(query()).toEqual({ clones: 1, fts: 1, rebuilt: false });
    },
    LIMIT_MS,
  );

  it(
    "add to each other",
    () => {
      codemap("--with-clones");
      codemap("--with-fts");
      expect(query()).toEqual({ clones: 1, fts: 1, rebuilt: false });
    },
    LIMIT_MS,
  );

  it(
    "win against the config until that setting changes",
    () => {
      configure({ clones: { enabled: false }, fts5: false });
      codemap("--with-clones", "--with-fts");
      expect(query()).toEqual({ clones: 1, fts: 1, rebuilt: false });
      configure({ clones: { enabled: false, minTokens: 50 }, fts5: false });
      expect(query()).toEqual({ clones: 0, fts: 1, rebuilt: true });
      configure({ clones: { enabled: false, minTokens: 50 } });
      expect(query()).toEqual({ clones: 0, fts: 0, rebuilt: true });
    },
    LIMIT_MS,
  );

  it(
    "outlast an edit of the config that changes no setting",
    () => {
      configure({ clones: { enabled: false } });
      codemap("--with-clones");
      for (const clones of [
        { enabled: false, minTokens: 40 },
        { minTokens: 40, enabled: false },
      ]) {
        configure({ clones });
        expect(query()).toMatchObject({ clones: 1, rebuilt: false });
      }
    },
    LIMIT_MS,
  );

  it(
    "end when the config says off",
    () => {
      codemap("--with-clones", "--with-fts");
      configure({ clones: { enabled: false }, fts5: false });
      expect(query()).toEqual({ clones: 0, fts: 0, rebuilt: true });
    },
    LIMIT_MS,
  );

  it(
    "end when the config turns the setting on and off again",
    () => {
      codemap("--with-clones");
      configure({ clones: { enabled: true } });
      expect(query()).toMatchObject({ clones: 1 });
      configure({});
      expect(query()).toMatchObject({ clones: 0 });
    },
    LIMIT_MS,
  );
});

describe("clones and fts5 in the config", () => {
  it(
    "take effect with the next query",
    () => {
      codemap("--full");
      expect(query()).toEqual({ clones: 0, fts: 0, rebuilt: false });
      configure({ clones: { enabled: true }, fts5: true });
      expect(query()).toEqual({ clones: 1, fts: 1, rebuilt: true });
      configure({ clones: { enabled: true, minTokens: 5000 }, fts5: true });
      expect(query()).toEqual({ clones: 0, fts: 1, rebuilt: true });
      configure({});
      expect(query()).toEqual({ clones: 0, fts: 0, rebuilt: true });
      expect(query().rebuilt).toBe(false);
      configure({ clones: { minTokens: 50 } });
      expect(query()).toEqual({ clones: 0, fts: 0, rebuilt: false });
    },
    LIMIT_MS,
  );

  it.each(["not json", "{}", '{"configured":{}}'])(
    "work with an index whose record of them is %s",
    (record) => {
      codemap("--full");
      const db = new Database(join(root, ".codemap/index.db"));
      db.run("UPDATE meta SET value = ? WHERE key = 'index_settings'", [
        record,
      ]);
      db.close();
      expect(query()).toMatchObject({ clones: 0, fts: 0 });
      configure({ clones: { enabled: true } });
      expect(query()).toMatchObject({ clones: 1 });
    },
    LIMIT_MS,
  );
});

describe("a server that runs meanwhile", () => {
  async function withServer(
    use: (counts: () => Promise<{ clones: number; fts: number }>) => unknown,
  ): Promise<void> {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = String(probe.port);
    await probe.stop(true);
    const server = Bun.spawn(
      [process.execPath, indexTs, "serve", "--port", port],
      { env: env(), stderr: "pipe", stdout: "ignore" },
    );
    try {
      for await (const chunk of server.stderr) {
        if (new TextDecoder().decode(chunk).includes("listening")) break;
      }
      await use(async () => {
        const reply = await fetch(`http://127.0.0.1:${port}/tool/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sql: COUNTS }),
        });
        const [row] = (await reply.json()) as { clones: number; fts: number }[];
        return row!;
      });
    } finally {
      server.kill();
      await server.exited;
    }
  }

  it(
    "keeps what a command line run turned on",
    () =>
      withServer(async (counts) => {
        expect(await counts()).toEqual({ clones: 0, fts: 0 });
        codemap("--with-clones", "--with-fts");
        expect(await counts()).toEqual({ clones: 1, fts: 1 });
        edit();
        expect(await counts()).toEqual({ clones: 1, fts: 1 });
        expect(query().rebuilt).toBe(false);
      }),
    LIMIT_MS,
  );

  it(
    "follows an index that was built with a newer config",
    () =>
      withServer(async (counts) => {
        for (const [config, wanted] of [
          [
            { clones: { enabled: true }, fts5: true },
            { clones: 1, fts: 1 },
          ],
          [{}, { clones: 0, fts: 0 }],
        ] as const) {
          configure(config);
          expect(query()).toMatchObject(wanted);
          edit();
          expect(await counts()).toEqual(wanted);
          expect(query()).toEqual({ ...wanted, rebuilt: false });
        }
      }),
    LIMIT_MS,
  );
});
