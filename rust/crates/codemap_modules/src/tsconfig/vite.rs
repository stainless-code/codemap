//! Aliases of Vite, for a project that has them nowhere else.

use std::path::{Path, PathBuf};
use std::rc::Rc;

use codemap_js::vite_aliases;
use codemap_text::VITE_CONFIGS;

use super::{Mapping, Tsconfigs, folder};
use crate::paths::{resolve, text};

/// What counts in the config: each alias with the full path of its place.
pub(crate) fn aliases_in(config: &Path) -> Vec<(String, String)> {
    let Ok(bytes) = codemap_disk::read(config) else { return Vec::new() };
    let aliases = vite_aliases(&text(config), &String::from_utf8_lossy(&bytes));
    let place = |place: &str| text(&resolve(folder(config), place));
    aliases.into_iter().map(|alias| (alias.name, place(&alias.place))).collect()
}

impl Tsconfigs {
    /// One for each alias, because Vite takes the first that fits and not the
    /// longest.
    pub(super) fn vite_mappings(&self, start: &Path) -> Rc<[Rc<Mapping>]> {
        self.of_vite.get(start, || {
            // The config of an app is beside its manifest.
            if !codemap_disk::is_file(&start.join("package.json")) {
                return start.parent().map_or_default(|above| self.vite_mappings(above));
            }
            let config = VITE_CONFIGS.iter().map(|name| start.join(name));
            let config = config.into_iter().find(|config| codemap_disk::is_file(config));
            let aliases = config.map_or_default(|config: PathBuf| aliases_in(&config));
            let mapping = |(name, place): (String, String)| {
                let inside = (format!("{name}/*"), vec![format!("{place}/*")]);
                Rc::new(Mapping { paths: vec![(name, vec![place]), inside], base_url: None })
            };
            aliases.into_iter().map(mapping).collect()
        })
    }
}
