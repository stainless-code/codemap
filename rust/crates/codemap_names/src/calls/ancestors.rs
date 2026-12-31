//! Where Python looks for a member: the class, then those above it in the order of C3.
//! <https://docs.python.org/3/howto/mro.html>

use std::rc::Rc;

use codemap_text::OutsideBase;

use super::class_members::{ClassMembers, Member, MemberName, Owner};
use crate::texts::Name;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Ancestor {
    Own(Owner),
    /// A class of a package, or one that codemap can't find. By its import and name.
    Outside(Name, OutsideBase),
}

impl ClassMembers<'_> {
    /// Nothing if a class that nobody can look into comes before the one that has it.
    pub(super) fn find_in_order(
        &mut self,
        owner: Owner,
        name: MemberName,
        is_above: bool,
    ) -> rusqlite::Result<Option<Member>> {
        if !is_above && let Some(member) = self.own_member(owner, name)? {
            return Ok(Some(member));
        }
        let order = self.order_of(owner, &mut Vec::new())?;
        // Another base anywhere in it can give another order.
        for ancestor in &*order {
            if let Ancestor::Own(class) = ancestor {
                self.heritage_of(*class)?;
            }
        }
        for ancestor in order.iter().skip(1) {
            match *ancestor {
                Ancestor::Own(class) => {
                    if let Some(member) = self.own_member(class, name)? {
                        return Ok(Some(member));
                    }
                }
                Ancestor::Outside(_, base) => {
                    if base.may_have(self.texts.name_text(name.name)) {
                        return Ok(None);
                    }
                }
            }
        }
        Ok(None)
    }

    /// `below` are the classes that this is asked for, because code can make a circle.
    fn order_of(
        &mut self,
        owner: Owner,
        below: &mut Vec<Owner>,
    ) -> rusqlite::Result<Rc<[Ancestor]>> {
        if let Some(known) = self.orders.get(&owner) {
            return Ok(Rc::clone(known));
        }
        if below.contains(&owner) {
            return Ok([Ancestor::Own(owner)].into());
        }
        below.push(owner);
        let mut open = Vec::new();
        let mut bases = Vec::new();
        for row in self.heritage_of(owner)?.iter().filter(|row| row.is_extends) {
            let Some(base) = row.ancestor() else { continue };
            open.push(match base {
                Ancestor::Own(class) => self.order_of(class, below)?.to_vec(),
                Ancestor::Outside(..) => vec![base],
            });
            bases.push(base);
        }
        below.pop();
        open.push(bases);
        let order: Rc<[Ancestor]> = [vec![Ancestor::Own(owner)], merged(open)].concat().into();
        // Inside of a circle, the answer depends on where it began.
        if below.is_empty() {
            self.orders.insert(owner, Rc::clone(&order));
        }
        Ok(order)
    }
}

/// Takes the first class that no list still has behind another one.
fn merged(mut open: Vec<Vec<Ancestor>>) -> Vec<Ancestor> {
    let mut order = Vec::new();
    loop {
        open.retain(|list| !list.is_empty());
        let is_free = |one: &&Ancestor| !open.iter().any(|list| list[1..].contains(one));
        // Python refuses classes without such an order.
        let first = open.iter().map(|list| &list[0]);
        let Some(next) = first.clone().find(is_free).or_else(|| first.clone().next()).copied()
        else {
            return order;
        };
        for list in &mut open {
            list.retain(|one| *one != next);
        }
        order.push(next);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::texts::Texts;

    /// One letter for each class: the orders of the bases, and then the bases.
    fn order(lists: &[&str]) -> String {
        let mut texts = Texts::new();
        let outside = |name: Name| Ancestor::Outside(name, OutsideBase::Unknown);
        let mut read = |list: &&str| {
            list.split_terminator("").skip(1).map(|it| outside(texts.name(it))).collect()
        };
        let order = merged(lists.iter().map(&mut read).collect());
        let written = |one| match one {
            Ancestor::Outside(name, _) => texts.name_text(name),
            Ancestor::Own(_) => "?",
        };
        order.into_iter().map(written).collect()
    }

    #[test]
    fn the_order_is_that_of_python() {
        // `class D(B, C)` with `class B(A)` and `class C(A)`
        assert_eq!(order(&["BA", "CA", "BC"]), "BCA");
        // The example of the guide: `class A(B, C)`, `B(D, E)`, `C(D, F)`.
        assert_eq!(order(&["BDE", "CDF", "BC"]), "BCDEF");
        // Python refuses this one.
        assert_eq!(order(&["AB", "BA"]), "AB");
        assert_eq!(order(&[]), "");
    }
}
