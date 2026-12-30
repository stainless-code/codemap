use crate::rows::ThisClass;

/// Which class `this` belongs to.
#[derive(Debug, Default)]
pub(crate) struct ThisClasses {
    classes: Vec<Option<u32>>,
    owners: Vec<Option<ThisClass>>,
}

impl ThisClasses {
    pub(crate) fn current(&self) -> Option<ThisClass> {
        self.owners.last().copied().flatten()
    }

    pub(crate) fn enter_class(&mut self, scope_id: Option<u32>) {
        self.classes.push(scope_id);
        self.owners.push(None);
    }

    pub(crate) fn exit_class(&mut self) {
        self.classes.pop();
        self.owners.pop();
    }

    pub(crate) fn enter_member(&mut self, is_static: bool) {
        let scope_id = self.classes.last().copied().flatten();
        self.owners.push(scope_id.map(|scope_id| ThisClass { scope_id, is_static }));
    }

    pub(crate) fn enter_function_with_own_this(&mut self) {
        self.owners.push(None);
    }

    pub(crate) fn exit(&mut self) {
        self.owners.pop();
    }
}
