#!/usr/bin/env bun
/**
 * Installs the packed packages from a registry on this machine, as people will,
 * with each package manager that is there. Nothing is published.
 *
 *   bun npm/try-install.ts <out of npm/pack.ts>
 */
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { PACKAGE } from "./platforms";

interface Manifest {
  name: string;
  version: string;
}

const IS_WINDOWS = process.platform === "win32";

const WORKS = "installs and starts it";
const ABSENT = "not on this machine";

const MANAGERS: Record<string, { install: string[]; run: string[] }> = {
  npm: { install: ["install"], run: ["npx", "--no-install", "codemap"] },
  pnpm: { install: ["install"], run: ["pnpm", "exec", "codemap"] },
  yarn: { install: ["install"], run: ["yarn", "--silent", "codemap"] },
  bun: { install: ["install"], run: ["bun", "run", "codemap"] },
};

async function run(
  command: string[],
  cwd: string,
  env: Record<string, string> = {},
) {
  // On Windows, npm and the others are scripts that only a shell can start.
  const shell = IS_WINDOWS ? ["cmd", "/c"] : [];
  const child = Bun.spawn([...shell, ...command], {
    cwd,
    env: { ...process.env, ...env },
    stdin: "ignore",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  const said = `${stdout}${stderr}`.trim();
  return { exitCode, stdout: stdout.trim(), said };
}

async function packAll(folder: string, into: string) {
  const packed = new Map<string, { manifest: Manifest; bytes: Buffer }>();
  for (const name of readdirSync(folder)) {
    const from = join(folder, name);
    const { exitCode, stdout, said } = await run(
      ["npm", "pack", "--silent", "--pack-destination", into],
      from,
    );
    if (exitCode !== 0) throw new Error(`npm pack ${name}: ${said}`);
    const manifest = JSON.parse(
      readFileSync(join(from, "package.json"), "utf8"),
    ) as Manifest;
    const bytes = readFileSync(join(into, stdout.split("\n").at(-1)!));
    packed.set(manifest.name, { manifest, bytes });
  }
  return packed;
}

function serve(packed: Awaited<ReturnType<typeof packAll>>) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname.slice(1));
      const [name = "", file] = path.split("/-/");
      const found = packed.get(name);
      if (!found) return new Response("{}", { status: 404 });
      const { manifest, bytes } = found;
      if (file) return new Response(new Uint8Array(bytes));
      const { version } = manifest;
      const integrity = createHash("sha512").update(bytes).digest("base64");
      const dist = {
        tarball: `${url.origin}/${name}/-/${version}.tgz`,
        integrity: `sha512-${integrity}`,
        shasum: createHash("sha1").update(bytes).digest("hex"),
      };
      return Response.json({
        name,
        "dist-tags": { latest: version },
        versions: { [version]: { ...manifest, dist } },
        time: { [version]: "2026-01-01T00:00:00.000Z" },
      });
    },
  });
}

async function tryManager(
  name: string,
  work: string,
  registry: string,
  version: string,
) {
  const project = join(work, name);
  mkdirSync(project);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({
      name: "try",
      private: true,
      dependencies: { [PACKAGE]: version },
    }),
  );
  writeFileSync(join(project, ".npmrc"), `registry=${registry}\n`);
  const { install, run: start } = MANAGERS[name]!;
  const env = {
    npm_config_registry: registry,
    npm_config_cache: join(work, "cache"),
    YARN_REGISTRY: registry,
    YARN_CACHE_FOLDER: join(work, "yarn-cache"),
    BUN_INSTALL_CACHE_DIR: join(work, "bun-cache"),
    // Corepack would ask which version of yarn or pnpm to take.
    COREPACK_ENABLE_STRICT: "0",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  };
  if ((await run([name, "--version"], work, env)).exitCode !== 0) {
    return ABSENT;
  }
  const installed = await run([name, ...install], project, env);
  if (installed.exitCode !== 0) return `install failed: ${installed.said}`;
  const started = await run([...start, "--version"], project, env);
  return started.stdout === version ? WORKS : `it said: ${started.said}`;
}

const out = process.argv[2];
if (!out) {
  console.error("usage: bun npm/try-install.ts <out of npm/pack.ts>");
  process.exit(1);
}
const work = mkdtempSync(join(tmpdir(), "codemap-try-"));
try {
  const tarballs = join(work, "tarballs");
  mkdirSync(tarballs);
  const packed = await packAll(join(resolve(out), "npm"), tarballs);
  const { version } = packed.get(PACKAGE)!.manifest;
  using server = serve(packed);
  const tried = Object.keys(MANAGERS).map(async (name) => {
    const result = await tryManager(name, work, server.url.origin, version);
    console.log(`${name}: ${result}`);
    if (result !== WORKS && result !== ABSENT) process.exitCode = 1;
  });
  await Promise.all(tried);
} finally {
  rmSync(work, { recursive: true, force: true });
}
