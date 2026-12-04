import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { analyze, analyzeAst } from "../src/Analyze.js";
import type { Expr } from "../src/Ast.js";
import { check, checkAst } from "../src/Check.js";
import { envFromSchema, fromSchema } from "../src/Schema.js";
import { Type, formatType } from "../src/Type.js";

const span = { start: 0, end: 1 };

describe("Schema", () => {
  it("converts primitive, literal, unknown, and any schemas", () => {
    expect(fromSchema(Schema.String)).toEqual(Type.string);
    expect(fromSchema(Schema.Number)).toEqual(Type.number);
    expect(fromSchema(Schema.Boolean)).toEqual(Type.boolean);
    expect(fromSchema(Schema.Null)).toEqual(Type.null);
    expect(fromSchema(Schema.Unknown)).toEqual(Type.any);
    expect(fromSchema(Schema.Any)).toEqual(Type.any);
    expect(fromSchema(Schema.Literal("admin"))).toEqual(Type.literal("admin"));
    expect(fromSchema(Schema.Literal(42))).toEqual(Type.literal(42));
    expect(fromSchema(Schema.Literals(["admin", "editor"]))).toEqual(
      Type.union([Type.literal("admin"), Type.literal("editor")]),
    );
  });

  it("converts structs with optional fields, arrays, tuples, records, and unions", () => {
    const UserSchema = Schema.Struct({
      id: Schema.String,
      age: Schema.Number,
      nickname: Schema.optional(Schema.String),
      tags: Schema.Array(Schema.String),
      pair: Schema.Tuple([Schema.String, Schema.Number]),
      scores: Schema.Record(Schema.String, Schema.Number),
      status: Schema.NullOr(Schema.Literals(["active", "suspended"])),
    });

    const projected = fromSchema(UserSchema);
    expect(projected._tag).toBe("Record");
    if (projected._tag === "Record") {
      expect(projected.fields["id"]).toEqual(Type.string);
      expect(projected.fields["age"]).toEqual(Type.number);
      expect(projected.fields["nickname"]).toEqual(Type.string);
      expect(projected.optional?.has("nickname")).toBe(true);
      expect(projected.optional?.has("id")).toBe(false);
      expect(projected.fields["tags"]).toEqual(Type.list(Type.string));
      expect(projected.fields["pair"]).toEqual(Type.list(Type.union([Type.string, Type.number])));
      expect(projected.fields["scores"]).toEqual(Type.map(Type.string, Type.number));
      expect(projected.fields["status"]).toEqual(
        Type.union([Type.literal("active"), Type.literal("suspended"), Type.null]),
      );
    }
  });

  it("converts Date, DateFromString, Duration, refinements, and recursive schemas", () => {
    expect(fromSchema(Schema.Date)).toEqual(Type.timestamp);
    expect(fromSchema(Schema.DateFromString)).toEqual(Type.timestamp);
    expect(fromSchema(Schema.Duration)).toEqual(Type.duration);

    const NonEmptyString = Schema.String.pipe(Schema.check(Schema.isNonEmpty()));
    expect(fromSchema(NonEmptyString)).toEqual(Type.string);

    interface Tree {
      readonly value: number;
      readonly children: ReadonlyArray<Tree>;
    }
    const TreeSchema: Schema.Schema<Tree> = Schema.Struct({
      value: Schema.Number,
      children: Schema.Array(Schema.suspend(() => TreeSchema)),
    });
    const treeType = fromSchema(TreeSchema);
    expect(treeType._tag).toBe("Record");
    if (treeType._tag === "Record") {
      expect(treeType.fields["value"]).toEqual(Type.number);
      expect(treeType.fields["children"]).toEqual(Type.list(Type.any));
    }
  });

  it("extracts TypeEnv from top-level Struct schema", () => {
    const EnvSchema = Schema.Struct({
      user: Schema.Struct({
        name: Schema.String,
        age: Schema.Number,
      }),
      createdAt: Schema.DateFromString,
      note: Schema.optional(Schema.String),
    });

    const env = envFromSchema(EnvSchema);
    expect(env["user"]).toEqual(
      Type.record({
        name: Type.string,
        age: Type.number,
      }),
    );
    expect(env["createdAt"]).toEqual(Type.timestamp);
    expect(env["note"]).toEqual(Type.union([Type.string, Type.null]));
  });
});

describe("Analyze", () => {
  it("extracts roots, dotted property paths, and functions while excluding macro-bound variables", () => {
    const ast: Expr = {
      _tag: "Binary",
      op: "&&",
      left: {
        _tag: "Binary",
        op: "==",
        left: {
          _tag: "Member",
          object: {
            _tag: "Member",
            object: { _tag: "Identifier", name: "user", span },
            property: "profile",
            optional: false,
            span,
          },
          property: "role",
          optional: false,
          span,
        },
        right: { _tag: "StringLiteral", value: "admin", span },
        span,
      },
      right: {
        _tag: "Macro",
        name: "all",
        target: { _tag: "Identifier", name: "items", span },
        variable: "x",
        predicate: {
          _tag: "Binary",
          op: ">",
          left: {
            _tag: "Member",
            object: { _tag: "Identifier", name: "x", span },
            property: "price",
            optional: false,
            span,
          },
          right: {
            _tag: "Call",
            callee: "minPrice",
            args: [{ _tag: "Identifier", name: "currency", span }],
            span,
          },
          span,
        },
        span,
      },
      span,
    };

    const result = analyzeAst(ast);
    expect(result.roots).toEqual(["user", "items", "currency"]);
    expect(result.paths).toEqual(["user.profile.role", "items", "currency"]);
    expect(result.functions).toEqual(["minPrice"]);
  });

  it("analyzes parsed expressions in both cel and expr dialects", async () => {
    const celResult = await Effect.runPromise(
      analyze(`user.age >= 18 && items.exists(it, it.sku == targetSku) && size(user.roles) > 0`, {
        dialect: "cel",
      }),
    );
    expect(celResult.roots).toEqual(["user", "items", "targetSku"]);
    expect(celResult.paths).toContain("user.age");
    expect(celResult.paths).toContain("user.roles");
    expect(celResult.paths).toContain("targetSku");
    expect(celResult.roots).not.toContain("it");
    expect(celResult.functions).toEqual(["size"]);

    const exprResult = await Effect.runPromise(
      analyze(`user?.profile?.role == "admin" and len(tags) > 0`, {
        dialect: "expr",
      }),
    );
    expect(exprResult.roots).toEqual(["user", "tags"]);
    expect(exprResult.paths).toEqual(["user.profile.role", "tags"]);
    expect(exprResult.functions).toEqual(["len"]);
  });

  it("walks Slice, unary +, and binary ** nodes", async () => {
    const sliceFull = await Effect.runPromise(
      analyze(`items[startIdx:endIdx]`, { dialect: "expr" }),
    );
    expect(sliceFull.roots).toEqual(["items", "startIdx", "endIdx"]);

    const sliceOpen = await Effect.runPromise(analyze(`items[:limit]`, { dialect: "expr" }));
    expect(sliceOpen.roots).toEqual(["items", "limit"]);

    const sliceAll = await Effect.runPromise(analyze(`items[:]`, { dialect: "expr" }));
    expect(sliceAll.roots).toEqual(["items"]);

    const ops = await Effect.runPromise(analyze(`+base ** exp`, { dialect: "expr" }));
    expect(ops.roots).toEqual(["base", "exp"]);
  });
});

describe("Check", () => {
  const EnvSchema = Schema.Struct({
    user: Schema.Struct({
      name: Schema.String,
      age: Schema.Number,
      roles: Schema.Array(Schema.String),
      profile: Schema.NullOr(
        Schema.Struct({
          nickname: Schema.optional(Schema.String),
          verified: Schema.Boolean,
        }),
      ),
    }),
    items: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        price: Schema.Number,
        active: Schema.Boolean,
      }),
    ),
    createdAt: Schema.Date,
    ttl: Schema.Duration,
  });

  it("typechecks valid CEL expressions against a Schema", async () => {
    const res = await Effect.runPromise(
      check(`user.age >= 18 && user.roles.exists(r, r == "admin") && has(user.name)`, EnvSchema, {
        dialect: "cel",
      }),
    );
    expect(res.passed).toBe(true);
    expect(res.diagnostics).toEqual([]);
    expect(res.type).toEqual(Type.boolean);
  });

  it("catches unknown identifiers and unknown record properties", async () => {
    const unknownId = await Effect.runPromise(
      check(`missingVar > 0`, EnvSchema, { dialect: "cel" }),
    );
    expect(unknownId.passed).toBe(false);
    expect(unknownId.diagnostics[0]?.message).toContain('Unknown identifier "missingVar"');

    const relaxed = await Effect.runPromise(
      check(`missingVar > 0`, EnvSchema, {
        dialect: "cel",
        strictUnknownIdentifiers: false,
      }),
    );
    expect(relaxed.passed).toBe(true);

    const unknownProp = await Effect.runPromise(
      check(`user.nonExistent == "x"`, EnvSchema, { dialect: "cel" }),
    );
    expect(unknownProp.passed).toBe(false);
    expect(unknownProp.diagnostics[0]?.message).toContain('Unknown property "nonExistent"');
  });

  it("catches operator type mismatches in both cel and expr dialects", async () => {
    const addMismatch = await Effect.runPromise(
      check(`user.name + user.age`, EnvSchema, { dialect: "cel" }),
    );
    expect(addMismatch.passed).toBe(false);
    expect(addMismatch.diagnostics[0]?.message).toContain('Operator "+"');

    const nonBoolLogical = await Effect.runPromise(
      check(`user.age && true`, EnvSchema, { dialect: "cel" }),
    );
    expect(nonBoolLogical.passed).toBe(false);
    expect(nonBoolLogical.diagnostics[0]?.message).toContain("boolean");

    const nonBoolCond = await Effect.runPromise(
      check(`user.name ? 1 : 2`, EnvSchema, { dialect: "expr" }),
    );
    expect(nonBoolCond.passed).toBe(false);
    expect(nonBoolCond.diagnostics[0]?.message).toContain("Conditional test");

    const celEqMismatch = await Effect.runPromise(
      check(`user.name == user.age`, EnvSchema, { dialect: "cel" }),
    );
    expect(celEqMismatch.passed).toBe(false);

    const exprEqCrossType = await Effect.runPromise(
      check(`user.name == user.age`, EnvSchema, { dialect: "expr" }),
    );
    expect(exprEqCrossType.passed).toBe(true);
  });

  it("types macro targets, element variables, and outputs", async () => {
    const mapped = await Effect.runPromise(
      check(`items.map(it, it.name)`, EnvSchema, { dialect: "cel" }),
    );
    expect(mapped.passed).toBe(true);
    expect(mapped.type).toEqual(Type.list(Type.string));

    const filtered = await Effect.runPromise(
      check(`items.filter(it, it.active && it.price > 10)`, EnvSchema, { dialect: "cel" }),
    );
    expect(filtered.passed).toBe(true);
    expect(filtered.type._tag).toBe("List");

    const badMacroField = await Effect.runPromise(
      check(`items.all(it, it.unknownField > 0)`, EnvSchema, { dialect: "cel" }),
    );
    expect(badMacroField.passed).toBe(false);
    expect(badMacroField.diagnostics[0]?.message).toContain('Unknown property "unknownField"');

    const badTarget = await Effect.runPromise(
      check(`user.age.all(x, x > 0)`, EnvSchema, { dialect: "cel" }),
    );
    expect(badTarget.passed).toBe(false);
    expect(badTarget.diagnostics[0]?.message).toContain('Macro "all" requires a list');

    const exprPipe = await Effect.runPromise(
      check(`items | filter(#.active) | map(#.price) | sum()`, EnvSchema, { dialect: "expr" }),
    );
    expect(exprPipe.passed).toBe(true);
    expect(exprPipe.type).toEqual(Type.number);
  });

  it("handles optional chaining (?.) producing nullable union and (??) narrowing out null", async () => {
    const optionalChain = await Effect.runPromise(
      check(`user.profile?.verified`, EnvSchema, { dialect: "expr" }),
    );
    expect(optionalChain.passed).toBe(true);
    expect(formatType(optionalChain.type)).toBe("boolean | null");

    const coalesced = await Effect.runPromise(
      check(`(user.profile?.nickname ?? "anonymous") + "!"`, EnvSchema, { dialect: "expr" }),
    );
    expect(coalesced.passed).toBe(true);
    expect(coalesced.type).toEqual(Type.string);

    const uncoalesced = await Effect.runPromise(
      check(`user.profile?.nickname + "!"`, EnvSchema, { dialect: "expr" }),
    );
    expect(uncoalesced.passed).toBe(false);

    const directOnNullable = await Effect.runPromise(
      check(`user.profile.verified`, EnvSchema, { dialect: "expr" }),
    );
    expect(directOnNullable.passed).toBe(false);
    expect(directOnNullable.diagnostics[0]?.message).toContain("nullable");
  });

  it("checks builtin functions, timestamp/duration arithmetic, and custom functions", async () => {
    const tsAdd = await Effect.runPromise(check(`createdAt + ttl`, EnvSchema, { dialect: "cel" }));
    expect(tsAdd.passed).toBe(true);
    expect(tsAdd.type).toEqual(Type.timestamp);

    const builtins = await Effect.runPromise(
      check(`size(user.roles) + user.name.split(",").size()`, EnvSchema, { dialect: "cel" }),
    );
    expect(builtins.passed).toBe(true);
    expect(builtins.type).toEqual(Type.number);

    const customOk = await Effect.runPromise(
      check(`isFeatureEnabled("dark-mode", user.age)`, EnvSchema, {
        dialect: "cel",
        functions: {
          isFeatureEnabled: {
            args: [Type.string, Type.number],
            returnType: Type.boolean,
          },
        },
      }),
    );
    expect(customOk.passed).toBe(true);
    expect(customOk.type).toEqual(Type.boolean);

    const customBadArg = await Effect.runPromise(
      check(`isFeatureEnabled(123, user.age)`, EnvSchema, {
        dialect: "cel",
        functions: {
          isFeatureEnabled: {
            args: [Type.string, Type.number],
            returnType: Type.boolean,
          },
        },
      }),
    );
    expect(customBadArg.passed).toBe(false);
    expect(customBadArg.diagnostics[0]?.message).toContain("Invalid argument 1");
  });

  it("supports checkAst directly with TypeEnv", async () => {
    const ast: Expr = {
      _tag: "Binary",
      op: "+",
      left: { _tag: "Identifier", name: "a", span },
      right: { _tag: "Identifier", name: "b", span },
      span,
    };

    const ok = await Effect.runPromise(checkAst(ast, { a: Type.number, b: Type.number }));
    expect(ok.passed).toBe(true);
    expect(ok.type).toEqual(Type.number);

    const err = await Effect.runPromise(checkAst(ast, { a: Type.string, b: Type.number }));
    expect(err.passed).toBe(false);
  });

  it("checks Slice expressions on lists, strings, and any", async () => {
    const env = {
      arr: Type.list(Type.string),
      str: Type.string,
      dynVal: Type.any,
      num: Type.number,
    };

    const listSlice = await Effect.runPromise(check(`arr[1:3]`, env, { dialect: "expr" }));
    expect(listSlice.passed).toBe(true);
    expect(listSlice.type).toEqual(Type.list(Type.string));

    const openSlices = await Effect.runPromise(check(`arr[:2]`, env, { dialect: "expr" }));
    expect(openSlices.passed).toBe(true);
    expect(openSlices.type).toEqual(Type.list(Type.string));

    const strSlice = await Effect.runPromise(check(`str[1:]`, env, { dialect: "expr" }));
    expect(strSlice.passed).toBe(true);
    expect(strSlice.type).toEqual(Type.string);

    const fullSlice = await Effect.runPromise(check(`str[:]`, env, { dialect: "expr" }));
    expect(fullSlice.passed).toBe(true);
    expect(fullSlice.type).toEqual(Type.string);

    const dynSlice = await Effect.runPromise(check(`dynVal[0:num]`, env, { dialect: "expr" }));
    expect(dynSlice.passed).toBe(true);
    expect(dynSlice.type).toEqual(Type.any);

    const badTarget = await Effect.runPromise(check(`num[0:1]`, env, { dialect: "expr" }));
    expect(badTarget.passed).toBe(false);
    expect(badTarget.diagnostics[0]?.message).toContain("Cannot slice");

    const badStart = await Effect.runPromise(check(`arr["a":2]`, env, { dialect: "expr" }));
    expect(badStart.passed).toBe(false);
    expect(badStart.diagnostics[0]?.message).toContain("Slice start index");

    const badEnd = await Effect.runPromise(check(`arr[0:"b"]`, env, { dialect: "expr" }));
    expect(badEnd.passed).toBe(false);
    expect(badEnd.diagnostics[0]?.message).toContain("Slice end index");
  });

  it("checks unary + and binary ** / ^ operators", async () => {
    const env = { x: Type.number, s: Type.string, d: Type.any };

    const unaryPlusNum = await Effect.runPromise(check(`+x`, env, { dialect: "expr" }));
    expect(unaryPlusNum.passed).toBe(true);
    expect(unaryPlusNum.type).toEqual(Type.number);

    const unaryPlusDyn = await Effect.runPromise(check(`+d`, env, { dialect: "expr" }));
    expect(unaryPlusDyn.passed).toBe(true);
    expect(unaryPlusDyn.type).toEqual(Type.any);

    const unaryPlusBad = await Effect.runPromise(check(`+s`, env, { dialect: "expr" }));
    expect(unaryPlusBad.passed).toBe(false);
    expect(unaryPlusBad.diagnostics[0]?.message).toContain('Unary "+"');

    const powNum = await Effect.runPromise(check(`x ** 2`, env, { dialect: "expr" }));
    expect(powNum.passed).toBe(true);
    expect(powNum.type).toEqual(Type.number);

    const caretPow = await Effect.runPromise(check(`2 ^ x`, env, { dialect: "expr" }));
    expect(caretPow.passed).toBe(true);
    expect(caretPow.type).toEqual(Type.number);

    const powDyn = await Effect.runPromise(check(`d ** 2`, env, { dialect: "expr" }));
    expect(powDyn.passed).toBe(true);
    expect(powDyn.type).toEqual(Type.any);

    const powBad = await Effect.runPromise(check(`s ** 2`, env, { dialect: "expr" }));
    expect(powBad.passed).toBe(false);
    expect(powBad.diagnostics[0]?.message).toContain('Operator "**"');
  });

  it("checks piped 0-arg count() and multi-arity builtins", async () => {
    const pipedCount = await Effect.runPromise(
      check(`items | filter(#.active) | count()`, EnvSchema, { dialect: "expr" }),
    );
    expect(pipedCount.passed).toBe(true);
    expect(pipedCount.type).toEqual(Type.number);

    const directCount = await Effect.runPromise(
      check(`count(items)`, EnvSchema, { dialect: "expr" }),
    );
    expect(directCount.passed).toBe(true);
    expect(directCount.type).toEqual(Type.number);

    const badCount = await Effect.runPromise(
      check(`count(user.age)`, EnvSchema, { dialect: "expr" }),
    );
    expect(badCount.passed).toBe(false);

    const trim1 = await Effect.runPromise(check(`trim(user.name)`, EnvSchema, { dialect: "expr" }));
    expect(trim1.passed).toBe(true);
    expect(trim1.type).toEqual(Type.string);

    const trim2 = await Effect.runPromise(
      check(`trim(user.name, "x")`, EnvSchema, { dialect: "expr" }),
    );
    expect(trim2.passed).toBe(true);
    expect(trim2.type).toEqual(Type.string);

    const split3 = await Effect.runPromise(
      check(`split(user.name, ",", 2)`, EnvSchema, { dialect: "expr" }),
    );
    expect(split3.passed).toBe(true);
    expect(split3.type).toEqual(Type.list(Type.string));

    const replace4 = await Effect.runPromise(
      check(`replace(user.name, "a", "b", 1)`, EnvSchema, { dialect: "expr" }),
    );
    expect(replace4.passed).toBe(true);
    expect(replace4.type).toEqual(Type.string);

    const concat3 = await Effect.runPromise(
      check(`concat([1], [2], ["three"])`, EnvSchema, { dialect: "expr" }),
    );
    expect(concat3.passed).toBe(true);
    expect(concat3.type).toEqual(Type.list(Type.union([Type.number, Type.string])));

    const concatTooFew = await Effect.runPromise(
      check(`concat([1])`, EnvSchema, { dialect: "expr" }),
    );
    expect(concatTooFew.passed).toBe(false);
  });

  it("checks CEL dyn() and timestamp selector methods with optional timezone", async () => {
    const dynRes = await Effect.runPromise(check(`dyn(user.age)`, EnvSchema, { dialect: "cel" }));
    expect(dynRes.passed).toBe(true);
    expect(dynRes.type).toEqual(Type.any);

    for (const method of [
      "getDate",
      "getDayOfMonth",
      "getDayOfWeek",
      "getDayOfYear",
      "getFullYear",
      "getHours",
      "getMinutes",
      "getMonth",
      "getSeconds",
    ]) {
      const noTz = await Effect.runPromise(
        check(`createdAt.${method}()`, EnvSchema, { dialect: "cel" }),
      );
      expect(noTz.passed, `${method}() should pass`).toBe(true);
      expect(noTz.type).toEqual(Type.number);

      const withTz = await Effect.runPromise(
        check(`createdAt.${method}("America/Los_Angeles")`, EnvSchema, { dialect: "cel" }),
      );
      expect(withTz.passed, `${method}(tz) should pass`).toBe(true);
      expect(withTz.type).toEqual(Type.number);

      const badTz = await Effect.runPromise(
        check(`createdAt.${method}(123)`, EnvSchema, { dialect: "cel" }),
      );
      expect(badTz.passed, `${method}(123) should fail`).toBe(false);
    }

    const durHours = await Effect.runPromise(
      check(`ttl.getHours()`, EnvSchema, { dialect: "cel" }),
    );
    expect(durHours.passed).toBe(true);
    expect(durHours.type).toEqual(Type.number);

    const durHoursTz = await Effect.runPromise(
      check(`ttl.getHours("UTC")`, EnvSchema, { dialect: "cel" }),
    );
    expect(durHoursTz.passed).toBe(false);
  });

  it("checks new expr-lang string, collection, and date builtins", async () => {
    const env = {
      s: Type.string,
      nums: Type.list(Type.number),
      tags: Type.list(Type.string),
    };

    const checks: ReadonlyArray<readonly [string, ReturnType<typeof formatType>]> = [
      ['trimPrefix(s, "pre_")', "string"],
      ['trimSuffix(s, "_suf")', "string"],
      ['splitAfter(s, ",")', "list<string>"],
      ['splitAfter(s, ",", 2)', "list<string>"],
      ["repeat(s, 3)", "string"],
      ['lastIndexOf(s, "a")', "number"],
      ['hasPrefix(s, "a")', "boolean"],
      ['hasSuffix(s, "z")', "boolean"],
      ["sort(nums)", "list<number>"],
      ['sort(nums, "desc")', "list<number>"],
      ["take(tags, 2)", "list<string>"],
      ["uniq(tags)", "list<string>"],
      ["median(nums)", "number"],
      ['date("2023-08-14T00:00:00Z")', "timestamp"],
      ['date("2023-08-14", "2006-01-02")', "timestamp"],
    ];

    for (const [expr, expectedType] of checks) {
      const res = await Effect.runPromise(check(expr, env, { dialect: "expr" }));
      expect(res.passed, `${expr} should pass`).toBe(true);
      expect(formatType(res.type)).toBe(expectedType);
    }

    const badRepeat = await Effect.runPromise(check(`repeat(s, "3")`, env, { dialect: "expr" }));
    expect(badRepeat.passed).toBe(false);

    const badTake = await Effect.runPromise(check(`take(tags, "2")`, env, { dialect: "expr" }));
    expect(badTake.passed).toBe(false);

    const badMedian = await Effect.runPromise(check(`median(tags)`, env, { dialect: "expr" }));
    expect(badMedian.passed).toBe(false);

    const badSortDir = await Effect.runPromise(check(`sort(nums, 1)`, env, { dialect: "expr" }));
    expect(badSortDir.passed).toBe(false);
  });
});
