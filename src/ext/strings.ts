import { Effect, type Layer } from "effect";
import {
  expectArityRange,
  expectExactArity,
  expectNumber,
  expectString,
  type BuiltinTypeRegistry,
  type ExprFunctions,
  type FunctionRegistry,
} from "../builtins/core.js";
import type { ExprTypeSignatures } from "../Check.js";
import { ExprEvalError } from "../Diagnostic.js";
import { composeExtensions, type ExprExtension } from "../Engine.js";
import { checkCollectionSize, checkStringLength, getLimits } from "../Limits.js";
import { listType, numberType, stringType } from "../Type.js";

const enforceStringLength = (length: number): Effect.Effect<void, ExprEvalError> =>
  Effect.gen(function* () {
    const limits = yield* getLimits();
    yield* checkStringLength(length, limits).pipe(
      Effect.mapError((err) => new ExprEvalError({ message: err.message, cause: err })),
    );
  });

const enforceCollectionSize = (size: number): Effect.Effect<void, ExprEvalError> =>
  Effect.gen(function* () {
    const limits = yield* getLimits();
    yield* checkCollectionSize(size, limits).pipe(
      Effect.mapError((err) => new ExprEvalError({ message: err.message, cause: err })),
    );
  });

export const stringsFunctions: FunctionRegistry = {
  charAt: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("charAt", args, 2);
      const str = yield* expectString("charAt", args[0]!);
      const idx = yield* expectNumber("charAt", args[1]!);
      if (!Number.isInteger(idx)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "charAt() index must be an integer" }),
        );
      }
      const chars = [...str];
      if (idx < 0 || idx > chars.length) {
        return yield* Effect.fail(
          new ExprEvalError({
            message: `charAt() index out of range: ${idx} for length ${chars.length}`,
          }),
        );
      }
      return idx === chars.length ? "" : chars[idx]!;
    }),

  lowerAscii: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("lowerAscii", args, 1);
      const str = yield* expectString("lowerAscii", args[0]!);
      return str.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
    }),

  upperAscii: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("upperAscii", args, 1);
      const str = yield* expectString("upperAscii", args[0]!);
      return str.replace(/[a-z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 32));
    }),

  substring: (...args) =>
    Effect.gen(function* () {
      yield* expectArityRange("substring", args, 2, 3);
      const str = yield* expectString("substring", args[0]!);
      const start = yield* expectNumber("substring", args[1]!);
      if (!Number.isInteger(start)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "substring() start index must be an integer" }),
        );
      }
      const chars = [...str];
      if (start < 0 || start > chars.length) {
        return yield* Effect.fail(
          new ExprEvalError({
            message: `substring() start index out of range: ${start} for length ${chars.length}`,
          }),
        );
      }
      if (args.length === 2) {
        return chars.slice(start).join("");
      }
      const end = yield* expectNumber("substring", args[2]!);
      if (!Number.isInteger(end)) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "substring() end index must be an integer" }),
        );
      }
      if (end < start || end > chars.length) {
        return yield* Effect.fail(
          new ExprEvalError({
            message: `substring() end index out of range: ${end} for start ${start} and length ${chars.length}`,
          }),
        );
      }
      return chars.slice(start, end).join("");
    }),

  trimPrefix: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("trimPrefix", args, 2);
      const str = yield* expectString("trimPrefix", args[0]!);
      const prefix = yield* expectString("trimPrefix", args[1]!);
      return str.startsWith(prefix) ? str.slice(prefix.length) : str;
    }),

  trimSuffix: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("trimSuffix", args, 2);
      const str = yield* expectString("trimSuffix", args[0]!);
      const suffix = yield* expectString("trimSuffix", args[1]!);
      return suffix.length > 0 && str.endsWith(suffix)
        ? str.slice(0, str.length - suffix.length)
        : str;
    }),

  splitAfter: (...args) =>
    Effect.gen(function* () {
      yield* expectArityRange("splitAfter", args, 2, 3);
      const str = yield* expectString("splitAfter", args[0]!);
      const sep = yield* expectString("splitAfter", args[1]!);
      let limit = -1;
      if (args.length === 3) {
        limit = yield* expectNumber("splitAfter", args[2]!);
        if (!Number.isInteger(limit)) {
          return yield* Effect.fail(
            new ExprEvalError({ message: "splitAfter() limit must be an integer" }),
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
      yield* enforceCollectionSize(parts.length);
      return parts;
    }),

  repeat: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("repeat", args, 2);
      const str = yield* expectString("repeat", args[0]!);
      const count = yield* expectNumber("repeat", args[1]!);
      if (!Number.isInteger(count) || count < 0) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "repeat() count must be a non-negative integer" }),
        );
      }
      yield* enforceStringLength(str.length * count);
      return str.repeat(count);
    }),

  lastIndexOf: (...args) =>
    Effect.gen(function* () {
      yield* expectArityRange("lastIndexOf", args, 2, 3);
      const str = yield* expectString("lastIndexOf", args[0]!);
      const sub = yield* expectString("lastIndexOf", args[1]!);
      if (args.length === 3) {
        const offset = yield* expectNumber("lastIndexOf", args[2]!);
        return str.lastIndexOf(sub, offset);
      }
      return str.lastIndexOf(sub);
    }),

  reverseString: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("reverseString", args, 1);
      const str = yield* expectString("reverseString", args[0]!);
      return [...str].reverse().join("");
    }),
};

export const stringsTypes: BuiltinTypeRegistry = {
  charAt: { args: [stringType, numberType], returnType: stringType },
  lowerAscii: { args: [stringType], returnType: stringType },
  upperAscii: { args: [stringType], returnType: stringType },
  substring: (ctx) => {
    if (ctx.requireArity(2, 3)) {
      ctx.checkArg(0, stringType);
      ctx.checkArg(1, numberType);
      if (ctx.argTypes.length === 3) {
        ctx.checkArg(2, numberType);
      }
    }
    return stringType;
  },
  trimPrefix: { args: [stringType, stringType], returnType: stringType },
  trimSuffix: { args: [stringType, stringType], returnType: stringType },
  splitAfter: (ctx) => {
    if (ctx.requireArity(2, 3)) {
      ctx.checkArg(0, stringType);
      ctx.checkArg(1, stringType);
      if (ctx.argTypes.length === 3) {
        ctx.checkArg(2, numberType);
      }
    }
    return listType(stringType);
  },
  repeat: { args: [stringType, numberType], returnType: stringType },
  lastIndexOf: (ctx) => {
    if (ctx.requireArity(2, 3)) {
      ctx.checkArg(0, stringType);
      ctx.checkArg(1, stringType);
      if (ctx.argTypes.length === 3) {
        ctx.checkArg(2, numberType);
      }
    }
    return numberType;
  },
  reverseString: { args: [stringType], returnType: stringType },
};

export const StringsExtension: ExprExtension = {
  name: "strings",
  functions: stringsFunctions,
  types: stringsTypes,
};

export const StringsExt: Layer.Layer<ExprFunctions | ExprTypeSignatures> =
  composeExtensions(StringsExtension);
