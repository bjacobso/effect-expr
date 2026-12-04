import type { Effect, Layer, Schema } from "effect";
import { analyze as analyzeSource, type AnalysisResult } from "./Analyze.js";
import type { Expr } from "./Ast.js";
import type { ExprFunctions, FunctionRegistry } from "./builtins/core.js";
import { exprBuiltins, exprBuiltinTypes } from "./builtins/expr.js";
import {
  checkAstWith,
  checkWith,
  type CheckOptions,
  type CheckResult,
  type ExprTypeSignatures,
} from "./Check.js";
import type { ExprEvalError, ExprLimitError, ExprParseError } from "./Diagnostic.js";
import {
  ExprDialect,
  extendDialect,
  type ExprDialectConfig,
  type ExprExtension,
} from "./Engine.js";
import {
  compileWith,
  evaluateAstWith,
  evaluateWith,
  partialEvalWith,
  type CompiledExpr,
  type EvalOptions,
} from "./Eval.js";
import { parse as parseSource, type ParseOptions } from "./Parser.js";
import type { TypeEnv } from "./Type.js";
import type { ExprValue } from "./Value.js";

/**
 * expr-lang dialect configuration containing only core + expr-lang builtins and type signatures.
 */
export const exprLangDialect: ExprDialectConfig = {
  dialect: "expr",
  builtins: exprBuiltins,
  builtinTypes: exprBuiltinTypes,
};

/**
 * Effect Layer providing the expr-lang `ExprDialect`.
 */
export const ExprLangLayer: Layer.Layer<ExprDialect> = ExprDialect.layer(exprLangDialect);

/**
 * Alias for `ExprLangLayer`.
 */
export const layer: Layer.Layer<ExprDialect> = ExprLangLayer;

/**
 * Create a combined Layer providing the expr-lang dialect together with one or more `ExprExtension`s.
 */
export const withExtensions = (
  ...extensions: ReadonlyArray<ExprExtension>
): Layer.Layer<ExprDialect | ExprFunctions | ExprTypeSignatures> =>
  extendDialect(exprLangDialect, ...extensions);

/**
 * Parse an expr-lang expression string into an AST.
 */
export const parse = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<Expr, ExprParseError | ExprLimitError> =>
  parseSource(source, { ...options, dialect: "expr" });

/**
 * Parse and evaluate an expr-lang expression string using only expr-lang builtins.
 */
export const evaluate = <E = never, R = never>(
  source: string,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprParseError | ExprEvalError | ExprLimitError | E, R> =>
  evaluateWith(source, exprBuiltins, context, { ...options, dialect: "expr" });

/**
 * Evaluate a parsed expr-lang AST using only expr-lang builtins.
 */
export const evaluateAst = <E = never, R = never>(
  ast: Expr,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  evaluateAstWith(ast, exprBuiltins, context, { ...options, dialect: "expr" });

/**
 * Compile an expr-lang expression string for repeated evaluation using only expr-lang builtins.
 */
export const compile = (
  source: string,
  options?: Omit<ParseOptions, "dialect"> & { readonly functions?: FunctionRegistry | undefined },
): Effect.Effect<CompiledExpr, ExprParseError | ExprLimitError> =>
  compileWith(source, exprBuiltins, { ...options, dialect: "expr" });

/**
 * Parse and statically typecheck an expr-lang expression string using only expr-lang builtin signatures.
 */
export const check = (
  source: string,
  envOrSchema: TypeEnv | Schema.Top,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes"> & Omit<ParseOptions, "dialect">,
): Effect.Effect<CheckResult, ExprParseError | ExprLimitError> =>
  checkWith(source, envOrSchema, exprBuiltinTypes, { ...options, dialect: "expr" });

/**
 * Statically typecheck a parsed expr-lang AST using only expr-lang builtin signatures.
 */
export const checkAst = (
  ast: Expr,
  env: TypeEnv,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes">,
): Effect.Effect<CheckResult> =>
  checkAstWith(ast, env, exprBuiltinTypes, { ...options, dialect: "expr" });

/**
 * Partially evaluate a parsed expr-lang AST with known values using only expr-lang builtins.
 */
export const partialEval = (
  ast: Expr,
  known: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions, "dialect" | "builtins">,
): Effect.Effect<Expr, ExprEvalError | ExprLimitError> =>
  partialEvalWith(ast, exprBuiltins, known, { ...options, dialect: "expr" });

/**
 * Parse and statically analyze an expr-lang expression string.
 */
export const analyze = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<AnalysisResult, ExprParseError | ExprLimitError> =>
  analyzeSource(source, { ...options, dialect: "expr" });

/**
 * expr-lang dialect namespace bundling the dialect config, Layer, extension helper, and pre-bound APIs.
 */
export const ExprLang = {
  dialect: exprLangDialect,
  layer,
  withExtensions,
  parse,
  evaluate,
  evaluateAst,
  compile,
  check,
  checkAst,
  partialEval,
  analyze,
} as const;
