//! `@` that stands only in a `vite.config.js`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::fs;
use std::path::Path;

use project::codemap;
use serde_json::json;

const VITE: &str = "import { defineConfig } from 'vite'
export default defineConfig({ resolve: { alias: { '@': path.resolve(__dirname, 'src') } } })
";
const JSCONFIG: &str = "{ \"compilerOptions\": { \"paths\": { \"@/*\": [\"./src/*\"] } } }";

/// An app in React, and beside it a package that has nothing to do with it.
fn shop() -> (tempfile::TempDir, std::path::PathBuf) {
    let (folder, top) = project::make(true);
    let step = json!({ "write": {
        "web/package.json": "{ \"name\": \"web\", \"dependencies\": { \"react\": \"19\" } }",
        "web/src/prices.js": "export const total = () => 1;\n",
        "web/src/ui/index.js": "export { Card } from './Card';\n",
        "web/src/ui/Card.jsx": "import { total } from '@/prices';\nexport const Card = () => <b>{total()}</b>;\n",
        "web/src/App.jsx": "import { Card } from '@/ui';\nconst Late = lazy(() => import('@/Late.jsx'));\nexport const App = () => <><Card /><Late /></>;\n",
        "web/src/Late.jsx": "export default () => null;\n",
        "web/src/App.test.jsx": "import { App } from '@/App';\ntest('shows', () => App);\n",
        "other/package.json": "{ \"name\": \"other\" }",
        "other/src/prices.js": "import { total } from '@/prices';\ntotal();\n",
    }});
    serde_json::from_value::<project::Step>(step).unwrap().apply(&top);
    (folder, top)
}

/// Everything that depends on where an import leads.
fn links(top: &Path) -> String {
    let tables = [
        "SELECT 'import', file_path, source, resolved_path FROM imports",
        "SELECT 'export', file_path, name, resolved_path FROM exports",
        "SELECT 'load', file_path, source_text, resolved_path FROM dynamic_imports",
        "SELECT 'edge', from_path, to_path, NULL FROM dependencies",
        "SELECT 'use', n.path || ':' || r.line_start || ':' || r.column_start, b.resolution_kind, s.file_path || ' ' || s.name
         FROM bindings b JOIN \"references\" r ON r.id = b.reference_id JOIN file_numbers n ON n.id = r.file
         LEFT JOIN symbols s ON s.id = b.resolved_symbol_id",
    ];
    let sql = format!("SELECT * FROM ({}) ORDER BY 1, 2, 3, 4", tables.join(" UNION ALL "));
    let answer = codemap(top, &["query", "--json", &sql]);
    let config = |line: &&str| !line.contains("vite");
    answer.out.replace("},{", "},\n{").split('\n').filter(config).collect::<Vec<_>>().join("\n")
}

#[test]
fn an_alias_of_vite_leads_like_one_of_a_tsconfig() {
    let (_folder, top) = shop();
    let without = links(&top);
    fs::write(top.join("web/jsconfig.json"), JSCONFIG).unwrap();
    fs::write(top.join("web/tsconfig.json"), JSCONFIG).unwrap();
    let by_tsconfig = links(&top);
    assert_ne!(without, by_tsconfig);
    fs::remove_file(top.join("web/jsconfig.json")).unwrap();
    fs::remove_file(top.join("web/tsconfig.json")).unwrap();
    assert_eq!(links(&top), without);

    fs::write(top.join("web/vite.config.js"), VITE).unwrap();
    assert_eq!(links(&top), by_tsconfig);
    let affected = codemap(&top, &["affected", "web/src/prices.js"]);
    assert!(affected.out.contains("web/src/App.test.jsx"), "{}", affected.out);
}

#[test]
fn a_changed_alias_leads_elsewhere_and_a_tsconfig_comes_first() {
    let (_folder, top) = shop();
    let target = || {
        let sql = "SELECT resolved_path AS at FROM imports WHERE file_path = 'web/src/ui/Card.jsx'";
        let answer = codemap(&top, &["query", "--json", sql]);
        let rows: serde_json::Value = serde_json::from_str(&answer.out).unwrap();
        rows[0]["at"].as_str().map(str::to_owned)
    };
    fs::create_dir(top.join("web/lib")).unwrap();
    fs::write(top.join("web/lib/prices.js"), "export const total = () => 2;\n").unwrap();
    fs::write(top.join("web/vite.config.js"), VITE).unwrap();
    assert_eq!(target().as_deref(), Some("web/src/prices.js"));
    fs::write(top.join("web/vite.config.js"), VITE.replace("'src'", "'lib'")).unwrap();
    assert_eq!(target().as_deref(), Some("web/lib/prices.js"));
    fs::write(top.join("web/tsconfig.json"), JSCONFIG).unwrap();
    assert_eq!(target().as_deref(), Some("web/src/prices.js"));
}

/// The style of the names that are there.
#[test]
fn a_move_writes_the_alias() {
    let (_folder, top) = shop();
    fs::write(top.join("web/vite.config.js"), VITE).unwrap();
    codemap(&top, &["move", "web/src/prices.js", "web/src/money/prices.js", "--yes"]);
    let card = fs::read_to_string(top.join("web/src/ui/Card.jsx")).unwrap();
    assert!(card.contains("from '@/money/prices'"), "{card}");
}
