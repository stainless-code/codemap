//! What a function does: blocks, branches, loops and expressions.

use codemap_facts::Await;
use ra_ap_syntax::ast::{self, AstNode, HasArgList, HasGenericArgs, HasLoopBody};
use ra_ap_syntax::{SyntaxKind, SyntaxNode};
use serde_json::Value;

use crate::complexity::{Complexity, logic_of};
use crate::walk::Walk;

impl Walk<'_> {
    /// Whether the node was one of those that mean something here.
    pub(crate) fn expression(&mut self, node: &SyntaxNode) -> bool {
        macro_rules! read {
            ($kind:ident, $read:expr) => {{
                let node = ast::$kind::cast(node.clone()).expect("asked for its kind");
                $read(self, &node);
            }};
        }
        match node.kind() {
            SyntaxKind::BLOCK_EXPR => self.block(|walk| walk.code(node)),
            SyntaxKind::LET_STMT => read!(LetStmt, Self::let_statement),
            SyntaxKind::LET_EXPR => read!(LetExpr, Self::let_expression),
            SyntaxKind::IF_EXPR => read!(IfExpr, Self::if_expression),
            SyntaxKind::MATCH_EXPR => read!(MatchExpr, Self::match_expression),
            SyntaxKind::WHILE_EXPR => read!(WhileExpr, |walk: &mut Self, one: &ast::WhileExpr| {
                walk.branch();
                walk.nested(|walk| {
                    walk.maybe(one.condition().as_ref());
                    walk.maybe(one.loop_body().as_ref());
                });
            }),
            SyntaxKind::LOOP_EXPR => read!(LoopExpr, |walk: &mut Self, one: &ast::LoopExpr| {
                walk.branch();
                walk.nested(|walk| walk.maybe(one.loop_body().as_ref()));
            }),
            SyntaxKind::FOR_EXPR => read!(ForExpr, Self::for_loop),
            SyntaxKind::CLOSURE_EXPR => {
                read!(ClosureExpr, |walk: &mut Self, one| walk.closure(one, None));
            }
            SyntaxKind::BIN_EXPR => read!(BinExpr, Self::binary),
            SyntaxKind::CALL_EXPR => read!(CallExpr, Self::call),
            SyntaxKind::METHOD_CALL_EXPR => read!(MethodCallExpr, Self::method_call),
            SyntaxKind::FIELD_EXPR => read!(FieldExpr, Self::field),
            SyntaxKind::AWAIT_EXPR => read!(AwaitExpr, Self::waiting),
            SyntaxKind::MACRO_CALL => read!(MacroCall, Self::macro_call),
            SyntaxKind::RECORD_EXPR_FIELD => {
                read!(RecordExprField, |walk: &mut Self, one: &ast::RecordExprField| {
                    // `Point { x }` names the field and the value at once.
                    if let Some(name) = one.field_name() {
                        walk.refer(name.syntax().text_range(), "member", false);
                    }
                    walk.maybe(one.expr().as_ref());
                });
            }
            _ => return false,
        }
        true
    }

    /// What a block declares counts only in it. That of a function is a scope already.
    fn code(&mut self, node: &SyntaxNode) {
        let kind = self.facts.scopes[self.innermost().scope as usize].kind;
        if matches!(kind, "module" | "namespace" | "class" | "interface") {
            let lines = self.lines_of(node);
            self.push("block", None, None, lines);
            self.children(node);
            self.around.pop();
        } else {
            self.children(node);
        }
    }

    fn let_statement(&mut self, one: &ast::LetStmt) {
        self.maybe(one.ty().as_ref());
        self.maybe(one.initializer().as_ref());
        self.maybe(one.let_else().as_ref());
        let given = match one.ty() {
            Some(typ) => self.typ(&typ),
            None => one.initializer().and_then(|value| self.value(&value)),
        };
        if let Some(pattern) = one.pat() {
            self.pattern(&pattern, given.as_ref());
        }
    }

    /// `if let Some(store) = find()`. The names live as long as the block around it.
    fn let_expression(&mut self, one: &ast::LetExpr) {
        self.maybe(one.expr().as_ref());
        let given = one.expr().and_then(|value| self.value(&value));
        if let Some(pattern) = one.pat() {
            self.pattern(&pattern, given.as_ref());
        }
    }

    fn if_expression(&mut self, one: &ast::IfExpr) {
        self.branch();
        self.block(|walk| {
            walk.maybe(one.condition().as_ref());
            walk.nested(|walk| walk.maybe(one.then_branch().as_ref()));
        });
        match one.else_branch() {
            Some(ast::ElseBranch::IfExpr(next)) => {
                // `else if` is no deeper than the first one.
                self.count(|complexity| {
                    complexity.branches += 1;
                    complexity.cognitive += 1;
                });
                self.other_if(&next);
            }
            Some(ast::ElseBranch::Block(block)) => {
                self.count(|complexity| complexity.cognitive += 1);
                self.nested(|walk| walk.node(block.syntax()));
            }
            None => {}
        }
    }

    fn other_if(&mut self, one: &ast::IfExpr) {
        self.block(|walk| {
            walk.maybe(one.condition().as_ref());
            walk.nested(|walk| walk.maybe(one.then_branch().as_ref()));
        });
        match one.else_branch() {
            Some(ast::ElseBranch::IfExpr(next)) => {
                self.count(|complexity| {
                    complexity.branches += 1;
                    complexity.cognitive += 1;
                });
                self.other_if(&next);
            }
            Some(ast::ElseBranch::Block(block)) => {
                self.count(|complexity| complexity.cognitive += 1);
                self.nested(|walk| walk.node(block.syntax()));
            }
            None => {}
        }
    }

    fn match_expression(&mut self, one: &ast::MatchExpr) {
        self.maybe(one.expr().as_ref());
        let given = one.expr().and_then(|value| self.value(&value));
        self.count(Complexity::structure);
        self.nested(|walk| {
            for arm in one.match_arm_list().iter().flat_map(ast::MatchArmList::arms) {
                if !matches!(arm.pat(), Some(ast::Pat::WildcardPat(_))) {
                    walk.count(|complexity| complexity.branches += 1);
                }
                walk.block(|walk| {
                    if let Some(pattern) = arm.pat() {
                        walk.pattern(&pattern, given.as_ref());
                    }
                    walk.maybe(arm.guard().as_ref());
                    walk.maybe(arm.expr().as_ref());
                });
            }
        });
    }

    fn for_loop(&mut self, one: &ast::ForExpr) {
        self.maybe(one.iterable().as_ref());
        let given = one.iterable().and_then(|list| self.element(&list));
        self.branch();
        self.nested(|walk| {
            if let Some(pattern) = one.pat() {
                walk.pattern(&pattern, given.as_ref());
            }
            walk.maybe(one.loop_body().as_ref());
        });
    }

    /// `given` is what it gets.
    fn closure(&mut self, one: &ast::ClosureExpr, given: Option<&Value>) {
        self.nested(|walk| {
            for param in one.param_list().iter().flat_map(ast::ParamList::params) {
                walk.maybe(param.ty().as_ref());
                let written = param.ty().and_then(|typ| walk.typ(&typ));
                if let Some(pattern) = param.pat() {
                    walk.pattern(&pattern, written.as_ref().or(given));
                }
            }
            walk.maybe(one.ret_type().as_ref());
            walk.maybe(one.body().as_ref());
        });
    }

    fn binary(&mut self, one: &ast::BinExpr) {
        let is_part = one.syntax().parent().and_then(ast::BinExpr::cast);
        if logic_of(one).is_some() && is_part.as_ref().and_then(logic_of).is_none() {
            self.count(|complexity| complexity.logic(one));
        }
        if let Some(ast::BinaryOp::Assignment { .. }) = one.op_kind() {
            let before = std::mem::replace(&mut self.is_write, true);
            self.maybe(one.lhs().as_ref());
            self.is_write = before;
            self.maybe(one.rhs().as_ref());
        } else {
            self.children(one.syntax());
        }
    }

    fn call(&mut self, one: &ast::CallExpr) {
        self.push_call(one);
        self.maybe(one.expr().as_ref());
        self.maybe(one.arg_list().as_ref());
    }

    fn method_call(&mut self, one: &ast::MethodCallExpr) {
        self.push_method_call(one);
        self.maybe(one.receiver().as_ref());
        if let Some(name) = one.name_ref() {
            self.refer(name.syntax().text_range(), "member", false);
        }
        self.maybe(one.generic_arg_list().as_ref());
        for arg in one.arg_list().iter().flat_map(ast::ArgList::args) {
            if let ast::Expr::ClosureExpr(inner) = &arg {
                let given = self.each_of(one);
                self.closure(inner, given.as_ref());
            } else {
                self.node(arg.syntax());
            }
        }
    }

    fn field(&mut self, one: &ast::FieldExpr) {
        let is_write = std::mem::replace(&mut self.is_write, false);
        self.maybe(one.expr().as_ref());
        self.is_write = is_write;
        if let Some(name) = one.name_ref().filter(|name| name.ident_token().is_some()) {
            self.refer(name.syntax().text_range(), "member", false);
        }
    }

    fn waiting(&mut self, one: &ast::AwaitExpr) {
        let Some(value) = one.expr() else { return };
        let is_loop = |kind| {
            matches!(kind, SyntaxKind::FOR_EXPR | SyntaxKind::WHILE_EXPR | SyntaxKind::LOOP_EXPR)
        };
        let ends = |kind| matches!(kind, SyntaxKind::FN | SyntaxKind::CLOSURE_EXPR);
        let around = one.syntax().ancestors().map(|node| node.kind());
        let in_loop = around.take_while(|&kind| !ends(kind)).any(is_loop);
        let (at, _) = self.columns(one.syntax().text_range());
        let around = self.innermost();
        let waiting = Await {
            caller_path: self.path_of_caller(),
            expression: self.text_of(&value),
            callee: self.callee_of(&value),
            at,
            in_loop,
            in_try: false,
            scope: around.scope,
        };
        self.facts.awaits.push(waiting);
        self.node(value.syntax());
    }
}
