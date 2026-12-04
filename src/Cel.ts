import type { Effect, Layer, Schema } from "effect";
import { analyze as analyzeSource, type AnalysisResult } from "./Analyze.js";
import type { BinaryOp, Expr } from "./Ast.js";
import { celBuiltins, celBuiltinTypes } from "./builtins/cel.js";
import type { ExprFunctions, FunctionRegistry } from "./builtins/core.js";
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

const CEL_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const escapeCelString = (value: string): string => {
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

const formatCelNumber = (value: number, isFloat?: boolean): string => {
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

const celBinaryPrec = (op: BinaryOp): number => {
  switch (op) {
    case "??":
      return 1;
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
    case "not in":
      return 10;
    case "**":
      return 11;
    case "contains":
    case "startsWith":
    case "endsWith":
    case "matches":
      return 12;
  }
};

const celPrec = (node: Expr): number => {
  switch (node._tag) {
    case "Conditional":
      return 1;
    case "Binary":
      return celBinaryPrec(node.op);
    case "Pipe":
      return node.right._tag === "Call" && node.right.receiver === undefined ? 13 : 6;
    case "Unary":
      return node.op === "+" ? celPrec(node.operand) : 10;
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
      if (node.name === "has" || node.name === "count") {
        return 13;
      }
      if (node.name === "none") {
        return 10;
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

const wrapCel = (
  node: Expr,
  minPrec: number,
  selfVar: string | undefined,
  depth: number,
): string => {
  const printed = printCelNode(node, selfVar, depth);
  return celPrec(node) < minPrec ? `(${printed})` : printed;
};

const printCelMember = (
  object: Expr,
  property: string,
  selfVar: string | undefined,
  depth: number,
): string => {
  const objStr = wrapCel(object, 12, selfVar, depth);
  if (CEL_IDENT_RE.test(property)) {
    return `${objStr}.${property}`;
  }
  if (
    property.length > 0 &&
    !property.includes("`") &&
    !property.includes("\n") &&
    !property.includes("\r")
  ) {
    return `${objStr}.\`${property}\``;
  }
  return `${objStr}[${escapeCelString(property)}]`;
};

const printCelNode = (node: Expr, selfVar: string | undefined, depth: number): string => {
  switch (node._tag) {
    case "NullLiteral":
      return "null";
    case "BooleanLiteral":
      return node.value ? "true" : "false";
    case "NumberLiteral":
      return formatCelNumber(node.value, node.isFloat);
    case "StringLiteral":
      return escapeCelString(node.value);
    case "Identifier":
      return node.name;
    case "Self":
      return selfVar ?? "#";
    case "Unary": {
      if (node.op === "+") {
        return printCelNode(node.operand, selfVar, depth);
      }
      const needsParens =
        celPrec(node.operand) < 10 ||
        (node.op === "-" &&
          ((node.operand._tag === "Unary" && node.operand.op === "-") ||
            (node.operand._tag === "NumberLiteral" &&
              (node.operand.value < 0 || Object.is(node.operand.value, -0)))));
      const inner = printCelNode(node.operand, selfVar, depth);
      return needsParens ? `${node.op}(${inner})` : `${node.op}${inner}`;
    }
    case "Binary": {
      if (node.op === "not in") {
        const left = wrapCel(node.left, 5, selfVar, depth);
        const right = wrapCel(node.right, 6, selfVar, depth);
        return `!(${left} in ${right})`;
      }
      if (
        node.op === "contains" ||
        node.op === "startsWith" ||
        node.op === "endsWith" ||
        node.op === "matches"
      ) {
        const left = wrapCel(node.left, 12, selfVar, depth);
        const right = printCelNode(node.right, selfVar, depth);
        return `${left}.${node.op}(${right})`;
      }
      if (node.op === "??") {
        const left = wrapCel(node.left, 5, selfVar, depth);
        const right = printCelNode(node.right, selfVar, depth);
        return `${left} != null ? ${left} : ${right}`;
      }
      if (node.op === "**") {
        const left = wrapCel(node.left, 12, selfVar, depth);
        const right = wrapCel(node.right, 10, selfVar, depth);
        return `${left} ** ${right}`;
      }
      if (node.op === "..") {
        const left = wrapCel(node.left, 7, selfVar, depth);
        const right = wrapCel(node.right, 8, selfVar, depth);
        return `${left}..${right}`;
      }
      const prec = celBinaryPrec(node.op);
      const left = wrapCel(node.left, prec, selfVar, depth);
      const right = wrapCel(node.right, prec + 1, selfVar, depth);
      return `${left} ${node.op} ${right}`;
    }
    case "Conditional": {
      const test = wrapCel(node.test, 2, selfVar, depth);
      const consequent = printCelNode(node.consequent, selfVar, depth);
      const alternate = printCelNode(node.alternate, selfVar, depth);
      return `${test} ? ${consequent} : ${alternate}`;
    }
    case "Member":
      return printCelMember(node.object, node.property, selfVar, depth);
    case "Index": {
      const obj = wrapCel(node.object, 12, selfVar, depth);
      const idx = printCelNode(node.index, selfVar, depth);
      return `${obj}[${idx}]`;
    }
    case "Slice": {
      const obj = wrapCel(node.object, 12, selfVar, depth);
      const start = node.start !== undefined ? printCelNode(node.start, selfVar, depth) : "";
      const end = node.end !== undefined ? printCelNode(node.end, selfVar, depth) : "";
      return `${obj}[${start}:${end}]`;
    }
    case "List":
      return `[${node.elements.map((el) => printCelNode(el, selfVar, depth)).join(", ")}]`;
    case "Map":
      return `{${node.entries
        .map(
          (entry) =>
            `${printCelNode(entry.key, selfVar, depth)}: ${printCelNode(entry.value, selfVar, depth)}`,
        )
        .join(", ")}}`;
    case "Call": {
      const args = node.args.map((arg) => printCelNode(arg, selfVar, depth)).join(", ");
      if (node.receiver !== undefined) {
        const recv = wrapCel(node.receiver, 12, selfVar, depth);
        return `${recv}.${node.callee}(${args})`;
      }
      return `${node.callee}(${args})`;
    }
    case "Pipe": {
      if (node.right._tag === "Call" && node.right.receiver === undefined) {
        const allArgs = [node.left, ...node.right.args]
          .map((arg) => printCelNode(arg, selfVar, depth))
          .join(", ");
        return `${node.right.callee}(${allArgs})`;
      }
      const left = wrapCel(node.left, 6, selfVar, depth);
      const right = wrapCel(node.right, 7, selfVar, depth);
      return `${left} | ${right}`;
    }
    case "Macro": {
      if (node.name === "has") {
        if (node.target._tag === "Member") {
          return `has(${printCelNode(node.target, selfVar, depth)})`;
        }
        if (node.predicate._tag === "Member") {
          return `has(${printCelNode(node.predicate, selfVar, depth)})`;
        }
        if (node.predicate._tag === "StringLiteral") {
          return `has(${printCelMember(node.target, node.predicate.value, selfVar, depth)})`;
        }
        return `has(${printCelNode(node.target, selfVar, depth)})`;
      }
      const target = wrapCel(node.target, 12, selfVar, depth);
      const varName = node.variable ?? (depth === 0 ? "x" : `x${depth}`);
      const nextDepth = node.variable === undefined ? depth + 1 : depth;
      const pred = printCelNode(node.predicate, varName, nextDepth);
      if (node.name === "map" && node.transform !== undefined) {
        const transform = printCelNode(node.transform, varName, nextDepth);
        return `${target}.map(${varName}, ${pred}, ${transform})`;
      }
      if (node.name === "none") {
        return `!${target}.exists(${varName}, ${pred})`;
      }
      if (node.name === "count") {
        return `size(${target}.filter(${varName}, ${pred}))`;
      }
      return `${target}.${node.name}(${varName}, ${pred})`;
    }
  }
};

/**
 * Print an AST (or `TypedExpression`) into valid CEL source syntax.
 */
export const print = (expr: Expr | { readonly ast: Expr }): string =>
  printCelNode("ast" in expr ? expr.ast : expr, undefined, 0);

/**
 * Alias for `Cel.print` — serialize an AST (or `TypedExpression`) to CEL source syntax.
 */
export const toCel = print;

/**
 * CEL dialect configuration containing only core + CEL builtins and type signatures.
 */
export const celDialect: ExprDialectConfig = {
  dialect: "cel",
  builtins: celBuiltins,
  builtinTypes: celBuiltinTypes,
  print,
};

/**
 * Effect Layer providing the CEL `ExprDialect`.
 */
export const CelLayer: Layer.Layer<ExprDialect> = ExprDialect.layer(celDialect);

/**
 * Alias for `CelLayer`.
 */
export const layer: Layer.Layer<ExprDialect> = CelLayer;

/**
 * Create a combined Layer providing the CEL dialect together with one or more `ExprExtension`s.
 */
export const withExtensions = (
  ...extensions: ReadonlyArray<ExprExtension>
): Layer.Layer<ExprDialect | ExprFunctions | ExprTypeSignatures> =>
  extendDialect(celDialect, ...extensions);

/**
 * Parse a CEL expression string into an AST.
 */
export const parse = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<Expr, ExprParseError | ExprLimitError> =>
  parseSource(source, { ...options, dialect: "cel" });

/**
 * Parse and evaluate a CEL expression string using only CEL builtins.
 */
export const evaluate = <E = never, R = never>(
  source: string,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprParseError | ExprEvalError | ExprLimitError | E, R> =>
  evaluateWith(source, celBuiltins, context, { ...options, dialect: "cel" });

/**
 * Evaluate a parsed CEL AST using only CEL builtins.
 */
export const evaluateAst = <E = never, R = never>(
  ast: Expr,
  context?: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  evaluateAstWith(ast, celBuiltins, context, { ...options, dialect: "cel" });

/**
 * Compile a CEL expression string for repeated evaluation using only CEL builtins.
 */
export const compile = (
  source: string,
  options?: Omit<ParseOptions, "dialect"> & { readonly functions?: FunctionRegistry | undefined },
): Effect.Effect<CompiledExpr, ExprParseError | ExprLimitError> =>
  compileWith(source, celBuiltins, { ...options, dialect: "cel" });

/**
 * Parse and statically typecheck a CEL expression string using only CEL builtin signatures.
 */
export const check = (
  source: string,
  envOrSchema: TypeEnv | Schema.Top,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes"> & Omit<ParseOptions, "dialect">,
): Effect.Effect<CheckResult, ExprParseError | ExprLimitError> =>
  checkWith(source, envOrSchema, celBuiltinTypes, { ...options, dialect: "cel" });

/**
 * Statically typecheck a parsed CEL AST using only CEL builtin signatures.
 */
export const checkAst = (
  ast: Expr,
  env: TypeEnv,
  options?: Omit<CheckOptions, "dialect" | "builtinTypes">,
): Effect.Effect<CheckResult> =>
  checkAstWith(ast, env, celBuiltinTypes, { ...options, dialect: "cel" });

/**
 * Partially evaluate a parsed CEL AST with known values using only CEL builtins.
 */
export const partialEval = (
  ast: Expr,
  known: Readonly<Record<string, unknown>>,
  options?: Omit<EvalOptions, "dialect" | "builtins">,
): Effect.Effect<Expr, ExprEvalError | ExprLimitError> =>
  partialEvalWith(ast, celBuiltins, known, { ...options, dialect: "cel" });

/**
 * Parse and statically analyze a CEL expression string.
 */
export const analyze = (
  source: string,
  options?: Omit<ParseOptions, "dialect">,
): Effect.Effect<AnalysisResult, ExprParseError | ExprLimitError> =>
  analyzeSource(source, { ...options, dialect: "cel" });

/**
 * CEL dialect namespace bundling the dialect config, Layer, extension helper, and pre-bound APIs.
 */
export const Cel = {
  dialect: celDialect,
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
