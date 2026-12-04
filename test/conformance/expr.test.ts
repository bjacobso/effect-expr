import { Clock, Effect } from "effect";
import { describe, expect, it } from "vitest";
import { check } from "../../src/Check.js";
import { ExprEvalError, ExprLimitError, ExprParseError } from "../../src/Diagnostic.js";
import { compile, evaluate, type EvalOptions } from "../../src/Eval.js";
import { Type, type TypeEnv } from "../../src/Type.js";
import { isTimestamp } from "../../src/Value.js";

const EXPR_OPTS = { dialect: "expr" } as const;

const evalExpr = (
  source: string,
  context: Readonly<Record<string, unknown>> = {},
  options?: Omit<EvalOptions, "dialect">,
) => Effect.runPromise(evaluate(source, context, { ...options, dialect: "expr" }));

const evalExprFail = (
  source: string,
  context: Readonly<Record<string, unknown>> = {},
  options?: Omit<EvalOptions, "dialect">,
) => Effect.runPromise(Effect.flip(evaluate(source, context, { ...options, dialect: "expr" })));

const checkExpr = (source: string, env: TypeEnv = {}) =>
  Effect.runPromise(check(source, env, EXPR_OPTS));

describe("expr-lang conformance: literals & types", () => {
  it("evaluates integers, floats, leading-dot floats, scientific notation, and hex", async () => {
    expect(await evalExpr("0")).toBe(0);
    expect(await evalExpr("42")).toBe(42);
    expect(await evalExpr("3.14")).toBe(3.14);
    expect(await evalExpr(".5")).toBe(0.5);
    expect(await evalExpr("1e5")).toBe(100_000);
    expect(await evalExpr("2.5E-2")).toBe(0.025);
    expect(await evalExpr("1e+3")).toBe(1_000);
    expect(await evalExpr("0x1f")).toBe(31);
    expect(await evalExpr("0XFF")).toBe(255);
  });

  it("evaluates underscore numeric separators (expr-lang spec)", async () => {
    expect(await evalExpr("1_000")).toBe(1000);
    expect(await evalExpr("1_000_000")).toBe(1_000_000);
    expect(await evalExpr("3.14_15")).toBe(3.1415);
    expect(await evalExpr("0xFF_FF")).toBe(65_535);
  });

  it("evaluates binary and octal integer literals (expr-lang spec)", async () => {
    expect(await evalExpr("0b1010")).toBe(10);
    expect(await evalExpr("0B1111_0000")).toBe(240);
    expect(await evalExpr("0o77")).toBe(63);
    expect(await evalExpr("0O10")).toBe(8);
  });

  it("evaluates single-quoted and double-quoted strings with escapes", async () => {
    expect(await evalExpr('"hello"')).toBe("hello");
    expect(await evalExpr("'world'")).toBe("world");
    expect(await evalExpr('""')).toBe("");
    expect(await evalExpr("''")).toBe("");
    expect(await evalExpr(String.raw`"a\nb\tc\r\\\""`)).toBe('a\nb\tc\r\\"');
    expect(await evalExpr(String.raw`'it\'s\u0021'`)).toBe("it's!");
  });

  it("evaluates backtick raw strings (expr-lang spec)", async () => {
    expect(await evalExpr("`hello\\nworld`")).toBe(String.raw`hello\nworld`);
    expect(await evalExpr("`raw \"quotes\" and 'single'`")).toBe(`raw "quotes" and 'single'`);
    expect(await evalExpr("`line1\nline2`")).toBe("line1\nline2");
  });

  it("evaluates booleans and nil / null", async () => {
    expect(await evalExpr("true")).toBe(true);
    expect(await evalExpr("false")).toBe(false);
    expect(await evalExpr("nil")).toBeNull();
    expect(await evalExpr("null")).toBeNull();
    expect(await evalExpr("nil == null")).toBe(true);
  });

  it("evaluates arrays and maps", async () => {
    expect(await evalExpr("[]")).toEqual([]);
    expect(await evalExpr("[1, 2, 3]")).toEqual([1, 2, 3]);
    expect(await evalExpr('[1, "two", true, nil, [4, 5]]')).toEqual([1, "two", true, null, [4, 5]]);
    expect(await evalExpr("[1, 2,]")).toEqual([1, 2]);

    expect(await evalExpr("{}")).toEqual({});
    expect(await evalExpr('{ a: 1, "b": "two", c: [3, 4], }')).toEqual({
      a: 1,
      b: "two",
      c: [3, 4],
    });
  });
});

describe("expr-lang conformance: operators & precedence", () => {
  it("evaluates arithmetic operators and precedence", async () => {
    expect(await evalExpr("1 + 2 * 3")).toBe(7);
    expect(await evalExpr("(1 + 2) * 3")).toBe(9);
    expect(await evalExpr("10 - 3 - 2")).toBe(5);
    expect(await evalExpr("20 / 4 / 2")).toBe(2.5);
    expect(await evalExpr("10 % 3")).toBe(1);
    expect(await evalExpr('"foo" + " " + "bar"')).toBe("foo bar");
    expect(await evalExpr("[1, 2] + [3, 4]")).toEqual([1, 2, 3, 4]);
  });

  it("evaluates unary -, !, and not", async () => {
    expect(await evalExpr("-5")).toBe(-5);
    expect(await evalExpr("--5")).toBe(5);
    expect(await evalExpr("-(2 + 3)")).toBe(-5);
    expect(await evalExpr("!true")).toBe(false);
    expect(await evalExpr("!false")).toBe(true);
    expect(await evalExpr("not true")).toBe(false);
    expect(await evalExpr("not false")).toBe(true);
    expect(await evalExpr("not not true")).toBe(true);
  });

  it("evaluates unary + (expr-lang spec)", async () => {
    expect(await evalExpr("+5")).toBe(5);
    expect(await evalExpr("+(2 + 3)")).toBe(5);
  });

  it("evaluates exponentiation ** and ^ with right-associativity and precedence (expr-lang spec)", async () => {
    expect(await evalExpr("2 ** 3")).toBe(8);
    expect(await evalExpr("2 ^ 3")).toBe(8);
    expect(await evalExpr("2 ** 3 ** 2")).toBe(512);
    expect(await evalExpr("2 ^ 3 ^ 2")).toBe(512);
    expect(await evalExpr("3 * 2 ** 3")).toBe(24);
    expect(await evalExpr("2 ** 3 + 1")).toBe(9);
  });

  it("evaluates comparison and equality operators", async () => {
    expect(await evalExpr("1 == 1")).toBe(true);
    expect(await evalExpr("1 != 2")).toBe(true);
    expect(await evalExpr("1 < 2 && 2 <= 2 && 3 > 2 && 3 >= 3")).toBe(true);
    expect(await evalExpr('"abc" < "abd"')).toBe(true);
    expect(await evalExpr("[1, 2] == [1, 2]")).toBe(true);
    expect(await evalExpr("[1, 2] != [1, 3]")).toBe(true);
    expect(await evalExpr("{ a: 1, b: 2 } == { b: 2, a: 1 }")).toBe(true);
  });

  it("evaluates logical operators &&/and and ||/or with precedence", async () => {
    expect(await evalExpr("true || false && false")).toBe(true);
    expect(await evalExpr("true or false and false")).toBe(true);
    expect(await evalExpr("not false and true")).toBe(true);
    expect(await evalExpr("not true or false")).toBe(false);
    expect(await evalExpr("not (true and false)")).toBe(true);
  });

  it("evaluates ternary conditional ?: with right-associativity", async () => {
    expect(await evalExpr("true ? 1 : 2")).toBe(1);
    expect(await evalExpr("false ? 1 : 2")).toBe(2);
    expect(await evalExpr("false ? 1 : true ? 2 : 3")).toBe(2);
    expect(await evalExpr("false ? 1 : false ? 2 : 3")).toBe(3);
  });

  it("evaluates nil coalescing ?? without conflating falsy values", async () => {
    expect(await evalExpr('nil ?? "fallback"')).toBe("fallback");
    expect(await evalExpr('nil ?? nil ?? "ok"')).toBe("ok");
    expect(await evalExpr('"present" ?? "fallback"')).toBe("present");
    expect(await evalExpr("false ?? true")).toBe(false);
    expect(await evalExpr("0 ?? 42")).toBe(0);
    expect(await evalExpr('"" ?? "fallback"')).toBe("");
  });

  it("evaluates range operator ..", async () => {
    expect(await evalExpr("1..5")).toEqual([1, 2, 3, 4, 5]);
    expect(await evalExpr("0..0")).toEqual([0]);
    expect(await evalExpr("-2..2")).toEqual([-2, -1, 0, 1, 2]);
    expect(await evalExpr("5..3")).toEqual([]);
    expect(await evalExpr("3 in 1..5")).toBe(true);
    expect(await evalExpr("6 in 1..5")).toBe(false);
  });

  it("evaluates in and not in operators", async () => {
    expect(await evalExpr("2 in [1, 2, 3]")).toBe(true);
    expect(await evalExpr("4 in [1, 2, 3]")).toBe(false);
    expect(await evalExpr("4 not in [1, 2, 3]")).toBe(true);
    expect(await evalExpr("2 not in [1, 2, 3]")).toBe(false);
    expect(await evalExpr('"a" in { a: 1, b: 2 }')).toBe(true);
    expect(await evalExpr('"z" not in { a: 1, b: 2 }')).toBe(true);
    expect(await evalExpr('"ell" in "hello"')).toBe(true);
    expect(await evalExpr('"xyz" not in "hello"')).toBe(true);
  });

  it("evaluates string operators matches, contains, startsWith, endsWith", async () => {
    expect(await evalExpr('"hello world" contains "world"')).toBe(true);
    expect(await evalExpr('"hello world" contains "xyz"')).toBe(false);
    expect(await evalExpr('"hello world" startsWith "hello"')).toBe(true);
    expect(await evalExpr('"hello world" startsWith "world"')).toBe(false);
    expect(await evalExpr('"hello world" endsWith "world"')).toBe(true);
    expect(await evalExpr('"hello world" endsWith "hello"')).toBe(false);
    expect(await evalExpr('"abc-123" matches "^[a-z]+-[0-9]+$"')).toBe(true);
    expect(await evalExpr('"abc-123" matches "^[0-9]+$"')).toBe(false);
  });
});

describe("expr-lang conformance: short-circuiting", () => {
  it("short-circuits && and 'and' without evaluating RHS errors", async () => {
    expect(await evalExpr("false && (1 / 0 == 0)")).toBe(false);
    expect(await evalExpr("false and (1 / 0 == 0)")).toBe(false);
    expect(await evalExpr("false && missing.prop == 1")).toBe(false);
  });

  it("short-circuits || and 'or' without evaluating RHS errors", async () => {
    expect(await evalExpr("true || (1 / 0 == 0)")).toBe(true);
    expect(await evalExpr("true or (1 / 0 == 0)")).toBe(true);
    expect(await evalExpr("true || missing.prop == 1")).toBe(true);
  });

  it("short-circuits ternary ?: branches", async () => {
    expect(await evalExpr("true ? 10 : (1 / 0)")).toBe(10);
    expect(await evalExpr("false ? (1 / 0) : 20")).toBe(20);
    expect(await evalExpr("flag ? user.name : 'none'", { flag: false, user: null })).toBe("none");
  });

  it("short-circuits ?? when LHS is non-nil", async () => {
    expect(await evalExpr("42 ?? (1 / 0)")).toBe(42);
    expect(await evalExpr("false ?? missing.prop")).toBe(false);
    expect(await evalExpr('"" ?? (1 / 0)')).toBe("");
  });
});

describe("expr-lang conformance: indexing & slicing", () => {
  it("supports positive and negative array indexing", async () => {
    const ctx = { arr: [10, 20, 30, 40] };
    expect(await evalExpr("arr[0]", ctx)).toBe(10);
    expect(await evalExpr("arr[3]", ctx)).toBe(40);
    expect(await evalExpr("arr[-1]", ctx)).toBe(40);
    expect(await evalExpr("arr[-4]", ctx)).toBe(10);
  });

  it("supports array slicing syntax arr[start:end] (expr-lang spec)", async () => {
    const ctx = { arr: [10, 20, 30, 40, 50] };
    expect(await evalExpr("arr[1:3]", ctx)).toEqual([20, 30]);
    expect(await evalExpr("arr[:2]", ctx)).toEqual([10, 20]);
    expect(await evalExpr("arr[2:]", ctx)).toEqual([30, 40, 50]);
    expect(await evalExpr("arr[:]", ctx)).toEqual([10, 20, 30, 40, 50]);
    expect(await evalExpr("arr[-2:]", ctx)).toEqual([40, 50]);
    expect(await evalExpr("arr[:-2]", ctx)).toEqual([10, 20, 30]);
  });

  it("supports string indexing and map indexing", async () => {
    expect(await evalExpr("str[0]", { str: "hello" })).toBe("h");
    expect(await evalExpr("str[-1]", { str: "hello" })).toBe("o");
    expect(await evalExpr('m["key"]', { m: { key: "value" } })).toBe("value");
    expect(await evalExpr("m[k]", { m: { x: 99 }, k: "x" })).toBe(99);
  });

  it("supports string slicing syntax str[start:end] (expr-lang spec)", async () => {
    expect(await evalExpr("str[1:4]", { str: "hello" })).toBe("ell");
    expect(await evalExpr("str[:2]", { str: "hello" })).toBe("he");
    expect(await evalExpr("str[2:]", { str: "hello" })).toBe("llo");
  });

  it("supports optional chaining ?. and ?.[index] with ??", async () => {
    expect(await evalExpr('a?.b?.c ?? "fallback"', { a: null })).toBe("fallback");
    expect(await evalExpr('a?.b?.c ?? "fallback"', { a: {} })).toBe("fallback");
    expect(await evalExpr('a?.b?.c ?? "fallback"', { a: { b: {} } })).toBe("fallback");
    expect(await evalExpr('a?.b?.c ?? "fallback"', { a: { b: { c: "ok" } } })).toBe("ok");
    expect(await evalExpr('a?.items?.[0] ?? "fallback"', { a: { items: [] } })).toBe("fallback");
    expect(await evalExpr('a?.items?.[0] ?? "fallback"', { a: { items: ["first"] } })).toBe(
      "first",
    );
  });
});

describe("expr-lang conformance: pipes (|) & # self-variable", () => {
  it("evaluates chained pipes with builtins", async () => {
    expect(await evalExpr('"  Hello World  " | trim() | lower()')).toBe("hello world");
    expect(await evalExpr("[1, 2, 3, 4] | len()")).toBe(4);
    expect(await evalExpr('"a,b,c" | split(",") | join("-")')).toBe("a-b-c");
    expect(await evalExpr("[1, 2] | concat([3, 4]) | reverse()")).toEqual([4, 3, 2, 1]);
  });

  it("evaluates chained pipes with predicate macros and #", async () => {
    const ctx = {
      items: [
        { name: "a", active: true, price: 10 },
        { name: "b", active: false, price: 50 },
        { name: "c", active: true, price: 25 },
      ],
    };

    expect(await evalExpr("items | filter(#.active) | map(#.price) | sum()", ctx)).toBe(35);
    expect(await evalExpr("items | filter(.active) | map(.price) | sum()", ctx)).toBe(35);
    expect(await evalExpr("items | filter(#.active) | count()", ctx)).toBe(2);
    expect(await evalExpr("items | any(#.price > 40)", ctx)).toBe(true);
    expect(await evalExpr("items | all(#.price > 0)", ctx)).toBe(true);
    expect(await evalExpr("items | one(#.price == 25)", ctx)).toBe(true);
    expect(await evalExpr("items | none(#.price < 0)", ctx)).toBe(true);
    expect(await evalExpr("items | find(#.name == 'c')", ctx)).toEqual({
      name: "c",
      active: true,
      price: 25,
    });
  });

  it("evaluates pipe into arbitrary # expressions and ranges", async () => {
    expect(await evalExpr("5 | # * 2 + 1")).toBe(11);
    expect(await evalExpr("1..5 | sum()")).toBe(15);
    expect(await evalExpr("1..5 | filter(# % 2 == 1) | map(# * #)")).toEqual([1, 9, 25]);
  });

  it("binds pipe operator tighter than comparisons and logical operators (expr-lang spec)", async () => {
    const ctx = {
      items: [
        { active: true, price: 30 },
        { active: false, price: 100 },
        { active: true, price: 25 },
      ],
    };
    expect(await evalExpr("[1, 2, 3] | len() == 3")).toBe(true);
    expect(await evalExpr("items | filter(#.active) | map(#.price) | sum() >= 50", ctx)).toBe(true);
  });
});

describe("expr-lang conformance: predicate macros", () => {
  const users = [
    { name: "Alice", age: 30, roles: ["admin", "editor"] },
    { name: "Bob", age: 17, roles: ["viewer"] },
    { name: "Cara", age: 25, roles: ["editor"] },
  ];

  it("evaluates all, any, one, none", async () => {
    expect(await evalExpr("all(users, #.age > 10)", { users })).toBe(true);
    expect(await evalExpr("all(users, #.age >= 18)", { users })).toBe(false);
    expect(await evalExpr("any(users, #.age < 18)", { users })).toBe(true);
    expect(await evalExpr("any(users, #.age > 100)", { users })).toBe(false);
    expect(await evalExpr("one(users, #.age < 18)", { users })).toBe(true);
    expect(await evalExpr("one(users, #.age >= 18)", { users })).toBe(false);
    expect(await evalExpr("none(users, #.age > 100)", { users })).toBe(true);
    expect(await evalExpr("none(users, #.age < 18)", { users })).toBe(false);
  });

  it("evaluates filter, map, count, sum, find", async () => {
    expect(await evalExpr("map(filter(users, #.age >= 18), #.name)", { users })).toEqual([
      "Alice",
      "Cara",
    ]);
    expect(await evalExpr("count(users)", { users })).toBe(3);
    expect(await evalExpr("count(users, #.age >= 18)", { users })).toBe(2);
    expect(await evalExpr("sum([1, 2, 3, 4])")).toBe(10);
    expect(await evalExpr("sum(users, #.age)", { users })).toBe(72);
    expect(await evalExpr("find(users, #.age >= 18)", { users })).toEqual(users[0]);
    expect(await evalExpr("find(users, #.age > 100)", { users })).toBeNull();
  });

  it("evaluates nested predicates", async () => {
    const matrix = [
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ];
    expect(await evalExpr("all(matrix, any(#, # >= 3))", { matrix })).toBe(true);
    expect(await evalExpr("all(matrix, any(#, # > 5))", { matrix })).toBe(false);
    expect(
      await evalExpr('map(filter(users, any(#.roles, # == "admin")), #.name)', { users }),
    ).toEqual(["Alice"]);
    expect(await evalExpr("map(matrix, sum(#))", { matrix })).toEqual([6, 15, 24]);
  });

  it("handles empty array edge cases accurately", async () => {
    expect(await evalExpr("all([], # > 0)")).toBe(true);
    expect(await evalExpr("any([], # > 0)")).toBe(false);
    expect(await evalExpr("none([], # > 0)")).toBe(true);
    expect(await evalExpr("one([], # > 0)")).toBe(false);
    expect(await evalExpr("filter([], # > 0)")).toEqual([]);
    expect(await evalExpr("map([], # * 2)")).toEqual([]);
    expect(await evalExpr("count([])")).toBe(0);
    expect(await evalExpr("count([], # > 0)")).toBe(0);
    expect(await evalExpr("sum([])")).toBe(0);
    expect(await evalExpr("find([], # > 0)")).toBeNull();
  });
});

describe("expr-lang conformance: string builtins", () => {
  it("evaluates trim, upper, lower", async () => {
    expect(await evalExpr('trim("  hello  ")')).toBe("hello");
    expect(await evalExpr('trim("xxhelloxx", "x")')).toBe("hello");
    expect(await evalExpr('upper("Hello")')).toBe("HELLO");
    expect(await evalExpr('lower("Hello")')).toBe("hello");
  });

  it("evaluates trimPrefix and trimSuffix (expr-lang spec)", async () => {
    expect(await evalExpr('trimPrefix("hello_world", "hello_")')).toBe("world");
    expect(await evalExpr('trimPrefix("hello_world", "foo_")')).toBe("hello_world");
    expect(await evalExpr('trimSuffix("hello_world", "_world")')).toBe("hello");
    expect(await evalExpr('trimSuffix("hello_world", "_foo")')).toBe("hello_world");
  });

  it("evaluates split (2-arg and 3-arg)", async () => {
    expect(await evalExpr('split("a,b,c", ",")')).toEqual(["a", "b", "c"]);
    expect(await evalExpr('split("a,b,c", ",", 0)')).toEqual([]);
    expect(await evalExpr('split("a,b,c", ",", -1)')).toEqual(["a", "b", "c"]);
  });

  it("evaluates split with positive limit using Go/expr-lang SplitN semantics (expr-lang spec)", async () => {
    expect(await evalExpr('split("a,b,c", ",", 2)')).toEqual(["a", "b,c"]);
  });

  it("evaluates splitAfter (expr-lang spec)", async () => {
    expect(await evalExpr('splitAfter("a,b,c", ",")')).toEqual(["a,", "b,", "c"]);
    expect(await evalExpr('splitAfter("a,b,c", ",", 2)')).toEqual(["a,", "b,c"]);
  });

  it("evaluates replace (3-arg and 4-arg)", async () => {
    expect(await evalExpr('replace("foo bar foo", "foo", "baz")')).toBe("baz bar baz");
    expect(await evalExpr('replace("foo bar foo", "foo", "baz", 1)')).toBe("baz bar foo");
    expect(await evalExpr('replace("foo bar foo", "foo", "baz", 0)')).toBe("foo bar foo");
    expect(await evalExpr('replace("foo bar foo", "foo", "baz", -1)')).toBe("baz bar baz");
  });

  it("evaluates repeat (expr-lang spec)", async () => {
    expect(await evalExpr('repeat("ab", 3)')).toBe("ababab");
    expect(await evalExpr('repeat("ab", 0)')).toBe("");
  });

  it("evaluates indexOf", async () => {
    expect(await evalExpr('indexOf("banana", "an")')).toBe(1);
    expect(await evalExpr('indexOf("banana", "z")')).toBe(-1);
  });

  it("evaluates lastIndexOf (expr-lang spec)", async () => {
    expect(await evalExpr('lastIndexOf("banana", "an")')).toBe(3);
    expect(await evalExpr('lastIndexOf("banana", "z")')).toBe(-1);
  });

  it("evaluates hasPrefix and hasSuffix (expr-lang spec)", async () => {
    expect(await evalExpr('hasPrefix("hello world", "hello")')).toBe(true);
    expect(await evalExpr('hasPrefix("hello world", "world")')).toBe(false);
    expect(await evalExpr('hasSuffix("hello world", "world")')).toBe(true);
    expect(await evalExpr('hasSuffix("hello world", "hello")')).toBe(false);
  });
});

describe("expr-lang conformance: collection builtins", () => {
  it("evaluates len, first, last, flatten, sort, reverse, keys, values, concat, join", async () => {
    expect(await evalExpr('len("hello")')).toBe(5);
    expect(await evalExpr("len([1, 2, 3])")).toBe(3);
    expect(await evalExpr("len({ a: 1, b: 2 })")).toBe(2);

    expect(await evalExpr("first([10, 20, 30])")).toBe(10);
    expect(await evalExpr("first([])")).toBeNull();
    expect(await evalExpr("last([10, 20, 30])")).toBe(30);
    expect(await evalExpr("last([])")).toBeNull();

    expect(await evalExpr("flatten([[1, 2], [3, [4]]])")).toEqual([1, 2, 3, [4]]);
    expect(await evalExpr("flatten([[1, 2], [3, [4]]], 2)")).toEqual([1, 2, 3, 4]);

    expect(await evalExpr("sort([3, 1, 2])")).toEqual([1, 2, 3]);
    expect(await evalExpr('sort(["c", "a", "b"])')).toEqual(["a", "b", "c"]);
    expect(await evalExpr("reverse([1, 2, 3])")).toEqual([3, 2, 1]);

    expect(await evalExpr("keys({ a: 1, b: 2 })")).toEqual(["a", "b"]);
    expect(await evalExpr("values({ a: 1, b: 2 })")).toEqual([1, 2]);

    expect(await evalExpr("concat([1, 2], [3, 4])")).toEqual([1, 2, 3, 4]);
    expect(await evalExpr("concat([1], [2], [3])")).toEqual([1, 2, 3]);

    expect(await evalExpr('join(["a", "b", "c"], "-")')).toBe("a-b-c");
    expect(await evalExpr('join(["a", "b", "c"])')).toBe("abc");
  });

  it("evaluates sort with explicit order argument (expr-lang spec)", async () => {
    expect(await evalExpr('sort([3, 1, 2], "desc")')).toEqual([3, 2, 1]);
    expect(await evalExpr('sort([3, 1, 2], "asc")')).toEqual([1, 2, 3]);
  });

  it("evaluates take (expr-lang spec)", async () => {
    expect(await evalExpr("take([1, 2, 3, 4], 2)")).toEqual([1, 2]);
    expect(await evalExpr("take([1, 2], 5)")).toEqual([1, 2]);
    expect(await evalExpr("take([1, 2, 3], 0)")).toEqual([]);
  });

  it("evaluates uniq (expr-lang spec)", async () => {
    expect(await evalExpr("uniq([1, 2, 1, 3, 2])")).toEqual([1, 2, 3]);
    expect(await evalExpr('uniq(["a", "b", "a"])')).toEqual(["a", "b"]);
  });

  it("evaluates mean, min, max", async () => {
    expect(await evalExpr("mean([2, 4, 6])")).toBe(4);
    expect(await evalExpr("min(3, 1, 2)")).toBe(1);
    expect(await evalExpr("min([3, 1, 2])")).toBe(1);
    expect(await evalExpr("max(3, 9, 2)")).toBe(9);
    expect(await evalExpr("max([3, 9, 2])")).toBe(9);
  });

  it("evaluates median (expr-lang spec)", async () => {
    expect(await evalExpr("median([3, 1, 2])")).toBe(2);
    expect(await evalExpr("median([1, 2, 3, 4])")).toBe(2.5);
  });
});

describe("expr-lang conformance: type, math & date/time builtins", () => {
  it("evaluates int, float, string, bool, type", async () => {
    expect(await evalExpr('int("42")')).toBe(42);
    expect(await evalExpr("int(3.9)")).toBe(3);
    expect(await evalExpr('float("3.14")')).toBe(3.14);
    expect(await evalExpr("float(5)")).toBe(5);
    expect(await evalExpr("string(123)")).toBe("123");
    expect(await evalExpr("string(true)")).toBe("true");
    expect(await evalExpr('bool("true")')).toBe(true);
    expect(await evalExpr('bool("false")')).toBe(false);
    expect(await evalExpr("bool(1)")).toBe(true);
    expect(await evalExpr("bool(0)")).toBe(false);
    expect(await evalExpr("type(42)")).toBe("number");
    expect(await evalExpr('type("hi")')).toBe("string");
    expect(await evalExpr("type(true)")).toBe("boolean");
    expect(await evalExpr("type([1, 2])")).toBe("list");
    expect(await evalExpr("type({ a: 1 })")).toBe("map");
    expect(await evalExpr("type(nil)")).toBe("null");
  });

  it("evaluates abs, ceil, floor, round", async () => {
    expect(await evalExpr("abs(-42)")).toBe(42);
    expect(await evalExpr("abs(42)")).toBe(42);
    expect(await evalExpr("ceil(1.2)")).toBe(2);
    expect(await evalExpr("floor(1.8)")).toBe(1);
    expect(await evalExpr("round(1.5)")).toBe(2);
    expect(await evalExpr("round(1.4)")).toBe(1);
  });

  it("evaluates now() and duration()", async () => {
    const fixedMillis = Date.UTC(2026, 5, 1, 12, 0, 0, 0);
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

    const current = await Effect.runPromise(
      evaluate("now()", {}, EXPR_OPTS).pipe(Effect.provideService(Clock.Clock, fixedClock)),
    );
    expect(isTimestamp(current)).toBe(true);
    expect((current as Date).getTime()).toBe(fixedMillis);

    expect(await evalExpr('duration("1h30m")')).toEqual({ _tag: "Duration", millis: 5_400_000 });
    expect(await evalExpr('duration("1m") == duration("60s")')).toBe(true);
    expect(await evalExpr('duration("2m") + duration("30s") == duration("150s")')).toBe(true);
  });

  it("evaluates date() builtin (expr-lang spec)", async () => {
    const d = await evalExpr('date("2023-08-14T00:00:00Z")');
    expect(isTimestamp(d)).toBe(true);
    expect((d as Date).toISOString()).toBe("2023-08-14T00:00:00.000Z");
    expect(
      await evalExpr(
        'date("2023-08-14T00:00:00Z") + duration("24h") == date("2023-08-15T00:00:00Z")',
      ),
    ).toBe(true);
  });
});

describe("expr-lang conformance: compile & static type checking", () => {
  it("compiles once and evaluates across multiple contexts in expr dialect", async () => {
    const compiled = await Effect.runPromise(
      compile(
        '(items | filter(#.active) | map(#.price) | sum()) >= minTotal && (user?.tier ?? "free") != "banned"',
        EXPR_OPTS,
      ),
    );
    expect(compiled.dialect).toBe("expr");

    expect(
      await Effect.runPromise(
        compiled.evaluate({
          items: [
            { active: true, price: 30 },
            { active: false, price: 100 },
            { active: true, price: 25 },
          ],
          minTotal: 50,
          user: { tier: "pro" },
        }),
      ),
    ).toBe(true);

    expect(
      await Effect.runPromise(
        compiled.evaluate({
          items: [{ active: true, price: 10 }],
          minTotal: 50,
          user: null,
        }),
      ),
    ).toBe(false);
  });

  it("statically checks valid expr-lang expressions and infers types", async () => {
    const env: TypeEnv = {
      items: Type.list(Type.record({ active: Type.boolean, price: Type.number })),
      user: Type.union([Type.record({ name: Type.string }), Type.null]),
      text: Type.string,
    };

    const pipeRes = await checkExpr("items | filter(#.active) | map(#.price) | sum()", env);
    expect(pipeRes.passed).toBe(true);
    expect(pipeRes.type._tag).toBe("Number");

    const optRes = await checkExpr('user?.name ?? "anon"', env);
    expect(optRes.passed).toBe(true);
    expect(optRes.type._tag).toBe("String");

    const rangeRes = await checkExpr("3 in 1..5", env);
    expect(rangeRes.passed).toBe(true);
    expect(rangeRes.type._tag).toBe("Boolean");

    const strOpRes = await checkExpr('text startsWith "a" and text endsWith "z"', env);
    expect(strOpRes.passed).toBe(true);
    expect(strOpRes.type._tag).toBe("Boolean");
  });

  it("reports static type errors for invalid expr-lang expressions", async () => {
    const env: TypeEnv = {
      count: Type.number,
      name: Type.string,
      user: Type.record({ age: Type.number }),
    };

    const unknownId = await checkExpr("missingVar + 1", env);
    expect(unknownId.passed).toBe(false);

    const badOp = await checkExpr("count startsWith name", env);
    expect(badOp.passed).toBe(false);

    const badProp = await checkExpr("user.nonexistent", env);
    expect(badProp.passed).toBe(false);
  });

  it("statically checks piped count() and multi-arg string/collection builtins (expr-lang spec)", async () => {
    const env: TypeEnv = {
      items: Type.list(Type.record({ active: Type.boolean })),
      text: Type.string,
    };

    const countRes = await checkExpr("items | filter(#.active) | count()", env);
    expect(countRes.passed).toBe(true);
    expect(countRes.type._tag).toBe("Number");

    const trim2Res = await checkExpr('trim(text, "x")', env);
    expect(trim2Res.passed).toBe(true);

    const split3Res = await checkExpr('split(text, ",", 2)', env);
    expect(split3Res.passed).toBe(true);

    const replace4Res = await checkExpr('replace(text, "a", "b", 1)', env);
    expect(replace4Res.passed).toBe(true);

    const concat3Res = await checkExpr("concat([1], [2], [3])", env);
    expect(concat3Res.passed).toBe(true);
  });
});

describe("expr-lang conformance: errors, security & resource limits", () => {
  it("fails on division and modulo by zero", async () => {
    expect(await evalExprFail("1 / 0")).toBeInstanceOf(ExprEvalError);
    expect(await evalExprFail("1 % 0")).toBeInstanceOf(ExprEvalError);
  });

  it("fails on unknown identifier", async () => {
    expect(await evalExprFail("unknownIdent")).toBeInstanceOf(ExprEvalError);
  });

  it("fails on invalid indexing", async () => {
    expect(await evalExprFail("arr[5]", { arr: [1, 2] })).toBeInstanceOf(ExprEvalError);
    expect(await evalExprFail("arr[-5]", { arr: [1, 2] })).toBeInstanceOf(ExprEvalError);
    expect(await evalExprFail('arr["0"]', { arr: [1, 2] })).toBeInstanceOf(ExprEvalError);
    expect(await evalExprFail("m[0]", { m: { a: 1 } })).toBeInstanceOf(ExprEvalError);
    expect(await evalExprFail("x[0]", { x: null })).toBeInstanceOf(ExprEvalError);
  });

  it("blocks prototype pollution vectors", async () => {
    const ctx = { obj: { ok: 1 } };
    for (const expr of [
      "obj.__proto__",
      "obj.constructor",
      "obj.prototype",
      "obj?.__proto__",
      "obj?.constructor",
      'obj["__proto__"]',
      'obj["constructor"]',
      'obj["prototype"]',
      '{"__proto__": 1}',
      '{"constructor": 1}',
      "__proto__",
      "constructor",
      "prototype",
      "has(obj.__proto__)",
    ]) {
      const err = await evalExprFail(expr, ctx);
      expect(err, `Expected ExprEvalError for: ${expr}`).toBeInstanceOf(ExprEvalError);
    }
  });

  it("enforces resource limits", async () => {
    const stepsErr = await evalExprFail("1..100 | map(# + 1)", {}, { limits: { maxSteps: 10 } });
    expect(stepsErr).toBeInstanceOf(ExprLimitError);

    const collErr = await evalExprFail("1..50", {}, { limits: { maxCollectionSize: 10 } });
    expect(collErr).toBeInstanceOf(ExprLimitError);

    const strErr = await evalExprFail(
      '"abcdef" + "ghijkl"',
      {},
      { limits: { maxStringLength: 8 } },
    );
    expect(strErr).toBeInstanceOf(ExprLimitError);

    const regexErr = await evalExprFail(
      '"aaaaaaaaaa" matches "a+"',
      {},
      { limits: { maxRegexInputLength: 5 } },
    );
    expect(regexErr).toBeInstanceOf(ExprLimitError);

    const depthErr = await evalExprFail(
      "(".repeat(20) + "1" + ")".repeat(20),
      {},
      { limits: { maxAstDepth: 10 } },
    );
    expect(depthErr).toBeInstanceOf(ExprLimitError);

    const lenErr = await evalExprFail("1 + 2 + 3 + 4", {}, { limits: { maxExpressionLength: 5 } });
    expect(lenErr).toBeInstanceOf(ExprLimitError);
  });

  it("returns ExprParseError on malformed syntax", async () => {
    expect(await evalExprFail("")).toBeInstanceOf(ExprParseError);
    expect(await evalExprFail("(1 + 2")).toBeInstanceOf(ExprParseError);
    expect(await evalExprFail("1 + * 2")).toBeInstanceOf(ExprParseError);
  });
});
