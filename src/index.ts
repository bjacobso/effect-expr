import * as TypeModule from "./Type.js";

export * as Analyze from "./Analyze.js";
export * as Ast from "./Ast.js";
export * as Builtins from "./Builtins.js";
export * as Check from "./Check.js";
export * as Diagnostic from "./Diagnostic.js";
export * as Engine from "./Engine.js";
export * as Eval from "./Eval.js";
export * as Lexer from "./Lexer.js";
export * as Limits from "./Limits.js";
export * as Parser from "./Parser.js";
export * as Schema from "./Schema.js";
export * as TypedExpr from "./TypedExpr.js";
export * as Value from "./Value.js";

export const Type = {
  ...TypeModule,
  ...TypeModule.Type,
} as const;

export { analyze, analyzeAst, type AnalysisResult } from "./Analyze.js";
export type { Dialect, Expr } from "./Ast.js";
export { Cel, CelLayer, toCel } from "./Cel.js";
export {
  ExprTypeSignatures,
  /**
   * @deprecated Use isolated imports `effect-expr/cel` or `effect-expr/expr-lang` instead.
   */
  check,
  /**
   * @deprecated Use isolated imports `effect-expr/cel` or `effect-expr/expr-lang` instead.
   */
  checkAst,
  type CheckOptions,
  type CheckResult,
  type FunctionSignature,
} from "./Check.js";
export {
  ExprEvalError,
  ExprLimitError,
  ExprParseError,
  ExprTypeError,
  type ExprError,
  type SourceSpan,
} from "./Diagnostic.js";
export {
  ExprDialect,
  composeExtensions,
  extendDialect,
  type ExprDialectConfig,
  type ExprExtension,
} from "./Engine.js";
export {
  /**
   * @deprecated Use isolated imports `effect-expr/cel` or `effect-expr/expr-lang` instead.
   */
  compile,
  /**
   * @deprecated Use isolated imports `effect-expr/cel` or `effect-expr/expr-lang` instead.
   */
  evaluate,
  /**
   * @deprecated Use isolated imports `effect-expr/cel` or `effect-expr/expr-lang` instead.
   */
  evaluateAst,
  /**
   * @deprecated Use isolated imports `effect-expr/cel` or `effect-expr/expr-lang` instead.
   */
  partialEval,
  type EvalOptions,
} from "./Eval.js";
export { ExprLang, ExprLangLayer, toExprLang } from "./ExprLang.js";
export type { ExprLimits } from "./Limits.js";
export {
  /**
   * @deprecated Use isolated imports `effect-expr/cel` or `effect-expr/expr-lang` instead.
   */
  parse,
  type ParseOptions,
} from "./Parser.js";
export { envFromSchema, fromSchema } from "./Schema.js";
export {
  ExprFunction,
  TypedExpression,
  cond,
  exprFunction,
  functionsToExtension,
  literal,
  typedExpr,
  typedExprFromSchema,
  type ExprInput,
  type LiteralValue,
  type PathValue,
  type Paths,
  type TypedCompiledExpr,
} from "./TypedExpr.js";
export type { ExprType, TypeEnv } from "./Type.js";
