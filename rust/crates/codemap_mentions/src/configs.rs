//! Configs of tools that codemap doesn't know: a script beside a `package.json`
//! that gives away one object, as `typedoc.mjs` does. Each tool looks there for its
//! own name.

use codemap_js::oxc::ast::ast::{
    AssignmentTarget, ExportDefaultDeclarationKind, Expression, Program, Statement,
};
use codemap_js::{Allocator, Source};
use codemap_project::Config;
use codemap_search::files;
use rusqlite::Connection;

use crate::{BIGGEST, Problem};

/// Nobody imports them, and they export nothing by a name. One that calls itself a
/// config can stand anywhere, as `app/mdc.config.ts` does.
const SCRIPTS: &str = "
    SELECT f.path
    FROM files f
    WHERE f.path GLOB '*.config.*' AND f.path NOT GLOB '*.d.*ts'
      AND f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
      AND NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = f.path)
    UNION
    SELECT f.path
    FROM (
      SELECT DISTINCT rtrim(path, replace(path, '/', '')) AS folder
      FROM files WHERE '/' || path GLOB '*/package.json'
    ) m
    -- The paths in a folder sort between \"folder/\" and \"folder0\".
    CROSS JOIN files f ON f.path > m.folder
      AND f.path < iif(m.folder = '', char(1114111), rtrim(m.folder, '/') || '0')
      AND instr(substr(f.path, length(m.folder) + 1), '/') = 0
    WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
      AND NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = f.path)
      AND NOT EXISTS (
        SELECT 1 FROM exports e WHERE e.file_path = f.path AND e.is_default = 0 AND e.kind = 'value'
      )
    ORDER BY 1";

pub fn find_configs(db: &Connection, config: &Config) -> Result<Vec<String>, Problem> {
    let mut scripts = db.prepare(SCRIPTS)?;
    let mut paths: Vec<String> =
        scripts.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
    let mut bytes = Vec::new();
    paths.retain(|path| {
        files::read(&config.root, path, BIGGEST, &mut bytes).is_ok()
            && is_config(path, &String::from_utf8_lossy(&bytes))
    });
    Ok(paths)
}

fn is_config(path: &str, text: &str) -> bool {
    let arena = Allocator::new();
    Source::read(&arena, path, text).is_some_and(|source| {
        source.program.body.iter().any(|statement| gives_an_object(statement, source.program))
    })
}

/// `export default defineConfig({ … })` or `module.exports = { … }`
fn gives_an_object(statement: &Statement, program: &Program) -> bool {
    match statement {
        Statement::ExportDefaultDeclaration(export) => match &export.declaration {
            ExportDefaultDeclarationKind::FunctionDeclaration(_)
            | ExportDefaultDeclarationKind::ClassDeclaration(_)
            | ExportDefaultDeclarationKind::TSInterfaceDeclaration(_) => false,
            value => value.as_expression().is_some_and(|value| is_object(value, program)),
        },
        // `export { default } from "../tool.config"`
        Statement::ExportFromDeclaration(export) => {
            export.specifiers.iter().any(|specifier| specifier.exported.name() == "default")
        }
        Statement::ExpressionStatement(statement) => {
            let Expression::AssignmentExpression(it) = &statement.expression else { return false };
            let AssignmentTarget::StaticMemberExpression(target) = &it.left else { return false };
            target.property.name == "exports"
                && target.object.is_specific_id("module")
                && is_object(&it.right, program)
        }
        _ => false,
    }
}

fn is_object(value: &Expression, program: &Program) -> bool {
    match value.get_inner_expression() {
        Expression::ObjectExpression(_) | Expression::CallExpression(_) => true,
        Expression::Identifier(name) => {
            let declarations = program.body.iter().filter_map(|statement| match statement {
                Statement::VariableDeclaration(it) => Some(&it.declarations),
                _ => None,
            });
            declarations.flatten().any(|it| {
                it.id.get_identifier_name().is_some_and(|id| id == name.name)
                    && it.init.as_ref().is_some_and(|init| {
                        matches!(
                            init.get_inner_expression(),
                            Expression::ObjectExpression(_) | Expression::CallExpression(_)
                        )
                    })
            })
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_config_gives_away_one_object() {
        for text in [
            "export default { entryPoints: [] };",
            "export default defineConfig({});",
            "/** @type {X} */\nconst config = {};\nexport default config;",
            "export default {} satisfies Config;",
            "module.exports = { a: 1 };",
            "export { default } from '../tool.config';",
        ] {
            assert!(is_config("tool.ts", text), "{text}");
        }
        for text in [
            "export default 'hello';",
            "export default function run() {}",
            "export default class {}",
            "const run = () => {};\nexport default run;",
            "exports.a = {};",
        ] {
            assert!(!is_config("tool.ts", text), "{text}");
        }
    }
}
