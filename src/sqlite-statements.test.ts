import { expect, test } from "bun:test";

import { hasMultipleStatements } from "./sqlite-statements";

test.each([
  "SELECT 1",
  "SELECT 1;",
  "SELECT 'it''s; still a literal'",
  'SELECT "a"";b"',
  "SELECT `a``;b`",
  "SELECT [a;b]",
  "SELECT 1 -- ; SELECT 2\n + 3",
  "SELECT 1 /* ; SELECT 2 */ + 3",
  "SELECT 1; \t -- trailing ; comment\n /* trailing ; comment */ ;; ",
  "; ; SELECT 1;",
  "SELECT 1; /* comment to end of input",
])("treats %j as a single statement", (sql) => {
  expect(hasMultipleStatements(sql)).toBe(false);
});

test.each([
  "SELECT 1; SELECT 2",
  "SELECT ';'; -- comment\n ; /* comment */ SELECT 2;",
  'SELECT "a"; SELECT 2',
])("identifies %j as a batch", (sql) => {
  expect(hasMultipleStatements(sql)).toBe(true);
});
