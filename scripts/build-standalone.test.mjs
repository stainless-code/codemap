import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import packageJson from "../package.json" with { type: "json" };
import contract from "../release/contract.json" with { type: "json" };
import {
  archiveFileName,
  assertSha256,
  fetchBytesWithRetry,
  requestedTarget,
  runsOnTarget,
  standaloneTarget,
} from "./build-standalone.ts";

describe("standalone archive build", () => {
  it.each([
    ["darwin", "arm64", "codemap_1.2.3_darwin_arm64.tar.gz"],
    ["darwin", "x64", "codemap_1.2.3_darwin_amd64.tar.gz"],
    ["linux", "arm64", "codemap_1.2.3_linux_arm64.tar.gz"],
    ["linux", "x64", "codemap_1.2.3_linux_amd64.tar.gz"],
    ["win32", "x64", "codemap_1.2.3_windows_amd64.zip"],
  ])("builds %s-%s with a pinned Node runtime", (platform, arch, expected) => {
    const { file, nodeSha256 } = standaloneTarget(platform, arch);

    expect(archiveFileName(file, "1.2.3")).toBe(expected);
    expect(nodeSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("covers every platform in the contract", () => {
    const nodePlatform = { darwin: "darwin", linux: "linux", windows: "win32" };
    const nodeArch = { amd64: "x64", arm64: "arm64" };

    for (const { goos, goarch } of contract.archives) {
      const target = standaloneTarget(nodePlatform[goos], nodeArch[goarch]);
      expect(target).toMatchObject({ goos, goarch });
    }
  });

  it.each([
    ["linux", "x64", "prebuilds/linux-x64.node", true],
    ["linux", "x64", "parser.linux-x64-gnu.node", true],
    ["linux", "x64", "prebuilds/linuxmusl-x64.node", false],
    ["linux", "x64", "parser.linux-x64-musl.node", false],
    ["linux", "x64", "prebuilds/linux-arm64.node", false],
    ["darwin", "x64", "prebuilds/darwin-arm64.node", false],
    ["win32", "x64", "parser.win32-x64-msvc.node", true],
    ["win32", "x64", "prebuilds/darwin-x64.node", false],
    ["win32", "x64", "lib/index.js", true],
  ])("on %s-%s, keeps %s: %p", (platform, arch, file, expected) => {
    expect(runsOnTarget(file, platform, arch)).toBe(expected);
  });

  it("builds for this machine, or for a target named as in the contract", () => {
    expect(requestedTarget()).toEqual({
      platform: process.platform,
      arch: process.arch,
    });
    const windows = process.platform === "win32";
    const [own, ownTarget, other] = windows
      ? ["windows_amd64", { platform: "win32", arch: "x64" }, "darwin_arm64"]
      : [
          "darwin_arm64",
          { platform: "darwin", arch: "arm64" },
          "windows_amd64",
        ];
    expect(requestedTarget(own)).toEqual(ownTarget);
    expect(() => requestedTarget(other)).toThrow("can't be built on");
    for (const name of ["darwin", "darwin_arm64_x", "sunos_amd64", ""]) {
      expect(() => requestedTarget(name)).toThrow("Unknown target");
    }
  });

  it("refuses a platform that the contract does not list", () => {
    expect(() => standaloneTarget("sunos", "x64")).toThrow(
      "No standalone build for sunos-x64",
    );
  });

  it("refuses a download whose bytes do not match the pinned checksum", () => {
    const abc = new TextEncoder().encode("abc");
    const abcSha256 =
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    expect(() => assertSha256("node", abc, abcSha256)).not.toThrow();
    expect(() =>
      assertSha256("node", new TextEncoder().encode("abd"), abcSha256),
    ).toThrow("Checksum mismatch for node");
  });
});

describe.skipIf(process.platform === "win32")("release assets", () => {
  function collect(change = (_dir) => {}) {
    const work = mkdtempSync(join(tmpdir(), "codemap-assets-"));
    try {
      const built = join(work, "built");
      const names = contract.archives.map(({ file }) =>
        archiveFileName(file, packageJson.version),
      );
      for (const name of names) {
        const dir = join(built, name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, name), name);
        const sha256 = createHash("sha256").update(name).digest("hex");
        writeFileSync(join(dir, "checksums.txt"), `${sha256}  ${name}\n`);
      }
      change(join(built, names[0]), names[0]);
      const out = join(work, "assets");
      const { exitCode, stderr } = Bun.spawnSync([
        join(import.meta.dirname, "standalone/collect.sh"),
        built,
        out,
      ]);
      const listed =
        exitCode === 0
          ? readFileSync(join(out, "checksums.txt"), "utf8")
              .trim()
              .split("\n")
              .map((line) => line.split("  ")[1])
          : [];
      return { exitCode, stderr: stderr.toString(), listed, names };
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  it("lists every archive of the contract in one checksums file", () => {
    const { exitCode, listed, names } = collect();

    expect(exitCode).toBe(0);
    expect(listed.toSorted()).toEqual(names.toSorted());
  });

  it("fails when one archive is missing", () => {
    const { exitCode, stderr } = collect((dir) =>
      rmSync(dir, { recursive: true }),
    );

    expect(exitCode).toBe(1);
    expect(stderr).toContain("do not match release/contract.json");
  });

  it("fails when an archive changed after its build", () => {
    const { exitCode, stderr } = collect((dir, name) =>
      writeFileSync(join(dir, name), "changed"),
    );

    expect(exitCode).toBe(1);
    expect(stderr).toContain("checksum mismatch");
  });
});

describe("download retries", () => {
  async function flakyServer(failures, status = 500) {
    let hits = 0;
    const server = createServer((req, res) => {
      hits++;
      if (hits <= failures) {
        res.writeHead(status);
        res.end("try again");
        return;
      }
      res.writeHead(200);
      res.end("payload");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}/node.tar.gz`,
      hits: () => hits,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  it("succeeds after two 5xx answers from a local server", async () => {
    const flaky = await flakyServer(2);
    try {
      const bytes = await fetchBytesWithRetry(flaky.url, fetch, [1, 1, 1]);
      expect(new TextDecoder().decode(bytes)).toBe("payload");
      expect(flaky.hits()).toBe(3);
    } finally {
      await flaky.close();
    }
  });

  it("succeeds after two 429 answers from a local server", async () => {
    const flaky = await flakyServer(2, 429);
    try {
      const bytes = await fetchBytesWithRetry(flaky.url, fetch, [1, 1, 1]);
      expect(new TextDecoder().decode(bytes)).toBe("payload");
      expect(flaky.hits()).toBe(3);
    } finally {
      await flaky.close();
    }
  });

  it("does not retry a 404", async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      hits++;
      res.writeHead(404);
      res.end("no such release asset");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address();
      await expect(
        fetchBytesWithRetry(
          `http://127.0.0.1:${port}/missing.tar.gz`,
          fetch,
          [1, 1, 1],
        ),
      ).rejects.toThrow("HTTP 404");
      expect(hits).toBe(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("retries network errors and then gives up", async () => {
    let attempts = 0;
    const refusingFetch = async () => {
      attempts++;
      throw new TypeError("fetch failed: getaddrinfo ENOTFOUND nodejs.org");
    };
    await expect(
      fetchBytesWithRetry(
        "https://nodejs.org/x.tar.gz",
        refusingFetch,
        [1, 1, 1],
      ),
    ).rejects.toThrow("Download failed");
    expect(attempts).toBe(4);
  });
});
