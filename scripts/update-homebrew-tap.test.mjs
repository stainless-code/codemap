import { afterEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const SCRIPT = join(import.meta.dirname, "update-homebrew-tap.sh");
const PAYLOAD = gzipSync(Buffer.from("fake codemap tarball bytes"));
const EXPECTED_SHA256 = createHash("sha256").update(PAYLOAD).digest("hex");
const { version: VERSION } = JSON.parse(
  readFileSync(join(import.meta.dirname, "../package.json"), "utf8"),
);

let server;
let requestCount = 0;
let tempDirs = [];

afterEach(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    server = undefined;
  }
  requestCount = 0;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs = [];
});

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} exited ${result.status}: ${result.stdout}${result.stderr}`,
    );
  }
  return result;
}

async function startRegistry({ failFirst = 0, alwaysFail = false } = {}) {
  requestCount = 0;
  server = createServer((req, res) => {
    requestCount++;
    if (alwaysFail || requestCount <= failFirst) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(req.method === "HEAD" ? undefined : PAYLOAD);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function makeTapRemote() {
  const dir = mkdtempSync(join(tmpdir(), "update-homebrew-tap-test-"));
  tempDirs.push(dir);
  const remote = join(dir, "homebrew-tap.git");
  const seed = join(dir, "seed");

  run("git", ["init", "--bare", "-b", "main", remote]);
  run("git", ["clone", "--quiet", `file://${remote}`, seed]);
  run("git", ["-C", seed, "config", "user.name", "codemap tests"]);
  run("git", ["-C", seed, "config", "user.email", "codemap-tests@example.com"]);
  writeFileSync(join(seed, "README.md"), "# tap\n");
  run("git", ["-C", seed, "add", "README.md"]);
  run("git", ["-C", seed, "commit", "--quiet", "-m", "seed"]);
  run("git", ["-C", seed, "push", "--quiet", "origin", "HEAD:main"]);

  return { dir, remote };
}

function remoteCommitCount(remote) {
  const result = run("git", [
    "--git-dir",
    remote,
    "rev-list",
    "--count",
    "HEAD",
  ]);
  return Number(result.stdout.trim());
}

function remoteFile(remote, path) {
  const dir = mkdtempSync(join(tmpdir(), "update-homebrew-tap-check-"));
  tempDirs.push(dir);
  const clone = join(dir, "clone");
  run("git", ["clone", "--quiet", `file://${remote}`, clone]);
  const file = join(clone, path);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

async function runUpdate(env) {
  const child = spawn("bash", [SCRIPT], {
    env: {
      ...process.env,
      TAP_GITHUB_TOKEN: "",
      VERSION,
      WAIT_TIMEOUT_SECONDS: "30",
      POLL_INTERVAL_SECONDS: "0.2",
      ...env,
    },
  });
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

describe("scripts/update-homebrew-tap.sh", () => {
  it("pushes Formula/codemap.rb for the published version", async () => {
    const registry = await startRegistry();
    const { remote } = makeTapRemote();

    const result = await runUpdate({
      NPM_REGISTRY: registry,
      TAP_REMOTE_URL: `file://${remote}`,
    });

    expect(result.status).toBe(0);
    expect(remoteCommitCount(remote)).toBe(2);
    const formula = remoteFile(remote, "Formula/codemap.rb");
    expect(formula).toContain(`codemap-${VERSION}.tgz`);
    expect(formula).toContain(`sha256 "${EXPECTED_SHA256}"\n`);
    expect(formula).toContain("class Codemap < Formula\n");

    const verifyDir = mkdtempSync(
      join(tmpdir(), "update-homebrew-tap-verify-"),
    );
    tempDirs.push(verifyDir);
    const clone = join(verifyDir, "clone");
    run("git", ["clone", "--quiet", `file://${remote}`, clone]);
    const subject = run("git", [
      "-C",
      clone,
      "log",
      "-1",
      "--pretty=%s",
    ]).stdout.trim();
    expect(subject).toBe(`codemap ${VERSION}`);
  });

  it("changes nothing when run twice for one version", async () => {
    const registry = await startRegistry();
    const { remote } = makeTapRemote();
    const env = {
      NPM_REGISTRY: registry,
      TAP_REMOTE_URL: `file://${remote}`,
    };

    const first = await runUpdate(env);
    expect(first.status).toBe(0);
    const second = await runUpdate(env);

    expect(second.status).toBe(0);
    expect(`${second.stdout}${second.stderr}`).toContain("already carries");
    expect(remoteCommitCount(remote)).toBe(2);
  });

  it("rebases and pushes when another release reaches the tap first", async () => {
    const registry = await startRegistry();
    const { dir, remote } = makeTapRemote();
    writeFileSync(
      join(remote, "hooks", "pre-receive"),
      `#!/bin/sh
[ -f "${dir}/raced" ] && exit 0
touch "${dir}/raced"
unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_AUTHOR_NAME=other GIT_AUTHOR_EMAIL=other@example.com
export GIT_COMMITTER_NAME=other GIT_COMMITTER_EMAIL=other@example.com
other="$(git commit-tree "main^{tree}" -p main -m "verdict 1.0.0")"
git update-ref refs/heads/main "$other"
exit 1
`,
      { mode: 0o755 },
    );
    const home = join(dir, "home");
    mkdirSync(home);
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tuseConfigOnly = true\n");

    const result = await runUpdate({
      HOME: home,
      XDG_CONFIG_HOME: home,
      NPM_REGISTRY: registry,
      TAP_REMOTE_URL: `file://${remote}`,
    });

    expect(result.stderr).toContain("rejected");
    expect(result.status).toBe(0);
    expect(remoteCommitCount(remote)).toBe(3);
    expect(remoteFile(remote, "Formula/codemap.rb")).toContain(
      `codemap-${VERSION}.tgz`,
    );
  });

  it("waits for the tarball to become available", async () => {
    const registry = await startRegistry({ failFirst: 2 });
    const { remote } = makeTapRemote();

    const result = await runUpdate({
      NPM_REGISTRY: registry,
      TAP_REMOTE_URL: `file://${remote}`,
    });

    expect(result.status).toBe(0);
    expect(requestCount).toBeGreaterThan(2);
    expect(
      result.stdout.match(
        /waiting for npm to serve codemap .* of at most 30s/g,
      ),
    ).toHaveLength(2);
    expect(remoteFile(remote, "Formula/codemap.rb")).toContain(
      `sha256 "${EXPECTED_SHA256}"`,
    );
  });

  it("fails without pushing when the tarball never appears", async () => {
    const registry = await startRegistry({ alwaysFail: true });
    const { remote } = makeTapRemote();

    const result = await runUpdate({
      NPM_REGISTRY: registry,
      TAP_REMOTE_URL: `file://${remote}`,
      WAIT_TIMEOUT_SECONDS: "1",
    });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("timed out");
    expect(remoteCommitCount(remote)).toBe(1);
    expect(remoteFile(remote, "Formula/codemap.rb")).toBeNull();
  });

  it("stops at the first answer for a version that this checkout doesn't release", async () => {
    const registry = await startRegistry({ alwaysFail: true });
    const { remote } = makeTapRemote();

    const result = await runUpdate({
      VERSION: "9.9.9",
      NPM_REGISTRY: registry,
      TAP_REMOTE_URL: `file://${remote}`,
    });

    expect(result.status).toBe(1);
    expect(requestCount).toBe(1);
    expect(result.stderr).toContain("codemap 9.9.9 doesn't exist");
    expect(result.stderr).toContain(`this checkout releases ${VERSION}`);
    expect(remoteCommitCount(remote)).toBe(1);
  });

  it("prints a notice and succeeds when TAP_GITHUB_TOKEN is not set", async () => {
    const result = await runUpdate({
      TAP_REMOTE_URL: "https://github.com/stainless-code/homebrew-tap.git",
    });

    expect(result.status).toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain(
      "TAP_GITHUB_TOKEN is not set",
    );
    expect(`${result.stdout}${result.stderr}`).toContain("skipping");
  });

  it("refuses to run without a version", async () => {
    const result = await runUpdate({ VERSION: "" });

    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toContain("VERSION");
  });

  it("gives the token to github.com only, and to git only through the helper", async () => {
    const registry = await startRegistry();
    const dir = mkdtempSync(join(tmpdir(), "update-homebrew-tap-https-"));
    tempDirs.push(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const realGit = run("sh", ["-c", "command -v git"]).stdout.trim();
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh
echo "$@" >> "${dir}/args"
env | grep '^GIT_CONFIG' >> "${dir}/config"
case "$1" in clone) mkdir -p "$4" ;; esac
case "$*" in *" push "*)
  for host in github.com example.com; do
    echo "== $host"
    printf 'protocol=https\\nhost=%s\\n\\n' "$host" | "${realGit}" credential fill 2>&1
  done > "${dir}/credentials" ;;
esac
exit 0
`,
      { mode: 0o755 },
    );

    const result = await runUpdate({
      PATH: `${bin}:${process.env.PATH}`,
      TAP_GITHUB_TOKEN: "test-token-value",
      NPM_REGISTRY: registry,
      TAP_REMOTE_URL: "https://github.com/stainless-code/homebrew-tap.git",
    });

    expect(result.status).toBe(0);
    const args = readFileSync(join(dir, "args"), "utf8");
    expect(args).toContain("push origin HEAD:main");
    const [, github, other] = readFileSync(
      join(dir, "credentials"),
      "utf8",
    ).split(/^== .*$/m);
    expect(github).toContain("password=test-token-value");
    expect(other).not.toContain("test-token-value");
    for (const text of [
      args,
      readFileSync(join(dir, "config"), "utf8"),
      result.stdout,
      result.stderr,
    ]) {
      expect(text).not.toContain("test-token-value");
    }
  });
});
