import { parseArgs } from "node:util";

import {
  describeGateChanges,
  describeGateCount,
} from "../application/gate-changes";
import { formatGateResult, GATE_FORMATS } from "../application/gate-engine";
import { baseConfigError, readBaseLimits } from "../application/gate-limits";
import type { GateLimitsLocation } from "../application/gate-limits";
import { reportQueryFreshness } from "../application/query-freshness";
import { resolveStateDir } from "../application/state-dir";
import { runPreparedGate } from "../application/tool-handlers";
import { canonicalFsPath } from "../path-containment";
import { getCodemapConfig } from "../runtime";
import type { BootstrapCodemapOpts } from "./bootstrap-codemap";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitJsonError, emitJsonPayload } from "./emit-tool-result";

function locateConfig({
  root,
  stateDir,
  configFile,
}: BootstrapCodemapOpts): GateLimitsLocation {
  const realRoot = canonicalFsPath(root);
  return {
    root: realRoot,
    stateDir: resolveStateDir({ root: realRoot, cliFlag: stateDir }),
    configFile,
  };
}

export async function runGateCmd(
  opts: BootstrapCodemapOpts,
  args: string[],
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: codemap gate [--base <ref>] [--no-auto-index] [--json | --format sarif|annotations|markdown] [--list]

Evaluate recipe or SQL gates declared in config.
  --base <ref>  Take the gates, their limits and the config from the merge base
                of <ref> and HEAD, so that a change can't move its own limits.
                Introduced and changed gates compare against the same commit.
  --no-auto-index  Read the existing index without refreshing it; warns when stale.
  --json   Print the result as JSON.
  --format <format>  json (same as --json), sarif, annotations, or markdown.
  --list   List configured gates and their recipe ID or SQL without running them.

Without --base, the config and recipes of the working tree count.

Builds or refreshes the index before evaluating, like \`codemap query\`.
An error-level gate exits 1 when its row count exceeds its max.`);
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

    const limits =
      values.base === undefined
        ? undefined
        : await readBaseLimits(values.base, locateConfig(opts));
    await bootstrapCodemap({ ...opts, userConfig: limits?.base.config }).catch(
      (error: unknown) => {
        throw limits === undefined
          ? error
          : baseConfigError(limits.base.sha, error);
      },
    );
    const { gates } = getCodemapConfig();

    if (list) {
      const entries = gates.map(({ name, recipe, sql }) =>
        recipe !== undefined ? { name, recipe } : { name, sql },
      );
      if (json) emitJsonPayload(entries);
      else if (entries.length === 0) console.log("No gates configured.");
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
      { base: values.base },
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
      for (const [index, gate] of envelope.gates.entries()) {
        console.log(
          `${gate.status}  ${gate.name} (${gate.level})  ${describeGateCount(gate)}`,
        );
        const message = gates[index]?.message;
        if (gate.status === "fail" && message !== undefined)
          console.log(`  ${message}`);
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
