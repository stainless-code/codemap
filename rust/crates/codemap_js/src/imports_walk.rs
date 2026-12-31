//! The walk for files where only the imports and the environment variables count: Vue, Svelte, Astro, MDX.

use oxc::ast::ast::{
    AccessorProperty, AccessorPropertyType, ArrowFunctionExpression, CallExpression, Decorator,
    Function, FunctionType, ImportAttribute, ImportExpression, MemberExpression, MethodDefinition,
    MethodDefinitionType, Program, PropertyDefinition, PropertyDefinitionType, SpreadElement,
    TSImportType, TSIndexedAccessType, VariableDeclarator,
};
use oxc::ast_visit::{Visit, walk};
use oxc::syntax::scope::ScopeFlags;

use crate::context::Context;
use crate::dynamic_imports::DynamicImports;

pub(crate) struct ImportsWalk<'a> {
    pub cx: Context<'a>,
    imports: DynamicImports<'a>,
}

impl<'a> ImportsWalk<'a> {
    pub(crate) fn new(cx: Context<'a>) -> Self {
        Self { cx, imports: DynamicImports::default() }
    }

    fn decorators(&mut self, decorators: &[Decorator<'a>]) {
        for decorator in decorators {
            self.visit_decorator(decorator);
        }
    }
}

impl<'a> Visit<'a> for ImportsWalk<'a> {
    fn visit_program(&mut self, it: &Program<'a>) {
        walk::walk_program(self, it);
        self.imports.exit_program(&mut self.cx, it);
    }

    fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
        let is_async = it.r#async
            && matches!(
                it.r#type,
                FunctionType::FunctionDeclaration | FunctionType::FunctionExpression
            );
        self.imports.enter_function(is_async);
        walk::walk_function(self, it, flags);
        self.imports.exit_function(is_async);
    }

    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        self.imports.enter_function(it.r#async);
        walk::walk_arrow_function_expression(self, it);
        self.imports.exit_function(it.r#async);
    }

    fn visit_method_definition(&mut self, it: &MethodDefinition<'a>) {
        if it.r#type == MethodDefinitionType::TSAbstractMethodDefinition {
            self.visit_property_key(&it.key);
            self.visit_function(&it.value, ScopeFlags::Function);
            return;
        }
        self.imports.enter_function(it.value.r#async);
        walk::walk_method_definition(self, it);
        self.imports.exit_function(it.value.r#async);
    }

    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        if it.r#type == PropertyDefinitionType::PropertyDefinition {
            walk::walk_property_definition(self, it);
            return;
        }
        self.decorators(&it.decorators);
        self.visit_property_key(&it.key);
        if let Some(annotation) = &it.type_annotation {
            self.visit_ts_type_annotation(annotation);
        }
    }

    fn visit_accessor_property(&mut self, it: &AccessorProperty<'a>) {
        if it.r#type == AccessorPropertyType::AccessorProperty {
            walk::walk_accessor_property(self, it);
            return;
        }
        self.decorators(&it.decorators);
        self.visit_property_key(&it.key);
        if let Some(annotation) = &it.type_annotation {
            self.visit_ts_type_annotation(annotation);
        }
    }

    fn visit_import_attribute(&mut self, _: &ImportAttribute<'a>) {}

    fn visit_variable_declarator(&mut self, it: &VariableDeclarator<'a>) {
        let it = self.alloc(it);
        self.cx.mark_env_variable(it);
        walk::walk_variable_declarator(self, it);
    }

    fn visit_member_expression(&mut self, it: &MemberExpression<'a>) {
        let it = self.alloc(it);
        self.cx.mark_env_member(it);
        walk::walk_member_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        let it = self.alloc(it);
        self.cx.mark_env_call(it);
        self.imports.call(&mut self.cx, it);
        walk::walk_call_expression(self, it);
    }

    fn visit_spread_element(&mut self, it: &SpreadElement<'a>) {
        let it = self.alloc(it);
        self.imports.spread(&self.cx, it);
        walk::walk_spread_element(self, it);
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        let it = self.alloc(it);
        self.imports.import(&mut self.cx, it);
        walk::walk_import_expression(self, it);
    }

    fn visit_ts_indexed_access_type(&mut self, it: &TSIndexedAccessType<'a>) {
        let it = self.alloc(it);
        self.imports.indexed_type(&self.cx, it);
        walk::walk_ts_indexed_access_type(self, it);
    }

    fn visit_ts_import_type(&mut self, it: &TSImportType<'a>) {
        let it = self.alloc(it);
        self.imports.import_type(&mut self.cx, it);
        walk::walk_ts_import_type(self, it);
    }
}
