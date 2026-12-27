import { readFileSync } from "node:fs";
import { isatty } from "node:tty";
import { parseArgs } from "node:util";

import { renderReports } from "../application/pr-comment-engine";
import type { TypedPaths } from "../typed-paths";

export function printPrCommentCmdHelp(): void {
  console.log(`Usage: codemap pr-comment <report>... [--json]

Write one Markdown comment for a pull request from one or more reports. It
always fits in a GitHub comment.

A report is a file with the output of one of these commands:
  codemap changes --json
  codemap gate --json
  codemap gate --format sarif
  codemap query --recipe <id> --format sarif

Args:
  <report>    Path of the file, or - for stdin. The comment has the reports in
              this order. Next to other reports, one of a project without gates
              is left out.

Flags:
  --json      Print {"markdown", "is_empty"}. is_empty is true when the reports
              say nothing about the change, for example when it touches only
              documentation and every gate passes.
  --help, -h  Show this help.

Examples:
  codemap changes --base origin/main --json > changes.json
  codemap gate --base origin/main --json > gates.json
  codemap pr-comment gates.json changes.json | gh pr comment <number> -F -

  codemap query -r deprecated-symbols --format sarif | codemap pr-comment -
`);
}

export function runPrCommentCmd(args: string[], typed: TypedPaths): void {
  if (args.includes("--help") || args.includes("-h")) {
    printPrCommentCmdHelp();
    return;
  }
  const json = args.includes("--json");
  try {
    const { positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: { json: { type: "boolean" } },
    });
    if (positionals.length === 0) {
      throw new Error("name at least one report, or - for stdin.");
    }
    const comment = renderReports(
      positionals.map((path) =>
        readReport(path === "-" ? path : typed.toOpen(path)),
      ),
    );
    console.log(json ? JSON.stringify(comment) : comment.markdown);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) console.log(JSON.stringify({ error: message }));
    else console.error(`codemap pr-comment: ${message}`);
    process.exitCode = 1;
  }
}

function readReport(path: string): unknown {
  const isStdin = path === "-";
  // External: in Node, `process.stdin` makes a pipe non-blocking, and then a late input reads as an error.
  if (isStdin && isatty(0)) {
    throw new Error("- reads a report from stdin, but nothing is piped to it.");
  }
  const text = readFileSync(isStdin ? 0 : path, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${isStdin ? "stdin" : path} isn't valid JSON: ${reason}`, {
      cause: error,
    });
  }
}
