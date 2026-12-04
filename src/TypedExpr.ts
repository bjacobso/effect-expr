import { Effect, Result, Schema } from "effect";
import type { BinaryOp, Expr, MacroName } from "./Ast.js";
import type { BuiltinSignature, CustomFunction, FunctionSignature } from "./builtins/core.js";
import type { CheckOptions } from "./Check.js";
import {
  ExprEvalError,
  type ExprLimitError,
  type ExprParseError,
  ExprTypeError,
  type SourceSpan,
} from "./Diagnostic.js";
import { type ExprDialect, type ExprExtension, checkAst, evaluateAst, parse } from "./Engine.js";
import type { EvalOptions } from "./Eval.js";
import type { ParseOptions } from "./Parser.js";
import { envFromSchema, fromSchema } from "./Schema.js";
import {
  type ExprType,
  booleanType,
  formatType,
  nullType,
  numberType,
  stringType,
} from "./Type.js";
import { type DurationValue, type ExprValue, isBlockedProperty, toExprValue } from "./Value.js";

const SYNTHETIC_SPAN: SourceSpan = { start: 0, end: 0 };
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

let nextMacroVarId = 0;
const freshMacroVar = (): string => `__typed_item_${++nextMacroVarId}`;

/**
 * Any Effect Schema that does not require decoding or encoding services.
 */
export type AnyNoContextSchema = Schema.Codec<any, any, never, never>;

/**
 * Extract the decoded TypeScript type from an Effect Schema.
 */
export type SchemaValue<S extends Schema.Top> = S["Type"];

/**
 * Compile-time dotted-path union for nested context objects (up to depth 6).
 */
export type Paths<T, Depth extends readonly unknown[] = []> = Depth["length"] extends 6
  ? never
  : {
      [K in keyof T & string]:
        | K
        | (NonNullable<T[K]> extends readonly unknown[]
            ? never
            : NonNullable<T[K]> extends Date
              ? never
              : NonNullable<T[K]> extends (...args: ReadonlyArray<never>) => unknown
                ? never
                : NonNullable<T[K]> extends object
                  ? `${K}.${Paths<NonNullable<T[K]>, [...Depth, unknown]>}`
                  : never);
    }[keyof T & string];

/**
 * Resolve the TypeScript value type at dotted path `P` within `T`.
 */
export type PathValue<T, P extends string> = P extends `${infer Key}.${infer Rest}`
  ? Key extends keyof T
    ? PathValue<NonNullable<T[Key]>, Rest>
    : never
  : P extends keyof T
    ? T[P]
    : never;

/**
 * Values that can be represented as expression literals.
 */
export type LiteralValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<LiteralValue>
  | { readonly [key: string]: LiteralValue };

/**
 * Either a `TypedExpression<T>` or a raw TypeScript value `T` convertible to a literal AST node.
 */
export type ExprInput<T> = TypedExpression<T> | T;

type OrderedValue = number | string | Date | DurationValue;

type FunctionArgs<P extends readonly AnyNoContextSchema[]> = {
  readonly [K in keyof P]: SchemaValue<P[K]>;
};

type FunctionExprArgs<P extends readonly AnyNoContextSchema[]> = {
  readonly [K in keyof P]: ExprInput<SchemaValue<P[K]>>;
};

const typedExprBrand: unique symbol = Symbol.for("effect-expr/TypedExpression");
const exprFunctionBrand: unique symbol = Symbol.for("effect-expr/ExprFunction");

const validateIdentifier = (name: string, label: string): void => {
  if (!IDENTIFIER_RE.test(name) || isBlockedProperty(name)) {
    throw new Error(`Invalid ${label}: ${name}`);
  }
};

const literalToAst = (value: unknown): Expr => {
  if (value === null) {
    return { _tag: "NullLiteral", span: SYNTHETIC_SPAN };
  }
  if (typeof value === "boolean") {
    return { _tag: "BooleanLiteral", value, span: SYNTHETIC_SPAN };
  }
  if (typeof value === "number") {
    return { _tag: "NumberLiteral", value, span: SYNTHETIC_SPAN };
  }
  if (typeof value === "string") {
    return { _tag: "StringLiteral", value, span: SYNTHETIC_SPAN };
  }
  if (Array.isArray(value)) {
    return {
      _tag: "List",
      elements: value.map(literalToAst),
      span: SYNTHETIC_SPAN,
    };
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(([key, val]) => ({
      key: { _tag: "StringLiteral" as const, value: key, span: SYNTHETIC_SPAN },
      value: literalToAst(val),
    }));
    return { _tag: "Map", entries, span: SYNTHETIC_SPAN };
  }
  throw new TypeError(`Unsupported literal value type: ${typeof value}`);
};

const isTypedExpression = (value: unknown): value is TypedExpression<unknown> =>
  typeof value === "object" && value !== null && typedExprBrand in value;

const toAst = <T>(input: ExprInput<T>): Expr =>
  isTypedExpression(input) ? input.ast : literalToAst(input);

const pathToAst = (path: string, root?: Expr): Expr => {
  const segments = path.split(".");
  if (segments.length === 0 || segments.some((s) => s.length === 0)) {
    throw new Error(`Invalid expression path: ${path}`);
  }
  let acc: Expr;
  let startIndex = 0;
  if (root !== undefined) {
    acc = root;
  } else {
    const first = segments[0]!;
    validateIdentifier(first, "path segment");
    acc = { _tag: "Identifier", name: first, span: SYNTHETIC_SPAN };
    startIndex = 1;
  }
  for (let i = startIndex; i < segments.length; i++) {
    const segment = segments[i]!;
    validateIdentifier(segment, "path segment");
    acc = {
      _tag: "Member",
      object: acc,
      property: segment,
      optional: false,
      span: SYNTHETIC_SPAN,
    };
  }
  return acc;
};

/**
 * A custom expression function whose Effect Schemas drive both static type signatures
 * (`BuiltinSignature`) and runtime argument/return validation (`CustomFunction`).
 */
export class ExprFunction<
  P extends readonly AnyNoContextSchema[],
  O extends AnyNoContextSchema,
  E = never,
  R = never,
> {
  readonly [exprFunctionBrand] = true;
  readonly name: string;
  readonly parameters: P;
  readonly returns: O;
  readonly signature: FunctionSignature;
  readonly run: (...args: FunctionArgs<P>) => Effect.Effect<SchemaValue<O>, E, R>;

  constructor(
    name: string,
    parameters: P,
    returns: O,
    run: (...args: FunctionArgs<P>) => Effect.Effect<SchemaValue<O>, E, R>,
  ) {
    validateIdentifier(name, "function name");
    this.name = name;
    this.parameters = Object.freeze([...parameters]) as unknown as P;
    this.returns = returns;
    this.run = run;
    this.signature = Object.freeze({
      args: Object.freeze(parameters.map((schema) => fromSchema(schema))),
      returnType: fromSchema(returns),
    });
    Object.freeze(this);
  }

  /**
   * Build a runtime `CustomFunction` that validates and decodes arguments via `parameters`
   * and validates the return value via `returns`, failing with `ExprEvalError` on mismatch.
   */
  toCustomFunction(): CustomFunction<E, R> {
    return (...args: ReadonlyArray<ExprValue>) => {
      if (args.length !== this.parameters.length) {
        return Effect.fail(
          new ExprEvalError({
            message: `${this.name}() expects ${this.parameters.length} argument(s), got ${args.length}`,
          }),
        );
      }

      const decoded: Array<unknown> = [];
      for (let i = 0; i < this.parameters.length; i++) {
        const schema = this.parameters[i]!;
        const result = Schema.decodeUnknownResult(schema)(args[i]);
        if (Result.isFailure(result)) {
          return Effect.fail(
            new ExprEvalError({
              message: `Invalid argument ${i + 1} for ${this.name}()`,
              cause: result.failure,
            }),
          );
        }
        decoded.push(result.success);
      }

      return Effect.flatMap(this.run(...(decoded as unknown as FunctionArgs<P>)), (output) => {
        const validated = Schema.decodeUnknownResult(this.returns)(output);
        if (Result.isFailure(validated)) {
          return Effect.fail(
            new ExprEvalError({
              message: `Invalid return value from ${this.name}()`,
              cause: validated.failure,
            }),
          );
        }
        return toExprValue(validated.success);
      });
    };
  }

  /**
   * Convert this function into an `ExprExtension` usable with `Cel.withExtensions(...)`,
   * `ExprLang.withExtensions(...)`, or `composeExtensions(...)`.
   */
  toExtension(
    this: ExprFunction<P, O, never, never>,
    extensionName: string = this.name,
  ): ExprExtension {
    return {
      name: extensionName,
      functions: {
        [this.name]: this.toCustomFunction(),
      },
      types: {
        [this.name]: this.signature,
      },
    };
  }
}

/**
 * Define a Schema-validated custom expression function.
 */
export const exprFunction = <
  const P extends readonly AnyNoContextSchema[],
  O extends AnyNoContextSchema,
  E = never,
  R = never,
>(
  name: string,
  paramSchemas: P,
  returnSchema: O,
  run: (...args: FunctionArgs<P>) => Effect.Effect<SchemaValue<O>, E, R>,
): ExprFunction<P, O, E, R> => new ExprFunction(name, paramSchemas, returnSchema, run);

type AnyNoEnvExprFunction = {
  readonly [exprFunctionBrand]: true;
  readonly name: string;
  readonly signature: BuiltinSignature;
  toCustomFunction(): CustomFunction<never, never>;
};

/**
 * Bundle one or more `ExprFunction`s into a single `ExprExtension`.
 */
export const functionsToExtension = (
  name: string,
  ...fns: ReadonlyArray<AnyNoEnvExprFunction>
): ExprExtension => {
  const functions: Record<string, CustomFunction> = {};
  const types: Record<string, BuiltinSignature> = {};
  for (const fn of fns) {
    if (Object.hasOwn(functions, fn.name)) {
      throw new Error(`Duplicate function name in extension "${name}": ${fn.name}`);
    }
    functions[fn.name] = fn.toCustomFunction();
    types[fn.name] = fn.signature;
  }
  return { name, functions, types };
};

/**
 * A branded AST expression carrying a compile-time TypeScript result type `T`.
 */
export class TypedExpression<out T> {
  readonly [typedExprBrand]: () => T;

  /** @internal */
  constructor(readonly ast: Expr) {
    this[typedExprBrand] = undefined as unknown as () => T;
    Object.freeze(this);
  }

  /** @internal */
  static fromAst<T>(ast: Expr): TypedExpression<T> {
    return new TypedExpression<T>(ast);
  }

  /**
   * Access a nested property path on an object-typed expression.
   */
  get<U, P extends Paths<U>>(this: TypedExpression<U>, path: P): TypedExpression<PathValue<U, P>> {
    return new TypedExpression<PathValue<U, P>>(pathToAst(path, this.ast));
  }

  // --- Equality & Ordering ---

  eq<U>(this: TypedExpression<U>, other: ExprInput<U>): TypedExpression<boolean> {
    return binaryExpr("==", this.ast, toAst(other));
  }

  neq<U>(this: TypedExpression<U>, other: ExprInput<U>): TypedExpression<boolean> {
    return binaryExpr("!=", this.ast, toAst(other));
  }

  lt<U extends OrderedValue>(
    this: TypedExpression<U>,
    other: ExprInput<U>,
  ): TypedExpression<boolean> {
    return binaryExpr("<", this.ast, toAst(other));
  }

  lte<U extends OrderedValue>(
    this: TypedExpression<U>,
    other: ExprInput<U>,
  ): TypedExpression<boolean> {
    return binaryExpr("<=", this.ast, toAst(other));
  }

  gt<U extends OrderedValue>(
    this: TypedExpression<U>,
    other: ExprInput<U>,
  ): TypedExpression<boolean> {
    return binaryExpr(">", this.ast, toAst(other));
  }

  gte<U extends OrderedValue>(
    this: TypedExpression<U>,
    other: ExprInput<U>,
  ): TypedExpression<boolean> {
    return binaryExpr(">=", this.ast, toAst(other));
  }

  // --- Logical ---

  and(this: TypedExpression<boolean>, other: ExprInput<boolean>): TypedExpression<boolean> {
    return binaryExpr("&&", this.ast, toAst(other));
  }

  or(this: TypedExpression<boolean>, other: ExprInput<boolean>): TypedExpression<boolean> {
    return binaryExpr("||", this.ast, toAst(other));
  }

  not(this: TypedExpression<boolean>): TypedExpression<boolean> {
    return new TypedExpression<boolean>({
      _tag: "Unary",
      op: "!",
      operand: this.ast,
      span: SYNTHETIC_SPAN,
    });
  }

  // --- Numeric ---

  add(this: TypedExpression<number>, other: ExprInput<number>): TypedExpression<number> {
    return binaryExpr("+", this.ast, toAst(other));
  }

  sub(this: TypedExpression<number>, other: ExprInput<number>): TypedExpression<number> {
    return binaryExpr("-", this.ast, toAst(other));
  }

  mul(this: TypedExpression<number>, other: ExprInput<number>): TypedExpression<number> {
    return binaryExpr("*", this.ast, toAst(other));
  }

  div(this: TypedExpression<number>, other: ExprInput<number>): TypedExpression<number> {
    return binaryExpr("/", this.ast, toAst(other));
  }

  mod(this: TypedExpression<number>, other: ExprInput<number>): TypedExpression<number> {
    return binaryExpr("%", this.ast, toAst(other));
  }

  neg(this: TypedExpression<number>): TypedExpression<number> {
    return new TypedExpression<number>({
      _tag: "Unary",
      op: "-",
      operand: this.ast,
      span: SYNTHETIC_SPAN,
    });
  }

  // --- String & Array ---

  concat(this: TypedExpression<string>, other: ExprInput<string>): TypedExpression<string> {
    return binaryExpr("+", this.ast, toAst(other));
  }

  contains(this: TypedExpression<string>, sub: ExprInput<string>): TypedExpression<boolean>;
  contains<Item>(
    this: TypedExpression<ReadonlyArray<Item>>,
    item: ExprInput<Item>,
  ): TypedExpression<boolean>;
  contains(
    this: TypedExpression<string> | TypedExpression<ReadonlyArray<unknown>>,
    other: ExprInput<unknown>,
  ): TypedExpression<boolean> {
    return binaryExpr("in", toAst(other), this.ast);
  }

  startsWith(this: TypedExpression<string>, prefix: ExprInput<string>): TypedExpression<boolean> {
    return binaryExpr("startsWith", this.ast, toAst(prefix));
  }

  endsWith(this: TypedExpression<string>, suffix: ExprInput<string>): TypedExpression<boolean> {
    return binaryExpr("endsWith", this.ast, toAst(suffix));
  }

  matches(this: TypedExpression<string>, pattern: ExprInput<string>): TypedExpression<boolean> {
    return binaryExpr("matches", this.ast, toAst(pattern));
  }

  size(this: TypedExpression<string | ReadonlyArray<unknown>>): TypedExpression<number> {
    return new TypedExpression<number>({
      _tag: "Call",
      callee: "size",
      args: [this.ast],
      span: SYNTHETIC_SPAN,
    });
  }

  // --- Array Macros ---

  all<Item>(
    this: TypedExpression<ReadonlyArray<Item>>,
    pred: (item: TypedExpression<Item>) => TypedExpression<boolean>,
  ): TypedExpression<boolean> {
    return macroExpr<Item, boolean>("all", this.ast, pred);
  }

  exists<Item>(
    this: TypedExpression<ReadonlyArray<Item>>,
    pred: (item: TypedExpression<Item>) => TypedExpression<boolean>,
  ): TypedExpression<boolean> {
    return macroExpr<Item, boolean>("exists", this.ast, pred);
  }

  filter<Item>(
    this: TypedExpression<ReadonlyArray<Item>>,
    pred: (item: TypedExpression<Item>) => TypedExpression<boolean>,
  ): TypedExpression<ReadonlyArray<Item>> {
    return macroExpr<Item, ReadonlyArray<Item>>("filter", this.ast, pred);
  }

  map<Item, Out>(
    this: TypedExpression<ReadonlyArray<Item>>,
    fn: (item: TypedExpression<Item>) => TypedExpression<Out>,
  ): TypedExpression<ReadonlyArray<Out>> {
    return macroExpr<Item, ReadonlyArray<Out>>("map", this.ast, fn);
  }
}

const binaryExpr = <T>(op: BinaryOp, left: Expr, right: Expr): TypedExpression<T> =>
  TypedExpression.fromAst<T>({
    _tag: "Binary",
    op,
    left,
    right,
    span: SYNTHETIC_SPAN,
  });

const macroExpr = <Item, Out>(
  name: MacroName,
  target: Expr,
  bodyFn: (item: TypedExpression<Item>) => TypedExpression<unknown>,
): TypedExpression<Out> => {
  const variable = freshMacroVar();
  const itemExpr = TypedExpression.fromAst<Item>({
    _tag: "Identifier",
    name: variable,
    span: SYNTHETIC_SPAN,
  });
  const body = bodyFn(itemExpr);
  return TypedExpression.fromAst<Out>({
    _tag: "Macro",
    name,
    target,
    variable,
    predicate: body.ast,
    span: SYNTHETIC_SPAN,
  });
};

/**
 * Lift a literal value into a `TypedExpression`.
 */
export const literal = <V extends LiteralValue>(value: V): TypedExpression<V> =>
  TypedExpression.fromAst<V>(literalToAst(value));

/**
 * Alias for `literal`: lift a literal value into a `TypedExpression`.
 */
export const lit = literal;

// --- Standalone Comparison Combinators ---

/**
 * Construct an equality (`a == b`) expression.
 */
export const eq = <T>(a: ExprInput<T>, b: ExprInput<T>): TypedExpression<boolean> =>
  binaryExpr("==", toAst(a), toAst(b));

/**
 * Construct an inequality (`a != b`) expression.
 */
export const neq = <T>(a: ExprInput<T>, b: ExprInput<T>): TypedExpression<boolean> =>
  binaryExpr("!=", toAst(a), toAst(b));

/**
 * Construct a less-than (`a < b`) expression.
 */
export const lt = <T extends OrderedValue>(
  a: ExprInput<T>,
  b: ExprInput<T>,
): TypedExpression<boolean> => binaryExpr("<", toAst(a), toAst(b));

/**
 * Construct a less-than-or-equal (`a <= b`) expression.
 */
export const lte = <T extends OrderedValue>(
  a: ExprInput<T>,
  b: ExprInput<T>,
): TypedExpression<boolean> => binaryExpr("<=", toAst(a), toAst(b));

/**
 * Construct a greater-than (`a > b`) expression.
 */
export const gt = <T extends OrderedValue>(
  a: ExprInput<T>,
  b: ExprInput<T>,
): TypedExpression<boolean> => binaryExpr(">", toAst(a), toAst(b));

/**
 * Construct a greater-than-or-equal (`a >= b`) expression.
 */
export const gte = <T extends OrderedValue>(
  a: ExprInput<T>,
  b: ExprInput<T>,
): TypedExpression<boolean> => binaryExpr(">=", toAst(a), toAst(b));

// --- Standalone Logical Combinators ---

/**
 * Construct a variadic logical AND (`a && b && ...`) expression (2 or more operands).
 */
export const and = (
  first: ExprInput<boolean>,
  second: ExprInput<boolean>,
  ...rest: ReadonlyArray<ExprInput<boolean>>
): TypedExpression<boolean> => {
  let acc: Expr = {
    _tag: "Binary",
    op: "&&",
    left: toAst(first),
    right: toAst(second),
    span: SYNTHETIC_SPAN,
  };
  for (const item of rest) {
    acc = {
      _tag: "Binary",
      op: "&&",
      left: acc,
      right: toAst(item),
      span: SYNTHETIC_SPAN,
    };
  }
  return TypedExpression.fromAst<boolean>(acc);
};

/**
 * Construct a variadic logical OR (`a || b || ...`) expression (2 or more operands).
 */
export const or = (
  first: ExprInput<boolean>,
  second: ExprInput<boolean>,
  ...rest: ReadonlyArray<ExprInput<boolean>>
): TypedExpression<boolean> => {
  let acc: Expr = {
    _tag: "Binary",
    op: "||",
    left: toAst(first),
    right: toAst(second),
    span: SYNTHETIC_SPAN,
  };
  for (const item of rest) {
    acc = {
      _tag: "Binary",
      op: "||",
      left: acc,
      right: toAst(item),
      span: SYNTHETIC_SPAN,
    };
  }
  return TypedExpression.fromAst<boolean>(acc);
};

/**
 * Construct a logical NOT (`!a`) expression.
 */
export const not = (operand: ExprInput<boolean>): TypedExpression<boolean> =>
  TypedExpression.fromAst<boolean>({
    _tag: "Unary",
    op: "!",
    operand: toAst(operand),
    span: SYNTHETIC_SPAN,
  });

// --- Standalone Arithmetic Combinators ---

/**
 * Construct a numeric addition (`a + b`) expression.
 */
export const add = (a: ExprInput<number>, b: ExprInput<number>): TypedExpression<number> =>
  binaryExpr("+", toAst(a), toAst(b));

/**
 * Construct a numeric subtraction (`a - b`) expression.
 */
export const sub = (a: ExprInput<number>, b: ExprInput<number>): TypedExpression<number> =>
  binaryExpr("-", toAst(a), toAst(b));

/**
 * Construct a numeric multiplication (`a * b`) expression.
 */
export const mul = (a: ExprInput<number>, b: ExprInput<number>): TypedExpression<number> =>
  binaryExpr("*", toAst(a), toAst(b));

/**
 * Construct a numeric division (`a / b`) expression.
 */
export const div = (a: ExprInput<number>, b: ExprInput<number>): TypedExpression<number> =>
  binaryExpr("/", toAst(a), toAst(b));

/**
 * Construct a numeric modulo (`a % b`) expression.
 */
export const mod = (a: ExprInput<number>, b: ExprInput<number>): TypedExpression<number> =>
  binaryExpr("%", toAst(a), toAst(b));

/**
 * Construct a numeric negation (`-a`) expression.
 */
export const neg = (operand: ExprInput<number>): TypedExpression<number> =>
  TypedExpression.fromAst<number>({
    _tag: "Unary",
    op: "-",
    operand: toAst(operand),
    span: SYNTHETIC_SPAN,
  });

// --- Standalone String Combinators ---

/**
 * Construct a string concatenation (`a + b`) expression.
 */
export const concat = (a: ExprInput<string>, b: ExprInput<string>): TypedExpression<string> =>
  binaryExpr("+", toAst(a), toAst(b));

/**
 * Construct a containment check (`sub in str` or `item in list`).
 */
export function contains(str: ExprInput<string>, sub: ExprInput<string>): TypedExpression<boolean>;
export function contains<Item>(
  list: ExprInput<ReadonlyArray<Item>>,
  item: ExprInput<Item>,
): TypedExpression<boolean>;
export function contains(
  target: ExprInput<string> | ExprInput<ReadonlyArray<unknown>>,
  needle: ExprInput<unknown>,
): TypedExpression<boolean> {
  return binaryExpr("in", toAst(needle), toAst(target));
}

/**
 * Construct a string prefix check (`startsWith`).
 */
export const startsWith = (
  str: ExprInput<string>,
  prefix: ExprInput<string>,
): TypedExpression<boolean> => binaryExpr("startsWith", toAst(str), toAst(prefix));

/**
 * Construct a string suffix check (`endsWith`).
 */
export const endsWith = (
  str: ExprInput<string>,
  suffix: ExprInput<string>,
): TypedExpression<boolean> => binaryExpr("endsWith", toAst(str), toAst(suffix));

/**
 * Construct a regular expression match check (`matches`).
 */
export const matches = (
  str: ExprInput<string>,
  pattern: ExprInput<string>,
): TypedExpression<boolean> => binaryExpr("matches", toAst(str), toAst(pattern));

// --- Standalone Collection & Length Combinators ---

/**
 * Construct a `size(target)` call expression for a string or array.
 */
export const size = (target: ExprInput<string | ReadonlyArray<unknown>>): TypedExpression<number> =>
  TypedExpression.fromAst<number>({
    _tag: "Call",
    callee: "size",
    args: [toAst(target)],
    span: SYNTHETIC_SPAN,
  });

/**
 * Construct a list membership check (`item in list`).
 */
export const inList = <Item>(
  item: ExprInput<Item>,
  list: ExprInput<ReadonlyArray<Item>>,
): TypedExpression<boolean> => binaryExpr("in", toAst(item), toAst(list));

/**
 * Construct an `all` list macro expression.
 */
export const all = <Item>(
  list: ExprInput<ReadonlyArray<Item>>,
  pred: (item: TypedExpression<Item>) => TypedExpression<boolean>,
): TypedExpression<boolean> => macroExpr<Item, boolean>("all", toAst(list), pred);

/**
 * Construct an `exists` list macro expression.
 */
export const exists = <Item>(
  list: ExprInput<ReadonlyArray<Item>>,
  pred: (item: TypedExpression<Item>) => TypedExpression<boolean>,
): TypedExpression<boolean> => macroExpr<Item, boolean>("exists", toAst(list), pred);

/**
 * Construct a `filter` list macro expression.
 */
export const filter = <Item>(
  list: ExprInput<ReadonlyArray<Item>>,
  pred: (item: TypedExpression<Item>) => TypedExpression<boolean>,
): TypedExpression<ReadonlyArray<Item>> =>
  macroExpr<Item, ReadonlyArray<Item>>("filter", toAst(list), pred);

/**
 * Construct a `map` list macro expression.
 */
export const map = <Item, Out>(
  list: ExprInput<ReadonlyArray<Item>>,
  fn: (item: TypedExpression<Item>) => TypedExpression<Out>,
): TypedExpression<ReadonlyArray<Out>> =>
  macroExpr<Item, ReadonlyArray<Out>>("map", toAst(list), fn);

/**
 * Construct a typed conditional (`test ? consequent : alternate`) expression.
 */
export const cond = <A, B>(
  test: ExprInput<boolean>,
  consequent: ExprInput<A>,
  alternate: ExprInput<B>,
): TypedExpression<A | B> =>
  TypedExpression.fromAst<A | B>({
    _tag: "Conditional",
    test: toAst(test),
    consequent: toAst(consequent),
    alternate: toAst(alternate),
    span: SYNTHETIC_SPAN,
  });

/**
 * A compiled typed expression bound to a `Context` input type and `T` result type.
 * Evaluating requires an `ExprDialect` in the Effect environment (e.g. `Cel.layer` or `ExprLang.layer`).
 */
export interface TypedCompiledExpr<Context extends object, out T> {
  readonly ast: Expr;
  readonly evaluate: <E = never, R = never>(
    context: Context,
    options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
  ) => Effect.Effect<T, ExprEvalError | ExprLimitError | E, ExprDialect | R>;
}

const compileAst = <Context extends object, T>(ast: Expr): TypedCompiledExpr<Context, T> => ({
  ast,
  evaluate: <E = never, R = never>(
    context: Context,
    options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
  ): Effect.Effect<T, ExprEvalError | ExprLimitError | E, ExprDialect | R> =>
    evaluateAst(ast, context as Readonly<Record<string, unknown>>, options) as Effect.Effect<
      T,
      ExprEvalError | ExprLimitError | E,
      ExprDialect | R
    >,
});

const widenLiteralType = (type: ExprType): ExprType => {
  if (type._tag !== "Literal") {
    return type;
  }
  if (type.value === null) {
    return nullType;
  }
  if (typeof type.value === "boolean") {
    return booleanType;
  }
  if (typeof type.value === "number") {
    return numberType;
  }
  return stringType;
};

const isExprTypeAssignable = (actual: ExprType, expected: ExprType): boolean => {
  if (actual._tag === "Any" || expected._tag === "Any") {
    return true;
  }
  if (actual._tag === "Union") {
    return actual.members.every((member) => isExprTypeAssignable(member, expected));
  }
  if (expected._tag === "Union") {
    return expected.members.some((member) => isExprTypeAssignable(actual, member));
  }
  if (actual._tag === "Literal") {
    if (expected._tag === "Literal") {
      return actual.value === expected.value;
    }
    return isExprTypeAssignable(widenLiteralType(actual), expected);
  }
  if (expected._tag === "Literal") {
    return isExprTypeAssignable(actual, widenLiteralType(expected));
  }
  if (actual._tag === "List" && expected._tag === "List") {
    return isExprTypeAssignable(actual.element, expected.element);
  }
  if (actual._tag === "Map" && expected._tag === "Map") {
    return (
      isExprTypeAssignable(actual.key, expected.key) &&
      isExprTypeAssignable(actual.value, expected.value)
    );
  }
  if (actual._tag === "Record" && expected._tag === "Map") {
    return isExprTypeAssignable(stringType, expected.key);
  }
  if (actual._tag === "Record" && expected._tag === "Record") {
    for (const [key, expectedField] of Object.entries(expected.fields)) {
      const isOptional = expected.optional?.has(key) ?? false;
      if (!Object.hasOwn(actual.fields, key)) {
        if (!isOptional) {
          return false;
        }
        continue;
      }
      if (!isExprTypeAssignable(actual.fields[key]!, expectedField)) {
        return false;
      }
    }
    return true;
  }
  return actual._tag === expected._tag;
};

/**
 * Create a compile-time typed expression builder for a `Context` type.
 */
export function typedExpr<Context extends object>() {
  const path = <P extends Paths<Context>>(p: P): TypedExpression<PathValue<Context, P>> =>
    TypedExpression.fromAst<PathValue<Context, P>>(pathToAst(p));

  return {
    path,

    get: path,

    literal,

    lit: literal,

    cond,

    call<const P extends readonly AnyNoContextSchema[], O extends AnyNoContextSchema, E, R>(
      fn: ExprFunction<P, O, E, R>,
      ...args: FunctionExprArgs<P>
    ): TypedExpression<SchemaValue<O>> {
      return TypedExpression.fromAst<SchemaValue<O>>({
        _tag: "Call",
        callee: fn.name,
        args: args.map((arg) => toAst(arg)),
        span: SYNTHETIC_SPAN,
      });
    },

    evaluate<T, E = never, R = never>(
      expr: TypedExpression<T>,
      context: Context,
      options?: Omit<EvalOptions<E, R>, "dialect" | "builtins">,
    ): Effect.Effect<T, ExprEvalError | ExprLimitError | E, ExprDialect | R> {
      return evaluateAst(
        expr.ast,
        context as Readonly<Record<string, unknown>>,
        options,
      ) as Effect.Effect<T, ExprEvalError | ExprLimitError | E, ExprDialect | R>;
    },

    compile<T>(expr: TypedExpression<T>): TypedCompiledExpr<Context, T> {
      return compileAst<Context, T>(expr.ast);
    },
  };
}

/**
 * Create a compile-time typed expression builder from an Effect Schema,
 * adding `checkString` to parse and statically verify raw expression strings
 * against both `envSchema` and an expected return `Schema`.
 */
export function typedExprFromSchema<S extends AnyNoContextSchema>(envSchema: S) {
  type Context = SchemaValue<S> extends object ? SchemaValue<S> : never;
  const base = typedExpr<Context>();
  const env = envFromSchema(envSchema);

  return {
    ...base,

    checkString<RSchema extends AnyNoContextSchema>(
      source: string,
      returnSchema: RSchema,
      options?: Omit<CheckOptions, "dialect" | "builtinTypes"> & Omit<ParseOptions, "dialect">,
    ): Effect.Effect<
      TypedCompiledExpr<Context, SchemaValue<RSchema>>,
      ExprParseError | ExprTypeError | ExprLimitError,
      ExprDialect
    > {
      return Effect.gen(function* () {
        const ast = yield* parse(source, options);
        const result = yield* checkAst(ast, env, options);
        if (!result.passed) {
          return yield* Effect.fail(
            result.diagnostics[0] ??
              new ExprTypeError({
                message: "Expression failed static typechecking",
                span: ast.span,
              }),
          );
        }
        const expectedType = fromSchema(returnSchema);
        if (!isExprTypeAssignable(result.type, expectedType)) {
          return yield* Effect.fail(
            new ExprTypeError({
              message: `Expression type ${formatType(result.type)} is not assignable to expected return type ${formatType(expectedType)}`,
              span: ast.span,
              expected: formatType(expectedType),
              actual: formatType(result.type),
            }),
          );
        }
        return compileAst<Context, SchemaValue<RSchema>>(ast);
      });
    },
  };
}
