import type { Effect, Layer, Schema } from "effect";
import { analyze as analyzeSource, type AnalysisResult } from "./Analyze.js";
import type { BinaryOp, Expr, MacroName } from "./Ast.js";
import type { ExprFunctions, FunctionRegistry } from "./builtins/core.js";
import { exprBuiltins, exprBuiltinTypes } from "./builtins/expr.js";
import {
  checkAstWith,
  checkWith,
  type CheckOptions,
  type CheckResult,
  type ExprTypeSignatures,
} from "./Check.js";
import type { ExprEvalError, ExprLimitError, ExprParseError } from "./Diagnostic.js";
import {
  ExprDialect,
  extendDialect,
  type ExprDialectConfig,
  type ExprExtension,
} from "./Engine.js";
import {
  compileWith,
  evaluateAstWith,
  evaluateWith,
  partialEvalWith,
  type CompiledExpr,
  type EvalOptions,
} from "./Eval.js";
import { parse as parseSource, type ParseOptions } from "./Parser.js";
import type { TypeEnv } from "./Type.js";
import type { ExprValue } from "./Value.js";

const EXPR_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const EXPR_MACRO_FUNC_NAMES: Readonly<Record<Exclude<MacroName, "has">, string>> = {
  all: "all",
  exists: "any",
  exists_one: "one",
  none: "none",
  filter: "filter",
  map: "map",
  count: "count",
  sum: "sum",
  find: "find",
};

const escapeExprString = (value: string): string => {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charAt(i);
    const code = value.charCodeAt(i);
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\n":
        out += "\\n";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\b":
        out += "\\b";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\v":
        out += "\\v";
        break;
      case "\x07":
        out += "\\a";
        break;
      default:
        if (code < 0x20 || code === 0x7f) {
          out += `\\x${code.toString(16).padStart(2, "0")}`;
        } else {
          out += ch;
        }
        break;
    }
  }
  out += '"';
  return out;
};

const formatExprNumber = (value: number, isFloat?: boolean): string => {
  if (Number.isNaN(value)) {
    return "0.0 / 0.0";
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? "1.0 / 0.0" : "-1.0 / 0.0";
  }
  if (Object.is(value, -0)) {
    return "-0.0";
  }
  const str = String(value);
  if (isFloat === true && !str.includes(".") && !str.includes("e") && !str.includes("E")) {
    return `${str}.0`;
  }
  return str;
};

const exprBinaryPrec = (op: BinaryOp): number => {
  switch (op) {
    case "??":
      return 2;
    case "||":
      return 3;
    case "&&":
      return 4;
    case "==":
    case "!=":
    case "<":
    case "<=":
    case ">":
    case ">=":
    case "in":
    case "not in":
    case "contains":
    case "startsWith":
    case "endsWith":
    case "matches":
      return 5;
    case "..":
      return 7;
    case "+":
    case "-":
      return 8;
    case "*":
    case "/":
    case "%":
      return 9;
    case "**":
      return 11;
  }
};

const exprPrec = (node: Expr): number => {
  switch (node._tag) {
    case "Conditional":
      return 1;
    case "Binary":
      return exprBinaryPrec(node.op);
    case "Pipe":
      return 6;
    case "Unary":
      return 10;
    case "NumberLiteral":
      if (!Number.isFinite(node.value)) {
        return 9;
      }
      return node.value < 0 || Object.is(node.value, -0) ? 10 : 13;
    case "Member":
    case "Index":
    case "Slice":
      return 12;
    case "Call":
      return node.receiver !== undefined ? 12 : 13;
    case "Macro":
      if (node.name === "has" || node.variable === undefined) {
        return 13;
      }
      return 12;
    case "NullLiteral":
    case "BooleanLiteral":
    case "StringLiteral":
    case "Identifier":
    case "Self":
    case "List":
    case "Map":
      return 13;
  }
};

const wrapExpr = (node: Expr, minPrec: number): string => {
  const printed = printExprNode(node);
  return exprPrec(node) < minPrec ? `(${printed})` : printed;
};

const printExprMember = (object: Expr, property: string, optional: boolean): string => {
  const objStr = wrapExpr(object, 12);
  if (EXPR_IDENT_RE.test(property)) {
    return `${objStr}${optional ? "?." : "."}${property}`;
  }
  return `${objStr}${optional ? "?.[" : "["}${escapeExprString(property)}]`;
};

const printExprNode = (node: Expr): string => {
  switch (node._tag) {
    case "NullLiteral":
      return "nil";
    case "BooleanLiteral":
      return node.value ? "true" : "false";
    case "NumberLiteral":
      return formatExprNumber(node.value, node.isFloat);
    case "StringLiteral":
      return escapeExprString(node.value);
    case "Identifier":
      return node.name;
    case "Self":
      return "#";
    case "Unary": {
      const needsParens =
        exprPrec(node.operand) < 10 ||
        (node.op === "-" &&
          ((node.operand._tag === "Unary" && node.operand.op === "-") ||
            (node.operand._tag === "NumberLiteral" &&
              (node.operand.value < 0 || Object.is(node.operand.value, -0))))) ||
        (node.op === "+" && node.operand._tag === "Unary" && node.operand.op === "+");
      const inner = printExprNode(node.operand);
      return needsParens ? `${node.op}(${inner})` : `${node.op}${inner}`;
    }
    case "Binary": {
      if (node.op === "**") {
        const left = wrapExpr(node.left, 12);
        const right = wrapExpr(node.right, 10);
        return `${left} ** ${right}`;
      }
      if (node.op === "..") {
        const left = wrapExpr(node.left, 7);
        const right = wrapExpr(node.right, 8);
        return `${left}..${right}`;
      }
      const prec = exprBinaryPrec(node.op);
      const left = wrapExpr(node.left, prec);
      const right = wrapExpr(node.right, prec + 1);
      return `${left} ${node.op} ${right}`;
    }
    case "Conditional": {
      const test = wrapExpr(node.test, 2);
      const consequent = printExprNode(node.consequent);
      const alternate = printExprNode(node.alternate);
      return `${test} ? ${consequent} : ${alternate}`;
    }
    case "Member":
      return printExprMember(node.object, node.property, node.optional);
    case "Index": {
      const obj = wrapExpr(node.object, 12);
      const idx = printExprNode(node.index);
      return `${obj}${node.optional ? "?.[" : "["}${idx}]`;
    }
    case "Slice": {
      const obj = wrapExpr(node.object, 12);
      const start = node.start !== undefined ? printExprNode(node.start) : "";
      const end = node.end !== undefined ? printExprNode(node.end) : "";
      return `${obj}[${start}:${end}]`;
    }
    case "Pipe": {
      const left = wrapExpr(node.left, 6);
      const right = wrapExpr(node.right, 7);
      return `${left} | ${right}`;
    }
    case "List":
      return `[${node.elements.map(printExprNode).join(", ")}]`;
    case "Map":
      return `{${node.entries
        .map((entry) => `${printExprNode(entry.key)}: ${printExprNode(entry.value)}`)
        .join(", ")}}`;
    case "Call": {
      const args = node.args.map(printExprNode).join(", ");
      if (node.receiver !== undefined) {
        const recv = wrapExpr(node.receiver, 12);
        return `${recv}.${node.callee}(${args})`;
      }
      return `${node.callee}(${args})`;
    }
    case "Macro": {
      if (node.name === "has") {
        if (node.target._tag === "Member") {
          return `has(${printExprNode(node.target)})`;
        }
        if (node.predicate._tag === "Member") {
          return `has(${printExprNode(node.predicate)})`;
        }
        if (node.predicate._tag === "StringLiteral") {
          return `has(${printExprMember(node.target, node.predicate.value, false)})`;
        }
        return `has(${printExprNode(node.target)})`;
      }
      if (node.variable !== undefined) {
        const target = wrapExpr(node.target, 12);
        const pred = printExprNode(node.predicate);
        if (node.name === "map" && node.transform !== undefined) {
          return `${target}.map(${node.variable}, ${pred}, ${printExprNode(node.transform)})`;
        }
        return `${target}.${node.name}(${node.variable}, ${pred})`;
      }
      const target = printExprNode(node.target);
      if (
        node.name === "count" &&
        node.predicate._tag === "BooleanLiteral" &&
        node.predicate.value === true
      ) {
        return `count(${target})`;
      }
      if (node.name === "sum" && node.predicate._tag === "Self") {
        return `sum(${target})`;
      }
      const pred = printExprNode(node.predicate);
      if (node.name === "map" && node.transform !== undefined) {
        return `map(filter(${target}, ${pred}), ${printExprNode(node.transform)})`;
      }
      const funcName = EXPR_MACRO_FUNC_NAMES[node.name];
      return `${funcName}(${target}, ${pred})`;
    }
  }
};

/**
 * Print an AST (or `TypedExpression`) into valid expr-lang source syntax.
 */
export const print = (expr: Expr | { readonly ast: Expr }): string =>
  printExprNode("ast" in expr ? expr.ast : expr);

/**
 * Alias for `ExprLang.print` — serialize an AST (or `TypedExpression`) to expr-lang source syntax.
 */
export const toExprLang = print;

/**
 * expr-lang dialect configuration containing only core + expr-lang builtins and type signatures.
 */
export const exprLangDialect: ExprDialectConfig = {
  dialect: "expr",
  builtins: exprBuiltins,
  builtinTypes: exprBuiltinTypes,
  print,
};

/**
 * Effect Layer providing the expr-lang `ExprDialect`.
 */
export const ExprLangLayer: Layer.Layer<ExprDialect> = ExprDialect.layer(exprLangDialect);

/**
 * Alias for `ExprLangLayer`.
 */
export const layer: Layer.Layer<ExprDialect> = ExprLangLayer;

/**
 * Create a combined Layer providing the expr-lang dialect together with one or more `ExprExtension`s.
 */
export const withExtensions = (
  ...extensions: ReadonlyArray<ExprExtension>
): Layer.Layer<ExprDialect | ExprFunctions | ExprTypeSignatures> =>
  extendDialect(exprLangDialect, ...extensions);

/**
 * Parse an expr-lang expression string into an AST.
 */
export const parse = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<Expr, ExprParseError | ExprLimitError> =>
  parseSource(source, { ...options, dialect: "expr" });

/**
 * Parse and evaluate an expr-lang expression string using only expr-lang builtins.
 */
export const evaluate = <E = never, R = never>(
  source: string,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprParseError | ExprEvalError | ExprLimitError | E, R> =>
  evaluateWith(source, exprBuiltins, context, { ...options, dialect: "expr" });

/**
 * Evaluate a parsed expr-lang AST using only expr-lang builtins.
 */
export const evaluateAst = <E = never, R = never>(
  ast: Expr,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  evaluateAstWith(ast, exprBuiltins, context, { ...options, dialect: "expr" });

/**
 * Compile an expr-lang expression string for repeated evaluation using only expr-lang builtins.
 */
export const compile = (
  source: string,
  options?: Omit<ParseOptions, "dialect"> & { readonly functions?: FunctionRegistry | undefined },
): Effect.Effect<CompiledExpr, ExprParseError | ExprLimitError> =>
  compileWith(source, exprBuiltins, { ...options, dialect: "expr" });

/**
 * Parse and statically typecheck an expr-lang expression string using only expr-lang builtin signatures.
 */
export const check = (
  source: string,
  envOrSchema: TypeEnv | Schema.Top,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes"> & Omit<ParseOptions, "dialect">,
): Effect.Effect<CheckResult, ExprParseError | ExprLimitError> =>
  checkWith(source, envOrSchema, exprBuiltinTypes, { ...options, dialect: "expr" });

/**
 * Statically typecheck a parsed expr-lang AST using only expr-lang builtin signatures.
 */
export const checkAst = (
  ast: Expr,
  env: TypeEnv,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes">,
): Effect.Effect<CheckResult> =>
  checkAstWith(ast, env, exprBuiltinTypes, { ...options, dialect: "expr" });

/**
 * Partially evaluate a parsed expr-lang AST with known values using only expr-lang builtins.
 */
export const partialEval = (
  ast: Expr,
  known: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions, "dialect" | "builtins">,
): Effect.Effect<Expr, ExprEvalError | ExprLimitError> =>
  partialEvalWith(ast, exprBuiltins, known, { ...options, dialect: "expr" });

/**
 * Parse and statically analyze an expr-lang expression string.
 */
export const analyze = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<AnalysisResult, ExprParseError | ExprLimitError> =>
  analyzeSource(source, { ...options, dialect: "expr" });

/**
 * expr-lang dialect namespace bundling the dialect config, Layer, extension helper, and pre-bound APIs.
 */
export const ExprLang = {
  dialect: exprLangDialect,
  layer,
  withExtensions,
  parse,
  evaluate,
  evaluateAst,
  compile,
  check,
  checkAst,
  partialEval,
  analyze,
  print,
} as const;
