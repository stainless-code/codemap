//! Files that a framework gives to all others by a name, without an import.

use codemap_modules::followed_files;
use rusqlite::Connection;

use crate::affected::has_test_name;
use crate::sql::rows;

/// Folders with a `nuxt.config.ts`, or a `package.json` that names Nuxt. A layer has only
/// the first one. Each ends with a slash, except the project itself.
const NUXT_APPS: &str = "
    SELECT rtrim(path, replace(path, '/', '')) FROM files
    WHERE path GLOB 'nuxt.config.*' OR path GLOB '*/nuxt.config.*'
    UNION
    SELECT rtrim(declared_in, replace(declared_in, '/', '')) FROM declared_packages
    WHERE package = 'nuxt'";

/// Where code goes that all other code gets by its name.
/// <https://nuxt.com/docs/4.x/guide/concepts/auto-imports>
const NUXT_FOLDERS: [&str; 4] = ["components/", "composables/", "utils/", "server/utils/"];

/// The first of the files that Nuxt offers and whose uses may be missing here. Most
/// are known: `useCart()` and `<Cart />` have a row in `imports` of the kind `given`.
/// A config can name other folders, which nobody reads here.
pub(crate) fn offered_by_nuxt<'a>(
    db: &Connection,
    files: &[&'a str],
) -> rusqlite::Result<Option<&'a str>> {
    let may_be = |file: &&&str| NUXT_FOLDERS.iter().any(|folder| file.contains(folder));
    if !files.iter().any(|file| may_be(&file)) {
        return Ok(None);
    }
    let apps: Vec<String> = rows(db, NUXT_APPS, [], |row| row.get(0))?;
    let followed = followed_files(db)?;
    let is_offered = |file: &str| {
        apps.iter().filter_map(|app| file.strip_prefix(app.as_str())).any(|rest| {
            let places = ["", "app/", "shared/"];
            places.iter().filter_map(|place| rest.strip_prefix(place)).any(|rest| {
                NUXT_FOLDERS.iter().any(|folder| rest.starts_with(folder)) && !has_test_name(rest)
            })
        })
    };
    Ok(files.iter().copied().find(|file| is_offered(file) && !followed.contains(*file)))
}
