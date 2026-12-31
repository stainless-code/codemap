/** What the tables hold, for the page about SQL. The columns come from the schema itself. */
export interface Table {
  holds: string;
  /** Only columns that their name doesn't explain. */
  columns?: Record<string, string>;
}

const PLACE = "Where in the file. Lines count from 1, columns from 0";
const SCOPE =
  "The scope it is in: `scopes.local_id` of the same file, 0 for the top level";

export const tableGroups: { title: string; tables: Record<string, Table> }[] = [
  {
    title: "Files, functions and types",
    tables: {
      files: {
        holds: "One row for each file in the index.",
        columns: {
          path: "From the project folder. All other tables name files like this",
          is_barrel: "1 when the file only passes exports on",
          has_side_effects: "1 when code at the top level runs on import",
        },
      },
      symbols: {
        holds:
          "Functions, classes, methods, types, constants and everything else with a name.",
        columns: {
          kind: "`function`, `const`, `let`, `var`, `class`, `interface`, `type`, `enum`, `namespace`, `method`, `property`, `getter`, `setter`, `param` or `type-param`",
          parent_name: "The class or function around it, or `NULL`",
          line_start:
            "Start of the definition. `name_line` is the line of the name",
          visibility:
            "From the JSDoc tag: `public`, `private`, `internal`, `alpha` or `beta`",
          complexity:
            "Ways through the function: each `if`, loop and `case` adds one",
          cognitive_complexity:
            "How hard it is to follow, by Sonar's rules. Nested code counts more",
          body_line_count: "Length of a function in lines",
          value: "Of a constant, when it is a simple value",
          members: "Of an enum, as JSON",
          body_hash: "The same for functions with the same structure",
          scope_local_id: SCOPE,
        },
      },
      type_members: {
        holds: "Properties and methods of interfaces and object types.",
        columns: { symbol_name: "The type it belongs to" },
      },
      type_heritage: {
        holds: "What a class or interface extends or implements.",
        columns: {
          relation: "`extends` or `implements`",
          base_symbol_id:
            "The base in `symbols`, `NULL` when Codemap doesn't know it",
        },
      },
      function_params: {
        holds: "The parameters of functions and methods.",
        columns: {
          owner_name: "The function",
          position: "From 0",
          type_text: "The type as it is written",
        },
      },
      components: {
        holds: "React components.",
        columns: { hooks_used: "As JSON" },
      },
      file_metrics: { holds: "Counts for each file." },
      markers: {
        holds: "Comments with TODO, FIXME, HACK or NOTE.",
      },
      scopes: {
        holds: "The nested areas of a file in which names are visible.",
        columns: {
          local_id: "Number within the file. 0 is the top level",
          parent_local_id: "The scope around it",
        },
      },
      decorators: {
        holds: "Decorators, and what they stand on.",
        columns: { target_symbol_id: "The decorated thing in `symbols`" },
      },
    },
  },
  {
    title: "Who uses what",
    tables: {
      calls: {
        holds: "One row for each call.",
        columns: {
          caller_name: "The function around the call, or `<module>`",
          caller_symbol_id:
            "The same in `symbols`. `NULL` at the top level of a file",
          caller_scope:
            "The caller with everything around it, such as `UserService.run`",
          callee_name:
            'As it is written: `save`, `user.save` or `this.save`. `user["save"]` counts as `user.save`',
          callee_symbol_id:
            "The called function in `symbols`. `NULL` when Codemap doesn't know it",
          callee_resolution_kind:
            "How it was found: `same-file`, `imported`, `re-exported`, `library`, `global` or `unresolved`. `key` for a call such as `store[key]()`, whose name only the running program knows",
          args_count: "`NULL` with a spread argument",
          provenance:
            "`creates` marks a row that is no call: the function stores another one in an object",
          line_start: PLACE,
        },
      },
      references: {
        holds:
          'Each place where a name is used. The table needs quotes in SQL: `"references"`.',
        columns: {
          kind: "`value`, `type`, `jsx` or `member`",
          is_write: "1 where the name gets a value",
          scope_local_id: SCOPE,
        },
      },
      bindings: {
        holds: "Which definition a use in `references` means.",
        columns: {
          reference_id: "The use, `references.id`",
          resolved_symbol_id: "The definition, `symbols.id`, or `NULL`",
          is_external: "1 when it comes from a package",
        },
      },
      jsx_elements: {
        holds: "JSX tags.",
        columns: {
          is_lowercase: "1 for an HTML tag such as `div`",
          parent_element_id: "The tag around it, `jsx_elements.id`",
        },
      },
      jsx_attributes: {
        holds: "The attributes of JSX tags.",
        columns: { element_id: "The tag, `jsx_elements.id`" },
      },
      import_only_uses: {
        holds:
          "A view: what `.vue`, `.svelte`, `.astro` and `.mdx` files import. Codemap reads nothing else in them.",
        columns: {
          symbol_id: "The imported thing, `symbols.id`",
          is_whole_module: "1 for `import * as`",
        },
      },
    },
  },
  {
    title: "Imports and exports",
    tables: {
      dependencies: {
        holds: "Which file imports which. The shortest way to ask about files.",
        columns: {
          from_path: "The importing file",
          to_path: "The imported file",
          kind: "`static`, or `dynamic` for `import()`",
        },
      },
      imports: {
        holds: "Import statements, and `require()`.",
        columns: {
          source: "As it is written, such as `~/utils/date`",
          resolved_path: "The file it leads to, or `NULL`",
          specifiers: "The imported names, as JSON",
        },
      },
      import_specifiers: {
        holds: "One row for each imported name.",
        columns: {
          import_id: "The statement, `imports.id`",
          imported_name: "The name in the other file",
          local_name: "The name in this file",
        },
      },
      exports: {
        holds: "Exported names.",
        columns: {
          is_re_export: "1 for `export … from`",
          re_export_source: "The file or package after `from`",
        },
      },
      re_export_chains: {
        holds: "Where a name that a file passes on is really defined.",
        columns: {
          to_file: "The file with the definition",
          hops: "Files on the way",
          truncated: "1 when the end wasn't found",
        },
      },
      module_cycles: {
        holds: "Files that import each other in a circle.",
        columns: {
          cycle_id: "The same for all files of one cycle",
          kind: "`static`, `lazy` or `type`: the weakest import that it needs",
          path: "The shortest way from the file back to itself",
        },
      },
      dynamic_imports: {
        holds: "Places with `import()`.",
        columns: { source_kind: "`literal`, `template` or `expression`" },
      },
      file_loads: {
        holds:
          "What a file loads without an import, such as a worker, a mock or the setup file of a test runner.",
        columns: {
          kind: '`path`, `program-path`, `word`, `mock`, `module` (a name in a text in Python, such as `"app.tasks:Send"`), `setup`, `alias`, `condition` or `unknown`',
          name: "What stands for the file: an alias, a name in `exports`, or a setting",
          target: "The path or name as the file has it",
          condition:
            "Which condition of a `package.json` leads there, such as `browser`",
        },
      },
      package_imports: {
        holds: "A view: imports of packages.",
      },
      declared_packages: {
        holds: "What each `package.json` declares.",
        columns: {
          declared_in: "The `package.json`",
          commands: "Commands of the installed package, as JSON",
        },
      },
      package_mentions: {
        holds: "Scripts and settings that name a declared package.",
        columns: {
          is_possible: "1 when the word may belong to another command",
        },
      },
      package_entries: {
        holds: "The files that a `package.json` offers to others.",
      },
    },
  },
  {
    title: "Tests, coverage and history",
    tables: {
      test_suites: {
        holds: "Each `describe`, `it` and `test`.",
        columns: {
          parent_suite_id: "The `describe` around it, `test_suites.id`",
          framework:
            "`vitest`, `jest`, `bun-test`, `node-test`, `mocha` or `unknown`",
        },
      },
      test_files: {
        holds: "A view: files with tests, and all others in a test folder.",
      },
      test_data_files: {
        holds:
          "A view: files that a test reads as data, such as those in `fixtures/`.",
      },
      coverage: {
        holds:
          "Coverage of functions, after [`codemap ingest-coverage`](/reference/cli#ingest-coverage).",
        columns: {
          name: "The function, or `<module>` for the rest of the file",
          coverage_pct: "0 to 100. `NULL` when there was nothing to measure",
        },
      },
      file_churn: {
        holds:
          "Commits of each file, from [the Git history](/reference/config#git-history).",
        columns: {
          weighted_commits: "Older commits count less: half after 90 days",
          churn_trend: "`accelerating`, `stable` or `cooling`",
          lines_added: "`NULL` unless the setting `churn.lines` is on",
        },
      },
    },
  },
  {
    title: "Errors, waiting and logging",
    tables: {
      try_catch: {
        holds: "Each `try`, and what its `catch` does.",
        columns: {
          catch_logs_only: "1 when it only writes to `console`",
          catch_rethrows: "1 when it throws again",
        },
      },
      async_calls: {
        holds: "Each `await`.",
        columns: {
          in_loop: "1 inside of a loop",
          in_try: "1 inside of a `try`",
        },
      },
      runtime_markers: {
        holds:
          "`console` calls, `debugger`, `throw`, and where the code reads environment variables.",
        columns: {
          kind: "`console`, `debugger`, `throw`, `process-env` (also `Bun.env` and `Deno.env`) or `import-meta-env`",
          detail:
            "The method, the variable, or what is thrown. Empty when the code takes all variables at once",
        },
      },
      parse_errors: {
        holds: "Files that Codemap couldn't read, most with a syntax error.",
      },
    },
  },
  {
    title: "CSS",
    tables: {
      css_variables: {
        holds: "Custom properties such as `--blue-50`.",
        columns: { scope: "`@theme`, or `:root` for every other place" },
      },
      css_classes: {
        holds: "Class names.",
        columns: { is_module: "1 in a `.module.css` file" },
      },
      css_keyframes: { holds: "Animations." },
    },
  },
  {
    title: "Copied code",
    tables: {
      clone_groups: {
        holds:
          "Blocks of code that stand in several places. Empty until the [setting `clones`](/reference/config) is on.",
        columns: {
          token_length: "Length in words and signs of the code",
          is_imports:
            "1 if the block is only a list of imports. The recipes leave these out",
        },
      },
      clone_instances: {
        holds: "The places of each block.",
        columns: { group_id: "The block, `clone_groups.id`" },
      },
    },
  },
  {
    title: "Settings and Codemap itself",
    tables: {
      boundary_rules: { holds: "The setting `boundaries`." },
      banned_import_rules: { holds: "The setting `rules`, for imports." },
      banned_call_rules: { holds: "The setting `rules`, for calls." },
      entry_file_globs: { holds: "The setting `entryFiles`." },
      framework_entry_files: {
        holds: "A view: files that something loads without an import.",
        columns: {
          rule: "`built-in`, or `setting` for a file that `entryFiles` names",
        },
      },
      unlinked_files: {
        holds:
          "A view: code files that no entry file, test or package leads to over imports. The recipe [`unreached-files`](/recipes#unreached-files) also looks for their names in other files.",
      },
      import_only_files: {
        holds: "A view: files of which Codemap reads only the imports.",
      },
      other_language_files: {
        holds: "A view: files in Python, Go and Rust, with their language.",
      },
      env_file_variables: {
        holds:
          "The names of the variables in files such as `.env.example`, without their values. Codemap reads these files when a question asks for the table.",
      },
      kept_import_files: {
        holds:
          "Python files whose unused imports may stay, because the settings of a linter say so. Codemap fills it when a question reads it.",
        columns: { said_in: "The file with those settings" },
      },
      uncertain_uses: {
        holds:
          "Python code that nothing uses, but that a decorator or a framework may still call, with the reason. Codemap fills it when a question reads it.",
      },
      structure_only_files: {
        holds:
          "A view: files of which Codemap reads the functions and classes, but doesn't follow the imports.",
      },
      suppressions: {
        holds: "Comments that start with `codemap-ignore`.",
        columns: { line_number: "The line it is for, or 0 for the whole file" },
      },
      query_baselines: { holds: "[Saved lists](/reference/cli#saved-lists)." },
      recipe_recency: { holds: "When each recipe ran, and how often." },
      meta: { holds: "Facts about the index, such as the last commit." },
      call_sources: {
        holds: "Which files decide where the calls of a file lead.",
      },
      clone_token_streams: {
        holds: "Files in the form in which copies are searched.",
      },
    },
  },
];
