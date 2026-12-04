import { Context, Effect, Layer, type Schema } from "effect";
import type { Dialect, Expr } from "./Ast.js";
import {
  ExprFunctions,
  type BuiltinRegistry,
  type BuiltinSignature,
  type BuiltinTypeRegistry,
  type CustomFunction,
  type FunctionRegistry,
} from "./builtins/core.js";
import {
  ExprTypeSignatures,
  checkAstWith,
  checkWith,
  type CheckOptions,
  type CheckResult,
} from "./Check.js";
import type { ExprEvalError, ExprLimitError, ExprParseError } from "./Diagnostic.js";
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

export interface ExprExtension {
  readonly name: string;
  readonly functions: FunctionRegistry;
  readonly types?: BuiltinTypeRegistry | undefined;
}

export interface ExprDialectConfig {
  readonly dialect: Dialect;
  readonly builtins: BuiltinRegistry;
  readonly builtinTypes: BuiltinTypeRegistry;
  readonly print?: ((expr: Expr) => string) | undefined;
}

export class ExprDialect extends Context.Service<ExprDialect, ExprDialectConfig>()(
  "effect-expr/ExprDialect",
) {
  static readonly layer = (config: ExprDialectConfig): Layer.Layer<ExprDialect> =>
    Layer.succeed(ExprDialect, config);
}

/**
 * Compose one or more `ExprExtension`s into a single Effect `Layer` providing
 * merged `ExprFunctions` and `ExprTypeSignatures` without overwriting earlier extensions.
 */
export const composeExtensions = (
  ...extensions: ReadonlyArray<ExprExtension>
): Layer.Layer<ExprFunctions | ExprTypeSignatures> => {
  const functions: Record<string, CustomFunction> = {};
  const types: Record<string, BuiltinSignature> = {};
  for (const ext of extensions) {
    Object.assign(functions, ext.functions);
    if (ext.types !== undefined) {
      Object.assign(types, ext.types);
    }
  }
  return Layer.merge(ExprFunctions.layer(functions), ExprTypeSignatures.layer(types));
};

/**
 * Create a combined `Layer` providing a base `ExprDialect` together with
 * one or more composed `ExprExtension`s.
 */
export const extendDialect = (
  base: ExprDialectConfig,
  ...extensions: ReadonlyArray<ExprExtension>
): Layer.Layer<ExprDialect | ExprFunctions | ExprTypeSignatures> =>
  Layer.merge(ExprDialect.layer(base), composeExtensions(...extensions));

/**
 * Parse an expression string using the `ExprDialect` from the Effect context.
 */
export const parse = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<Expr, ExprParseError | ExprLimitError, ExprDialect> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    return yield* parseSource(source, { ...options, dialect: config.dialect });
  });

/**
 * Parse and evaluate an expression string using the `ExprDialect` from the Effect context.
 */
export const evaluate = <E = never, R = never>(
  source: string,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprParseError | ExprEvalError | ExprLimitError | E, ExprDialect | R> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    return yield* evaluateWith(source, config.builtins, context, {
      ...options,
      dialect: config.dialect,
    });
  });

/**
 * Evaluate a parsed AST using the `ExprDialect` from the Effect context.
 */
export const evaluateAst = <E = never, R = never>(
  ast: Expr,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, ExprDialect | R> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    return yield* evaluateAstWith(ast, config.builtins, context, {
      ...options,
      dialect: config.dialect,
    });
  });

/**
 * Compile an expression string using the `ExprDialect` from the Effect context.
 */
export const compile = (
  source: string,
  options?: Omit<EvalOptions, "dialect" | "builtins">,
): Effect.Effect<CompiledExpr, ExprParseError | ExprLimitError, ExprDialect> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    return yield* compileWith(source, config.builtins, {
      ...options,
      dialect: config.dialect,
    });
  });

/**
 * Parse and statically typecheck an expression string using the `ExprDialect` from the Effect context.
 */
export const check = (
  source: string,
  envOrSchema: TypeEnv | Schema.Top,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes"> & Omit<ParseOptions, "dialect">,
): Effect.Effect<CheckResult, ExprParseError | ExprLimitError, ExprDialect> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    return yield* checkWith(source, envOrSchema, config.builtinTypes, {
      ...options,
      dialect: config.dialect,
    });
  });

/**
 * Statically typecheck a parsed AST using the `ExprDialect` from the Effect context.
 */
export const checkAst = (
  ast: Expr,
  env: TypeEnv,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes">,
): Effect.Effect<CheckResult, never, ExprDialect> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    return yield* checkAstWith(ast, env, config.builtinTypes, {
      ...options,
      dialect: config.dialect,
    });
  });

/**
 * Parse and partially evaluate an expression string using the `ExprDialect` from the Effect context.
 */
export const partialEval = (
  source: string,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions, "dialect" | "builtins">,
): Effect.Effect<Expr, ExprParseError | ExprEvalError | ExprLimitError, ExprDialect> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    const ast = yield* parseSource(source, {
      dialect: config.dialect,
      limits: options?.limits,
    });
    return yield* partialEvalWith(ast, config.builtins, context ?? {}, {
      ...options,
      dialect: config.dialect,
    });
  });

/**
 * Partially evaluate a parsed AST using the `ExprDialect` from the Effect context.
 */
export const partialEvalAst = (
  ast: Expr,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions, "dialect" | "builtins">,
): Effect.Effect<Expr, ExprEvalError | ExprLimitError, ExprDialect> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    return yield* partialEvalWith(ast, config.builtins, context ?? {}, {
      ...options,
      dialect: config.dialect,
    });
  });

/**
 * Print a parsed AST (or `TypedExpression`) into source syntax using the `ExprDialect` from the Effect context.
 */
export const print = (
  expr: Expr | { readonly ast: Expr },
): Effect.Effect<string, never, ExprDialect> =>
  Effect.gen(function* () {
    const config = yield* ExprDialect;
    const ast = "ast" in expr ? expr.ast : expr;
    if (config.print !== undefined) {
      return config.print(ast);
    }
    return yield* Effect.die(
      new Error(`ExprDialect '${config.dialect}' does not define a print function`),
    );
  });
