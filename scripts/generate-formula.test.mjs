import { afterEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import {
  generateFormula,
  renderFormula,
  tarballUrl,
} from "./generate-formula.mjs";

const SCRIPT = join(import.meta.dirname, "generate-formula.mjs");
const PAYLOAD = gzipSync(Buffer.from("fake codemap tarball bytes"));
const EXPECTED_SHA256 = createHash("sha256").update(PAYLOAD).digest("hex");

let server;
let serverHits = [];
let tempDirs = [];

afterEach(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    server = undefined;
  }
  serverHits = [];
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "generate-formula-test-"));
  tempDirs.push(dir);
  return dir;
}

async function startServer(handler) {
  serverHits = [];
  server = createServer((req, res) => {
    serverHits.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function servePayload(req, res) {
  res.writeHead(200, { "content-type": "application/octet-stream" });
  res.end(req.method === "HEAD" ? undefined : PAYLOAD);
}

async function runCli(args) {
  const child = spawn("node", [SCRIPT, ...args]);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const status = await new Promise((resolve) => {
    child.on("close", resolve);
  });
  return { status, stdout, stderr };
}

describe("tarballUrl", () => {
  it("builds the npm registry tarball URL for a version", () => {
    expect(tarballUrl("0.11.7")).toBe(
      "https://registry.npmjs.org/@stainless-code/codemap/-/codemap-0.11.7.tgz",
    );
    expect(tarballUrl("1.2.3", "http://127.0.0.1:1234/")).toBe(
      "http://127.0.0.1:1234/@stainless-code/codemap/-/codemap-1.2.3.tgz",
    );
  });
});

describe("renderFormula", () => {
  it("renders a Node formula whose test indexes a tiny project", () => {
    const text = renderFormula({
      version: "0.11.7",
      sha256: EXPECTED_SHA256,
      url: tarballUrl("0.11.7"),
    });

    expect(text).toContain("# frozen_string_literal: true\n");
    expect(text).toContain("class Codemap < Formula\n");
    expect(text).toContain(
      'desc "Local codebase intelligence for AI agents"\n',
    );
    expect(text).toContain('homepage "https://stainless-code.com/codemap"\n');
    expect(text).toContain('license "MIT"\n');
    expect(text).toContain(
      'url "https://registry.npmjs.org/@stainless-code/codemap/-/codemap-0.11.7.tgz"\n',
    );
    expect(text).toContain(`sha256 "${EXPECTED_SHA256}"\n`);
    expect(text.indexOf('url "')).toBeLessThan(text.indexOf('license "'));
    expect(text.indexOf('depends_on "python"')).toBeLessThan(
      text.indexOf('depends_on "node"'),
    );
    expect(text).toContain('require "macho"\n');
    expect(text).toContain('depends_on "node"\n');
    expect(text).toContain('depends_on "python" => :build\n');
    expect(text).toContain("preserve_rpath\n");
    expect(text).toContain('system "npm", "install", *std_npm_args\n');
    expect(text).toContain('bin.install_symlink libexec.glob("bin/*")\n');
    expect(text).toContain("Hardware::CPU.arm?");
    expect(text).toContain('libexec.glob("**/*#{foreign_arch}*.node")');
    expect(text).toContain("if OS.mac?\n");
    expect(text).toContain('libexec.glob("**/*darwin*.node")');
    expect(text).toContain("MachO.open(node_file)");
    expect(text).toContain(
      'macho.change_dylib_id("@rpath/#{node_file.basename}")\n',
    );
    expect(text).toContain("macho.codesign!\n");
    expect(text).toContain("macho.write!\n");
    expect(text).not.toContain("install_name_tool");
    expect(text).not.toContain("on_macos do");
    expect(text).toContain(
      'assert_match version.to_s, shell_output("#{bin}/codemap --version")\n',
    );
    expect(text).toContain('system bin/"codemap", "--full"\n');
    expect(text).toContain('assert_path_exists testpath/".codemap/index.db"\n');
    expect(text).toContain("SELECT name FROM symbols WHERE name = 'greet'");
    expect(text).toEndWith("end\n");
  });
});

describe("generateFormula with an injected download", () => {
  it("hashes the downloaded tarball and writes the formula", async () => {
    const dir = makeTempDir();
    const out = join(dir, "codemap.rb");
    const seenUrls = [];

    const result = await generateFormula({
      version: "0.11.7",
      out,
      downloadTarball: async (url) => {
        seenUrls.push(url);
        return PAYLOAD;
      },
    });

    expect(seenUrls).toEqual([
      "https://registry.npmjs.org/@stainless-code/codemap/-/codemap-0.11.7.tgz",
    ]);
    expect(result.version).toBe("0.11.7");
    expect(result.sha256).toBe(EXPECTED_SHA256);
    expect(result.url).toBe(seenUrls[0]);
    expect(result.dest).toBe(out);
    expect(readFileSync(out, "utf8")).toBe(result.text);
    expect(result.text).toContain(`sha256 "${EXPECTED_SHA256}"`);
  });

  it("refuses malformed versions before downloading", async () => {
    let downloads = 0;
    const downloadTarball = async () => {
      downloads++;
      return PAYLOAD;
    };
    const malformed = [
      "",
      "1.2",
      "v1.2.3",
      "latest",
      "01.2.3",
      "1.2.3-",
      "1.2.3 ",
      " 1.2.3",
      "1.2.3/../x",
      "../1.2.3",
      "1.2.3\n4.5.6",
      undefined,
    ];

    for (const version of malformed) {
      await expect(
        generateFormula({ version, downloadTarball }),
      ).rejects.toThrow(/invalid version/);
    }
    expect(downloads).toBe(0);
  });

  it("refuses a failed download", async () => {
    await expect(
      generateFormula({
        version: "1.2.3",
        downloadTarball: async () => {
          throw new Error("failed to download tarball (HTTP 404)");
        },
      }),
    ).rejects.toThrow(/failed to download/);
  });

  it("refuses an empty tarball", async () => {
    await expect(
      generateFormula({
        version: "1.2.3",
        downloadTarball: async () => new Uint8Array(0),
      }),
    ).rejects.toThrow(/empty/);
  });

  it("refuses a non-gzip tarball body", async () => {
    await expect(
      generateFormula({
        version: "1.2.3",
        downloadTarball: async () => Buffer.from("<html>not found</html>"),
      }),
    ).rejects.toThrow(/gzip/);
  });

  it("writes no file when the download is refused", async () => {
    const dir = makeTempDir();
    const out = join(dir, "codemap.rb");

    await expect(
      generateFormula({
        version: "1.2.3",
        out,
        downloadTarball: async () => new Uint8Array(0),
      }),
    ).rejects.toThrow(/empty/);
    expect(existsSync(out)).toBe(false);
  });
});

describe("generate-formula CLI against a fake tarball server", () => {
  it("writes a formula for the served tarball", async () => {
    const registry = await startServer(servePayload);
    const dir = makeTempDir();
    const out = join(dir, "codemap.rb");

    const result = await runCli([
      "--version",
      "1.2.3",
      "--registry",
      registry,
      "--out",
      out,
    ]);

    expect(result.status).toBe(0);
    expect(serverHits).toEqual([
      "GET /@stainless-code/codemap/-/codemap-1.2.3.tgz",
    ]);
    const text = readFileSync(out, "utf8");
    expect(text).toContain(`sha256 "${EXPECTED_SHA256}"\n`);
    expect(text).toContain(
      `url "${registry}/@stainless-code/codemap/-/codemap-1.2.3.tgz"\n`,
    );
  });

  it("prints the formula to stdout without --out", async () => {
    const registry = await startServer(servePayload);

    const result = await runCli(["--version", "1.2.3", "--registry", registry]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("class Codemap < Formula\n");
    expect(result.stdout).toContain(`sha256 "${EXPECTED_SHA256}"\n`);
  });

  it("refuses an HTTP error and writes no file", async () => {
    const registry = await startServer((req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    const dir = makeTempDir();
    const out = join(dir, "codemap.rb");

    const result = await runCli([
      "--version",
      "9.9.9",
      "--registry",
      registry,
      "--out",
      out,
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("failed to download");
    expect(result.stderr).toContain("404");
    expect(existsSync(out)).toBe(false);
  });

  it("refuses an empty 200 body and writes no file", async () => {
    const registry = await startServer((req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end();
    });
    const dir = makeTempDir();
    const out = join(dir, "codemap.rb");

    const result = await runCli([
      "--version",
      "1.2.3",
      "--registry",
      registry,
      "--out",
      out,
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("empty");
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a malformed version without downloading", async () => {
    const registry = await startServer(servePayload);

    const result = await runCli([
      "--version",
      "v1.2.3",
      "--registry",
      registry,
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("invalid version");
    expect(serverHits).toEqual([]);
  });

  it("refuses a missing --version", async () => {
    const result = await runCli([]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--version");
  });
});
