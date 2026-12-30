//! The project where the change starts.

use codemap_commits::{Base, BaseIndex};
use codemap_project::config::UserConfig;
use codemap_project::{Config, Refusal};

pub(crate) struct Then {
    pub(crate) index: BaseIndex,
    /// All files, if somebody reads those that the index doesn't have.
    pub(crate) files: Option<Vec<String>>,
}

impl Then {
    pub(crate) fn open(
        config: &Config,
        commit: &str,
        user: &UserConfig,
        needs_all_files: bool,
    ) -> Result<Self, Refusal> {
        let mut index = Base { config, commit, user, with_all_files: false }.open()?;
        let files = needs_all_files.then(|| index.write_all_files(config, commit)).transpose()?;
        Ok(Self { index, files })
    }
}
