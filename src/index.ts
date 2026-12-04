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
export * as Value from "./Value.js";

export const Type = {
  ...TypeModule,
  ...TypeModule.Type,
} as const;

export { analyze, analyzeAst, type AnalysisResult } from "./Analyze.js";
export type { Dialect, Expr } from "./Ast.js";
export { Cel, CelLayer } from "./Cel.js";
export {
  ExprTypeSignatures,
  check,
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
export { compile, evaluate, evaluateAst, partialEval, type EvalOptions } from "./Eval.js";
export { ExprLang, ExprLangLayer } from "./ExprLang.js";
export type { ExprLimits } from "./Limits.js";
export { parse, type ParseOptions } from "./Parser.js";
export { envFromSchema, fromSchema } from "./Schema.js";
export type { ExprType, TypeEnv } from "./Type.js";
