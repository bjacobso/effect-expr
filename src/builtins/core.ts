import { Clock, Context, Effect, Layer } from "effect";
import { ExprEvalError, type ExprLimitError, type SourceSpan } from "../Diagnostic.js";
import { checkRegexInputLength, checkStringLength, type ExprLimits } from "../Limits.js";
import {
  booleanType,
  formatType,
  numberType,
  stringType,
  timestampType,
  type ExprType,
} from "../Type.js";
import {
  compareValues,
  deepEqual,
  isBlockedProperty,
  isExprRecord,
  typeOfValue,
  type ExprValue,
} from "../Value.js";

export type CustomFunction<E = never, R = never> = (
  ...args: ReadonlyArray<ExprValue>
) => Effect.Effect<ExprValue, E | ExprEvalError, R>;

export type FunctionRegistry<E = never, R = never> = Readonly<Record<string, CustomFunction<E, R>>>;

export class ExprFunctions extends Context.Service<ExprFunctions, FunctionRegistry>()(
  "effect-expr/ExprFunctions",
) {
  static readonly empty: FunctionRegistry = {};

  static readonly Default: Layer.Layer<ExprFunctions> = Layer.succeed(
    ExprFunctions,
    ExprFunctions.empty,
  );

  static readonly layer = (fns: FunctionRegistry): Layer.Layer<ExprFunctions> =>
    Layer.succeed(ExprFunctions, fns);
}

export type BuiltinImpl = (
  args: ReadonlyArray<ExprValue>,
  limits: ExprLimits,
  span?: SourceSpan,
) => Effect.Effect<ExprValue, ExprEvalError | ExprLimitError>;

export type BuiltinRegistry = Readonly<Record<string, BuiltinImpl>>;

export interface FunctionSignature {
  readonly args?: ReadonlyArray<ExprType> | undefined;
  readonly returnType: ExprType;
}

export interface BuiltinTypeCheckContext {
  readonly callee: string;
  readonly argTypes: ReadonlyArray<ExprType>;
  readonly argSpans: ReadonlyArray<SourceSpan>;
  readonly span: SourceSpan;
  readonly report: (message: string, span?: SourceSpan, expected?: string, actual?: string) => void;
  readonly requireArity: (min: number, max?: number) => boolean;
  readonly checkArg: (index: number, expected: ExprType) => void;
  readonly expectAssignable: (
    actual: ExprType,
    expected: ExprType,
    span: SourceSpan,
    contextMessage: string,
  ) => void;
  readonly widenLiteral: (type: ExprType) => ExprType;
  readonly combineTypes: (a: ExprType, b: ExprType) => ExprType;
  readonly makeUnion: (members: ReadonlyArray<ExprType>) => ExprType;
  readonly makeNullable: (type: ExprType) => ExprType;
}

export type BuiltinTypeChecker = (ctx: BuiltinTypeCheckContext) => ExprType;

export type BuiltinSignature = FunctionSignature | BuiltinTypeChecker;

export type BuiltinTypeRegistry = Readonly<Record<string, BuiltinSignature>>;

export const arityError = (
  name: string,
  expected: string,
  actual: number,
  span?: SourceSpan,
): Effect.Effect<never, ExprEvalError> =>
  Effect.fail(
    new ExprEvalError({
      message: `${name}() expects ${expected}, got ${actual}`,
      span,
    }),
  );

export const typeError = (
  name: string,
  expected: string,
  actual: ExprValue,
  span?: SourceSpan,
): Effect.Effect<never, ExprEvalError> =>
  Effect.fail(
    new ExprEvalError({
      message: `${name}() expects ${expected}, got ${typeOfValue(actual)}`,
      span,
    }),
  );

export const expectExactArity = (
  name: string,
  args: ReadonlyArray<ExprValue>,
  count: number,
  span?: SourceSpan,
): Effect.Effect<void, ExprEvalError> =>
  args.length === count
    ? Effect.void
    : arityError(name, `${count} argument${count === 1 ? "" : "s"}`, args.length, span);

export const expectArityRange = (
  name: string,
  args: ReadonlyArray<ExprValue>,
  min: number,
  max: number,
  span?: SourceSpan,
): Effect.Effect<void, ExprEvalError> =>
  args.length >= min && args.length <= max
    ? Effect.void
    : arityError(name, `${min} to ${max} arguments`, args.length, span);

export const expectString = (
  name: string,
  value: ExprValue,
  span?: SourceSpan,
): Effect.Effect<string, ExprEvalError> =>
  typeof value === "string" ? Effect.succeed(value) : typeError(name, "string", value, span);

export const expectNumber = (
  name: string,
  value: ExprValue,
  span?: SourceSpan,
): Effect.Effect<number, ExprEvalError> =>
  typeof value === "number" ? Effect.succeed(value) : typeError(name, "number", value, span);

export const expectArray = (
  name: string,
  value: ExprValue,
  span?: SourceSpan,
): Effect.Effect<ReadonlyArray<ExprValue>, ExprEvalError> =>
  Array.isArray(value) ? Effect.succeed(value) : typeError(name, "list", value, span);

export const expectRecord = (
  name: string,
  value: ExprValue,
  span?: SourceSpan,
): Effect.Effect<Readonly<Record<string, ExprValue>>, ExprEvalError> =>
  isExprRecord(value) ? Effect.succeed(value) : typeError(name, "map", value, span);

export const evalRegexMatch = (
  str: string,
  pattern: string,
  limits: ExprLimits,
  span?: SourceSpan,
): Effect.Effect<boolean, ExprEvalError | ExprLimitError> =>
  Effect.gen(function* () {
    yield* checkRegexInputLength(str.length, limits, span);
    yield* checkRegexInputLength(pattern.length, limits, span);
    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch (cause) {
      return yield* Effect.fail(
        new ExprEvalError({
          message: `Invalid regular expression: ${pattern}`,
          span,
          cause,
        }),
      );
    }
    return regex.test(str);
  });

export const invokeBuiltinFromRegistry = (
  registry: BuiltinRegistry,
  name: string,
  args: ReadonlyArray<ExprValue>,
  limits: ExprLimits,
  span?: SourceSpan,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError> => {
  if (!Object.hasOwn(registry, name)) {
    return Effect.fail(new ExprEvalError({ message: `Unknown builtin function: ${name}`, span }));
  }
  return registry[name]!(args, limits, span);
};

const sizeImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("size", args, 1, span);
    const val = args[0]!;
    if (typeof val === "string" || Array.isArray(val)) {
      return val.length;
    }
    if (isExprRecord(val)) {
      return Object.keys(val).length;
    }
    return yield* typeError("size", "string, list, or map", val, span);
  });

const containsImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("contains", args, 2, span);
    const target = args[0]!;
    const search = args[1]!;
    if (typeof target === "string") {
      const needle = yield* expectString("contains", search, span);
      return target.includes(needle);
    }
    if (Array.isArray(target)) {
      return target.some((item) => deepEqual(item, search));
    }
    if (isExprRecord(target)) {
      const key = yield* expectString("contains", search, span);
      if (isBlockedProperty(key)) {
        return false;
      }
      return Object.hasOwn(target, key);
    }
    return yield* typeError("contains", "string, list, or map", target, span);
  });

export const startsWithImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("startsWith", args, 2, span);
    const str = yield* expectString("startsWith", args[0]!, span);
    const prefix = yield* expectString("startsWith", args[1]!, span);
    return str.startsWith(prefix);
  });

export const endsWithImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("endsWith", args, 2, span);
    const str = yield* expectString("endsWith", args[0]!, span);
    const suffix = yield* expectString("endsWith", args[1]!, span);
    return str.endsWith(suffix);
  });

const matchesImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("matches", args, 2, span);
    const str = yield* expectString("matches", args[0]!, span);
    const pattern = yield* expectString("matches", args[1]!, span);
    return yield* evalRegexMatch(str, pattern, limits, span);
  });

const absImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("abs", args, 1, span);
    const n = yield* expectNumber("abs", args[0]!, span);
    return Math.abs(n);
  });

const minMaxImpl =
  (name: "min" | "max", pickSecond: (cmp: number) => boolean): BuiltinImpl =>
  (args, _limits, span) =>
    Effect.gen(function* () {
      if (args.length === 0) {
        return yield* arityError(name, "at least 1 argument", 0, span);
      }
      const items: ReadonlyArray<ExprValue> =
        args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
      if (items.length === 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `${name}() cannot operate on an empty list`, span }),
        );
      }
      let best = items[0]!;
      for (let i = 1; i < items.length; i++) {
        const candidate = items[i]!;
        const cmp = yield* compareValues(best, candidate, span);
        if (pickSecond(cmp)) {
          best = candidate;
        }
      }
      return best;
    });

export const INT64_MIN_FLOAT = -9_223_372_036_854_775_808;
export const INT64_MAX_EXCLUSIVE_FLOAT = 9_223_372_036_854_775_808;

export const coreIntValue = (
  val: ExprValue,
  span?: SourceSpan,
): Effect.Effect<number | undefined, ExprEvalError> => {
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val < INT64_MIN_FLOAT || val >= INT64_MAX_EXCLUSIVE_FLOAT) {
      return Effect.fail(
        new ExprEvalError({ message: `Cannot convert ${String(val)} to int`, span }),
      );
    }
    return Effect.succeed(Math.trunc(val));
  }
  if (typeof val === "boolean") {
    return Effect.succeed(val ? 1 : 0);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) {
      return Effect.fail(new ExprEvalError({ message: `Cannot convert "${val}" to int`, span }));
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed)) {
      return Effect.fail(
        new ExprEvalError({ message: `Integer out of safe range: "${val}"`, span }),
      );
    }
    return Effect.succeed(parsed);
  }
  return Effect.succeed(undefined);
};

const intImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("int", args, 1, span);
    const val = args[0]!;
    const converted = yield* coreIntValue(val, span);
    if (converted !== undefined) {
      return converted;
    }
    return yield* typeError("int", "number, boolean, or string", val, span);
  });

const doubleImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("double", args, 1, span);
    const val = args[0]!;
    if (typeof val === "number") {
      return val;
    }
    if (typeof val === "boolean") {
      return val ? 1 : 0;
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length === 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `Cannot convert "" to double`, span }),
        );
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `Cannot convert "${val}" to double`, span }),
        );
      }
      return parsed;
    }
    return yield* typeError("double", "number, boolean, or string", val, span);
  });

const stringImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("string", args, 1, span);
    const val = args[0]!;
    let result: string;
    if (typeof val === "string") {
      result = val;
    } else if (val === null) {
      result = "null";
    } else if (typeof val === "boolean" || typeof val === "number") {
      result = String(val);
    } else {
      result = JSON.stringify(val);
    }
    yield* checkStringLength(result.length, limits, span);
    return result;
  });

const boolImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("bool", args, 1, span);
    const val = args[0]!;
    if (typeof val === "boolean") {
      return val;
    }
    if (typeof val === "number") {
      return val !== 0 && !Number.isNaN(val);
    }
    if (val === null) {
      return false;
    }
    if (typeof val === "string") {
      if (val === "true") {
        return true;
      }
      if (val === "false") {
        return false;
      }
      return yield* Effect.fail(
        new ExprEvalError({ message: `Cannot convert "${val}" to bool`, span }),
      );
    }
    return yield* typeError("bool", "boolean, number, string, or null", val, span);
  });

const typeImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("type", args, 1, span);
    return typeOfValue(args[0]!);
  });

const nowImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("now", args, 0, span);
    const millis = yield* Clock.currentTimeMillis;
    return new Date(millis);
  });

export const coreBuiltins: BuiltinRegistry = {
  size: sizeImpl,
  len: sizeImpl,
  contains: containsImpl,
  startsWith: startsWithImpl,
  endsWith: endsWithImpl,
  matches: matchesImpl,
  abs: absImpl,
  min: minMaxImpl("min", (cmp) => cmp > 0),
  max: minMaxImpl("max", (cmp) => cmp < 0),
  int: intImpl,
  double: doubleImpl,
  float: doubleImpl,
  string: stringImpl,
  bool: boolImpl,
  type: typeImpl,
  now: nowImpl,
};

const sizeTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(1)) {
    const t = ctx.widenLiteral(ctx.argTypes[0]!);
    if (
      t._tag !== "Any" &&
      t._tag !== "String" &&
      t._tag !== "List" &&
      t._tag !== "Map" &&
      t._tag !== "Record"
    ) {
      ctx.report(
        `Function "${ctx.callee}" requires a string, list, map, or record, got ${formatType(t)}`,
        ctx.argSpans[0] ?? ctx.span,
        "string | list | map | record",
        formatType(t),
      );
    }
  }
  return numberType;
};

const stringPredicateTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(2)) {
    ctx.checkArg(0, stringType);
    ctx.checkArg(1, stringType);
  }
  return booleanType;
};

const minMaxTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.argTypes.length === 0) {
    ctx.report(`Function "${ctx.callee}" expects at least 1 argument`, ctx.span, ">= 1", "0");
  } else if (ctx.argTypes.length === 1) {
    const t = ctx.argTypes[0]!;
    if (t._tag === "List") {
      ctx.expectAssignable(
        t.element,
        numberType,
        ctx.argSpans[0] ?? ctx.span,
        `Invalid list element type for "${ctx.callee}"`,
      );
    } else {
      ctx.checkArg(0, numberType);
    }
  } else {
    for (let i = 0; i < ctx.argTypes.length; i++) {
      ctx.checkArg(i, numberType);
    }
  }
  return numberType;
};

const unaryAnyTo =
  (returnType: ExprType): BuiltinTypeChecker =>
  (ctx) => {
    ctx.requireArity(1);
    return returnType;
  };

export const coreBuiltinTypes: BuiltinTypeRegistry = {
  size: sizeTypeChecker,
  len: sizeTypeChecker,
  contains: stringPredicateTypeChecker,
  startsWith: stringPredicateTypeChecker,
  endsWith: stringPredicateTypeChecker,
  matches: stringPredicateTypeChecker,
  abs: { args: [numberType], returnType: numberType },
  min: minMaxTypeChecker,
  max: minMaxTypeChecker,
  int: unaryAnyTo(numberType),
  double: unaryAnyTo(numberType),
  float: unaryAnyTo(numberType),
  string: unaryAnyTo(stringType),
  bool: unaryAnyTo(booleanType),
  type: unaryAnyTo(stringType),
  now: { args: [], returnType: timestampType },
};
