import type { Effect, Layer, Schema } from "effect";
import { analyze as analyzeSource, type AnalysisResult } from "./Analyze.js";
import type { Expr } from "./Ast.js";
import { celBuiltins, celBuiltinTypes } from "./builtins/cel.js";
import type { ExprFunctions, FunctionRegistry } from "./builtins/core.js";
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
 * CEL dialect configuration containing only core + CEL builtins and type signatures.
 */
export const celDialect: ExprDialectConfig = {
  dialect: "cel",
  builtins: celBuiltins,
  builtinTypes: celBuiltinTypes,
};

/**
 * Effect Layer providing the CEL `ExprDialect`.
 */
export const CelLayer: Layer.Layer<ExprDialect> = ExprDialect.layer(celDialect);

/**
 * Alias for `CelLayer`.
 */
export const layer: Layer.Layer<ExprDialect> = CelLayer;

/**
 * Create a combined Layer providing the CEL dialect together with one or more `ExprExtension`s.
 */
export const withExtensions = (
  ...extensions: ReadonlyArray<ExprExtension>
): Layer.Layer<ExprDialect | ExprFunctions | ExprTypeSignatures> =>
  extendDialect(celDialect, ...extensions);

/**
 * Parse a CEL expression string into an AST.
 */
export const parse = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<Expr, ExprParseError | ExprLimitError> =>
  parseSource(source, { ...options, dialect: "cel" });

/**
 * Parse and evaluate a CEL expression string using only CEL builtins.
 */
export const evaluate = <E = never, R = never>(
  source: string,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprParseError | ExprEvalError | ExprLimitError | E, R> =>
  evaluateWith(source, celBuiltins, context, { ...options, dialect: "cel" });

/**
 * Evaluate a parsed CEL AST using only CEL builtins.
 */
export const evaluateAst = <E = never, R = never>(
  ast: Expr,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  evaluateAstWith(ast, celBuiltins, context, { ...options, dialect: "cel" });

/**
 * Compile a CEL expression string for repeated evaluation using only CEL builtins.
 */
export const compile = (
  source: string,
  options?: Omit<ParseOptions, "dialect"> & { readonly functions?: FunctionRegistry | undefined },
): Effect.Effect<CompiledExpr, ExprParseError | ExprLimitError> =>
  compileWith(source, celBuiltins, { ...options, dialect: "cel" });

/**
 * Parse and statically typecheck a CEL expression string using only CEL builtin signatures.
 */
export const check = (
  source: string,
  envOrSchema: TypeEnv | Schema.Top,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes"> & Omit<ParseOptions, "dialect">,
): Effect.Effect<CheckResult, ExprParseError | ExprLimitError> =>
  checkWith(source, envOrSchema, celBuiltinTypes, { ...options, dialect: "cel" });

/**
 * Statically typecheck a parsed CEL AST using only CEL builtin signatures.
 */
export const checkAst = (
  ast: Expr,
  env: TypeEnv,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes">,
): Effect.Effect<CheckResult> =>
  checkAstWith(ast, env, celBuiltinTypes, { ...options, dialect: "cel" });

/**
 * Partially evaluate a parsed CEL AST with known values using only CEL builtins.
 */
export const partialEval = (
  ast: Expr,
  known: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions, "dialect" | "builtins">,
): Effect.Effect<Expr, ExprEvalError | ExprLimitError> =>
  partialEvalWith(ast, celBuiltins, known, { ...options, dialect: "cel" });

/**
 * Parse and statically analyze a CEL expression string.
 */
export const analyze = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<AnalysisResult, ExprParseError | ExprLimitError> =>
  analyzeSource(source, { ...options, dialect: "cel" });

/**
 * CEL dialect namespace bundling the dialect config, Layer, extension helper, and pre-bound APIs.
 */
export const Cel = {
  dialect: celDialect,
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
