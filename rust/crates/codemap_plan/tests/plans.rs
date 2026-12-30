//! What a plan holds, with an index and without one.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_index::run_full;
use codemap_plan::{BadPath, NeedsAll, Note, Plan, Unusable};
use codemap_project::config::Overrides;
use codemap_project::{Config, git};
use codemap_recipes::{Catalog, Values, parse_values};
use tempfile::TempDir;

/// Walks up all imports from exact files.
const IMPORTERS: &str = "---
anchor: file
plan_scope: importers
plan_depth_param: depth
params:
  - name: file
    type: string
  - name: depth
    type: number
    default: 50
---
x
";

struct Project {
    _folder: TempDir,
    config: Config,
}

type Answer = (Result<Vec<String>, NeedsAll>, Vec<Note>, Option<Unusable>);

impl Project {
    fn new(files: &[(&str, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let recipe = [
            (".codemap/recipes/importers.sql", "SELECT 1"),
            (".codemap/recipes/importers.md", IMPORTERS),
            ("package.json", "{}"),
        ];
        for (path, text) in recipe.iter().chain(files) {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        let state = root.join(".codemap");
        let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ());
        Self { _folder: folder, config: config.unwrap() }
    }

    fn index(&self) {
        run_full(&self.config, false, &mut |_| ()).unwrap();
    }

    fn plan(&self, recipe: &str, params: &str) -> Answer {
        let recipe = Catalog::load(&self.config.state_dir).find(recipe).unwrap();
        let mut values = Values::new();
        parse_values(params, &mut values);
        let values = recipe.resolve(&values, Some(&self.config.root)).unwrap();
        let plan = Plan::make(&self.config, &recipe, &values).unwrap();
        (plan.files, plan.notes, plan.unusable)
    }

    /// The files, which must be the same with and without an index.
    fn files(&self, recipe: &str, params: &str) -> Vec<String> {
        let (from_disk, _, reason) = self.plan(recipe, params);
        assert_eq!(reason, Some(Unusable::Missing));
        self.index();
        let (from_index, _, reason) = self.plan(recipe, params);
        assert_eq!(reason, None);
        assert_eq!(from_disk, from_index);
        from_disk.unwrap()
    }
}

#[test]
fn walks_through_barrels_to_all_importers() {
    let project = Project::new(&[
        ("src/base.ts", "export const base = 1;"),
        ("src/index.ts", "export { base } from './base';"),
        ("app/uses.ts", "const { base } = require('../src');"),
        ("app/uses.test.ts", "import './uses';"),
        ("app/other.ts", "// import '../src'\nconst text = \"from '../src/base'\";"),
    ]);
    let files = project.files("importers", "file=src/base.ts");
    assert_eq!(files, ["app/uses.test.ts", "app/uses.ts", "src/base.ts", "src/index.ts"]);
    let (files, ..) = project.plan("importers", "file=src/base.ts,depth=1");
    assert_eq!(files.unwrap(), ["src/base.ts", "src/index.ts"]);
}

#[test]
fn finds_importers_of_a_file_that_is_gone() {
    let project = Project::new(&[
        ("src/lib/local.ts", "import '.';"),
        ("src/lib/uses.ts", "import './index';"),
        ("app/alias.ts", "import '#/lib/index';"),
        ("tsconfig.json", r##"{ "compilerOptions": { "paths": { "#/*": ["./src/*"] } } }"##),
    ]);
    let files = project.files("importers", "file=src/lib/index.ts");
    assert_eq!(files, ["app/alias.ts", "src/lib/local.ts", "src/lib/uses.ts"]);
}

#[test]
fn knows_a_file_that_is_gone_since_the_index() {
    let project = Project::new(&[
        ("src/base.ts", "export const base = 1;"),
        ("src/uses.ts", "import './base';"),
        (".codemap/config.json", r#"{ "autoIndex": false }"#),
    ]);
    project.index();
    fs::remove_file(project.config.root.join("src/base.ts")).unwrap();
    let (files, notes, reason) = project.plan("importers", "file=src/base.ts");
    assert_eq!(files.unwrap(), ["src/base.ts", "src/uses.ts"]);
    assert_eq!((notes, reason), (vec![], None));
}

#[test]
fn says_why_it_takes_the_whole_project() {
    let project = Project::new(&[
        ("src/uses.ts", "import 'nobody-knows'; import './gone';"),
        ("src/École.ts", "export const a = 1;"),
    ]);
    let note = |path: &str, problem| Note { path: path.to_owned(), problem };
    for (recipe, params, files, notes) in [
        ("importers", "", Err(NeedsAll::NoValue), vec![]),
        (
            "importers",
            "file=x/gone.ts",
            Err(NeedsAll::UnresolvedImports),
            vec![note("x/gone.ts", BadPath::Missing)],
        ),
        ("find-references", "name=default", Err(NeedsAll::NameNotInText), vec![]),
        // Only `a` to `z` are the same in both cases, as in SQLite.
        ("unused-imports", "in_file=SRC/Éc", Ok(vec!["src/École.ts".to_owned()]), vec![]),
        (
            "unused-imports",
            "in_file=SRC/éc",
            Ok(vec![]),
            vec![note("SRC/éc", BadPath::StartsNoFile)],
        ),
        ("duplicates", "", Err(NeedsAll::Always), vec![]),
    ] {
        let (found, noted, _) = project.plan(recipe, params);
        assert_eq!((found, noted), (files, notes), "{recipe} {params}");
    }
}

#[test]
fn a_name_that_most_files_have_needs_no_plan() {
    let files: Vec<String> = (0..201).map(|number| format!("src/{number}.ts")).collect();
    let files: Vec<(&str, &str)> = files.iter().map(|path| (&**path, "run();")).collect();
    let (few, ..) = Project::new(&files[1..]).plan("find-references", "name=run");
    assert_eq!(few.unwrap().len(), 200);
    let (many, ..) = Project::new(&files).plan("find-references", "name=run");
    assert_eq!(many, Err(NeedsAll::NameTooCommon));
}

#[test]
fn knows_every_kind_of_import() {
    let project = Project::new(&[
        ("src/x.ts", "export const x = 1;\nexport type X = 1;\n"),
        ("src/type.ts", "export type T = import(\"./x\").X;\n"),
        ("src/lazy.ts", "export const load = () => import(\"./x\");\n"),
        ("src/barrel.ts", "export { x } from \"./x\";\n"),
        ("src/other.ts", "export const other = 1;\n"),
    ]);
    let files = project.files("importers-of-file", "target=src/x.ts");
    assert_eq!(files, ["src/barrel.ts", "src/lazy.ts", "src/type.ts", "src/x.ts"]);
}

/// When nobody can list the files, only a recipe without a plan has an answer.
#[test]
fn makes_no_plan_when_only_the_whole_project_is_enough() {
    let project = Project::new(&[("a.ts", "export const run = 1;")]);
    let catalog = Catalog::load(&project.config.state_dir);
    let mut name = Values::new();
    parse_values("name=run", &mut name);
    let part_for = |recipe: &str| {
        let recipe = catalog.find(recipe).unwrap();
        let values = recipe.resolve(&name, None).unwrap();
        Plan::part_for(&project.config, &recipe, &values)
    };
    assert_eq!(part_for("find-references").unwrap().unwrap().files, ["a.ts"]);
    assert!(git::command(&project.config.root).args(["init", "-q"]).status().unwrap().success());
    fs::write(project.config.root.join(".git/index"), "broken").unwrap();
    assert!(part_for("find-references").is_err());
    assert!(part_for("find-export-sites").unwrap().is_none());
}
