import { Effect } from "effect";
import { ExprEvalError } from "../Diagnostic.js";
import { checkCollectionSize, checkStringLength } from "../Limits.js";
import {
  anyType,
  booleanType,
  formatType,
  listType,
  numberType,
  stringType,
  timestampType,
  type ExprType,
} from "../Type.js";
import {
  compareValues,
  deepEqual,
  isDuration,
  isTimestamp,
  timestamp,
  type ExprValue,
} from "../Value.js";
import {
  arityError,
  coreBuiltins,
  coreBuiltinTypes,
  endsWithImpl,
  expectArityRange,
  expectArray,
  expectExactArity,
  expectNumber,
  expectRecord,
  expectString,
  startsWithImpl,
  typeError,
  type BuiltinImpl,
  type BuiltinRegistry,
  type BuiltinTypeChecker,
  type BuiltinTypeRegistry,
} from "./core.js";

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

const trimPrefixImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("trimPrefix", args, 2, span);
    const str = yield* expectString("trimPrefix", args[0]!, span);
    const prefix = yield* expectString("trimPrefix", args[1]!, span);
    return str.startsWith(prefix) ? str.slice(prefix.length) : str;
  });

const trimSuffixImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("trimSuffix", args, 2, span);
    const str = yield* expectString("trimSuffix", args[0]!, span);
    const suffix = yield* expectString("trimSuffix", args[1]!, span);
    return suffix.length > 0 && str.endsWith(suffix)
      ? str.slice(0, str.length - suffix.length)
      : str;
  });

const splitN = (str: string, sep: string, limit: number): Array<string> => {
  if (limit === 0) {
    return [];
  }
  if (limit < 0) {
    return str.split(sep);
  }
  if (limit === 1) {
    return [str];
  }
  if (sep.length === 0) {
    const chars = [...str];
    if (chars.length <= limit) {
      return chars;
    }
    const head = chars.slice(0, limit - 1);
    head.push(chars.slice(limit - 1).join(""));
    return head;
  }
  const parts: Array<string> = [];
  let pos = 0;
  while (parts.length < limit - 1) {
    const idx = str.indexOf(sep, pos);
    if (idx === -1) {
      break;
    }
    parts.push(str.slice(pos, idx));
    pos = idx + sep.length;
  }
  parts.push(str.slice(pos));
  return parts;
};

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
      parts = splitN(str, sep, limit);
    } else {
      parts = str.split(sep);
    }
    yield* checkCollectionSize(parts.length, limits, span);
    return parts;
  });

const splitAfterImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("splitAfter", args, 2, 3, span);
    const str = yield* expectString("splitAfter", args[0]!, span);
    const sep = yield* expectString("splitAfter", args[1]!, span);
    let limit = -1;
    if (args.length === 3) {
      limit = yield* expectNumber("splitAfter", args[2]!, span);
      if (!Number.isInteger(limit)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "splitAfter() limit must be an integer", span }),
        );
      }
    }
    let parts: Array<string>;
    if (limit === 0) {
      parts = [];
    } else if (limit === 1) {
      parts = [str];
    } else if (sep.length === 0) {
      const chars = [...str];
      if (limit < 0 || chars.length <= limit) {
        parts = chars;
      } else {
        parts = chars.slice(0, limit - 1);
        parts.push(chars.slice(limit - 1).join(""));
      }
    } else {
      parts = [];
      let pos = 0;
      while (limit < 0 || parts.length < limit - 1) {
        const idx = str.indexOf(sep, pos);
        if (idx === -1) {
          break;
        }
        const nextPos = idx + sep.length;
        parts.push(str.slice(pos, nextPos));
        pos = nextPos;
      }
      if (pos < str.length || parts.length === 0) {
        parts.push(str.slice(pos));
      }
    }
    yield* checkCollectionSize(parts.length, limits, span);
    return parts;
  });

const repeatImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("repeat", args, 2, span);
    const str = yield* expectString("repeat", args[0]!, span);
    const count = yield* expectNumber("repeat", args[1]!, span);
    if (!Number.isInteger(count) || count < 0) {
      return yield* Effect.fail(
        new ExprEvalError({ message: "repeat() count must be a non-negative integer", span }),
      );
    }
    yield* checkStringLength(str.length * count, limits, span);
    return str.repeat(count);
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

const lastIndexOfImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("lastIndexOf", args, 2, 3, span);
    const target = args[0]!;
    const search = args[1]!;
    const hasOffset = args.length === 3;
    const offset = hasOffset ? yield* expectNumber("lastIndexOf", args[2]!, span) : undefined;
    if (typeof target === "string") {
      const needle = yield* expectString("lastIndexOf", search, span);
      return offset === undefined ? target.lastIndexOf(needle) : target.lastIndexOf(needle, offset);
    }
    if (Array.isArray(target)) {
      const start =
        offset === undefined ? target.length - 1 : Math.min(target.length - 1, Math.trunc(offset));
      for (let i = start; i >= 0; i--) {
        if (deepEqual(target[i]!, search)) {
          return i;
        }
      }
      return -1;
    }
    return yield* typeError("lastIndexOf", "string or list", target, span);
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
    yield* expectArityRange("sort", args, 1, 2, span);
    const list = yield* expectArray("sort", args[0]!, span);
    let descending = false;
    if (args.length === 2) {
      const order = yield* expectString("sort", args[1]!, span);
      if (order === "desc") {
        descending = true;
      } else if (order !== "asc") {
        return yield* Effect.fail(
          new ExprEvalError({
            message: `sort() order must be "asc" or "desc", got "${order}"`,
            span,
          }),
        );
      }
    }
    if (list.length <= 1) {
      return [...list];
    }
    // Validate all elements are pairwise comparable with the first element
    const head = list[0]!;
    for (let i = 1; i < list.length; i++) {
      yield* compareValues(head, list[i]!, span);
    }
    const copy = [...list];
    const dir = descending ? -1 : 1;
    // Sort using synchronous comparison (already validated)
    copy.sort((a, b) => {
      if (typeof a === "number" && typeof b === "number") return (a - b) * dir;
      if (typeof a === "string" && typeof b === "string") return (a < b ? -1 : a > b ? 1 : 0) * dir;
      if (typeof a === "boolean" && typeof b === "boolean") return (a === b ? 0 : a ? 1 : -1) * dir;
      if (isTimestamp(a) && isTimestamp(b)) return (a.getTime() - b.getTime()) * dir;
      if (isDuration(a) && isDuration(b)) return (a.millis - b.millis) * dir;
      return 0;
    });
    return copy;
  });

const takeImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("take", args, 2, span);
    const list = yield* expectArray("take", args[0]!, span);
    const count = yield* expectNumber("take", args[1]!, span);
    if (!Number.isInteger(count)) {
      return yield* Effect.fail(
        new ExprEvalError({ message: "take() count must be an integer", span }),
      );
    }
    if (count <= 0) {
      return [];
    }
    return list.slice(0, count);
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
    ): Effect.Effect<void, import("../Diagnostic.js").ExprLimitError> =>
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

const medianImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("median", args, 1, span);
    const list = yield* expectArray("median", args[0]!, span);
    if (list.length === 0) {
      return yield* Effect.fail(
        new ExprEvalError({ message: "median() cannot operate on an empty list", span }),
      );
    }
    const nums: Array<number> = [];
    for (const item of list) {
      const n = yield* expectNumber("median", item, span);
      if (Number.isNaN(n)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "median() cannot operate on NaN", span }),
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
  });

const dateImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("date", args, 1, span);
    const val = args[0]!;
    if (typeof val === "string") {
      const trimmed = val.trim();
      // Normalize "YYYY-MM-DD HH:MM:SS" to ISO-8601 UTC if no timezone/T separator
      const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)
        ? trimmed.replace(" ", "T") + (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed) ? "" : "Z")
        : trimmed;
      return yield* timestamp(normalized, span);
    }
    if (isTimestamp(val)) {
      return yield* timestamp(val, span);
    }
    return yield* typeError("date", "string or timestamp", val, span);
  });

export const exprOnlyBuiltins: BuiltinRegistry = {
  hasPrefix: startsWithImpl,
  hasSuffix: endsWithImpl,
  lower: lowerImpl,
  upper: upperImpl,
  trim: trimImpl,
  trimPrefix: trimPrefixImpl,
  trimSuffix: trimSuffixImpl,
  split: splitImpl,
  splitAfter: splitAfterImpl,
  repeat: repeatImpl,
  join: joinImpl,
  replace: replaceImpl,
  indexOf: indexOfImpl,
  lastIndexOf: lastIndexOfImpl,
  slice: sliceImpl,
  keys: keysImpl,
  values: valuesImpl,
  concat: concatImpl,
  reverse: reverseImpl,
  sort: sortImpl,
  take: takeImpl,
  unique: uniqueImpl,
  uniq: uniqueImpl,
  flatten: flattenImpl,
  first: firstImpl,
  last: lastImpl,
  ceil: ceilImpl,
  floor: floorImpl,
  round: roundImpl,
  sum: sumImpl,
  mean: meanImpl,
  median: medianImpl,
  date: dateImpl,
};

export const exprBuiltins: BuiltinRegistry = {
  ...coreBuiltins,
  ...exprOnlyBuiltins,
};

const stringPredicateTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(2)) {
    ctx.checkArg(0, stringType);
    ctx.checkArg(1, stringType);
  }
  return booleanType;
};

const splitTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(2, 3)) {
    ctx.checkArg(0, stringType);
    ctx.checkArg(1, stringType);
    if (ctx.argTypes.length === 3) {
      ctx.checkArg(2, numberType);
    }
  }
  return listType(stringType);
};

const indexOfTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(2)) {
    const target = ctx.widenLiteral(ctx.argTypes[0]!);
    if (target._tag === "String") {
      ctx.checkArg(1, stringType);
    } else if (target._tag !== "Any" && target._tag !== "List") {
      ctx.report(
        `Function "${ctx.callee}" requires a string or list, got ${formatType(target)}`,
        ctx.argSpans[0] ?? ctx.span,
        "string | list",
        formatType(target),
      );
    }
  }
  return numberType;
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

const firstLastTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(1)) {
    const target = ctx.argTypes[0]!;
    ctx.checkArg(0, listType(anyType));
    if (target._tag === "List") {
      return ctx.makeNullable(target.element);
    }
  }
  return anyType;
};

const numericListAggregateTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(1)) {
    ctx.checkArg(0, listType(numberType));
  }
  return numberType;
};

export const exprOnlyBuiltinTypes: BuiltinTypeRegistry = {
  hasPrefix: stringPredicateTypeChecker,
  hasSuffix: stringPredicateTypeChecker,
  lower: { args: [stringType], returnType: stringType },
  upper: { args: [stringType], returnType: stringType },
  trim: (ctx) => {
    if (ctx.requireArity(1, 2)) {
      ctx.checkArg(0, stringType);
      if (ctx.argTypes.length === 2) {
        ctx.checkArg(1, stringType);
      }
    }
    return stringType;
  },
  trimPrefix: { args: [stringType, stringType], returnType: stringType },
  trimSuffix: { args: [stringType, stringType], returnType: stringType },
  repeat: { args: [stringType, numberType], returnType: stringType },
  split: splitTypeChecker,
  splitAfter: splitTypeChecker,
  join: (ctx) => {
    if (ctx.requireArity(1, 2)) {
      ctx.checkArg(0, listType(anyType));
      if (ctx.argTypes.length === 2) {
        ctx.checkArg(1, stringType);
      }
    }
    return stringType;
  },
  replace: (ctx) => {
    if (ctx.requireArity(3, 4)) {
      ctx.checkArg(0, stringType);
      ctx.checkArg(1, stringType);
      ctx.checkArg(2, stringType);
      if (ctx.argTypes.length === 4) {
        ctx.checkArg(3, numberType);
      }
    }
    return stringType;
  },
  indexOf: indexOfTypeChecker,
  lastIndexOf: indexOfTypeChecker,
  slice: (ctx) => {
    if (ctx.requireArity(2, 3)) {
      const target = ctx.widenLiteral(ctx.argTypes[0]!);
      ctx.checkArg(1, numberType);
      if (ctx.argTypes.length === 3) {
        ctx.checkArg(2, numberType);
      }
      if (target._tag === "String") {
        return stringType;
      }
      if (target._tag === "List") {
        return target;
      }
      if (target._tag !== "Any") {
        ctx.report(
          `Function "slice" requires a string or list, got ${formatType(target)}`,
          ctx.argSpans[0] ?? ctx.span,
          "string | list",
          formatType(target),
        );
      }
    }
    return anyType;
  },
  keys: (ctx) => {
    if (ctx.requireArity(1)) {
      const target = ctx.argTypes[0]!;
      if (target._tag === "Map") {
        return listType(target.key);
      }
      if (target._tag === "Record") {
        return listType(stringType);
      }
      if (target._tag !== "Any") {
        ctx.report(
          `Function "keys" requires a map or record, got ${formatType(target)}`,
          ctx.argSpans[0] ?? ctx.span,
          "map | record",
          formatType(target),
        );
      }
    }
    return listType(stringType);
  },
  values: (ctx) => {
    if (ctx.requireArity(1)) {
      const target = ctx.argTypes[0]!;
      if (target._tag === "Map") {
        return listType(target.value);
      }
      if (target._tag === "Record") {
        const vals = Object.values(target.fields);
        return listType(vals.length === 0 ? anyType : ctx.makeUnion(vals));
      }
      if (target._tag !== "Any") {
        ctx.report(
          `Function "values" requires a map or record, got ${formatType(target)}`,
          ctx.argSpans[0] ?? ctx.span,
          "map | record",
          formatType(target),
        );
      }
    }
    return listType(anyType);
  },
  concat: (ctx) => {
    if (ctx.argTypes.length < 2) {
      ctx.report(
        `Function "concat" expects at least 2 argument(s), got ${ctx.argTypes.length}`,
        ctx.span,
        ">= 2",
        String(ctx.argTypes.length),
      );
      return listType(anyType);
    }
    let combinedElement: ExprType | undefined;
    let allLists = true;
    for (let i = 0; i < ctx.argTypes.length; i++) {
      ctx.checkArg(i, listType(anyType));
      const arg = ctx.argTypes[i]!;
      if (arg._tag === "List") {
        combinedElement =
          combinedElement === undefined
            ? arg.element
            : ctx.combineTypes(combinedElement, arg.element);
      } else {
        allLists = false;
      }
    }
    return listType(allLists && combinedElement !== undefined ? combinedElement : anyType);
  },
  count: { args: [listType(anyType)], returnType: numberType },
  reverse: preserveListTypeChecker,
  unique: preserveListTypeChecker,
  uniq: preserveListTypeChecker,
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
  first: firstLastTypeChecker,
  last: firstLastTypeChecker,
  ceil: { args: [numberType], returnType: numberType },
  floor: { args: [numberType], returnType: numberType },
  round: { args: [numberType], returnType: numberType },
  sum: numericListAggregateTypeChecker,
  mean: numericListAggregateTypeChecker,
  median: numericListAggregateTypeChecker,
  date: (ctx) => {
    if (ctx.requireArity(1, 2)) {
      ctx.checkArg(0, stringType);
      if (ctx.argTypes.length === 2) {
        ctx.checkArg(1, stringType);
      }
    }
    return timestampType;
  },
};

export const exprBuiltinTypes: BuiltinTypeRegistry = {
  ...coreBuiltinTypes,
  ...exprOnlyBuiltinTypes,
};
