import { Effect, type Layer } from "effect";
import {
  expectArityRange,
  expectArray,
  expectExactArity,
  expectNumber,
  expectString,
  type BuiltinTypeChecker,
  type BuiltinTypeRegistry,
  type ExprFunctions,
  type FunctionRegistry,
} from "../builtins/core.js";
import type { ExprTypeSignatures } from "../Check.js";
import { ExprEvalError } from "../Diagnostic.js";
import { composeExtensions, type ExprExtension } from "../Engine.js";
import { checkCollectionSize, getLimits, type ExprLimits } from "../Limits.js";
import { anyType, listType, numberType, stringType } from "../Type.js";
import { compareValues, deepEqual, isDuration, isTimestamp, type ExprValue } from "../Value.js";

const checkSize = (size: number, limits: ExprLimits): Effect.Effect<void, ExprEvalError> =>
  checkCollectionSize(size, limits).pipe(
    Effect.mapError((err) => new ExprEvalError({ message: err.message, cause: err })),
  );

const distinctImpl =
  (name: "distinct" | "uniq") =>
  (...args: ReadonlyArray<ExprValue>): Effect.Effect<ExprValue, ExprEvalError> =>
    Effect.gen(function* () {
      yield* expectExactArity(name, args, 1);
      const list = yield* expectArray(name, args[0]!);
      const result: Array<ExprValue> = [];
      for (const item of list) {
        if (!result.some((existing) => deepEqual(existing, item))) {
          result.push(item);
        }
      }
      return result;
    });

export const collectionsFunctions: FunctionRegistry = {
  distinct: distinctImpl("distinct"),
  uniq: distinctImpl("uniq"),

  slice: (...args) =>
    Effect.gen(function* () {
      yield* expectArityRange("slice", args, 2, 3);
      const list = yield* expectArray("slice", args[0]!);
      const start = yield* expectNumber("slice", args[1]!);
      const end = args.length === 3 ? yield* expectNumber("slice", args[2]!) : undefined;
      return list.slice(start, end);
    }),

  flatten: (...args) =>
    Effect.gen(function* () {
      yield* expectArityRange("flatten", args, 1, 2);
      const list = yield* expectArray("flatten", args[0]!);
      const depth = args.length === 2 ? yield* expectNumber("flatten", args[1]!) : 1;
      if (!Number.isInteger(depth) || depth < 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "flatten() depth must be a non-negative integer" }),
        );
      }
      const limits = yield* getLimits();
      const result: Array<ExprValue> = [];
      const pushItems = (
        items: ReadonlyArray<ExprValue>,
        remainingDepth: number,
      ): Effect.Effect<void, ExprEvalError> =>
        Effect.gen(function* () {
          for (const item of items) {
            if (remainingDepth > 0 && Array.isArray(item)) {
              yield* pushItems(item, remainingDepth - 1);
            } else {
              yield* checkSize(result.length + 1, limits);
              result.push(item);
            }
          }
        });
      yield* pushItems(list, depth);
      return result;
    }),

  take: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("take", args, 2);
      const list = yield* expectArray("take", args[0]!);
      const count = yield* expectNumber("take", args[1]!);
      if (!Number.isInteger(count)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "take() count must be an integer" }),
        );
      }
      if (count <= 0) {
        return [];
      }
      return list.slice(0, count);
    }),

  median: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("median", args, 1);
      const list = yield* expectArray("median", args[0]!);
      if (list.length === 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "median() cannot operate on an empty list" }),
        );
      }
      const nums: Array<number> = [];
      for (const item of list) {
        const n = yield* expectNumber("median", item);
        if (Number.isNaN(n)) {
          return yield* Effect.fail(
            new ExprEvalError({ message: "median() cannot operate on NaN" }),
          );
        }
        nums.push(n);
      }
      nums.sort((a, b) => a - b);
      const mid = Math.floor(nums.length / 2);
      if (nums.length % 2 === 1) {
        return nums[mid]!;
      }
      return (nums[mid - 1]! + nums[mid]!) / 2;
    }),

  mean: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("mean", args, 1);
      const list = yield* expectArray("mean", args[0]!);
      if (list.length === 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "mean() cannot operate on an empty list" }),
        );
      }
      let total = 0;
      for (const item of list) {
        total += yield* expectNumber("mean", item);
      }
      return total / list.length;
    }),

  reverse: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("reverse", args, 1);
      const list = yield* expectArray("reverse", args[0]!);
      return [...list].reverse();
    }),

  sort: (...args) =>
    Effect.gen(function* () {
      yield* expectArityRange("sort", args, 1, 2);
      const list = yield* expectArray("sort", args[0]!);
      let descending = false;
      if (args.length === 2) {
        const order = yield* expectString("sort", args[1]!);
        if (order === "desc") {
          descending = true;
        } else if (order !== "asc") {
          return yield* Effect.fail(
            new ExprEvalError({
              message: `sort() order must be "asc" or "desc", got "${order}"`,
            }),
          );
        }
      }
      if (list.length <= 1) {
        return [...list];
      }
      const head = list[0]!;
      for (let i = 1; i < list.length; i++) {
        yield* compareValues(head, list[i]!);
      }
      const copy = [...list];
      const dir = descending ? -1 : 1;
      copy.sort((a, b) => {
        if (typeof a === "number" && typeof b === "number") return (a - b) * dir;
        if (typeof a === "string" && typeof b === "string")
          return (a < b ? -1 : a > b ? 1 : 0) * dir;
        if (typeof a === "boolean" && typeof b === "boolean") {
          return (a === b ? 0 : a ? 1 : -1) * dir;
        }
        if (isTimestamp(a) && isTimestamp(b)) return (a.getTime() - b.getTime()) * dir;
        if (isDuration(a) && isDuration(b)) return (a.millis - b.millis) * dir;
        return 0;
      });
      return copy;
    }),

  zip: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("zip", args, 2);
      const left = yield* expectArray("zip", args[0]!);
      const right = yield* expectArray("zip", args[1]!);
      const length = Math.min(left.length, right.length);
      const limits = yield* getLimits();
      yield* checkSize(length, limits);
      const result: Array<ReadonlyArray<ExprValue>> = [];
      for (let i = 0; i < length; i++) {
        result.push([left[i]!, right[i]!]);
      }
      return result;
    }),
};

const preserveListTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(1)) {
    const target = ctx.argTypes[0]!;
    ctx.checkArg(0, listType(anyType));
    if (target._tag === "List") {
      return target;
    }
  }
  return listType(anyType);
};

export const collectionsTypes: BuiltinTypeRegistry = {
  distinct: preserveListTypeChecker,
  uniq: preserveListTypeChecker,
  slice: (ctx) => {
    if (ctx.requireArity(2, 3)) {
      const target = ctx.argTypes[0]!;
      ctx.checkArg(0, listType(anyType));
      ctx.checkArg(1, numberType);
      if (ctx.argTypes.length === 3) {
        ctx.checkArg(2, numberType);
      }
      if (target._tag === "List") {
        return target;
      }
    }
    return listType(anyType);
  },
  flatten: (ctx) => {
    if (ctx.requireArity(1, 2)) {
      const target = ctx.argTypes[0]!;
      ctx.checkArg(0, listType(anyType));
      if (ctx.argTypes.length === 2) {
        ctx.checkArg(1, numberType);
        return listType(anyType);
      }
      if (target._tag === "List" && target.element._tag === "List") {
        return listType(target.element.element);
      }
    }
    return listType(anyType);
  },
  take: (ctx) => {
    if (ctx.requireArity(2)) {
      const target = ctx.argTypes[0]!;
      ctx.checkArg(0, listType(anyType));
      ctx.checkArg(1, numberType);
      if (target._tag === "List") {
        return target;
      }
    }
    return listType(anyType);
  },
  median: { args: [listType(numberType)], returnType: numberType },
  mean: { args: [listType(numberType)], returnType: numberType },
  reverse: preserveListTypeChecker,
  sort: (ctx) => {
    if (ctx.requireArity(1, 2)) {
      const target = ctx.argTypes[0]!;
      ctx.checkArg(0, listType(anyType));
      if (ctx.argTypes.length === 2) {
        ctx.checkArg(1, stringType);
      }
      if (target._tag === "List") {
        return target;
      }
    }
    return listType(anyType);
  },
  zip: (ctx) => {
    if (ctx.requireArity(2)) {
      const left = ctx.argTypes[0]!;
      const right = ctx.argTypes[1]!;
      ctx.checkArg(0, listType(anyType));
      ctx.checkArg(1, listType(anyType));
      if (left._tag === "List" && right._tag === "List") {
        return listType(listType(ctx.combineTypes(left.element, right.element)));
      }
    }
    return listType(listType(anyType));
  },
};

export const CollectionsExtension: ExprExtension = {
  name: "collections",
  functions: collectionsFunctions,
  types: collectionsTypes,
};

export const CollectionsExt: Layer.Layer<ExprFunctions | ExprTypeSignatures> =
  composeExtensions(CollectionsExtension);
