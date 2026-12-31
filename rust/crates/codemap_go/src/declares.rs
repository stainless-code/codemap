//! The names that a file gives to its package.

use gosyn::ast::{Declaration, Expression, File};

use crate::Declares;

pub(crate) fn of(file: &File) -> Declares {
    let mut found = Declares { package: file.pkg_name.name.clone(), ..Declares::default() };
    let mut add = |name: &str| {
        if !matches!(name, "_" | "init") && !found.names.iter().any(|known| known == name) {
            found.names.push(name.to_owned());
        }
    };
    let mut runs = false;
    for declaration in &file.decl {
        match declaration {
            Declaration::Function(function) if function.recv.is_none() => {
                runs |= function.name.name == "init";
                add(&function.name.name);
            }
            Declaration::Function(_) => {}
            Declaration::Type(types) => {
                types.specs.iter().for_each(|one| add(&one.name.name));
            }
            Declaration::Const(constants) => {
                constants.specs.iter().flat_map(|one| &one.name).for_each(|name| add(&name.name));
            }
            Declaration::Variable(variables) => {
                for one in &variables.specs {
                    one.name.iter().for_each(|name| add(&name.name));
                    runs |= one.values.iter().any(|value| matches!(value, Expression::Call(_)));
                }
            }
        }
    }
    found.runs = runs;
    found
}
