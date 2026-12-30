#!/usr/bin/env node
// Starts the program from the package of this platform. On Linux and macOS the
// program takes the place of Node.js, so nothing stays in between.
"use strict";

const {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readSync,
} = require("node:fs");
const manifest = require("../package.json");

const { platform, arch } = process;
const here = `${platform}-${arch}`;
const file = platform === "win32" ? "codemap.exe" : "codemap";

function resolve(path) {
  try {
    return require.resolve(path);
  } catch {
    return undefined;
  }
}

/** The loader that a program for glibc names in its first bytes. */
function missingLoader(program) {
  const start = Buffer.alloc(4096);
  const opened = openSync(program, "r");
  readSync(opened, start, 0, start.length, 0);
  closeSync(opened);
  const loader = /\/lib\w*\/ld[\w.-]+/.exec(start.toString("latin1"))?.[0];
  return loader && !existsSync(loader) ? loader : undefined;
}

function findProgram() {
  const names =
    platform === "linux" ? [`${here}-glibc`, `${here}-musl`] : [here];
  let loader;
  for (const name of names) {
    const program = resolve(`${manifest.name}-${name}/${file}`);
    if (!program) continue;
    loader = platform === "linux" ? missingLoader(program) : undefined;
    if (!loader) return program;
  }
  return fail(whyMissing(names, loader));
}

function whyMissing(names, loader) {
  const again = "Install codemap again on this machine";
  if (loader) {
    return `the installed program needs glibc, and this system has no ${loader}.\n${again}, for example with: npm install`;
  }
  const packages = Object.keys(manifest.optionalDependencies);
  const short = (name) => name.slice(manifest.name.length + 1);
  const wanted = packages.filter((name) => names.includes(short(name)));
  if (wanted.length === 0) {
    return `there is no program for ${here} yet. There is one for: ${packages.map(short).join(", ")}.\nIf you need another one, tell us: ${manifest.bugs.url}`;
  }
  const other = packages.find((name) => resolve(`${name}/package.json`));
  if (other) {
    return `it was installed for ${short(other)}, but this Node.js runs as ${here}${emulator()}.\n${again} with this Node.js, or use the Node.js that installed it.`;
  }
  const missing = wanted.map((name) => `${name}@${manifest.version}`);
  return `the package with its program is missing: ${missing.join(" or ")}.\nIt is an optional dependency, so an install goes on without it: with --omit=optional or --no-optional, or while the registry doesn't have it yet.\nInstall again. If that doesn't bring it, delete node_modules and the lockfile first, or remove codemap first if it is global: https://github.com/npm/cli/issues/4828`;
}

function emulator() {
  const isApple = require("node:os").cpus()[0]?.model.startsWith("Apple");
  return platform === "darwin" && arch === "x64" && isApple
    ? " (under Rosetta, on a Mac with Apple Silicon)"
    : "";
}

function fail(message) {
  console.error(`codemap: ${message}`);
  process.exit(1);
}

/** Without this right, Node.js would only abort with its own stack trace. */
function checkRight(program) {
  try {
    accessSync(program, constants.X_OK);
  } catch {
    fail(
      `${program} isn't allowed to run. Allow it with: chmod +x "${program}"\nIf it is still refused, its disk allows no programs (noexec): install codemap on another one.`,
    );
  }
}

function startBeside(program, args) {
  // Before the start, or a signal could end only this process.
  const isTerminal = require("node:tty").isatty(0);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      // A terminal sends Ctrl+C to both programs.
      if (signal !== "SIGINT" || !isTerminal) child.kill(signal);
    });
  }
  const child = require("node:child_process").spawn(program, args, {
    stdio: "inherit",
  });
  child.on("error", (error) =>
    fail(`can't start ${program}: ${error.message}`),
  );
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } else {
      process.exitCode = code;
    }
  });
}

const program = findProgram();
checkRight(program);
const args = process.argv.slice(2);
if (process.execve && platform !== "win32") {
  process.execve(program, [program, ...args]);
} else {
  startBeside(program, args);
}
