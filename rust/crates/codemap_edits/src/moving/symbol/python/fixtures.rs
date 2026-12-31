//! pytest finds a fixture by its name: in the file of the test, or in a `conftest.py`
//! above it, the nearest one first.

use codemap_modules::paths::name_of;

use super::super::super::plan::refuse;
use super::super::plan::Plan;
use super::Code;
use crate::Problem;
use crate::ask::Ask;
use crate::rename::{has_tests, reaches};

pub(super) struct Fixtures<'a> {
    pub(super) ask: &'a Ask<'a>,
    pub(super) plan: &'a Plan,
    pub(super) code: &'a Code,
}

impl Fixtures<'_> {
    pub(super) fn check(&self, name: &str) -> Result<(), Problem> {
        let Plan { from, to, .. } = self.plan;
        if self.is_fixture(name) {
            self.check_settings(name)?;
            self.check_askers(name)?;
        }
        let own: Vec<(String, String)> = self.ask.list(
            "SELECT DISTINCT f.name, f.file_path FROM symbols s
             JOIN calls c ON c.caller_symbol_id = s.id AND c.provenance = 'fixture'
             JOIN symbols f ON f.id = c.callee_symbol_id
             WHERE s.file_path = ?1 AND s.name = ?2 AND s.scope_local_id = 0 ORDER BY 1",
            [&**from, name],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        let is_lost = |(fixture, file): &&(String, String)| {
            let goes = file == from && self.plan.symbols.contains(fixture);
            !goes && !reaches(file, to) && is_place_of_fixtures(file, from)
        };
        let Some((fixture, file)) = own.iter().find(is_lost) else { return Ok(()) };
        refuse(format!("{name} asks for the fixture {fixture} of {file}, which {to} doesn't get."))
    }

    fn is_fixture(&self, name: &str) -> bool {
        self.ask.has(
            "SELECT 1 FROM symbols s JOIN decorators d ON d.target_symbol_id = s.id
             WHERE s.file_path = ?1 AND s.name = ?2
               AND (d.name = 'fixture' OR d.name LIKE '%.fixture')",
            [&*self.plan.from, name],
        )
    }

    fn check_settings(&self, name: &str) -> Result<(), Problem> {
        let statements = self.code.binders(name).filter_map(|it| {
            let statement = self.code.statement(self.code.statement_at(it.place.start)?);
            Some(&self.code.text[statement.place.start..it.place.start])
        });
        let decorators: String = statements.collect();
        if decorators.contains("autouse") {
            return refuse(format!(
                "the fixture {name} has `autouse`, so it would count for other tests."
            ));
        }
        if decorators.contains("name=") {
            return refuse(format!(
                "the fixture {name} has another name for tests, which codemap doesn't follow."
            ));
        }
        Ok(())
    }

    /// Whoever asks for the fixture today has to get it at its new place, and nobody else
    /// may get it instead of another one.
    fn check_askers(&self, name: &str) -> Result<(), Problem> {
        let Plan { from, to, .. } = self.plan;
        let askers = self.ask.texts(
            "SELECT DISTINCT c.file_path FROM calls c JOIN symbols f ON f.id = c.callee_symbol_id
             WHERE c.provenance = 'fixture' AND f.file_path = ?1 AND f.name = ?2 ORDER BY 1",
            [&**from, name],
        );
        // A module that `pytest_plugins` names has fixtures for tests anywhere.
        let is_near_its_tests = |file: &str| has_tests(file) || name_of(file) == "conftest.py";
        let is_lost = |asker: &&String| !reaches(to, asker) || !is_near_its_tests(asker);
        if let Some(asker) = askers.iter().find(is_lost) {
            return refuse(format!(
                "{asker} asks for the fixture {name}, and pytest wouldn't look for it in {to}."
            ));
        }
        let others = self.ask.texts(
            "SELECT s.file_path FROM symbols s JOIN decorators d ON d.target_symbol_id = s.id
             WHERE s.name = ?1 AND s.file_path <> ?2
               AND (d.name = 'fixture' OR d.name LIKE '%.fixture')
             UNION SELECT file_path FROM calls
             WHERE provenance = 'fixture' AND callee_name = ?1 AND callee_symbol_id IS NULL
             ORDER BY 1",
            [name, &**from],
        );
        let is_near = |other: &&String| reaches(to, other) || reaches(other, to);
        others.iter().find(is_near).map_or(Ok(()), |other| {
            refuse(format!(
                "{other} has another fixture {name}, and tests could get the wrong one."
            ))
        })
    }
}

/// A module that `pytest_plugins` names gives its fixtures to all tests.
fn is_place_of_fixtures(file: &str, from: &str) -> bool {
    file == from || name_of(file) == "conftest.py"
}
