use std::path::Path;

use super::{Config, Overrides, TsconfigPath, UserConfig};
use crate::Refusal;

impl UserConfig {
    /// The names of the settings that decide what an index holds, as far as they
    /// differ from those of `before`.
    pub fn changed_since(
        &self,
        before: &Self,
        root: &Path,
        state_dir: &Path,
    ) -> Result<Vec<&'static str>, Refusal> {
        let resolve = |user: &Self| {
            // The tsconfig of another commit need not be there any more.
            let user = Self { tsconfig_path: TsconfigPath::NotSet, ..user.clone() };
            Config::resolve(root, state_dir, user, &Overrides::default(), &mut |_| {})
        };
        let (old, new) = (resolve(before)?, resolve(self)?);
        let is_same = [
            ("include", old.include == new.include),
            (
                "excludeDirNames",
                old.exclude_dir_names == new.exclude_dir_names
                    && old.exclude_tracked_dir_names == new.exclude_tracked_dir_names,
            ),
            ("skipBundledFiles", old.skip_bundled_files == new.skip_bundled_files),
            ("python", old.languages.python == new.languages.python),
            ("go", old.languages.go == new.languages.go),
            ("rust", old.languages.rust == new.languages.rust),
            ("moreLanguages", old.languages.more == new.languages.more),
            ("tsconfigPath", before.tsconfig_path == self.tsconfig_path),
            ("clones", old.clones == new.clones),
            ("churn", old.churn == new.churn),
            ("boundaries", old.boundaries == new.boundaries),
            ("rules", old.rules == new.rules),
            ("entryFiles", old.entry_files == new.entry_files),
        ];
        Ok(is_same.into_iter().filter(|(_, same)| !same).map(|(name, _)| name).collect())
    }

    /// The same settings, but an answer may update the index.
    #[must_use]
    pub fn with_auto_index(self) -> Self {
        Self { auto_index: Some(true), ..self }
    }
}
