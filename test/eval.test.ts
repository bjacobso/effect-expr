import { Clock, Context, Data, Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { ExprFunctions, type FunctionRegistry } from "../src/Builtins.js";
import { ExprEvalError, ExprLimitError } from "../src/Diagnostic.js";
import { compile, evaluate, evaluateAst, partialEval } from "../src/Eval.js";
import { ExprLimitsService, withLimits } from "../src/Limits.js";
import { parse } from "../src/Parser.js";
import {
  deepEqual,
  duration,
  isDuration,
  isTimestamp,
  timestamp,
  typeOfValue,
} from "../src/Value.js";

const runOk = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const runFail = <A, E>(effect: Effect.Effect<A, E>): Promise<E> =>
  Effect.runPromise(Effect.flip(effect));

describe("Value helpers", () => {
  it("parses Go/CEL duration strings and numbers", async () => {
    expect(await runOk(duration("1h30m"))).toEqual({ _tag: "Duration", millis: 5_400_000 });
    expect(await runOk(duration("500ms"))).toEqual({ _tag: "Duration", millis: 500 });
    expect(await runOk(duration("2s"))).toEqual({ _tag: "Duration", millis: 2_000 });
    expect(await runOk(duration("-1m30s"))).toEqual({ _tag: "Duration", millis: -90_000 });
    expect(await runOk(duration("0"))).toEqual({ _tag: "Duration", millis: 0 });
    expect(await runOk(duration("1.5s"))).toEqual({ _tag: "Duration", millis: 1_500 });
    expect(await runOk(duration(250))).toEqual({ _tag: "Duration", millis: 250 });

    const err = await runFail(duration("not-a-duration"));
    expect(err).toBeInstanceOf(ExprEvalError);
  });

  it("parses timestamps from ISO strings, numbers, and Date", async () => {
    const iso = "2025-06-15T12:30:45.123Z";
    const ts = await runOk(timestamp(iso));
    expect(isTimestamp(ts)).toBe(true);
    expect(ts.toISOString()).toBe(iso);

    const fromMs = await runOk(timestamp(ts.getTime()));
    expect(fromMs.getTime()).toBe(ts.getTime());

    const fromDate = await runOk(timestamp(ts));
    expect(fromDate).not.toBe(ts);
    expect(fromDate.getTime()).toBe(ts.getTime());

    const err = await runFail(timestamp("not-a-date"));
    expect(err).toBeInstanceOf(ExprEvalError);
  });

  it("supports deepEqual, isDuration, isTimestamp, and typeOfValue", async () => {
    const d1 = await runOk(duration("1m"));
    const d2 = await runOk(duration("60s"));
    const t1 = await runOk(timestamp("2025-01-01T00:00:00.000Z"));
    const t2 = await runOk(timestamp("2025-01-01T00:00:00.000Z"));

    expect(isDuration(d1)).toBe(true);
    expect(isDuration(t1)).toBe(false);
    expect(deepEqual(d1, d2)).toBe(true);
    expect(deepEqual(t1, t2)).toBe(true);
    expect(deepEqual([1, { a: [2, 3] }], [1, { a: [2, 3] }])).toBe(true);
    expect(deepEqual([1, { a: [2, 3] }], [1, { a: [2, 4] }])).toBe(false);

    expect(typeOfValue(null)).toBe("null");
    expect(typeOfValue(true)).toBe("boolean");
    expect(typeOfValue(42)).toBe("number");
    expect(typeOfValue("hi")).toBe("string");
    expect(typeOfValue(t1)).toBe("timestamp");
    expect(typeOfValue(d1)).toBe("duration");
    expect(typeOfValue([1, 2])).toBe("list");
    expect(typeOfValue({ a: 1 })).toBe("map");
  });
});

describe("CEL dialect evaluation", () => {
  it("evaluates literals, arithmetic, comparisons, and equality", async () => {
    expect(await runOk(evaluate("1 + 2 * 3"))).toBe(7);
    expect(await runOk(evaluate("(1 + 2) * 3"))).toBe(9);
    expect(await runOk(evaluate("10 / 4"))).toBe(2.5);
    expect(await runOk(evaluate("10 % 3"))).toBe(1);
    expect(await runOk(evaluate("-5 + 2"))).toBe(-3);
    expect(await runOk(evaluate('"hello" + " " + "world"'))).toBe("hello world");
    expect(await runOk(evaluate("[1, 2] + [3, 4]"))).toEqual([1, 2, 3, 4]);
    expect(await runOk(evaluate("[1, 2] == [1, 2]"))).toBe(true);
    expect(await runOk(evaluate('{"a": 1, "b": 2} == {"b": 2, "a": 1}'))).toBe(true);
    expect(await runOk(evaluate("3 < 5 && 5 <= 5 && 5 > 2 && 5 >= 5"))).toBe(true);
  });

  it("enforces strict CEL typing and catches division by zero", async () => {
    const addErr = await runFail(evaluate('1 + "2"', {}, { dialect: "cel" }));
    expect(addErr).toBeInstanceOf(ExprEvalError);

    const boolErr = await runFail(evaluate("!1", {}, { dialect: "cel" }));
    expect(boolErr).toBeInstanceOf(ExprEvalError);

    const divErr = await runFail(evaluate("1 / 0"));
    expect(divErr).toBeInstanceOf(ExprEvalError);

    const modErr = await runFail(evaluate("1 % 0"));
    expect(modErr).toBeInstanceOf(ExprEvalError);
  });

  it("short-circuits &&, ||, and ?:", async () => {
    expect(await runOk(evaluate("false && (1 / 0 == 0)"))).toBe(false);
    expect(await runOk(evaluate("true || (1 / 0 == 0)"))).toBe(true);
    expect(await runOk(evaluate("true ? 42 : (1 / 0)"))).toBe(42);
    expect(await runOk(evaluate("false ? (1 / 0) : 99"))).toBe(99);
  });

  it("evaluates membership and indexing", async () => {
    expect(await runOk(evaluate("2 in [1, 2, 3]"))).toBe(true);
    expect(await runOk(evaluate("4 in [1, 2, 3]"))).toBe(false);
    expect(await runOk(evaluate('"a" in {"a": 1, "b": 2}'))).toBe(true);
    expect(await runOk(evaluate("items[1]", { items: ["x", "y", "z"] }))).toBe("y");
    expect(await runOk(evaluate('user["name"]', { user: { name: "Ada" } }))).toBe("Ada");

    // Negative index in CEL is out of bounds
    const negErr = await runFail(evaluate("items[-1]", { items: [1, 2, 3] }, { dialect: "cel" }));
    expect(negErr).toBeInstanceOf(ExprEvalError);
  });
});

describe("expr dialect evaluation", () => {
  it("supports ??, ?., ?.[], negative indexing, ranges, and string operators", async () => {
    const opts = { dialect: "expr" as const };

    expect(await runOk(evaluate("user?.profile?.name ?? 'anon'", { user: null }, opts))).toBe(
      "anon",
    );
    expect(
      await runOk(evaluate("user?.profile?.name ?? 'anon'", { user: { profile: {} } }, opts)),
    ).toBe("anon");
    expect(
      await runOk(
        evaluate("user?.profile?.name ?? 'anon'", { user: { profile: { name: "Ben" } } }, opts),
      ),
    ).toBe("Ben");
    expect(await runOk(evaluate("items?.[10] ?? 'missing'", { items: [1, 2] }, opts))).toBe(
      "missing",
    );
    expect(await runOk(evaluate("items[-1]", { items: [10, 20, 30] }, opts))).toBe(30);
    expect(await runOk(evaluate("1..5", {}, opts))).toEqual([1, 2, 3, 4, 5]);
    expect(await runOk(evaluate("5..3", {}, opts))).toEqual([]);
    expect(await runOk(evaluate("4 not in [1, 2, 3]", {}, opts))).toBe(true);
    expect(await runOk(evaluate('"hello world" contains "world"', {}, opts))).toBe(true);
    expect(await runOk(evaluate('"hello world" startsWith "hello"', {}, opts))).toBe(true);
    expect(await runOk(evaluate('"hello world" endsWith "world"', {}, opts))).toBe(true);
    expect(await runOk(evaluate('"abc-123" matches "^[a-z]+-[0-9]+$"', {}, opts))).toBe(true);
  });

  it("supports pipe operator with functions, # self, and macros", async () => {
    const opts = { dialect: "expr" as const };

    expect(await runOk(evaluate('"  hello world  " | trim() | upper()', {}, opts))).toBe(
      "HELLO WORLD",
    );
    expect(await runOk(evaluate("1..5 | sum()", {}, opts))).toBe(15);
    expect(await runOk(evaluate("5 | # * 2 + 1", {}, opts))).toBe(11);
    expect(await runOk(evaluate("[1, 2, 3] | concat([4, 5]) | reverse()", {}, opts))).toEqual([
      5, 4, 3, 2, 1,
    ]);
    expect(
      await runOk(
        evaluate(
          "items | filter(#.active) | map(#.price) | sum()",
          {
            items: [
              { active: true, price: 12 },
              { active: false, price: 99 },
              { active: true, price: 8 },
            ],
          },
          opts,
        ),
      ),
    ).toBe(20);
    expect(await runOk(evaluate("[1, 2, 3, 4] | filter(# > 1) | count()", {}, opts))).toBe(3);
    expect(await runOk(evaluate("[1, 2, 3] | any(# == 2)", {}, opts))).toBe(true);
    expect(await runOk(evaluate("[1, 2, 3] | one(# == 2)", {}, opts))).toBe(true);
  });
});

describe("Macros", () => {
  it("evaluates CEL macros: all, exists, exists_one, filter, map (2-arg & 3-arg), has", async () => {
    const ctx = {
      nums: [1, 2, 3, 4, 5],
      user: { name: "Ada", profile: { bio: "hi" } },
    };

    expect(await runOk(evaluate("nums.all(x, x > 0)", ctx))).toBe(true);
    expect(await runOk(evaluate("nums.all(x, x > 2)", ctx))).toBe(false);
    expect(await runOk(evaluate("nums.exists(x, x == 4)", ctx))).toBe(true);
    expect(await runOk(evaluate("nums.exists_one(x, x == 3)", ctx))).toBe(true);
    expect(await runOk(evaluate("nums.exists_one(x, x > 2)", ctx))).toBe(false);
    expect(await runOk(evaluate("nums.filter(x, x % 2 == 0)", ctx))).toEqual([2, 4]);
    expect(await runOk(evaluate("nums.map(x, x * 2)", ctx))).toEqual([2, 4, 6, 8, 10]);
    expect(await runOk(evaluate("nums.map(x, x > 3, x * 10)", ctx))).toEqual([40, 50]);
    expect(await runOk(evaluate("has(user.name)", ctx))).toBe(true);
    expect(await runOk(evaluate("has(user.missing)", ctx))).toBe(false);
    expect(await runOk(evaluate("has(user.profile.bio)", ctx))).toBe(true);
  });

  it("evaluates expr-lang macros: none, count, sum, find, filter, map with #", async () => {
    const opts = { dialect: "expr" as const };
    const ctx = {
      items: [
        { name: "a", price: 10 },
        { name: "b", price: 25 },
        { name: "c", price: 40 },
      ],
    };

    expect(await runOk(evaluate("none(items, #.price > 100)", ctx, opts))).toBe(true);
    expect(await runOk(evaluate("count(items, #.price >= 25)", ctx, opts))).toBe(2);
    expect(await runOk(evaluate("sum(items, #.price)", ctx, opts))).toBe(75);
    expect(await runOk(evaluate("find(items, #.price > 20)", ctx, opts))).toEqual({
      name: "b",
      price: 25,
    });
    expect(await runOk(evaluate("find(items, #.price > 100)", ctx, opts))).toBeNull();
    expect(await runOk(evaluate("map(filter(items, #.price >= 25), #.name)", ctx, opts))).toEqual([
      "b",
      "c",
    ]);
  });
});

describe("Builtins", () => {
  it("evaluates string and collection builtins", async () => {
    expect(await runOk(evaluate('size("hello")'))).toBe(5);
    expect(await runOk(evaluate("len([1, 2, 3])"))).toBe(3);
    expect(await runOk(evaluate('size({"a": 1, "b": 2})'))).toBe(2);
    expect(await runOk(evaluate('"hello world".contains("world")'))).toBe(true);
    expect(await runOk(evaluate('"hello".startsWith("he")'))).toBe(true);
    expect(await runOk(evaluate('"hello".endsWith("lo")'))).toBe(true);
    expect(await runOk(evaluate('"foo123".matches("^[a-z]+\\\\d+$")'))).toBe(true);
    expect(await runOk(evaluate('"HeLLo".lowerAscii()'))).toBe("hello");
    expect(await runOk(evaluate('"HeLLo".upperAscii()'))).toBe("HELLO");
    expect(await runOk(evaluate('"  hi  ".trim()'))).toBe("hi");
    expect(await runOk(evaluate('"a,b,c".split(",")'))).toEqual(["a", "b", "c"]);
    expect(await runOk(evaluate('["a", "b", "c"].join("-")'))).toBe("a-b-c");
    expect(await runOk(evaluate('"foo bar foo".replace("foo", "baz")'))).toBe("baz bar baz");
    expect(await runOk(evaluate('"foo bar foo".replace("foo", "baz", 1)'))).toBe("baz bar foo");
    expect(await runOk(evaluate('"hello".indexOf("ll")'))).toBe(2);
    expect(await runOk(evaluate('"hello".slice(1, 4)'))).toBe("ell");
    expect(await runOk(evaluate('keys({"a": 1, "b": 2})'))).toEqual(["a", "b"]);
    expect(await runOk(evaluate('values({"a": 1, "b": 2})'))).toEqual([1, 2]);
    expect(await runOk(evaluate("concat([1, 2], [3, 4])"))).toEqual([1, 2, 3, 4]);
    expect(await runOk(evaluate("reverse([1, 2, 3])"))).toEqual([3, 2, 1]);
    expect(await runOk(evaluate("sort([3, 1, 2])"))).toEqual([1, 2, 3]);
    expect(await runOk(evaluate("unique([1, 2, 1, 3, 2])"))).toEqual([1, 2, 3]);
    expect(await runOk(evaluate("flatten([[1, 2], [3, [4]]])"))).toEqual([1, 2, 3, [4]]);
    expect(await runOk(evaluate("flatten([[1, 2], [3, [4]]], 2)"))).toEqual([1, 2, 3, 4]);
    expect(await runOk(evaluate("first([10, 20])"))).toBe(10);
    expect(await runOk(evaluate("last([10, 20])"))).toBe(20);
    expect(await runOk(evaluate("first([])"))).toBeNull();
  });

  it("evaluates math and type conversion builtins", async () => {
    expect(await runOk(evaluate("abs(-42)"))).toBe(42);
    expect(await runOk(evaluate("ceil(1.2)"))).toBe(2);
    expect(await runOk(evaluate("floor(1.8)"))).toBe(1);
    expect(await runOk(evaluate("round(1.5)"))).toBe(2);
    expect(await runOk(evaluate("min(3, 1, 2)"))).toBe(1);
    expect(await runOk(evaluate("max([3, 9, 2])"))).toBe(9);
    expect(await runOk(evaluate("sum([1, 2, 3, 4])"))).toBe(10);
    expect(await runOk(evaluate("mean([2, 4, 6])"))).toBe(4);
    expect(await runOk(evaluate('int("42")'))).toBe(42);
    expect(await runOk(evaluate("int(3.9)"))).toBe(3);
    expect(await runOk(evaluate('double("3.14")'))).toBe(3.14);
    expect(await runOk(evaluate('float("2.5")'))).toBe(2.5);
    expect(await runOk(evaluate("string(123)"))).toBe("123");
    expect(await runOk(evaluate('bool("true")'))).toBe(true);
    expect(await runOk(evaluate("type([1, 2])"))).toBe("list");
  });

  it("evaluates timestamp/duration arithmetic, methods, and Clock-driven now()", async () => {
    const fixedMillis = Date.UTC(2026, 2, 15, 14, 30, 45, 250);
    const fixedNanos = BigInt(fixedMillis) * 1_000_000n;
    const fixedClock: Clock.Clock = {
      currentTimeMillisUnsafe: () => fixedMillis,
      currentTimeMillis: Effect.succeed(fixedMillis),
      currentTimeNanosUnsafe: () => fixedNanos,
      currentTimeNanos: Effect.succeed(fixedNanos),
      monotonicTimeNanosUnsafe: () => fixedNanos,
      monotonicTimeNanos: Effect.succeed(fixedNanos),
      sleep: () => Effect.void,
    };

    const nowVal = await runOk(
      evaluate("now()").pipe(Effect.provideService(Clock.Clock, fixedClock)),
    );
    expect(isTimestamp(nowVal)).toBe(true);
    expect((nowVal as Date).getTime()).toBe(fixedMillis);

    expect(
      await runOk(
        evaluate(
          "now().getFullYear() == 2026 && now().getMonth() == 2 && now().getDate() == 15 && now().getHours() == 14 && now().getMinutes() == 30 && now().getSeconds() == 45 && now().getMilliseconds() == 250",
        ).pipe(Effect.provideService(Clock.Clock, fixedClock)),
      ),
    ).toBe(true);

    expect(
      await runOk(
        evaluate(
          'timestamp("2026-01-01T00:00:00Z") + duration("1h30m") == timestamp("2026-01-01T01:30:00Z")',
        ),
      ),
    ).toBe(true);

    expect(
      await runOk(
        evaluate(
          '(timestamp("2026-01-01T02:00:00Z") - timestamp("2026-01-01T00:30:00Z")).getMinutes()',
        ),
      ),
    ).toBe(90);

    expect(await runOk(evaluate('duration("1h30m").getHours()'))).toBe(1);
    expect(await runOk(evaluate('duration("1h30m").getSeconds()'))).toBe(5400);
    expect(await runOk(evaluate('duration("500ms").getMilliseconds()'))).toBe(500);
  });
});

describe("Custom effectful functions", () => {
  class LookupError extends Data.TaggedError("LookupError")<{ readonly id: string }> {}

  class FeatureFlags extends Context.Service<
    FeatureFlags,
    { readonly isEnabled: (flag: string) => Effect.Effect<boolean> }
  >()("test/FeatureFlags") {}

  it("supports direct effectful functions with custom error E and service R", async () => {
    const functions = {
      flagEnabled: (name: unknown) =>
        Effect.gen(function* () {
          const flags = yield* FeatureFlags;
          if (typeof name !== "string") {
            return yield* Effect.fail(new ExprEvalError({ message: "Expected string" }));
          }
          return yield* flags.isEnabled(name);
        }),
      lookupRole: (id: unknown) =>
        id === "unknown"
          ? Effect.fail(new LookupError({ id: "unknown" }))
          : Effect.succeed("admin"),
    };

    const flagLayer = Layer.succeed(FeatureFlags, {
      isEnabled: (flag) => Effect.succeed(flag === "beta"),
    });

    const okResult = await runOk(
      evaluate(
        'flagEnabled("beta") && lookupRole(userId) == "admin"',
        { userId: "u1" },
        {
          functions,
        },
      ).pipe(Effect.provide(flagLayer)),
    );
    expect(okResult).toBe(true);

    const errResult = await runFail(
      evaluate('lookupRole("unknown")', {}, { functions }).pipe(Effect.provide(flagLayer)),
    );
    expect(errResult).toBeInstanceOf(LookupError);
  });

  it("supports custom functions injected via ExprFunctions.layer", async () => {
    const fns: FunctionRegistry = {
      doubleNum: (x) =>
        typeof x === "number"
          ? Effect.succeed(x * 2)
          : Effect.fail(new ExprEvalError({ message: "Expected number" })),
    };

    const result = await runOk(
      evaluate("doubleNum(21) + 1").pipe(Effect.provide(ExprFunctions.layer(fns))),
    );
    expect(result).toBe(43);
  });
});

describe("compile and partialEval", () => {
  it("compiles once and evaluates across multiple contexts", async () => {
    const compiled = await runOk(compile("user.age >= 18 && user.active"));
    expect(compiled.dialect).toBe("cel");
    expect(await runOk(compiled.evaluate({ user: { age: 21, active: true } }))).toBe(true);
    expect(await runOk(compiled.evaluate({ user: { age: 15, active: true } }))).toBe(false);
  });

  it("constant-folds known subexpressions and simplifies logical/conditional branches", async () => {
    const ast1 = await runOk(parse('user.role == "admin" && action == "delete"'));
    const simplifiedTrue = await runOk(partialEval(ast1, { user: { role: "admin" } }));
    expect(simplifiedTrue._tag).toBe("Binary");
    expect(await runOk(evaluateAst(simplifiedTrue, { action: "delete" }))).toBe(true);
    expect(await runOk(evaluateAst(simplifiedTrue, { action: "read" }))).toBe(false);

    const simplifiedFalse = await runOk(partialEval(ast1, { user: { role: "guest" } }));
    expect(simplifiedFalse._tag).toBe("BooleanLiteral");
    if (simplifiedFalse._tag === "BooleanLiteral") {
      expect(simplifiedFalse.value).toBe(false);
    }

    const ast2 = await runOk(parse("a + b + c"));
    const folded = await runOk(partialEval(ast2, { a: 10, b: 20 }));
    expect(folded._tag).toBe("Binary");
    if (folded._tag === "Binary") {
      expect(folded.left._tag).toBe("NumberLiteral");
      if (folded.left._tag === "NumberLiteral") {
        expect(folded.left.value).toBe(30);
      }
      expect(folded.right._tag).toBe("Identifier");
    }
    expect(await runOk(evaluateAst(folded, { c: 5 }))).toBe(35);

    const ast3 = await runOk(parse("flag ? x + 1 : y * 2"));
    const branched = await runOk(partialEval(ast3, { flag: false }));
    expect(await runOk(evaluateAst(branched, { y: 7 }))).toBe(14);
  });
});

describe("Resource limits", () => {
  it("enforces maxSteps", async () => {
    const err = await runFail(
      evaluate("[1, 2, 3, 4, 5].map(x, x + 1)", {}, { limits: { maxSteps: 5 } }),
    );
    expect(err).toBeInstanceOf(ExprLimitError);
    if (err._tag === "ExprLimitError") {
      expect(err.limit).toBe("maxSteps");
    }
  });

  it("enforces maxCollectionSize on ranges and comprehensions", async () => {
    const rangeErr = await runFail(
      evaluate("1..100", {}, { dialect: "expr", limits: { maxCollectionSize: 10 } }),
    );
    expect(rangeErr).toBeInstanceOf(ExprLimitError);
    if (rangeErr._tag === "ExprLimitError") {
      expect(rangeErr.limit).toBe("maxCollectionSize");
    }

    const listErr = await runFail(
      evaluate("[1, 2, 3, 4]", {}, { limits: { maxCollectionSize: 3 } }),
    );
    expect(listErr).toBeInstanceOf(ExprLimitError);
  });

  it("enforces maxStringLength on concatenation and join", async () => {
    const concatErr = await runFail(
      evaluate('"abcdef" + "ghijkl"', {}, { limits: { maxStringLength: 10 } }),
    );
    expect(concatErr).toBeInstanceOf(ExprLimitError);
    if (concatErr._tag === "ExprLimitError") {
      expect(concatErr.limit).toBe("maxStringLength");
    }

    const joinErr = await runFail(
      evaluate('["hello", "world"].join("-")', {}, { limits: { maxStringLength: 8 } }),
    );
    expect(joinErr).toBeInstanceOf(ExprLimitError);
  });

  it("enforces maxRegexInputLength and respects ExprLimitsService", async () => {
    const regexErr = await runFail(
      evaluate('"aaaaaaaaaa".matches("a+")', {}, { limits: { maxRegexInputLength: 5 } }),
    );
    expect(regexErr).toBeInstanceOf(ExprLimitError);
    if (regexErr._tag === "ExprLimitError") {
      expect(regexErr.limit).toBe("maxRegexInputLength");
    }

    const serviceErr = await runFail(
      evaluate('"abcdef" + "ghijkl"').pipe(
        Effect.provide(ExprLimitsService.layer({ maxStringLength: 8 })),
      ),
    );
    expect(serviceErr).toBeInstanceOf(ExprLimitError);

    const dualErr = await runFail(
      withLimits(evaluate('"abcdef" + "ghijkl"'), { maxStringLength: 8 }),
    );
    expect(dualErr).toBeInstanceOf(ExprLimitError);
  });
});

describe("Prototype-pollution defense", () => {
  it("blocks __proto__, constructor, and prototype access via member, index, map, and has", async () => {
    const ctx = { obj: { safe: 1 } };

    for (const expr of [
      "obj.__proto__",
      "obj.constructor",
      "obj.prototype",
      'obj["__proto__"]',
      'obj["constructor"]',
      'obj["prototype"]',
      '{"__proto__": 1}',
      "has(obj.__proto__)",
      "has(obj.constructor)",
    ]) {
      const err = await runFail(evaluate(expr, ctx));
      expect(err).toBeInstanceOf(ExprEvalError);
    }

    const optErr = await runFail(evaluate("obj?.__proto__", ctx, { dialect: "expr" }));
    expect(optErr).toBeInstanceOf(ExprEvalError);
  });
});

describe("Spec conformance edge cases", () => {
  it("evaluates unary +, exponentiation **, and slicing with limits", async () => {
    const opts = { dialect: "expr" as const };
    expect(await runOk(evaluate("+42", {}, opts))).toBe(42);
    expect(await runFail(evaluate('+"hi"', {}, opts))).toBeInstanceOf(ExprEvalError);
    expect(await runOk(evaluate("2 ** 3 ** 2", {}, opts))).toBe(512);
    expect(await runOk(evaluate("arr[1:3]", { arr: [10, 20, 30, 40] }, opts))).toEqual([20, 30]);
    expect(await runOk(evaluate("arr[-2:]", { arr: [10, 20, 30, 40] }, opts))).toEqual([30, 40]);
    expect(await runOk(evaluate("s[1:4]", { s: "hello" }, opts))).toBe("ell");

    const limitErr = await runFail(
      evaluate(
        "arr[:]",
        { arr: [1, 2, 3, 4] },
        { dialect: "expr", limits: { maxCollectionSize: 2 } },
      ),
    );
    expect(limitErr).toBeInstanceOf(ExprLimitError);
  });

  it("handles IEEE 754 float division by zero, NaN comparisons, and CEL float modulo error", async () => {
    expect(await runOk(evaluate("15.75 / 0.0"))).toBe(Number.POSITIVE_INFINITY);
    expect(await runOk(evaluate("-15.75 / 0.0"))).toBe(Number.NEGATIVE_INFINITY);
    expect(Number.isNaN((await runOk(evaluate("0.0 / 0.0"))) as number)).toBe(true);
    expect(await runOk(evaluate("0.0 / 0.0 == 0.0 / 0.0"))).toBe(false);
    expect(await runOk(evaluate("0.0 / 0.0 != 0.0 / 0.0"))).toBe(true);
    expect(await runOk(evaluate("0.0 / 0.0 < 1.0"))).toBe(false);
    expect(await runFail(evaluate("47.5 % 5.5"))).toBeInstanceOf(ExprEvalError);
  });

  it("supports CEL commutative short-circuiting without swallowing ExprLimitError", async () => {
    expect(await runOk(evaluate("x || true"))).toBe(true);
    expect(await runOk(evaluate("x && false"))).toBe(false);
    expect(await runOk(evaluate("[1, 2, 3].all(e, 6 / (2 - e) == 6)"))).toBe(false);
    expect(await runFail(evaluate("[3, 2, 1, 0].exists_one(n, 12 / n > 1)"))).toBeInstanceOf(
      ExprEvalError,
    );

    const limitErr = await runFail(
      evaluate("[1, 2, 3, 4, 5].all(x, x > 0) || true", {}, { limits: { maxSteps: 3 } }),
    );
    expect(limitErr).toBeInstanceOf(ExprLimitError);
  });

  it("supports timestamp selectors with timezones, range validation, and qualified identifiers", async () => {
    expect(await runOk(evaluate("timestamp('2009-02-13T23:31:30Z').getDayOfMonth('+11:00')"))).toBe(
      13,
    );
    expect(
      await runOk(evaluate("timestamp('2009-02-13T23:31:30Z').getMinutes('Asia/Kathmandu')")),
    ).toBe(16);
    expect(await runFail(evaluate("timestamp('0000-01-01T00:00:00Z')"))).toBeInstanceOf(
      ExprEvalError,
    );
    expect(await runFail(evaluate("duration('315576000001s')"))).toBeInstanceOf(ExprEvalError);
    expect(await runOk(evaluate("a.b.c", { "a.b.c": "longest", "a.b": { c: "shorter" } }))).toBe(
      "longest",
    );
    expect(await runOk(evaluate("7 in {}"))).toBe(false);
  });
});
