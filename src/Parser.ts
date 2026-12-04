import { Effect } from "effect";
import type { BinaryOp, Dialect, Expr, MacroName, MapEntry } from "./Ast.js";
import { ExprParseError, mergeSpans, type ExprLimitError, type SourceSpan } from "./Diagnostic.js";
import { tokenize, type Token, type TokenKind } from "./Lexer.js";
import { checkAstDepth, getLimits, type ExprLimits } from "./Limits.js";

export interface ParseOptions {
  /**
   * @deprecated Use isolated imports `effect-expr/cel` or `effect-expr/expr-lang` instead.
   */
  readonly dialect?: Dialect | undefined;
  readonly limits?: Partial<ExprLimits> | undefined;
}

const KEYWORD_AS_IDENT_KINDS: ReadonlySet<TokenKind> = new Set([
  "Identifier",
  "True",
  "False",
  "Null",
  "In",
  "And",
  "Or",
  "Not",
  "Contains",
  "StartsWith",
  "EndsWith",
  "Matches",
]);

const STRING_OP_KINDS: ReadonlySet<TokenKind> = new Set([
  "Contains",
  "StartsWith",
  "EndsWith",
  "Matches",
]);

const CEL_METHOD_MACROS: ReadonlySet<string> = new Set([
  "all",
  "exists",
  "exists_one",
  "filter",
  "map",
]);

const EXPR_METHOD_MACROS: ReadonlySet<string> = new Set([
  "all",
  "exists",
  "exists_one",
  "none",
  "filter",
  "map",
  "count",
  "sum",
  "find",
]);

const EXPR_FUNC_MACROS: Readonly<Record<string, MacroName>> = {
  all: "all",
  any: "exists",
  one: "exists_one",
  none: "none",
  filter: "filter",
  map: "map",
  count: "count",
  sum: "sum",
  find: "find",
};

const RELATION_OPS: Readonly<Partial<Record<TokenKind, BinaryOp>>> = {
  EqualEqual: "==",
  BangEqual: "!=",
  Less: "<",
  LessEqual: "<=",
  Greater: ">",
  GreaterEqual: ">=",
  In: "in",
  Contains: "contains",
  StartsWith: "startsWith",
  EndsWith: "endsWith",
  Matches: "matches",
};

class LimitFailure {
  readonly actual: number;
  readonly span: SourceSpan;
  constructor(actual: number, span: SourceSpan) {
    this.actual = actual;
    this.span = span;
  }
}

class ParseFailure {
  readonly error: ExprParseError;
  constructor(error: ExprParseError) {
    this.error = error;
  }
}

class RecursiveDescentParser {
  private readonly tokens: ReadonlyArray<Token>;
  private readonly source: string;
  private readonly dialect: Dialect;
  private readonly maxAstDepth: number;
  private pos = 0;

  constructor(tokens: ReadonlyArray<Token>, source: string, dialect: Dialect, maxAstDepth: number) {
    this.tokens = tokens;
    this.source = source;
    this.dialect = dialect;
    this.maxAstDepth = maxAstDepth;
  }

  private current(): Token {
    return this.tokens[this.pos] ?? this.tokens[this.tokens.length - 1]!;
  }

  private peek(offset = 1): Token {
    return this.tokens[this.pos + offset] ?? this.tokens[this.tokens.length - 1]!;
  }

  private advance(): Token {
    const tok = this.current();
    if (this.pos < this.tokens.length - 1) {
      this.pos += 1;
    }
    return tok;
  }

  private match(kind: TokenKind): Token | undefined {
    if (this.current().kind === kind) {
      return this.advance();
    }
    return undefined;
  }

  private expect(kind: TokenKind, message?: string): Token {
    const tok = this.current();
    if (tok.kind !== kind) {
      this.fail(
        message ??
          `Expected ${kind}, got ${tok.kind === "EOF" ? "end of input" : `'${tok.value}'`}`,
        tok.span,
      );
    }
    return this.advance();
  }

  private fail(message: string, span: SourceSpan): never {
    throw new ParseFailure(
      new ExprParseError({
        message,
        span,
        source: this.source,
      }),
    );
  }

  private checkDepth(depth: number, span: SourceSpan): void {
    if (depth > this.maxAstDepth) {
      throw new LimitFailure(depth, span);
    }
  }

  parseRoot(): Expr {
    if (this.current().kind === "EOF") {
      this.fail("Unexpected end of input", this.current().span);
    }
    const expr = this.parseExpression(1);
    const trailing = this.current();
    if (trailing.kind !== "EOF") {
      if (this.dialect === "cel" && trailing.kind === "Identifier") {
        if (trailing.value === "and") {
          this.fail("Operator 'and' is not supported in CEL dialect (use '&&')", trailing.span);
        }
        if (trailing.value === "or") {
          this.fail("Operator 'or' is not supported in CEL dialect (use '||')", trailing.span);
        }
        if (trailing.value === "not") {
          this.fail("Operator 'not' is not supported in CEL dialect (use '!')", trailing.span);
        }
      }
      this.fail(`Unexpected token '${trailing.value}'`, trailing.span);
    }
    return expr;
  }

  private parseExpression(depth: number): Expr {
    this.checkDepth(depth, this.current().span);
    return this.parseConditional(depth);
  }

  // 1. Conditional: test ? consequent : alternate (right-associative)
  private parseConditional(depth: number): Expr {
    const test = this.parseNilCoalesce(depth);
    const q = this.match("Question");
    if (q === undefined) {
      return test;
    }
    this.checkDepth(depth + 1, q.span);
    const consequent = this.parseExpression(depth + 1);
    this.expect("Colon", "Expected ':' in conditional expression");
    const alternate = this.parseConditional(depth + 1);
    return {
      _tag: "Conditional",
      test,
      consequent,
      alternate,
      span: mergeSpans(test.span, alternate.span),
    };
  }

  // 2. Nil coalescing: left ?? right (expr only, left-associative)
  private parseNilCoalesce(depth: number): Expr {
    let left = this.parseOr(depth);
    let chainDepth = depth;
    while (this.current().kind === "QuestionQuestion") {
      const op = this.advance();
      if (this.dialect === "cel") {
        this.fail("Nil coalescing '??' is not supported in CEL dialect", op.span);
      }
      chainDepth += 1;
      this.checkDepth(chainDepth, op.span);
      const right = this.parseOr(depth + 1);
      left = {
        _tag: "Binary",
        op: "??",
        left,
        right,
        span: mergeSpans(left.span, right.span),
      };
    }
    return left;
  }

  // 3. Logical OR: || (and 'or' in expr)
  private parseOr(depth: number): Expr {
    let left = this.parseAnd(depth);
    let chainDepth = depth;
    while (true) {
      const tok = this.current();
      if (tok.kind === "PipePipe" || tok.kind === "Or") {
        this.advance();
        chainDepth += 1;
        this.checkDepth(chainDepth, tok.span);
        const right = this.parseAnd(depth + 1);
        left = {
          _tag: "Binary",
          op: "||",
          left,
          right,
          span: mergeSpans(left.span, right.span),
        };
      } else if (this.dialect === "cel" && tok.kind === "Identifier" && tok.value === "or") {
        this.fail("Operator 'or' is not supported in CEL dialect (use '||')", tok.span);
      } else {
        break;
      }
    }
    return left;
  }

  // 5. Logical AND: && (and 'and' in expr)
  private parseAnd(depth: number): Expr {
    let left = this.parseRelation(depth);
    let chainDepth = depth;
    while (true) {
      const tok = this.current();
      if (tok.kind === "AmpAmp" || tok.kind === "And") {
        this.advance();
        chainDepth += 1;
        this.checkDepth(chainDepth, tok.span);
        const right = this.parseRelation(depth + 1);
        left = {
          _tag: "Binary",
          op: "&&",
          left,
          right,
          span: mergeSpans(left.span, right.span),
        };
      } else if (this.dialect === "cel" && tok.kind === "Identifier" && tok.value === "and") {
        this.fail("Operator 'and' is not supported in CEL dialect (use '&&')", tok.span);
      } else {
        break;
      }
    }
    return left;
  }

  // 5. Relations: ==, !=, <, <=, >, >=, in, and in expr: not in, contains, startsWith, endsWith, matches
  private parseRelation(depth: number): Expr {
    let left = this.parsePipe(depth);
    let chainDepth = depth;
    while (true) {
      const tok = this.current();
      if (tok.kind === "Not" && this.peek().kind === "In") {
        this.advance(); // not
        this.advance(); // in
        chainDepth += 1;
        this.checkDepth(chainDepth, tok.span);
        const right = this.parsePipe(depth + 1);
        left = {
          _tag: "Binary",
          op: "not in",
          left,
          right,
          span: mergeSpans(left.span, right.span),
        };
        continue;
      }
      if (
        this.dialect === "cel" &&
        tok.kind === "Identifier" &&
        tok.value === "not" &&
        this.peek().kind === "In"
      ) {
        this.fail("Operator 'not in' is not supported in CEL dialect", tok.span);
      }
      const op = RELATION_OPS[tok.kind];
      if (op !== undefined) {
        this.advance();
        chainDepth += 1;
        this.checkDepth(chainDepth, tok.span);
        const right = this.parsePipe(depth + 1);
        left = {
          _tag: "Binary",
          op,
          left,
          right,
          span: mergeSpans(left.span, right.span),
        };
        continue;
      }
      break;
    }
    return left;
  }

  // 6. Pipe: left | right (expr only, left-associative; binds tighter than comparisons and logical ops)
  private parsePipe(depth: number): Expr {
    let left = this.parseRange(depth);
    let chainDepth = depth;
    while (this.current().kind === "Pipe") {
      const op = this.advance();
      if (this.dialect === "cel") {
        this.fail("Pipe operator '|' is not supported in CEL dialect", op.span);
      }
      chainDepth += 1;
      this.checkDepth(chainDepth, op.span);
      const right = this.parseRange(depth + 1);
      left = {
        _tag: "Pipe",
        left,
        right,
        span: mergeSpans(left.span, right.span),
      };
    }
    return left;
  }

  // 7. Range: left..right (expr only)
  private parseRange(depth: number): Expr {
    let left = this.parseAdditive(depth);
    let chainDepth = depth;
    while (this.current().kind === "DotDot") {
      const op = this.advance();
      if (this.dialect === "cel") {
        this.fail("Range operator '..' is not supported in CEL dialect", op.span);
      }
      chainDepth += 1;
      this.checkDepth(chainDepth, op.span);
      const right = this.parseAdditive(depth + 1);
      left = {
        _tag: "Binary",
        op: "..",
        left,
        right,
        span: mergeSpans(left.span, right.span),
      };
    }
    return left;
  }

  // 8. Additive: +, -
  private parseAdditive(depth: number): Expr {
    let left = this.parseMultiplicative(depth);
    let chainDepth = depth;
    while (this.current().kind === "Plus" || this.current().kind === "Minus") {
      const tok = this.advance();
      const op: BinaryOp = tok.kind === "Plus" ? "+" : "-";
      chainDepth += 1;
      this.checkDepth(chainDepth, tok.span);
      const right = this.parseMultiplicative(depth + 1);
      left = {
        _tag: "Binary",
        op,
        left,
        right,
        span: mergeSpans(left.span, right.span),
      };
    }
    return left;
  }

  // 9. Multiplicative: *, /, %
  private parseMultiplicative(depth: number): Expr {
    let left = this.parseUnary(depth);
    let chainDepth = depth;
    while (
      this.current().kind === "Star" ||
      this.current().kind === "Slash" ||
      this.current().kind === "Percent"
    ) {
      const tok = this.advance();
      const op: BinaryOp = tok.kind === "Star" ? "*" : tok.kind === "Slash" ? "/" : "%";
      chainDepth += 1;
      this.checkDepth(chainDepth, tok.span);
      const right = this.parseUnary(depth + 1);
      left = {
        _tag: "Binary",
        op,
        left,
        right,
        span: mergeSpans(left.span, right.span),
      };
    }
    return left;
  }

  // 10. Unary: !, -, +, and 'not' in expr
  private parseUnary(depth: number): Expr {
    const tok = this.current();
    if (tok.kind === "Bang" || tok.kind === "Not") {
      this.advance();
      this.checkDepth(depth + 1, tok.span);
      const operand = this.parseUnary(depth + 1);
      return {
        _tag: "Unary",
        op: "!",
        operand,
        span: mergeSpans(tok.span, operand.span),
      };
    }
    if (tok.kind === "Minus") {
      this.advance();
      this.checkDepth(depth + 1, tok.span);
      const operand = this.parseUnary(depth + 1);
      return {
        _tag: "Unary",
        op: "-",
        operand,
        span: mergeSpans(tok.span, operand.span),
      };
    }
    if (tok.kind === "Plus") {
      if (this.dialect === "cel") {
        this.fail("Unary '+' is not supported in CEL dialect", tok.span);
      }
      this.advance();
      this.checkDepth(depth + 1, tok.span);
      const operand = this.parseUnary(depth + 1);
      return {
        _tag: "Unary",
        op: "+",
        operand,
        span: mergeSpans(tok.span, operand.span),
      };
    }
    if (this.dialect === "cel" && tok.kind === "Identifier" && tok.value === "not") {
      const next = this.peek();
      if (
        next.kind === "Identifier" ||
        next.kind === "True" ||
        next.kind === "False" ||
        next.kind === "Null" ||
        next.kind === "Number" ||
        next.kind === "String" ||
        next.kind === "LParen" ||
        next.kind === "LBracket" ||
        next.kind === "LBrace" ||
        next.kind === "Bang" ||
        next.kind === "Minus"
      ) {
        this.fail("Operator 'not' is not supported in CEL dialect (use '!')", tok.span);
      }
    }
    return this.parseExponentiation(depth);
  }

  // 11. Exponentiation: ** and ^ (expr only, right-associative, binds tighter than unary/multiplicative)
  private parseExponentiation(depth: number): Expr {
    const left = this.parsePostfix(depth);
    const tok = this.current();
    if (tok.kind === "StarStar" || tok.kind === "Caret") {
      this.advance();
      if (this.dialect === "cel") {
        this.fail(`Operator '${tok.value}' is not supported in CEL dialect`, tok.span);
      }
      this.checkDepth(depth + 1, tok.span);
      const right = this.parseUnary(depth + 1);
      return {
        _tag: "Binary",
        op: "**",
        left,
        right,
        span: mergeSpans(left.span, right.span),
      };
    }
    return left;
  }

  // 11. Postfix: .prop, ?.prop, .method(args), [index], ?.[index]
  private parsePostfix(depth: number): Expr {
    let expr = this.parsePrimary(depth);
    let chainDepth = depth;

    while (true) {
      const tok = this.current();

      if (tok.kind === "Dot" || tok.kind === "QuestionDot") {
        const optional = tok.kind === "QuestionDot";
        this.advance();
        if (optional && this.dialect === "cel") {
          this.fail("Optional chaining '?.' is not supported in CEL dialect", tok.span);
        }
        chainDepth += 1;
        this.checkDepth(chainDepth, tok.span);

        // Optional index: ?.[expr]
        if (optional && this.current().kind === "LBracket") {
          this.advance();
          const index = this.parseExpression(depth + 1);
          const close = this.expect("RBracket", "Expected ']' after optional index expression");
          expr = {
            _tag: "Index",
            object: expr,
            index,
            optional: true,
            span: mergeSpans(expr.span, close.span),
          };
          continue;
        }

        const prop = this.expectPropertyName();
        if (!optional && prop.kind !== "BacktickIdent" && this.current().kind === "LParen") {
          const { args, endSpan } = this.parseArgList(depth + 1);
          const span = mergeSpans(expr.span, endSpan);
          expr = this.buildMethodCallOrMacro(expr, prop.value, args, span, prop.span);
        } else {
          expr = {
            _tag: "Member",
            object: expr,
            property: prop.value,
            optional,
            span: mergeSpans(expr.span, prop.span),
          };
        }
        continue;
      }

      if (tok.kind === "LBracket") {
        this.advance();
        chainDepth += 1;
        this.checkDepth(chainDepth, tok.span);

        // Slice without start: arr[:end] or arr[:]
        if (this.current().kind === "Colon") {
          const colon = this.advance();
          if (this.dialect === "cel") {
            this.fail("Slicing syntax is not supported in CEL dialect", colon.span);
          }
          const end =
            this.current().kind !== "RBracket" ? this.parseExpression(depth + 1) : undefined;
          const close = this.expect("RBracket", "Expected ']' after slice expression");
          expr = {
            _tag: "Slice",
            object: expr,
            ...(end !== undefined ? { end } : {}),
            span: mergeSpans(expr.span, close.span),
          };
          continue;
        }

        const first = this.parseExpression(depth + 1);

        // Slice with start: arr[start:end] or arr[start:]
        if (this.current().kind === "Colon") {
          const colon = this.advance();
          if (this.dialect === "cel") {
            this.fail("Slicing syntax is not supported in CEL dialect", colon.span);
          }
          const end =
            this.current().kind !== "RBracket" ? this.parseExpression(depth + 1) : undefined;
          const close = this.expect("RBracket", "Expected ']' after slice expression");
          expr = {
            _tag: "Slice",
            object: expr,
            start: first,
            ...(end !== undefined ? { end } : {}),
            span: mergeSpans(expr.span, close.span),
          };
          continue;
        }

        const close = this.expect("RBracket", "Expected ']' after index expression");
        expr = {
          _tag: "Index",
          object: expr,
          index: first,
          optional: false,
          span: mergeSpans(expr.span, close.span),
        };
        continue;
      }

      break;
    }

    return expr;
  }

  private expectPropertyName(): Token {
    const tok = this.current();
    if (
      KEYWORD_AS_IDENT_KINDS.has(tok.kind) ||
      (this.dialect === "cel" && tok.kind === "BacktickIdent")
    ) {
      return this.advance();
    }
    this.fail(
      `Expected property name after '.', got ${tok.kind === "EOF" ? "end of input" : `'${tok.value}'`}`,
      tok.span,
    );
  }

  private parseArgList(depth: number): {
    readonly args: ReadonlyArray<Expr>;
    readonly endSpan: SourceSpan;
  } {
    this.expect("LParen");
    const args: Array<Expr> = [];
    if (this.current().kind !== "RParen") {
      args.push(this.parseExpression(depth));
      while (this.match("Comma") !== undefined) {
        if (this.current().kind === "RParen") {
          break;
        }
        args.push(this.parseExpression(depth));
      }
    }
    const close = this.expect("RParen", "Expected ')' after argument list");
    return { args, endSpan: close.span };
  }

  private buildMethodCallOrMacro(
    receiver: Expr,
    name: string,
    args: ReadonlyArray<Expr>,
    span: SourceSpan,
    nameSpan: SourceSpan,
  ): Expr {
    if (this.dialect === "cel" && CEL_METHOD_MACROS.has(name)) {
      const macroName = name as MacroName;
      if (macroName === "map") {
        if (args.length !== 2 && args.length !== 3) {
          this.fail(`CEL macro 'map' expects 2 or 3 arguments, got ${args.length}`, span);
        }
        const varArg = args[0]!;
        if (varArg._tag !== "Identifier") {
          this.fail("First argument to CEL macro 'map' must be an identifier", varArg.span);
        }
        if (args.length === 2) {
          return {
            _tag: "Macro",
            name: "map",
            target: receiver,
            variable: varArg.name,
            predicate: args[1]!,
            span,
          };
        }
        return {
          _tag: "Macro",
          name: "map",
          target: receiver,
          variable: varArg.name,
          predicate: args[1]!,
          transform: args[2]!,
          span,
        };
      }

      if (args.length !== 2) {
        this.fail(`CEL macro '${name}' expects 2 arguments, got ${args.length}`, span);
      }
      const varArg = args[0]!;
      if (varArg._tag !== "Identifier") {
        this.fail(`First argument to CEL macro '${name}' must be an identifier`, varArg.span);
      }
      return {
        _tag: "Macro",
        name: macroName,
        target: receiver,
        variable: varArg.name,
        predicate: args[1]!,
        span,
      };
    }

    // In expr dialect, also support method-style macros like target.all(x, pred) when 2 args (or 3 for map) with identifier var
    if (this.dialect === "expr" && EXPR_METHOD_MACROS.has(name)) {
      const macroName = name as MacroName;
      if (macroName === "map" && args.length === 3 && args[0]!._tag === "Identifier") {
        return {
          _tag: "Macro",
          name: "map",
          target: receiver,
          variable: args[0]!.name,
          predicate: args[1]!,
          transform: args[2]!,
          span,
        };
      }
      if (args.length === 2 && args[0]!._tag === "Identifier") {
        return {
          _tag: "Macro",
          name: macroName,
          target: receiver,
          variable: args[0]!.name,
          predicate: args[1]!,
          span,
        };
      }
    }

    void nameSpan;
    return {
      _tag: "Call",
      callee: name,
      receiver,
      args,
      span,
    };
  }

  private buildFunctionCallOrMacro(
    name: string,
    args: ReadonlyArray<Expr>,
    span: SourceSpan,
  ): Expr {
    // has(a.b.c) macro
    if (name === "has") {
      if (this.dialect === "cel") {
        if (args.length !== 1 || args[0]!._tag !== "Member") {
          this.fail(
            "CEL macro 'has' requires a single field selection argument (e.g. has(a.b))",
            span,
          );
        }
        const target = args[0]!;
        return {
          _tag: "Macro",
          name: "has",
          target,
          predicate: {
            _tag: "StringLiteral",
            value: target.property,
            span: target.span,
          },
          span,
        };
      }
      if (args.length === 1 && args[0]!._tag === "Member") {
        const target = args[0]!;
        return {
          _tag: "Macro",
          name: "has",
          target,
          predicate: {
            _tag: "StringLiteral",
            value: target.property,
            span: target.span,
          },
          span,
        };
      }
    }

    // expr dialect functional macros
    if (this.dialect === "expr" && Object.hasOwn(EXPR_FUNC_MACROS, name)) {
      const macroName = EXPR_FUNC_MACROS[name]!;
      if (macroName === "count") {
        if (args.length === 1) {
          return {
            _tag: "Macro",
            name: "count",
            target: args[0]!,
            predicate: {
              _tag: "BooleanLiteral",
              value: true,
              span,
            },
            span,
          };
        }
        if (args.length === 2) {
          return {
            _tag: "Macro",
            name: "count",
            target: args[0]!,
            predicate: args[1]!,
            span,
          };
        }
      } else if (macroName === "sum") {
        if (args.length === 1) {
          return {
            _tag: "Macro",
            name: "sum",
            target: args[0]!,
            predicate: {
              _tag: "Self",
              span,
            },
            span,
          };
        }
        if (args.length === 2) {
          return {
            _tag: "Macro",
            name: "sum",
            target: args[0]!,
            predicate: args[1]!,
            span,
          };
        }
      } else if (args.length === 2) {
        return {
          _tag: "Macro",
          name: macroName,
          target: args[0]!,
          predicate: args[1]!,
          span,
        };
      }
    }

    return {
      _tag: "Call",
      callee: name,
      args,
      span,
    };
  }

  // 12. Primary expressions
  private parsePrimary(depth: number): Expr {
    const tok = this.current();

    switch (tok.kind) {
      case "Null":
        this.advance();
        return { _tag: "NullLiteral", span: tok.span };

      case "True":
        this.advance();
        return { _tag: "BooleanLiteral", value: true, span: tok.span };

      case "False":
        this.advance();
        return { _tag: "BooleanLiteral", value: false, span: tok.span };

      case "Number": {
        this.advance();
        const raw = tok.value.replaceAll("_", "");
        const value = Number(raw);
        if (Number.isNaN(value)) {
          this.fail(`Invalid number literal '${tok.value}'`, tok.span);
        }
        const isPrefixedInt =
          raw.length >= 2 &&
          raw.charCodeAt(0) === 48 &&
          (raw.charCodeAt(1) === 120 ||
            raw.charCodeAt(1) === 88 ||
            raw.charCodeAt(1) === 98 ||
            raw.charCodeAt(1) === 66 ||
            raw.charCodeAt(1) === 111 ||
            raw.charCodeAt(1) === 79);
        const isFloat =
          !isPrefixedInt && (raw.includes(".") || raw.includes("e") || raw.includes("E"));
        return isFloat
          ? { _tag: "NumberLiteral", value, isFloat: true, span: tok.span }
          : { _tag: "NumberLiteral", value, span: tok.span };
      }

      case "String":
        this.advance();
        return { _tag: "StringLiteral", value: tok.value, span: tok.span };

      case "Self":
        if (this.dialect === "cel") {
          this.fail("Self reference '#' is not supported in CEL dialect", tok.span);
        }
        this.advance();
        return { _tag: "Self", span: tok.span };

      case "Dot": {
        if (this.dialect === "cel") {
          this.fail("Leading '.' shorthand is not supported in CEL dialect", tok.span);
        }
        this.advance();
        const prop = this.expectPropertyName();
        const selfNode: Expr = { _tag: "Self", span: tok.span };
        if (this.current().kind === "LParen") {
          const { args, endSpan } = this.parseArgList(depth + 1);
          const span = mergeSpans(tok.span, endSpan);
          return this.buildMethodCallOrMacro(selfNode, prop.value, args, span, prop.span);
        }
        return {
          _tag: "Member",
          object: selfNode,
          property: prop.value,
          optional: false,
          span: mergeSpans(tok.span, prop.span),
        };
      }

      case "Identifier": {
        this.advance();
        if (this.current().kind === "LParen") {
          const { args, endSpan } = this.parseArgList(depth + 1);
          return this.buildFunctionCallOrMacro(tok.value, args, mergeSpans(tok.span, endSpan));
        }
        return { _tag: "Identifier", name: tok.value, span: tok.span };
      }

      case "LParen": {
        this.advance();
        const inner = this.parseExpression(depth + 1);
        this.expect("RParen", "Expected ')' to close grouped expression");
        return inner;
      }

      case "LBracket":
        return this.parseList(depth);

      case "LBrace":
        return this.parseMap(depth);

      default: {
        // Allow calling string-op keywords as functions in expr dialect (e.g. contains(a, b))
        if (STRING_OP_KINDS.has(tok.kind) && this.peek().kind === "LParen") {
          this.advance();
          const { args, endSpan } = this.parseArgList(depth + 1);
          return this.buildFunctionCallOrMacro(tok.value, args, mergeSpans(tok.span, endSpan));
        }
        this.fail(
          `Unexpected token ${tok.kind === "EOF" ? "end of input" : `'${tok.value}'`}`,
          tok.span,
        );
      }
    }
  }

  private parseList(depth: number): Expr {
    const open = this.expect("LBracket");
    const elements: Array<Expr> = [];
    if (this.current().kind !== "RBracket") {
      elements.push(this.parseExpression(depth + 1));
      while (this.match("Comma") !== undefined) {
        if (this.current().kind === "RBracket") {
          break;
        }
        elements.push(this.parseExpression(depth + 1));
      }
    }
    const close = this.expect("RBracket", "Expected ']' to close list literal");
    return {
      _tag: "List",
      elements,
      span: mergeSpans(open.span, close.span),
    };
  }

  private parseMap(depth: number): Expr {
    const open = this.expect("LBrace");
    const entries: Array<MapEntry> = [];
    if (this.current().kind !== "RBrace") {
      entries.push(this.parseMapEntry(depth + 1));
      while (this.match("Comma") !== undefined) {
        if (this.current().kind === "RBrace") {
          break;
        }
        entries.push(this.parseMapEntry(depth + 1));
      }
    }
    const close = this.expect("RBrace", "Expected '}' to close map literal");
    return {
      _tag: "Map",
      entries,
      span: mergeSpans(open.span, close.span),
    };
  }

  private parseMapEntry(depth: number): MapEntry {
    const tok = this.current();
    let key: Expr;
    // Bare identifier/keyword key followed by ':' -> StringLiteral key (e.g. { a: 1 })
    if (KEYWORD_AS_IDENT_KINDS.has(tok.kind) && this.peek().kind === "Colon") {
      this.advance();
      key = {
        _tag: "StringLiteral",
        value: tok.value,
        span: tok.span,
      };
    } else {
      key = this.parseExpression(depth);
    }
    this.expect("Colon", "Expected ':' after map key");
    const value = this.parseExpression(depth);
    return { key, value };
  }
}

/**
 * Parse an expression string into an AST.
 *
 * Macro AST conventions:
 * - CEL method macros: `target.all(x, pred)`, `target.exists(x, pred)`, `target.exists_one(x, pred)`,
 *   `target.filter(x, pred)` -> `Macro { name, target, variable: "x", predicate: pred }`.
 * - 2-arg `target.map(x, expr)` -> `Macro { name: "map", target, variable: "x", predicate: expr }`.
 * - 3-arg `target.map(x, pred, expr)` -> `Macro { name: "map", target, variable: "x", predicate: pred, transform: expr }`.
 * - `has(a.b.c)` -> `Macro { name: "has", target: Member(a.b, "c"), predicate: StringLiteral("c") }`.
 * - `expr` functional macros: `all`, `any` ("exists"), `one` ("exists_one"), `none`, `filter`, `map`,
 *   `find`, `count(target, pred?)` (1-arg defaults predicate to `true`), `sum(target, expr?)` (1-arg defaults predicate to `Self`).
 */
export const parse = (
  source: string,
  options?: ParseOptions,
): Effect.Effect<Expr, ExprParseError | ExprLimitError> =>
  Effect.gen(function* () {
    const dialect: Dialect = options?.dialect ?? "expr";
    const limits = yield* getLimits(options?.limits);
    const tokens = yield* tokenize(source, { dialect, limits });
    const parser = new RecursiveDescentParser(tokens, source, dialect, limits.maxAstDepth);
    try {
      return parser.parseRoot();
    } catch (err) {
      if (err instanceof ParseFailure) {
        return yield* Effect.fail(err.error);
      }
      if (err instanceof LimitFailure) {
        yield* checkAstDepth(err.actual, limits, err.span);
      }
      throw err;
    }
  });
