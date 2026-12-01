use swc_common::{sync::Lrc, FileName, SourceMap as SwcSourceMap, SyntaxContext, DUMMY_SP};
use swc_ecma_ast::*;
use swc_ecma_parser::{parse_file_as_expr, Syntax};
use swc_ecma_visit::{VisitMut, VisitMutWith};

use crate::config::ClassToFunctionConfig;
use crate::utils::ast_helpers::*;
use crate::utils::source_positions::SourcePositions;

fn create_this_expr() -> Expr {
    Expr::This(ThisExpr { span: DUMMY_SP })
}

/// The parameter of the function that defines a class, which passes the superclass.
fn superclass_param(class_name: Option<&str>) -> &'static str {
    if class_name == Some("superclass") {
        "__lively_superclass__"
    } else {
        "superclass"
    }
}

/// Whether the function that defines a class named `name` binds that name to the class,
/// as the body of a native class does. The function's own variables keep their meaning.
fn binds_class_name_in_body(name: &str) -> bool {
    name != "__lively_class__" && name != "__lively_classholder__"
}

/// Transform ES6 classes to lively's class system
///
/// Transforms:
/// ```js
/// class MyClass extends Base {
///   field = 1;
///   method() { return super.method(); }
/// }
/// ```
/// into:
/// ```js
/// const MyClass = initializeES6ClassForLively(
///   "MyClass",
///   function() { /* constructor */ },
///   Base,
///   [ /* method descriptors */ ],
///   { /* class metadata */ }
/// );
/// ```
pub struct ClassTransform {
    config: ClassToFunctionConfig,
    _module_id: String,
    _package_name: Option<String>,
    _package_version: Option<String>,
    default_class_counter: usize,
    /// Depth > 0 means we're inside a function body. Babel still transforms
    /// nested classes, but uses a local class holder and does not subscribe to
    /// top-level superclass binding changes there.
    fn_depth: u32,
    /// Converts span positions into the `start`/`end` offsets of the class metadata.
    positions: SourcePositions,
}

struct SuperRewriter {
    class_name: String,
    function_node: String,
    is_static: bool,
    saw_direct_super_call: bool,
    /// Whether `super` in object literal methods refers to the class, as in the property
    /// descriptors of `static get properties()`. Elsewhere it refers to the object's prototype.
    lowers_object_method_super: bool,
    /// The number of object literal methods around the visited node whose `super` stays native.
    native_super_depth: u32,
    temp_counter: usize,
    /// Stack of temporary variable names to hoist into each enclosing function body.
    scope_temps: Vec<Vec<String>>,
    /// Temporaries allocated outside any method body (for example in a method's own parameter defaults).
    outer_temps: Vec<String>,
}

fn is_directive_stmt(stmt: &Stmt) -> bool {
    matches!(
        stmt,
        Stmt::Expr(ExprStmt { expr, .. }) if matches!(&**expr, Expr::Lit(Lit::Str(_)))
    )
}

fn build_hoisted_var_decl(names: &[String]) -> Stmt {
    Stmt::Decl(Decl::Var(Box::new(VarDecl {
        span: DUMMY_SP,
        ctxt: SyntaxContext::empty(),
        kind: VarDeclKind::Var,
        declare: false,
        decls: names
            .iter()
            .map(|name| VarDeclarator {
                span: DUMMY_SP,
                name: Pat::Ident(BindingIdent {
                    id: Ident::new(name.as_str().into(), DUMMY_SP, SyntaxContext::empty()),
                    type_ann: None,
                }),
                init: None,
                definite: false,
            })
            .collect(),
    })))
}

fn prepend_hoisted_vars(stmts: &mut Vec<Stmt>, names: &[String]) {
    if names.is_empty() {
        return;
    }
    let insert_idx = stmts
        .iter()
        .take_while(|stmt| is_directive_stmt(stmt))
        .count();
    stmts.insert(insert_idx, build_hoisted_var_decl(names));
}

fn parse_config_expr(source: &str) -> Expr {
    let cm = Lrc::new(SwcSourceMap::default());
    let fm = cm.new_source_file(FileName::Anon.into(), source.to_string());
    parse_file_as_expr(
        &fm,
        Syntax::Es(Default::default()),
        Default::default(),
        None,
        &mut vec![],
    )
    .map(|expr| *expr)
    .unwrap_or_else(|_| parse_expr_or_ident(source))
}

impl SuperRewriter {
    fn new(class_name: &str, function_node: &str, is_static: bool) -> Self {
        Self {
            class_name: class_name.to_string(),
            function_node: function_node.to_string(),
            is_static,
            saw_direct_super_call: false,
            lowers_object_method_super: false,
            native_super_depth: 0,
            temp_counter: 0,
            scope_temps: Vec::new(),
            outer_temps: Vec::new(),
        }
    }

    fn allocate_temp(&mut self, prefix: &str) -> String {
        let name = format!("__{}_{}__", prefix, self.temp_counter);
        self.temp_counter += 1;
        if let Some(frame) = self.scope_temps.last_mut() {
            frame.push(name.clone());
        } else {
            self.outer_temps.push(name.clone());
        }
        name
    }

    fn super_holder_expr(&self) -> Expr {
        let class_ident = create_ident_expr(&self.class_name);
        let target = if self.is_static {
            class_ident
        } else {
            create_member_expr(class_ident, "prototype")
        };
        create_call_expr(
            create_member_expr(create_ident_expr("Object"), "getPrototypeOf"),
            vec![to_expr_or_spread(target)],
        )
    }

    fn function_node_expr(&self) -> Expr {
        create_ident_expr(&self.function_node)
    }

    fn super_prop_expr(&self, prop: &SuperProp) -> Option<Expr> {
        match prop {
            SuperProp::Ident(ident) => Some(create_string_expr(ident.sym.as_ref())),
            SuperProp::Computed(computed) => Some(*computed.expr.clone()),
        }
    }

    fn super_static_key(&self, prop: &SuperProp) -> Option<Expr> {
        match prop {
            SuperProp::Ident(ident) => Some(create_string_expr(ident.sym.as_ref())),
            SuperProp::Computed(computed) => match &*computed.expr {
                Expr::Lit(Lit::Str(s)) => Some(Expr::Lit(Lit::Str(s.clone()))),
                Expr::Lit(Lit::Num(n)) => Some(Expr::Lit(Lit::Num(n.clone()))),
                _ => None,
            },
        }
    }

    fn property_key_call(&self, expr: Expr) -> Expr {
        create_call_expr(
            create_member_expr(self.function_node_expr(), "_propertyKey"),
            vec![to_expr_or_spread(expr)],
        )
    }

    fn assign_op_to_binary_op(op: AssignOp) -> Option<(BinaryOp, bool)> {
        match op {
            AssignOp::AddAssign => Some((BinaryOp::Add, false)),
            AssignOp::SubAssign => Some((BinaryOp::Sub, false)),
            AssignOp::MulAssign => Some((BinaryOp::Mul, false)),
            AssignOp::DivAssign => Some((BinaryOp::Div, false)),
            AssignOp::ModAssign => Some((BinaryOp::Mod, false)),
            AssignOp::ExpAssign => Some((BinaryOp::Exp, false)),
            AssignOp::LShiftAssign => Some((BinaryOp::LShift, false)),
            AssignOp::RShiftAssign => Some((BinaryOp::RShift, false)),
            AssignOp::ZeroFillRShiftAssign => Some((BinaryOp::ZeroFillRShift, false)),
            AssignOp::BitAndAssign => Some((BinaryOp::BitAnd, false)),
            AssignOp::BitXorAssign => Some((BinaryOp::BitXor, false)),
            AssignOp::BitOrAssign => Some((BinaryOp::BitOr, false)),
            AssignOp::AndAssign => Some((BinaryOp::LogicalAnd, true)),
            AssignOp::OrAssign => Some((BinaryOp::LogicalOr, true)),
            AssignOp::NullishAssign => Some((BinaryOp::NullishCoalescing, true)),
            AssignOp::Assign => None,
        }
    }

    fn private_name_to_ident_name(private_name: &PrivateName) -> IdentName {
        IdentName::new(format!("_{}", private_name.name.as_ref()).into(), DUMMY_SP)
    }

    fn replace_super_get(&self, prop: Expr) -> Expr {
        create_call_expr(
            create_member_expr(self.function_node_expr(), "_get"),
            vec![
                to_expr_or_spread(self.super_holder_expr()),
                to_expr_or_spread(prop),
                to_expr_or_spread(create_this_expr()),
            ],
        )
    }

    fn replace_super_set(&self, prop: Expr, value: Expr) -> Expr {
        create_call_expr(
            create_member_expr(self.function_node_expr(), "_set"),
            vec![
                to_expr_or_spread(self.super_holder_expr()),
                to_expr_or_spread(prop),
                to_expr_or_spread(value),
                to_expr_or_spread(create_this_expr()),
            ],
        )
    }

    fn replace_super_assign(&mut self, prop: &SuperProp, op: AssignOp, right: Expr) -> Option<Expr> {
        let Some((bin_op, is_logical)) = Self::assign_op_to_binary_op(op) else {
            return self
                .super_prop_expr(prop)
                .map(|prop_expr| self.replace_super_set(prop_expr, right));
        };
        let build_op = |this: &Self, key_expr: Expr, rhs: Expr| {
            if is_logical {
                Expr::Bin(BinExpr {
                    span: DUMMY_SP,
                    op: bin_op,
                    left: Box::new(this.replace_super_get(key_expr.clone())),
                    right: Box::new(this.replace_super_set(key_expr, rhs)),
                })
            } else {
                let computed = Expr::Bin(BinExpr {
                    span: DUMMY_SP,
                    op: bin_op,
                    left: Box::new(this.replace_super_get(key_expr.clone())),
                    right: Box::new(rhs),
                });
                this.replace_super_set(key_expr, computed)
            }
        };
        if let Some(static_key) = self.super_static_key(prop) {
            return Some(build_op(self, static_key, right));
        }
        let SuperProp::Computed(computed) = prop else {
            return None;
        };
        let key_var = self.allocate_temp("lively_super_key");
        let assign_key = create_assign_expr(
            expr_to_assign_target(create_ident_expr(&key_var)),
            self.property_key_call(*computed.expr.clone()),
        );
        let body_expr = build_op(self, create_ident_expr(&key_var), right);
        Some(Expr::Paren(ParenExpr {
            span: DUMMY_SP,
            expr: Box::new(Expr::Seq(SeqExpr {
                span: DUMMY_SP,
                exprs: vec![Box::new(assign_key), Box::new(body_expr)],
            })),
        }))
    }

    fn replace_super_update(&mut self, prop: &SuperProp, op: UpdateOp, prefix: bool) -> Option<Expr> {
        if let Some(static_key) = self.super_static_key(prop) {
            let val_var = self.allocate_temp("lively_super_val");
            let init_val = create_assign_expr(
                expr_to_assign_target(create_ident_expr(&val_var)),
                self.replace_super_get(static_key.clone()),
            );
            let exprs = if prefix {
                vec![
                    Box::new(init_val),
                    Box::new(self.replace_super_set(
                        static_key,
                        Expr::Update(UpdateExpr {
                            span: DUMMY_SP,
                            op,
                            prefix: true,
                            arg: Box::new(create_ident_expr(&val_var)),
                        }),
                    )),
                ]
            } else {
                let res_var = self.allocate_temp("lively_super_res");
                vec![
                    Box::new(init_val),
                    Box::new(create_assign_expr(
                        expr_to_assign_target(create_ident_expr(&res_var)),
                        Expr::Update(UpdateExpr {
                            span: DUMMY_SP,
                            op,
                            prefix: false,
                            arg: Box::new(create_ident_expr(&val_var)),
                        }),
                    )),
                    Box::new(self.replace_super_set(static_key, create_ident_expr(&val_var))),
                    Box::new(create_ident_expr(&res_var)),
                ]
            };
            return Some(Expr::Paren(ParenExpr {
                span: DUMMY_SP,
                expr: Box::new(Expr::Seq(SeqExpr {
                    span: DUMMY_SP,
                    exprs,
                })),
            }));
        }
        let SuperProp::Computed(computed) = prop else {
            return None;
        };
        let key_var = self.allocate_temp("lively_super_key");
        let val_var = self.allocate_temp("lively_super_val");
        let init_key = create_assign_expr(
            expr_to_assign_target(create_ident_expr(&key_var)),
            self.property_key_call(*computed.expr.clone()),
        );
        let init_val = create_assign_expr(
            expr_to_assign_target(create_ident_expr(&val_var)),
            self.replace_super_get(create_ident_expr(&key_var)),
        );
        let exprs = if prefix {
            vec![
                Box::new(init_key),
                Box::new(init_val),
                Box::new(self.replace_super_set(
                    create_ident_expr(&key_var),
                    Expr::Update(UpdateExpr {
                        span: DUMMY_SP,
                        op,
                        prefix: true,
                        arg: Box::new(create_ident_expr(&val_var)),
                    }),
                )),
            ]
        } else {
            let res_var = self.allocate_temp("lively_super_res");
            vec![
                Box::new(init_key),
                Box::new(init_val),
                Box::new(create_assign_expr(
                    expr_to_assign_target(create_ident_expr(&res_var)),
                    Expr::Update(UpdateExpr {
                        span: DUMMY_SP,
                        op,
                        prefix: false,
                        arg: Box::new(create_ident_expr(&val_var)),
                    }),
                )),
                Box::new(self.replace_super_set(
                    create_ident_expr(&key_var),
                    create_ident_expr(&val_var),
                )),
                Box::new(create_ident_expr(&res_var)),
            ]
        };
        Some(Expr::Paren(ParenExpr {
            span: DUMMY_SP,
            expr: Box::new(Expr::Seq(SeqExpr {
                span: DUMMY_SP,
                exprs,
            })),
        }))
    }

    fn replace_super_method_call(&self, prop: Expr, args: Vec<ExprOrSpread>) -> Expr {
        let get_call = self.replace_super_get(prop);
        create_call_expr(create_member_expr(get_call, "call"), {
            let mut call_args = Vec::with_capacity(args.len() + 1);
            call_args.push(to_expr_or_spread(create_this_expr()));
            call_args.extend(args);
            call_args
        })
    }

    fn replace_direct_super_call(&mut self, args: Vec<ExprOrSpread>) -> Expr {
        self.saw_direct_super_call = true;
        // Legacy class transform routes direct super(...) through the lively
        // initializer symbol on the superclass chain.
        let init_symbol = create_call_expr(
            create_member_expr(create_ident_expr("Symbol"), "for"),
            vec![to_expr_or_spread(create_string_expr(
                "lively-instance-initialize",
            ))],
        );
        let get_call = create_call_expr(
            create_member_expr(self.function_node_expr(), "_get"),
            vec![
                to_expr_or_spread(self.super_holder_expr()),
                to_expr_or_spread(init_symbol),
                to_expr_or_spread(create_this_expr()),
            ],
        );
        let call_expr = create_call_expr(create_member_expr(get_call, "call"), {
            let mut call_args = Vec::with_capacity(args.len() + 1);
            call_args.push(to_expr_or_spread(create_this_expr()));
            call_args.extend(args);
            call_args
        });
        create_assign_expr(expr_to_assign_target(create_ident_expr("_this")), call_expr)
    }
}

impl VisitMut for SuperRewriter {
    fn visit_mut_function(&mut self, func: &mut Function) {
        func.params.visit_mut_with(self);
        func.decorators.visit_mut_with(self);
        self.scope_temps.push(Vec::new());
        if let Some(body) = &mut func.body {
            body.visit_mut_with(self);
        }
        let temps = self.scope_temps.pop().unwrap_or_default();
        if !temps.is_empty() {
            if let Some(body) = &mut func.body {
                prepend_hoisted_vars(&mut body.stmts, &temps);
            }
        }
    }

    fn visit_mut_arrow_expr(&mut self, arrow: &mut ArrowExpr) {
        arrow.params.visit_mut_with(self);
        self.scope_temps.push(Vec::new());
        arrow.body.visit_mut_with(self);
        let temps = self.scope_temps.pop().unwrap_or_default();
        if !temps.is_empty() {
            match &mut *arrow.body {
                BlockStmtOrExpr::BlockStmt(block) => {
                    prepend_hoisted_vars(&mut block.stmts, &temps);
                }
                BlockStmtOrExpr::Expr(expr) => {
                    let ret_expr = std::mem::replace(
                        &mut **expr,
                        Expr::Invalid(Invalid { span: DUMMY_SP }),
                    );
                    *arrow.body = BlockStmtOrExpr::BlockStmt(BlockStmt {
                        span: DUMMY_SP,
                        ctxt: SyntaxContext::empty(),
                        stmts: vec![
                            build_hoisted_var_decl(&temps),
                            Stmt::Return(ReturnStmt {
                                span: DUMMY_SP,
                                arg: Some(Box::new(ret_expr)),
                            }),
                        ],
                    });
                }
            }
        }
    }

    fn visit_mut_prop(&mut self, prop: &mut Prop) {
        let native_super = !self.lowers_object_method_super
            && matches!(prop, Prop::Method(_) | Prop::Getter(_) | Prop::Setter(_));
        if native_super {
            self.native_super_depth += 1;
            prop.visit_mut_children_with(self);
            self.native_super_depth -= 1;
            return;
        }
        match prop {
            Prop::Getter(getter) => {
                getter.key.visit_mut_with(self);
                self.scope_temps.push(Vec::new());
                if let Some(body) = &mut getter.body {
                    body.visit_mut_with(self);
                }
                let temps = self.scope_temps.pop().unwrap_or_default();
                if !temps.is_empty() {
                    if let Some(body) = &mut getter.body {
                        prepend_hoisted_vars(&mut body.stmts, &temps);
                    }
                }
            }
            Prop::Setter(setter) => {
                setter.key.visit_mut_with(self);
                setter.param.visit_mut_with(self);
                self.scope_temps.push(Vec::new());
                if let Some(body) = &mut setter.body {
                    body.visit_mut_with(self);
                }
                let temps = self.scope_temps.pop().unwrap_or_default();
                if !temps.is_empty() {
                    if let Some(body) = &mut setter.body {
                        prepend_hoisted_vars(&mut body.stmts, &temps);
                    }
                }
            }
            _ => prop.visit_mut_children_with(self),
        }
    }

    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        let lowers_super = self.native_super_depth == 0;
        match expr {
            Expr::Call(call) if lowers_super => match &mut call.callee {
                Callee::Super(_) => {
                    call.args.visit_mut_with(self);
                    let new_expr = self.replace_direct_super_call(call.args.clone());
                    *expr = new_expr;
                    return;
                }
                Callee::Expr(callee_expr) => {
                    if let Expr::SuperProp(super_prop) = &mut **callee_expr {
                        super_prop.prop.visit_mut_with(self);
                        call.args.visit_mut_with(self);
                        if let Some(prop_expr) = self.super_prop_expr(&super_prop.prop) {
                            let new_expr =
                                self.replace_super_method_call(prop_expr, call.args.clone());
                            *expr = new_expr;
                            return;
                        }
                    }
                }
                Callee::Import(_) => {}
            },
            Expr::SuperProp(super_prop) if lowers_super => {
                super_prop.prop.visit_mut_with(self);
                if let Some(prop_expr) = self.super_prop_expr(&super_prop.prop) {
                    *expr = self.replace_super_get(prop_expr);
                    return;
                }
            }
            Expr::Assign(assign) if lowers_super => {
                if let AssignTarget::Simple(SimpleAssignTarget::SuperProp(super_prop)) =
                    &mut assign.left
                {
                    super_prop.prop.visit_mut_with(self);
                    assign.right.visit_mut_with(self);
                    if let Some(new_expr) =
                        self.replace_super_assign(&super_prop.prop, assign.op, *assign.right.clone())
                    {
                        *expr = new_expr;
                        return;
                    }
                }
            }
            Expr::Update(update) if lowers_super => {
                if let Expr::SuperProp(super_prop) = &mut *update.arg {
                    super_prop.prop.visit_mut_with(self);
                    if let Some(new_expr) =
                        self.replace_super_update(&super_prop.prop, update.op, update.prefix)
                    {
                        *expr = new_expr;
                        return;
                    }
                }
            }
            Expr::Member(member_expr) => {
                if let MemberProp::PrivateName(private_name) = &member_expr.prop {
                    member_expr.prop =
                        MemberProp::Ident(Self::private_name_to_ident_name(private_name));
                }
            }
            _ => {}
        }
        expr.visit_mut_children_with(self);
    }

    fn visit_mut_assign_expr(&mut self, assign: &mut AssignExpr) {
        if let AssignTarget::Simple(SimpleAssignTarget::Member(member_expr)) = &mut assign.left {
            if let MemberProp::PrivateName(private_name) = &member_expr.prop {
                member_expr.prop =
                    MemberProp::Ident(Self::private_name_to_ident_name(private_name));
            }
        }
        assign.visit_mut_children_with(self);
    }
}

impl ClassTransform {
    pub fn new(
        config: ClassToFunctionConfig,
        module_id: String,
        package_name: Option<String>,
        package_version: Option<String>,
    ) -> Self {
        Self {
            config,
            _module_id: module_id,
            _package_name: package_name,
            _package_version: package_version,
            default_class_counter: 0,
            fn_depth: 0,
            positions: SourcePositions::new(None),
        }
    }

    /// Offsets in class metadata index `source`, the source the transformed module was parsed from.
    pub fn with_original_source(mut self, source: Option<&str>) -> Self {
        self.positions = SourcePositions::new(source);
        self
    }

    fn private_name_to_string(&self, private_name: &PrivateName) -> String {
        format!("_{}", private_name.name.as_ref())
    }

    /// Transform a class into an initializeES6ClassForLively call
    fn transform_class(
        &self,
        class_ident: Option<&Ident>,
        class: &Class,
        use_class_holder: bool,
    ) -> Expr {
        let class_name_for_methods = class_ident
            .map(|id| id.sym.as_ref())
            .unwrap_or("anonymous_class");

        // 1. Extract generic constructor template
        let constructor = self.extract_constructor(class_ident, class);

        // 2. Add `{ referencedAs, value }` spec for simple identifier superclasses
        let superclass_spec = match &class.super_class {
            Some(super_expr) => {
                if self.fn_depth == 0 {
                    if let Expr::Ident(super_ident) = &**super_expr {
                        create_object_lit(vec![
                            create_prop(
                                "referencedAs",
                                create_string_expr(super_ident.sym.as_ref()),
                            ),
                            create_prop("value", *super_expr.clone()),
                        ])
                    } else {
                        *super_expr.clone()
                    }
                } else {
                    *super_expr.clone()
                }
            }
            None => create_ident_expr("undefined"),
        };

        // 4. Extract method descriptors
        let (instance_methods, class_methods, outer_super_temps) =
            self.extract_method_descriptors(class_name_for_methods, class);

        let init_fn = parse_expr_or_ident(&self.config.function_node);
        let class_holder_expr = if use_class_holder {
            if self.fn_depth == 0 {
                parse_config_expr(&self.config.class_holder)
            } else {
                create_object_lit(vec![])
            }
        } else {
            create_object_lit(vec![])
        };
        let current_module_accessor = parse_config_expr(&self.config.current_module_accessor);

        let class_holder_ident = Ident::new(
            "__lively_classholder__".into(),
            DUMMY_SP,
            SyntaxContext::empty(),
        );
        let lively_class_ident =
            Ident::new("__lively_class__".into(), DUMMY_SP, SyntaxContext::empty());
        let class_holder_ref = Expr::Ident(class_holder_ident.clone());
        let class_ref = Expr::Ident(lively_class_ident.clone());

        let class_init_stmts: Vec<Stmt> = if use_class_holder {
            let class_name = class_ident
                .map(|id| id.sym.as_ref())
                .expect("class holder mode requires named classes");
            let existing_class_check = Expr::Bin(BinExpr {
                span: DUMMY_SP,
                op: BinaryOp::LogicalAnd,
                left: Box::new(create_call_expr(
                    create_member_expr(class_holder_ref.clone(), "hasOwnProperty"),
                    vec![to_expr_or_spread(create_string_expr(class_name))],
                )),
                right: Box::new(Expr::Bin(BinExpr {
                    span: DUMMY_SP,
                    op: BinaryOp::EqEqEq,
                    left: Box::new(Expr::Unary(UnaryExpr {
                        span: DUMMY_SP,
                        op: UnaryOp::TypeOf,
                        arg: Box::new(create_member_expr(class_holder_ref.clone(), class_name)),
                    })),
                    right: Box::new(create_string_expr("function")),
                })),
            });
            let class_value_expr = Expr::Cond(CondExpr {
                span: DUMMY_SP,
                test: Box::new(existing_class_check),
                cons: Box::new(create_member_expr(class_holder_ref.clone(), class_name)),
                alt: Box::new(create_assign_expr(
                    expr_to_assign_target(create_member_expr(class_holder_ref.clone(), class_name)),
                    constructor,
                )),
            });
            let mut stmts = vec![Stmt::Decl(create_var_decl_with_ident(
                VarDeclKind::Var,
                lively_class_ident.clone(),
                Some(class_value_expr),
            ))];
            if binds_class_name_in_body(class_name) {
                // Like the inner binding of a class body, so that methods keep their class
                // when the outer name is reassigned.
                stmts.push(Stmt::Decl(create_var_decl_with_ident(
                    VarDeclKind::Const,
                    class_ident.expect("class holder mode requires named classes").clone(),
                    Some(class_ref.clone()),
                )));
            }
            stmts
        } else if let Some(class_ident) = class_ident {
            let local_ident = class_ident.clone();
            vec![
                Stmt::Decl(create_var_decl_with_ident(
                    VarDeclKind::Var,
                    local_ident.clone(),
                    Some(constructor),
                )),
                Stmt::Decl(create_var_decl_with_ident(
                    VarDeclKind::Var,
                    lively_class_ident.clone(),
                    Some(Expr::Ident(local_ident)),
                )),
            ]
        } else {
            vec![Stmt::Decl(create_var_decl_with_ident(
                VarDeclKind::Var,
                lively_class_ident.clone(),
                Some(constructor),
            ))]
        };

        let freeze_guard = Expr::Bin(BinExpr {
            span: DUMMY_SP,
            op: BinaryOp::LogicalOr,
            left: Box::new(create_call_expr(
                create_member_expr(create_ident_expr("Object"), "isFrozen"),
                vec![to_expr_or_spread(class_holder_ref.clone())],
            )),
            right: Box::new(create_call_expr(
                create_member_expr(create_ident_expr("Object"), "isFrozen"),
                vec![to_expr_or_spread(create_member_expr(
                    class_ref.clone(),
                    "prototype",
                ))],
            )),
        });

        let mut source_loc_props = vec![
            create_prop(
                "start",
                Expr::Lit(Lit::Num(Number {
                    span: DUMMY_SP,
                    value: self.positions.offset(class.span.lo) as f64,
                    raw: None,
                })),
            ),
            create_prop(
                "end",
                Expr::Lit(Lit::Num(Number {
                    span: DUMMY_SP,
                    value: self.positions.offset(class.span.hi) as f64,
                    raw: None,
                })),
            ),
        ];
        if let Some(source_accessor_name) = &self.config.source_accessor_name {
            source_loc_props.push(create_prop(
                "moduleSource",
                parse_expr_or_ident(source_accessor_name),
            ));
        }
        let source_loc = create_object_lit(source_loc_props);

        let superclass_param = superclass_param(class_ident.map(|id| id.sym.as_ref()));
        let initialize_call = create_call_expr(
            init_fn,
            vec![
                to_expr_or_spread(class_ref.clone()),
                to_expr_or_spread(create_ident_expr(superclass_param)),
                to_expr_or_spread(instance_methods),
                to_expr_or_spread(class_methods),
                to_expr_or_spread(if use_class_holder {
                    class_holder_ref.clone()
                } else {
                    create_ident_expr("null")
                }),
                to_expr_or_spread(current_module_accessor),
                to_expr_or_spread(source_loc),
            ],
        );

        let iife_fn = Expr::Fn(FnExpr {
            ident: None,
            function: Box::new(Function {
                params: vec![Param {
                    span: DUMMY_SP,
                    decorators: vec![],
                    pat: Pat::Ident(BindingIdent {
                        id: Ident::new(superclass_param.into(), DUMMY_SP, SyntaxContext::empty()),
                        type_ann: None,
                    }),
                }],
                decorators: vec![],
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                body: Some(BlockStmt {
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    stmts: {
                        let mut stmts = vec![Stmt::Decl(create_var_decl_with_ident(
                            VarDeclKind::Var,
                            class_holder_ident,
                            Some(class_holder_expr),
                        ))];
                        if !outer_super_temps.is_empty() {
                            stmts.push(build_hoisted_var_decl(&outer_super_temps));
                        }
                        stmts.extend(class_init_stmts);
                        stmts.push(Stmt::If(IfStmt {
                            span: DUMMY_SP,
                            test: Box::new(freeze_guard),
                            cons: Box::new(Stmt::Block(BlockStmt {
                                span: DUMMY_SP,
                                ctxt: SyntaxContext::empty(),
                                stmts: vec![Stmt::Return(ReturnStmt {
                                    span: DUMMY_SP,
                                    arg: Some(Box::new(class_ref.clone())),
                                })],
                            })),
                            alt: None,
                        }));
                        stmts.push(Stmt::Return(ReturnStmt {
                            span: DUMMY_SP,
                            arg: Some(Box::new(initialize_call)),
                        }));
                        stmts
                    },
                }),
                is_generator: false,
                is_async: false,
                type_params: None,
                return_type: None,
            }),
        });

        create_call_expr(iife_fn, vec![to_expr_or_spread(superclass_spec)])
    }

    /// Extract the constructor function from a class
    fn extract_constructor(&self, class_ident: Option<&Ident>, class: &Class) -> Expr {
        // Legacy class transform always emits a generic constructor template
        // that dispatches to Symbol.for("lively-instance-initialize").
        let restorer_symbol = create_call_expr(
            create_member_expr(create_ident_expr("Symbol"), "for"),
            vec![to_expr_or_spread(create_string_expr(
                "lively-instance-restorer",
            ))],
        );
        let initialize_symbol = create_call_expr(
            create_member_expr(create_ident_expr("Symbol"), "for"),
            vec![to_expr_or_spread(create_string_expr(
                "lively-instance-initialize",
            ))],
        );

        let first_arg_ident = Ident::new("__first_arg__".into(), DUMMY_SP, SyntaxContext::empty());
        let first_arg_ref = Expr::Ident(first_arg_ident.clone());
        let restorer_member = create_computed_member_expr(first_arg_ref.clone(), restorer_symbol);
        let restorer_check = Expr::Bin(BinExpr {
            span: DUMMY_SP,
            op: BinaryOp::LogicalAnd,
            left: Box::new(first_arg_ref),
            right: Box::new(restorer_member),
        });

        let init_call = create_call_expr(
            create_member_expr(
                create_computed_member_expr(create_this_expr(), initialize_symbol),
                "apply",
            ),
            vec![
                to_expr_or_spread(create_this_expr()),
                to_expr_or_spread(create_ident_expr("arguments")),
            ],
        );

        let mut else_stmts = self.extract_field_initializers(class);
        else_stmts.push(Stmt::Return(ReturnStmt {
            span: DUMMY_SP,
            arg: Some(Box::new(init_call)),
        }));

        let body = BlockStmt {
            span: DUMMY_SP,
            ctxt: SyntaxContext::empty(),
            stmts: vec![Stmt::If(IfStmt {
                span: DUMMY_SP,
                test: Box::new(restorer_check),
                cons: Box::new(Stmt::Block(BlockStmt {
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    stmts: vec![],
                })),
                alt: Some(Box::new(Stmt::Block(BlockStmt {
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    stmts: else_stmts,
                }))),
            })],
        };

        Expr::Fn(FnExpr {
            ident: class_ident.cloned(),
            function: Box::new(Function {
                params: vec![Param {
                    span: DUMMY_SP,
                    decorators: vec![],
                    pat: Pat::Ident(BindingIdent {
                        id: first_arg_ident,
                        type_ann: None,
                    }),
                }],
                decorators: vec![],
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                body: Some(body),
                is_generator: false,
                is_async: false,
                type_params: None,
                return_type: None,
            }),
        })
    }

    fn map_constructor_params(&self, ctor: &Constructor) -> Vec<Param> {
        ctor.params
            .iter()
            .map(|param| match param {
                ParamOrTsParamProp::Param(param) => param.clone(),
                ParamOrTsParamProp::TsParamProp(ts_param_prop) => {
                    let pat = match &ts_param_prop.param {
                        TsParamPropParam::Ident(binding_ident) => Pat::Ident(binding_ident.clone()),
                        TsParamPropParam::Assign(assign_pat) => Pat::Assign(assign_pat.clone()),
                    };

                    Param {
                        span: DUMMY_SP,
                        decorators: vec![],
                        pat,
                    }
                }
            })
            .collect()
    }

    fn constructor_initializer_descriptor(
        &self,
        class_name: &str,
        class: &Class,
        temp_counter: &mut usize,
        outer_temps: &mut Vec<String>,
    ) -> Option<Option<ExprOrSpread>> {
        for member in &class.body {
            if let ClassMember::Constructor(ctor) = member {
                let body = ctor.body.clone().unwrap_or(BlockStmt {
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    stmts: vec![],
                });
                let mut function = Box::new(Function {
                    params: self.map_constructor_params(ctor),
                    decorators: vec![],
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    body: Some(body),
                    is_generator: false,
                    is_async: false,
                    type_params: None,
                    return_type: None,
                });
                // Rewrite super accesses against the synthetic `__lively_class__`
                // binding created inside the class IIFE.
                let mut rewriter =
                    SuperRewriter::new("__lively_class__", &self.config.function_node, false);
                rewriter.temp_counter = *temp_counter;
                function.visit_mut_with(&mut rewriter);
                *temp_counter = rewriter.temp_counter;
                outer_temps.extend(rewriter.outer_temps);
                if rewriter.saw_direct_super_call {
                    if let Some(body) = &mut function.body {
                        body.stmts.insert(
                            0,
                            Stmt::Decl(create_var_decl(VarDeclKind::Var, "_this", None)),
                        );
                        body.stmts.push(Stmt::Return(ReturnStmt {
                            span: DUMMY_SP,
                            arg: Some(Box::new(create_ident_expr("_this"))),
                        }));
                    }
                }

                let init_name = format!("{}_initialize_", class_name);
                let init_fn = Expr::Fn(FnExpr {
                    ident: Some(Ident::new(
                        init_name.into(),
                        DUMMY_SP,
                        SyntaxContext::empty(),
                    )),
                    function,
                });

                let descriptor = create_object_lit(vec![
                    create_prop(
                        "key",
                        create_call_expr(
                            create_member_expr(create_ident_expr("Symbol"), "for"),
                            vec![to_expr_or_spread(create_string_expr(
                                "lively-instance-initialize",
                            ))],
                        ),
                    ),
                    create_prop("value", init_fn),
                ]);
                return Some(Some(to_expr_or_spread(descriptor)));
            }
        }
        None
    }

    /// Extract class field initializers
    fn extract_field_initializers(&self, class: &Class) -> Vec<Stmt> {
        let mut stmts = Vec::new();

        for member in &class.body {
            match member {
                ClassMember::ClassProp(prop) => {
                    if let PropName::Ident(key) = &prop.key {
                        let field_name = key.sym.to_string();

                        // this.fieldName = value (defaulting to null)
                        let value = prop
                            .value
                            .as_ref()
                            .map(|v| *v.clone())
                            .unwrap_or_else(|| create_ident_expr("null"));
                        let member = create_member_expr(create_this_expr(), &field_name);
                        let assign = create_assign_expr(expr_to_assign_target(member), value);

                        stmts.push(Stmt::Expr(ExprStmt {
                            span: DUMMY_SP,
                            expr: Box::new(assign),
                        }));
                    }
                }
                ClassMember::PrivateProp(prop) => {
                    let field_name = self.private_name_to_string(&prop.key);
                    let value = prop
                        .value
                        .as_ref()
                        .map(|v| *v.clone())
                        .unwrap_or_else(|| create_ident_expr("null"));
                    let member = create_member_expr(create_this_expr(), &field_name);
                    let assign = create_assign_expr(expr_to_assign_target(member), value);

                    stmts.push(Stmt::Expr(ExprStmt {
                        span: DUMMY_SP,
                        expr: Box::new(assign),
                    }));
                }
                _ => {}
            }
        }

        stmts
    }

    fn create_lively_class_name_descriptor(&self, class_name: &str) -> Expr {
        let getter = Expr::Fn(FnExpr {
            ident: Some(Ident::new("get".into(), DUMMY_SP, SyntaxContext::empty())),
            function: Box::new(Function {
                params: vec![],
                decorators: vec![],
                span: DUMMY_SP,
                ctxt: SyntaxContext::empty(),
                body: Some(BlockStmt {
                    span: DUMMY_SP,
                    ctxt: SyntaxContext::empty(),
                    stmts: vec![Stmt::Return(ReturnStmt {
                        span: DUMMY_SP,
                        arg: Some(Box::new(create_string_expr(class_name))),
                    })],
                }),
                is_generator: false,
                is_async: false,
                type_params: None,
                return_type: None,
            }),
        });
        create_object_lit(vec![
            create_prop(
                "key",
                create_call_expr(
                    create_member_expr(create_ident_expr("Symbol"), "for"),
                    vec![to_expr_or_spread(create_string_expr("__LivelyClassName__"))],
                ),
            ),
            create_prop("get", getter),
        ])
    }

    fn method_key_expr(&self, key: &PropName) -> Option<Expr> {
        match key {
            PropName::Ident(id) => Some(create_string_expr(id.sym.as_ref())),
            PropName::Str(s) => Some(Expr::Lit(Lit::Str(s.clone()))),
            PropName::Num(n) => Some(Expr::Lit(Lit::Num(n.clone()))),
            PropName::Computed(c) => Some(*c.expr.clone()),
            PropName::BigInt(_) => None,
        }
    }

    /// Extract method descriptors as [instanceMethods, classMethods] and any parameter-default temps.
    fn extract_method_descriptors(&self, class_name: &str, class: &Class) -> (Expr, Expr, Vec<String>) {
        let mut temp_counter = 0usize;
        let mut outer_temps = Vec::new();
        let mut instance_methods = Vec::new();
        if let Some(initializer) = self.constructor_initializer_descriptor(
            class_name,
            class,
            &mut temp_counter,
            &mut outer_temps,
        ) {
            instance_methods.push(initializer);
        }
        let mut class_methods = vec![Some(to_expr_or_spread(
            self.create_lively_class_name_descriptor(class_name),
        ))];

        for member in &class.body {
            match member {
                ClassMember::Method(method) => {
                    if let PropName::Ident(key) = &method.key {
                        if key.sym.as_ref() == "constructor" {
                            continue;
                        }
                    }

                    if let Some(key_expr) = self.method_key_expr(&method.key) {
                        let mut function = method.function.clone();
                        let mut rewriter = SuperRewriter::new(
                            "__lively_class__",
                            &self.config.function_node,
                            method.is_static,
                        );
                        rewriter.temp_counter = temp_counter;
                        rewriter.lowers_object_method_super = method.is_static
                            && method.kind == MethodKind::Getter
                            && match &method.key {
                                PropName::Ident(key) => key.sym.as_ref() == "properties",
                                PropName::Str(key) => key.value.as_ref() == "properties",
                                _ => false,
                            };
                        function.visit_mut_with(&mut rewriter);
                        temp_counter = rewriter.temp_counter;
                        outer_temps.extend(rewriter.outer_temps);

                        let mut props = vec![create_prop("key", key_expr)];
                        let fn_expr = Expr::Fn(FnExpr {
                            ident: None,
                            function,
                        });
                        match method.kind {
                            MethodKind::Method => props.push(create_prop("value", fn_expr)),
                            MethodKind::Getter => props.push(create_prop("get", fn_expr)),
                            MethodKind::Setter => props.push(create_prop("set", fn_expr)),
                        }

                        let descriptor = Some(to_expr_or_spread(create_object_lit(props)));
                        if method.is_static {
                            class_methods.push(descriptor);
                        } else {
                            instance_methods.push(descriptor);
                        }
                    }
                }
                ClassMember::PrivateMethod(method) => {
                    let key_expr = create_string_expr(&self.private_name_to_string(&method.key));
                    let mut function = method.function.clone();
                    let mut rewriter = SuperRewriter::new(
                        "__lively_class__",
                        &self.config.function_node,
                        method.is_static,
                    );
                    rewriter.temp_counter = temp_counter;
                    function.visit_mut_with(&mut rewriter);
                    temp_counter = rewriter.temp_counter;
                    outer_temps.extend(rewriter.outer_temps);

                    let fn_expr = Expr::Fn(FnExpr {
                        ident: None,
                        function,
                    });
                    let mut props = vec![create_prop("key", key_expr)];
                    match method.kind {
                        MethodKind::Method => props.push(create_prop("value", fn_expr)),
                        MethodKind::Getter => props.push(create_prop("get", fn_expr)),
                        MethodKind::Setter => props.push(create_prop("set", fn_expr)),
                    }

                    let descriptor = Some(to_expr_or_spread(create_object_lit(props)));
                    if method.is_static {
                        class_methods.push(descriptor);
                    } else {
                        instance_methods.push(descriptor);
                    }
                }
                _ => {}
            }
        }

        (
            create_array_lit(instance_methods),
            create_array_lit(class_methods),
            outer_temps,
        )
    }
}

impl VisitMut for ClassTransform {
    fn visit_mut_module(&mut self, module: &mut Module) {
        let mut new_body = Vec::with_capacity(module.body.len());
        for item in module.body.drain(..) {
            if let ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(export_decl)) = item {
                if let DefaultDecl::Class(class_expr) = export_decl.decl {
                    let class_ident = class_expr.ident.clone().unwrap_or_else(|| {
                        let name = format!("__default_class_{}__", self.default_class_counter);
                        self.default_class_counter += 1;
                        Ident::new(name.as_str().into(), DUMMY_SP, SyntaxContext::empty())
                    });
                    let transformed =
                        self.transform_class(Some(&class_ident), &class_expr.class, true);
                    let decl = ModuleItem::Stmt(Stmt::Decl(Decl::Var(Box::new(VarDecl {
                        span: class_expr.class.span,
                        ctxt: SyntaxContext::empty(),
                        // Legacy class transform always lowers class declarations to `var`.
                        // This avoids TDZ crashes in cyclic module evaluation.
                        kind: VarDeclKind::Var,
                        declare: false,
                        decls: vec![VarDeclarator {
                            span: class_expr.class.span,
                            name: Pat::Ident(BindingIdent {
                                id: class_ident.clone(),
                                type_ann: None,
                            }),
                            init: Some(Box::new(transformed)),
                            definite: false,
                        }],
                    }))));
                    let export =
                        ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultExpr(ExportDefaultExpr {
                            span: DUMMY_SP,
                            expr: Box::new(Expr::Ident(class_ident)),
                        }));
                    new_body.push(decl);
                    new_body.push(export);
                    continue;
                }
                new_body.push(ModuleItem::ModuleDecl(ModuleDecl::ExportDefaultDecl(
                    export_decl,
                )));
                continue;
            }
            new_body.push(item);
        }
        module.body = new_body;
        module.visit_mut_children_with(self);
    }

    fn visit_mut_function(&mut self, f: &mut Function) {
        self.fn_depth += 1;
        f.visit_mut_children_with(self);
        self.fn_depth -= 1;
    }

    fn visit_mut_arrow_expr(&mut self, f: &mut ArrowExpr) {
        self.fn_depth += 1;
        f.visit_mut_children_with(self);
        self.fn_depth -= 1;
    }

    fn visit_mut_decl(&mut self, decl: &mut Decl) {
        if let Decl::Class(class_decl) = decl {
            let transformed =
                self.transform_class(Some(&class_decl.ident), &class_decl.class, true);
            *decl = Decl::Var(Box::new(VarDecl {
                span: class_decl.class.span,
                ctxt: SyntaxContext::empty(),
                kind: VarDeclKind::Var,
                declare: false,
                decls: vec![VarDeclarator {
                    span: class_decl.class.span,
                    name: Pat::Ident(BindingIdent {
                        id: class_decl.ident.clone(),
                        type_ann: None,
                    }),
                    init: Some(Box::new(transformed)),
                    definite: false,
                }],
            }));
            return;
        }

        decl.visit_mut_children_with(self);
    }

    fn visit_mut_expr(&mut self, expr: &mut Expr) {
        if let Expr::Class(class_expr) = expr {
            let transformed =
                self.transform_class(class_expr.ident.as_ref(), &class_expr.class, false);
            *expr = transformed;
            return;
        }
        expr.visit_mut_children_with(self);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use swc_common::{sync::Lrc, FileName, SourceMap};
    use swc_ecma_codegen::{text_writer::JsWriter, Config, Emitter};
    use swc_ecma_parser::{parse_file_as_module, Syntax};
    use swc_ecma_visit::VisitMutWith;

    fn transform_code(code: &str) -> String {
        let cm = Lrc::new(SourceMap::default());
        let fm = cm.new_source_file(FileName::Anon.into(), code.to_string());

        let mut module = parse_file_as_module(
            &fm,
            Syntax::Es(Default::default()),
            Default::default(),
            None,
            &mut vec![],
        )
        .unwrap();

        let config = ClassToFunctionConfig {
            class_holder: "__varRecorder__".to_string(),
            function_node: "initializeES6ClassForLively".to_string(),
            current_module_accessor: "module.id".to_string(),
            source_accessor_name: None,
        };

        let mut transform = ClassTransform::new(
            config,
            "test/module.js".to_string(),
            Some("test-package".to_string()),
            Some("1.0.0".to_string()),
        );

        module.visit_mut_with(&mut transform);

        let mut buf = vec![];
        {
            let mut emitter = Emitter {
                cfg: Config::default(),
                cm: cm.clone(),
                comments: None,
                wr: JsWriter::new(cm, "\n", &mut buf, None),
            };

            emitter.emit_module(&module).unwrap();
        }

        String::from_utf8(buf).unwrap()
    }

    #[test]
    fn test_class_transformation() {
        let output = transform_code("class MyClass { method() { return 1; } }");
        assert!(output.contains("initializeES6ClassForLively"));
        assert!(output.contains("MyClass"));
    }

    #[test]
    fn test_preserves_constructor_params() {
        let output = transform_code("class Color { constructor(r, g, b, a) { this.r = r; this.g = g; this.b = b; this.a = a; } }");
        assert!(
            output.contains("(r, g, b, a)"),
            "should preserve constructor params: {}",
            output
        );
        assert!(output.contains("this.r = r"), "body preserved: {}", output);
        assert!(output.contains("this.g = g"), "body preserved: {}", output);
        assert!(output.contains("this.b = b"), "body preserved: {}", output);
        assert!(output.contains("this.a = a"), "body preserved: {}", output);
    }

    #[test]
    fn test_preserves_constructor_params_with_super() {
        let output = transform_code(
            "class Child extends Parent { constructor(arg) { super(arg); this.arg = arg; } }",
        );
        assert!(
            output.contains("(arg)"),
            "should preserve constructor param: {}",
            output
        );
        assert!(
            output.contains("this.arg = arg"),
            "body preserved: {}",
            output
        );
    }

    #[test]
    fn test_default_subclass_constructor_inherits_super_initializer() {
        let output = transform_code("class Child extends Parent { method() {} }");
        assert!(
            !output.contains("Child_initialize_"),
            "subclasses without an explicit constructor should inherit the superclass initializer: {}",
            output
        );
        assert!(
            !output.contains("__super_initialize__.apply(this, arguments)"),
            "should not install a synthetic forwarding initializer: {}",
            output
        );
    }

    #[test]
    fn test_class_declaration_binds_its_name_inside_the_class() {
        let output = transform_code("class Example { create() { return new Example(); } }");
        assert!(
            output.contains("const Example = __lively_class__;"),
            "methods refer to the class through an inner binding: {}",
            output
        );
    }

    #[test]
    fn test_object_method_super_stays_native_outside_static_properties() {
        let output = transform_code(
            "class Child extends Base { value() { return { __proto__: { value: 4 }, value() { return super.value + 1; }, get total() { return () => super.value; } }.value(); } }",
        );
        assert!(
            output.matches("super.value").count() == 2 && !output.contains("_get("),
            "super in object literal methods refers to the object's prototype: {}",
            output
        );
        for key in ["properties", "'properties'"] {
            let output = transform_code(&format!(
                "class Child extends Base {{ static get {}() {{ return {{ value: {{ get() {{ return super.prototype.value + 1; }} }} }}; }} }}",
                key
            ));
            assert!(
                output.contains("initializeES6ClassForLively._get(Object.getPrototypeOf(__lively_class__), \"prototype\", this)")
                    && !output.contains("super."),
                "super in the property descriptors of static get {} refers to the class: {}",
                key,
                output
            );
        }
    }

    #[test]
    fn test_class_named_like_a_definition_variable() {
        let output = transform_code("class superclass { m() { return superclass; } }");
        assert!(
            output.contains("function(__lively_superclass__)")
                && output.contains("const superclass = __lively_class__;")
                && output.contains("initializeES6ClassForLively(__lively_class__, __lively_superclass__,"),
            "the superclass parameter of a class named superclass has another name: {}",
            output
        );
        let output = transform_code("class __lively_class__ { m() { return 1; } }");
        assert!(
            output.contains("function(superclass)")
                && !output.contains("const __lively_class__ ="),
            "a class named like a variable of its definition function is not bound again: {}",
            output
        );
    }

    #[test]
    fn test_class_expression_self_reference_preserved() {
        let output = transform_code(
            "const X = class NodePath { static create(h, p) { return new NodePath(h, p); } };",
        );
        assert!(output.contains("var NodePath = function NodePath"));
        assert!(output.contains("new NodePath(h, p)"));
        assert!(!output.contains("new NodePath1(h, p)"));
    }

    #[test]
    fn test_super_compound_logical_and_update_assignments() {
        let output = transform_code(
            "class Child extends Base { m(k) { super.x += 3; super.x++; ++super.x; super.y ||= 5; super[k] += 2; super[k]++; super.x += super.y; } }",
        );
        assert!(
            output.contains("initializeES6ClassForLively._set(Object.getPrototypeOf(__lively_class__.prototype), \"x\", initializeES6ClassForLively._get(Object.getPrototypeOf(__lively_class__.prototype), \"x\", this) + 3, this)"),
            "compound assignment should read super then write computed value: {}",
            output
        );
        assert!(
            !output.contains("._get(Object.getPrototypeOf(__lively_class__.prototype), \"x\", this)++"),
            "update expression must not emit invalid _get(...)++: {}",
            output
        );
        assert!(
            output.contains("initializeES6ClassForLively._get(Object.getPrototypeOf(__lively_class__.prototype), \"y\", this) || initializeES6ClassForLively._set(Object.getPrototypeOf(__lively_class__.prototype), \"y\", 5, this)"),
            "logical assignment should short-circuit before calling _set: {}",
            output
        );
        assert!(
            output.contains("initializeES6ClassForLively._propertyKey(k)"),
            "computed super key should be converted once via _propertyKey: {}",
            output
        );
        assert!(
            !output.contains("super."),
            "nested super expressions must also be lowered: {}",
            output
        );
    }

    #[test]
    fn test_super_computed_compound_in_generator_avoids_arrow_iife() {
        let output = transform_code(
            "class Child extends Base { *gen(k) { super[k()] += yield 'a'; super[k()] ||= yield 'b'; super[yield 'c']++; ++super[yield 'd']; } }",
        );
        assert!(
            !output.contains("=>"),
            "computed super assignments in generators must not wrap yield in arrow functions: {}",
            output
        );
        assert!(
            output.contains("var __lively_super_key_"),
            "computed super key temporaries should be hoisted into the generator body: {}",
            output
        );
        assert!(
            output.contains("yield 'a'") && output.contains("yield 'b'"),
            "yield expressions must remain directly inside the generator body: {}",
            output
        );
    }
}
