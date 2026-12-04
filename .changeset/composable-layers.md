---
"effect-expr": minor
---

Add tree-shakeable dialect layers and composable extension packs:

- Split dialect builtins into isolated modules and add `effect-expr/Engine` (`ExprDialect`, `ExprExtension`, `composeExtensions`, `extendDialect`, and dialect-contextual `parse`, `evaluate`, `evaluateAst`, `compile`, `check`, `checkAst`, `partialEval`, `partialEvalAst`).
- Add tree-shakeable dialect entrypoints `effect-expr/cel` (`Cel.layer`, `Cel.withExtensions`, `CelLayer`) and `effect-expr/expr` (`ExprLang.layer`, `ExprLang.withExtensions`, `ExprLangLayer`) that exclude the other dialect's builtins.
- Add composable browser-safe extension packs under `effect-expr/ext/strings`, `effect-expr/ext/math`, `effect-expr/ext/encoders`, and `effect-expr/ext/collections`.
