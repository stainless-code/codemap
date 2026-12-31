//! Answers questions in one process and prints how many milliseconds each took,
//! for `tasks/compare-impact.ts`. They come as lines of JSON.

use std::env;
use std::error::Error;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::time::Instant;

use codemap_impact::{
    AffectedProject, AffectedQuestion, Directions, ExploreQuestion, ImpactQuestion, PathVia,
    TestFilter, TraceQuestion, Via, affected, explore, find_impact, trace,
};
use codemap_modules::{Modules, Tsconfig};
use codemap_project::Config;
use codemap_project::config::Overrides;
use codemap_recipes::Catalog;
use serde::Deserialize;

/// The options of all commands, named as in the TypeScript version.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Question {
    command: String,
    target: String,
    direction: Option<String>,
    via: Option<String>,
    depth: Option<u32>,
    limit: Option<usize>,
    in_path: Option<String>,
    skip_via_base: bool,
    summary: bool,
    from: String,
    to: String,
    max_depth: Option<u32>,
    budget_chars: Option<u32>,
    names: Vec<String>,
    kind: Option<String>,
    changed_paths: Vec<String>,
    test_glob: Option<String>,
    test_glob_only: bool,
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut args = env::args().skip(1).map(PathBuf::from);
    let (Some(state_dir), Some(root)) = (args.next(), args.next()) else {
        return Err("the folder with an index, and its project".into());
    };
    let config = Config::load(&root, &state_dir, None, &Overrides::default(), &mut |_| ())?;
    let db = codemap_db::open_read_only(&config.database)?;
    db.set_prepared_statement_cache_capacity(100);
    let mut out = io::stdout();
    for line in io::stdin().lock().lines() {
        let question: Question = serde_json::from_str(&line?)?;
        let started = Instant::now();
        // Some questions have no answer, which takes time too.
        let length = question.answer(&db, &config).map_or(0, |answer| answer.len());
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        writeln!(out, "{elapsed:.2} {length}")?;
    }
    Ok(())
}

impl Question {
    fn answer(&self, db: &rusqlite::Connection, config: &Config) -> Result<String, Box<dyn Error>> {
        let in_path = self.in_path.as_deref();
        Ok(match &*self.command {
            "impact" => {
                let question = ImpactQuestion {
                    target: &self.target,
                    in_path,
                    direction: match self.direction.as_deref() {
                        Some("up") => Directions::Up,
                        Some("down") => Directions::Down,
                        _ => Directions::Both,
                    },
                    via: match self.via.as_deref() {
                        Some("calls") => Via::Calls,
                        Some("dependencies") => Via::Dependencies,
                        Some("imports") => Via::Imports,
                        _ => Via::All,
                    },
                    depth: self.depth,
                    limit: self.limit,
                    skip_via_base: self.skip_via_base,
                    is_summary: self.summary,
                    index_warning: None,
                };
                serde_json::to_string(&find_impact(db, Some(config), &question)?)?
            }
            "trace" => {
                let question = TraceQuestion {
                    from: &self.from,
                    to: &self.to,
                    max_depth: self.max_depth,
                    via: self.via.as_deref().map(|via| match via {
                        "dependencies" => PathVia::Dependencies,
                        "all" => PathVia::All,
                        _ => PathVia::Calls,
                    }),
                    budget_chars: self.budget_chars,
                };
                serde_json::to_string(&trace(db, config, &Catalog::default(), &question)?)?
            }
            "explore" => {
                let question = ExploreQuestion {
                    names: &self.names,
                    in_path,
                    depth: self.depth,
                    kind: self.kind.as_deref(),
                    budget_chars: self.budget_chars,
                };
                serde_json::to_string(&explore(db, config, &question)?)?
            }
            "affected" => {
                let project = AffectedProject {
                    root: &config.root,
                    modules: &Modules::new(&config.root, Tsconfig::Nearest),
                    test_reads: &config.test_reads,
                };
                let filter = TestFilter {
                    glob: self.test_glob.as_deref(),
                    is_glob_only: self.test_glob_only,
                };
                let changed = &self.changed_paths;
                let question = AffectedQuestion {
                    changed,
                    packages: &[],
                    are_typed: false,
                    filter,
                    since: None,
                    max_depth: self.max_depth,
                };
                serde_json::to_string(&affected(db, &project, &question)?)?
            }
            command => return Err(format!("no question `{command}`").into()),
        })
    }
}
