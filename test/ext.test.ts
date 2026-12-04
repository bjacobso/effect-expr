import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { celBuiltins, celBuiltinTypes } from "../src/builtins/cel.js";
import { ExprEvalError } from "../src/Diagnostic.js";
import * as Engine from "../src/Engine.js";
import {
  CollectionsExt,
  CollectionsExtension,
  collectionsFunctions,
  collectionsTypes,
} from "../src/ext/collections.js";
import {
  EncodersExt,
  EncodersExtension,
  encodersFunctions,
  encodersTypes,
} from "../src/ext/encoders.js";
import { MathExt, MathExtension, mathFunctions, mathTypes } from "../src/ext/math.js";
import {
  StringsExt,
  StringsExtension,
  stringsFunctions,
  stringsTypes,
} from "../src/ext/strings.js";
import { withLimits } from "../src/Limits.js";
import { Type, type TypeEnv } from "../src/Type.js";

const celTestDialect: Engine.ExprDialectConfig = {
  dialect: "cel",
  builtins: celBuiltins,
  builtinTypes: celBuiltinTypes,
};

const runWithLayer = <A, E>(
  effect: Effect.Effect<A, E, Engine.ExprDialect>,
  layer: Layer.Layer<Engine.ExprDialect | any>,
) => Effect.runPromise(effect.pipe(Effect.provide(layer)));

const evalWith = (
  source: string,
  layer: Layer.Layer<Engine.ExprDialect | any>,
  context?: Readonly<Record<string, unknown>>,
) => runWithLayer(Engine.evaluate(source, context), layer);

const evalFailWith = (
  source: string,
  layer: Layer.Layer<Engine.ExprDialect | any>,
  context?: Readonly<Record<string, unknown>>,
) => Effect.runPromise(Effect.flip(Engine.evaluate(source, context).pipe(Effect.provide(layer))));

const checkWith = (source: string, env: TypeEnv, layer: Layer.Layer<Engine.ExprDialect | any>) =>
  runWithLayer(Engine.check(source, env), layer);

describe("StringsExtension", () => {
  const layer = Layer.merge(Engine.ExprDialect.layer(celTestDialect), StringsExt);

  it("evaluates charAt, lowerAscii, upperAscii, reverseString", async () => {
    expect(await evalWith(`charAt("hello", 1)`, layer)).toBe("e");
    expect(await evalWith(`"hello".charAt(5)`, layer)).toBe("");
    expect(await evalWith(`charAt("a🚀b", 1)`, layer)).toBe("🚀");

    expect(await evalWith(`lowerAscii("HeLLo 123 É")`, layer)).toBe("hello 123 É");
    expect(await evalWith(`"HeLLo".lowerAscii()`, layer)).toBe("hello");
    expect(await evalWith(`upperAscii("HeLLo 123 é")`, layer)).toBe("HELLO 123 é");
    expect(await evalWith(`"heLLo".upperAscii()`, layer)).toBe("HELLO");

    expect(await evalWith(`reverseString("abc")`, layer)).toBe("cba");
    expect(await evalWith(`reverseString("a🚀b")`, layer)).toBe("b🚀a");
  });

  it("evaluates substring, trimPrefix, trimSuffix, splitAfter, repeat, lastIndexOf", async () => {
    expect(await evalWith(`substring("hello world", 6)`, layer)).toBe("world");
    expect(await evalWith(`substring("hello world", 0, 5)`, layer)).toBe("hello");
    expect(await evalWith(`"a🚀bc".substring(1, 3)`, layer)).toBe("🚀b");

    expect(await evalWith(`trimPrefix("foobar", "foo")`, layer)).toBe("bar");
    expect(await evalWith(`trimPrefix("foobar", "baz")`, layer)).toBe("foobar");

    expect(await evalWith(`trimSuffix("foobar", "bar")`, layer)).toBe("foo");
    expect(await evalWith(`trimSuffix("foobar", "")`, layer)).toBe("foobar");
    expect(await evalWith(`trimSuffix("foobar", "baz")`, layer)).toBe("foobar");

    expect(await evalWith(`splitAfter("a,b,c", ",")`, layer)).toEqual(["a,", "b,", "c"]);
    expect(await evalWith(`splitAfter("a,b,c", ",", 2)`, layer)).toEqual(["a,", "b,c"]);
    expect(await evalWith(`splitAfter("a,b,c", ",", 0)`, layer)).toEqual([]);
    expect(await evalWith(`splitAfter("a,b,c", ",", 1)`, layer)).toEqual(["a,b,c"]);
    expect(await evalWith(`splitAfter("abc", "", 2)`, layer)).toEqual(["a", "bc"]);

    expect(await evalWith(`repeat("ab", 3)`, layer)).toBe("ababab");
    expect(await evalWith(`repeat("ab", 0)`, layer)).toBe("");

    expect(await evalWith(`lastIndexOf("ababa", "ba")`, layer)).toBe(3);
    expect(await evalWith(`lastIndexOf("ababa", "ba", 2)`, layer)).toBe(1);
    expect(await evalWith(`lastIndexOf("ababa", "z")`, layer)).toBe(-1);
  });

  it("enforces runtime errors and ExprLimits on string functions", async () => {
    const outOfRange = await evalFailWith(`charAt("hi", 5)`, layer);
    expect(outOfRange).toBeInstanceOf(ExprEvalError);

    const negSub = await evalFailWith(`substring("hi", -1)`, layer);
    expect(negSub).toBeInstanceOf(ExprEvalError);

    const badEnd = await evalFailWith(`substring("hello", 3, 2)`, layer);
    expect(badEnd).toBeInstanceOf(ExprEvalError);

    const negRepeat = await evalFailWith(`repeat("a", -1)`, layer);
    expect(negRepeat).toBeInstanceOf(ExprEvalError);

    const limitErr = await Effect.runPromise(
      Effect.flip(
        Engine.evaluate(`repeat("abcd", 4)`).pipe(
          withLimits({ maxStringLength: 10 }),
          Effect.provide(layer),
        ),
      ),
    );
    expect(limitErr).toBeInstanceOf(ExprEvalError);
    expect(limitErr.message).toContain("maxStringLength");

    const collLimitErr = await Effect.runPromise(
      Effect.flip(
        Engine.evaluate(`splitAfter("a,b,c,d,e", ",")`).pipe(
          withLimits({ maxCollectionSize: 3 }),
          Effect.provide(layer),
        ),
      ),
    );
    expect(collLimitErr).toBeInstanceOf(ExprEvalError);
    expect(collLimitErr.message).toContain("maxCollectionSize");
  });

  it("statically typechecks all string extension functions", async () => {
    const env: TypeEnv = { s: Type.string, n: Type.number };
    expect((await checkWith(`charAt(s, n)`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`lowerAscii(s)`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`upperAscii(s)`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`substring(s, 0, n)`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`trimPrefix(s, "pre")`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`trimSuffix(s, "suf")`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`splitAfter(s, ",", 2)`, env, layer)).type).toEqual(
      Type.list(Type.string),
    );
    expect((await checkWith(`repeat(s, n)`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`lastIndexOf(s, "a")`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`reverseString(s)`, env, layer)).type).toEqual(Type.string);

    const badArg = await checkWith(`repeat(123, 2)`, env, layer);
    expect(badArg.passed).toBe(false);

    const badArity = await checkWith(`substring(s)`, env, layer);
    expect(badArity.passed).toBe(false);
  });
});

describe("MathExtension", () => {
  const layer = Layer.merge(Engine.ExprDialect.layer(celTestDialect), MathExt);

  it("evaluates greatest, least, trunc, sign, isInf, isNaN, isFinite", async () => {
    expect(await evalWith(`greatest(1, 9, 3, -4)`, layer)).toBe(9);
    expect(await evalWith(`greatest([1, 9, 3])`, layer)).toBe(9);
    expect(await evalWith(`least(1, 9, 3, -4)`, layer)).toBe(-4);
    expect(await evalWith(`least([1, 9, 3])`, layer)).toBe(1);

    expect(await evalWith(`trunc(3.9)`, layer)).toBe(3);
    expect(await evalWith(`trunc(-3.9)`, layer)).toBe(-3);

    expect(await evalWith(`sign(-42)`, layer)).toBe(-1);
    expect(await evalWith(`sign(0)`, layer)).toBe(0);
    expect(await evalWith(`sign(42)`, layer)).toBe(1);

    expect(await evalWith(`isInf(inf)`, layer, { inf: Number.POSITIVE_INFINITY })).toBe(true);
    expect(await evalWith(`isInf(ninf)`, layer, { ninf: Number.NEGATIVE_INFINITY })).toBe(true);
    expect(await evalWith(`isInf(42)`, layer)).toBe(false);
    expect(await evalWith(`isInf(nan)`, layer, { nan: Number.NaN })).toBe(false);

    expect(await evalWith(`isNaN(nan)`, layer, { nan: Number.NaN })).toBe(true);
    expect(await evalWith(`isNaN(42)`, layer)).toBe(false);
    expect(await evalWith(`isNaN(inf)`, layer, { inf: Number.POSITIVE_INFINITY })).toBe(false);

    expect(await evalWith(`isFinite(42)`, layer)).toBe(true);
    expect(await evalWith(`isFinite(inf)`, layer, { inf: Number.POSITIVE_INFINITY })).toBe(false);
    expect(await evalWith(`isFinite(nan)`, layer, { nan: Number.NaN })).toBe(false);
  });

  it("evaluates bitwise operations", async () => {
    expect(await evalWith(`bitand(6, 3)`, layer)).toBe(2);
    expect(await evalWith(`bitor(6, 3)`, layer)).toBe(7);
    expect(await evalWith(`bitxor(6, 3)`, layer)).toBe(5);
    expect(await evalWith(`bitnot(0)`, layer)).toBe(-1);
    expect(await evalWith(`bitnot(5)`, layer)).toBe(-6);

    expect(await evalWith(`bitshl(1, 4)`, layer)).toBe(16);
    expect(await evalWith(`bitshl(1, 32)`, layer)).toBe(0);

    expect(await evalWith(`bitshr(-8, 1)`, layer)).toBe(-4);
    expect(await evalWith(`bitshr(-8, 32)`, layer)).toBe(-1);
    expect(await evalWith(`bitshr(8, 32)`, layer)).toBe(0);

    expect(await evalWith(`bitushr(8, 2)`, layer)).toBe(2);
    expect(await evalWith(`bitushr(-1, 1)`, layer)).toBe(2147483647);
    expect(await evalWith(`bitushr(8, 32)`, layer)).toBe(0);
  });

  it("rejects invalid math inputs at runtime", async () => {
    expect(await evalFailWith(`greatest()`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`least([])`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`greatest(1, nan)`, layer, { nan: Number.NaN })).toBeInstanceOf(
      ExprEvalError,
    );
    expect(await evalFailWith(`bitand(1.5, 2)`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`bitshl(1, -1)`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`bitshr(1, -1)`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`bitushr(1, -1)`, layer)).toBeInstanceOf(ExprEvalError);
  });

  it("statically typechecks all math extension functions", async () => {
    const env: TypeEnv = { x: Type.number, y: Type.number, xs: Type.list(Type.number) };
    expect((await checkWith(`greatest(x, y, 10)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`least(xs)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`trunc(x)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`sign(x)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`isInf(x)`, env, layer)).type).toEqual(Type.boolean);
    expect((await checkWith(`isNaN(x)`, env, layer)).type).toEqual(Type.boolean);
    expect((await checkWith(`isFinite(x)`, env, layer)).type).toEqual(Type.boolean);
    expect((await checkWith(`bitand(x, y)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`bitor(x, y)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`bitxor(x, y)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`bitnot(x)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`bitshl(x, y)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`bitshr(x, y)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`bitushr(x, y)`, env, layer)).type).toEqual(Type.number);

    const badList = await checkWith(`greatest(["a", "b"])`, env, layer);
    expect(badList.passed).toBe(false);

    const badBit = await checkWith(`bitand("a", 1)`, env, layer);
    expect(badBit.passed).toBe(false);
  });
});

describe("EncodersExtension", () => {
  const layer = Layer.merge(Engine.ExprDialect.layer(celTestDialect), EncodersExt);

  it("encodes and decodes base64 (ASCII and UTF-8)", async () => {
    expect(await evalWith(`toBase64("hello")`, layer)).toBe("aGVsbG8=");
    expect(await evalWith(`fromBase64("aGVsbG8=")`, layer)).toBe("hello");
    expect(await evalWith(`fromBase64(toBase64("hello 🚀 世界"))`, layer)).toBe("hello 🚀 世界");
    expect(await evalWith(`toBase64("")`, layer)).toBe("");
    expect(await evalWith(`fromBase64("")`, layer)).toBe("");
  });

  it("encodes and decodes JSON safely", async () => {
    expect(await evalWith(`toJSON({"a": 1, "b": [true, null]})`, layer)).toBe(
      `{"a":1,"b":[true,null]}`,
    );
    expect(await evalWith(`fromJSON('{"a": 1, "b": [true, "hi"]}')`, layer)).toEqual({
      a: 1,
      b: [true, "hi"],
    });
    expect(await evalWith(`fromJSON(toJSON([1, 2, 3]))`, layer)).toEqual([1, 2, 3]);
    // Blocked prototype properties are stripped by toExprValue
    const parsedProto = await evalWith(
      `fromJSON('{"__proto__": {"polluted": true}, "ok": 1}')`,
      layer,
    );
    expect(parsedProto).toEqual({ ok: 1 });
    expect(Object.hasOwn(parsedProto as Record<string, unknown>, "__proto__")).toBe(false);
  });

  it("returns ExprEvalError on invalid base64, invalid JSON, or maxStringLength overflow", async () => {
    const badB64 = await evalFailWith(`fromBase64("not!valid!base64")`, layer);
    expect(badB64).toBeInstanceOf(ExprEvalError);

    const badJson = await evalFailWith(`fromJSON("{invalid")`, layer);
    expect(badJson).toBeInstanceOf(ExprEvalError);

    const b64Limit = await Effect.runPromise(
      Effect.flip(
        Engine.evaluate(`toBase64("abcdefgh")`).pipe(
          withLimits({ maxStringLength: 10 }),
          Effect.provide(layer),
        ),
      ),
    );
    expect(b64Limit).toBeInstanceOf(ExprEvalError);
    expect(b64Limit.message).toContain("maxStringLength");

    const jsonLimit = await Effect.runPromise(
      Effect.flip(
        Engine.evaluate(`toJSON([1, 2, 3, 4, 5])`).pipe(
          withLimits({ maxStringLength: 8 }),
          Effect.provide(layer),
        ),
      ),
    );
    expect(jsonLimit).toBeInstanceOf(ExprEvalError);
    expect(jsonLimit.message).toContain("maxStringLength");
  });

  it("statically typechecks all encoder extension functions", async () => {
    const env: TypeEnv = { s: Type.string, v: Type.number };
    expect((await checkWith(`toBase64(s)`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`fromBase64(s)`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`toJSON(v)`, env, layer)).type).toEqual(Type.string);
    expect((await checkWith(`fromJSON(s)`, env, layer)).type).toEqual(Type.any);

    const badB64Arg = await checkWith(`toBase64(123)`, env, layer);
    expect(badB64Arg.passed).toBe(false);

    const badJsonArg = await checkWith(`fromJSON(123)`, env, layer);
    expect(badJsonArg.passed).toBe(false);
  });
});

describe("CollectionsExtension", () => {
  const layer = Layer.merge(Engine.ExprDialect.layer(celTestDialect), CollectionsExt);

  it("evaluates distinct, uniq, slice, flatten, take, reverse, sort, zip", async () => {
    expect(await evalWith(`distinct([1, 2, 1, 3, 2])`, layer)).toEqual([1, 2, 3]);
    expect(await evalWith(`distinct([{"a": 1}, {"a": 1}, {"a": 2}])`, layer)).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
    expect(await evalWith(`uniq([3, 3, 1, 2, 1])`, layer)).toEqual([3, 1, 2]);

    expect(await evalWith(`slice([10, 20, 30, 40], 1, 3)`, layer)).toEqual([20, 30]);
    expect(await evalWith(`slice([10, 20, 30, 40], 2)`, layer)).toEqual([30, 40]);

    expect(await evalWith(`flatten([[1, 2], [3, [4]]])`, layer)).toEqual([1, 2, 3, [4]]);
    expect(await evalWith(`flatten([[1, 2], [3, [4]]], 2)`, layer)).toEqual([1, 2, 3, 4]);
    expect(await evalWith(`flatten([[1, 2], [3]], 0)`, layer)).toEqual([[1, 2], [3]]);

    expect(await evalWith(`take([1, 2, 3, 4], 2)`, layer)).toEqual([1, 2]);
    expect(await evalWith(`take([1, 2, 3], 0)`, layer)).toEqual([]);
    expect(await evalWith(`take([1, 2, 3], -5)`, layer)).toEqual([]);

    expect(await evalWith(`reverse([1, 2, 3])`, layer)).toEqual([3, 2, 1]);

    expect(await evalWith(`sort([3, 1, 2])`, layer)).toEqual([1, 2, 3]);
    expect(await evalWith(`sort([3, 1, 2], "desc")`, layer)).toEqual([3, 2, 1]);
    expect(await evalWith(`sort(["b", "a", "c"], "asc")`, layer)).toEqual(["a", "b", "c"]);

    expect(await evalWith(`zip([1, 2, 3], ["a", "b"])`, layer)).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(await evalWith(`zip([], [1, 2])`, layer)).toEqual([]);
  });

  it("evaluates median and mean", async () => {
    expect(await evalWith(`median([5, 1, 9])`, layer)).toBe(5);
    expect(await evalWith(`median([1, 2, 3, 4])`, layer)).toBe(2.5);
    expect(await evalWith(`mean([2, 4, 6, 8])`, layer)).toBe(5);
  });

  it("enforces runtime errors and ExprLimits on collection functions", async () => {
    expect(await evalFailWith(`median([])`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`mean([])`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`median([1, nan])`, layer, { nan: Number.NaN })).toBeInstanceOf(
      ExprEvalError,
    );
    expect(await evalFailWith(`sort([1, 2], "sideways")`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`sort([1, "a"])`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`take([1, 2], 1.5)`, layer)).toBeInstanceOf(ExprEvalError);
    expect(await evalFailWith(`flatten([[1]], -1)`, layer)).toBeInstanceOf(ExprEvalError);

    const flattenLimit = await Effect.runPromise(
      Effect.flip(
        Engine.evaluate(`flatten([[1, 2], [3, 4]])`).pipe(
          withLimits({ maxCollectionSize: 3 }),
          Effect.provide(layer),
        ),
      ),
    );
    expect(flattenLimit).toBeInstanceOf(ExprEvalError);
    expect(flattenLimit.message).toContain("maxCollectionSize");

    const zipLimit = await Effect.runPromise(
      Effect.flip(
        Engine.evaluate(`zip(a, b)`, { a: [1, 2, 3, 4], b: [5, 6, 7, 8] }).pipe(
          withLimits({ maxCollectionSize: 2 }),
          Effect.provide(layer),
        ),
      ),
    );
    expect(zipLimit).toBeInstanceOf(ExprEvalError);
    expect(zipLimit.message).toContain("maxCollectionSize");
  });

  it("statically typechecks all collection extension functions", async () => {
    const env: TypeEnv = {
      nums: Type.list(Type.number),
      strs: Type.list(Type.string),
      nested: Type.list(Type.list(Type.number)),
    };
    expect((await checkWith(`distinct(nums)`, env, layer)).type).toEqual(Type.list(Type.number));
    expect((await checkWith(`uniq(strs)`, env, layer)).type).toEqual(Type.list(Type.string));
    expect((await checkWith(`slice(nums, 0, 2)`, env, layer)).type).toEqual(Type.list(Type.number));
    expect((await checkWith(`flatten(nested)`, env, layer)).type).toEqual(Type.list(Type.number));
    expect((await checkWith(`take(strs, 2)`, env, layer)).type).toEqual(Type.list(Type.string));
    expect((await checkWith(`median(nums)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`mean(nums)`, env, layer)).type).toEqual(Type.number);
    expect((await checkWith(`reverse(strs)`, env, layer)).type).toEqual(Type.list(Type.string));
    expect((await checkWith(`sort(nums, "desc")`, env, layer)).type).toEqual(
      Type.list(Type.number),
    );
    expect((await checkWith(`zip(nums, strs)`, env, layer)).type).toEqual(
      Type.list(Type.list(Type.union([Type.number, Type.string]))),
    );

    const badMean = await checkWith(`mean(strs)`, env, layer);
    expect(badMean.passed).toBe(false);

    const badSortDir = await checkWith(`sort(nums, 123)`, env, layer);
    expect(badSortDir.passed).toBe(false);
  });
});

describe("Extension composition", () => {
  const allExtensions = [
    StringsExtension,
    MathExtension,
    EncodersExtension,
    CollectionsExtension,
  ] as const;

  it("has zero function or type key collisions across all 4 extension packs", () => {
    const fnKeys = [
      ...Object.keys(stringsFunctions),
      ...Object.keys(mathFunctions),
      ...Object.keys(encodersFunctions),
      ...Object.keys(collectionsFunctions),
    ];
    expect(new Set(fnKeys).size).toBe(fnKeys.length);

    const typeKeys = [
      ...Object.keys(stringsTypes),
      ...Object.keys(mathTypes),
      ...Object.keys(encodersTypes),
      ...Object.keys(collectionsTypes),
    ];
    expect(new Set(typeKeys).size).toBe(typeKeys.length);
    expect(new Set(fnKeys)).toEqual(new Set(typeKeys));
  });

  it("composes all 4 extensions via extendDialect and composeExtensions for runtime and static check", async () => {
    const extendedLayer = Engine.extendDialect(celTestDialect, ...allExtensions);
    const composedLayer = Layer.merge(
      Engine.ExprDialect.layer(celTestDialect),
      Engine.composeExtensions(...allExtensions),
    );

    const expr = `fromBase64(toBase64(upperAscii(trimPrefix("prefix_hello", "prefix_"))))`;
    expect(await evalWith(expr, extendedLayer)).toBe("HELLO");
    expect(await evalWith(expr, composedLayer)).toBe("HELLO");

    const combinedExpr = `greatest(sort(distinct([3, 1, 3, 2]))) + bitand(6, 3)`;
    expect(await evalWith(combinedExpr, extendedLayer)).toBe(5);

    const checkResult = await checkWith(
      `toJSON(zip(take(sort(distinct(nums), "desc"), 2), splitAfter(lowerAscii(label), "-")))`,
      { nums: Type.list(Type.number), label: Type.string },
      extendedLayer,
    );
    expect(checkResult.passed).toBe(true);
    expect(checkResult.type).toEqual(Type.string);
  });
});
