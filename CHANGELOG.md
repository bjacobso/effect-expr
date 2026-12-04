# effect-expr

## 0.2.0

### Minor Changes

- e459db5: Add tree-shakeable dialect layers, isolated dialect AST printers, composable extension packs, and compile-time typed expressions:

  - Split dialect builtins into isolated modules and add `effect-expr/Engine` (`ExprDialect`, `ExprExtension`, `composeExtensions`, `extendDialect`, and dialect-contextual `parse`, `evaluate`, `evaluateAst`, `compile`, `check`, `checkAst`, `partialEval`, `partialEvalAst`, `print`).
  - Add tree-shakeable dialect entrypoints `effect-expr/cel` (`Cel.layer`, `Cel.withExtensions`, `CelLayer`, `Cel.print` / `toCel`) and `effect-expr/expr-lang` (`ExprLang.layer`, `ExprLang.withExtensions`, `ExprLangLayer`, `ExprLang.print` / `toExprLang`) that exclude the other dialect's builtins and printers.
  - Add composable browser-safe extension packs under `effect-expr/ext/strings`, `effect-expr/ext/math`, `effect-expr/ext/encoders`, and `effect-expr/ext/collections`.
  - Add `effect-expr/TypedExpr` (`ExprFunction`, `exprFunction`, `functionsToExtension`, `typedExpr`, `typedExprFromSchema`, compile-time `Paths<Context>` & `TypedExpression<T>`, `.get()` / `.lit()` builder aliases, and standalone functional DSL combinators `lit`, `cond`, `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `and`, `or`, `not`, `add`, `sub`, `mul`, `div`, `mod`, `neg`, `concat`, `contains`, `startsWith`, `endsWith`, `matches`, `size`, `inList`, `all`, `exists`, `filter`, `map`) for compile-time path/type safety, Schema-validated custom functions, and statically verified `checkString` compilation.
  - Deprecate passing `{ dialect: "cel" | "expr" }` on root `effect-expr` helpers in favor of isolated `effect-expr/cel` and `effect-expr/expr-lang` imports (still supported for backward compatibility).

## 0.1.0

### Minor Changes

- 9348085: Initial 0.1.0 release of `effect-expr`: Effect-native safe expression engine supporting CEL and expr-lang dialects with Schema-driven static typechecking, effectful custom functions, static analysis, and resource limits.
