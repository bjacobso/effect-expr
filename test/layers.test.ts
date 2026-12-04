import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import {
  Cel,
  CelLayer,
  Engine,
  ExprLang,
  ExprLangLayer,
  Type,
  composeExtensions,
  extendDialect,
  type ExprExtension,
} from "../src/index.js";

const runOk = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const runFail = async <A, E>(effect: Effect.Effect<A, E>): Promise<E> => {
  const result = await Effect.runPromise(Effect.result(effect));
  if (result._tag === "Success") {
    throw new Error(`Expected failure, got success: ${JSON.stringify(result.success)}`);
  }
  return result.failure;
};

const mathExt: ExprExtension = {
  name: "math-ext",
  functions: {
    doubleNum: (x) => Effect.succeed(typeof x === "number" ? x * 2 : 0),
  },
  types: {
    doubleNum: { args: [Type.number], returnType: Type.number },
  },
};

const stringExt: ExprExtension = {
  name: "string-ext",
  functions: {
    shout: (s) => Effect.succeed(typeof s === "string" ? `${s.toUpperCase()}!` : ""),
  },
  types: {
    shout: { args: [Type.string], returnType: Type.string },
  },
};

describe("Engine with Cel.layer", () => {
  it("supports parse, evaluate, evaluateAst, compile, check, checkAst, partialEval", async () => {
    const ast = await runOk(Engine.parse('dyn(x) == "ok"').pipe(Effect.provide(Cel.layer)));
    expect(ast._tag).toBe("Binary");

    const evalRes = await runOk(
      Engine.evaluate('timestamp("2025-01-15T10:30:00Z").getFullYear() == 2025').pipe(
        Effect.provide(Cel.layer),
      ),
    );
    expect(evalRes).toBe(true);

    const evalAstRes = await runOk(
      Engine.evaluateAst(ast, { x: "ok" }).pipe(Effect.provide(CelLayer)),
    );
    expect(evalAstRes).toBe(true);

    const compiled = await runOk(Engine.compile("x + 1").pipe(Effect.provide(Cel.layer)));
    expect(compiled.dialect).toBe("cel");
    expect(await runOk(compiled.evaluate({ x: 41 }))).toBe(42);

    const checkRes = await runOk(
      Engine.check("timestamp(ts).getFullYear()", { ts: Type.string }).pipe(
        Effect.provide(Cel.layer),
      ),
    );
    expect(checkRes.passed).toBe(true);
    expect(checkRes.type).toEqual(Type.number);

    const checkAstRes = await runOk(
      Engine.checkAst(ast, { x: Type.string }).pipe(Effect.provide(Cel.layer)),
    );
    expect(checkAstRes.passed).toBe(true);
    expect(checkAstRes.type).toEqual(Type.boolean);

    const partialAst = await runOk(
      Engine.partialEval("a + b + c", { a: 10, b: 20 }).pipe(Effect.provide(Cel.layer)),
    );
    expect(partialAst._tag).toBe("Binary");
    const finalVal = await runOk(
      Engine.evaluateAst(partialAst, { c: 5 }).pipe(Effect.provide(Cel.layer)),
    );
    expect(finalVal).toBe(35);
  });

  it("enforces CEL dialect rules in Engine.check", async () => {
    const res = await runOk(Engine.check('1 == "1"', {}).pipe(Effect.provide(Cel.layer)));
    expect(res.passed).toBe(false);
    expect(res.diagnostics.length).toBeGreaterThan(0);
  });
});

describe("Engine with ExprLang.layer", () => {
  it("supports parse, evaluate, evaluateAst, compile, check, checkAst, partialEval", async () => {
    const ast = await runOk(
      Engine.parse('trimPrefix(name, "Mr. ")').pipe(Effect.provide(ExprLang.layer)),
    );
    expect(ast._tag).toBe("Call");

    const evalRes = await runOk(
      Engine.evaluate('trimPrefix("hello_world", "hello_")').pipe(Effect.provide(ExprLang.layer)),
    );
    expect(evalRes).toBe("world");

    const evalAstRes = await runOk(
      Engine.evaluateAst(ast, { name: "Mr. Smith" }).pipe(Effect.provide(ExprLangLayer)),
    );
    expect(evalAstRes).toBe("Smith");

    const compiled = await runOk(Engine.compile("a and b").pipe(Effect.provide(ExprLang.layer)));
    expect(compiled.dialect).toBe("expr");
    expect(await runOk(compiled.evaluate({ a: true, b: false }))).toBe(false);
    expect(await runOk(compiled.evaluate({ a: true, b: true }))).toBe(true);

    const checkRes = await runOk(
      Engine.check('trimPrefix(s, "pre_")', { s: Type.string }).pipe(
        Effect.provide(ExprLang.layer),
      ),
    );
    expect(checkRes.passed).toBe(true);
    expect(checkRes.type).toEqual(Type.string);

    const checkAstRes = await runOk(
      Engine.checkAst(ast, { name: Type.string }).pipe(Effect.provide(ExprLang.layer)),
    );
    expect(checkAstRes.passed).toBe(true);
    expect(checkAstRes.type).toEqual(Type.string);

    const partialAst = await runOk(
      Engine.partialEval('trimPrefix(prefix, "a_") + suffix', { prefix: "a_foo" }).pipe(
        Effect.provide(ExprLang.layer),
      ),
    );
    const finalVal = await runOk(
      Engine.evaluateAst(partialAst, { suffix: "_bar" }).pipe(Effect.provide(ExprLang.layer)),
    );
    expect(finalVal).toBe("foo_bar");
  });
});

describe("Dialect isolation", () => {
  it("rejects expr-lang builtins (trimPrefix) under Cel.layer and Cel helpers", async () => {
    const runtimeErr = await runFail(
      Engine.evaluate('trimPrefix("abc", "a")').pipe(Effect.provide(Cel.layer)),
    );
    expect(runtimeErr._tag).toBe("ExprEvalError");
    expect(runtimeErr.message).toContain("Unknown function: trimPrefix");

    const directRuntimeErr = await runFail(Cel.evaluate('trimPrefix("abc", "a")'));
    expect(directRuntimeErr._tag).toBe("ExprEvalError");
    expect(directRuntimeErr.message).toContain("Unknown function: trimPrefix");

    const checkRes = await runOk(
      Engine.check('trimPrefix("abc", "a")', {}).pipe(Effect.provide(Cel.layer)),
    );
    expect(checkRes.passed).toBe(false);
    expect(checkRes.diagnostics[0]?.message).toContain('Unknown function "trimPrefix"');

    const directCheckRes = await runOk(Cel.check('trimPrefix("abc", "a")', {}));
    expect(directCheckRes.passed).toBe(false);
  });

  it("rejects CEL builtins (dyn) under ExprLang.layer and ExprLang helpers", async () => {
    const runtimeErr = await runFail(
      Engine.evaluate("dyn(42)").pipe(Effect.provide(ExprLang.layer)),
    );
    expect(runtimeErr._tag).toBe("ExprEvalError");
    expect(runtimeErr.message).toContain("Unknown function: dyn");

    const directRuntimeErr = await runFail(ExprLang.evaluate("dyn(42)"));
    expect(directRuntimeErr._tag).toBe("ExprEvalError");
    expect(directRuntimeErr.message).toContain("Unknown function: dyn");

    const checkRes = await runOk(Engine.check("dyn(42)", {}).pipe(Effect.provide(ExprLang.layer)));
    expect(checkRes.passed).toBe(false);
    expect(checkRes.diagnostics[0]?.message).toContain('Unknown function "dyn"');

    const directCheckRes = await runOk(ExprLang.check("dyn(42)", {}));
    expect(directCheckRes.passed).toBe(false);
  });
});

describe("Direct dialect helpers", () => {
  it("evaluates, compiles, checks, partially evaluates, and analyzes with Cel.*", async () => {
    expect(await runOk(Cel.evaluate("dyn(1) + 2"))).toBe(3);

    const ast = await runOk(Cel.parse("x * 2"));
    expect(await runOk(Cel.evaluateAst(ast, { x: 21 }))).toBe(42);

    const compiled = await runOk(Cel.compile("size(items)"));
    expect(compiled.dialect).toBe("cel");
    expect(await runOk(compiled.evaluate({ items: [1, 2, 3] }))).toBe(3);

    const checked = await runOk(Cel.check("duration(d)", { d: Type.string }));
    expect(checked.passed).toBe(true);
    expect(checked.type).toEqual(Type.duration);

    const checkedAst = await runOk(Cel.checkAst(ast, { x: Type.number }));
    expect(checkedAst.passed).toBe(true);
    expect(checkedAst.type).toEqual(Type.number);

    const partial = await runOk(Cel.partialEval(ast, { x: 5 }));
    expect(partial._tag).toBe("NumberLiteral");
    if (partial._tag === "NumberLiteral") {
      expect(partial.value).toBe(10);
    }

    const analysis = await runOk(Cel.analyze("user.age >= 18 && size(user.roles) > 0"));
    expect(analysis.roots).toEqual(["user"]);
    expect(analysis.functions).toEqual(["size"]);
  });

  it("evaluates, compiles, checks, partially evaluates, and analyzes with ExprLang.*", async () => {
    expect(await runOk(ExprLang.evaluate('upper(trim("  hello  "))'))).toBe("HELLO");

    const ast = await runOk(ExprLang.parse('s | lower() | trimSuffix("!")'));
    expect(await runOk(ExprLang.evaluateAst(ast, { s: "HELLO!" }))).toBe("hello");

    const compiled = await runOk(ExprLang.compile("sum(nums)"));
    expect(compiled.dialect).toBe("expr");
    expect(await runOk(compiled.evaluate({ nums: [1, 2, 3, 4] }))).toBe(10);

    const checked = await runOk(ExprLang.check("sort(nums)", { nums: Type.list(Type.number) }));
    expect(checked.passed).toBe(true);
    expect(checked.type).toEqual(Type.list(Type.number));

    const checkedAst = await runOk(ExprLang.checkAst(ast, { s: Type.string }));
    expect(checkedAst.passed).toBe(true);
    expect(checkedAst.type).toEqual(Type.string);

    const partial = await runOk(ExprLang.partialEval(ast, { s: "HI!" }));
    expect(partial._tag).toBe("StringLiteral");
    if (partial._tag === "StringLiteral") {
      expect(partial.value).toBe("hi");
    }

    const analysis = await runOk(ExprLang.analyze('trimPrefix(item.name, "a_")'));
    expect(analysis.roots).toEqual(["item"]);
    expect(analysis.functions).toEqual(["trimPrefix"]);
  });
});

describe("Extension composition via withExtensions", () => {
  it("merges multiple extensions cleanly in Cel.withExtensions for runtime and static check", async () => {
    const layer = Cel.withExtensions(mathExt, stringExt);

    const evalRes = await runOk(
      Engine.evaluate('shout("hi") + " " + string(doubleNum(21))').pipe(Effect.provide(layer)),
    );
    expect(evalRes).toBe("HI! 42");

    const checkValid = await runOk(
      Engine.check("shout(name) + string(doubleNum(n))", {
        name: Type.string,
        n: Type.number,
      }).pipe(Effect.provide(layer)),
    );
    expect(checkValid.passed).toBe(true);
    expect(checkValid.type).toEqual(Type.string);

    const checkInvalid = await runOk(
      Engine.check("doubleNum(name)", { name: Type.string }).pipe(Effect.provide(layer)),
    );
    expect(checkInvalid.passed).toBe(false);
    expect(checkInvalid.diagnostics[0]?.message).toContain('Invalid argument 1 for "doubleNum"');

    // Dialect isolation still holds when extensions are added
    const isolatedErr = await runFail(
      Engine.evaluate('trimPrefix("abc", "a")').pipe(Effect.provide(layer)),
    );
    expect(isolatedErr._tag).toBe("ExprEvalError");
  });

  it("merges multiple extensions cleanly in ExprLang.withExtensions for runtime and static check", async () => {
    const layer = ExprLang.withExtensions(mathExt, stringExt);

    const evalRes = await runOk(
      Engine.evaluate('shout(trimPrefix("a_ok", "a_")) + " " + string(doubleNum(7))').pipe(
        Effect.provide(layer),
      ),
    );
    expect(evalRes).toBe("OK! 14");

    const checkValid = await runOk(
      Engine.check("doubleNum(n) > 10 and size(shout(s)) > 0", {
        n: Type.number,
        s: Type.string,
      }).pipe(Effect.provide(layer)),
    );
    expect(checkValid.passed).toBe(true);
    expect(checkValid.type).toEqual(Type.boolean);

    const checkInvalid = await runOk(
      Engine.check("shout(n)", { n: Type.number }).pipe(Effect.provide(layer)),
    );
    expect(checkInvalid.passed).toBe(false);
    expect(checkInvalid.diagnostics[0]?.message).toContain('Invalid argument 1 for "shout"');

    // Dialect isolation still holds when extensions are added
    const isolatedErr = await runFail(Engine.evaluate("dyn(1)").pipe(Effect.provide(layer)));
    expect(isolatedErr._tag).toBe("ExprEvalError");
  });

  it("supports direct composeExtensions and extendDialect helpers", async () => {
    const customLayer = extendDialect(Cel.dialect, mathExt, stringExt);
    expect(await runOk(Engine.evaluate('shout("go")').pipe(Effect.provide(customLayer)))).toBe(
      "GO!",
    );

    const extOnly = composeExtensions(mathExt, stringExt);
    expect(
      await runOk(Cel.evaluate('shout("ok") + string(doubleNum(3))').pipe(Effect.provide(extOnly))),
    ).toBe("OK!6");

    const checked = await runOk(Cel.check("doubleNum(3)", {}).pipe(Effect.provide(extOnly)));
    expect(checked.passed).toBe(true);
    expect(checked.type).toEqual(Type.number);
  });
});
