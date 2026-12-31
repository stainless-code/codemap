//! Recipes about a symbol: files that declare or name it, and those around them.

use codemap_answers::sql;
use codemap_project::{Config, find_files};
use codemap_recipes::{SYMBOL_PARAMS, Scope};
use codemap_text::js;
use serde_json::Value;

use crate::graph::{
    NAMED, around_calls, around_types, declared_in, files_naming, neighbours,
    sources_of_member_calls,
};
use crate::index::{from_disk, has_column, open};
use crate::mentions::{can_be_found, files_with};
use crate::name_checks::are_names_compared_exactly;
use crate::{NeedsAll, Plan, Problem, Unusable};

impl Plan<'_> {
    pub(crate) fn files_of_names(
        &mut self,
        config: &Config,
    ) -> Result<Result<Vec<String>, NeedsAll>, Problem> {
        let names = self.names();
        if names.is_empty() {
            return Ok(Err(NeedsAll::NoValue));
        }
        let query = &self.recipe.sql;
        if !are_names_compared_exactly(query) {
            return Ok(Err(NeedsAll::NamePattern));
        }
        let scope = self.scope();
        let named = NAMED.into_iter().filter(|(table, ..)| sql::reads(query, table));
        let named: Vec<_> = named.collect();
        let mut tables = vec!["symbols"];
        tables.extend(named.iter().map(|(table, ..)| *table));
        tables.push(match scope {
            Scope::Ancestors | Scope::Descendants => "type_heritage",
            Scope::Neighbours | Scope::Importers | Scope::Calls => "dependencies",
        });
        if scope == Scope::Calls || tables.contains(&"calls") {
            tables.extend(["calls", "call_sources"]);
        }
        let db = match open(config, &tables) {
            Ok(db) => db,
            Err(reason) => {
                self.unusable = Some(reason);
                return self.files_of_names_on_disk(config, &names);
            }
        };
        if scope == Scope::Calls && !has_column(&db, "calls", Some("provenance"))? {
            self.unusable = Some(Unusable::Legacy);
            return Ok(Err(NeedsAll::CallsWithoutProvenance));
        }

        let mut files = declared_in(&db, &names)?;
        match scope {
            Scope::Ancestors | Scope::Descendants => {
                let is_upwards = scope == Scope::Ancestors;
                files.extend(around_types(&db, &names, self.depth(), is_upwards)?);
            }
            Scope::Neighbours | Scope::Importers | Scope::Calls => {
                files.extend(neighbours(&db, &files)?);
            }
        }
        if scope == Scope::Calls {
            files.extend(around_calls(&db, &names, self.depth())?);
        }
        for source in named {
            files.extend(files_naming(&db, &names, source)?);
        }
        if sql::reads(query, "calls") {
            files.extend(sources_of_member_calls(&db, &names)?);
        }
        Ok(Ok(files))
    }

    /// Without an index, a use of a name looks like its declaration.
    fn files_of_names_on_disk(
        &mut self,
        config: &Config,
        names: &[String],
    ) -> Result<Result<Vec<String>, NeedsAll>, Problem> {
        if self.scope() != Scope::Neighbours {
            return Ok(Err(NeedsAll::WalkWithoutIndex));
        }
        let needs_only_mentions = self.needs_only_mentions();
        if needs_only_mentions && !names.iter().all(|name| can_be_found(name)) {
            return Ok(Err(NeedsAll::NameNotInText));
        }
        let all = self.project.insert(find_files(config)?.paths);
        let mut files = files_with(&config.root, all, names);
        if !needs_only_mentions {
            files.extend(neighbours(&from_disk(config, all)?, &files)?);
        } else if files.len() > 200 && files.len() > all.len() / 4 {
            return Ok(Err(NeedsAll::NameTooCommon));
        }
        Ok(Ok(files))
    }

    /// `run` for `thing.run`.
    fn names(&self) -> Vec<String> {
        let params = self.values.iter().filter(|(name, _)| SYMBOL_PARAMS.contains(&&***name));
        let last_part = |(_, value): (&String, &Value)| {
            let parts = value.as_str()?.split('.').map(js::trim);
            Some(parts.rev().find(|part| !part.is_empty())?.to_owned())
        };
        params.filter_map(last_part).collect()
    }
}
