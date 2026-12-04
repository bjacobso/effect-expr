import { Effect, Result, type Layer } from "effect";
import { Base64 } from "effect/encoding";
import {
  expectExactArity,
  expectString,
  type BuiltinTypeRegistry,
  type ExprFunctions,
  type FunctionRegistry,
} from "../builtins/core.js";
import type { ExprTypeSignatures } from "../Check.js";
import { ExprEvalError } from "../Diagnostic.js";
import { composeExtensions, type ExprExtension } from "../Engine.js";
import { checkStringLength, getLimits } from "../Limits.js";
import { anyType, stringType } from "../Type.js";
import { toExprValue } from "../Value.js";

const enforceStringLength = (length: number): Effect.Effect<void, ExprEvalError> =>
  Effect.gen(function* () {
    const limits = yield* getLimits();
    yield* checkStringLength(length, limits).pipe(
      Effect.mapError((err) => new ExprEvalError({ message: err.message, cause: err })),
    );
  });

export const encodersFunctions: FunctionRegistry = {
  toBase64: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("toBase64", args, 1);
      const str = yield* expectString("toBase64", args[0]!);
      yield* enforceStringLength(str.length);
      const encoded = Base64.encode(str);
      yield* enforceStringLength(encoded.length);
      return encoded;
    }),

  fromBase64: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("fromBase64", args, 1);
      const str = yield* expectString("fromBase64", args[0]!);
      yield* enforceStringLength(str.length);
      const decoded = Base64.decodeString(str);
      if (Result.isFailure(decoded)) {
        return yield* Effect.fail(
          new ExprEvalError({
            message: `fromBase64() invalid base64 input: ${decoded.failure.message}`,
            cause: decoded.failure,
          }),
        );
      }
      yield* enforceStringLength(decoded.success.length);
      return decoded.success;
    }),

  toJSON: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("toJSON", args, 1);
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(args[0]);
      } catch (cause) {
        return yield* Effect.fail(
          new ExprEvalError({
            message: "toJSON() failed to serialize value",
            cause,
          }),
        );
      }
      if (serialized === undefined) {
        return yield* Effect.fail(
          new ExprEvalError({ message: "toJSON() value cannot be serialized to JSON" }),
        );
      }
      yield* enforceStringLength(serialized.length);
      return serialized;
    }),

  fromJSON: (...args) =>
    Effect.gen(function* () {
      yield* expectExactArity("fromJSON", args, 1);
      const str = yield* expectString("fromJSON", args[0]!);
      yield* enforceStringLength(str.length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(str);
      } catch (cause) {
        return yield* Effect.fail(
          new ExprEvalError({
            message: `fromJSON() invalid JSON input`,
            cause,
          }),
        );
      }
      return yield* toExprValue(parsed);
    }),
};

export const encodersTypes: BuiltinTypeRegistry = {
  toBase64: { args: [stringType], returnType: stringType },
  fromBase64: { args: [stringType], returnType: stringType },
  toJSON: { args: [anyType], returnType: stringType },
  fromJSON: { args: [stringType], returnType: anyType },
};

export const EncodersExtension: ExprExtension = {
  name: "encoders",
  functions: encodersFunctions,
  types: encodersTypes,
};

export const EncodersExt: Layer.Layer<ExprFunctions | ExprTypeSignatures> =
  composeExtensions(EncodersExtension);
