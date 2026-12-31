//! Folders that a file adds to `sys.path`, where Python looks for modules. Only
//! those count whose place the code says itself: a literal path, or one that
//! starts at `__file__`.

use ruff_python_ast::{Expr, ExprCall, Number, Operator, Stmt};
use ruff_text_size::Ranged;

use crate::walk::{AroundKind, Walk};

impl<'a> Walk<'a> {
    /// `sys.path.insert(0, HERE)`, `sys.path.append(…)`, and pytest's
    /// `monkeypatch.syspath_prepend(…)`.
    pub(crate) fn search_path(&mut self, call: &'a ExprCall) {
        let callee = self.text(call.func.range());
        let folder = match callee {
            "sys.path.insert" => call.arguments.args.get(1),
            "sys.path.append" | "site.addsitedir" => call.arguments.args.first(),
            _ if callee.ends_with(".syspath_prepend") => call.arguments.args.first(),
            _ => return,
        };
        let Some(folder) = folder else { return };
        let place = self.place_in_project(folder).map(|place| place.join("/"));
        self.mark_with("sys-path", call.range(), place.map(Into::into));
    }

    /// `spec_from_file_location("plug", HERE / "plug.py")` loads a file by its place.
    pub(crate) fn load_by_place(&mut self, call: &'a ExprCall) {
        let callee = self.text(call.func.range());
        let argument = |names: &[&str], at| {
            let mut found = names.iter().map(|name| call.arguments.find_argument_value(name, at));
            found.find_map(|found| found)
        };
        let path = match callee.rsplit('.').next().unwrap_or(callee) {
            "spec_from_file_location" => argument(&["location"], 1),
            "SourceFileLoader" => argument(&["path"], 1),
            "load_source" => argument(&["pathname"], 1),
            "run_path" => argument(&["path_name"], 0),
            _ => return,
        };
        let Some(path) = path else { return };
        let place = self.place_in_project(path).map(|place| format!("/{}", place.join("/")));
        let is_literal = place.is_some();
        let source = place.map_or_else(|| self.text(path.range()).into(), Into::into);
        self.load(call.range(), source, is_literal);
    }

    /// `HERE = os.path.dirname(__file__)`, for whoever uses `HERE` later.
    pub(crate) fn remember_folder(&mut self, statement: &'a Stmt) {
        if let Stmt::Assign(assign) = statement
            && let [Expr::Name(name)] = &*assign.targets
            && self.innermost().kind != AroundKind::Class
            && !assign.value.is_string_literal_expr()
            && let Some(place) = self.place_in_project(&assign.value)
        {
            self.folders.insert(self.text(name.range()), place);
        }
    }

    /// From the root of the project, part by part. Nothing if nobody can tell, or
    /// if it is outside.
    fn place_in_project(&self, path: &'a Expr) -> Option<Vec<&'a str>> {
        match path {
            Expr::StringLiteral(text) => {
                let path = self.inside_quotes(text.range());
                // Nothing is above the project, so somebody runs `"../common"` in the
                // folder of the file.
                let mut place = Vec::new();
                if path.starts_with("..") {
                    place.extend(self.path.split('/'));
                    place.pop();
                }
                follow(&mut place, path).then_some(place)
            }
            Expr::Name(name) if name.id == "__file__" => Some(self.path.split('/').collect()),
            Expr::Name(name) => self.folders.get(&*name.id).cloned(),
            Expr::Attribute(attribute) if attribute.attr.id == "parent" => {
                self.above(&attribute.value, 1)
            }
            Expr::Subscript(subscript) => {
                let Expr::Attribute(parents) = &*subscript.value else { return None };
                let Expr::NumberLiteral(number) = &*subscript.slice else { return None };
                let Number::Int(index) = &number.value else { return None };
                let steps = usize::from(index.as_u8()?) + 1;
                (parents.attr.id == "parents").then(|| self.above(&parents.value, steps))?
            }
            Expr::BinOp(sum) if sum.op == Operator::Div => {
                self.joined(&sum.left, std::iter::once(&*sum.right))
            }
            Expr::Call(call) => self.place_of_call(call),
            _ => None,
        }
    }

    fn place_of_call(&self, call: &'a ExprCall) -> Option<Vec<&'a str>> {
        let arguments = &*call.arguments.args;
        if let Expr::Attribute(method) = &*call.func
            && matches!(&*method.attr.id, "resolve" | "absolute" | "joinpath")
        {
            return self.joined(&method.value, arguments.iter());
        }
        let first = arguments.first()?;
        let function = self.text(call.func.range());
        match function.rsplit('.').next().unwrap_or(function) {
            "str" | "Path" | "abspath" | "realpath" | "normpath" | "fspath" | "join" => {
                self.joined(first, arguments[1..].iter())
            }
            "dirname" => self.above(first, 1),
            _ => None,
        }
    }

    fn above(&self, path: &'a Expr, steps: usize) -> Option<Vec<&'a str>> {
        let mut place = self.place_in_project(path)?;
        let length = place.len().checked_sub(steps)?;
        place.truncate(length);
        Some(place)
    }

    fn joined(
        &self,
        path: &'a Expr,
        parts: impl Iterator<Item = &'a Expr>,
    ) -> Option<Vec<&'a str>> {
        let mut place = self.place_in_project(path)?;
        for part in parts {
            let part = match part {
                Expr::StringLiteral(text) => self.inside_quotes(text.range()),
                Expr::Attribute(pardir) if pardir.attr.id == "pardir" => "..",
                _ => return None,
            };
            if !follow(&mut place, part) {
                return None;
            }
        }
        Some(place)
    }
}

/// Whether `path` stays in the project, seen from `place`.
fn follow<'a>(place: &mut Vec<&'a str>, path: &'a str) -> bool {
    !path.starts_with('/')
        && path.split('/').all(|part| match part {
            "" | "." => true,
            ".." => place.pop().is_some(),
            part => {
                place.push(part);
                true
            }
        })
}
