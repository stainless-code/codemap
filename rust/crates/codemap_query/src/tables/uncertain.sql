-- The best reason for each name. Lower numbers say more. The name '*' is the file
-- itself.
INSERT OR IGNORE INTO temp.uncertain_uses
WITH RECURSIVE
module AS MATERIALIZED (
  SELECT path, '/' || path AS place FROM other_language_files WHERE language = 'python'
),
-- Classes whose base notes them: by its metaclass, by `__init_subclass__`, or as one
-- of Django or SQLAlchemy. The first ones are the bases themselves.
registered(id, is_noted, seen_at) AS (
  SELECT c.id, c.signature GLOB '*metaclass[=(]*', c.file_path || ':' || c.line_start
  FROM module m CROSS JOIN symbols c ON c.file_path = m.path AND c.kind = 'class'
  WHERE (
      -- `class Page(with_metaclass(Meta))` too
      c.signature GLOB '*metaclass[=(]*'
      AND c.signature NOT GLOB '*metaclass=*ABCMeta*' AND c.signature NOT GLOB '*metaclass=*Enum*'
    ) OR EXISTS (
      SELECT 1 FROM symbols i
      WHERE i.file_path = c.file_path AND i.name = '__init_subclass__' AND i.parent_name = c.name
    )
  UNION
  -- `for plugin in Plugin.__subclasses__()`
  SELECT b.resolved_symbol_id, 1, k.file_path || ':' || k.line_start
  FROM module m
  CROSS JOIN calls k ON k.file_path = m.path AND k.callee_name GLOB '*.__subclasses__'
  CROSS JOIN "references" r ON r.file_path = k.file_path AND r.line_start = k.line_start
    AND r.name || '.__subclasses__' = k.callee_name
  CROSS JOIN bindings b ON b.reference_id = r.id
  WHERE b.resolved_symbol_id IS NOT NULL
  UNION
  SELECT c.id, 1, h.child_file_path || ':' || h.child_line_start
  FROM module m
  CROSS JOIN type_heritage h ON h.child_file_path = m.path
  CROSS JOIN symbols c ON c.file_path = h.child_file_path AND c.name = h.child_name
    AND c.line_start = h.child_line_start AND c.kind = 'class'
  WHERE h.base_qualified_name IN ('models.Model', 'db.Model')
    OR h.base_simple_name IN ('DeclarativeBase', 'AppConfig')
    OR EXISTS (
      SELECT 1 FROM import_specifiers p
      WHERE p.file_path = h.child_file_path AND p.local_name = h.base_simple_name
        AND p.source GLOB 'django.*models'
    )
    OR EXISTS (
      -- `Base = declarative_base()`: nobody knows what such a class does.
      SELECT 1 FROM symbols v CROSS JOIN calls k ON k.file_path = v.file_path
        AND k.line_start = v.line_start
      WHERE v.name = h.base_simple_name AND v.kind IN ('const', 'var')
    )
  UNION
  SELECT c.id, 1, r.seen_at
  FROM registered r
  CROSS JOIN type_heritage h ON h.base_symbol_id = r.id
  CROSS JOIN symbols c ON c.file_path = h.child_file_path AND c.name = h.child_name
    AND c.line_start = h.child_line_start AND c.kind = 'class'
),
-- Classes with tests, and those below them, which have the same tests.
tested(id) AS (
  SELECT s.id
  FROM module m
  CROSS JOIN test_suites t ON t.file_path = m.path
  CROSS JOIN symbols s ON s.file_path = t.file_path AND s.name = t.name
    AND s.line_start = t.line_start AND s.scope_local_id = 0
  UNION
  SELECT c.id
  FROM tested b
  CROSS JOIN type_heritage h ON h.base_symbol_id = b.id
  CROSS JOIN symbols c ON c.file_path = h.child_file_path AND c.name = h.child_name
    AND c.line_start = h.child_line_start AND c.kind = 'class'
),
-- Names that their own file uses.
used_at_home(id) AS NOT MATERIALIZED (
  SELECT s.id
  FROM symbols s
  CROSS JOIN bindings b ON b.resolved_symbol_id = s.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE r.file_path = s.file_path AND r.is_write = 0
    AND r.line_start NOT BETWEEN s.line_start AND s.line_end
),
-- `ROOT_URLCONF = "app.urls"`, and what such a module takes with `*`.
named(path, seen_at) AS (
  SELECT path, MIN(named_in || ':' || line_start)
  FROM temp.name_mentions WHERE is_note = 0 AND name IS NULL
  GROUP BY path
  UNION
  SELECT path, named_in || ':' || line_start FROM temp.word_mentions WHERE name IS NULL
  UNION
  SELECT e.re_export_resolved_path, n.seen_at
  FROM named n
  CROSS JOIN exports e ON e.file_path = n.path AND e.is_re_export = 1 AND e.name = '*'
  WHERE e.re_export_resolved_path IS NOT NULL
),
loaded AS MATERIALIZED (
  -- `import_module(f"plugins.{name}")`
  SELECT m.path, 'unknown' AS used, 'loaded_by_computed_name' AS why,
    MIN(c.file_path || ':' || c.line_start) AS seen_at
  FROM temp.computed_names c
  CROSS JOIN module m ON replace(replace(m.place, '/__init__.py', ''), '.py', '') GLOB c.pattern
    -- A package that is loaded says itself what else it needs.
    AND replace(replace(m.place, '/__init__.py', ''), '.py', '') NOT GLOB c.pattern || '/*'
  GROUP BY m.path
  UNION ALL
  SELECT path, 'unknown', 'in_public_package', manifest FROM temp.installed_modules
),
broken(path, seen_at) AS MATERIALIZED (
  SELECT m.path, m.path || ':' || MIN(e.line)
  FROM parse_errors e CROSS JOIN module m ON m.path = e.file_path
  GROUP BY m.path
),
found(rank, file_path, name, used, why, seen_at) AS (
  SELECT 1, path, '*', used, why, seen_at FROM loaded
  UNION ALL
  -- What a broken file says is only a part of it.
  SELECT 0, path, '*', 'unknown', 'syntax_error', seen_at FROM broken
  UNION ALL
  SELECT 0, b.path, e.name, 'unknown', 'syntax_error', b.seen_at
  FROM broken b CROSS JOIN exports e ON e.file_path = b.path
  UNION ALL
  SELECT 0, b.path, s.name, 'unknown', 'syntax_error', b.seen_at
  FROM broken b CROSS JOIN symbols s ON s.file_path = b.path
  UNION ALL
  -- `globals()[name]`, `eval(text)`
  SELECT 3, m.path, e.name, 'possibly', 'named_by_computed_name', r.file_path || ':' || r.line_start
  FROM module m
  CROSS JOIN runtime_markers r ON r.file_path = m.path AND r.kind = 'own-names'
  CROSS JOIN exports e ON e.file_path = m.path AND e.name <> '*'
  UNION ALL
  -- `request.getfixturevalue(name)`
  SELECT 3, s.file_path, s.name, 'possibly', 'named_by_computed_name', c.seen_at
  FROM (
    SELECT MIN(k.file_path || ':' || k.line_start) AS seen_at
    FROM module m
    CROSS JOIN calls k ON k.file_path = m.path AND k.callee_name GLOB '*.getfixturevalue'
    WHERE NOT EXISTS (
      SELECT 1 FROM calls f
      WHERE f.file_path = k.file_path AND f.line_start = k.line_start AND f.provenance = 'fixture'
    )
  ) c
  CROSS JOIN module m
  CROSS JOIN decorators d ON d.file_path = m.path AND (d.name = 'fixture' OR d.name GLOB '*.fixture')
  CROSS JOIN symbols s ON s.id = d.target_symbol_id AND s.scope_local_id = 0
  WHERE c.seen_at IS NOT NULL
  UNION ALL
  SELECT 2, s.file_path, s.name, 'possibly', 'registered_by_base', r.seen_at
  FROM registered r CROSS JOIN symbols s ON s.id = r.id AND s.scope_local_id = 0
  WHERE r.is_noted = 1
  UNION ALL
  -- A class of an installed package can note the classes below it, and nobody looks
  -- into that package. If its own file uses the class, that is what it is for.
  SELECT 6, c.file_path, c.name, 'possibly', 'registered_by_base',
    h.child_file_path || ':' || h.child_line_start
  FROM module m
  CROSS JOIN type_heritage h ON h.child_file_path = m.path AND h.base_symbol_id IS NULL
  CROSS JOIN import_specifiers p ON p.file_path = h.child_file_path
    AND p.local_name = substr(
      ifnull(h.base_qualified_name, h.base_simple_name), 1,
      instr(ifnull(h.base_qualified_name, h.base_simple_name) || '.', '.') - 1
    )
  CROSS JOIN imports i ON i.id = p.import_id AND i.source IN (SELECT source FROM temp.outside_modules)
  CROSS JOIN symbols c ON c.file_path = h.child_file_path AND c.name = h.child_name
    AND c.line_start = h.child_line_start AND c.kind = 'class' AND c.scope_local_id = 0
  WHERE NOT EXISTS (SELECT 1 FROM used_at_home u WHERE u.id = c.id)
  UNION ALL
  -- A script, a config, a plugin, data of a test: whoever loads the file by its name can
  -- read all that it has.
  SELECT 7, e.file_path, e.name, 'possibly', 'file_not_imported', NULL
  FROM module m
  CROSS JOIN exports e ON e.file_path = m.path AND e.is_re_export = 0 AND e.kind <> 'internal'
  WHERE NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = m.path)
    -- `tool = "app.cli:main"` says what it takes, and tests are read by pytest.
    AND m.path NOT IN (
      SELECT path FROM temp.name_mentions
      WHERE is_note = 0 AND name IS NOT NULL AND name <> '*' AND named_in <> path
    )
    AND m.place NOT GLOB '*/conftest.py'
    AND NOT (
      replace(m.path, rtrim(m.path, replace(m.path, '/', '')), '') GLOB '*test*'
      AND m.path IN (SELECT s.file_path FROM tested t CROSS JOIN symbols s ON s.id = t.id)
    )
    AND NOT EXISTS (
      SELECT 1 FROM symbols s CROSS JOIN used_at_home u ON u.id = s.id
      WHERE s.file_path = e.file_path AND s.name = e.name AND s.scope_local_id = 0
    )
  UNION ALL
  -- `import_module(name)` can load any file. What tests load that way is their own.
  SELECT 8, m.path, '*', 'possibly', 'loaded_by_computed_name', c.seen_at
  FROM (
    SELECT MIN(file_path || ':' || line_start) AS seen_at FROM temp.computed_names
    WHERE pattern IS NULL AND file_path NOT IN (SELECT path FROM test_files)
  ) c
  CROSS JOIN module m
  WHERE c.seen_at IS NOT NULL
  UNION ALL
  -- People load an example themselves, and tools what is in their own folder. A
  -- template becomes a file of another project.
  SELECT 7, path, '*', 'possibly', 'called_from_outside', NULL
  FROM module
  WHERE place GLOB '*/example/*' OR place GLOB '*/examples/*' OR place GLOB '*/samples/*'
    OR place GLOB '*/.*/*'
    OR place GLOB '*{{*'
  UNION ALL
  -- Odoo loads each folder with a manifest of its own.
  SELECT 1, m.path, '*', 'unknown', 'called_from_outside', NULL
  FROM module m
  WHERE m.path GLOB '*__manifest__.py' OR m.path GLOB '*__openerp__.py'
    OR m.path GLOB '*__init__.py' AND EXISTS (
      SELECT 1 FROM files f
      WHERE f.path IN (
        replace(m.path, '__init__.py', '__manifest__.py'),
        replace(m.path, '__init__.py', '__openerp__.py')
      )
    )
  UNION ALL
  -- A copy of another package offers more than this project needs.
  SELECT 5, m.path, e.name, 'unknown', 'called_from_outside', NULL
  FROM module m CROSS JOIN exports e ON e.file_path = m.path AND e.kind <> 'internal'
  WHERE m.place GLOB '*/_vendor/*' OR m.place GLOB '*/vendor/*' OR m.place GLOB '*/vendored/*'
    OR m.place GLOB '*/_vendored/*' OR m.place GLOB '*/third_party/*'
  UNION ALL
  -- `class PriceList(Document)`, one of many below `Document` that no code names. It
  -- loads them by their names. Errors are only raised.
  SELECT 5, file_path, name, 'possibly', 'registered_by_base', seen_at
  FROM (
    SELECT *,
      SUM(is_unnamed) OVER (PARTITION BY base) AS unnamed, COUNT(*) OVER (PARTITION BY base) AS all_below
    FROM (
      SELECT c.file_path, c.name, c.file_path || ':' || c.line_start AS seen_at, b.id AS base,
        NOT EXISTS (
          SELECT 1 FROM bindings b CROSS JOIN "references" r ON r.id = b.reference_id
          WHERE b.resolved_symbol_id = c.id AND r.is_write = 0
        ) AS is_unnamed
      FROM (
        SELECT h.base_symbol_id AS id
        FROM module m CROSS JOIN type_heritage h ON h.child_file_path = m.path
        WHERE h.base_symbol_id IS NOT NULL
          AND h.base_simple_name NOT GLOB '*Error' AND h.base_simple_name NOT GLOB '*Exception'
        GROUP BY 1 HAVING COUNT(*) > 4
      ) b
      CROSS JOIN type_heritage h ON h.base_symbol_id = b.id
      CROSS JOIN symbols c ON c.file_path = h.child_file_path AND c.name = h.child_name
        AND c.line_start = h.child_line_start AND c.kind = 'class' AND c.scope_local_id = 0
    )
  )
  WHERE is_unnamed AND unnamed > 4 AND unnamed * 2 > all_below
  UNION ALL
  -- `Point = Any` where the import of `Point` isn't there. The uses lead to the import.
  SELECT 5, s.file_path, s.name, 'possibly', 'only_in_own_file',
    r.file_path || ':' || MIN(r.line_start)
  FROM module m
  CROSS JOIN symbols s ON s.file_path = m.path AND s.scope_local_id = 0
    AND s.kind IN ('var', 'const', 'class', 'function')
  CROSS JOIN import_specifiers p ON p.file_path = m.path AND p.local_name = s.name
  CROSS JOIN "references" r ON r.file_path = m.path AND r.name = s.name AND r.is_write = 0
    AND r.kind <> 'member' AND r.line_start NOT IN (p.line, s.line_start)
  GROUP BY s.file_path, s.name
  UNION ALL
  -- A script that nobody imports, and that does something when it runs.
  SELECT 6, m.path, '*', 'possibly', 'does_something_itself', NULL
  FROM module m CROSS JOIN files f ON f.path = m.path AND f.has_side_effects = 1
  WHERE NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = m.path)
  UNION ALL
  -- Whoever loads the module can use its names, and a package offers all of them to
  -- those who install it.
  SELECT 5, l.path, e.name, l.used, l.why, l.seen_at
  FROM loaded l CROSS JOIN exports e ON e.file_path = l.path
  WHERE e.kind <> 'internal' AND e.name <> '*'
  UNION ALL
  -- `Command` in each file of `commands/`: somebody loads them all and asks for it.
  SELECT 5, path, same.name, 'possibly', 'same_name_in_folder', NULL
  FROM (
    SELECT m.path, e.name, m.in_folder,
      COUNT(*) OVER (PARTITION BY m.folder, e.name) AS files
    FROM (
      SELECT path, folder, COUNT(*) OVER (PARTITION BY folder) AS in_folder
      FROM (
        SELECT path, rtrim(path, replace(path, '/', '')) AS folder FROM module
        WHERE place NOT GLOB '*/__init__.py'
      )
    ) m
    CROSS JOIN exports e ON e.file_path = m.path AND e.is_re_export = 0 AND e.kind <> 'internal'
  ) same
  WHERE files > 2 AND files * 2 > in_folder
    -- `logger` is in each file too, but for that file.
    AND NOT EXISTS (
      SELECT 1 FROM symbols s CROSS JOIN used_at_home u ON u.id = s.id
      WHERE s.file_path = path AND s.name = same.name AND s.scope_local_id = 0
    )
  UNION ALL
  -- `def setup(bot)` or `BOT = MailBot` in each extension, wherever it is, and code uses
  -- hardly one of them: a program asks for it by name.
  SELECT 5, path, name, 'possibly', 'same_name_in_folder', NULL
  FROM (
    SELECT s.file_path AS path, s.name, COUNT(*) OVER same AS files,
      COUNT(*) OVER (
        PARTITION BY s.name, iif(s.kind = 'function', s.signature, NULL),
          rtrim(s.file_path, replace(s.file_path, '/', ''))
      ) AS in_folder,
      SUM(EXISTS (
        SELECT 1 FROM bindings b CROSS JOIN "references" r ON r.id = b.reference_id
        WHERE b.resolved_symbol_id = s.id AND r.is_write = 0
      )) OVER same AS used
    FROM module m CROSS JOIN symbols s ON s.file_path = m.path AND s.scope_local_id = 0
      AND s.kind IN ('function', 'class', 'const', 'var')
    WINDOW same AS (PARTITION BY s.name, iif(s.kind = 'function', s.signature, NULL))
  )
  WHERE files > 2 AND used * 4 < files OR in_folder > 1 AND used = 0
  UNION ALL
  -- `settings.PAGE_SIZE`, where the settings come from several files.
  SELECT 4, path, name, 'possibly', 'called_on_unknown_object', named_in || ':' || line_start
  FROM temp.word_mentions
  WHERE is_member = 1
  UNION ALL
  -- `run = "app.main:run"`
  SELECT 1, path, name, 'unknown', 'called_from_outside', named_in || ':' || line_start
  FROM temp.name_mentions
  WHERE is_note = 0 AND name IS NOT NULL
    AND replace(named_in, rtrim(named_in, replace(named_in, '/', '')), '')
      IN ('pyproject.toml', 'setup.cfg', 'setup.py', 'entry_points.txt')
  UNION ALL
  -- `script = "build.py"`, and all files of the benchmarks of `asv`
  SELECT 1, n.path, e.name, 'unknown', 'called_from_outside', n.named_in || ':' || n.line_start
  FROM temp.name_mentions n
  CROSS JOIN (
    SELECT file_path, name FROM exports WHERE is_re_export = 0 AND kind <> 'internal'
    UNION ALL SELECT path, '*' FROM module
  ) e ON e.file_path = n.path
  WHERE n.name = '*' AND n.is_note = 0
  UNION ALL
  -- Classes and names that a framework, a server or a build asks for.
  SELECT 1, s.file_path, s.name, 'unknown', 'called_from_outside', NULL
  FROM module m CROSS JOIN symbols s ON s.file_path = m.path AND s.scope_local_id = 0
  WHERE (m.place GLOB '*/management/commands/*' AND s.name = 'Command')
    OR (s.name = 'Migration' AND EXISTS (
      SELECT 1 FROM type_heritage h
      WHERE h.child_file_path = s.file_path AND h.child_name = s.name
        AND h.base_qualified_name = 'migrations.Migration'
    ))
    -- `includeme` is what Pyramid asks a module for.
    OR s.name IN ('urlpatterns', 'includeme', 'makeExtension') OR s.name GLOB 'handler[45][0-9][0-9]'
    OR s.name GLOB '_jupyter_*' OR s.name GLOB '_load_jupyter_*'
    OR (m.place GLOB '*/templatetags/*' AND s.name = 'register')
    -- An extension of Sphinx
    OR (s.name = 'setup' AND s.signature GLOB '*setup(app*')
    OR (m.place GLOB '*/[aw]sgi.py' AND s.name = 'application')
    OR m.place GLOB '*/gunicorn.conf.py'
    -- The settings of Sphinx.
    OR (m.place GLOB '*/conf.py' AND EXISTS (
      SELECT 1 FROM exports e WHERE e.file_path = m.path AND e.name IN ('extensions', 'project')
    ))
    OR (
      (m.place GLOB '*/models.py' OR m.place GLOB '*/apps.py') AND s.kind = 'class'
      AND m.path IN (SELECT path FROM framework_entry_files)
    )
  UNION ALL
  -- A package passes it on, or `__all__` names it.
  SELECT 1, e.file_path, e.name, 'unknown', 'called_from_outside', NULL
  FROM module m CROSS JOIN exports e ON e.file_path = m.path
  WHERE e.is_re_export = 1 AND e.kind = 're-export'
  UNION ALL
  SELECT 1, s.file_path, s.name, 'unknown', 'called_by_test_tool', NULL
  FROM module m CROSS JOIN symbols s ON s.file_path = m.path AND s.scope_local_id = 0
  WHERE s.name GLOB 'pytest_*'
    OR s.name IN (
      'pytestmark', 'pytest_plugins', 'collect_ignore', 'collect_ignore_glob', 'load_tests',
      'setUpModule', 'tearDownModule', 'setup_module', 'teardown_module', 'setup_function',
      'teardown_function'
    )
    -- `TestShop = Machine.TestCase`: pytest goes by the name.
    OR (s.name GLOB '[Tt]est*' AND (m.place GLOB '*/test_*.py' OR m.place GLOB '*_test.py'))
  UNION ALL
  SELECT 1, s.file_path, s.name, 'unknown', 'called_by_test_tool', NULL
  FROM tested t CROSS JOIN symbols s ON s.id = t.id
  UNION ALL
  SELECT 1, s.file_path, s.name, 'unknown', 'called_by_test_tool', NULL
  FROM decorators d
  CROSS JOIN module m ON m.path = d.file_path
    AND (d.name = 'fixture' OR d.name GLOB '*.fixture')
    AND replace(d.args_text, ' ', '') GLOB '*autouse=*'
    AND replace(d.args_text, ' ', '') NOT GLOB '*autouse=False*'
  CROSS JOIN symbols s ON s.id = d.target_symbol_id AND s.scope_local_id = 0
  UNION ALL
  -- A plugin can ask for a fixture by its name, and then this one takes its place.
  SELECT 3, s.file_path, s.name, 'possibly', 'called_by_test_tool', NULL
  FROM decorators d
  CROSS JOIN module m ON m.path = d.file_path AND (d.name = 'fixture' OR d.name GLOB '*.fixture')
  CROSS JOIN symbols s ON s.id = d.target_symbol_id AND s.scope_local_id = 0
  UNION ALL
  -- `folder = pytest.fixture(lambda tmp_path: tmp_path)`, `np = pytest.importorskip("numpy")`
  SELECT 3, s.file_path, s.name, 'possibly', 'called_by_test_tool', NULL
  FROM module m
  CROSS JOIN calls k ON k.file_path = m.path AND k.callee_name IN ('pytest.fixture', 'fixture', 'pytest.importorskip', 'importorskip')
  CROSS JOIN symbols s ON s.file_path = m.path AND s.line_start = k.line_start
    AND s.scope_local_id = 0 AND s.kind IN ('const', 'var')
  UNION ALL
  -- A type checker reads `assert_type(load(), Item)`, and nobody calls the function.
  SELECT 3, s.file_path, s.name, 'possibly', 'called_by_test_tool', k.file_path || ':' || MIN(k.line_start)
  FROM module m
  CROSS JOIN calls k ON k.file_path = m.path
    AND k.callee_name IN ('assert_type', 'reveal_type', 'typing.assert_type', 'typing.reveal_type')
  CROSS JOIN symbols s ON s.file_path = m.path AND s.scope_local_id = 0 AND s.kind = 'function'
    AND k.line_start BETWEEN s.line_start AND s.line_end
  GROUP BY s.file_path, s.name
  UNION ALL
  -- `database = factories.postgresql_proc()` or `database = shared_database`, and a test
  -- that takes `database`
  SELECT 3, s.file_path, s.name, 'possibly', 'called_by_test_tool', p.file_path || ':' || MIN(p.line_start)
  FROM module m
  CROSS JOIN test_files t ON t.path = m.path
  CROSS JOIN symbols s ON s.file_path = m.path AND s.scope_local_id = 0 AND s.kind IN ('const', 'var')
  CROSS JOIN function_params p ON p.file_path = m.path AND p.name = s.name
  GROUP BY s.file_path, s.name
  UNION ALL
  -- These give back what they get, and keep nothing.
  SELECT 2, s.file_path, s.name, 'unknown', 'has_decorator', d.file_path || ':' || d.line
  FROM decorators d
  CROSS JOIN module m ON m.path = d.file_path
    AND replace(d.name, rtrim(d.name, replace(d.name, '.', '')), '') NOT IN (
      SELECT name FROM temp.plain_decorators
    )
  CROSS JOIN symbols s ON s.id = d.target_symbol_id AND s.scope_local_id = 0
  WHERE d.name NOT GLOB '*dataclass*'
  UNION ALL
  SELECT 3, path, name, 'possibly', 'named_in_text', named_in || ':' || line_start
  FROM temp.name_mentions
  WHERE is_note = 0 AND name IS NOT NULL
  UNION ALL
  -- `shop.tools.scale` in the documentation, but not in what a new version changes
  SELECT 5, path, name, 'possibly', 'named_in_text', named_in || ':' || line_start
  FROM temp.name_mentions
  WHERE is_note = 1 AND name IS NOT NULL AND (named_in GLOB '*.md' OR named_in GLOB '*.rst')
    AND lower(named_in) NOT GLOB '*chang*' AND lower(named_in) NOT GLOB '*history*'
    AND lower(named_in) NOT GLOB '*news*' AND lower(named_in) NOT GLOB '*release*'
  UNION ALL
  -- `apphook="ParentApp"`
  SELECT 4, path, name, 'possibly', 'named_in_text', named_in || ':' || line_start
  FROM temp.word_mentions
  WHERE is_member = 0 AND name IS NOT NULL
  UNION ALL
  -- `from workers import *` in a `conftest.py` makes a fixture of what can be one.
  SELECT 4, e.file_path, e.name, 'possibly', 'called_by_test_tool',
    i.file_path || ':' || i.line_number
  FROM module m
  CROSS JOIN imports i ON i.file_path = m.path AND i.resolved_path IS NOT NULL
  CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.imported_name = '*' AND p.local_name = '*'
  CROSS JOIN exports e ON e.file_path = i.resolved_path AND e.kind <> 'internal'
  WHERE m.place GLOB '*/conftest.py'
  UNION ALL
  -- Whoever has the name of a module can load it, and what is below a package. What it
  -- takes from there, it has to name as well.
  SELECT 6, e.file_path, e.name, 'possibly', 'named_in_text', n.seen_at
  FROM (
    SELECT path, MIN(seen_at) AS seen_at
    FROM (
      SELECT path, seen_at FROM named
      UNION ALL
      -- The paths in a folder sort between "folder/" and "folder0".
      SELECT f.path, n.seen_at
      FROM named n
      CROSS JOIN files f ON f.path > substr(n.path, 1, length(n.path) - 11)
        AND f.path < substr(n.path, 1, length(n.path) - 12) || '0'
      WHERE n.path GLOB '*/__init__.py' AND f.language = 'python'
    )
    GROUP BY path
  ) n
  CROSS JOIN (
    SELECT file_path, name FROM exports WHERE kind <> 'internal' UNION ALL SELECT path, '*' FROM module
  ) e ON e.file_path = n.path
  WHERE NOT EXISTS (
    SELECT 1 FROM symbols s CROSS JOIN used_at_home u ON u.id = s.id
    WHERE s.file_path = e.file_path AND s.name = e.name AND s.scope_local_id = 0
  )
    AND (e.file_path, e.name) NOT IN (SELECT path, name FROM temp.unwritten_names)
  UNION ALL
  -- An `__init__.py` offers it, and nobody in the project takes it from there.
  SELECT 4, x.file_path, x.name, 'possibly', 'passed_on', e.file_path || ':' || e.line_start
  FROM module m
  CROSS JOIN exports e ON e.file_path = m.path AND e.is_re_export = 1 AND e.kind = 're-export'
  CROSS JOIN exports x ON x.file_path = e.re_export_resolved_path
    AND x.name IN (e.re_export_imported_name, iif(e.name = '*', x.name, NULL))
  WHERE m.place GLOB '*/__init__.py' OR e.name <> '*'
  UNION ALL
  -- `from .base import *` in the settings `dev.py`, which nobody imports.
  SELECT 6, x.file_path, x.name, 'possibly', 'passed_on', e.file_path || ':' || e.line_start
  FROM module m
  CROSS JOIN exports e ON e.file_path = m.path AND e.is_re_export = 1 AND e.kind = 're-export'
    AND e.name = '*'
  CROSS JOIN symbols x ON x.file_path = e.re_export_resolved_path AND x.scope_local_id = 0
    AND x.name = upper(x.name)
  WHERE NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = m.path)
    AND NOT EXISTS (SELECT 1 FROM used_at_home u WHERE u.id = x.id)
  UNION ALL
  -- `from old.place.tools import save`, and there is another `tools.py`.
  SELECT 4, e.file_path, e.name, 'possibly', 'import_leads_nowhere', lost.seen_at
  FROM (
    -- Many files have the same `from typing import Any`.
    SELECT replace(i.source, rtrim(i.source, replace(i.source, '.', '')), '') AS module,
      p.imported_name AS name, MIN(i.file_path || ':' || i.line_number) AS seen_at
    FROM module importer
    CROSS JOIN imports i ON i.file_path = importer.path AND i.resolved_path IS NULL
    CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.kind = 'named'
    GROUP BY 1, 2
  ) lost
  CROSS JOIN exports e ON e.name = lost.name AND e.is_re_export = 0
  CROSS JOIN module m ON m.path = e.file_path AND (
    m.place GLOB '*/' || lost.module || '.py' OR m.place GLOB '*/' || lost.module || '/__init__.py'
  )
)
SELECT file_path, name, used, why, seen_at
FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY file_path, name ORDER BY rank, why DESC, seen_at) AS position
  FROM found
)
WHERE position = 1
