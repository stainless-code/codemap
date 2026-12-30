//! `declare module "./events" { … }` in a module adds to that one. Its exports
//! are in scope there, so a free name in the block is `import("./events").Name`.

use codemap_text::globals::is_global;
use rustc_hash::FxHashSet;

use crate::context::Context;
use crate::rows::{DynamicImportRow, ReferenceKind, SourceKind, SymbolKind};

pub(crate) struct Augmentation<'a> {
    /// Of the block.
    pub scope: u32,
    pub module: &'a str,
}

struct Taken<'a> {
    name: &'a str,
    line: u32,
    column: u32,
}

pub(crate) fn push_names_of_augmented(cx: &mut Context<'_>, blocks: &[Augmentation<'_>]) {
    for block in blocks {
        let mut seen = FxHashSet::default();
        let mut taken = merged_with_exports(cx, block);
        taken.extend(free_names(cx, block));
        taken.retain(|taken| seen.insert(taken.name));
        cx.rows.dynamic_imports.extend(taken.into_iter().map(|taken| DynamicImportRow {
            line_start: taken.line,
            column_start: taken.column,
            source_kind: SourceKind::Type,
            source_text: cx.arena.alloc_str(block.module),
            in_async_fn: false,
            scope_local_id: block.scope,
            returned_to: None,
            type_taken: Some(taken.name),
        }));
    }
}

/// `interface Events` in the block and in the module are one.
fn merged_with_exports<'a>(cx: &Context<'a>, block: &Augmentation<'_>) -> Vec<Taken<'a>> {
    let symbols = cx.rows.symbols.iter();
    let own = symbols.filter(|symbol| symbol.scope_local_id == Some(block.scope));
    let can_merge =
        |kind| matches!(kind, SymbolKind::Interface | SymbolKind::Namespace | SymbolKind::Enum);
    own.filter(|symbol| symbol.is_exported && can_merge(symbol.kind))
        .map(|symbol| Taken {
            name: symbol.name,
            line: symbol.name_line.unwrap_or(symbol.line_start),
            column: symbol.name_column_start,
        })
        .collect()
}

fn free_names<'a>(cx: &Context<'a>, block: &Augmentation<'_>) -> Vec<Taken<'a>> {
    let declared: FxHashSet<(u32, &str)> = cx
        .rows
        .symbols
        .iter()
        .filter_map(|symbol| Some((symbol.scope_local_id?, symbol.name)))
        .collect();
    let imported: FxHashSet<&str> =
        cx.rows.import_specifiers.iter().map(|specifier| specifier.local_name).collect();
    let scopes_from = |scope: u32| {
        std::iter::successors(Some(scope), |&scope| cx.scopes.row(scope).parent_local_id)
    };
    let references = cx.rows.references.iter().filter(|reference| {
        reference.kind != ReferenceKind::Member
            && reference.unindexed_scope_local_id.is_none()
            && scopes_from(reference.scope_local_id).any(|scope| scope == block.scope)
            && !imported.contains(reference.name)
            && !is_global(reference.name)
            && !scopes_from(reference.scope_local_id)
                .any(|scope| declared.contains(&(scope, reference.name)))
    });
    references
        .map(|reference| Taken {
            name: reference.name,
            line: reference.line_start,
            column: reference.column_start,
        })
        .collect()
}
