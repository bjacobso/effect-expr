import type { Effect } from "effect";
import type { ExprEvalError, ExprLimitError, SourceSpan } from "./Diagnostic.js";
import type { ExprLimits } from "./Limits.js";
import type { ExprValue } from "./Value.js";
import { celOnlyBuiltins, celOnlyBuiltinTypes } from "./builtins/cel.js";
import {
  coreBuiltins,
  coreBuiltinTypes,
  invokeBuiltinFromRegistry,
  type BuiltinRegistry,
  type BuiltinTypeRegistry,
} from "./builtins/core.js";
import { exprOnlyBuiltins, exprOnlyBuiltinTypes } from "./builtins/expr.js";

export {
  ExprFunctions,
  evalRegexMatch,
  invokeBuiltinFromRegistry,
  type BuiltinImpl,
  type BuiltinRegistry,
  type BuiltinSignature,
  type BuiltinTypeCheckContext,
  type BuiltinTypeChecker,
  type BuiltinTypeRegistry,
  type CustomFunction,
  type FunctionRegistry,
  type FunctionSignature,
} from "./builtins/core.js";

export const allBuiltins: BuiltinRegistry = {
  ...coreBuiltins,
  ...exprOnlyBuiltins,
  ...celOnlyBuiltins,
  lowerAscii: exprOnlyBuiltins.lower!,
  upperAscii: exprOnlyBuiltins.upper!,
};

export const allBuiltinTypes: BuiltinTypeRegistry = {
  ...coreBuiltinTypes,
  ...exprOnlyBuiltinTypes,
  ...celOnlyBuiltinTypes,
  lowerAscii: exprOnlyBuiltinTypes.lower!,
  upperAscii: exprOnlyBuiltinTypes.upper!,
};

export const builtinNames: ReadonlySet<string> = /*#__PURE__*/ new Set(
  /*#__PURE__*/ Object.keys(allBuiltins),
);

export const hasBuiltin = (name: string): boolean => Object.hasOwn(allBuiltins, name);

export const invokeBuiltin = (
  name: string,
  args: ReadonlyArray<ExprValue>,
  limits: ExprLimits,
  span?: SourceSpan,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError> =>
  invokeBuiltinFromRegistry(allBuiltins, name, args, limits, span);
