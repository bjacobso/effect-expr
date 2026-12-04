import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { Cel, Engine, ExprLang, toCel, toExprLang, typedExpr, type Ast } from "../src/index.js";

const runOk = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const celRoundTrip = async (
  source: string,
  context: Readonly<Record<string, unknown>> = {},
): Promise<{ readonly printed: string; readonly value: unknown }> => {
  const ast1 = await runOk(Cel.parse(source));
  const val1 = await runOk(Cel.evaluateAst(ast1, context));
  const printed = Cel.print(ast1);
  const ast2 = await runOk(Cel.parse(printed));
  const val2 = await runOk(Cel.evaluateAst(ast2, context));
  expect(val2).toEqual(val1);
  expect(Cel.print(ast2)).toBe(printed);
  return { printed, value: val1 };
};

const exprRoundTrip = async (
  source: string,
  context: Readonly<Record<string, unknown>> = {},
): Promise<{ readonly printed: string; readonly value: unknown }> => {
  const ast1 = await runOk(ExprLang.parse(source));
  const val1 = await runOk(ExprLang.evaluateAst(ast1, context));
  const printed = ExprLang.print(ast1);
  const ast2 = await runOk(ExprLang.parse(printed));
  const val2 = await runOk(ExprLang.evaluateAst(ast2, context));
  expect(val2).toEqual(val1);
  expect(ExprLang.print(ast2)).toBe(printed);
  return { printed, value: val1 };
};

const baseCtx = {
  a: 10,
  b: 3,
  c: 2,
  flag: true,
  other: false,
  maybe: null,
  name: "hello_world",
  nums: [1, 2, 3, 4],
  matrix: [
    [1, 2],
    [3, 4],
  ],
  user: {
    name: "Ada",
    age: 36,
    roles: ["admin", "dev"],
    "first-name": "Ada",
    profile: { bio: "mathematician" },
  },
  emptyUser: { name: "Bob", profile: null },
  dict: { a: 1, b: 2 },
};

describe("Cel.print / toCel", () => {
  it("exports toCel as an alias for Cel.print", () => {
    expect(toCel).toBe(Cel.print);
  });

  it("round-trips literals and escaped strings", async () => {
    expect((await celRoundTrip("null")).printed).toBe("null");
    expect((await celRoundTrip("true")).printed).toBe("true");
    expect((await celRoundTrip("false")).printed).toBe("false");
    expect((await celRoundTrip("42")).printed).toBe("42");
    expect((await celRoundTrip("3.14")).printed).toBe("3.14");
    expect((await celRoundTrip("1.0")).printed).toBe("1.0");

    // Preserve float semantics (1.0 / 0 == Infinity in CEL, whereas 1 / 0 fails)
    const divFloat = await celRoundTrip("1.0 / 0");
    expect(divFloat.printed).toBe("1.0 / 0");
    expect(divFloat.value).toBe(Number.POSITIVE_INFINITY);

    const escaped = await celRoundTrip('"line1\\nline2\\t\\"quoted\\"\\\\end\\x00"');
    expect(escaped.value).toBe('line1\nline2\t"quoted"\\end\x00');
  });

  it("round-trips unary, binary, precedence, and associativity", async () => {
    await celRoundTrip("!flag", baseCtx);
    await celRoundTrip("-a", baseCtx);
    await celRoundTrip("-(-a)", baseCtx);
    await celRoundTrip("!(a > b && flag)", baseCtx);
    await celRoundTrip("a + b * c", baseCtx);
    await celRoundTrip("(a + b) * c", baseCtx);
    await celRoundTrip("a - (b - c)", baseCtx);
    await celRoundTrip("a - b - c", baseCtx);
    await celRoundTrip("a / (b * c)", baseCtx);
    await celRoundTrip("a % b", baseCtx);
    await celRoundTrip("flag || other && false", baseCtx);
    await celRoundTrip("(flag || other) && false", baseCtx);
    await celRoundTrip("a == 10 && b != 4 && c < 3 && c <= 2 && a > 5 && a >= 10", baseCtx);
    await celRoundTrip('"admin" in user.roles', baseCtx);
    await celRoundTrip('!("guest" in user.roles)', baseCtx);

    const minimal = await celRoundTrip("a + b * c", baseCtx);
    expect(minimal.printed).toBe("a + b * c");
    const grouped = await celRoundTrip("(a + b) * c", baseCtx);
    expect(grouped.printed).toBe("(a + b) * c");
  });

  it("round-trips conditionals, members, backtick keys, indexing, lists, maps, and calls", async () => {
    await celRoundTrip("flag ? a : b", baseCtx);
    await celRoundTrip("(flag ? other : true) ? a : b", baseCtx);
    await celRoundTrip("other ? 1 : flag ? 2 : 3", baseCtx);
    await celRoundTrip("user.name", baseCtx);
    await celRoundTrip("user.`first-name`", baseCtx);
    await celRoundTrip("nums[1]", baseCtx);
    await celRoundTrip('dict["a"]', baseCtx);
    await celRoundTrip("[]", baseCtx);
    await celRoundTrip("[1, a + b, user.name]", baseCtx);
    await celRoundTrip("{}", baseCtx);
    await celRoundTrip('{"k": 1, "v": [true, false]}', baseCtx);
    await celRoundTrip("size(nums)", baseCtx);
    await celRoundTrip('name.startsWith("hello")', baseCtx);
    await celRoundTrip('("ab" + "cd").size()', baseCtx);
  });

  it("round-trips all CEL macros", async () => {
    expect((await celRoundTrip("has(user.name)", baseCtx)).printed).toBe("has(user.name)");
    expect((await celRoundTrip("nums.all(x, x > 0)", baseCtx)).printed).toBe("nums.all(x, x > 0)");
    expect((await celRoundTrip("nums.exists(x, x == 3)", baseCtx)).printed).toBe(
      "nums.exists(x, x == 3)",
    );
    expect((await celRoundTrip("nums.exists_one(x, x > 3)", baseCtx)).printed).toBe(
      "nums.exists_one(x, x > 3)",
    );
    expect((await celRoundTrip("nums.filter(x, x > 2)", baseCtx)).printed).toBe(
      "nums.filter(x, x > 2)",
    );
    expect((await celRoundTrip("nums.map(x, x * 2)", baseCtx)).printed).toBe("nums.map(x, x * 2)");
    expect((await celRoundTrip("nums.map(x, x > 1, x * 10)", baseCtx)).printed).toBe(
      "nums.map(x, x > 1, x * 10)",
    );
  });

  it("accepts { ast } duck-typed objects including TypedExpression", () => {
    const e = typedExpr<{ readonly age: number; readonly active: boolean }>();
    const expr = e.get("age").gte(18).and(e.get("active").eq(true));
    expect(Cel.print(expr)).toBe("age >= 18 && active == true");
    expect(toCel({ ast: expr.ast })).toBe("age >= 18 && active == true");
  });

  it("handles synthetic negative NumberLiteral with proper parenthesization", async () => {
    const negLit: Ast.Expr = {
      _tag: "Member",
      object: { _tag: "NumberLiteral", value: -5, span: { start: 0, end: 0 } },
      property: "foo",
      optional: false,
      span: { start: 0, end: 0 },
    };
    expect(Cel.print(negLit)).toBe("(-5).foo");
  });
});

describe("ExprLang.print / toExprLang", () => {
  it("exports toExprLang as an alias for ExprLang.print", () => {
    expect(toExprLang).toBe(ExprLang.print);
  });

  it("round-trips literals and escaped strings", async () => {
    expect((await exprRoundTrip("nil")).printed).toBe("nil");
    expect((await exprRoundTrip("null")).printed).toBe("nil");
    expect((await exprRoundTrip("true")).printed).toBe("true");
    expect((await exprRoundTrip("false")).printed).toBe("false");
    expect((await exprRoundTrip("42")).printed).toBe("42");
    expect((await exprRoundTrip("1.0")).printed).toBe("1.0");
    const escaped = await exprRoundTrip('"a\\nb\\tc\\"d\\\\e\\x00"');
    expect(escaped.value).toBe('a\nb\tc"d\\e\x00');
  });

  it("round-trips expr-lang operators, precedence, and associativity", async () => {
    await exprRoundTrip("!flag", baseCtx);
    await exprRoundTrip("-a", baseCtx);
    await exprRoundTrip("+a", baseCtx);
    await exprRoundTrip("-(-a)", baseCtx);
    await exprRoundTrip("maybe ?? a", baseCtx);
    await exprRoundTrip("maybe ?? nil ?? b", baseCtx);
    await exprRoundTrip("1..4", baseCtx);
    await exprRoundTrip("2 ** 3 ** 2", baseCtx);
    await exprRoundTrip("(2 ** 3) ** 2", baseCtx);
    await exprRoundTrip("(-2) ** 3", baseCtx);
    await exprRoundTrip("-(2 ** 3)", baseCtx);
    await exprRoundTrip("2 ** -1", baseCtx);
    await exprRoundTrip('"guest" not in user.roles', baseCtx);
    await exprRoundTrip('name contains "world"', baseCtx);
    await exprRoundTrip('name startsWith "hello"', baseCtx);
    await exprRoundTrip('name endsWith "world"', baseCtx);
    await exprRoundTrip('name matches "^hello_.*$"', baseCtx);
    await exprRoundTrip("a + b * c", baseCtx);
    await exprRoundTrip("(a + b) * c", baseCtx);
    await exprRoundTrip("a - (b - c)", baseCtx);
  });

  it("round-trips conditionals, optional member/index, slicing, pipe, lists, maps, calls", async () => {
    await exprRoundTrip("flag ? a : b", baseCtx);
    await exprRoundTrip("user?.profile?.bio", baseCtx);
    await exprRoundTrip("emptyUser?.profile?.bio", baseCtx);
    await exprRoundTrip("nums?.[1]", baseCtx);
    await exprRoundTrip("maybe?.[0]", baseCtx);
    await exprRoundTrip("nums[:]", baseCtx);
    await exprRoundTrip("nums[1:]", baseCtx);
    await exprRoundTrip("nums[:3]", baseCtx);
    await exprRoundTrip("nums[1:3]", baseCtx);
    await exprRoundTrip('name | upper() | trimPrefix("HELLO_")', baseCtx);
    await exprRoundTrip("[1, 2, 3]", baseCtx);
    await exprRoundTrip('{"a": 1, "b": 2}', baseCtx);
    await exprRoundTrip('trimPrefix(name, "hello_")', baseCtx);
  });

  it("round-trips all expr-lang functional and method macros", async () => {
    expect((await exprRoundTrip("has(user.name)", baseCtx)).printed).toBe("has(user.name)");
    expect((await exprRoundTrip("all(nums, # > 0)", baseCtx)).printed).toBe("all(nums, # > 0)");
    expect((await exprRoundTrip("any(nums, # == 3)", baseCtx)).printed).toBe("any(nums, # == 3)");
    expect((await exprRoundTrip("one(nums, # > 3)", baseCtx)).printed).toBe("one(nums, # > 3)");
    expect((await exprRoundTrip("none(nums, # < 0)", baseCtx)).printed).toBe("none(nums, # < 0)");
    expect((await exprRoundTrip("filter(nums, # > 2)", baseCtx)).printed).toBe(
      "filter(nums, # > 2)",
    );
    expect((await exprRoundTrip("map(nums, # * 2)", baseCtx)).printed).toBe("map(nums, # * 2)");
    expect((await exprRoundTrip("count(nums)", baseCtx)).printed).toBe("count(nums)");
    expect((await exprRoundTrip("count(nums, # > 2)", baseCtx)).printed).toBe("count(nums, # > 2)");
    expect((await exprRoundTrip("sum(nums)", baseCtx)).printed).toBe("sum(nums)");
    expect((await exprRoundTrip("sum(nums, # * 2)", baseCtx)).printed).toBe("sum(nums, # * 2)");
    expect((await exprRoundTrip("find(nums, # > 2)", baseCtx)).printed).toBe("find(nums, # > 2)");

    // Method-style macros with explicit variable also round-trip cleanly
    expect((await exprRoundTrip("nums.filter(x, x > 2)", baseCtx)).printed).toBe(
      "nums.filter(x, x > 2)",
    );
    expect((await exprRoundTrip("nums.map(x, x > 1, x * 10)", baseCtx)).printed).toBe(
      "nums.map(x, x > 1, x * 10)",
    );
  });

  it("accepts { ast } duck-typed objects including TypedExpression", () => {
    const e = typedExpr<{ readonly age: number; readonly name: string }>();
    const expr = e.get("age").gt(20).and(e.get("name").eq("Ada"));
    expect(ExprLang.print(expr)).toBe('age > 20 && name == "Ada"');
    expect(toExprLang({ ast: expr.ast })).toBe('age > 20 && name == "Ada"');
  });
});

describe("Engine.print with Cel.layer vs ExprLang.layer", () => {
  it("prints the same Ast.Expr into dialect-specific syntax", async () => {
    const nullAst = await runOk(ExprLang.parse("nil"));
    const celNull = await runOk(Engine.print(nullAst).pipe(Effect.provide(Cel.layer)));
    const exprNull = await runOk(Engine.print(nullAst).pipe(Effect.provide(ExprLang.layer)));
    expect(celNull).toBe("null");
    expect(exprNull).toBe("nil");

    const filterAst = await runOk(ExprLang.parse("filter(nums, # > 2)"));
    const celFilter = await runOk(Engine.print(filterAst).pipe(Effect.provide(Cel.layer)));
    const exprFilter = await runOk(Engine.print(filterAst).pipe(Effect.provide(ExprLang.layer)));
    expect(celFilter).toBe("nums.filter(x, x > 2)");
    expect(exprFilter).toBe("filter(nums, # > 2)");

    // Both printed forms evaluate identically in their respective dialects
    expect(await runOk(Cel.evaluate(celFilter, baseCtx))).toEqual([3, 4]);
    expect(await runOk(ExprLang.evaluate(exprFilter, baseCtx))).toEqual([3, 4]);
  });

  it("translates expr-lang operators when printed with Cel.layer", async () => {
    const cases: ReadonlyArray<string> = [
      '"guest" not in user.roles',
      'name contains "world"',
      'name startsWith "hello"',
      'name endsWith "world"',
      'name matches "^hello"',
      "maybe ?? a",
      "none(nums, # < 0)",
      "count(nums, # > 2)",
    ];

    for (const src of cases) {
      const ast = await runOk(ExprLang.parse(src));
      const celOut = await runOk(Engine.print(ast).pipe(Effect.provide(Cel.layer)));
      const exprOut = await runOk(Engine.print(ast).pipe(Effect.provide(ExprLang.layer)));

      const celVal = await runOk(Cel.evaluate(celOut, baseCtx));
      const exprVal = await runOk(ExprLang.evaluate(exprOut, baseCtx));
      expect(celVal).toEqual(exprVal);
    }
  });

  it("accepts { ast } duck-typed objects in Engine.print", async () => {
    const e = typedExpr<{ readonly x: number | null }>();
    const expr = e.get("x").eq(null);
    expect(await runOk(Engine.print(expr).pipe(Effect.provide(Cel.layer)))).toBe("x == null");
    expect(await runOk(Engine.print(expr).pipe(Effect.provide(ExprLang.layer)))).toBe("x == nil");
  });
});
