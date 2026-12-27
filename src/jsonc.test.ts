import { describe, expect, it } from "bun:test";

import { addItem, parseJsonc, removeItem, setMember } from "./jsonc";

const PATH = ["mcpServers", "codemap"];
const ENTRY = { command: "npx", args: ["codemap", "mcp"] };

describe("parseJsonc", () => {
  it.each([
    [
      '{"a": [1, "x", {"b": null}], "c": true}',
      { a: [1, "x", { b: null }], c: true },
    ],
    ['\uFEFF// top\n{ /* in */ "a": "//no", }\n', { a: "//no" }],
    ['{"a": 1, "a": 2}', { a: 2 }],
    ["[\n  1,\n]", [1]],
    ["12", 12],
  ])("reads %j", (text, value) => {
    expect(parseJsonc(text)).toEqual(value);
  });

  it.each([
    "",
    "{",
    '{"a"}',
    '{"a": }',
    '{"a": 1} x',
    "{a: 1}",
    '{"a": 01}',
    "/*",
  ])("refuses %j", (text) => {
    expect(() => parseJsonc(text)).toThrow();
  });
});

describe("setMember", () => {
  it("adds behind the last member, in the style of the file", () => {
    const text =
      '{\r\n\t"mcpServers": {\r\n\t\t"own": {"url": "u"}\r\n\t}\r\n}\r\n';
    expect(setMember(text, PATH, ENTRY)).toBe(
      '{\r\n\t"mcpServers": {\r\n\t\t"own": {"url": "u"},\r\n\t\t"codemap": {\r\n\t\t\t"command": "npx",\r\n\t\t\t"args": [\r\n\t\t\t\t"codemap",\r\n\t\t\t\t"mcp"\r\n\t\t\t]\r\n\t\t}\r\n\t}\r\n}\r\n',
    );
  });

  it("makes the way to the member", () => {
    expect(setMember('{\n  "a": 1\n}\n', PATH, 2)).toBe(
      '{\n  "a": 1,\n  "mcpServers": {\n    "codemap": 2\n  }\n}\n',
    );
  });

  it("replaces only the value", () => {
    const text =
      '{\n  "mcpServers": {\n    "codemap": 1, // mine\n    "b": 2\n  }\n}';
    expect(setMember(text, PATH, 3)).toBe(text.replace(": 1,", ": 3,"));
  });

  it("replaces with the line ends of the file", () => {
    const text = '{\r\n  "a": 1\r\n}';
    expect(setMember(text, ["a"], { b: 2 })).toBe(
      '{\r\n  "a": {\r\n    "b": 2\r\n  }\r\n}',
    );
  });

  it("leaves a comment beside the member it belongs to", () => {
    expect(setMember('{\n  "a": 1 // one\n}', ["b"], 2)).toBe(
      '{\n  "a": 1, // one\n  "b": 2\n}',
    );
  });

  it.each(['{"mcpServers": []}', '{"mcpServers": null}', "[]"])(
    "refuses %j",
    (text) => {
      expect(() => setMember(text, PATH, 1)).toThrow();
    },
  );
});

describe("removeItem", () => {
  it.each([
    '{"mcpServers": {"own": {}}}',
    '{ "mcpServers": { "own": {} } }',
    '{\n  "mcpServers": {\n    "own": {}\n  }\n}\n',
    '{\r\n\t"mcpServers": {\r\n\t\t"own": {}\r\n\t},\r\n\t"b": 1\r\n}',
    '{\n  "mcpServers": {\n    "own": {}, // note\n  },\n}\n',
    '{\n  "mcpServers": {\n    "own": {} // note\n  }\n}\n',
    '{\n  "mcpServers": {\n    "own": {} /* a */ /* b */\n    // end\n  }\n}\n',
    '{"mcpServers": {"own": {} // note\n}}',
    '{\n  "mcpServers": {}\n}\n',
    '{"mcpServers":{}}',
    '{"mcpServers":{\n}}',
    '{\n  "mcpServers": {\n    // none yet\n  }\n}\n',
    '\uFEFF{\n    "mcpServers": {\n        "own": [1,2,\n 3]\n    }\n}',
  ])("undoes setMember byte for byte in %j", (text) => {
    const added = setMember(text, PATH, ENTRY);
    expect(parseJsonc(added)).toMatchObject({ mcpServers: { codemap: ENTRY } });
    expect(removeItem(added, PATH)).toBe(text);
  });

  it.each(["{}", '{\n  "a": 1\n}\n', '{"a":1}', "{\n}\n", "{ // note\n}"])(
    "undoes a new parent in %j",
    (text) => {
      expect(removeItem(setMember(text, PATH, ENTRY), ["mcpServers"])).toBe(
        text,
      );
    },
  );

  it("removes the first and a middle member with their comma", () => {
    const text = '{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}';
    expect(removeItem(text, ["a"])).toBe('{\n  "b": 2,\n  "c": 3\n}');
    expect(removeItem(text, ["b"])).toBe('{\n  "a": 1,\n  "c": 3\n}');
  });

  it("removes a string from a list", () => {
    const text = '{"allow": ["a", "mcp__codemap__*"]}';
    expect(removeItem(text, ["allow", 1])).toBe('{"allow": ["a"]}');
  });

  it("changes nothing when it isn't there", () => {
    expect(removeItem('{"a": 1}', PATH)).toBe('{"a": 1}');
  });
});

it("addItem adds behind the last item of a list", () => {
  expect(addItem('{"a": [1]}', ["a"], 2)).toBe('{"a": [1, 2]}');
  expect(() => addItem("{}", ["a"], 2)).toThrow();
  expect(addItem('{\n  "a": [\n    1\n  ]\n}', ["a"], 2)).toBe(
    '{\n  "a": [\n    1,\n    2\n  ]\n}',
  );
});
