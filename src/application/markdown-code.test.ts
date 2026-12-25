import { expect, it } from "bun:test";

import { code } from "./markdown-code";

it.each([
  ["src/a.ts", "`src/a.ts`"],
  ["a`b", "``a`b``"],
  ["a``b`c", "```a``b`c```"],
  ["`a", "`` `a ``"],
  ["a`", "`` a` ``"],
  [" a ", "`  a  `"],
  ["a\nb\r\u0007c", "`a\uFFFDb\uFFFD\uFFFDc`"],
  ["a\u202Eb\u2028", "`a\uFFFDb\uFFFD`"],
  ["", "` `"],
  ["@org/team", "`@org/team`"],
  ["a|b", "`a|b`"],
  ["[x](http://example.com)", "`[x](http://example.com)`"],
  ["<img src=x>", "`<img src=x>`"],
])("puts %j into a code span that it can't leave", (text, span) => {
  expect(code(text)).toBe(span);
});
