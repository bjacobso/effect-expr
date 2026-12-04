import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  Cel,
  ExprEvalError,
  ExprLang,
  ExprParseError,
  ExprTypeError,
  Type,
  TypedExpr,
  composeExtensions,
  cond,
  exprFunction,
  functionsToExtension,
  literal,
  typedExpr,
  typedExprFromSchema,
  type ExprFunction,
} from "../src/index.js";
import {
  add,
  all,
  and,
  concat,
  contains,
  div,
  endsWith,
  eq,
  exists,
  filter,
  gt,
  gte,
  inList,
  lit,
  lt,
  lte,
  map,
  matches,
  mod,
  mul,
  neg,
  neq,
  not,
  or,
  size,
  startsWith,
  sub,
} from "../src/TypedExpr.js";

const runOk = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const runFail = async <A, E>(effect: Effect.Effect<A, E>): Promise<E> => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (result._tag === "Success") {
    throw new Error(`Expected failure, got success: ${JSON.stringify(result.success)}`);
  }
  return result.failure;
};

interface Order {
  readonly id: string;
  readonly total: number;
  readonly paid: boolean;
}

interface AppContext {
  readonly user: {
    readonly name: string;
    readonly age: number;
    readonly active: boolean;
    readonly profile: {
      readonly email: string;
      readonly tier: "free" | "pro";
    };
  };
  readonly tags: ReadonlyArray<string>;
  readonly scores: ReadonlyArray<number>;
  readonly orders: ReadonlyArray<Order>;
  readonly matrix: ReadonlyArray<ReadonlyArray<number>>;
}

const sampleContext: AppContext = {
  user: {
    name: "Alice Smith",
    age: 30,
    active: true,
    profile: {
      email: "alice@example.com",
      tier: "pro",
    },
  },
  tags: ["admin", "beta", "staff"],
  scores: [10, 25, 40, 5],
  orders: [
    { id: "o1", total: 50, paid: true },
    { id: "o2", total: 150, paid: true },
    { id: "o3", total: 200, paid: false },
  ],
  matrix: [
    [1, -2, 3],
    [-4, 5],
  ],
};

const EnvSchema = Schema.Struct({
  user: Schema.Struct({
    name: Schema.String,
    age: Schema.Number,
    active: Schema.Boolean,
    profile: Schema.Struct({
      email: Schema.String,
      tier: Schema.Literals(["free", "pro"]),
    }),
  }),
  tags: Schema.Array(Schema.String),
  scores: Schema.Array(Schema.Number),
  orders: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      total: Schema.Number,
      paid: Schema.Boolean,
    }),
  ),
});

const clampFn = exprFunction(
  "clamp",
  [Schema.Number, Schema.Number, Schema.Number],
  Schema.Number,
  (val, lo, hi) => Effect.succeed(Math.min(Math.max(val, lo), hi)),
);

const shoutFn = exprFunction("shout", [Schema.String], Schema.String, (s) =>
  Effect.succeed(`${s.toUpperCase()}!`),
);

describe("TypedExpr - ExprFunction", () => {
  it("derives BuiltinSignature from Effect Schemas", () => {
    expect(clampFn.name).toBe("clamp");
    expect(clampFn.signature).toEqual({
      args: [Type.number, Type.number, Type.number],
      returnType: Type.number,
    });
    expect(shoutFn.signature).toEqual({
      args: [Type.string],
      returnType: Type.string,
    });
  });

  it("validates arity and argument/return schemas at runtime", async () => {
    const custom = clampFn.toCustomFunction();
    expect(await runOk(custom(150, 0, 100))).toBe(100);
    expect(await runOk(custom(-5, 0, 100))).toBe(0);

    const arityErr = await runFail(custom(10, 0));
    expect(arityErr).toBeInstanceOf(ExprEvalError);
    expect(arityErr.message).toContain("expects 3 argument(s), got 2");

    const argErr = await runFail(custom("not-a-number", 0, 100));
    expect(argErr).toBeInstanceOf(ExprEvalError);
    expect(argErr.message).toContain("Invalid argument 1 for clamp()");

    const badReturn = exprFunction("broken", [Schema.Number], Schema.Number, () =>
      Effect.succeed("oops" as unknown as number),
    );
    const retErr = await runFail(badReturn.toCustomFunction()(1));
    expect(retErr).toBeInstanceOf(ExprEvalError);
    expect(retErr.message).toContain("Invalid return value from broken()");
  });

  it("converts to ExprExtension via toExtension() and functionsToExtension()", async () => {
    const ext = functionsToExtension("custom-math-str", clampFn, shoutFn);
    expect(ext.name).toBe("custom-math-str");
    expect(Object.keys(ext.functions)).toEqual(["clamp", "shout"]);
    expect(ext.types).toEqual({
      clamp: clampFn.signature,
      shout: shoutFn.signature,
    });

    const e = typedExpr<AppContext>();
    const expr = e.call(shoutFn, e.path("user.name"));
    const celResult = await runOk(
      e
        .evaluate(expr, sampleContext)
        .pipe(Effect.provide(Cel.withExtensions(shoutFn.toExtension()))),
    );
    expect(celResult).toBe("ALICE SMITH!");

    const exprLangLayer = Layer.merge(ExprLang.layer, composeExtensions(ext));
    const clampExpr = e.call(clampFn, e.path("user.age").mul(5), 0, 100);
    const exprLangResult = await runOk(
      e.evaluate(clampExpr, sampleContext).pipe(Effect.provide(exprLangLayer)),
    );
    expect(exprLangResult).toBe(100);
  });

  it("rejects invalid or duplicate function names", () => {
    expect(() => exprFunction("123bad", [], Schema.Number, () => Effect.succeed(1))).toThrow();
    expect(() => exprFunction("__proto__", [], Schema.Number, () => Effect.succeed(1))).toThrow();
    expect(() => functionsToExtension("dup", clampFn, clampFn)).toThrow(/Duplicate function name/);
  });
});

describe("TypedExpr - typedExpr<Context>() builder", () => {
  const e = typedExpr<AppContext>();

  it("evaluates nested paths, equality, ordering, and logical operators", async () => {
    const isProAdult = e
      .path("user.active")
      .and(e.path("user.age").gte(18))
      .and(e.path("user.age").lt(65))
      .and(e.path("user.profile.tier").eq("pro"))
      .and(e.path("user.name").neq("Bob"))
      .and(e.path("user.active").not().or(true));

    expect(await runOk(e.evaluate(isProAdult, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      true,
    );
    expect(
      await runOk(e.evaluate(isProAdult, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe(true);

    const ordered = e.path("user.age").gt(20).and(e.path("user.age").lte(30));
    expect(await runOk(e.evaluate(ordered, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      true,
    );
  });

  it("evaluates numeric operators", async () => {
    const calc = e.path("user.age").add(10).sub(4).mul(2).div(4).mod(10).neg();
    // (((30 + 10 - 4) * 2) / 4) % 10 = (36 * 2 / 4) % 10 = 18 % 10 = 8 -> -8
    expect(await runOk(e.evaluate(calc, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(-8);
    expect(await runOk(e.evaluate(calc, sampleContext).pipe(Effect.provide(ExprLang.layer)))).toBe(
      -8,
    );
  });

  it("evaluates string operators and size()", async () => {
    const email = e.path("user.profile.email");
    const checks = email
      .startsWith("alice")
      .and(email.endsWith(".com"))
      .and(email.contains("@example"))
      .and(email.matches("^[a-z]+@example\\.com$"))
      .and(email.size().eq(17));

    expect(await runOk(e.evaluate(checks, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      true,
    );
    expect(
      await runOk(e.evaluate(checks, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe(true);

    const greeting = e.literal("Hello, ").concat(e.path("user.name")).concat("!");
    expect(await runOk(e.evaluate(greeting, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      "Hello, Alice Smith!",
    );
  });

  it("evaluates array methods and list macros (size, contains, all, exists, filter, map)", async () => {
    const tags = e.path("tags");
    expect(
      await runOk(e.evaluate(tags.size(), sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toBe(3);
    expect(
      await runOk(
        e.evaluate(tags.contains("admin"), sampleContext).pipe(Effect.provide(Cel.layer)),
      ),
    ).toBe(true);
    expect(
      await runOk(
        e.evaluate(tags.contains("missing"), sampleContext).pipe(Effect.provide(ExprLang.layer)),
      ),
    ).toBe(false);

    const scores = e.path("scores");
    const allPositive = scores.all((s) => s.gt(0));
    const hasHigh = scores.exists((s) => s.gte(40));
    const highScores = scores.filter((s) => s.gte(20));
    const doubled = highScores.map((s) => s.mul(2));

    expect(
      await runOk(e.evaluate(allPositive, sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toBe(true);
    expect(await runOk(e.evaluate(hasHigh, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      true,
    );
    expect(
      await runOk(e.evaluate(highScores, sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toEqual([25, 40]);
    expect(
      await runOk(e.evaluate(doubled, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toEqual([50, 80]);

    // Object array macros with .get()
    const bigPaidIds = e
      .path("orders")
      .filter((o) => o.get("paid").and(o.get("total").gte(100)))
      .map((o) => o.get("id"));
    expect(
      await runOk(e.evaluate(bigPaidIds, sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toEqual(["o2"]);

    // Nested macros use distinct fresh loop variables
    const positiveMatrix = e.path("matrix").map((row) => row.filter((n) => n.gt(0)));
    expect(
      await runOk(e.evaluate(positiveMatrix, sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toEqual([[1, 3], [5]]);
  });

  it("evaluates cond() and literal() helpers and compile()", async () => {
    const label = cond(e.path("user.age").gte(18), "adult", "minor");
    const compiled = e.compile(label);

    expect(await runOk(compiled.evaluate(sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      "adult",
    );
    expect(
      await runOk(
        compiled
          .evaluate({
            ...sampleContext,
            user: { ...sampleContext.user, age: 12 },
          })
          .pipe(Effect.provide(ExprLang.layer)),
      ),
    ).toBe("minor");

    const listLit = literal([1, 2, 3]);
    expect(
      await runOk(e.evaluate(listLit.size(), sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toBe(3);
  });

  it("exposes TypedExpr namespace re-export", () => {
    expect(TypedExpr.typedExpr).toBe(typedExpr);
    expect(TypedExpr.typedExprFromSchema).toBe(typedExprFromSchema);
    expect(TypedExpr.exprFunction).toBe(exprFunction);
    expect(TypedExpr.functionsToExtension).toBe(functionsToExtension);
    expect(TypedExpr.lit).toBe(lit);
    expect(TypedExpr.and).toBe(and);
    expect(TypedExpr.or).toBe(or);
    expect(TypedExpr.not).toBe(not);
    expect(TypedExpr.eq).toBe(eq);
    expect(TypedExpr.neq).toBe(neq);
    expect(TypedExpr.lt).toBe(lt);
    expect(TypedExpr.lte).toBe(lte);
    expect(TypedExpr.gt).toBe(gt);
    expect(TypedExpr.gte).toBe(gte);
    expect(TypedExpr.add).toBe(add);
    expect(TypedExpr.sub).toBe(sub);
    expect(TypedExpr.mul).toBe(mul);
    expect(TypedExpr.div).toBe(div);
    expect(TypedExpr.mod).toBe(mod);
    expect(TypedExpr.neg).toBe(neg);
    expect(TypedExpr.concat).toBe(concat);
    expect(TypedExpr.contains).toBe(contains);
    expect(TypedExpr.startsWith).toBe(startsWith);
    expect(TypedExpr.endsWith).toBe(endsWith);
    expect(TypedExpr.matches).toBe(matches);
    expect(TypedExpr.size).toBe(size);
    expect(TypedExpr.inList).toBe(inList);
    expect(TypedExpr.all).toBe(all);
    expect(TypedExpr.exists).toBe(exists);
    expect(TypedExpr.filter).toBe(filter);
    expect(TypedExpr.map).toBe(map);
  });
});

describe("TypedExpr - standalone functional DSL combinators", () => {
  const e = typedExpr<AppContext>();
  const s = typedExprFromSchema(EnvSchema);

  it("supports .get() alias alongside .path() on typedExpr and typedExprFromSchema", async () => {
    expect(e.get("user.profile.email").ast).toEqual(e.path("user.profile.email").ast);
    expect(s.get("user.age").ast).toEqual(s.path("user.age").ast);
    expect(e.lit("hi").ast).toEqual(lit("hi").ast);

    const rule = and(gte(s.get("user.age"), 18), eq(s.get("user.profile.tier"), "pro"));
    expect(await runOk(s.evaluate(rule, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(true);
    expect(await runOk(s.evaluate(rule, sampleContext).pipe(Effect.provide(ExprLang.layer)))).toBe(
      true,
    );
  });

  it("evaluates comparison and variadic logical combinators under Cel and ExprLang", async () => {
    const eligible = and(
      e.get("user.active"),
      gte(e.get("user.age"), 18),
      lt(e.get("user.age"), 65),
      gt(e.get("user.age"), 20),
      lte(30, e.get("user.age")),
      eq(e.get("user.profile.tier"), "pro"),
      neq(e.get("user.name"), "Bob"),
      or(not(e.get("user.active")), eq(1, 2), eq(e.get("user.age"), 30)),
    );

    expect(await runOk(e.evaluate(eligible, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      true,
    );
    expect(
      await runOk(e.evaluate(eligible, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe(true);

    const denied = or(
      not(e.get("user.active")),
      lt(e.get("user.age"), 18),
      eq(e.get("user.profile.tier"), "free"),
    );
    expect(await runOk(e.evaluate(denied, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      false,
    );
    expect(
      await runOk(e.evaluate(denied, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe(false);
  });

  it("evaluates arithmetic combinators (add, sub, mul, div, mod, neg) under Cel and ExprLang", async () => {
    // -((((30 + 10) - 4) * 2 / 4) % 10) = -(18 % 10) = -8
    const calc = neg(mod(div(mul(sub(add(e.get("user.age"), 10), 4), 2), 4), 10));

    expect(await runOk(e.evaluate(calc, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(-8);
    expect(await runOk(e.evaluate(calc, sampleContext).pipe(Effect.provide(ExprLang.layer)))).toBe(
      -8,
    );

    const literalLeft = sub(100, e.get("user.age"));
    expect(
      await runOk(e.evaluate(literalLeft, sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toBe(70);
    expect(
      await runOk(e.evaluate(literalLeft, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe(70);
  });

  it("evaluates string combinators (concat, contains, startsWith, endsWith, matches, size, lit)", async () => {
    const email = e.get("user.profile.email");
    const checks = and(
      startsWith(email, "alice"),
      endsWith(email, ".com"),
      contains(email, "@example"),
      matches(email, "^[a-z]+@example\\.com$"),
      eq(size(email), 17),
    );

    expect(await runOk(e.evaluate(checks, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      true,
    );
    expect(
      await runOk(e.evaluate(checks, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe(true);

    const greeting = concat(concat(lit("Hello, "), e.get("user.name")), "!");
    expect(await runOk(e.evaluate(greeting, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      "Hello, Alice Smith!",
    );
    expect(
      await runOk(e.evaluate(greeting, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe("Hello, Alice Smith!");
  });

  it("evaluates collection combinators (size, inList, contains, all, exists, filter, map, cond)", async () => {
    const tags = e.get("tags");
    const scores = e.get("scores");

    const tagCheck = and(
      eq(size(tags), 3),
      inList("admin", tags),
      contains(tags, "staff"),
      not(inList("guest", tags)),
      inList(e.get("user.profile.tier"), ["free", "pro"]),
    );
    expect(await runOk(e.evaluate(tagCheck, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      true,
    );
    expect(
      await runOk(e.evaluate(tagCheck, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe(true);

    const allPositive = all(scores, (n) => gt(n, 0));
    const hasHigh = exists(scores, (n) => gte(n, 40));
    const highScores = filter(scores, (n) => gte(n, 20));
    const doubled = map(highScores, (n) => mul(n, 2));

    for (const layer of [Cel.layer, ExprLang.layer]) {
      expect(await runOk(e.evaluate(allPositive, sampleContext).pipe(Effect.provide(layer)))).toBe(
        true,
      );
      expect(await runOk(e.evaluate(hasHigh, sampleContext).pipe(Effect.provide(layer)))).toBe(
        true,
      );
      expect(
        await runOk(e.evaluate(highScores, sampleContext).pipe(Effect.provide(layer))),
      ).toEqual([25, 40]);
      expect(await runOk(e.evaluate(doubled, sampleContext).pipe(Effect.provide(layer)))).toEqual([
        50, 80,
      ]);
    }

    // Object list filter + map + cond composed functionally
    const bigPaidIds = map(
      filter(e.get("orders"), (o) => and(o.get("paid"), gte(o.get("total"), 100))),
      (o) => o.get("id"),
    );
    const label = cond(gt(size(bigPaidIds), 0), "vip", "standard");

    expect(
      await runOk(e.evaluate(bigPaidIds, sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toEqual(["o2"]);
    expect(
      await runOk(e.evaluate(bigPaidIds, sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toEqual(["o2"]);
    expect(await runOk(e.evaluate(label, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      "vip",
    );
    expect(await runOk(e.evaluate(label, sampleContext).pipe(Effect.provide(ExprLang.layer)))).toBe(
      "vip",
    );

    // Raw array literal input to collection combinators
    const litAllPositive = all([1, 2, 3], (n) => gt(n, 0));
    expect(
      await runOk(e.evaluate(litAllPositive, sampleContext).pipe(Effect.provide(Cel.layer))),
    ).toBe(true);
  });
});

describe("TypedExpr - typedExprFromSchema(EnvSchema)", () => {
  const s = typedExprFromSchema(EnvSchema);

  it("builds and evaluates typed expressions directly from Schema", async () => {
    const expr = s
      .path("user.name")
      .startsWith("Alice")
      .and(s.path("scores").exists((n) => n.eq(40)));
    expect(await runOk(s.evaluate(expr, sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(true);
  });

  it("checkString validates and compiles raw expression strings matching return schema", async () => {
    const compiledBool = await runOk(
      s
        .checkString('user.age >= 18 && user.profile.tier == "pro"', Schema.Boolean)
        .pipe(Effect.provide(Cel.layer)),
    );
    expect(await runOk(compiledBool.evaluate(sampleContext).pipe(Effect.provide(Cel.layer)))).toBe(
      true,
    );

    const compiledNum = await runOk(
      s.checkString("user.age + size(tags)", Schema.Number).pipe(Effect.provide(ExprLang.layer)),
    );
    expect(
      await runOk(compiledNum.evaluate(sampleContext).pipe(Effect.provide(ExprLang.layer))),
    ).toBe(33);

    const compiledWithExt = await runOk(
      s
        .checkString("clamp(user.age * 5, 0, 100)", Schema.Number)
        .pipe(Effect.provide(Cel.withExtensions(clampFn.toExtension()))),
    );
    expect(
      await runOk(
        compiledWithExt
          .evaluate(sampleContext)
          .pipe(Effect.provide(Cel.withExtensions(clampFn.toExtension()))),
      ),
    ).toBe(100);
  });

  it("checkString rejects return type mismatches with ExprTypeError", async () => {
    const err = await runFail(
      s.checkString("user.age + 1", Schema.Boolean).pipe(Effect.provide(Cel.layer)),
    );
    expect(err).toBeInstanceOf(ExprTypeError);
    if (err instanceof ExprTypeError) {
      expect(err.expected).toBe("boolean");
      expect(err.actual).toBe("number");
    }

    const strToNumErr = await runFail(
      s.checkString("user.name", Schema.Number).pipe(Effect.provide(ExprLang.layer)),
    );
    expect(strToNumErr).toBeInstanceOf(ExprTypeError);
  });

  it("checkString rejects static check diagnostics and parse errors", async () => {
    const unknownErr = await runFail(
      s.checkString("user.nonexistent", Schema.String).pipe(Effect.provide(Cel.layer)),
    );
    expect(unknownErr).toBeInstanceOf(ExprTypeError);

    const parseErr = await runFail(
      s.checkString("user.age +", Schema.Number).pipe(Effect.provide(Cel.layer)),
    );
    expect(parseErr).toBeInstanceOf(ExprParseError);
  });
});

describe("TypedExpr - compile-time type safety (@ts-expect-error)", () => {
  it("enforces paths, operators, function args, and context types at compile time", () => {
    const e = typedExpr<AppContext>();

    // Keep negative type assertions inside a non-executed function so tsc --noEmit verifies every @ts-expect-error
    const typeChecks = (
      fn: ExprFunction<readonly [typeof Schema.Number], typeof Schema.Number>,
    ) => {
      // Invalid paths
      // @ts-expect-error - invalid nested path
      e.path("user.nonexistent");
      // @ts-expect-error - invalid root path
      e.path("doesNotExist");
      // @ts-expect-error - invalid nested .get() path
      e.path("orders").map((o) => o.get("missingProp"));

      // Wrong operator receiver / operand types
      // @ts-expect-error - startsWith is only valid on string expressions
      e.path("user.age").startsWith("a");
      // @ts-expect-error - add is only valid on number expressions
      e.path("user.name").add(1);
      // @ts-expect-error - and is only valid on boolean expressions
      e.path("user.age").and(true);
      // @ts-expect-error - not is only valid on boolean expressions
      e.path("user.name").not();
      // @ts-expect-error - lt is not valid on boolean expressions
      e.path("user.active").lt(true);
      // @ts-expect-error - eq requires compatible operand type
      e.path("user.age").eq("30");
      // @ts-expect-error - array contains requires matching element type
      e.path("tags").contains(123);
      // @ts-expect-error - filter predicate must return boolean
      e.path("scores").filter((n) => n.add(1));

      // Wrong ExprFunction argument types and arity
      // @ts-expect-error - clamp expects number, not string
      e.call(clampFn, e.path("user.name"), 0, 100);
      // @ts-expect-error - clamp expects 3 arguments, not 2
      e.call(clampFn, e.path("user.age"), 0);
      // @ts-expect-error - fn expects number, not boolean
      e.call(fn, e.path("user.active"));

      // Wrong Context passed to evaluate / compile().evaluate
      const ageExpr = e.path("user.age");
      const compiledAge = e.compile(ageExpr);
      // @ts-expect-error - wrong context shape
      e.evaluate(ageExpr, { wrong: true });
      // @ts-expect-error - wrong context shape on compiled expression
      compiledAge.evaluate({ user: { name: "Alice" } });

      // Standalone combinators & .get() negative type checks
      const s = typedExprFromSchema(EnvSchema);
      // @ts-expect-error - invalid nested .get() path on typedExpr
      e.get("user.missing");
      // @ts-expect-error - invalid root .get() path on typedExprFromSchema
      s.get("doesNotExist");
      // @ts-expect-error - eq rejects mismatched types (number vs string)
      eq(e.get("user.age"), "admin");
      // @ts-expect-error - eq rejects mismatched types (string literal vs number expr)
      eq("admin", e.get("user.age"));
      // @ts-expect-error - neq rejects mismatched types (number vs boolean)
      neq(e.get("user.age"), false);
      // @ts-expect-error - lt rejects non-ordered boolean type
      lt(e.get("user.active"), true);
      // @ts-expect-error - gt rejects mismatched ordered types (number vs string)
      gt(e.get("user.age"), "18");
      // @ts-expect-error - and requires boolean operands
      and(e.get("user.age"), true);
      // @ts-expect-error - and requires at least 2 arguments
      and(e.get("user.active"));
      // @ts-expect-error - or requires boolean operands
      or(true, e.get("user.name"));
      // @ts-expect-error - not requires boolean operand
      not(e.get("user.age"));
      // @ts-expect-error - add requires number operands
      add(e.get("user.name"), 1);
      // @ts-expect-error - sub requires number operands
      sub(1, e.get("user.active"));
      // @ts-expect-error - neg requires number operand
      neg(e.get("user.name"));
      // @ts-expect-error - concat requires string operands
      concat(e.get("user.age"), "x");
      // @ts-expect-error - startsWith requires string operands
      startsWith(e.get("user.age"), "a");
      // @ts-expect-error - endsWith requires string suffix
      endsWith(e.get("user.name"), 5);
      // @ts-expect-error - matches requires string target
      matches(e.get("user.active"), ".*");
      // @ts-expect-error - contains on array requires matching element type
      contains(e.get("tags"), 123);
      // @ts-expect-error - contains rejects non-string/non-array target
      contains(e.get("user.age"), "a");
      // @ts-expect-error - inList requires item matching list element type
      inList(123, e.get("tags"));
      // @ts-expect-error - inList rejects mismatched expr item and list element type
      inList(e.get("user.age"), e.get("tags"));
      // @ts-expect-error - size requires string or array
      size(e.get("user.age"));
      // @ts-expect-error - all predicate must return boolean
      all(e.get("scores"), (n) => add(n, 1));
      // @ts-expect-error - exists requires array target
      exists(e.get("user.age"), () => lit(true));
      // @ts-expect-error - filter predicate must return boolean
      filter(e.get("scores"), (n) => add(n, 1));
    };

    expect(typeof typeChecks).toBe("function");
  });
});
