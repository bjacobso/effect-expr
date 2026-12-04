import { Effect } from "effect";
import type { Expr } from "./Ast.js";
import type { ExprLimitError, ExprParseError } from "./Diagnostic.js";
import { type ParseOptions, parse } from "./Parser.js";

export interface AnalysisResult {
  readonly roots: ReadonlyArray<string>;
  readonly paths: ReadonlyArray<string>;
  readonly functions: ReadonlyArray<string>;
}

const extractMemberPath = (
  expr: Expr,
  bound: ReadonlySet<string>,
): { readonly root: string; readonly path: string } | undefined => {
  if (expr._tag === "Identifier") {
    if (bound.has(expr.name)) {
      return undefined;
    }
    return { root: expr.name, path: expr.name };
  }
  if (expr._tag === "Member") {
    const inner = extractMemberPath(expr.object, bound);
    if (inner === undefined) {
      return undefined;
    }
    return { root: inner.root, path: `${inner.path}.${expr.property}` };
  }
  return undefined;
};

/**
 * Statically analyze an AST to extract free root variables (excluding macro-bound
 * variables), full dotted property paths, and called function names.
 */
export const analyzeAst = (ast: Expr): AnalysisResult => {
  const roots = new Set<string>();
  const paths = new Set<string>();
  const functions = new Set<string>();

  const visit = (node: Expr, bound: ReadonlySet<string>): void => {
    switch (node._tag) {
      case "NullLiteral":
      case "BooleanLiteral":
      case "NumberLiteral":
      case "StringLiteral":
      case "Self":
        return;

      case "Identifier":
        if (!bound.has(node.name)) {
          roots.add(node.name);
          paths.add(node.name);
        }
        return;

      case "Unary":
        visit(node.operand, bound);
        return;

      case "Binary":
        visit(node.left, bound);
        visit(node.right, bound);
        return;

      case "Conditional":
        visit(node.test, bound);
        visit(node.consequent, bound);
        visit(node.alternate, bound);
        return;

      case "Member": {
        const extracted = extractMemberPath(node, bound);
        if (extracted !== undefined) {
          roots.add(extracted.root);
          paths.add(extracted.path);
          return;
        }
        visit(node.object, bound);
        return;
      }

      case "Index":
        visit(node.object, bound);
        visit(node.index, bound);
        return;

      case "Slice":
        visit(node.object, bound);
        if (node.start !== undefined) {
          visit(node.start, bound);
        }
        if (node.end !== undefined) {
          visit(node.end, bound);
        }
        return;

      case "Call":
        functions.add(node.callee);
        if (node.receiver !== undefined) {
          visit(node.receiver, bound);
        }
        for (const arg of node.args) {
          visit(arg, bound);
        }
        return;

      case "List":
        for (const element of node.elements) {
          visit(element, bound);
        }
        return;

      case "Map":
        for (const entry of node.entries) {
          visit(entry.key, bound);
          visit(entry.value, bound);
        }
        return;

      case "Macro": {
        visit(node.target, bound);
        const nextBound = node.variable !== undefined ? new Set([...bound, node.variable]) : bound;
        visit(node.predicate, nextBound);
        if (node.transform !== undefined) {
          visit(node.transform, nextBound);
        }
        return;
      }

      case "Pipe":
        visit(node.left, bound);
        visit(node.right, bound);
        return;
    }
  };

  visit(ast, new Set<string>());

  return {
    roots: Array.from(roots),
    paths: Array.from(paths),
    functions: Array.from(functions),
  };
};

/**
 * Parse and analyze an expression string.
 */
export const analyze = (
  source: string,
  options?: ParseOptions,
): Effect.Effect<AnalysisResult, ExprParseError | ExprLimitError> =>
  Effect.map(parse(source, options), analyzeAst);
