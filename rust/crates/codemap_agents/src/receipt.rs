use std::path::{Path, PathBuf};

use codemap_project::{Refusal, paths};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::files::{self, Change};
use crate::parts::Created;
use crate::{VERSION, jsonc};

/// What codemap wrote. It lies beside the skill, so that `uninstall` never
/// takes away what a person wrote.
#[derive(Debug)]
pub(crate) struct Receipt {
    boundary: PathBuf,
    file: PathBuf,
    pub(crate) leads_out: bool,
    content: Option<Content>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Content {
    #[serde(default)]
    tool: Value,
    #[serde(default)]
    version: Value,
    /// By name of the part
    wrote: Map<String, Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Written {
    #[serde(default)]
    pub(crate) sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) created: Option<Created>,
}

impl Receipt {
    pub(crate) fn read(skills: &Path, boundary: &Path) -> Result<Self, Refusal> {
        let file = skills.join("codemap/.codemap-managed");
        let leads_out = paths::leads_out(boundary, &file);
        let text = if leads_out { None } else { files::read_if_there(&file)? };
        let content = text.map(|text| {
            serde_json::from_str(&text).map_err(|_| {
                Refusal(format!(
                    "codemap: {} can't be read. Delete that folder and run `codemap agents install` again.",
                    file.display()
                ))
            })
        });
        let content = content.transpose()?;
        Ok(Self { boundary: boundary.to_owned(), file, leads_out, content })
    }

    pub(crate) fn version(&self) -> Option<&str> {
        self.content.as_ref()?.version.as_str()
    }

    pub(crate) fn names(&self) -> Vec<String> {
        self.content.iter().flat_map(|content| content.wrote.keys().cloned()).collect()
    }

    pub(crate) fn written(&self, name: &str) -> Option<Written> {
        let written = self.content.as_ref()?.wrote.get(name)?;
        serde_json::from_value(written.clone()).ok()
    }

    pub(crate) fn record(
        &mut self,
        name: &str,
        written: &Written,
        change: Option<Change>,
    ) -> Result<(), Refusal> {
        let mut wrote = self.content.as_ref().map_or_default(|old| old.wrote.clone());
        wrote.insert(name.to_owned(), serde_json::to_value(written).expect("plain values"));
        let content = Content { tool: "codemap".into(), version: VERSION.into(), wrote };
        self.save(Some(content), change)
    }

    pub(crate) fn forget(&mut self, name: &str, change: Option<Change>) -> Result<(), Refusal> {
        let Some(mut content) = self.content.clone() else { return Ok(()) };
        content.wrote.shift_remove(name);
        self.save((!content.wrote.is_empty()).then_some(content), change)
    }

    fn save(&mut self, content: Option<Content>, change: Option<Change>) -> Result<(), Refusal> {
        let text = content.as_ref().map(|content| format!("{}\n", jsonc::pretty(content, "  ")));
        let receipt = Change { file: self.file.clone(), content: text };
        let changes: Vec<Change> = change.into_iter().chain([receipt]).collect();
        files::write_all_or_nothing(&self.boundary, &changes)?;
        self.content = content;
        Ok(())
    }
}
