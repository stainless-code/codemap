//! A package of the project, for those who ask where an import could lead.

use std::rc::Rc;

use crate::Modules;
use crate::json::texts;
use crate::manifest::Manifest;
use crate::own_packages::{OwnPackages, is_declaration, is_in_build_folder};
use crate::paths::{folder_of, folders_up_from, is_in_folder, join};
use crate::specifier::package_name;

#[derive(Clone)]
pub struct OwnPackage(Rc<Manifest>);

impl OwnPackage {
    pub fn name(&self) -> &str {
        self.0.name().unwrap_or_default()
    }

    pub(crate) fn manifest(&self) -> &Manifest {
        &self.0
    }

    /// Below the project, or `.` for the project itself.
    pub fn folder(&self) -> &str {
        &self.0.folder
    }

    /// The files that `exports` names for an import, without looking for them.
    pub fn exported_files(&self, specifier: &str) -> Vec<String> {
        let exports = self.0.fields.get("exports");
        let subpath = &specifier[package_name(specifier).len()..];
        let entry = exports.and_then(|exports| exports.get(format!(".{subpath}")));
        let entry = entry.or_else(|| exports.filter(|_| subpath.is_empty()));
        let files = entry.map_or_else(Vec::new, texts);
        files.into_iter().map(|file| join(self.folder(), file)).collect()
    }

    /// Whether `path` isn't source of this package: it was built, declares only
    /// types, or belongs to another one.
    pub fn is_not_source(&self, path: &str) -> bool {
        !is_in_folder(self.folder(), path)
            || is_declaration(path)
            || is_in_build_folder(&self.0, path)
            || is_in_folder(&join(self.folder(), "node_modules"), path)
    }

    /// Whether one of its entries is in `folder`.
    fn has_entry_in(&self, folder: &str) -> bool {
        let entries = ["exports", "main", "module"].map(|field| self.0.fields.get(field));
        let mut files = entries.into_iter().flatten().flat_map(texts);
        files.any(|file| is_in_folder(folder, &join(self.folder(), file)))
    }
}

impl Modules {
    /// The packages around a folder of the project, the nearest first.
    pub fn packages_around<'a>(&'a self, folder: &'a str) -> impl Iterator<Item = OwnPackage> + 'a {
        around(self.resolver.packages(), folder)
    }

    /// The package that an import in `file` means, which led to `resolved`.
    pub fn package_meant_by(
        &self,
        file: &str,
        specifier: &str,
        resolved: Option<&str>,
        is_project_file: impl Fn(&str) -> bool,
    ) -> Option<OwnPackage> {
        self.packages_meant_by(file, specifier, resolved, is_project_file)?.pop()
    }

    /// Also those that it is a build of, the outermost at the end.
    pub(crate) fn packages_meant_by(
        &self,
        file: &str,
        specifier: &str,
        resolved: Option<&str>,
        is_project_file: impl Fn(&str) -> bool,
    ) -> Option<Vec<OwnPackage>> {
        let name = package_name(specifier);
        let Some(resolved) = resolved else {
            let home = self.packages_around(folder_of(file)).next();
            return home.filter(|home| home.name() == name).map(|home| vec![home]);
        };
        // A build can hold a manifest with the name of its package. It isn't
        // part of the project, or the package names it as an entry.
        let mut holders = self.packages_around(folder_of(resolved)).filter(|package| {
            package.name() == name
                && (is_project_file(resolved)
                    || ["package.json", "deno.json", "deno.jsonc"]
                        .iter()
                        .any(|name| is_project_file(&join(package.folder(), name))))
        });
        let holder = holders.next()?;
        let outer: Vec<_> =
            holders.filter(|package| package.has_entry_in(holder.folder())).collect();
        Some(std::iter::once(holder).chain(outer).collect())
    }
}

fn around<'a>(packages: &'a OwnPackages, folder: &'a str) -> impl Iterator<Item = OwnPackage> + 'a {
    // `/` has no folder above it.
    let folders = folders_up_from(folder).take_while(|folder| *folder != "/");
    folders.filter_map(|folder| packages.named_package_in(folder)).map(OwnPackage)
}
