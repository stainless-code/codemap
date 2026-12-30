import { afterEach, beforeEach } from "bun:test";
import { appendFileSync } from "node:fs";

let asked = 0;

/** A test asks the Rust program, as a command or as a server. */
export function noteStart(): void {
  asked++;
}

/**
 * For `count-outside.ts`: a test that never asks the Rust program says nothing
 * about it, also when it passes. One line for each test, `1` if it asked.
 */
export function noteEachTest(): void {
  const file = process.env["CODEMAP_ASKED"];
  if (file === undefined) return;
  beforeEach(() => {
    asked = 0;
  });
  afterEach(() => appendFileSync(file, asked > 0 ? "1\n" : "0\n"));
}
