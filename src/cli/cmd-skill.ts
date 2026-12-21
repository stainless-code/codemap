import {
  assembleAgentContent,
  assembleSkillIndex,
  assembleSkillTopic,
  listSkillTopics,
} from "../application/agent-content";
import type { AgentContentKind } from "../application/agent-content";

/**
 * `codemap skill` / `codemap rule` — print the bundled agent content
 * shipped with this installed codemap version. Pointer files written by
 * `agents init` direct agents here so package upgrades carry today's
 * content without re-running init.
 *
 * Both kinds assemble from `templates/agent-content/<kind>/*.md` so
 * future bullets can add auto-generated sections (recipes, schema) by
 * dropping new section files alongside the hand-written ones.
 */
export type { AgentContentKind };

export type AgentContentRest =
  | { kind: "help"; verb: AgentContentKind }
  | {
      kind: "run";
      verb: AgentContentKind;
      topic?: string;
      full?: boolean;
    }
  | { kind: "error"; message: string };

export interface AgentContentRunOptions {
  topic?: string;
  full?: boolean;
}

/** Parse `codemap skill` / `codemap rule` argv after bootstrap strips global flags. */
export function parseAgentContentRest(rest: string[]): AgentContentRest {
  const verb = rest[0];
  if (verb !== "skill" && verb !== "rule") {
    throw new Error(
      `parseAgentContentRest: expected first token skill|rule, got ${String(verb)}`,
    );
  }
  const args = rest.slice(1);
  if (args.length === 0) return { kind: "run", verb };
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { kind: "help", verb };
  }
  if (verb === "skill" && args.length === 1) {
    const arg = args[0]!;
    if (arg === "--full") return { kind: "run", verb, full: true };
    if (!arg.startsWith("-")) {
      const topics = listSkillTopics();
      if (topics.some((topic) => topic.id === arg)) {
        return { kind: "run", verb, topic: arg };
      }
      return {
        kind: "error",
        message: `codemap skill: unknown topic "${arg}". Valid topics: ${topics.map((topic) => topic.id).join(", ")}. Run \`codemap skill\` for the topic index.`,
      };
    }
  }
  const bad = args.find(
    (a) =>
      a !== "--help" && a !== "-h" && !(verb === "skill" && a === "--full"),
  );
  if (bad !== undefined) {
    return {
      kind: "error",
      message: `codemap ${verb}: unexpected argument "${bad}". Run \`codemap ${verb} --help\` for usage.`,
    };
  }
  return {
    kind: "error",
    message: `codemap ${verb}: unexpected extra arguments. Run \`codemap ${verb} --help\` for usage.`,
  };
}

export function printAgentContentCmdHelp(kind: AgentContentKind): void {
  if (kind === "skill") {
    console.log(`Usage: codemap skill [<topic> | --full]

Prints the codemap skill bundled with the installed codemap package
(source: templates/agent-content/skill/*.md assembled). Pointer files
written by \`codemap agents init\` direct agents to the topic index so
upgrading codemap auto-refreshes the served content — no \`agents init\`
re-run needed.

With no arguments, prints the topic index: one line per topic with when
to reach for it and how to fetch it.

  codemap skill <topic>   Print one topic (the index lists valid names)
  codemap skill --full    Print the complete document

Examples:
  codemap skill
  codemap skill overview
  codemap skill --full
`);
    return;
  }
  const verb = kind;
  const source = `templates/agent-content/${kind}/*.md (assembled)`;
  console.log(`Usage: codemap ${verb}

Prints the full ${kind} markdown bundled with the installed codemap
package (source: ${source}). Pointer files written by
\`codemap agents init\` redirect agents here so upgrading codemap
auto-refreshes the served content — no \`agents init\` re-run needed.

Examples:
  codemap ${verb}
  codemap ${verb} > .agents/rules/codemap.full.md
`);
}

export function runAgentContentCmd(
  kind: AgentContentKind,
  options: AgentContentRunOptions = {},
): void {
  if (kind === "rule") {
    process.stdout.write(assembleAgentContent("rule"));
    return;
  }
  if (options.full === true) {
    process.stdout.write(assembleAgentContent("skill"));
    return;
  }
  if (options.topic !== undefined) {
    const text = assembleSkillTopic(options.topic);
    if (text !== undefined) {
      process.stdout.write(text);
      return;
    }
    console.error(
      `codemap skill: unknown topic "${options.topic}". Valid topics: ${listSkillTopics()
        .map((topic) => topic.id)
        .join(", ")}. Run \`codemap skill\` for the topic index.`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(assembleSkillIndex());
}
