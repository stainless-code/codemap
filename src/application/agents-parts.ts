import { hashContent } from "../hash";
import { parseJsonc, removeItem, setMember } from "../jsonc";

export type Created = "file" | "map";

export interface Part {
  file: string;
  wanted: string;
  find: (text: string) => string | undefined;
  put: (text: string | undefined) => { text: string; created?: Created };
  cut: (text: string, created?: Created) => string | undefined;
}

export interface McpEntry {
  type?: "stdio";
  command: string;
  args: string[];
}

// External: Git changes line ends on checkout when core.autocrlf is set.
export function hashPart(part: string): string {
  return hashContent(part.replaceAll("\r\n", "\n"));
}

export function wholeFile(file: string, wanted: string): Part {
  return {
    file,
    wanted,
    find: (text) => text,
    put: () => ({ text: wanted, created: "file" }),
    cut: () => undefined,
  };
}

const MCP_ENTRY = ["mcpServers", "codemap"];

export function memberAt(text: string, path: readonly string[]): unknown {
  return path.reduce<unknown>(
    (value, key) =>
      typeof value === "object" && value !== null
        ? (value as Record<string, unknown>)[key]
        : undefined,
    parseJsonc(text),
  );
}

export function isEmptyValue(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 0
  );
}

export function mcpEntryPart(file: string, entry: McpEntry): Part {
  const [map] = MCP_ENTRY as [string];
  return {
    file,
    wanted: JSON.stringify(entry),
    find(text) {
      const found = memberAt(text, MCP_ENTRY);
      return found === undefined ? undefined : JSON.stringify(found);
    },
    put(text) {
      if (text === undefined) {
        const fresh = JSON.stringify({ [map]: { codemap: entry } }, null, 2);
        return { text: `${fresh}\n`, created: "file" };
      }
      const hasMap = memberAt(text, [map]) !== undefined;
      return {
        text: setMember(text, MCP_ENTRY, entry),
        ...(hasMap ? {} : { created: "map" }),
      };
    },
    cut(text, created) {
      let rest = removeItem(text, MCP_ENTRY);
      if (created === undefined) return rest;
      if (isEmptyValue(memberAt(rest, [map]))) rest = removeItem(rest, [map]);
      const isEmpty = isEmptyValue(parseJsonc(rest));
      return created === "file" && isEmpty ? undefined : rest;
    },
  };
}

export interface Markers {
  begin: string;
  end: string;
}

const MARKERS: Markers = {
  begin: "<!-- codemap:begin -->",
  end: "<!-- codemap:end -->",
};

function sectionRange(
  text: string,
  { begin, end }: Markers,
): [number, number] | undefined {
  const stop = text.indexOf(end);
  const start = text.lastIndexOf(begin, stop);
  return stop === -1 || start === -1 ? undefined : [start, stop + end.length];
}

export function findSection(
  text: string,
  markers: Markers,
): string | undefined {
  const range = sectionRange(text, markers);
  return range && text.slice(...range);
}

export function cutSection(text: string, markers: Markers): string {
  const range = sectionRange(text, markers);
  if (range === undefined) return text;
  const before = text.slice(0, range[0]).replace(/\r?\n$/, "");
  return before + text.slice(range[1]).replace(/^\r?\n/, "");
}

export function sectionPart(file: string, line: string): Part {
  const wanted = `${MARKERS.begin}\n${line}\n${MARKERS.end}`;
  return {
    file,
    wanted,
    find: (text) => findSection(text, MARKERS),
    put(text) {
      if (text === undefined) return { text: `${wanted}\n`, created: "file" };
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const section = wanted.replaceAll("\n", eol);
      const range = sectionRange(text, MARKERS);
      if (range !== undefined) {
        return {
          text: text.slice(0, range[0]) + section + text.slice(range[1]),
        };
      }
      return { text: text + eol + section + eol };
    },
    cut(text, created) {
      const rest = cutSection(text, MARKERS);
      return created === "file" && rest === "" ? undefined : rest;
    },
  };
}
