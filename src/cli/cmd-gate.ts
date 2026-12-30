import { parseArgs } from "node:util";

import {
  describeBrokenGates,
  describeGateChanges,
  describeGateCount,
  describeGateNotes,
} from "../application/gate-changes";
import {
  formatGateResult,
  GATE_FORMATS,
  STARTER_GATES_HINT,
} from "../application/gate-engine";
import {
  baseConfigError,
  readBaseLimits,
  readWorkingTreeLimits,
} from "../application/gate-limits";
import type { GateLimits } from "../application/gate-limits";
import { reportQueryFreshness } from "../application/query-freshness";
import { resolveStateDir } from "../application/state-dir";
import { runPreparedGate } from "../application/tool-handlers";
import { canonicalFsPath } from "../path-containment";
import { getCodemapConfig } from "../runtime";
import type { BootstrapCodemapOpts } from "./bootstrap-codemap";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitJsonError, emitJsonPayload } from "./emit-tool-result";

async function bootstrapWithLimits(
  opts: BootstrapCodemapOpts,
  ref: string | undefined,
): Promise<GateLimits> {
  if (ref === undefined) {
    await bootstrapCodemap(opts);
    return readWorkingTreeLimits(getCodemapConfig());
  }
  const root = canonicalFsPath(opts.root);
  const limits = await readBaseLimits(ref, {
    root,
    stateDir: resolveStateDir({ root, cliFlag: opts.stateDir }),
    configFile: opts.configFile,
  });
  const { sha, config } = limits.base;
  const userConfig = { ...config, autoIndex: true };
  await bootstrapCodemap({ ...opts, userConfig }).catch((error: unknown) => {
    throw baseConfigError(sha, error);
  });
  return limits;
}

export async function runGateCmd(
  opts: BootstrapCodemapOpts,
  args: string[],
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: codemap gate [--base <ref>] [--no-auto-index] [--json | --format sarif|annotations|markdown] [--list]
       codemap gate --init [--write] [--json]

Evaluate recipe or SQL gates declared in config.
  --base <ref>  Take the gates, their limits and the config from the merge base
                of <ref> and HEAD, so that a change can't move its own limits.
                Introduced and changed gates compare against the same commit.
  --no-auto-index  Read the existing index without refreshing it; warns when stale.
  --json   Print the result as JSON.
  --format <format>  json (same as --json), sarif, annotations, or markdown.
  --list   List configured gates and their recipe ID or SQL without running them.
  --init   Show gates to start with, what each one asks, and which of them the
           config has already. Writes nothing.
  --write  With --init: add them to config.json and keep everything else in it.
           Exits 1 if gates are missing in a config.ts or config.js, which
           you edit yourself.

Without --base, the config and recipes of the working tree count.

A gate counts all rows, also where the recipe shows only the first ones by
default. Where several rows are one finding, it counts findings: import cycles
in circular-imports, groups of copies in duplicates and clones. With the scope
introduced, a file that joins an old import cycle is named, but doesn't count.
A row_limit in the gate's own params stays, and the answer says when it cuts
rows. It also has the messages of \`codemap query\`, for example that a list is
unsafe. They don't change whether a gate passes.

Builds or refreshes the index before evaluating, like \`codemap query\`.
An error-level gate exits 1 when its count exceeds its max. A gate that can't
run, such as one with a broken query, fails and exits 1 whatever its level. The
other gates still run.`);
    return;
  }

  const formatJson = args.some(
    (arg, i) =>
      arg === "--format=json" || (arg === "--format" && args[i + 1] === "json"),
  );
  const json = args.includes("--json") || formatJson;
  const list = args.includes("--list");
  try {
    const { values } = parseArgs({
      args,
      options: {
        base: { type: "string" },
        json: { type: "boolean" },
        list: { type: "boolean" },
        format: { type: "string" },
        "no-auto-index": { type: "boolean" },
        init: { type: "boolean" },
        write: { type: "boolean" },
      },
    });
    if (values.base?.trim() === "")
      throw new Error("--base requires a non-empty ref.");

    const format = GATE_FORMATS.find(
      (candidate) => candidate === values.format,
    );
    if (values.format !== undefined && !formatJson && format === undefined)
      throw new Error(
        "--format requires json, sarif, annotations, or markdown.",
      );
    if (format !== undefined && (json || list))
      throw new Error("--format cannot be combined with --json or --list.");

    const { base, init = false, write = false } = values;
    if (write && !init) throw new Error("--write needs --init.");
    if (init) {
      const other = base ?? format ?? values["no-auto-index"];
      if (other !== undefined || list)
        throw new Error("--init takes only --write and --json.");
      const { runGateInit } = await import("./cmd-gate-init.js");
      return await runGateInit(opts, { write, json });
    }

    const limits = await bootstrapWithLimits(opts, base);

    if (list) {
      const entries = limits.gates.map(({ name, recipe, sql }) =>
        recipe !== undefined ? { name, recipe } : { name, sql },
      );
      if (json) emitJsonPayload(entries);
      else if (entries.length === 0)
        console.log(`No gates configured. ${STARTER_GATES_HINT}`);
      else
        for (const { name, recipe, sql } of entries) {
          console.log(
            recipe === undefined
              ? `${name}: SQL ${sql}`
              : `${name}: recipe ${recipe}`,
          );
        }
      return;
    }

    const outcome = await runPreparedGate(
      { base },
      {
        noAutoIndex: values["no-auto-index"] === true,
        noAutoIndexFlagName: "--no-auto-index",
        limits,
      },
    );
    reportQueryFreshness(outcome.freshness);
    const envelope = outcome.envelope;
    if (envelope.generalWarning !== undefined && format === undefined) {
      console.error(envelope.generalWarning);
    }
    if (json || format !== undefined) {
      for (const error of describeBrokenGates(envelope)) console.error(error);
    }
    if (format !== undefined) {
      const payload = formatGateResult(envelope, format);
      if (payload !== "") console.log(payload);
      if (envelope.status === "fail") process.exitCode = 1;
      return;
    }

    if (json) {
      emitJsonPayload(envelope);
    } else {
      console.log(`Gates: ${envelope.status}`);
      for (const gate of envelope.gates) {
        const verdict = `${gate.status}  ${gate.name} (${gate.level})`;
        if ("error" in gate) {
          console.log(`${verdict}  can't run: ${gate.error}`);
          continue;
        }
        console.log(`${verdict}  ${describeGateCount(gate)}`);
        for (const note of describeGateNotes(gate)) console.log(`  ${note}`);
        if (gate.status === "fail" && gate.message !== undefined)
          console.log(`  ${gate.message}`);
      }
      for (const line of describeGateChanges(envelope.changes))
        console.log(line);
    }
    if (envelope.status === "fail") process.exitCode = 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (json) emitJsonError(message);
    else {
      console.error(message);
      process.exitCode = 1;
    }
  }
}
