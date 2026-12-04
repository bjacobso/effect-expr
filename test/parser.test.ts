import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import type { Expr } from "../src/Ast.js";
import type { ExprLimitError, ExprParseError } from "../src/Diagnostic.js";
import { tokenize } from "../src/Lexer.js";
import { withLimits } from "../src/Limits.js";
import { parse, type ParseOptions } from "../src/Parser.js";

const parseOk = (source: string, options?: ParseOptions): Expr =>
  Effect.runSync(parse(source, options));

const parseErr = (source: string, options?: ParseOptions): ExprParseError | ExprLimitError => {
  const exit = Effect.runSyncExit(parse(source, options));
  if (Exit.isSuccess(exit)) {
    throw new Error(`Expected parse failure for: ${source}`);
  }
  const err = exit.cause.reasons[0];
  if (err === undefined || err._tag !== "Fail") {
    throw new Error(`Expected Fail cause for: ${source}`);
  }
  return err.error;
};

describe("Lexer", () => {
  it("tokenizes numbers: int, float, leading-dot float, scientific, hex", () => {
    const tokens = Effect.runSync(tokenize("42 3.14 .5 1e5 2.5E-3 1e+2 0x1f 0XFF"));
    const nums = tokens.filter((t) => t.kind === "Number");
    expect(nums.map((t) => t.value)).toEqual([
      "42",
      "3.14",
      ".5",
      "1e5",
      "2.5E-3",
      "1e+2",
      "0x1f",
      "0XFF",
    ]);
    expect(nums[0]?.span).toEqual({ start: 0, end: 2 });
    expect(nums[1]?.span).toEqual({ start: 3, end: 7 });
  });

  it("does not consume '..' as a decimal point in ranges", () => {
    const tokens = Effect.runSync(tokenize("1..5"));
    expect(tokens.map((t) => [t.kind, t.value])).toEqual([
      ["Number", "1"],
      ["DotDot", ".."],
      ["Number", "5"],
      ["EOF", ""],
    ]);
  });

  it("tokenizes quoted strings with escapes and raw strings", () => {
    const tokens = Effect.runSync(
      tokenize(String.raw`"a\nb\tc\r\\\"\'" 'hi\u0041' r"raw\n\t" r'raw2\'`),
    );
    const strs = tokens.filter((t) => t.kind === "String");
    expect(strs.map((t) => t.value)).toEqual([
      "a\nb\tc\r\\\"'",
      "hiA",
      String.raw`raw\n\t`,
      "raw2\\",
    ]);
  });

  it("skips line and block comments", () => {
    const tokens = Effect.runSync(tokenize("1 + // comment\n 2 /* block */ + 3"));
    expect(tokens.map((t) => t.kind)).toEqual([
      "Number",
      "Plus",
      "Number",
      "Plus",
      "Number",
      "EOF",
    ]);
  });

  it("handles dialect-specific keywords", () => {
    const exprTokens = Effect.runSync(
      tokenize("nil and or not contains startsWith endsWith matches #", { dialect: "expr" }),
    );
    expect(exprTokens.map((t) => t.kind)).toEqual([
      "Null",
      "And",
      "Or",
      "Not",
      "Contains",
      "StartsWith",
      "EndsWith",
      "Matches",
      "Self",
      "EOF",
    ]);

    const celTokens = Effect.runSync(
      tokenize("null true false in contains startsWith endsWith matches", { dialect: "cel" }),
    );
    expect(celTokens.map((t) => t.kind)).toEqual([
      "Null",
      "True",
      "False",
      "In",
      "Identifier",
      "Identifier",
      "Identifier",
      "Identifier",
      "EOF",
    ]);
  });

  it("rejects invalid escapes, unterminated strings, and unknown characters with spans", () => {
    const err1 = parseErr('"unterminated');
    expect(err1._tag).toBe("ExprParseError");
    expect(err1.span).toEqual({ start: 0, end: 13 });

    const err2 = parseErr('"bad\\q"');
    expect(err2._tag).toBe("ExprParseError");
    expect(err2.span).toEqual({ start: 4, end: 6 });

    const err3 = parseErr('"bad\\u12z4"');
    expect(err3._tag).toBe("ExprParseError");

    const err4 = parseErr("a @ b");
    expect(err4._tag).toBe("ExprParseError");
    expect(err4.span).toEqual({ start: 2, end: 3 });

    const err5 = parseErr("0x");
    expect(err5._tag).toBe("ExprParseError");
  });

  it("enforces maxExpressionLength", () => {
    const err = parseErr("1 + 2 + 3 + 4", { limits: { maxExpressionLength: 5 } });
    expect(err._tag).toBe("ExprLimitError");
    if (err._tag === "ExprLimitError") {
      expect(err.limit).toBe("maxExpressionLength");
      expect(err.actual).toBe(13);
      expect(err.max).toBe(5);
    }
  });

  it("tokenizes underscore separators, binary, and octal numbers", () => {
    const tokens = Effect.runSync(tokenize("1_000 3.14_15 0xFF_FF 0b1010 0B1111_0000 0o77 0O1_0"));
    const nums = tokens.filter((t) => t.kind === "Number");
    expect(nums.map((t) => t.value)).toEqual([
      "1_000",
      "3.14_15",
      "0xFF_FF",
      "0b1010",
      "0B1111_0000",
      "0o77",
      "0O1_0",
    ]);
    expect(parseErr("0b")._tag).toBe("ExprParseError");
    expect(parseErr("0o")._tag).toBe("ExprParseError");
  });

  it("tokenizes triple-quoted strings, raw strings, and full CEL escapes", () => {
    const tokens = Effect.runSync(
      tokenize(`'''hello''' """world""" r"""""" r'''''' R'''a\\nb''' R"""c\\td"""`, {
        dialect: "cel",
      }),
    );
    const strs = tokens.filter((t) => t.kind === "String").map((t) => t.value);
    expect(strs).toEqual(["hello", "world", "", "", String.raw`a\nb`, String.raw`c\td`]);

    // Line-ending normalization in multiline strings vs escaped \r\n
    expect(parseOk("'''a\r\nb\rc'''", { dialect: "cel" })).toMatchObject({
      _tag: "StringLiteral",
      value: "a\nb\nc",
    });
    expect(parseOk("r'''a\r\nb\rc'''", { dialect: "cel" })).toMatchObject({
      _tag: "StringLiteral",
      value: "a\nb\nc",
    });
    expect(parseOk(String.raw`''' \r\n '''`, { dialect: "cel" })).toMatchObject({
      _tag: "StringLiteral",
      value: " \r\n ",
    });

    // Full CEL escape sequences
    expect(
      parseOk(String.raw`"\a\b\f\n\r\t\v\"\'\`\\\?\x41\X42\u0043\U0001f431\000\012\177"`, {
        dialect: "cel",
      }),
    ).toMatchObject({
      _tag: "StringLiteral",
      value: "\x07\b\f\n\r\t\v\"'`\\?ABC🐱\x00\x0a\x7f",
    });

    // Invalid CEL escapes
    expect(parseErr(String.raw`"\x4"`, { dialect: "cel" })._tag).toBe("ExprParseError");
    expect(parseErr(String.raw`"\xZZ"`, { dialect: "cel" })._tag).toBe("ExprParseError");
    expect(parseErr(String.raw`"\uD800"`, { dialect: "cel" })._tag).toBe("ExprParseError");
    expect(parseErr(String.raw`"\U00110000"`, { dialect: "cel" })._tag).toBe("ExprParseError");
    expect(parseErr(String.raw`"\0"`, { dialect: "cel" })._tag).toBe("ExprParseError");
    expect(parseErr(String.raw`"\400"`, { dialect: "cel" })._tag).toBe("ExprParseError");
  });

  it("tokenizes backticks as raw strings in expr and quoted identifiers in CEL", () => {
    expect(parseOk("`hello\\nworld`", { dialect: "expr" })).toMatchObject({
      _tag: "StringLiteral",
      value: String.raw`hello\nworld`,
    });
    expect(parseOk("`line1\nline2`", { dialect: "expr" })).toMatchObject({
      _tag: "StringLiteral",
      value: "line1\nline2",
    });
    expect(parseErr("`standalone`", { dialect: "cel" })._tag).toBe("ExprParseError");
  });
});

describe("Parser — shared syntax (both dialects)", () => {
  for (const dialect of ["expr", "cel"] as const) {
    it(`[${dialect}] parses literals, lists, and maps`, () => {
      expect(parseOk("null", { dialect })).toMatchObject({ _tag: "NullLiteral" });
      expect(parseOk("true", { dialect })).toMatchObject({ _tag: "BooleanLiteral", value: true });
      expect(parseOk("false", { dialect })).toMatchObject({ _tag: "BooleanLiteral", value: false });
      expect(parseOk("0x1f", { dialect })).toMatchObject({ _tag: "NumberLiteral", value: 31 });
      expect(parseOk("1e3", { dialect })).toMatchObject({ _tag: "NumberLiteral", value: 1000 });
      expect(parseOk('"hello"', { dialect })).toMatchObject({
        _tag: "StringLiteral",
        value: "hello",
      });

      const list = parseOk("[1, 2, 3]", { dialect });
      expect(list._tag).toBe("List");
      if (list._tag === "List") {
        expect(list.elements).toHaveLength(3);
      }

      const map = parseOk('{ a: 1, "b": 2 }', { dialect });
      expect(map._tag).toBe("Map");
      if (map._tag === "Map") {
        expect(map.entries).toHaveLength(2);
        expect(map.entries[0]?.key).toMatchObject({ _tag: "StringLiteral", value: "a" });
        expect(map.entries[1]?.key).toMatchObject({ _tag: "StringLiteral", value: "b" });
      }
    });

    it(`[${dialect}] enforces operator precedence and associativity`, () => {
      // 1 + 2 * 3 -> 1 + (2 * 3)
      const arith = parseOk("1 + 2 * 3", { dialect });
      expect(arith).toMatchObject({
        _tag: "Binary",
        op: "+",
        left: { _tag: "NumberLiteral", value: 1 },
        right: {
          _tag: "Binary",
          op: "*",
          left: { _tag: "NumberLiteral", value: 2 },
          right: { _tag: "NumberLiteral", value: 3 },
        },
      });

      // a || b && c -> a || (b && c)
      const logic = parseOk("a || b && c", { dialect });
      expect(logic).toMatchObject({
        _tag: "Binary",
        op: "||",
        left: { _tag: "Identifier", name: "a" },
        right: {
          _tag: "Binary",
          op: "&&",
          left: { _tag: "Identifier", name: "b" },
          right: { _tag: "Identifier", name: "c" },
        },
      });

      // Right-associative ternary: a ? b : c ? d : e
      const tern = parseOk("a ? b : c ? d : e", { dialect });
      expect(tern).toMatchObject({
        _tag: "Conditional",
        test: { _tag: "Identifier", name: "a" },
        consequent: { _tag: "Identifier", name: "b" },
        alternate: {
          _tag: "Conditional",
          test: { _tag: "Identifier", name: "c" },
          consequent: { _tag: "Identifier", name: "d" },
          alternate: { _tag: "Identifier", name: "e" },
        },
      });

      // Unary binds tighter than binary, looser than postfix: -a.b + !c
      const unary = parseOk("-a.b + !c", { dialect });
      expect(unary).toMatchObject({
        _tag: "Binary",
        op: "+",
        left: {
          _tag: "Unary",
          op: "-",
          operand: {
            _tag: "Member",
            object: { _tag: "Identifier", name: "a" },
            property: "b",
            optional: false,
          },
        },
        right: {
          _tag: "Unary",
          op: "!",
          operand: { _tag: "Identifier", name: "c" },
        },
      });
    });

    it(`[${dialect}] parses member, index, function call, and method call`, () => {
      const expr = parseOk('users[0].name.startsWith("A")', { dialect });
      expect(expr).toMatchObject({
        _tag: "Call",
        callee: "startsWith",
        receiver: {
          _tag: "Member",
          property: "name",
          optional: false,
          object: {
            _tag: "Index",
            optional: false,
            object: { _tag: "Identifier", name: "users" },
            index: { _tag: "NumberLiteral", value: 0 },
          },
        },
        args: [{ _tag: "StringLiteral", value: "A" }],
      });

      const call = parseOk("size(items)", { dialect });
      expect(call).toMatchObject({
        _tag: "Call",
        callee: "size",
        args: [{ _tag: "Identifier", name: "items" }],
      });
    });
  }
});

describe("Parser — CEL dialect", () => {
  it("parses all CEL macros into Macro AST nodes", () => {
    expect(parseOk("items.all(x, x > 0)", { dialect: "cel" })).toMatchObject({
      _tag: "Macro",
      name: "all",
      target: { _tag: "Identifier", name: "items" },
      variable: "x",
      predicate: { _tag: "Binary", op: ">" },
    });

    expect(parseOk("items.exists(x, x == 1)", { dialect: "cel" })).toMatchObject({
      _tag: "Macro",
      name: "exists",
      variable: "x",
    });

    expect(parseOk("items.exists_one(x, x == 1)", { dialect: "cel" })).toMatchObject({
      _tag: "Macro",
      name: "exists_one",
      variable: "x",
    });

    expect(parseOk("items.filter(x, x > 0)", { dialect: "cel" })).toMatchObject({
      _tag: "Macro",
      name: "filter",
      variable: "x",
    });

    const map2 = parseOk("items.map(x, x * 2)", { dialect: "cel" });
    expect(map2).toMatchObject({
      _tag: "Macro",
      name: "map",
      variable: "x",
      predicate: { _tag: "Binary", op: "*" },
    });
    if (map2._tag === "Macro") {
      expect(map2.transform).toBeUndefined();
    }

    const map3 = parseOk("items.map(x, x > 0, x * 2)", { dialect: "cel" });
    expect(map3).toMatchObject({
      _tag: "Macro",
      name: "map",
      variable: "x",
      predicate: { _tag: "Binary", op: ">" },
      transform: { _tag: "Binary", op: "*" },
    });

    const hasMacro = parseOk("has(a.b.c)", { dialect: "cel" });
    expect(hasMacro).toMatchObject({
      _tag: "Macro",
      name: "has",
      target: {
        _tag: "Member",
        property: "c",
        object: {
          _tag: "Member",
          property: "b",
          object: { _tag: "Identifier", name: "a" },
        },
      },
      predicate: { _tag: "StringLiteral", value: "c" },
    });
  });

  it("rejects invalid CEL macro arguments", () => {
    expect(parseErr("items.all(1, true)", { dialect: "cel" })._tag).toBe("ExprParseError");
    expect(parseErr("items.all(x)", { dialect: "cel" })._tag).toBe("ExprParseError");
    expect(parseErr("has(a)", { dialect: "cel" })._tag).toBe("ExprParseError");
  });

  it("rejects expr-only syntax in CEL dialect", () => {
    const exprOnlyCases = [
      "a?.b",
      "a?.[0]",
      "a ?? b",
      "a | f()",
      "1..5",
      "#",
      ".prop",
      "a and b",
      "a or b",
      "not a",
      "a not in list",
      "+5",
      "2 ** 3",
      "2 ^ 3",
      "arr[1:3]",
      "arr[:2]",
    ];
    for (const src of exprOnlyCases) {
      const err = parseErr(src, { dialect: "cel" });
      expect(err._tag, `Expected ExprParseError for CEL input: ${src}`).toBe("ExprParseError");
    }
  });

  it("sets isFloat on float/scientific NumberLiterals and omits it on integers", () => {
    expect(parseOk("0.0", { dialect: "cel" })).toMatchObject({
      _tag: "NumberLiteral",
      value: 0,
      isFloat: true,
    });
    expect(parseOk("1e2", { dialect: "cel" })).toMatchObject({
      _tag: "NumberLiteral",
      value: 100,
      isFloat: true,
    });
    expect(parseOk(".5", { dialect: "cel" })).toMatchObject({
      _tag: "NumberLiteral",
      value: 0.5,
      isFloat: true,
    });
    const intNode = parseOk("0", { dialect: "cel" });
    expect(intNode._tag === "NumberLiteral" && intNode.isFloat).toBeUndefined();
    const hexNode = parseOk("0x1e", { dialect: "cel" });
    expect(hexNode._tag === "NumberLiteral" && hexNode.isFloat).toBeUndefined();
  });

  it("parses backtick-quoted field identifiers and reserved receiver function names in CEL", () => {
    expect(parseOk("{'/api/v1': true}.`/api/v1`", { dialect: "cel" })).toMatchObject({
      _tag: "Member",
      property: "/api/v1",
      optional: false,
    });
    expect(
      parseOk("has({'content-type': 'json'}.`content-type`)", { dialect: "cel" }),
    ).toMatchObject({
      _tag: "Macro",
      name: "has",
      target: { _tag: "Member", property: "content-type" },
      predicate: { _tag: "StringLiteral", value: "content-type" },
    });
    expect(parseOk("a.as() || true", { dialect: "cel" })).toMatchObject({
      _tag: "Binary",
      op: "||",
      left: { _tag: "Call", callee: "as", receiver: { _tag: "Identifier", name: "a" }, args: [] },
      right: { _tag: "BooleanLiteral", value: true },
    });
    expect(parseOk("a.in()", { dialect: "cel" })).toMatchObject({
      _tag: "Call",
      callee: "in",
      receiver: { _tag: "Identifier", name: "a" },
      args: [],
    });
  });
});

describe("Parser — expr dialect", () => {
  it("parses optional chaining, optional index, nil coalescing, pipe, and range", () => {
    expect(parseOk("user?.profile?.[0] ?? 'guest'")).toMatchObject({
      _tag: "Binary",
      op: "??",
      left: {
        _tag: "Index",
        optional: true,
        object: {
          _tag: "Member",
          property: "profile",
          optional: true,
          object: { _tag: "Identifier", name: "user" },
        },
        index: { _tag: "NumberLiteral", value: 0 },
      },
      right: { _tag: "StringLiteral", value: "guest" },
    });

    expect(parseOk("items | filter(.active) | map(.name)")).toMatchObject({
      _tag: "Pipe",
      left: {
        _tag: "Pipe",
        left: { _tag: "Identifier", name: "items" },
        right: { _tag: "Call", callee: "filter" },
      },
      right: { _tag: "Call", callee: "map" },
    });

    expect(parseOk("x in 1..10")).toMatchObject({
      _tag: "Binary",
      op: "in",
      left: { _tag: "Identifier", name: "x" },
      right: {
        _tag: "Binary",
        op: "..",
        left: { _tag: "NumberLiteral", value: 1 },
        right: { _tag: "NumberLiteral", value: 10 },
      },
    });
  });

  it("parses expr keyword operators and string operators", () => {
    expect(parseOk("nil")).toMatchObject({ _tag: "NullLiteral" });
    expect(parseOk("not a and b or c")).toMatchObject({
      _tag: "Binary",
      op: "||",
      left: {
        _tag: "Binary",
        op: "&&",
        left: { _tag: "Unary", op: "!", operand: { _tag: "Identifier", name: "a" } },
        right: { _tag: "Identifier", name: "b" },
      },
      right: { _tag: "Identifier", name: "c" },
    });

    expect(parseOk("x not in [1, 2]")).toMatchObject({ _tag: "Binary", op: "not in" });
    expect(parseOk('s contains "a"')).toMatchObject({ _tag: "Binary", op: "contains" });
    expect(parseOk('s startsWith "a"')).toMatchObject({ _tag: "Binary", op: "startsWith" });
    expect(parseOk('s endsWith "a"')).toMatchObject({ _tag: "Binary", op: "endsWith" });
    expect(parseOk('s matches "^a"')).toMatchObject({ _tag: "Binary", op: "matches" });
  });

  it("parses # (Self), leading .prop shorthand, and functional macros", () => {
    expect(parseOk("all(users, .age >= 18)")).toMatchObject({
      _tag: "Macro",
      name: "all",
      target: { _tag: "Identifier", name: "users" },
      predicate: {
        _tag: "Binary",
        op: ">=",
        left: {
          _tag: "Member",
          object: { _tag: "Self" },
          property: "age",
          optional: false,
        },
        right: { _tag: "NumberLiteral", value: 18 },
      },
    });

    expect(parseOk("any(nums, # > 5)")).toMatchObject({
      _tag: "Macro",
      name: "exists",
      predicate: { _tag: "Binary", op: ">", left: { _tag: "Self" } },
    });
    expect(parseOk("one(nums, # == 1)")).toMatchObject({ _tag: "Macro", name: "exists_one" });
    expect(parseOk("none(nums, # < 0)")).toMatchObject({ _tag: "Macro", name: "none" });
    expect(parseOk("filter(nums, # > 0)")).toMatchObject({ _tag: "Macro", name: "filter" });
    expect(parseOk("map(nums, # * 2)")).toMatchObject({ _tag: "Macro", name: "map" });
    expect(parseOk("find(users, .id == 1)")).toMatchObject({ _tag: "Macro", name: "find" });

    // Optional predicate/transform for count and sum
    expect(parseOk("count(nums)")).toMatchObject({
      _tag: "Macro",
      name: "count",
      predicate: { _tag: "BooleanLiteral", value: true },
    });
    expect(parseOk("count(nums, # > 0)")).toMatchObject({
      _tag: "Macro",
      name: "count",
      predicate: { _tag: "Binary", op: ">" },
    });
    expect(parseOk("sum(nums)")).toMatchObject({
      _tag: "Macro",
      name: "sum",
      predicate: { _tag: "Self" },
    });
    expect(parseOk("sum(items, .price)")).toMatchObject({
      _tag: "Macro",
      name: "sum",
      predicate: { _tag: "Member", object: { _tag: "Self" }, property: "price" },
    });

    // Method-style macros also work in expr dialect
    expect(parseOk("items.all(x, x > 0)")).toMatchObject({
      _tag: "Macro",
      name: "all",
      variable: "x",
    });
    expect(parseOk("items.map(x, x > 0, x * 2)")).toMatchObject({
      _tag: "Macro",
      name: "map",
      variable: "x",
      predicate: { _tag: "Binary", op: ">" },
      transform: { _tag: "Binary", op: "*" },
    });
  });

  it("parses unary +, exponentiation (** and ^), pipe precedence, and slicing in expr dialect", () => {
    // Unary +
    expect(parseOk("+5")).toMatchObject({
      _tag: "Unary",
      op: "+",
      operand: { _tag: "NumberLiteral", value: 5 },
    });

    // Exponentiation: right-associative, tighter than * and unary -
    expect(parseOk("2 ** 3 ** 2")).toMatchObject({
      _tag: "Binary",
      op: "**",
      left: { _tag: "NumberLiteral", value: 2 },
      right: {
        _tag: "Binary",
        op: "**",
        left: { _tag: "NumberLiteral", value: 3 },
        right: { _tag: "NumberLiteral", value: 2 },
      },
    });
    expect(parseOk("2 ^ 3")).toMatchObject({ _tag: "Binary", op: "**" });
    expect(parseOk("3 * 2 ** 3")).toMatchObject({
      _tag: "Binary",
      op: "*",
      left: { _tag: "NumberLiteral", value: 3 },
      right: { _tag: "Binary", op: "**" },
    });
    expect(parseOk("-2 ** 2")).toMatchObject({
      _tag: "Unary",
      op: "-",
      operand: { _tag: "Binary", op: "**" },
    });
    expect(parseOk("2 ** -3")).toMatchObject({
      _tag: "Binary",
      op: "**",
      left: { _tag: "NumberLiteral", value: 2 },
      right: { _tag: "Unary", op: "-", operand: { _tag: "NumberLiteral", value: 3 } },
    });

    // Pipe precedence: tighter than comparisons, looser than range/arithmetic
    expect(parseOk("[1, 2, 3] | len() == 3")).toMatchObject({
      _tag: "Binary",
      op: "==",
      left: { _tag: "Pipe", left: { _tag: "List" }, right: { _tag: "Call", callee: "len" } },
      right: { _tag: "NumberLiteral", value: 3 },
    });
    expect(parseOk("5 | # * 2 + 1")).toMatchObject({
      _tag: "Pipe",
      left: { _tag: "NumberLiteral", value: 5 },
      right: { _tag: "Binary", op: "+" },
    });
    expect(parseOk("1..5 | sum()")).toMatchObject({
      _tag: "Pipe",
      left: { _tag: "Binary", op: ".." },
      right: { _tag: "Call", callee: "sum" },
    });

    // Slicing
    expect(parseOk("arr[1:3]")).toMatchObject({
      _tag: "Slice",
      object: { _tag: "Identifier", name: "arr" },
      start: { _tag: "NumberLiteral", value: 1 },
      end: { _tag: "NumberLiteral", value: 3 },
    });
    const sliceToEnd = parseOk("arr[:2]");
    expect(sliceToEnd).toMatchObject({
      _tag: "Slice",
      end: { _tag: "NumberLiteral", value: 2 },
    });
    if (sliceToEnd._tag === "Slice") {
      expect(sliceToEnd.start).toBeUndefined();
    }

    const sliceFromStart = parseOk("arr[2:]");
    expect(sliceFromStart).toMatchObject({
      _tag: "Slice",
      start: { _tag: "NumberLiteral", value: 2 },
    });
    if (sliceFromStart._tag === "Slice") {
      expect(sliceFromStart.end).toBeUndefined();
    }

    const sliceAll = parseOk("arr[:]");
    expect(sliceAll._tag).toBe("Slice");
    if (sliceAll._tag === "Slice") {
      expect(sliceAll.start).toBeUndefined();
      expect(sliceAll.end).toBeUndefined();
    }
    // Conditional inside brackets remains Index
    expect(parseOk("arr[a ? 1 : 2]")).toMatchObject({
      _tag: "Index",
      index: { _tag: "Conditional" },
    });

    // Binary/octal/separator number parsing
    expect(parseOk("1_000_000")).toMatchObject({ _tag: "NumberLiteral", value: 1_000_000 });
    expect(parseOk("3.14_15")).toMatchObject({
      _tag: "NumberLiteral",
      value: 3.1415,
      isFloat: true,
    });
    expect(parseOk("0xFF_FF")).toMatchObject({ _tag: "NumberLiteral", value: 65_535 });
    expect(parseOk("0B1111_0000")).toMatchObject({ _tag: "NumberLiteral", value: 240 });
    expect(parseOk("0o77")).toMatchObject({ _tag: "NumberLiteral", value: 63 });
  });
});

describe("Parser — spans, errors, and limits", () => {
  it("produces exact source spans", () => {
    const expr = parseOk("foo + bar");
    expect(expr.span).toEqual({ start: 0, end: 9 });
    if (expr._tag === "Binary") {
      expect(expr.left.span).toEqual({ start: 0, end: 3 });
      expect(expr.right.span).toEqual({ start: 6, end: 9 });
    }
  });

  it("reports clear errors with spans on malformed input", () => {
    expect(parseErr("")._tag).toBe("ExprParseError");
    expect(parseErr("   ")._tag).toBe("ExprParseError");

    const trailing = parseErr("1 2");
    expect(trailing._tag).toBe("ExprParseError");
    expect(trailing.span).toEqual({ start: 2, end: 3 });

    const unclosed = parseErr("(1 + 2");
    expect(unclosed._tag).toBe("ExprParseError");
    expect(unclosed.span).toEqual({ start: 6, end: 6 });
  });

  it("enforces maxAstDepth via options and withLimits", () => {
    const deepParens = "(".repeat(20) + "1" + ")".repeat(20);
    const err1 = parseErr(deepParens, { limits: { maxAstDepth: 10 } });
    expect(err1._tag).toBe("ExprLimitError");
    if (err1._tag === "ExprLimitError") {
      expect(err1.limit).toBe("maxAstDepth");
      expect(err1.max).toBe(10);
    }

    const deepChain = Array.from({ length: 20 }, () => "1").join(" + ");
    const err2 = parseErr(deepChain, { limits: { maxAstDepth: 10 } });
    expect(err2._tag).toBe("ExprLimitError");

    const exit = Effect.runSyncExit(parse(deepParens).pipe(withLimits({ maxAstDepth: 5 })));
    expect(Exit.isFailure(exit)).toBe(true);
  });
});
