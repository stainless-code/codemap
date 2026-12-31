//! The disk as `oxc-resolver` sees it, through our door.

use std::io;
use std::path::{Path, PathBuf};

use codemap_disk::{Kind, is_planned, kind, own_kind, unwritten_path};
use oxc_resolver::{FileMetadata, FileSystem, FileSystemOs, ResolveError};

pub(crate) type Resolver = oxc_resolver::ResolverGeneric<Door>;

pub(crate) struct Door;

fn metadata(kind: Kind) -> FileMetadata {
    FileMetadata::new(kind == Kind::File, kind == Kind::Folder, kind == Kind::Link)
}

impl FileSystem for Door {
    fn new() -> Self {
        Self
    }

    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        codemap_disk::read(path)
    }

    fn read_to_string(&self, path: &Path) -> io::Result<String> {
        codemap_disk::read_to_string(path)
    }

    fn metadata(&self, path: &Path) -> io::Result<FileMetadata> {
        kind(path).map(metadata)
    }

    fn symlink_metadata(&self, path: &Path) -> io::Result<FileMetadata> {
        own_kind(path).map(metadata)
    }

    fn read_link(&self, path: &Path) -> Result<PathBuf, ResolveError> {
        if is_planned() {
            return codemap_disk::read_link(path).map_err(ResolveError::from);
        }
        // It knows which links of Windows nobody can follow.
        drop(own_kind(path));
        FileSystemOs::read_link(path)
    }

    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf> {
        if is_planned() {
            return codemap_disk::canonicalize(path);
        }
        if let Some(real) = unwritten_path(path) {
            return Ok(real);
        }
        drop(kind(path));
        FileSystemOs::canonicalize(path)
    }
}
