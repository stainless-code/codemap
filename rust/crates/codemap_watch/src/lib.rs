//! Rings a bell when files of a project may have changed. See `README.md`.

mod bell;
mod places;
#[cfg(any(target_os = "linux", target_os = "android"))]
#[path = "linux.rs"]
mod system;
#[cfg(not(any(target_os = "linux", target_os = "android")))]
#[path = "others.rs"]
mod system;

use std::sync::Arc;

pub use bell::{Bell, End, Pace};
use codemap_project::Config;
use places::Places;

/// Rings the bell from now on, as long as the watcher is kept. What changed before
/// this comes back is nobody's to report, so look once more after it.
pub fn watch(config: &Config, bell: &Arc<Bell>) -> Result<Watcher, String> {
    let places = Arc::new(Places::of(config));
    let system = system::watch(Arc::clone(&places), Arc::clone(bell))?;
    Ok(Watcher { places, _system: system })
}

#[derive(Debug)]
pub struct Watcher {
    places: Arc<Places>,
    /// Gives everything back to the system when it is dropped.
    _system: system::Watching,
}

impl Watcher {
    /// For somebody who has looked and found nothing: asks Git what it ignores,
    /// so that a program which writes there all day doesn't ring all day.
    pub fn learn_what_is_ignored(&self) {
        self.places.learn_what_is_ignored();
    }
}
