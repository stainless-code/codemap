import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import contract from "../release/contract.json" with { type: "json" };
import { ARCHIVES } from "./archives";
import { pack } from "./pack";
import { PACKAGE, PLATFORMS, packageName, programFile } from "./platforms";

const VERSION = "1.2.3";
const SKIPPED = PLATFORMS.find(({ required }) => !required)!;

// A release is packed on Linux.
describe.skipIf(process.platform === "win32")("a release", () => {
  const work = mkdtempSync(join(tmpdir(), "codemap-pack-"));
  const programs = join(work, "programs");
  const out = join(work, "out");
  const built = PLATFORMS.filter((platform) => platform !== SKIPPED);
  const release = { programs, out, version: VERSION, isPartial: false };
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  beforeAll(() => {
    for (const platform of built) {
      mkdirSync(join(programs, platform.target), { recursive: true });
      const file = join(programs, platform.target, programFile(platform));
      writeFileSync(file, platform.target, { mode: 0o644 });
    }
    pack(release);
  });

  const manifest = (folder: string) =>
    JSON.parse(readFileSync(join(out, "npm", folder, "package.json"), "utf8"));

  test("a platform without a program has no package, and nobody asks for it", () => {
    expect(readdirSync(join(out, "npm"))).toHaveLength(built.length + 1);
    expect(manifest("codemap").optionalDependencies).toEqual(
      Object.fromEntries(built.map((one) => [packageName(one), VERSION])),
    );
  });

  test("a package says where it runs, and its program can be started", () => {
    for (const platform of built) {
      const folder = packageName(platform).replace("@stainless-code/", "");
      const { os, cpu, libc, version } = manifest(folder);
      expect({ os, cpu, libc, version }).toEqual({
        os: [platform.os],
        cpu: [platform.cpu],
        libc: platform.libc && [platform.libc],
        version: VERSION,
      });
      const program = join(out, "npm", folder, programFile(platform));
      expect(readFileSync(program, "utf8")).toBe(platform.target);
      expect(statSync(program).mode & 0o111).toBe(0o111);
    }
  });

  test("archives have the names and members that the installers expect", () => {
    const archives = join(out, "archives");
    const expected = ARCHIVES.map(({ file, members }) => ({
      file: file.replace("{version}", VERSION),
      members: members.toSorted(),
    }));
    expect(readdirSync(archives).toSorted()).toEqual(
      [contract.checksums, ...expected.map(({ file }) => file)].toSorted(),
    );
    for (const { file, members } of expected) {
      const list = file.endsWith(".zip") ? ["unzip", "-Z1"] : ["tar", "-tzf"];
      const { stdout } = Bun.spawnSync([...list, join(archives, file)]);
      const names = stdout.toString().trim().split("\n");
      const top = new Set(names.map((name) => name.split("/")[0]!));
      expect([...top].toSorted()).toEqual(members);
    }
    const sums = expected.map(({ file }) => {
      const bytes = readFileSync(join(archives, file));
      return `${createHash("sha256").update(bytes).digest("hex")}  ${file}`;
    });
    const written = readFileSync(join(archives, contract.checksums), "utf8");
    expect(written.trim().split("\n").toSorted()).toEqual(sums.toSorted());
  });

  test("the formula names each archive with its checksum", () => {
    const formula = readFileSync(join(out, "codemap.rb"), "utf8");
    const sums = readFileSync(
      join(out, "archives", contract.checksums),
      "utf8",
    ).trim();
    for (const line of sums.split("\n")) {
      const [sha256, file] = line.split("  ");
      expect(formula.includes(`/${file}"\n      sha256 "${sha256}"`)).toBe(
        !file!.includes("windows"),
      );
    }
  });

  test("a small one has only the platforms of every release", () => {
    const small = join(work, "small");
    pack({ ...release, out: small, isSmall: true });
    const names = PLATFORMS.filter(({ required }) => required).map(packageName);
    const main = readFileSync(join(small, "npm/codemap/package.json"), "utf8");
    const { optionalDependencies } = JSON.parse(main);
    expect(Object.keys(optionalDependencies)).toEqual(names);
    expect(readdirSync(join(small, "npm"))).toHaveLength(names.length + 1);
  });

  test("it isn't packed without a required platform", () => {
    const empty = { ...release, programs: work, out: join(work, "none") };
    expect(() => pack(empty)).toThrow("has no program for");
  });

  test("the notices name the parsers and the C library", () => {
    const notices = readFileSync(
      join(out, "npm/codemap-darwin-arm64/THIRD-PARTY-LICENSES.txt"),
      "utf8",
    );
    for (const name of ["lightningcss ", "oxc_parser ", "musl "]) {
      expect(notices).toContain(`\n${name}`);
    }
    expect(manifest("codemap").name).toBe(PACKAGE);
  });
});
