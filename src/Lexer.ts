import { Effect } from "effect";
import type { Dialect } from "./Ast.js";
import { ExprParseError, type ExprLimitError, type SourceSpan } from "./Diagnostic.js";
import { checkExpressionLength, getLimits, type ExprLimits } from "./Limits.js";

export type TokenKind =
  | "Number"
  | "String"
  | "Identifier"
  | "Self"
  | "True"
  | "False"
  | "Null"
  | "In"
  | "And"
  | "Or"
  | "Not"
  | "Contains"
  | "StartsWith"
  | "EndsWith"
  | "Matches"
  | "PipePipe"
  | "AmpAmp"
  | "QuestionQuestion"
  | "QuestionDot"
  | "DotDot"
  | "EqualEqual"
  | "BangEqual"
  | "LessEqual"
  | "GreaterEqual"
  | "Pipe"
  | "Less"
  | "Greater"
  | "Bang"
  | "Plus"
  | "Minus"
  | "Star"
  | "Slash"
  | "Percent"
  | "Question"
  | "Colon"
  | "Dot"
  | "Comma"
  | "LParen"
  | "RParen"
  | "LBracket"
  | "RBracket"
  | "LBrace"
  | "RBrace"
  | "EOF";

export interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly span: SourceSpan;
}

export interface TokenizeOptions {
  readonly dialect?: Dialect | undefined;
  readonly limits?: Partial<ExprLimits> | undefined;
}

const isDigit = (code: number): boolean => code >= 48 && code <= 57;

const isHexDigit = (code: number): boolean =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);

const isIdentStart = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95 || // _
  code === 36; // $

const isIdentContinue = (code: number): boolean => isIdentStart(code) || isDigit(code);

const isWhitespace = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;

const COMMON_KEYWORDS: Readonly<Record<string, TokenKind>> = {
  true: "True",
  false: "False",
  null: "Null",
  in: "In",
};

const EXPR_KEYWORDS: Readonly<Record<string, TokenKind>> = {
  ...COMMON_KEYWORDS,
  nil: "Null",
  and: "And",
  or: "Or",
  not: "Not",
  contains: "Contains",
  startsWith: "StartsWith",
  endsWith: "EndsWith",
  matches: "Matches",
};

const TWO_CHAR_OPS: Readonly<Record<string, TokenKind>> = {
  "||": "PipePipe",
  "&&": "AmpAmp",
  "??": "QuestionQuestion",
  "?.": "QuestionDot",
  "..": "DotDot",
  "==": "EqualEqual",
  "!=": "BangEqual",
  "<=": "LessEqual",
  ">=": "GreaterEqual",
};

const SINGLE_CHAR_OPS: Readonly<Record<string, TokenKind>> = {
  "|": "Pipe",
  "<": "Less",
  ">": "Greater",
  "!": "Bang",
  "+": "Plus",
  "-": "Minus",
  "*": "Star",
  "/": "Slash",
  "%": "Percent",
  "?": "Question",
  ":": "Colon",
  ".": "Dot",
  ",": "Comma",
  "(": "LParen",
  ")": "RParen",
  "[": "LBracket",
  "]": "RBracket",
  "{": "LBrace",
  "}": "RBrace",
};

const makeError = (message: string, start: number, end: number, source: string): ExprParseError =>
  new ExprParseError({
    message,
    span: { start, end },
    source,
  });

const lexTokens = (
  source: string,
  dialect: Dialect,
): Effect.Effect<ReadonlyArray<Token>, ExprParseError> =>
  Effect.suspend(() => {
    const tokens: Array<Token> = [];
    const keywords = dialect === "expr" ? EXPR_KEYWORDS : COMMON_KEYWORDS;
    const len = source.length;
    let pos = 0;

    while (pos < len) {
      const code = source.charCodeAt(pos);

      // Skip whitespace
      if (isWhitespace(code)) {
        pos += 1;
        continue;
      }

      // Line comment: //
      if (code === 47 && pos + 1 < len && source.charCodeAt(pos + 1) === 47) {
        pos += 2;
        while (pos < len && source.charCodeAt(pos) !== 10) {
          pos += 1;
        }
        continue;
      }

      // Block comment: /* ... */
      if (code === 47 && pos + 1 < len && source.charCodeAt(pos + 1) === 42) {
        const start = pos;
        pos += 2;
        let closed = false;
        while (pos + 1 < len) {
          if (source.charCodeAt(pos) === 42 && source.charCodeAt(pos + 1) === 47) {
            pos += 2;
            closed = true;
            break;
          }
          pos += 1;
        }
        if (!closed) {
          return Effect.fail(makeError("Unterminated block comment", start, len, source));
        }
        continue;
      }

      // Self token: #
      if (code === 35) {
        tokens.push({
          kind: "Self",
          value: "#",
          span: { start: pos, end: pos + 1 },
        });
        pos += 1;
        continue;
      }

      // Raw string: r"..." / r'...' / R"..." / R'...'
      if (
        (code === 114 || code === 82) &&
        pos + 1 < len &&
        (source.charCodeAt(pos + 1) === 34 || source.charCodeAt(pos + 1) === 39)
      ) {
        const start = pos;
        const quote = source.charCodeAt(pos + 1);
        pos += 2;
        const contentStart = pos;
        while (pos < len && source.charCodeAt(pos) !== quote) {
          pos += 1;
        }
        if (pos >= len) {
          return Effect.fail(makeError("Unterminated raw string literal", start, len, source));
        }
        const value = source.slice(contentStart, pos);
        pos += 1; // consume closing quote
        tokens.push({
          kind: "String",
          value,
          span: { start, end: pos },
        });
        continue;
      }

      // Quoted string: "..." or '...'
      if (code === 34 || code === 39) {
        const start = pos;
        const quote = code;
        pos += 1;
        let value = "";
        let closed = false;
        while (pos < len) {
          const c = source.charCodeAt(pos);
          if (c === quote) {
            pos += 1;
            closed = true;
            break;
          }
          if (c === 92) {
            // backslash
            const escStart = pos;
            pos += 1;
            if (pos >= len) {
              return Effect.fail(makeError("Unterminated string literal", start, len, source));
            }
            const next = source.charAt(pos);
            pos += 1;
            switch (next) {
              case "n":
                value += "\n";
                break;
              case "t":
                value += "\t";
                break;
              case "r":
                value += "\r";
                break;
              case "\\":
                value += "\\";
                break;
              case '"':
                value += '"';
                break;
              case "'":
                value += "'";
                break;
              case "b":
                value += "\b";
                break;
              case "f":
                value += "\f";
                break;
              case "v":
                value += "\v";
                break;
              case "0":
                value += "\0";
                break;
              case "u": {
                if (pos + 4 > len) {
                  return Effect.fail(
                    makeError("Invalid unicode escape sequence", escStart, len, source),
                  );
                }
                const hex = source.slice(pos, pos + 4);
                for (let i = 0; i < 4; i += 1) {
                  if (!isHexDigit(hex.charCodeAt(i))) {
                    return Effect.fail(
                      makeError(
                        `Invalid unicode escape sequence '\\u${hex}'`,
                        escStart,
                        pos + 4,
                        source,
                      ),
                    );
                  }
                }
                value += String.fromCharCode(Number.parseInt(hex, 16));
                pos += 4;
                break;
              }
              default:
                return Effect.fail(
                  makeError(`Invalid escape sequence '\\${next}'`, escStart, pos, source),
                );
            }
          } else {
            value += source.charAt(pos);
            pos += 1;
          }
        }
        if (!closed) {
          return Effect.fail(makeError("Unterminated string literal", start, len, source));
        }
        tokens.push({
          kind: "String",
          value,
          span: { start, end: pos },
        });
        continue;
      }

      // Number: int, float, scientific, hex, or leading-dot float (.5)
      if (isDigit(code) || (code === 46 && pos + 1 < len && isDigit(source.charCodeAt(pos + 1)))) {
        const start = pos;
        if (
          code === 48 &&
          pos + 1 < len &&
          (source.charCodeAt(pos + 1) === 120 || source.charCodeAt(pos + 1) === 88)
        ) {
          // Hex literal: 0x...
          pos += 2;
          const hexStart = pos;
          while (pos < len && isHexDigit(source.charCodeAt(pos))) {
            pos += 1;
          }
          if (pos === hexStart) {
            return Effect.fail(makeError("Invalid hexadecimal literal", start, pos, source));
          }
          tokens.push({
            kind: "Number",
            value: source.slice(start, pos),
            span: { start, end: pos },
          });
          continue;
        }

        if (code === 46) {
          // Leading-dot float: .5
          pos += 1;
          while (pos < len && isDigit(source.charCodeAt(pos))) {
            pos += 1;
          }
        } else {
          while (pos < len && isDigit(source.charCodeAt(pos))) {
            pos += 1;
          }
          // Fractional part: only consume '.' if followed by a digit (avoids eating '..' range or '.method')
          if (
            pos < len &&
            source.charCodeAt(pos) === 46 &&
            pos + 1 < len &&
            isDigit(source.charCodeAt(pos + 1))
          ) {
            pos += 1;
            while (pos < len && isDigit(source.charCodeAt(pos))) {
              pos += 1;
            }
          }
        }

        // Scientific exponent: e/E [+-]? digits
        if (pos < len && (source.charCodeAt(pos) === 101 || source.charCodeAt(pos) === 69)) {
          pos += 1;
          if (pos < len && (source.charCodeAt(pos) === 43 || source.charCodeAt(pos) === 45)) {
            pos += 1;
          }
          const expStart = pos;
          while (pos < len && isDigit(source.charCodeAt(pos))) {
            pos += 1;
          }
          if (pos === expStart) {
            return Effect.fail(makeError("Invalid numeric exponent", start, pos, source));
          }
        }

        tokens.push({
          kind: "Number",
          value: source.slice(start, pos),
          span: { start, end: pos },
        });
        continue;
      }

      // Identifier or keyword
      if (isIdentStart(code)) {
        const start = pos;
        pos += 1;
        while (pos < len && isIdentContinue(source.charCodeAt(pos))) {
          pos += 1;
        }
        const value = source.slice(start, pos);
        const kind = Object.hasOwn(keywords, value) ? keywords[value]! : "Identifier";
        tokens.push({
          kind,
          value,
          span: { start, end: pos },
        });
        continue;
      }

      // Two-character operators
      if (pos + 1 < len) {
        const two = source.slice(pos, pos + 2);
        if (Object.hasOwn(TWO_CHAR_OPS, two)) {
          tokens.push({
            kind: TWO_CHAR_OPS[two]!,
            value: two,
            span: { start: pos, end: pos + 2 },
          });
          pos += 2;
          continue;
        }
      }

      // Single-character operators
      const one = source.charAt(pos);
      if (Object.hasOwn(SINGLE_CHAR_OPS, one)) {
        tokens.push({
          kind: SINGLE_CHAR_OPS[one]!,
          value: one,
          span: { start: pos, end: pos + 1 },
        });
        pos += 1;
        continue;
      }

      return Effect.fail(makeError(`Unexpected character '${one}'`, pos, pos + 1, source));
    }

    tokens.push({
      kind: "EOF",
      value: "",
      span: { start: len, end: len },
    });

    return Effect.succeed(tokens);
  });

export const tokenize = (
  source: string,
  options?: TokenizeOptions,
): Effect.Effect<ReadonlyArray<Token>, ExprParseError | ExprLimitError> =>
  Effect.gen(function* () {
    const dialect: Dialect = options?.dialect ?? "expr";
    const limits = yield* getLimits(options?.limits);
    yield* checkExpressionLength(source.length, limits);
    return yield* lexTokens(source, dialect);
  });
