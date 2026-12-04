import { Effect, Option } from "effect";
import type { Binary, Call, Dialect, Expr, Macro, MacroName, Member, Unary } from "./Ast.js";
import {
  ExprFunctions,
  evalRegexMatch,
  hasBuiltin,
  invokeBuiltin,
  type FunctionRegistry,
} from "./Builtins.js";
import {
  ExprEvalError,
  type ExprLimitError,
  type ExprParseError,
  type SourceSpan,
} from "./Diagnostic.js";
import {
  checkCollectionSize,
  checkSteps,
  checkStringLength,
  getLimits,
  type ExprLimits,
} from "./Limits.js";
import { parse, type ParseOptions } from "./Parser.js";
import {
  compareValues,
  deepEqual,
  isBlockedProperty,
  isDuration,
  isExprRecord,
  isTimestamp,
  toExprValue,
  typeOfValue,
  type ExprValue,
} from "./Value.js";

export interface EvalOptions<E = never, R = never> {
  readonly dialect?: Dialect | undefined;
  readonly limits?: Partial<ExprLimits> | undefined;
  readonly functions?: FunctionRegistry<E, R> | undefined;
}

export interface CompiledExpr {
  readonly ast: Expr;
  readonly dialect: Dialect;
  readonly evaluate: <E = never, R = never>(
    context?: Readonly<Record<string, unknown>>,
    options?: EvalOptions<E, R>,
  ) => Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R>;
}

interface EvalState<E, R> {
  readonly dialect: Dialect;
  readonly limits: ExprLimits;
  readonly context: Readonly<Record<string, unknown>> | undefined;
  readonly functions: FunctionRegistry<E, R> | undefined;
  readonly serviceFunctions: FunctionRegistry;
  steps: number;
}

interface EvalScope {
  readonly bindings: ReadonlyMap<string, ExprValue>;
  readonly hasSelf: boolean;
  readonly self: ExprValue;
}

const EMPTY_SCOPE: EvalScope = {
  bindings: new Map(),
  hasSelf: false,
  self: null,
};

const withSelf = (scope: EvalScope, value: ExprValue): EvalScope => ({
  bindings: scope.bindings,
  hasSelf: true,
  self: value,
});

const withBinding = (
  scope: EvalScope,
  variable: string | undefined,
  value: ExprValue,
): EvalScope => {
  if (variable === undefined) {
    return withSelf(scope, value);
  }
  const next = new Map(scope.bindings);
  next.set(variable, value);
  return {
    bindings: next,
    hasSelf: true,
    self: value,
  };
};

const expectBoolean = (
  value: ExprValue,
  context: string,
  span?: SourceSpan,
): Effect.Effect<boolean, ExprEvalError> =>
  typeof value === "boolean"
    ? Effect.succeed(value)
    : Effect.fail(
        new ExprEvalError({
          message: `${context} expects boolean, got ${typeOfValue(value)}`,
          span,
        }),
      );

const containsSelf = (expr: Expr): boolean => {
  switch (expr._tag) {
    case "Self":
      return true;
    case "NullLiteral":
    case "BooleanLiteral":
    case "NumberLiteral":
    case "StringLiteral":
    case "Identifier":
      return false;
    case "Unary":
      return containsSelf(expr.operand);
    case "Binary":
      return containsSelf(expr.left) || containsSelf(expr.right);
    case "Conditional":
      return (
        containsSelf(expr.test) || containsSelf(expr.consequent) || containsSelf(expr.alternate)
      );
    case "Member":
      return containsSelf(expr.object);
    case "Index":
      return containsSelf(expr.object) || containsSelf(expr.index);
    case "Call":
      return (
        (expr.receiver !== undefined && containsSelf(expr.receiver)) || expr.args.some(containsSelf)
      );
    case "List":
      return expr.elements.some(containsSelf);
    case "Map":
      return expr.entries.some((entry) => containsSelf(entry.key) || containsSelf(entry.value));
    case "Macro":
      return containsSelf(expr.target);
    case "Pipe":
      return containsSelf(expr.left);
  }
};

const invokeFunction = <E, R>(
  name: string,
  args: ReadonlyArray<ExprValue>,
  state: EvalState<E, R>,
  span?: SourceSpan,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> => {
  if (state.functions !== undefined && Object.hasOwn(state.functions, name)) {
    return state.functions[name]!(...args);
  }
  if (Object.hasOwn(state.serviceFunctions, name)) {
    return state.serviceFunctions[name]!(...args);
  }
  if (hasBuiltin(name)) {
    return invokeBuiltin(name, args, state.limits, span);
  }
  return Effect.fail(new ExprEvalError({ message: `Unknown function: ${name}`, span }));
};

const evalUnary = <E, R>(
  node: Unary,
  scope: EvalScope,
  state: EvalState<E, R>,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    const val = yield* evalNode(node.operand, scope, state);
    if (node.op === "!") {
      const boolVal = yield* expectBoolean(val, "Unary '!'", node.span);
      return !boolVal;
    }
    if (typeof val === "number") {
      return -val;
    }
    if (isDuration(val)) {
      return { _tag: "Duration", millis: -val.millis };
    }
    return yield* Effect.fail(
      new ExprEvalError({
        message: `Unary '-' expects number or duration, got ${typeOfValue(val)}`,
        span: node.span,
      }),
    );
  });

const evalMembership = (
  needle: ExprValue,
  haystack: ExprValue,
  span: SourceSpan,
): Effect.Effect<boolean, ExprEvalError> => {
  if (Array.isArray(haystack)) {
    return Effect.succeed(haystack.some((item) => deepEqual(item, needle)));
  }
  if (isExprRecord(haystack)) {
    if (typeof needle !== "string") {
      return Effect.fail(
        new ExprEvalError({
          message: `Operator 'in' on map expects string key, got ${typeOfValue(needle)}`,
          span,
        }),
      );
    }
    if (isBlockedProperty(needle)) {
      return Effect.succeed(false);
    }
    return Effect.succeed(Object.hasOwn(haystack, needle));
  }
  if (typeof haystack === "string") {
    if (typeof needle !== "string") {
      return Effect.fail(
        new ExprEvalError({
          message: `Operator 'in' on string expects string, got ${typeOfValue(needle)}`,
          span,
        }),
      );
    }
    return Effect.succeed(haystack.includes(needle));
  }
  return Effect.fail(
    new ExprEvalError({
      message: `Operator 'in' expects list, map, or string on right-hand side, got ${typeOfValue(haystack)}`,
      span,
    }),
  );
};

const evalBinary = <E, R>(
  node: Binary,
  scope: EvalScope,
  state: EvalState<E, R>,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    // Short-circuit operators
    if (node.op === "&&") {
      const left = yield* expectBoolean(
        yield* evalNode(node.left, scope, state),
        "Operator '&&'",
        node.left.span,
      );
      if (!left) {
        return false;
      }
      return yield* expectBoolean(
        yield* evalNode(node.right, scope, state),
        "Operator '&&'",
        node.right.span,
      );
    }

    if (node.op === "||") {
      const left = yield* expectBoolean(
        yield* evalNode(node.left, scope, state),
        "Operator '||'",
        node.left.span,
      );
      if (left) {
        return true;
      }
      return yield* expectBoolean(
        yield* evalNode(node.right, scope, state),
        "Operator '||'",
        node.right.span,
      );
    }

    if (node.op === "??") {
      const left = yield* evalNode(node.left, scope, state);
      if (left !== null) {
        return left;
      }
      return yield* evalNode(node.right, scope, state);
    }

    const left = yield* evalNode(node.left, scope, state);
    const right = yield* evalNode(node.right, scope, state);

    switch (node.op) {
      case "==":
        return deepEqual(left, right);
      case "!=":
        return !deepEqual(left, right);
      case "<":
        return (yield* compareValues(left, right, node.span)) < 0;
      case "<=":
        return (yield* compareValues(left, right, node.span)) <= 0;
      case ">":
        return (yield* compareValues(left, right, node.span)) > 0;
      case ">=":
        return (yield* compareValues(left, right, node.span)) >= 0;
      case "in":
        return yield* evalMembership(left, right, node.span);
      case "not in":
        return !(yield* evalMembership(left, right, node.span));
      case "contains": {
        if (typeof left === "string" && typeof right === "string") {
          return left.includes(right);
        }
        if (Array.isArray(left)) {
          return left.some((item) => deepEqual(item, right));
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator 'contains' does not support ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "startsWith": {
        if (typeof left === "string" && typeof right === "string") {
          return left.startsWith(right);
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator 'startsWith' expects strings, got ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "endsWith": {
        if (typeof left === "string" && typeof right === "string") {
          return left.endsWith(right);
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator 'endsWith' expects strings, got ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "matches": {
        if (typeof left === "string" && typeof right === "string") {
          return yield* evalRegexMatch(left, right, state.limits, node.span);
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator 'matches' expects strings, got ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "+": {
        if (typeof left === "number" && typeof right === "number") {
          return left + right;
        }
        if (typeof left === "string" && typeof right === "string") {
          yield* checkStringLength(left.length + right.length, state.limits, node.span);
          return left + right;
        }
        if (Array.isArray(left) && Array.isArray(right)) {
          yield* checkCollectionSize(left.length + right.length, state.limits, node.span);
          return [...left, ...right];
        }
        if (isTimestamp(left) && isDuration(right)) {
          return new Date(left.getTime() + right.millis);
        }
        if (isDuration(left) && isTimestamp(right)) {
          return new Date(left.millis + right.getTime());
        }
        if (isDuration(left) && isDuration(right)) {
          return { _tag: "Duration", millis: left.millis + right.millis };
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator '+' cannot be applied to ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "-": {
        if (typeof left === "number" && typeof right === "number") {
          return left - right;
        }
        if (isTimestamp(left) && isTimestamp(right)) {
          return { _tag: "Duration", millis: left.getTime() - right.getTime() };
        }
        if (isTimestamp(left) && isDuration(right)) {
          return new Date(left.getTime() - right.millis);
        }
        if (isDuration(left) && isDuration(right)) {
          return { _tag: "Duration", millis: left.millis - right.millis };
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator '-' cannot be applied to ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "*": {
        if (typeof left === "number" && typeof right === "number") {
          return left * right;
        }
        if (isDuration(left) && typeof right === "number") {
          return { _tag: "Duration", millis: left.millis * right };
        }
        if (typeof left === "number" && isDuration(right)) {
          return { _tag: "Duration", millis: left * right.millis };
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator '*' cannot be applied to ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "/": {
        if (typeof left === "number" && typeof right === "number") {
          if (right === 0) {
            return yield* Effect.fail(
              new ExprEvalError({ message: "Division by zero", span: node.span }),
            );
          }
          return left / right;
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator '/' expects numbers, got ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "%": {
        if (typeof left === "number" && typeof right === "number") {
          if (right === 0) {
            return yield* Effect.fail(
              new ExprEvalError({ message: "Modulo by zero", span: node.span }),
            );
          }
          return left % right;
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Operator '%' expects numbers, got ${typeOfValue(left)} and ${typeOfValue(right)}`,
            span: node.span,
          }),
        );
      }
      case "..": {
        if (
          typeof left !== "number" ||
          typeof right !== "number" ||
          !Number.isInteger(left) ||
          !Number.isInteger(right)
        ) {
          return yield* Effect.fail(
            new ExprEvalError({
              message: `Range operator '..' expects integers, got ${typeOfValue(left)} and ${typeOfValue(right)}`,
              span: node.span,
            }),
          );
        }
        if (left > right) {
          return [];
        }
        const count = right - left + 1;
        yield* checkCollectionSize(count, state.limits, node.span);
        const result: Array<number> = [];
        for (let i = left; i <= right; i++) {
          result.push(i);
        }
        return result;
      }
    }
  });

const evalMember = <E, R>(
  node: Member,
  scope: EvalScope,
  state: EvalState<E, R>,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    if (isBlockedProperty(node.property)) {
      return yield* Effect.fail(
        new ExprEvalError({
          message: `Access to forbidden property '${node.property}'`,
          span: node.span,
        }),
      );
    }
    const obj = yield* evalNode(node.object, scope, state);
    if (obj === null) {
      if (node.optional) {
        return null;
      }
      return yield* Effect.fail(
        new ExprEvalError({
          message: `Cannot access property '${node.property}' on null`,
          span: node.span,
        }),
      );
    }
    if (isExprRecord(obj)) {
      if (Object.hasOwn(obj, node.property)) {
        return obj[node.property]!;
      }
      if (node.optional) {
        return null;
      }
      return yield* Effect.fail(
        new ExprEvalError({
          message: `Property '${node.property}' not found`,
          span: node.span,
        }),
      );
    }
    return yield* Effect.fail(
      new ExprEvalError({
        message: `Cannot access property '${node.property}' on ${typeOfValue(obj)}`,
        span: node.span,
      }),
    );
  });

const evalCall = <E, R>(
  node: Call,
  scope: EvalScope,
  state: EvalState<E, R>,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    const args: Array<ExprValue> = [];
    if (node.receiver !== undefined) {
      args.push(yield* evalNode(node.receiver, scope, state));
    }
    for (const arg of node.args) {
      args.push(yield* evalNode(arg, scope, state));
    }
    return yield* invokeFunction(node.callee, args, state, node.span);
  });

const evalHasMacro = <E, R>(
  node: Macro,
  scope: EvalScope,
  state: EvalState<E, R>,
): Effect.Effect<boolean, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    let targetExpr: Expr;
    let propName: string;

    if (node.predicate._tag === "Member") {
      targetExpr = node.predicate.object;
      propName = node.predicate.property;
    } else if (node.target._tag === "Member") {
      targetExpr = node.target.object;
      propName = node.target.property;
    } else if (node.predicate._tag === "StringLiteral") {
      targetExpr = node.target;
      propName = node.predicate.value;
    } else {
      return yield* Effect.fail(
        new ExprEvalError({
          message: "has() macro requires a member expression",
          span: node.span,
        }),
      );
    }

    if (isBlockedProperty(propName)) {
      return yield* Effect.fail(
        new ExprEvalError({
          message: `Access to forbidden property '${propName}'`,
          span: node.span,
        }),
      );
    }

    const obj = yield* evalNode(targetExpr, scope, state);
    if (obj === null) {
      return false;
    }
    if (isExprRecord(obj)) {
      return Object.hasOwn(obj, propName);
    }
    return false;
  });

const PIPED_MACRO_ALIASES: Readonly<Record<string, Exclude<MacroName, "has">>> = {
  all: "all",
  any: "exists",
  exists: "exists",
  one: "exists_one",
  exists_one: "exists_one",
  none: "none",
  filter: "filter",
  map: "map",
  count: "count",
  sum: "sum",
  find: "find",
};

const evalCollectionMacro = <E, R>(
  name: Exclude<MacroName, "has">,
  targetVal: ExprValue,
  variable: string | undefined,
  predicate: Expr,
  transform: Expr | undefined,
  span: SourceSpan,
  scope: EvalScope,
  state: EvalState<E, R>,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    let items: ReadonlyArray<ExprValue>;
    if (Array.isArray(targetVal)) {
      items = targetVal;
    } else if (isExprRecord(targetVal)) {
      items = Object.keys(targetVal);
    } else {
      return yield* Effect.fail(
        new ExprEvalError({
          message: `Macro '${name}' expects list or map, got ${typeOfValue(targetVal)}`,
          span,
        }),
      );
    }

    switch (name) {
      case "all": {
        for (const item of items) {
          const childScope = withBinding(scope, variable, item);
          const pred = yield* expectBoolean(
            yield* evalNode(predicate, childScope, state),
            "Macro 'all' predicate",
            predicate.span,
          );
          if (!pred) {
            return false;
          }
        }
        return true;
      }
      case "exists": {
        for (const item of items) {
          const childScope = withBinding(scope, variable, item);
          const pred = yield* expectBoolean(
            yield* evalNode(predicate, childScope, state),
            "Macro 'exists' predicate",
            predicate.span,
          );
          if (pred) {
            return true;
          }
        }
        return false;
      }
      case "exists_one": {
        let count = 0;
        for (const item of items) {
          const childScope = withBinding(scope, variable, item);
          const pred = yield* expectBoolean(
            yield* evalNode(predicate, childScope, state),
            "Macro 'exists_one' predicate",
            predicate.span,
          );
          if (pred) {
            count += 1;
            if (count > 1) {
              return false;
            }
          }
        }
        return count === 1;
      }
      case "none": {
        for (const item of items) {
          const childScope = withBinding(scope, variable, item);
          const pred = yield* expectBoolean(
            yield* evalNode(predicate, childScope, state),
            "Macro 'none' predicate",
            predicate.span,
          );
          if (pred) {
            return false;
          }
        }
        return true;
      }
      case "filter": {
        const result: Array<ExprValue> = [];
        for (const item of items) {
          const childScope = withBinding(scope, variable, item);
          const pred = yield* expectBoolean(
            yield* evalNode(predicate, childScope, state),
            "Macro 'filter' predicate",
            predicate.span,
          );
          if (pred) {
            yield* checkCollectionSize(result.length + 1, state.limits, span);
            result.push(item);
          }
        }
        return result;
      }
      case "map": {
        const result: Array<ExprValue> = [];
        if (transform !== undefined) {
          for (const item of items) {
            const childScope = withBinding(scope, variable, item);
            const pred = yield* expectBoolean(
              yield* evalNode(predicate, childScope, state),
              "Macro 'map' filter predicate",
              predicate.span,
            );
            if (pred) {
              const mapped = yield* evalNode(transform, childScope, state);
              yield* checkCollectionSize(result.length + 1, state.limits, span);
              result.push(mapped);
            }
          }
        } else {
          for (const item of items) {
            const childScope = withBinding(scope, variable, item);
            const mapped = yield* evalNode(predicate, childScope, state);
            yield* checkCollectionSize(result.length + 1, state.limits, span);
            result.push(mapped);
          }
        }
        return result;
      }
      case "count": {
        let total = 0;
        for (const item of items) {
          const childScope = withBinding(scope, variable, item);
          const pred = yield* expectBoolean(
            yield* evalNode(predicate, childScope, state),
            "Macro 'count' predicate",
            predicate.span,
          );
          if (pred) {
            total += 1;
          }
        }
        return total;
      }
      case "sum": {
        let total = 0;
        for (const item of items) {
          const childScope = withBinding(scope, variable, item);
          const val = yield* evalNode(predicate, childScope, state);
          if (typeof val !== "number") {
            return yield* Effect.fail(
              new ExprEvalError({
                message: `Macro 'sum' expects number, got ${typeOfValue(val)}`,
                span: predicate.span,
              }),
            );
          }
          total += val;
        }
        return total;
      }
      case "find": {
        for (const item of items) {
          const childScope = withBinding(scope, variable, item);
          const pred = yield* expectBoolean(
            yield* evalNode(predicate, childScope, state),
            "Macro 'find' predicate",
            predicate.span,
          );
          if (pred) {
            return item;
          }
        }
        return null;
      }
    }
  });

const evalMacro = <E, R>(
  node: Macro,
  scope: EvalScope,
  state: EvalState<E, R>,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    if (node.name === "has") {
      return yield* evalHasMacro(node, scope, state);
    }

    const targetVal = yield* evalNode(node.target, scope, state);
    return yield* evalCollectionMacro(
      node.name,
      targetVal,
      node.variable,
      node.predicate,
      node.transform,
      node.span,
      scope,
      state,
    );
  });

const evalNode = <E, R>(
  node: Expr,
  scope: EvalScope,
  state: EvalState<E, R>,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    state.steps += 1;
    if (state.steps > state.limits.maxSteps) {
      yield* checkSteps(state.steps, state.limits, node.span);
    }

    switch (node._tag) {
      case "NullLiteral":
        return null;
      case "BooleanLiteral":
        return node.value;
      case "NumberLiteral":
        return node.value;
      case "StringLiteral":
        return node.value;
      case "Identifier": {
        if (isBlockedProperty(node.name)) {
          return yield* Effect.fail(
            new ExprEvalError({
              message: `Access to forbidden identifier '${node.name}'`,
              span: node.span,
            }),
          );
        }
        if (scope.bindings.has(node.name)) {
          return scope.bindings.get(node.name)!;
        }
        if (state.context !== undefined && Object.hasOwn(state.context, node.name)) {
          return yield* toExprValue(state.context[node.name], node.span);
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Unknown identifier: ${node.name}`,
            span: node.span,
          }),
        );
      }
      case "Self": {
        if (!scope.hasSelf) {
          return yield* Effect.fail(
            new ExprEvalError({
              message: "No self ('#') value in scope",
              span: node.span,
            }),
          );
        }
        return scope.self;
      }
      case "Unary":
        return yield* evalUnary(node, scope, state);
      case "Binary":
        return yield* evalBinary(node, scope, state);
      case "Conditional": {
        const test = yield* expectBoolean(
          yield* evalNode(node.test, scope, state),
          "Conditional test",
          node.test.span,
        );
        return yield* evalNode(test ? node.consequent : node.alternate, scope, state);
      }
      case "Member":
        return yield* evalMember(node, scope, state);
      case "Index": {
        const obj = yield* evalNode(node.object, scope, state);
        if (obj === null) {
          if (node.optional) {
            return null;
          }
          return yield* Effect.fail(
            new ExprEvalError({
              message: "Cannot index into null",
              span: node.span,
            }),
          );
        }
        const idx = yield* evalNode(node.index, scope, state);
        if (Array.isArray(obj)) {
          if (typeof idx !== "number" || !Number.isInteger(idx)) {
            return yield* Effect.fail(
              new ExprEvalError({
                message: `List index must be an integer, got ${typeOfValue(idx)}`,
                span: node.index.span,
              }),
            );
          }
          const resolved = state.dialect === "expr" && idx < 0 ? obj.length + idx : idx;
          if (resolved < 0 || resolved >= obj.length) {
            if (node.optional) {
              return null;
            }
            return yield* Effect.fail(
              new ExprEvalError({
                message: `List index ${idx} out of bounds (length ${obj.length})`,
                span: node.span,
              }),
            );
          }
          return obj[resolved]!;
        }
        if (isExprRecord(obj)) {
          if (typeof idx !== "string") {
            return yield* Effect.fail(
              new ExprEvalError({
                message: `Map key must be a string, got ${typeOfValue(idx)}`,
                span: node.index.span,
              }),
            );
          }
          if (isBlockedProperty(idx)) {
            return yield* Effect.fail(
              new ExprEvalError({
                message: `Access to forbidden property '${idx}'`,
                span: node.span,
              }),
            );
          }
          if (Object.hasOwn(obj, idx)) {
            return obj[idx]!;
          }
          if (node.optional) {
            return null;
          }
          return yield* Effect.fail(
            new ExprEvalError({
              message: `Key '${idx}' not found in map`,
              span: node.span,
            }),
          );
        }
        if (typeof obj === "string") {
          if (typeof idx !== "number" || !Number.isInteger(idx)) {
            return yield* Effect.fail(
              new ExprEvalError({
                message: `String index must be an integer, got ${typeOfValue(idx)}`,
                span: node.index.span,
              }),
            );
          }
          const resolved = state.dialect === "expr" && idx < 0 ? obj.length + idx : idx;
          if (resolved < 0 || resolved >= obj.length) {
            if (node.optional) {
              return null;
            }
            return yield* Effect.fail(
              new ExprEvalError({
                message: `String index ${idx} out of bounds (length ${obj.length})`,
                span: node.span,
              }),
            );
          }
          return obj[resolved]!;
        }
        return yield* Effect.fail(
          new ExprEvalError({
            message: `Cannot index into ${typeOfValue(obj)}`,
            span: node.span,
          }),
        );
      }
      case "Call":
        return yield* evalCall(node, scope, state);
      case "List": {
        yield* checkCollectionSize(node.elements.length, state.limits, node.span);
        const result: Array<ExprValue> = [];
        for (const el of node.elements) {
          result.push(yield* evalNode(el, scope, state));
        }
        return result;
      }
      case "Map": {
        yield* checkCollectionSize(node.entries.length, state.limits, node.span);
        const result: Record<string, ExprValue> = {};
        for (const entry of node.entries) {
          const key = yield* evalNode(entry.key, scope, state);
          if (typeof key !== "string") {
            return yield* Effect.fail(
              new ExprEvalError({
                message: `Map key must be a string, got ${typeOfValue(key)}`,
                span: entry.key.span,
              }),
            );
          }
          if (isBlockedProperty(key)) {
            return yield* Effect.fail(
              new ExprEvalError({
                message: `Forbidden map key '${key}'`,
                span: entry.key.span,
              }),
            );
          }
          result[key] = yield* evalNode(entry.value, scope, state);
        }
        return result;
      }
      case "Macro":
        return yield* evalMacro(node, scope, state);
      case "Pipe": {
        const leftVal = yield* evalNode(node.left, scope, state);
        const pipeScope = withSelf(scope, leftVal);
        if (node.right._tag === "Call" && node.right.receiver === undefined) {
          if (Object.hasOwn(PIPED_MACRO_ALIASES, node.right.callee)) {
            const macroName = PIPED_MACRO_ALIASES[node.right.callee]!;
            if (node.right.args.length === 1) {
              return yield* evalCollectionMacro(
                macroName,
                leftVal,
                undefined,
                node.right.args[0]!,
                undefined,
                node.right.span,
                scope,
                state,
              );
            }
            if (node.right.args.length === 0 && macroName === "count") {
              return yield* evalCollectionMacro(
                "count",
                leftVal,
                undefined,
                { _tag: "BooleanLiteral", value: true, span: node.right.span },
                undefined,
                node.right.span,
                scope,
                state,
              );
            }
          }
          if (node.right.args.some(containsSelf)) {
            return yield* evalCall(node.right, pipeScope, state);
          }
          const args: Array<ExprValue> = [leftVal];
          for (const arg of node.right.args) {
            args.push(yield* evalNode(arg, pipeScope, state));
          }
          return yield* invokeFunction(node.right.callee, args, state, node.right.span);
        }
        if (node.right._tag === "Identifier") {
          return yield* invokeFunction(node.right.name, [leftVal], state, node.right.span);
        }
        return yield* evalNode(node.right, pipeScope, state);
      }
    }
  });

export const evaluateAst = <E = never, R = never>(
  ast: Expr,
  context?: Readonly<Record<string, unknown>>,
  options?: EvalOptions<E, R>,
): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    const limits = yield* getLimits(options?.limits);
    const serviceFunctions = Option.getOrElse(
      yield* Effect.serviceOption(ExprFunctions),
      () => ExprFunctions.empty,
    );
    const state: EvalState<E, R> = {
      dialect: options?.dialect ?? "cel",
      limits,
      context,
      functions: options?.functions,
      serviceFunctions,
      steps: 0,
    };
    return yield* evalNode(ast, EMPTY_SCOPE, state);
  });

export const evaluate = <E = never, R = never>(
  source: string,
  context?: Readonly<Record<string, unknown>>,
  options?: EvalOptions<E, R>,
): Effect.Effect<ExprValue, ExprParseError | ExprEvalError | ExprLimitError | E, R> =>
  Effect.gen(function* () {
    const dialect: Dialect = options?.dialect ?? "cel";
    const ast = yield* parse(source, {
      dialect,
      limits: options?.limits,
    });
    return yield* evaluateAst(ast, context, { ...options, dialect });
  });

export const compile = (
  source: string,
  options?: ParseOptions,
): Effect.Effect<CompiledExpr, ExprParseError | ExprLimitError> =>
  Effect.gen(function* () {
    const dialect: Dialect = options?.dialect ?? "cel";
    const ast = yield* parse(source, { ...options, dialect });
    const baseLimits = options?.limits;
    return {
      ast,
      dialect,
      evaluate: <E = never, R = never>(
        context?: Readonly<Record<string, unknown>>,
        evalOptions?: EvalOptions<E, R>,
      ): Effect.Effect<ExprValue, ExprEvalError | ExprLimitError | E, R> =>
        evaluateAst(ast, context, {
          dialect: evalOptions?.dialect ?? dialect,
          limits:
            baseLimits === undefined
              ? evalOptions?.limits
              : evalOptions?.limits === undefined
                ? baseLimits
                : { ...baseLimits, ...evalOptions.limits },
          functions: evalOptions?.functions,
        }),
    };
  });

// --- Partial Evaluation ---

const valueToAst = (value: ExprValue, span: SourceSpan): Expr | undefined => {
  if (value === null) {
    return { _tag: "NullLiteral", span };
  }
  if (typeof value === "boolean") {
    return { _tag: "BooleanLiteral", value, span };
  }
  if (typeof value === "number") {
    return { _tag: "NumberLiteral", value, span };
  }
  if (typeof value === "string") {
    return { _tag: "StringLiteral", value, span };
  }
  if (Array.isArray(value)) {
    const elements: Array<Expr> = [];
    for (const item of value) {
      const converted = valueToAst(item, span);
      if (converted === undefined) {
        return undefined;
      }
      elements.push(converted);
    }
    return { _tag: "List", elements, span };
  }
  if (isExprRecord(value)) {
    const entries: Array<{ readonly key: Expr; readonly value: Expr }> = [];
    for (const [k, v] of Object.entries(value)) {
      const converted = valueToAst(v, span);
      if (converted === undefined) {
        return undefined;
      }
      entries.push({
        key: { _tag: "StringLiteral", value: k, span },
        value: converted,
      });
    }
    return { _tag: "Map", entries, span };
  }
  return undefined;
};

const isFullyKnown = (
  node: Expr,
  known: Readonly<Record<string, unknown>>,
  bound: ReadonlySet<string>,
  hasSelf: boolean,
): boolean => {
  switch (node._tag) {
    case "NullLiteral":
    case "BooleanLiteral":
    case "NumberLiteral":
    case "StringLiteral":
      return true;
    case "Identifier":
      return bound.has(node.name) || Object.hasOwn(known, node.name);
    case "Self":
      return hasSelf;
    case "Unary":
      return isFullyKnown(node.operand, known, bound, hasSelf);
    case "Binary":
      return (
        isFullyKnown(node.left, known, bound, hasSelf) &&
        isFullyKnown(node.right, known, bound, hasSelf)
      );
    case "Conditional":
      return (
        isFullyKnown(node.test, known, bound, hasSelf) &&
        isFullyKnown(node.consequent, known, bound, hasSelf) &&
        isFullyKnown(node.alternate, known, bound, hasSelf)
      );
    case "Member":
      return isFullyKnown(node.object, known, bound, hasSelf);
    case "Index":
      return (
        isFullyKnown(node.object, known, bound, hasSelf) &&
        isFullyKnown(node.index, known, bound, hasSelf)
      );
    case "Call": {
      // Do not fold clock-dependent calls
      if (node.callee === "now") {
        return false;
      }
      if (node.receiver !== undefined && !isFullyKnown(node.receiver, known, bound, hasSelf)) {
        return false;
      }
      return node.args.every((arg) => isFullyKnown(arg, known, bound, hasSelf));
    }
    case "List":
      return node.elements.every((el) => isFullyKnown(el, known, bound, hasSelf));
    case "Map":
      return node.entries.every(
        (entry) =>
          isFullyKnown(entry.key, known, bound, hasSelf) &&
          isFullyKnown(entry.value, known, bound, hasSelf),
      );
    case "Macro": {
      if (node.name === "has") {
        return (
          isFullyKnown(node.target, known, bound, hasSelf) &&
          isFullyKnown(node.predicate, known, bound, hasSelf)
        );
      }
      if (!isFullyKnown(node.target, known, bound, hasSelf)) {
        return false;
      }
      const nextBound = new Set(bound);
      if (node.variable !== undefined) {
        nextBound.add(node.variable);
      }
      if (!isFullyKnown(node.predicate, known, nextBound, true)) {
        return false;
      }
      if (node.transform !== undefined && !isFullyKnown(node.transform, known, nextBound, true)) {
        return false;
      }
      return true;
    }
    case "Pipe":
      return (
        isFullyKnown(node.left, known, bound, hasSelf) &&
        isFullyKnown(node.right, known, bound, true)
      );
  }
};

const isNonNullConstant = (expr: Expr): boolean =>
  expr._tag === "BooleanLiteral" ||
  expr._tag === "NumberLiteral" ||
  expr._tag === "StringLiteral" ||
  expr._tag === "List" ||
  expr._tag === "Map";

const partialNode = (
  node: Expr,
  known: Readonly<Record<string, unknown>>,
  bound: ReadonlySet<string>,
  state: EvalState<never, never>,
): Effect.Effect<Expr, ExprEvalError | ExprLimitError> =>
  Effect.gen(function* () {
    state.steps += 1;
    if (state.steps > state.limits.maxSteps) {
      yield* checkSteps(state.steps, state.limits, node.span);
    }

    // Fast-path: if the entire subexpression is fully known and has no bound variables, fold it!
    if (bound.size === 0 && isFullyKnown(node, known, bound, false)) {
      const value = yield* evalNode(node, EMPTY_SCOPE, state);
      const folded = valueToAst(value, node.span);
      if (folded !== undefined) {
        return folded;
      }
    }

    switch (node._tag) {
      case "NullLiteral":
      case "BooleanLiteral":
      case "NumberLiteral":
      case "StringLiteral":
      case "Identifier":
      case "Self":
        return node;

      case "Unary": {
        const operand = yield* partialNode(node.operand, known, bound, state);
        return { ...node, operand };
      }

      case "Binary": {
        const left = yield* partialNode(node.left, known, bound, state);

        if (node.op === "&&") {
          if (left._tag === "BooleanLiteral") {
            if (!left.value) {
              return { _tag: "BooleanLiteral", value: false, span: node.span };
            }
            return yield* partialNode(node.right, known, bound, state);
          }
          const right = yield* partialNode(node.right, known, bound, state);
          if (right._tag === "BooleanLiteral" && right.value) {
            return left;
          }
          return { ...node, left, right };
        }

        if (node.op === "||") {
          if (left._tag === "BooleanLiteral") {
            if (left.value) {
              return { _tag: "BooleanLiteral", value: true, span: node.span };
            }
            return yield* partialNode(node.right, known, bound, state);
          }
          const right = yield* partialNode(node.right, known, bound, state);
          if (right._tag === "BooleanLiteral" && !right.value) {
            return left;
          }
          return { ...node, left, right };
        }

        if (node.op === "??") {
          if (left._tag === "NullLiteral") {
            return yield* partialNode(node.right, known, bound, state);
          }
          if (isNonNullConstant(left)) {
            return left;
          }
          const right = yield* partialNode(node.right, known, bound, state);
          return { ...node, left, right };
        }

        const right = yield* partialNode(node.right, known, bound, state);
        return { ...node, left, right };
      }

      case "Conditional": {
        const test = yield* partialNode(node.test, known, bound, state);
        if (test._tag === "BooleanLiteral") {
          return yield* partialNode(
            test.value ? node.consequent : node.alternate,
            known,
            bound,
            state,
          );
        }
        const consequent = yield* partialNode(node.consequent, known, bound, state);
        const alternate = yield* partialNode(node.alternate, known, bound, state);
        return { ...node, test, consequent, alternate };
      }

      case "Member": {
        const object = yield* partialNode(node.object, known, bound, state);
        return { ...node, object };
      }

      case "Index": {
        const object = yield* partialNode(node.object, known, bound, state);
        const index = yield* partialNode(node.index, known, bound, state);
        return { ...node, object, index };
      }

      case "Call": {
        const receiver =
          node.receiver !== undefined
            ? yield* partialNode(node.receiver, known, bound, state)
            : undefined;
        const args: Array<Expr> = [];
        for (const arg of node.args) {
          args.push(yield* partialNode(arg, known, bound, state));
        }
        return { ...node, receiver, args };
      }

      case "List": {
        yield* checkCollectionSize(node.elements.length, state.limits, node.span);
        const elements: Array<Expr> = [];
        for (const el of node.elements) {
          elements.push(yield* partialNode(el, known, bound, state));
        }
        return { ...node, elements };
      }

      case "Map": {
        yield* checkCollectionSize(node.entries.length, state.limits, node.span);
        const entries: Array<{ readonly key: Expr; readonly value: Expr }> = [];
        for (const entry of node.entries) {
          entries.push({
            key: yield* partialNode(entry.key, known, bound, state),
            value: yield* partialNode(entry.value, known, bound, state),
          });
        }
        return { ...node, entries };
      }

      case "Macro": {
        const target = yield* partialNode(node.target, known, bound, state);
        const nextBound = new Set(bound);
        if (node.variable !== undefined) {
          nextBound.add(node.variable);
        }
        const predicate = yield* partialNode(node.predicate, known, nextBound, state);
        const transform =
          node.transform !== undefined
            ? yield* partialNode(node.transform, known, nextBound, state)
            : undefined;
        return { ...node, target, predicate, transform };
      }

      case "Pipe": {
        const left = yield* partialNode(node.left, known, bound, state);
        const right = yield* partialNode(node.right, known, bound, state);
        return { ...node, left, right };
      }
    }
  });

export const partialEval = (
  ast: Expr,
  known: Readonly<Record<string, unknown>>,
  options?: EvalOptions,
): Effect.Effect<Expr, ExprEvalError | ExprLimitError> =>
  Effect.gen(function* () {
    const limits = yield* getLimits(options?.limits);
    const serviceFunctions = Option.getOrElse(
      yield* Effect.serviceOption(ExprFunctions),
      () => ExprFunctions.empty,
    );
    const state: EvalState<never, never> = {
      dialect: options?.dialect ?? "cel",
      limits,
      context: known,
      functions: options?.functions,
      serviceFunctions,
      steps: 0,
    };
    return yield* partialNode(ast, known, new Set(), state);
  });
