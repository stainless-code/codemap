//! What the code says about a value, as linking walks it later: a type, or a way to one
//! over members and calls. The format is that of `symbols.value_type` and
//! `calls.receiver_type`, and `codemap_names/src/calls/receivers.rs` reads it.

use serde_json::{Value, json};

/// Longer ones are left out: nobody writes them, a program does.
const LONGEST: usize = 200;

/// `s.repo.open()` for an `s: Store` is a [`Way::of_type`] with two steps behind it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Way {
    root: Value,
    is_type: bool,
    steps: Vec<Value>,
}

impl Way {
    /// A value of this type, by the name that the file has for it.
    pub fn of_type(name: &str) -> Self {
        Self { root: name.into(), is_type: true, steps: Vec::new() }
    }

    /// A list of such values, by the format of [`Self::of_type`].
    #[must_use]
    pub fn listed(self) -> Self {
        Self { root: json!({ "[]": self.root }), ..self }
    }

    /// What a name of the file or of a scope around stands for: a function, a class, a
    /// variable.
    pub fn of_name(name: &str) -> Self {
        Self { root: name.into(), is_type: false, steps: Vec::new() }
    }

    /// The object that a method belongs to, or the class itself.
    pub fn of_own(class_scope: u32, is_class: bool) -> Self {
        let mut root = json!({ "this": class_scope });
        if is_class {
            root["isStatic"] = true.into();
        }
        Self { root, is_type: false, steps: Vec::new() }
    }

    #[must_use]
    pub fn member(self, name: &str) -> Self {
        self.with(format!(".{name}").into())
    }

    /// One of a list.
    #[must_use]
    pub fn element(self) -> Self {
        self.member("[]")
    }

    /// What a method gives that is called with so many arguments. Languages with overloads
    /// say it in one step.
    #[must_use]
    pub fn method(self, name: &str, args: usize) -> Self {
        self.member(&method_step(name, args))
    }

    /// What a call of it gives.
    #[must_use]
    pub fn called(self) -> Self {
        self.with(json!([]))
    }

    #[must_use]
    pub fn awaited(self) -> Self {
        self.with("await".into())
    }

    /// What an `async` function gives before somebody waits for it.
    #[must_use]
    pub fn promised(self) -> Self {
        self.with("promise".into())
    }

    fn with(mut self, step: Value) -> Self {
        self.steps.push(step);
        self
    }

    /// Whether it says more than the names in the code do: a type, a member of the own
    /// object, or what a call gives.
    pub fn says_more(&self) -> bool {
        let is_member = |step: &Value| step.as_str().is_some_and(|step| step.starts_with('.'));
        self.is_type
            || self.root.is_object() && !self.steps.is_empty()
            || !self.steps.iter().all(is_member)
    }

    pub fn to_json(&self) -> Option<String> {
        let text = if self.is_type && self.steps.is_empty() {
            self.root.to_string()
        } else {
            let root = if self.is_type { json!({ "type": self.root }) } else { self.root.clone() };
            std::iter::once(root).chain(self.steps.iter().cloned()).collect::<Value>().to_string()
        };
        (text.len() <= LONGEST).then_some(text)
    }
}

/// `open(2)`
pub fn method_step(name: &str, args: usize) -> String {
    format!("{name}({args})")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_way_is_written_as_linking_reads_it() {
        let store = || Way::of_type("store.Store");
        let written = [
            (store(), r#""store.Store""#),
            (store().member("repo").called(), r#"[{"type":"store.Store"},".repo",[]]"#),
            (store().promised(), r#"[{"type":"store.Store"},"promise"]"#),
            (Way::of_name("open").called().awaited(), r#"["open",[],"await"]"#),
            (Way::of_own(3, false).member("repo"), r#"[{"this":3},".repo"]"#),
            (store().listed().element(), r#"[{"type":{"[]":"store.Store"}},".[]"]"#),
            (Way::of_name("open(0)").method("put", 2), r#"["open(0)",".put(2)"]"#),
            (Way::of_own(3, true), r#"[{"this":3,"isStatic":true}]"#),
        ];
        for (way, json) in written {
            assert_eq!(way.to_json().as_deref(), Some(json));
        }
        assert_eq!(Way::of_type(&"a".repeat(200)).to_json(), None);
    }
}
