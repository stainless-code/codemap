import { resolve } from "node:path";

import { CHANGE_FACTS } from "../application/change-facts-name.js";
import { unsupportedNodeMessage } from "../sqlite-db.js";
import {
  isOutcomeAlias,
  printOutcomeAliasHelp,
  resolveOutcomeAlias,
} from "./aliases.js";
import {
  parseBootstrapArgs,
  printCliUsage,
  printVersion,
  validateIndexModeArgs,
} from "./bootstrap.js";
import { emitJsonError } from "./emit-tool-result.js";

function exitOnParseError(
  message: string | undefined,
  hint?: string,
  exitCode = 1,
): never {
  console.error(message);
  if (hint !== undefined) console.error(hint);
  process.exit(exitCode);
}

function surviveClosedPipe(): void {
  // External: when a reader such as `head` stops early, the next write emits an error, and one without a listener ends the process.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") throw error;
  });
}

export async function main(): Promise<void> {
  surviveClosedPipe();
  const nodeProblem = unsupportedNodeMessage(
    process.versions.node ?? "",
    process.versions.bun !== undefined || typeof Bun !== "undefined",
  );
  if (nodeProblem !== null) {
    console.error(nodeProblem);
    process.exit(1);
  }

  const argv = process.argv.slice(2);
  const {
    root,
    isAboveHere,
    typed,
    configFile,
    stateDir,
    clonesCli,
    churnLinesCli,
    churnSinceCli,
    rest,
  } = parseBootstrapArgs(argv);

  if (isAboveHere && usesProject(rest)) {
    console.error(
      `codemap: the project is ${root}. For this folder alone, add --root .`,
    );
  }

  const { runVersionPin } = await import("./version-pin.js");
  await runVersionPin({ root, stateDir, isMcp: rest[0] === "mcp" });

  if (rest[0] === "--help" || rest[0] === "-h") {
    printCliUsage();
    return;
  }

  if (rest[0] === "--version" || rest[0] === "-V" || rest[0] === "version") {
    printVersion();
    return;
  }

  const { setQueryRecipesProjectRoot } =
    await import("../application/query-recipes.js");
  setQueryRecipesProjectRoot(root, stateDir);

  if (rest[0] && isOutcomeAlias(rest[0])) {
    if (rest.includes("--help") || rest.includes("-h")) {
      printOutcomeAliasHelp(rest[0]);
      return;
    }
    const rewritten = resolveOutcomeAlias(rest);
    if (rewritten) rest.splice(0, rest.length, ...rewritten);
  }

  if (rest[0] === "rename") {
    const { printRenameAliasHelp, resolveRenameAlias } =
      await import("./rename-alias.js");
    if (rest.includes("--help") || rest.includes("-h")) {
      printRenameAliasHelp();
      return;
    }
    const renameResult = resolveRenameAlias(rest);
    if (renameResult?.kind === "error") {
      console.error(renameResult.message);
      process.exitCode = 1;
      return;
    }
    if (renameResult?.kind === "rewrite") {
      rest.splice(0, rest.length, ...renameResult.argv);
    }
  }

  if (rest[0] === "agents") {
    const { runAgentsCmd } = await import("./cmd-agents.js");
    const isAsAsked = await runAgentsCmd(root, rest.slice(1));
    if (!isAsAsked) process.exitCode = 1;
    return;
  }

  if (rest[0] === "skill" || rest[0] === "rule") {
    const {
      parseAgentContentRest,
      printAgentContentCmdHelp,
      runAgentContentCmd,
    } = await import("./cmd-skill.js");
    const parsed = parseAgentContentRest(rest);
    if (parsed.kind === "help") {
      printAgentContentCmdHelp(parsed.verb);
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    runAgentContentCmd(parsed.verb, {
      topic: parsed.topic,
      full: parsed.full,
    });
    return;
  }

  if (rest[0] === "recipes") {
    const { runRecipesCmd } = await import("./cmd-recipes.js");
    runRecipesCmd({ root, stateDir }, rest.slice(1));
    return;
  }

  validateIndexModeArgs(rest);

  if (rest[0] === "context") {
    const { parseContextRest, printContextCmdHelp, runContextCmd } =
      await import("./cmd-context.js");
    const parsed = parseContextRest(rest);
    if (parsed.kind === "help") {
      printContextCmdHelp();
      return;
    }
    if (parsed.kind === "error") {
      emitJsonError(parsed.message);
      return;
    }
    await runContextCmd({
      root,
      configFile,
      stateDir,
      compact: parsed.compact,
      intent: parsed.intent,
      includeSnippets: parsed.includeSnippets,
      includeCodebaseMap: parsed.includeCodebaseMap,
    });
    return;
  }

  if (rest[0] === "show") {
    const { parseShowRest, printShowCmdHelp, runShowCmd } =
      await import("./cmd-show.js");
    const { readTypedQuery } =
      await import("../application/search-query-parser.js");
    const parsed = parseShowRest(rest);
    if (parsed.kind === "help") {
      printShowCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runShowCmd({
      root,
      configFile,
      stateDir,
      name: parsed.name,
      kind: parsed.kindFilter,
      inPath: parsed.inPath && typed.inProject(parsed.inPath),
      query: parsed.query && readTypedQuery(parsed.query, typed),
      printSql: parsed.printSql,
      source: parsed.source,
      json: parsed.json,
    });
    return;
  }

  if (rest[0] === "search") {
    const { parseSearchRest, printSearchCmdHelp, runSearchCmd } =
      await import("./cmd-search.js");
    const parsed = parseSearchRest(rest);
    if (parsed.kind === "help") {
      printSearchCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runSearchCmd({
      root,
      configFile,
      stateDir,
      ...parsed,
      inPath: parsed.inPath && typed.inProject(parsed.inPath),
    });
    return;
  }

  if (rest[0] === "mcp") {
    const { parseMcpRest, printMcpCmdHelp, runMcpCmd } =
      await import("./cmd-mcp.js");
    const parsed = parseMcpRest(rest);
    if (parsed.kind === "help") {
      printMcpCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runMcpCmd({
      root,
      isAboveHere,
      configFile,
      stateDir,
      watch: parsed.watch,
      debounceMs: parsed.debounceMs,
    });
    return;
  }

  if (rest[0] === "watch") {
    const { parseWatchRest, printWatchCmdHelp, runWatchCmd } =
      await import("./cmd-watch.js");
    const parsed = parseWatchRest(rest);
    if (parsed.kind === "help") {
      printWatchCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runWatchCmd({
      root,
      configFile,
      stateDir,
      debounceMs: parsed.debounceMs,
      quiet: parsed.quiet,
    });
    return;
  }

  if (rest[0] === "serve") {
    const { parseServeRest, printServeCmdHelp, runServeCmd } =
      await import("./cmd-serve.js");
    const parsed = parseServeRest(rest);
    if (parsed.kind === "help") {
      printServeCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runServeCmd({
      root,
      configFile,
      stateDir,
      host: parsed.host,
      port: parsed.port,
      token: parsed.token,
      watch: parsed.watch,
      debounceMs: parsed.debounceMs,
    });
    return;
  }

  if (rest[0] === "impact") {
    const { parseImpactRest, printImpactCmdHelp, runImpactCmd } =
      await import("./cmd-impact.js");
    const parsed = parseImpactRest(rest);
    if (parsed.kind === "help") {
      printImpactCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runImpactCmd({
      root,
      configFile,
      stateDir,
      target: typed.inProjectIfFile(parsed.target),
      direction: parsed.direction,
      via: parsed.via,
      depth: parsed.depth,
      limit: parsed.limit,
      inPath: parsed.inPath && typed.inProject(parsed.inPath),
      skipViaBase: parsed.skipViaBase,
      summary: parsed.summary,
      json: parsed.json,
    });
    return;
  }

  if (rest[0] === "affected") {
    const { parseAffectedRest, printAffectedCmdHelp, runAffectedFromParsed } =
      await import("./cmd-affected.js");
    const parsed = parseAffectedRest(rest);
    if (parsed.kind === "help") {
      printAffectedCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runAffectedFromParsed({
      root,
      configFile,
      stateDir,
      typed,
      parsed,
    });
    return;
  }

  if (rest[0] === "apply") {
    const { parseApplyRest, printApplyCmdHelp, runApplyCmd } =
      await import("./cmd-apply.js");
    const { readTypedParams } = await import("../application/recipe-params.js");
    const parsed = parseApplyRest(rest);
    if (parsed.kind === "help") {
      printApplyCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runApplyCmd({
      root,
      configFile,
      stateDir,
      recipeId: parsed.recipeId,
      params: readTypedParams(parsed.params, typed),
      dryRun: parsed.dryRun,
      yes: parsed.yes,
      force: parsed.force,
      json: parsed.json,
      rowsPath: parsed.rowsPath && typed.toOpen(parsed.rowsPath),
      untilEmpty: parsed.untilEmpty,
      maxPasses: parsed.maxPasses,
      commitMessage: parsed.commitMessage,
    });
    return;
  }

  if (rest[0] === "gate") {
    const { runGateCmd } = await import("./cmd-gate.js");
    await runGateCmd({ root, configFile, stateDir }, rest.slice(1));
    return;
  }

  if (rest[0] === "verify") {
    const { parseVerifyRest, printVerifyCmdHelp, runVerifyCmd } =
      await import("./cmd-verify.js");
    const parsed = parseVerifyRest(rest);
    if (parsed.kind === "help") {
      printVerifyCmdHelp();
      return;
    }
    if (parsed.kind === "error")
      exitOnParseError(
        parsed.message,
        "Run codemap verify --help for usage.",
        2,
      );
    await runVerifyCmd({
      root,
      configFile,
      stateDir,
      surface: typed.toOpen(parsed.surface),
      cites: parsed.cites,
      docs: parsed.docs.map(typed.toOpen),
      json: parsed.json,
      noAutoIndex: parsed.noAutoIndex,
    });
    return;
  }

  if (rest[0] === CHANGE_FACTS) {
    const { parseChangesRest, printChangesCmdHelp, runChangesCmd } =
      await import("./cmd-changes.js");
    const parsed = parseChangesRest(rest);
    if (parsed.kind === "help") {
      printChangesCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runChangesCmd({ root, configFile, stateDir, ...parsed });
    return;
  }

  if (rest[0] === "pr-comment") {
    const { runPrCommentCmd } = await import("./cmd-pr-comment.js");
    runPrCommentCmd(rest.slice(1), typed);
    return;
  }

  if (rest[0] === "ingest-coverage") {
    const {
      parseIngestCoverageRest,
      printIngestCoverageCmdHelp,
      runIngestCoverageCmd,
    } = await import("./cmd-ingest-coverage.js");
    const parsed = parseIngestCoverageRest(rest);
    if (parsed.kind === "help") {
      printIngestCoverageCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runIngestCoverageCmd({
      root,
      configFile,
      stateDir,
      path: resolve(typed.toOpen(parsed.path)),
      json: parsed.json,
      runtime: parsed.runtime,
    });
    return;
  }

  if (rest[0] === "trace") {
    const { parseTraceRest, printTraceCmdHelp, runTraceCmd } =
      await import("./cmd-composers.js");
    const parsed = parseTraceRest(rest);
    if (parsed.kind === "help") {
      printTraceCmdHelp();
      return;
    }
    if (parsed.kind === "error") {
      emitJsonError(parsed.message);
      return;
    }
    await runTraceCmd({
      root,
      configFile,
      stateDir,
      from: parsed.from,
      to: parsed.to,
      maxDepth: parsed.maxDepth,
      via: parsed.via,
      budgetChars: parsed.budgetChars,
      compact: parsed.compact,
    });
    return;
  }

  if (rest[0] === "explore") {
    const { parseExploreRest, printExploreCmdHelp, runExploreCmd } =
      await import("./cmd-composers.js");
    const parsed = parseExploreRest(rest);
    if (parsed.kind === "help") {
      printExploreCmdHelp();
      return;
    }
    if (parsed.kind === "error") {
      emitJsonError(parsed.message);
      return;
    }
    await runExploreCmd({
      root,
      configFile,
      stateDir,
      names: parsed.names,
      inPath: parsed.inPath && typed.inProject(parsed.inPath),
      depth: parsed.depth,
      kindFilter: parsed.kindFilter,
      budgetChars: parsed.budgetChars,
      compact: parsed.compact,
    });
    return;
  }

  if (rest[0] === "file") {
    const { parseFileRest, printFileCmdHelp, runFileCmd } =
      await import("./cmd-resource.js");
    const parsed = parseFileRest(rest);
    if (parsed.kind === "help") {
      printFileCmdHelp();
      return;
    }
    if (parsed.kind === "error") {
      emitJsonError(parsed.message);
      return;
    }
    await runFileCmd({
      root,
      configFile,
      stateDir,
      path: typed.inProject(parsed.path),
      compact: parsed.compact,
    });
    return;
  }

  if (rest[0] === "schema") {
    const { parseSchemaRest, printSchemaCmdHelp, runSchemaCmd } =
      await import("./cmd-resource.js");
    const parsed = parseSchemaRest(rest);
    if (parsed.kind === "help") {
      printSchemaCmdHelp();
      return;
    }
    if (parsed.kind === "error") {
      emitJsonError(parsed.message);
      return;
    }
    await runSchemaCmd({
      root,
      configFile,
      stateDir,
      compact: parsed.compact,
    });
    return;
  }

  if (rest[0] === "query" && rest[1] === "batch") {
    const { parseQueryBatchRest, printQueryBatchCmdHelp, runQueryBatchCmd } =
      await import("./cmd-query-batch.js");
    const parsed = parseQueryBatchRest(rest);
    if (parsed.kind === "help") {
      printQueryBatchCmdHelp();
      return;
    }
    if (parsed.kind === "error") {
      emitJsonError(parsed.message);
      return;
    }
    await runQueryBatchCmd({
      root,
      configFile,
      stateDir,
      stdin: parsed.stdin,
      noAutoIndex: parsed.noAutoIndex,
      filePath: parsed.filePath && typed.toOpen(parsed.filePath),
      summary: parsed.summary,
      changedSince: parsed.changedSince,
      groupBy: parsed.groupBy,
      compact: parsed.compact,
    });
    return;
  }

  if (rest[0] === "query") {
    const {
      parseQueryRest,
      printQueryCmdHelp,
      printRecipeSqlToStdout,
      runDropBaselineCmd,
      runListBaselinesCmd,
      runQueryCmd,
    } = await import("./cmd-query.js");
    const { readTypedParams } = await import("../application/recipe-params.js");
    const parsed = parseQueryRest(rest);
    if (parsed.kind === "help") {
      printQueryCmdHelp();
      return;
    }
    if (parsed.kind === "error") {
      if (wantsJsonOutput(rest))
        console.log(JSON.stringify({ error: parsed.message }));
      else console.error(parsed.message);
      process.exit(1);
    }
    if (parsed.kind === "printRecipeSql") {
      if (
        !(await printRecipeSqlToStdout({
          root,
          ...parsed,
          recipeParams: readTypedParams(parsed.recipeParams, typed),
        }))
      ) {
        process.exit(1);
      }
      return;
    }
    if (parsed.kind === "printPlan") {
      const { runPrintPlanCmd } = await import("./cmd-query-plan.js");
      await runPrintPlanCmd({
        root,
        configFile,
        stateDir,
        recipeId: parsed.recipeId,
        recipeParams: readTypedParams(parsed.recipeParams, typed),
        json: parsed.json,
      });
      return;
    }
    if (parsed.kind === "listBaselines") {
      await runListBaselinesCmd({
        root,
        configFile,
        stateDir,
        json: parsed.json,
      });
      return;
    }
    if (parsed.kind === "dropBaseline") {
      await runDropBaselineCmd({
        root,
        configFile,
        stateDir,
        name: parsed.name,
        json: parsed.json,
      });
      return;
    }
    await runQueryCmd({
      root,
      configFile,
      stateDir,
      sql: parsed.sql,
      noAutoIndex: parsed.noAutoIndex,
      ephemeral: parsed.ephemeral,
      json: parsed.json,
      format: parsed.format,
      badgeStyle: parsed.badgeStyle,
      ci: parsed.ci,
      summary: parsed.summary,
      changedSince: parsed.changedSince,
      recipeId: parsed.recipeId,
      groupBy: parsed.groupBy,
      saveBaseline: parsed.saveBaseline,
      baseline: parsed.baseline,
      recipeParams: readTypedParams(parsed.recipeParams, typed),
      withRowKeys: parsed.withRowKeys,
      surface: parsed.surface,
      position: parsed.position,
      base: parsed.base,
      search: parsed.search && {
        ...parsed.search,
        inPath: parsed.search.inPath && typed.inProject(parsed.search.inPath),
      },
    });
    return;
  }

  if (rest[0] === "unlock") {
    const { parseUnlockRest, printUnlockCmdHelp, runUnlockCmd } =
      await import("./cmd-unlock.js");
    const parsed = parseUnlockRest(rest);
    if (parsed.kind === "help") {
      printUnlockCmdHelp();
      return;
    }
    if (parsed.kind === "error") exitOnParseError(parsed.message);
    await runUnlockCmd({ root, stateDir, force: parsed.force });
    return;
  }

  const { runIndexCmd } = await import("./cmd-index.js");
  await runIndexCmd({
    root,
    configFile,
    stateDir,
    clonesCli,
    churnLinesCli,
    churnSinceCli,
    typed,
    rest,
  });
}

const WITHOUT_PROJECT: ReadonlySet<string | undefined> = new Set([
  "--version",
  "-V",
  "version",
  "skill",
  "rule",
  "pr-comment",
]);

function usesProject(args: readonly string[]): boolean {
  const end = args.indexOf("--");
  const flags = end === -1 ? args : args.slice(0, end);
  return (
    !WITHOUT_PROJECT.has(args[0]) &&
    !flags.some((arg) => arg === "--help" || arg === "-h")
  );
}

function wantsJsonOutput(args: readonly string[]): boolean {
  let format: string | undefined;
  for (const [i, arg] of args.entries()) {
    if (arg === "--format") format = args[i + 1];
    else if (arg.startsWith("--format="))
      format = arg.slice("--format=".length);
  }
  return format !== undefined ? format === "json" : args.includes("--json");
}
