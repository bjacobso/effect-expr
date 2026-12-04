import { Effect, type Layer } from "effect";
import {
  arityError,
  expectExactArity,
  expectNumber,
  type BuiltinTypeChecker,
  type BuiltinTypeRegistry,
  type ExprFunctions,
  type FunctionRegistry,
} from "../builtins/core.js";
import type { ExprTypeSignatures } from "../Check.js";
import { ExprEvalError } from "../Diagnostic.js";
import { composeExtensions, type ExprExtension } from "../Engine.js";
import { booleanType, numberType } from "../Type.js";
import type { ExprValue } from "../Value.js";

const expectInteger = (name: string, value: ExprValue): Effect.Effect<number, ExprEvalError> =>
  Effect.gen(function* () {
    const n = yield* expectNumber(name, value);
    if (!Number.isInteger(n)) {
      return yield* Effect.fail(
        new ExprEvalError({ message: `${name}() expects integer, got ${String(n)}` }),
      );
    }
    return n;
  });

const extremeImpl =
  (name: "greatest" | "least", pickCandidate: (best: number, candidate: number) => boolean) =>
  (...args: ReadonlyArray<ExprValue>): Effect.Effect<ExprValue, ExprEvalError> =>
    Effect.gen(function* () {
      if (args.length === 0) {
        return yield* arityError(name, "at least 1 argument", 0);
      }
      const items: ReadonlyArray<ExprValue> =
        args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
      if (items.length === 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `${name}() cannot operate on an empty list` }),
        );
      }
      let best = yield* expectNumber(name, items[0]!);
      if (Number.isNaN(best)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `${name}() cannot operate on NaN` }),
        );
      }
      for (let i = 1; i < items.length; i++) {
        const candidate = yield* expectNumber(name, items[i]!);
        if (Number.isNaN(candidate)) {
          return yield* Effect.fail(
            new ExprEvalError({ message: `${name}() cannot operate on NaN` }),
          );
        }
        if (pickCandidate(best, candidate)) {
          best = candidate;
        }
      }
      return best;
    });

export const mathFunctions: FunctionRegistry = {
  greatest: extremeImpl("greatest", (best, candidate) => candidate > best),
  least: extremeImpl("least", (best, candidate) => candidate < best),

  trunc: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("trunc", args, 1);
      const n = yield* expectNumber("trunc", args[0]!);
      return Math.trunc(n);
    }),

  sign: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("sign", args, 1);
      const n = yield* expectNumber("sign", args[0]!);
      if (Number.isNaN(n)) {
        return Number.NaN;
      }
      return n === 0 ? 0 : Math.sign(n);
    }),

  isInf: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("isInf", args, 1);
      const n = yield* expectNumber("isInf", args[0]!);
      return !Number.isFinite(n) && !Number.isNaN(n);
    }),

  isNaN: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("isNaN", args, 1);
      const n = yield* expectNumber("isNaN", args[0]!);
      return Number.isNaN(n);
    }),

  isFinite: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("isFinite", args, 1);
      const n = yield* expectNumber("isFinite", args[0]!);
      return Number.isFinite(n);
    }),

  bitand: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("bitand", args, 2);
      const a = yield* expectInteger("bitand", args[0]!);
      const b = yield* expectInteger("bitand", args[1]!);
      return a & b;
    }),

  bitor: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("bitor", args, 2);
      const a = yield* expectInteger("bitor", args[0]!);
      const b = yield* expectInteger("bitor", args[1]!);
      return a | b;
    }),

  bitxor: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("bitxor", args, 2);
      const a = yield* expectInteger("bitxor", args[0]!);
      const b = yield* expectInteger("bitxor", args[1]!);
      return a ^ b;
    }),

  bitnot: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("bitnot", args, 1);
      const a = yield* expectInteger("bitnot", args[0]!);
      return ~a;
    }),

  bitshl: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("bitshl", args, 2);
      const a = yield* expectInteger("bitshl", args[0]!);
      const shift = yield* expectInteger("bitshl", args[1]!);
      if (shift < 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `bitshl() shift count must be non-negative, got ${shift}` }),
        );
      }
      return shift >= 32 ? 0 : a << shift;
    }),

  bitshr: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("bitshr", args, 2);
      const a = yield* expectInteger("bitshr", args[0]!);
      const shift = yield* expectInteger("bitshr", args[1]!);
      if (shift < 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `bitshr() shift count must be non-negative, got ${shift}` }),
        );
      }
      return shift >= 32 ? (a < 0 ? -1 : 0) : a >> shift;
    }),

  bitushr: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("bitushr", args, 2);
      const a = yield* expectInteger("bitushr", args[0]!);
      const shift = yield* expectInteger("bitushr", args[1]!);
      if (shift < 0) {
        return yield* Effect.fail(
          new ExprEvalError({
            message: `bitushr() shift count must be non-negative, got ${shift}`,
          }),
        );
      }
      return shift >= 32 ? 0 : a >>> shift;
    }),
};

const variadicNumberTypeChecker: BuiltinTypeChecker = (ctx) => {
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

export const mathTypes: BuiltinTypeRegistry = {
  greatest: variadicNumberTypeChecker,
  least: variadicNumberTypeChecker,
  trunc: { args: [numberType], returnType: numberType },
  sign: { args: [numberType], returnType: numberType },
  isInf: { args: [numberType], returnType: booleanType },
  isNaN: { args: [numberType], returnType: booleanType },
  isFinite: { args: [numberType], returnType: booleanType },
  bitand: { args: [numberType, numberType], returnType: numberType },
  bitor: { args: [numberType, numberType], returnType: numberType },
  bitxor: { args: [numberType, numberType], returnType: numberType },
  bitnot: { args: [numberType], returnType: numberType },
  bitshl: { args: [numberType, numberType], returnType: numberType },
  bitshr: { args: [numberType, numberType], returnType: numberType },
  bitushr: { args: [numberType, numberType], returnType: numberType },
};

export const MathExtension: ExprExtension = {
  name: "math",
  functions: mathFunctions,
  types: mathTypes,
};

export const MathExt: Layer.Layer<ExprFunctions | ExprTypeSignatures> =
  composeExtensions(MathExtension);
