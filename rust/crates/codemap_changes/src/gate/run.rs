//! Asks the gates.

use std::cell::OnceCell;

use codemap_answers::Row;
use codemap_commits::{Base, Place, changed_since, changed_to_working_tree, moved_paths};
use codemap_db::rusqlite::Connection;
use codemap_project::config::{Gate, GateLevel, GateScope};
use codemap_project::{Config, Refusal, git, state};
use codemap_query::signals::{Asked, FileHashes, params_as_text};
use codemap_query::{Findings, Question, introduced_rows, path_columns, why_no_base};
use codemap_recipes::{Catalog, Recipe, Resolved, is_list_limit, no_limits};
use rustc_hash::{FxHashMap, FxHashSet};

use super::changes::{GateChanges, Trial};
use super::limits::{BaseLimits, Limits, refuse_committed_index};
use super::result::{BrokenGate, CountedGate, GateOutcome, GateResult, Status};
use crate::cycles::{CycleRow, GrownCycle, compare_cycles};
use crate::then::Then;

pub const STARTER_HINT: &str = "`codemap gate --init` shows gates to start with.";

/// `open` gives the index of the project, up to date. It only runs if there is
/// a gate to ask, and twice if the base has no index yet.
pub fn run_gates(
    limits: &Limits,
    config: &Config,
    open: impl FnMut() -> Result<Connection, Refusal>,
    warn: &mut dyn FnMut(&str),
) -> Result<GateResult, Refusal> {
    if limits.base.is_some() {
        refuse_committed_index(config)?;
    }
    let is_free = limits.all().next().is_none();
    let nothing_counts = limits.base.as_ref().filter(|_| limits.gates.is_empty()).map(|base| {
        let short = base.commit.get(..10).unwrap_or(&base.commit);
        format!("No gates are configured at the merge base {short}, so nothing counted.")
    });
    if is_free {
        let none = nothing_counts.unwrap_or_else(|| {
            let places = state::CONFIGS
                .iter()
                .map(|name| config.state_dir.join(name).display().to_string())
                .collect::<Vec<_>>();
            format!("No gates are configured (looked in {}).", places.join(", "))
        });
        return Ok(GateResult {
            status: Status::Pass,
            general_warning: Some(format!("{none} {STARTER_HINT}")),
            changes: limits.base.as_ref().map(|base| base.changes.clone()),
            gates: Vec::new(),
        });
    }

    let run = Run::prepare(limits, config, open, warn)?;
    if let Some(notice) = nothing_changed(limits, config) {
        warn(&notice);
    }
    let gates: Vec<GateOutcome> =
        limits.gates.iter().map(|gate| run.ask(gate, &limits.recipes)).collect();
    Ok(GateResult {
        status: status_of(&gates),
        general_warning: nothing_counts,
        changes: run.try_new_gates(),
        gates,
    })
}

/// On the main branch, `--base main` compares a commit with itself. A gate that
/// only looks at the change then passes whatever is in the commit.
fn nothing_changed(limits: &Limits, config: &Config) -> Option<String> {
    let base = limits.base.as_ref()?;
    let looks_at_change = |gate: &&Gate| gate.scope.is_some_and(|scope| scope != GateScope::All);
    let gate = limits.gates.iter().find(looks_at_change)?;
    if git::head(&config.root) != base.commit
        || !changed_since(place_of(config), &base.commit, false).is_ok_and(|files| files.is_empty())
    {
        return None;
    }
    let short = base.commit.get(..10).unwrap_or(&base.commit);
    Some(format!(
        "The working tree has nothing that the merge base {short} doesn't have, so gates like \"{}\" had no change to look at. To judge the last commit, use `--base HEAD~1`.",
        gate.name
    ))
}

fn status_of(gates: &[GateOutcome]) -> Status {
    let mut failed = gates.iter().filter(|gate| gate.is_failed()).peekable();
    if failed.peek().is_none() {
        return Status::Pass;
    }
    let blocks = |gate: &GateOutcome| {
        matches!(gate, GateOutcome::Broken(_)) || gate.level() == GateLevel::Error
    };
    if failed.any(blocks) { Status::Fail } else { Status::Warn }
}

/// What the scopes need, or why it can't be had.
type Known<T> = Option<Result<T, String>>;

struct Run<'a> {
    limits: &'a Limits,
    config: &'a Config,
    db: Connection,
    /// For gates with the scope `introduced`.
    base: Known<Then>,
    /// For gates with the scope `changed`.
    changed_files: Known<FxHashSet<String>>,
    moved: OnceCell<Result<FxHashMap<String, String>, String>>,
}

/// Whether a gate reads files at the base that the index doesn't have.
fn reads_all_files(limits: &Limits, base: &BaseLimits) -> bool {
    let reads = |sql: &str| Question { sql, ..Question::default() }.reads_all_files();
    let mut introduced = limits.all().filter(|gate| gate.scope == Some(GateScope::Introduced));
    introduced.any(|gate| {
        let id = gate.recipe.as_deref().unwrap_or_default();
        let recipes = [&limits.recipes, &base.new_recipes].map(|recipes| recipes.find(id));
        recipes.iter().flatten().any(|recipe| reads(&recipe.sql))
            || gate.sql.as_deref().is_some_and(reads)
    })
}

impl<'a> Run<'a> {
    fn prepare(
        limits: &'a Limits,
        config: &'a Config,
        mut open: impl FnMut() -> Result<Connection, Refusal>,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Self, Refusal> {
        let has = |scope| limits.all().find(|gate| gate.scope == Some(scope));
        let (introduced, changed) = (has(GateScope::Introduced), has(GateScope::Changed));
        if let Some(gate) = introduced.or(changed).filter(|_| limits.base.is_none()) {
            let scope = if introduced.is_some() { "introduced" } else { "changed" };
            return Err(Refusal(format!(
                "Gate \"{}\" scope \"{scope}\" requires --base <ref>.",
                gate.name
            )));
        }
        let base = limits.base.as_ref();
        let changed_files = base.filter(|_| changed.is_some()).map(|base| {
            changed_since(place_of(config), &base.commit, false)
                .map_err(|Refusal(reason)| reason.replacen("--changed-since", "--base", 1))
        });
        let (db, index) = match base.filter(|_| introduced.is_some()) {
            None => (open()?, None),
            Some(base) => {
                let BaseLimits { commit, user, .. } = base;
                let with_all_files = reads_all_files(limits, base);
                let base = Base { config, commit, user, with_all_files };
                let (db, then) = Then::open_with(&base, open)?;
                (db, Some(then.map_err(|reason| format!("--base: {reason}"))))
            }
        };
        if let Some(warning) = index.iter().flatten().find_map(|then| then.index.warning()) {
            warn(&warning);
        }
        Ok(Self { limits, config, db, base: index, changed_files, moved: OnceCell::new() })
    }

    fn ask(&self, gate: &Gate, recipes: &Catalog) -> GateOutcome {
        let Gate { name, level, .. } = gate;
        self.count(gate, recipes).map_or_else(
            |error| {
                GateOutcome::Broken(BrokenGate {
                    name: name.clone(),
                    level: *level,
                    status: Status::Fail,
                    error,
                })
            },
            GateOutcome::Counted,
        )
    }

    fn try_new_gates(&self) -> Option<GateChanges> {
        let base = self.limits.base.as_ref()?;
        let mut changes = base.changes.clone();
        if let GateChanges::Read { gates, .. } = &mut changes {
            for change in gates {
                let gate = base.new_gates.iter().find(|gate| gate.name == change.name);
                change.after_merge = gate.map(|gate| match self.ask(gate, &base.new_recipes) {
                    GateOutcome::Broken(gate) => Trial::Broken { error: gate.error },
                    GateOutcome::Counted(gate) => Trial::Counted {
                        count: gate.count,
                        counted: gate.counted,
                        max: gate.max,
                        warnings: gate.warnings,
                    },
                });
            }
        }
        Some(changes)
    }

    fn count(&self, gate: &Gate, recipes: &Catalog) -> Result<CountedGate, String> {
        let scope = match gate.scope.unwrap_or_default() {
            GateScope::All => Scope::All,
            GateScope::Changed => Scope::Changed(known(self.changed_files.as_ref())?),
            GateScope::Introduced => Scope::Introduced(known(self.base.as_ref())?),
        };
        let recipe = gate.recipe.as_ref().map(|id| find_recipe(recipes, id)).transpose()?;
        let recipe = recipe.as_ref();
        let source = if recipe.is_some() { "recipe" } else { "sql" };
        let from_source = |reason: String| format!("{source}: {reason}");

        let given = gate.params.clone().unwrap_or_default();
        let values = match recipe {
            Some(recipe) => {
                let mut values = no_limits(recipe.params());
                values.retain(|name, _| is_list_limit(name));
                values.extend(given.clone());
                recipe
                    .resolve(&values, Some(&self.config.root))
                    .map_err(|reason| format!("params: {reason}"))?
            }
            None => Resolved(Vec::new()),
        };
        let sql = recipe.map(|recipe| &recipe.sql).or(gate.sql.as_ref());
        let question = Question {
            sql: sql.ok_or("it has no query.")?,
            recipe,
            values: &values.0,
            search_bounds: self.limits.search_bounds.as_ref(),
            ..Question::default()
        };
        let Found { rows, warnings, grown } =
            self.find(gate, question, scope)?.map_err(from_source)?;
        let rows = self.with_signals(rows, question, &values).map_err(from_source)?;

        let group = recipe.and_then(|recipe| recipe.group.as_ref());
        let findings = Findings::count(&rows, group).map_err(from_source)?;
        let has_own_actions = rows.first().is_none_or(|row| row.contains_key("actions"));
        let actions = recipe.filter(|_| !has_own_actions).map(|recipe| recipe.actions_for(&given));
        let (count, max) = (findings.count as u64, gate.max.unwrap_or(0));
        Ok(CountedGate {
            name: gate.name.clone(),
            level: gate.level,
            message: gate.message.clone(),
            status: if count > max { Status::Fail } else { Status::Pass },
            count,
            counted: group.map(|_| findings.in_words),
            max,
            grown_cycles: grown,
            warnings,
            actions: actions.unwrap_or_default(),
            rows,
        })
    }

    /// The outer error is about the scope, the inner one about the query.
    fn find(
        &self,
        gate: &Gate,
        question: Question,
        scope: Scope,
    ) -> Result<Result<Found, String>, String> {
        if let Scope::Introduced(_) = scope
            && let Some(reason) = why_no_base(question.sql)
        {
            return Err(format!(
                "scope \"introduced\": {reason}, so there is nothing to compare with. Use scope \"changed\" or \"all\"."
            ));
        }
        Ok(self.find_rows(gate, question, scope))
    }

    /// Whether the change also changes the setting that is wrong. The new one
    /// counts after the merge, so whoever renames a folder and the pattern for
    /// it together isn't stopped by the old pattern.
    fn is_repaired(&self, gate: &Gate, setting: &str) -> bool {
        let Some(base) = &self.limits.base else { return false };
        let GateChanges::Read { gates, settings } = &base.changes else { return false };
        settings.iter().any(|changed| changed == setting)
            || setting == "params" && gates.iter().any(|changed| changed.name == gate.name)
    }

    fn find_rows(&self, gate: &Gate, question: Question, scope: Scope) -> Result<Found, String> {
        // Without a file to search, there is nothing to complain about.
        let question = Question { may_have_no_files: true, ..question };
        let now = question.prepare(&self.db, self.config)?;
        let mut rows = now.rows()?.into_objects();
        let mut notices = now.notices_without_cut()?;
        let is_repaired =
            notices.wrong_setting.is_some_and(|setting| self.is_repaired(gate, setting));
        if let Some(reason) = notices.not_measured.take().filter(|_| !is_repaired) {
            return Err(reason);
        }
        let mut warnings = notices.in_words();
        let mut grown = Vec::new();
        let cut = match scope {
            Scope::All => now.cut_notice(Some(&rows)),
            Scope::Changed(files) => {
                rows.retain(|row| is_about(row, files));
                now.only(files).cut_notice(Some(&rows))
            }
            Scope::Introduced(base) => {
                let Then { index, files, .. } = base;
                let then = Question { files: files.as_deref(), texts: Some(base), ..question }
                    .prepare(&index.db, &index.config)?;
                if let Some(reason) = then.why_not_measured()? {
                    return Err(format!(
                        "the merge base can't be compared. {reason} Or use scope \"changed\" or \"all\"."
                    ));
                }
                let before = then.rows()?.into_objects();
                let cut = now.cut_notice(Some(&rows)).or_else(|| {
                    let cut = then.cut_notice(Some(&before))?;
                    Some(format!("At the merge base, {cut}"))
                });
                let new_gaps = then.gaps().iter().filter(|gap| !warnings.contains(gap));
                let new_gaps: Vec<String> =
                    new_gaps.map(|gap| format!("At the merge base: {gap}")).collect();
                warnings.extend(new_gaps);
                let unwritten: FxHashSet<String> = index.unwritten.iter().cloned().collect();
                rows.retain(|row| !is_about(row, &unwritten));
                (rows, grown) = self.introduced(&before, rows, question.recipe)?;
                cut
            }
        };
        warnings.extend(cut);
        Ok(Found { rows, warnings, grown })
    }

    fn introduced(
        &self,
        before: &[Row],
        mut now: Vec<Row>,
        recipe: Option<&Recipe>,
    ) -> Result<(Vec<Row>, Vec<GrownCycle>), String> {
        let cycles = |rows: &[Row]| rows.iter().map(CycleRow::from_row).collect::<Option<Vec<_>>>();
        if recipe.is_some_and(|recipe| recipe.id == "circular-imports")
            && let (Some(before), Some(current)) = (cycles(before), cycles(&now))
        {
            let compared = compare_cycles(&before, &current, || self.moved().cloned())?;
            let added: FxHashSet<usize> = compared.added.into_iter().collect();
            let mut at = 0..;
            now.retain(|_| at.next().is_some_and(|at| added.contains(&at)));
            return Ok((now, compared.grown));
        }
        let mut problem = None;
        let added = introduced_rows(before, &now, recipe, || {
            self.moved().cloned().unwrap_or_else(|reason| {
                problem = Some(reason);
                FxHashMap::default()
            })
        })?;
        problem.map_or(Ok((added, Vec::new())), Err)
    }

    /// The path now for the path at the base.
    fn moved(&self) -> Result<&FxHashMap<String, String>, String> {
        let find = || {
            let base = self.limits.base.as_ref().ok_or("There is no base.")?;
            changed_to_working_tree(place_of(self.config), &base.commit)
                .map(|changed| moved_paths(&changed.files))
                .map_err(|Refusal(reason)| reason)
        };
        self.moved.get_or_init(find).as_ref().map_err(Clone::clone)
    }

    fn with_signals(
        &self,
        mut rows: Vec<Row>,
        Question { sql, recipe, .. }: Question,
        values: &Resolved,
    ) -> Result<Vec<Row>, String> {
        let params = recipe.map(|recipe| params_as_text(recipe.params(), values));
        let asked = Asked {
            recipe: recipe.map(|recipe| &*recipe.id),
            sql,
            params: &params.unwrap_or_default(),
        };
        let identity = recipe.and_then(|recipe| recipe.identity.as_ref());
        asked.add_signals(&mut rows, identity, &mut FileHashes::new(&self.db))?;
        Ok(rows)
    }
}

#[derive(Clone, Copy)]
enum Scope<'a> {
    All,
    Changed(&'a FxHashSet<String>),
    Introduced(&'a Then),
}

struct Found {
    rows: Vec<Row>,
    warnings: Vec<String>,
    grown: Vec<GrownCycle>,
}

fn known<T>(known: Option<&Result<T, String>>) -> Result<&T, String> {
    known.ok_or("it needs a base.")?.as_ref().map_err(Clone::clone)
}

fn place_of(config: &Config) -> Place<'_> {
    Place { root: &config.root, state_dir: &config.state_dir }
}

fn find_recipe(recipes: &Catalog, id: &str) -> Result<Recipe, String> {
    recipes.find(id).ok_or_else(|| {
        if recipes.problem_of(id).is_some() || codemap_recipes::new_name(id).is_some() {
            recipes.unknown(id, "recipe")
        } else {
            format!("recipe: unknown recipe \"{id}\".")
        }
    })
}

/// A row without a path isn't about any file.
fn is_about(row: &Row, files: &FxHashSet<String>) -> bool {
    path_columns(None).iter().any(|column| {
        row.get(*column).and_then(|path| path.as_str()).is_some_and(|path| files.contains(path))
    })
}
