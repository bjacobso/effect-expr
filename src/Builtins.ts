import { Clock, Context, Effect, Layer } from "effect";
import { ExprEvalError, type ExprLimitError, type SourceSpan } from "./Diagnostic.js";
import {
  checkCollectionSize,
  checkRegexInputLength,
  checkStringLength,
  type ExprLimits,
} from "./Limits.js";
import {
  compareValues,
  deepEqual,
  duration,
  isBlockedProperty,
  isDuration,
  isExprRecord,
  isTimestamp,
  timestamp,
  typeOfValue,
  type ExprValue,
} from "./Value.js";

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

type BuiltinImpl = (
  args: ReadonlyArray<ExprValue>,
  limits: ExprLimits,
  span?: SourceSpan,
) => Effect.Effect<ExprValue, ExprEvalError | ExprLimitError>;

const arityError = (name: string, expected: string, actual: number, span?: SourceSpan) =>
  Effect.fail(
    new ExprEvalError({
      message: `${name}() expects ${expected}, got ${actual}`,
      span,
    }),
  );

const typeError = (name: string, expected: string, actual: ExprValue, span?: SourceSpan) =>
  Effect.fail(
    new ExprEvalError({
      message: `${name}() expects ${expected}, got ${typeOfValue(actual)}`,
      span,
    }),
  );

const expectExactArity = (
  name: string,
  args: ReadonlyArray<ExprValue>,
  count: number,
  span?: SourceSpan,
): Effect.Effect<void, ExprEvalError> =>
  args.length === count
    ? Effect.void
    : arityError(name, `${count} argument${count === 1 ? "" : "s"}`, args.length, span);

const expectArityRange = (
  name: string,
  args: ReadonlyArray<ExprValue>,
  min: number,
  max: number,
  span?: SourceSpan,
): Effect.Effect<void, ExprEvalError> =>
  args.length >= min && args.length <= max
    ? Effect.void
    : arityError(name, `${min} to ${max} arguments`, args.length, span);

const expectString = (
  name: string,
  value: ExprValue,
  span?: SourceSpan,
): Effect.Effect<string, ExprEvalError> =>
  typeof value === "string" ? Effect.succeed(value) : typeError(name, "string", value, span);

const expectNumber = (
  name: string,
  value: ExprValue,
  span?: SourceSpan,
): Effect.Effect<number, ExprEvalError> =>
  typeof value === "number" ? Effect.succeed(value) : typeError(name, "number", value, span);

const expectArray = (
  name: string,
  value: ExprValue,
  span?: SourceSpan,
): Effect.Effect<ReadonlyArray<ExprValue>, ExprEvalError> =>
  Array.isArray(value) ? Effect.succeed(value) : typeError(name, "list", value, span);

const expectRecord = (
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

const startsWithImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("startsWith", args, 2, span);
    const str = yield* expectString("startsWith", args[0]!, span);
    const prefix = yield* expectString("startsWith", args[1]!, span);
    return str.startsWith(prefix);
  });

const endsWithImpl: BuiltinImpl = (args, _limits, span) =>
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

const lowerImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("lower", args, 1, span);
    const str = yield* expectString("lower", args[0]!, span);
    return str.toLowerCase();
  });

const upperImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("upper", args, 1, span);
    const str = yield* expectString("upper", args[0]!, span);
    return str.toUpperCase();
  });

const trimImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("trim", args, 1, 2, span);
    const str = yield* expectString("trim", args[0]!, span);
    if (args.length === 1) {
      return str.trim();
    }
    const chars = yield* expectString("trim", args[1]!, span);
    const charSet = new Set(chars);
    let start = 0;
    let end = str.length;
    while (start < end && charSet.has(str[start]!)) {
      start += 1;
    }
    while (end > start && charSet.has(str[end - 1]!)) {
      end -= 1;
    }
    return str.slice(start, end);
  });

const splitImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("split", args, 2, 3, span);
    const str = yield* expectString("split", args[0]!, span);
    const sep = yield* expectString("split", args[1]!, span);
    let parts: Array<string>;
    if (args.length === 3) {
      const limit = yield* expectNumber("split", args[2]!, span);
      if (!Number.isInteger(limit)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "split() limit must be an integer", span }),
        );
      }
      if (limit === 0) {
        parts = [];
      } else if (limit < 0) {
        parts = str.split(sep);
      } else {
        parts = str.split(sep, limit);
      }
    } else {
      parts = str.split(sep);
    }
    yield* checkCollectionSize(parts.length, limits, span);
    return parts;
  });

const joinImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("join", args, 1, 2, span);
    const list = yield* expectArray("join", args[0]!, span);
    const sep = args.length === 2 ? yield* expectString("join", args[1]!, span) : "";
    const strings: Array<string> = [];
    for (const item of list) {
      if (typeof item !== "string") {
        return yield* typeError("join", "list of strings", item, span);
      }
      strings.push(item);
    }
    const result = strings.join(sep);
    yield* checkStringLength(result.length, limits, span);
    return result;
  });

const replaceImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("replace", args, 3, 4, span);
    const str = yield* expectString("replace", args[0]!, span);
    const search = yield* expectString("replace", args[1]!, span);
    const replacement = yield* expectString("replace", args[2]!, span);
    let result: string;
    if (args.length === 4) {
      const limit = yield* expectNumber("replace", args[3]!, span);
      if (!Number.isInteger(limit)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "replace() limit must be an integer", span }),
        );
      }
      if (limit === 0) {
        result = str;
      } else if (limit < 0) {
        result = str.replaceAll(search, replacement);
      } else {
        let remaining = limit;
        let out = "";
        let pos = 0;
        if (search.length === 0) {
          result = str;
        } else {
          while (remaining > 0) {
            const idx = str.indexOf(search, pos);
            if (idx === -1) {
              break;
            }
            out += str.slice(pos, idx) + replacement;
            pos = idx + search.length;
            remaining -= 1;
          }
          result = out + str.slice(pos);
        }
      }
    } else {
      result = str.replaceAll(search, replacement);
    }
    yield* checkStringLength(result.length, limits, span);
    return result;
  });

const indexOfImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("indexOf", args, 2, 3, span);
    const target = args[0]!;
    const search = args[1]!;
    const offset = args.length === 3 ? yield* expectNumber("indexOf", args[2]!, span) : 0;
    if (typeof target === "string") {
      const needle = yield* expectString("indexOf", search, span);
      return target.indexOf(needle, offset);
    }
    if (Array.isArray(target)) {
      const start = Math.max(0, Math.trunc(offset));
      for (let i = start; i < target.length; i++) {
        if (deepEqual(target[i]!, search)) {
          return i;
        }
      }
      return -1;
    }
    return yield* typeError("indexOf", "string or list", target, span);
  });

const sliceImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("slice", args, 2, 3, span);
    const target = args[0]!;
    const start = yield* expectNumber("slice", args[1]!, span);
    const end = args.length === 3 ? yield* expectNumber("slice", args[2]!, span) : undefined;
    if (typeof target === "string") {
      return target.slice(start, end);
    }
    if (Array.isArray(target)) {
      return target.slice(start, end);
    }
    return yield* typeError("slice", "string or list", target, span);
  });

const keysImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("keys", args, 1, span);
    const map = yield* expectRecord("keys", args[0]!, span);
    const result = Object.keys(map);
    yield* checkCollectionSize(result.length, limits, span);
    return result;
  });

const valuesImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("values", args, 1, span);
    const map = yield* expectRecord("values", args[0]!, span);
    const result = Object.values(map);
    yield* checkCollectionSize(result.length, limits, span);
    return result;
  });

const concatImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    if (args.length === 0) {
      return yield* arityError("concat", "at least 1 argument", 0, span);
    }
    const first = args[0]!;
    if (Array.isArray(first)) {
      const result: Array<ExprValue> = [...first];
      for (let i = 1; i < args.length; i++) {
        const next = yield* expectArray("concat", args[i]!, span);
        yield* checkCollectionSize(result.length + next.length, limits, span);
        result.push(...next);
      }
      return result;
    }
    if (typeof first === "string") {
      let result = first;
      for (let i = 1; i < args.length; i++) {
        const next = yield* expectString("concat", args[i]!, span);
        yield* checkStringLength(result.length + next.length, limits, span);
        result += next;
      }
      return result;
    }
    return yield* typeError("concat", "list or string", first, span);
  });

const reverseImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("reverse", args, 1, span);
    const target = args[0]!;
    if (Array.isArray(target)) {
      return [...target].reverse();
    }
    if (typeof target === "string") {
      return [...target].reverse().join("");
    }
    return yield* typeError("reverse", "list or string", target, span);
  });

const sortImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("sort", args, 1, span);
    const list = yield* expectArray("sort", args[0]!, span);
    if (list.length <= 1) {
      return [...list];
    }
    // Validate all elements are pairwise comparable with the first element
    const head = list[0]!;
    for (let i = 1; i < list.length; i++) {
      yield* compareValues(head, list[i]!, span);
    }
    const copy = [...list];
    // Insertion/merge sort using synchronous comparison (already validated)
    copy.sort((a, b) => {
      if (typeof a === "number" && typeof b === "number") return a - b;
      if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
      if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
      if (isTimestamp(a) && isTimestamp(b)) return a.getTime() - b.getTime();
      if (isDuration(a) && isDuration(b)) return a.millis - b.millis;
      return 0;
    });
    return copy;
  });

const uniqueImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("unique", args, 1, span);
    const list = yield* expectArray("unique", args[0]!, span);
    const result: Array<ExprValue> = [];
    for (const item of list) {
      if (!result.some((existing) => deepEqual(existing, item))) {
        result.push(item);
      }
    }
    return result;
  });

const flattenImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("flatten", args, 1, 2, span);
    const list = yield* expectArray("flatten", args[0]!, span);
    const depth = args.length === 2 ? yield* expectNumber("flatten", args[1]!, span) : 1;
    if (!Number.isInteger(depth) || depth < 0) {
      return yield* Effect.fail(
        new ExprEvalError({ message: "flatten() depth must be a non-negative integer", span }),
      );
    }
    const result: Array<ExprValue> = [];
    const pushItems = (
      items: ReadonlyArray<ExprValue>,
      remainingDepth: number,
    ): Effect.Effect<void, ExprLimitError> =>
      Effect.gen(function* () {
        for (const item of items) {
          if (remainingDepth > 0 && Array.isArray(item)) {
            yield* pushItems(item, remainingDepth - 1);
          } else {
            yield* checkCollectionSize(result.length + 1, limits, span);
            result.push(item);
          }
        }
      });
    yield* pushItems(list, depth);
    return result;
  });

const firstImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("first", args, 1, span);
    const list = yield* expectArray("first", args[0]!, span);
    return list.length > 0 ? list[0]! : null;
  });

const lastImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("last", args, 1, span);
    const list = yield* expectArray("last", args[0]!, span);
    return list.length > 0 ? list[list.length - 1]! : null;
  });

const absImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("abs", args, 1, span);
    const n = yield* expectNumber("abs", args[0]!, span);
    return Math.abs(n);
  });

const ceilImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("ceil", args, 1, span);
    const n = yield* expectNumber("ceil", args[0]!, span);
    return Math.ceil(n);
  });

const floorImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("floor", args, 1, span);
    const n = yield* expectNumber("floor", args[0]!, span);
    return Math.floor(n);
  });

const roundImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("round", args, 1, span);
    const n = yield* expectNumber("round", args[0]!, span);
    return Math.round(n);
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

const sumImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("sum", args, 1, span);
    const list = yield* expectArray("sum", args[0]!, span);
    let total = 0;
    for (const item of list) {
      total += yield* expectNumber("sum", item, span);
    }
    return total;
  });

const meanImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("mean", args, 1, span);
    const list = yield* expectArray("mean", args[0]!, span);
    if (list.length === 0) {
      return yield* Effect.fail(
        new ExprEvalError({ message: "mean() cannot operate on an empty list", span }),
      );
    }
    let total = 0;
    for (const item of list) {
      total += yield* expectNumber("mean", item, span);
    }
    return total / list.length;
  });

const intImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("int", args, 1, span);
    const val = args[0]!;
    if (typeof val === "number") {
      if (!Number.isFinite(val)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `Cannot convert ${String(val)} to int`, span }),
        );
      }
      return Math.trunc(val);
    }
    if (typeof val === "boolean") {
      return val ? 1 : 0;
    }
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (!/^[+-]?\d+$/.test(trimmed)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `Cannot convert "${val}" to int`, span }),
        );
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: `Integer out of safe range: "${val}"`, span }),
        );
      }
      return parsed;
    }
    if (isTimestamp(val)) {
      return Math.trunc(val.getTime());
    }
    if (isDuration(val)) {
      return Math.trunc(val.millis);
    }
    return yield* typeError("int", "number, boolean, string, timestamp, or duration", val, span);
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
    } else if (isTimestamp(val)) {
      result = val.toISOString();
    } else if (isDuration(val)) {
      result = `${val.millis}ms`;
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
      const lower = val.trim().toLowerCase();
      if (lower === "true" || lower === "1" || lower === "t") {
        return true;
      }
      if (lower === "false" || lower === "0" || lower === "f") {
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

const timestampImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("timestamp", args, 1, span);
    const val = args[0]!;
    if (typeof val === "string" || typeof val === "number" || isTimestamp(val)) {
      return yield* timestamp(val, span);
    }
    return yield* typeError("timestamp", "string, number, or timestamp", val, span);
  });

const durationImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("duration", args, 1, span);
    const val = args[0]!;
    if (typeof val === "string" || typeof val === "number") {
      return yield* duration(val, span);
    }
    if (isDuration(val)) {
      return val;
    }
    return yield* typeError("duration", "string, number, or duration", val, span);
  });

const nowImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("now", args, 0, span);
    const millis = yield* Clock.currentTimeMillis;
    return new Date(millis);
  });

const timestampGetter =
  (name: string, getter: (date: Date) => number): BuiltinImpl =>
  (args, _limits, span) =>
    Effect.gen(function* () {
      yield* expectExactArity(name, args, 1, span);
      const val = args[0]!;
      if (isTimestamp(val)) {
        return getter(val);
      }
      return yield* typeError(name, "timestamp", val, span);
    });

const getHoursImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("getHours", args, 1, span);
    const val = args[0]!;
    if (isTimestamp(val)) {
      return val.getUTCHours();
    }
    if (isDuration(val)) {
      return Math.trunc(val.millis / 3_600_000);
    }
    return yield* typeError("getHours", "timestamp or duration", val, span);
  });

const getMinutesImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("getMinutes", args, 1, span);
    const val = args[0]!;
    if (isTimestamp(val)) {
      return val.getUTCMinutes();
    }
    if (isDuration(val)) {
      return Math.trunc(val.millis / 60_000);
    }
    return yield* typeError("getMinutes", "timestamp or duration", val, span);
  });

const getSecondsImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("getSeconds", args, 1, span);
    const val = args[0]!;
    if (isTimestamp(val)) {
      return val.getUTCSeconds();
    }
    if (isDuration(val)) {
      return Math.trunc(val.millis / 1_000);
    }
    return yield* typeError("getSeconds", "timestamp or duration", val, span);
  });

const getMillisecondsImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("getMilliseconds", args, 1, span);
    const val = args[0]!;
    if (isTimestamp(val)) {
      return val.getUTCMilliseconds();
    }
    if (isDuration(val)) {
      return Math.trunc(val.millis);
    }
    return yield* typeError("getMilliseconds", "timestamp or duration", val, span);
  });

const BUILTINS: Readonly<Record<string, BuiltinImpl>> = {
  // Collection / string
  size: sizeImpl,
  len: sizeImpl,
  contains: containsImpl,
  startsWith: startsWithImpl,
  endsWith: endsWithImpl,
  matches: matchesImpl,
  lower: lowerImpl,
  lowerAscii: lowerImpl,
  upper: upperImpl,
  upperAscii: upperImpl,
  trim: trimImpl,
  split: splitImpl,
  join: joinImpl,
  replace: replaceImpl,
  indexOf: indexOfImpl,
  slice: sliceImpl,
  keys: keysImpl,
  values: valuesImpl,
  concat: concatImpl,
  reverse: reverseImpl,
  sort: sortImpl,
  unique: uniqueImpl,
  flatten: flattenImpl,
  first: firstImpl,
  last: lastImpl,
  // Math
  abs: absImpl,
  ceil: ceilImpl,
  floor: floorImpl,
  round: roundImpl,
  min: minMaxImpl("min", (cmp) => cmp > 0),
  max: minMaxImpl("max", (cmp) => cmp < 0),
  sum: sumImpl,
  mean: meanImpl,
  // Type conversions & time
  int: intImpl,
  double: doubleImpl,
  float: doubleImpl,
  string: stringImpl,
  bool: boolImpl,
  type: typeImpl,
  timestamp: timestampImpl,
  duration: durationImpl,
  now: nowImpl,
  // Timestamp / Duration methods
  getFullYear: timestampGetter("getFullYear", (d) => d.getUTCFullYear()),
  getMonth: timestampGetter("getMonth", (d) => d.getUTCMonth()),
  getDate: timestampGetter("getDate", (d) => d.getUTCDate()),
  getHours: getHoursImpl,
  getMinutes: getMinutesImpl,
  getSeconds: getSecondsImpl,
  getMilliseconds: getMillisecondsImpl,
};

export const builtinNames: ReadonlySet<string> = new Set(Object.keys(BUILTINS));

export const hasBuiltin = (name: string): boolean => Object.hasOwn(BUILTINS, name);

export const invokeBuiltin = (
  name: string,
  args: ReadonlyArray<ExprValue>,
  limits: ExprLimits,
  span?: SourceSpan,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError> => {
  if (!Object.hasOwn(BUILTINS, name)) {
    return Effect.fail(new ExprEvalError({ message: `Unknown builtin function: ${name}`, span }));
  }
  return BUILTINS[name]!(args, limits, span);
};
