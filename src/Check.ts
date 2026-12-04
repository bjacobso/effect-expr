import { Effect, Schema } from "effect";
import type { Dialect, Expr, Macro, MacroName } from "./Ast.js";
import {
  type ExprLimitError,
  type ExprParseError,
  ExprTypeError,
  type SourceSpan,
} from "./Diagnostic.js";
import { type ParseOptions, parse } from "./Parser.js";
import { envFromSchema } from "./Schema.js";
import {
  type ExprType,
  type TypeEnv,
  anyType,
  booleanType,
  durationType,
  formatType,
  listType,
  mapType,
  nullType,
  numberType,
  recordType,
  stringType,
  timestampType,
  unionType,
} from "./Type.js";

export interface FunctionSignature {
  readonly args?: ReadonlyArray<ExprType> | undefined;
  readonly returnType: ExprType;
}

export interface CheckOptions {
  readonly dialect?: Dialect | undefined;
  readonly functions?: Readonly<Record<string, FunctionSignature>> | undefined;
  readonly strictUnknownIdentifiers?: boolean | undefined;
}

export interface CheckResult {
  readonly type: ExprType;
  readonly diagnostics: ReadonlyArray<ExprTypeError>;
  readonly passed: boolean;
}

const widenLiteral = (type: ExprType): ExprType => {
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

const isNullType = (type: ExprType): boolean =>
  type._tag === "Null" || (type._tag === "Literal" && type.value === null);

const canBeNull = (type: ExprType): boolean => {
  if (type._tag === "Any") {
    return true;
  }
  if (isNullType(type)) {
    return true;
  }
  if (type._tag === "Union") {
    return type.members.some(canBeNull);
  }
  return false;
};

const flattenUnion = (members: ReadonlyArray<ExprType>): ReadonlyArray<ExprType> => {
  const flat: Array<ExprType> = [];
  const seen = new Set<string>();
  const push = (t: ExprType): void => {
    if (t._tag === "Union") {
      for (const m of t.members) {
        push(m);
      }
      return;
    }
    const key = formatType(t);
    if (!seen.has(key)) {
      seen.add(key);
      flat.push(t);
    }
  };
  for (const m of members) {
    push(m);
  }
  return flat;
};

const makeUnion = (members: ReadonlyArray<ExprType>): ExprType => {
  const flat = flattenUnion(members);
  if (flat.length === 0) {
    return anyType;
  }
  if (flat.length === 1) {
    return flat[0]!;
  }
  return unionType(flat);
};

const stripNull = (type: ExprType): ExprType | undefined => {
  if (isNullType(type)) {
    return undefined;
  }
  if (type._tag === "Union") {
    const nonNull = type.members.filter((m) => !isNullType(m));
    if (nonNull.length === 0) {
      return undefined;
    }
    return makeUnion(nonNull);
  }
  return type;
};

const makeNullable = (type: ExprType): ExprType => {
  if (type._tag === "Any" || isNullType(type)) {
    return type;
  }
  if (canBeNull(type)) {
    return type;
  }
  return makeUnion([type, nullType]);
};

const combineTypes = (a: ExprType, b: ExprType): ExprType => {
  if (a._tag === "Any" || b._tag === "Any") {
    return anyType;
  }
  if (formatType(a) === formatType(b)) {
    return a;
  }
  const wa = widenLiteral(a);
  const wb = widenLiteral(b);
  if ((a._tag === "Literal" || b._tag === "Literal") && wa._tag === wb._tag && wa._tag !== "Null") {
    return wa;
  }
  return makeUnion([a, b]);
};

const isAssignableTo = (actual: ExprType, expected: ExprType): boolean => {
  if (actual._tag === "Any" || expected._tag === "Any") {
    return true;
  }
  if (actual._tag === "Union") {
    return actual.members.every((member) => isAssignableTo(member, expected));
  }
  if (expected._tag === "Union") {
    return expected.members.some((member) => isAssignableTo(actual, member));
  }
  if (actual._tag === "Literal") {
    if (expected._tag === "Literal") {
      return actual.value === expected.value;
    }
    return isAssignableTo(widenLiteral(actual), expected);
  }
  if (expected._tag === "Literal") {
    return isAssignableTo(actual, widenLiteral(expected));
  }
  if (actual._tag === "List" && expected._tag === "List") {
    return isAssignableTo(actual.element, expected.element);
  }
  if (actual._tag === "Map" && expected._tag === "Map") {
    return isAssignableTo(actual.key, expected.key) && isAssignableTo(actual.value, expected.value);
  }
  if (actual._tag === "Record" && expected._tag === "Map") {
    return isAssignableTo(stringType, expected.key);
  }
  return actual._tag === expected._tag;
};

const typesOverlap = (a: ExprType, b: ExprType): boolean => {
  if (a._tag === "Any" || b._tag === "Any" || isNullType(a) || isNullType(b)) {
    return true;
  }
  if (a._tag === "Union") {
    return a.members.some((m) => typesOverlap(m, b));
  }
  if (b._tag === "Union") {
    return b.members.some((m) => typesOverlap(a, m));
  }
  const wa = widenLiteral(a);
  const wb = widenLiteral(b);
  if (wa._tag === wb._tag) {
    return true;
  }
  if ((wa._tag === "Record" && wb._tag === "Map") || (wa._tag === "Map" && wb._tag === "Record")) {
    return true;
  }
  return false;
};

const isOrderedType = (type: ExprType): boolean => {
  const w = widenLiteral(type);
  return (
    w._tag === "Any" ||
    w._tag === "Number" ||
    w._tag === "String" ||
    w._tag === "Timestamp" ||
    w._tag === "Duration"
  );
};

interface Scope {
  readonly locals: ReadonlyMap<string, ExprType>;
  readonly selfType: ExprType | undefined;
}

const emptyScope: Scope = {
  locals: new Map<string, ExprType>(),
  selfType: undefined,
};

const withLocal = (scope: Scope, name: string | undefined, type: ExprType): Scope => {
  const locals = new Map(scope.locals);
  if (name !== undefined) {
    locals.set(name, type);
  }
  return { locals, selfType: type };
};

const withSelf = (scope: Scope, selfType: ExprType): Scope => ({
  locals: scope.locals,
  selfType,
});

/**
 * Statically typecheck a parsed AST against a `TypeEnv`.
 */
export const checkAst = (
  ast: Expr,
  env: TypeEnv,
  options?: CheckOptions,
): Effect.Effect<CheckResult> =>
  Effect.sync(() => {
    const dialect: Dialect = options?.dialect ?? "expr";
    const strictUnknown = options?.strictUnknownIdentifiers ?? true;
    const customFunctions = options?.functions;
    const diagnostics: Array<ExprTypeError> = [];

    const report = (
      message: string,
      span?: SourceSpan,
      expected?: string,
      actual?: string,
    ): void => {
      diagnostics.push(
        new ExprTypeError({
          message,
          span,
          expected,
          actual,
        }),
      );
    };

    const expectAssignable = (
      actual: ExprType,
      expected: ExprType,
      span: SourceSpan,
      contextMessage: string,
    ): void => {
      if (!isAssignableTo(actual, expected)) {
        report(
          `${contextMessage}: expected ${formatType(expected)}, got ${formatType(actual)}`,
          span,
          formatType(expected),
          formatType(actual),
        );
      }
    };

    const lookupMember = (
      objType: ExprType,
      property: string,
      optional: boolean,
      span: SourceSpan,
      allowNullableReceiver: boolean = false,
    ): ExprType => {
      if (objType._tag === "Any") {
        return anyType;
      }

      let target: ExprType = objType;
      if (optional) {
        const nonNull = stripNull(objType);
        if (nonNull === undefined) {
          return nullType;
        }
        target = nonNull;
      } else if (isNullType(objType)) {
        if (!allowNullableReceiver) {
          report(`Cannot access property "${property}" on null`, span, "record or map", "null");
        }
        return anyType;
      } else if (objType._tag === "Union" && canBeNull(objType)) {
        if (!allowNullableReceiver) {
          report(
            `Cannot access property "${property}" on nullable type ${formatType(objType)}; use "?."`,
            span,
            "non-null record",
            formatType(objType),
          );
        }
        const nonNull = stripNull(objType);
        if (nonNull === undefined) {
          return anyType;
        }
        target = nonNull;
      }

      const resolveNonNull = (t: ExprType): ExprType => {
        switch (t._tag) {
          case "Any":
            return anyType;
          case "Record": {
            if (Object.prototype.hasOwnProperty.call(t.fields, property)) {
              const fieldType = t.fields[property]!;
              return t.optional?.has(property) ? makeNullable(fieldType) : fieldType;
            }
            report(
              `Unknown property "${property}" on type ${formatType(t)}`,
              span,
              Object.keys(t.fields).join(" | ") || "known property",
              property,
            );
            return anyType;
          }
          case "Map":
            return t.value;
          case "Union": {
            const results = t.members.map(resolveNonNull);
            return makeUnion(results);
          }
          default:
            report(
              `Cannot access property "${property}" on type ${formatType(t)}`,
              span,
              "record or map",
              formatType(t),
            );
            return anyType;
        }
      };

      const resolved = resolveNonNull(target);
      return optional ? makeNullable(resolved) : resolved;
    };

    const checkCall = (
      callee: string,
      argTypes: ReadonlyArray<ExprType>,
      argSpans: ReadonlyArray<SourceSpan>,
      span: SourceSpan,
    ): ExprType => {
      const custom = customFunctions?.[callee];
      if (custom !== undefined) {
        if (custom.args !== undefined) {
          if (argTypes.length !== custom.args.length) {
            report(
              `Function "${callee}" expects ${custom.args.length} argument(s), got ${argTypes.length}`,
              span,
              String(custom.args.length),
              String(argTypes.length),
            );
          } else {
            for (let i = 0; i < custom.args.length; i++) {
              expectAssignable(
                argTypes[i]!,
                custom.args[i]!,
                argSpans[i] ?? span,
                `Invalid argument ${i + 1} for "${callee}"`,
              );
            }
          }
        }
        return custom.returnType;
      }

      const requireArity = (min: number, max: number = min): boolean => {
        if (argTypes.length < min || argTypes.length > max) {
          const expected = min === max ? `${min}` : `${min}..${max}`;
          report(
            `Function "${callee}" expects ${expected} argument(s), got ${argTypes.length}`,
            span,
            expected,
            String(argTypes.length),
          );
          return false;
        }
        return true;
      };

      const checkArg = (index: number, expected: ExprType): void => {
        const actual = argTypes[index];
        if (actual !== undefined) {
          expectAssignable(
            actual,
            expected,
            argSpans[index] ?? span,
            `Invalid argument ${index + 1} for "${callee}"`,
          );
        }
      };

      switch (callee) {
        case "size":
        case "len": {
          if (requireArity(1)) {
            const t = widenLiteral(argTypes[0]!);
            if (
              t._tag !== "Any" &&
              t._tag !== "String" &&
              t._tag !== "List" &&
              t._tag !== "Map" &&
              t._tag !== "Record"
            ) {
              report(
                `Function "${callee}" requires a string, list, map, or record, got ${formatType(t)}`,
                argSpans[0] ?? span,
                "string | list | map | record",
                formatType(t),
              );
            }
          }
          return numberType;
        }

        case "contains":
        case "startsWith":
        case "endsWith":
        case "hasPrefix":
        case "hasSuffix":
        case "matches": {
          if (requireArity(2)) {
            checkArg(0, stringType);
            checkArg(1, stringType);
          }
          return booleanType;
        }

        case "lower":
        case "lowerAscii":
        case "upper":
        case "upperAscii": {
          if (requireArity(1)) {
            checkArg(0, stringType);
          }
          return stringType;
        }

        case "trim": {
          if (requireArity(1, 2)) {
            checkArg(0, stringType);
            if (argTypes.length === 2) {
              checkArg(1, stringType);
            }
          }
          return stringType;
        }

        case "trimPrefix":
        case "trimSuffix": {
          if (requireArity(2)) {
            checkArg(0, stringType);
            checkArg(1, stringType);
          }
          return stringType;
        }

        case "repeat": {
          if (requireArity(2)) {
            checkArg(0, stringType);
            checkArg(1, numberType);
          }
          return stringType;
        }

        case "split":
        case "splitAfter": {
          if (requireArity(2, 3)) {
            checkArg(0, stringType);
            checkArg(1, stringType);
            if (argTypes.length === 3) {
              checkArg(2, numberType);
            }
          }
          return listType(stringType);
        }

        case "join": {
          if (requireArity(1, 2)) {
            checkArg(0, listType(anyType));
            if (argTypes.length === 2) {
              checkArg(1, stringType);
            }
          }
          return stringType;
        }

        case "replace": {
          if (requireArity(3, 4)) {
            checkArg(0, stringType);
            checkArg(1, stringType);
            checkArg(2, stringType);
            if (argTypes.length === 4) {
              checkArg(3, numberType);
            }
          }
          return stringType;
        }

        case "indexOf":
        case "lastIndexOf": {
          if (requireArity(2)) {
            const target = widenLiteral(argTypes[0]!);
            if (target._tag === "String") {
              checkArg(1, stringType);
            } else if (target._tag !== "Any" && target._tag !== "List") {
              report(
                `Function "${callee}" requires a string or list, got ${formatType(target)}`,
                argSpans[0] ?? span,
                "string | list",
                formatType(target),
              );
            }
          }
          return numberType;
        }

        case "slice": {
          if (requireArity(2, 3)) {
            const target = widenLiteral(argTypes[0]!);
            checkArg(1, numberType);
            if (argTypes.length === 3) {
              checkArg(2, numberType);
            }
            if (target._tag === "String") {
              return stringType;
            }
            if (target._tag === "List") {
              return target;
            }
            if (target._tag !== "Any") {
              report(
                `Function "slice" requires a string or list, got ${formatType(target)}`,
                argSpans[0] ?? span,
                "string | list",
                formatType(target),
              );
            }
          }
          return anyType;
        }

        case "keys": {
          if (requireArity(1)) {
            const target = argTypes[0]!;
            if (target._tag === "Map") {
              return listType(target.key);
            }
            if (target._tag === "Record") {
              return listType(stringType);
            }
            if (target._tag !== "Any") {
              report(
                `Function "keys" requires a map or record, got ${formatType(target)}`,
                argSpans[0] ?? span,
                "map | record",
                formatType(target),
              );
            }
          }
          return listType(stringType);
        }

        case "values": {
          if (requireArity(1)) {
            const target = argTypes[0]!;
            if (target._tag === "Map") {
              return listType(target.value);
            }
            if (target._tag === "Record") {
              const vals = Object.values(target.fields);
              return listType(vals.length === 0 ? anyType : makeUnion(vals));
            }
            if (target._tag !== "Any") {
              report(
                `Function "values" requires a map or record, got ${formatType(target)}`,
                argSpans[0] ?? span,
                "map | record",
                formatType(target),
              );
            }
          }
          return listType(anyType);
        }

        case "concat": {
          if (argTypes.length < 2) {
            report(
              `Function "concat" expects at least 2 argument(s), got ${argTypes.length}`,
              span,
              ">= 2",
              String(argTypes.length),
            );
            return listType(anyType);
          }
          let combinedElement: ExprType | undefined;
          let allLists = true;
          for (let i = 0; i < argTypes.length; i++) {
            checkArg(i, listType(anyType));
            const arg = argTypes[i]!;
            if (arg._tag === "List") {
              combinedElement =
                combinedElement === undefined
                  ? arg.element
                  : combineTypes(combinedElement, arg.element);
            } else {
              allLists = false;
            }
          }
          return listType(allLists && combinedElement !== undefined ? combinedElement : anyType);
        }

        case "count": {
          if (requireArity(1)) {
            checkArg(0, listType(anyType));
          }
          return numberType;
        }

        case "reverse":
        case "unique":
        case "uniq": {
          if (requireArity(1)) {
            const target = argTypes[0]!;
            checkArg(0, listType(anyType));
            if (target._tag === "List") {
              return target;
            }
          }
          return listType(anyType);
        }

        case "sort": {
          if (requireArity(1, 2)) {
            const target = argTypes[0]!;
            checkArg(0, listType(anyType));
            if (argTypes.length === 2) {
              checkArg(1, stringType);
            }
            if (target._tag === "List") {
              return target;
            }
          }
          return listType(anyType);
        }

        case "take": {
          if (requireArity(2)) {
            const target = argTypes[0]!;
            checkArg(0, listType(anyType));
            checkArg(1, numberType);
            if (target._tag === "List") {
              return target;
            }
          }
          return listType(anyType);
        }

        case "flatten": {
          if (requireArity(1, 2)) {
            const target = argTypes[0]!;
            checkArg(0, listType(anyType));
            if (argTypes.length === 2) {
              checkArg(1, numberType);
              return listType(anyType);
            }
            if (target._tag === "List" && target.element._tag === "List") {
              return listType(target.element.element);
            }
          }
          return listType(anyType);
        }

        case "first":
        case "last": {
          if (requireArity(1)) {
            const target = argTypes[0]!;
            checkArg(0, listType(anyType));
            if (target._tag === "List") {
              return makeNullable(target.element);
            }
          }
          return anyType;
        }

        case "abs":
        case "ceil":
        case "floor":
        case "round": {
          if (requireArity(1)) {
            checkArg(0, numberType);
          }
          return numberType;
        }

        case "min":
        case "max": {
          if (argTypes.length === 0) {
            report(`Function "${callee}" expects at least 1 argument`, span, ">= 1", "0");
          } else if (argTypes.length === 1) {
            const t = argTypes[0]!;
            if (t._tag === "List") {
              expectAssignable(
                t.element,
                numberType,
                argSpans[0] ?? span,
                `Invalid list element type for "${callee}"`,
              );
            } else {
              checkArg(0, numberType);
            }
          } else {
            for (let i = 0; i < argTypes.length; i++) {
              checkArg(i, numberType);
            }
          }
          return numberType;
        }

        case "sum":
        case "mean":
        case "median": {
          if (requireArity(1)) {
            checkArg(0, listType(numberType));
          }
          return numberType;
        }

        case "dyn":
          requireArity(1);
          return anyType;

        case "int":
        case "double":
        case "float":
          requireArity(1);
          return numberType;

        case "string":
          requireArity(1);
          return stringType;

        case "bool":
          requireArity(1);
          return booleanType;

        case "type":
          requireArity(1);
          return stringType;

        case "timestamp": {
          if (requireArity(1)) {
            checkArg(0, unionType([stringType, numberType, timestampType]));
          }
          return timestampType;
        }

        case "date": {
          if (requireArity(1, 2)) {
            checkArg(0, stringType);
            if (argTypes.length === 2) {
              checkArg(1, stringType);
            }
          }
          return timestampType;
        }

        case "duration": {
          if (requireArity(1)) {
            checkArg(0, unionType([stringType, numberType, durationType]));
          }
          return durationType;
        }

        case "now":
          requireArity(0);
          return timestampType;

        case "getFullYear":
        case "getMonth":
        case "getDate":
        case "getDayOfMonth":
        case "getDayOfWeek":
        case "getDayOfYear": {
          if (requireArity(1, 2)) {
            checkArg(0, timestampType);
            if (argTypes.length === 2) {
              checkArg(1, stringType);
            }
          }
          return numberType;
        }

        case "getHours":
        case "getMinutes":
        case "getSeconds":
        case "getMilliseconds": {
          if (requireArity(1, 2)) {
            if (argTypes.length === 2) {
              checkArg(0, timestampType);
              checkArg(1, stringType);
            } else {
              checkArg(0, unionType([timestampType, durationType]));
            }
          }
          return numberType;
        }

        default:
          report(`Unknown function "${callee}"`, span);
          return anyType;
      }
    };

    const checkHasTarget = (expr: Expr, scope: Scope): void => {
      if (expr._tag === "Member") {
        const objType = infer(expr.object, scope);
        // Validate property existence if record, allowing nullable intermediate
        lookupMember(objType, expr.property, false, expr.span, true);
        return;
      }
      infer(expr, scope);
    };

    const checkMacro = (node: Macro, scope: Scope, overrideTargetType?: ExprType): ExprType => {
      if (node.name === "has") {
        checkHasTarget(node.target, scope);
        if (node.predicate !== node.target) {
          checkHasTarget(node.predicate, scope);
        }
        return booleanType;
      }

      const targetType = overrideTargetType ?? infer(node.target, scope);
      let elementType: ExprType;
      if (targetType._tag === "List") {
        elementType = targetType.element;
      } else if (targetType._tag === "Map") {
        elementType = targetType.key;
      } else if (targetType._tag === "Record") {
        elementType = stringType;
      } else if (targetType._tag === "Any") {
        elementType = anyType;
      } else {
        report(
          `Macro "${node.name}" requires a list or map target, got ${formatType(targetType)}`,
          node.target.span,
          "list",
          formatType(targetType),
        );
        elementType = anyType;
      }

      const bodyScope = withLocal(scope, node.variable, elementType);
      const predType = infer(node.predicate, bodyScope);
      const transformType =
        node.transform !== undefined ? infer(node.transform, bodyScope) : undefined;

      switch (node.name) {
        case "all":
        case "exists":
        case "exists_one":
        case "none":
          expectAssignable(
            predType,
            booleanType,
            node.predicate.span,
            `Macro "${node.name}" predicate must be boolean`,
          );
          return booleanType;

        case "filter":
          expectAssignable(
            predType,
            booleanType,
            node.predicate.span,
            `Macro "filter" predicate must be boolean`,
          );
          return listType(elementType);

        case "find":
          expectAssignable(
            predType,
            booleanType,
            node.predicate.span,
            `Macro "find" predicate must be boolean`,
          );
          return makeNullable(elementType);

        case "count":
          expectAssignable(
            predType,
            booleanType,
            node.predicate.span,
            `Macro "count" predicate must be boolean`,
          );
          return numberType;

        case "sum":
          expectAssignable(
            predType,
            numberType,
            node.predicate.span,
            `Macro "sum" expression must be number`,
          );
          return numberType;

        case "map":
          if (transformType !== undefined) {
            expectAssignable(
              predType,
              booleanType,
              node.predicate.span,
              `Macro "map" filter predicate must be boolean`,
            );
            return listType(transformType);
          }
          return listType(predType);
      }
    };

    const infer = (node: Expr, scope: Scope): ExprType => {
      switch (node._tag) {
        case "NullLiteral":
          return nullType;
        case "BooleanLiteral":
          return booleanType;
        case "NumberLiteral":
          return numberType;
        case "StringLiteral":
          return stringType;

        case "Identifier": {
          const local = scope.locals.get(node.name);
          if (local !== undefined) {
            return local;
          }
          if (Object.prototype.hasOwnProperty.call(env, node.name)) {
            return env[node.name]!;
          }
          if (strictUnknown) {
            report(`Unknown identifier "${node.name}"`, node.span);
          }
          return anyType;
        }

        case "Self": {
          if (scope.selfType === undefined) {
            report(`"#" is only valid inside a macro or pipe`, node.span);
            return anyType;
          }
          return scope.selfType;
        }

        case "Unary": {
          const operandType = infer(node.operand, scope);
          if (node.op === "!") {
            expectAssignable(
              operandType,
              booleanType,
              node.operand.span,
              `Unary "!" requires a boolean operand`,
            );
            return booleanType;
          }
          if (node.op === "+") {
            expectAssignable(
              operandType,
              numberType,
              node.operand.span,
              `Unary "+" requires a number operand`,
            );
            return operandType._tag === "Any" ? anyType : numberType;
          }
          // Unary "-"
          if (
            !isAssignableTo(operandType, numberType) &&
            !isAssignableTo(operandType, durationType)
          ) {
            report(
              `Unary "-" requires a number or duration operand, got ${formatType(operandType)}`,
              node.operand.span,
              "number | duration",
              formatType(operandType),
            );
            return numberType;
          }
          return operandType._tag === "Duration" ? durationType : numberType;
        }

        case "Binary": {
          const leftType = infer(node.left, scope);
          const rightType = infer(node.right, scope);

          switch (node.op) {
            case "&&":
            case "||":
              expectAssignable(
                leftType,
                booleanType,
                node.left.span,
                `Operator "${node.op}" requires boolean operands`,
              );
              expectAssignable(
                rightType,
                booleanType,
                node.right.span,
                `Operator "${node.op}" requires boolean operands`,
              );
              return booleanType;

            case "??": {
              const narrowed = stripNull(leftType);
              if (narrowed === undefined) {
                return rightType;
              }
              return combineTypes(narrowed, rightType);
            }

            case "==":
            case "!=": {
              if (dialect === "cel" && !typesOverlap(leftType, rightType)) {
                report(
                  `Cannot compare ${formatType(leftType)} and ${formatType(rightType)} with "${node.op}" in CEL dialect`,
                  node.span,
                  formatType(leftType),
                  formatType(rightType),
                );
              }
              return booleanType;
            }

            case "<":
            case "<=":
            case ">":
            case ">=": {
              if (!isOrderedType(leftType)) {
                report(
                  `Operator "${node.op}" is not supported for type ${formatType(leftType)}`,
                  node.left.span,
                  "number | string | timestamp | duration",
                  formatType(leftType),
                );
              }
              if (!isOrderedType(rightType)) {
                report(
                  `Operator "${node.op}" is not supported for type ${formatType(rightType)}`,
                  node.right.span,
                  "number | string | timestamp | duration",
                  formatType(rightType),
                );
              }
              if (
                isOrderedType(leftType) &&
                isOrderedType(rightType) &&
                !typesOverlap(leftType, rightType)
              ) {
                report(
                  `Cannot compare ${formatType(leftType)} and ${formatType(rightType)} with "${node.op}"`,
                  node.span,
                  formatType(leftType),
                  formatType(rightType),
                );
              }
              return booleanType;
            }

            case "+": {
              const wl = widenLiteral(leftType);
              const wr = widenLiteral(rightType);

              if (wl._tag === "Any" && wr._tag === "Any") {
                return anyType;
              }
              if (wl._tag === "Any") {
                return wr._tag === "Number" ||
                  wr._tag === "String" ||
                  wr._tag === "List" ||
                  wr._tag === "Timestamp" ||
                  wr._tag === "Duration"
                  ? wr
                  : anyType;
              }
              if (wr._tag === "Any") {
                return wl._tag === "Number" ||
                  wl._tag === "String" ||
                  wl._tag === "List" ||
                  wl._tag === "Timestamp" ||
                  wl._tag === "Duration"
                  ? wl
                  : anyType;
              }
              if (wl._tag === "Number" && wr._tag === "Number") {
                return numberType;
              }
              if (wl._tag === "String" && wr._tag === "String") {
                return stringType;
              }
              if (wl._tag === "List" && wr._tag === "List") {
                return listType(combineTypes(wl.element, wr.element));
              }
              if (
                (wl._tag === "Timestamp" && wr._tag === "Duration") ||
                (wl._tag === "Duration" && wr._tag === "Timestamp")
              ) {
                return timestampType;
              }
              if (wl._tag === "Duration" && wr._tag === "Duration") {
                return durationType;
              }
              report(
                `Operator "+" cannot be applied to ${formatType(leftType)} and ${formatType(rightType)}`,
                node.span,
                formatType(leftType),
                formatType(rightType),
              );
              return anyType;
            }

            case "-": {
              const wl = widenLiteral(leftType);
              const wr = widenLiteral(rightType);

              if (wl._tag === "Any" || wr._tag === "Any") {
                if (wl._tag === "Timestamp" && wr._tag === "Any") {
                  return anyType;
                }
                if (wl._tag === "Duration" || wr._tag === "Duration") {
                  return wl._tag === "Timestamp" ? timestampType : durationType;
                }
                return numberType;
              }
              if (wl._tag === "Number" && wr._tag === "Number") {
                return numberType;
              }
              if (wl._tag === "Timestamp" && wr._tag === "Timestamp") {
                return durationType;
              }
              if (wl._tag === "Timestamp" && wr._tag === "Duration") {
                return timestampType;
              }
              if (wl._tag === "Duration" && wr._tag === "Duration") {
                return durationType;
              }
              report(
                `Operator "-" cannot be applied to ${formatType(leftType)} and ${formatType(rightType)}`,
                node.span,
                "number | timestamp | duration",
                `${formatType(leftType)} - ${formatType(rightType)}`,
              );
              return numberType;
            }

            case "*":
            case "/":
            case "%":
              expectAssignable(
                leftType,
                numberType,
                node.left.span,
                `Operator "${node.op}" requires number operands`,
              );
              expectAssignable(
                rightType,
                numberType,
                node.right.span,
                `Operator "${node.op}" requires number operands`,
              );
              return numberType;

            case "**":
              expectAssignable(
                leftType,
                numberType,
                node.left.span,
                `Operator "${node.op}" requires number operands`,
              );
              expectAssignable(
                rightType,
                numberType,
                node.right.span,
                `Operator "${node.op}" requires number operands`,
              );
              return leftType._tag === "Any" || rightType._tag === "Any" ? anyType : numberType;

            case "in":
            case "not in": {
              const wr = widenLiteral(rightType);
              if (wr._tag === "Any") {
                return booleanType;
              }
              if (wr._tag === "List") {
                if (!typesOverlap(leftType, wr.element)) {
                  report(
                    `Element type ${formatType(leftType)} is not compatible with list element type ${formatType(wr.element)}`,
                    node.left.span,
                    formatType(wr.element),
                    formatType(leftType),
                  );
                }
                return booleanType;
              }
              if (wr._tag === "Map") {
                if (!typesOverlap(leftType, wr.key)) {
                  report(
                    `Key type ${formatType(leftType)} is not compatible with map key type ${formatType(wr.key)}`,
                    node.left.span,
                    formatType(wr.key),
                    formatType(leftType),
                  );
                }
                return booleanType;
              }
              if (wr._tag === "Record" || wr._tag === "String") {
                expectAssignable(
                  leftType,
                  stringType,
                  node.left.span,
                  `Left operand of "${node.op}" must be string`,
                );
                return booleanType;
              }
              report(
                `Right operand of "${node.op}" must be list, map, record, or string, got ${formatType(rightType)}`,
                node.right.span,
                "list | map | record | string",
                formatType(rightType),
              );
              return booleanType;
            }

            case "contains":
            case "startsWith":
            case "endsWith":
            case "matches":
              expectAssignable(
                leftType,
                stringType,
                node.left.span,
                `Operator "${node.op}" requires string operands`,
              );
              expectAssignable(
                rightType,
                stringType,
                node.right.span,
                `Operator "${node.op}" requires string operands`,
              );
              return booleanType;

            case "..":
              expectAssignable(
                leftType,
                numberType,
                node.left.span,
                `Range operator ".." requires number operands`,
              );
              expectAssignable(
                rightType,
                numberType,
                node.right.span,
                `Range operator ".." requires number operands`,
              );
              return listType(numberType);
          }
        }

        case "Conditional": {
          const testType = infer(node.test, scope);
          expectAssignable(
            testType,
            booleanType,
            node.test.span,
            `Conditional test must be boolean`,
          );
          const consequentType = infer(node.consequent, scope);
          const alternateType = infer(node.alternate, scope);
          return combineTypes(consequentType, alternateType);
        }

        case "Member": {
          const objType = infer(node.object, scope);
          return lookupMember(objType, node.property, node.optional, node.span);
        }

        case "Index": {
          const objType = infer(node.object, scope);
          const idxType = infer(node.index, scope);

          let target = objType;
          if (node.optional) {
            const nonNull = stripNull(objType);
            if (nonNull === undefined) {
              return nullType;
            }
            target = nonNull;
          } else if (isNullType(objType)) {
            report(`Cannot index into null`, node.span, "list | map | record | string", "null");
            return anyType;
          }

          let result: ExprType;
          switch (target._tag) {
            case "Any":
              result = anyType;
              break;
            case "List":
              expectAssignable(idxType, numberType, node.index.span, `List index must be number`);
              result = target.element;
              break;
            case "Map":
              expectAssignable(
                idxType,
                target.key,
                node.index.span,
                `Map index does not match key type`,
              );
              result = target.value;
              break;
            case "Record":
              expectAssignable(idxType, stringType, node.index.span, `Record index must be string`);
              if (node.index._tag === "StringLiteral") {
                result = lookupMember(target, node.index.value, false, node.span);
              } else {
                const vals = Object.values(target.fields);
                result = vals.length === 0 ? anyType : makeUnion(vals);
              }
              break;
            case "String":
              expectAssignable(idxType, numberType, node.index.span, `String index must be number`);
              result = stringType;
              break;
            default:
              report(
                `Cannot index into type ${formatType(target)}`,
                node.span,
                "list | map | record | string",
                formatType(target),
              );
              result = anyType;
              break;
          }

          return node.optional ? makeNullable(result) : result;
        }

        case "Slice": {
          const objType = infer(node.object, scope);
          if (node.start !== undefined) {
            const startType = infer(node.start, scope);
            expectAssignable(
              startType,
              numberType,
              node.start.span,
              `Slice start index must be number`,
            );
          }
          if (node.end !== undefined) {
            const endType = infer(node.end, scope);
            expectAssignable(endType, numberType, node.end.span, `Slice end index must be number`);
          }

          const target = widenLiteral(objType);
          if (target._tag === "Any") {
            return anyType;
          }
          if (target._tag === "String") {
            return stringType;
          }
          if (target._tag === "List") {
            return target;
          }
          report(
            `Cannot slice type ${formatType(objType)}`,
            node.span,
            "list | string",
            formatType(objType),
          );
          return anyType;
        }

        case "Call": {
          const argTypes: Array<ExprType> = [];
          const argSpans: Array<SourceSpan> = [];
          if (node.receiver !== undefined) {
            argTypes.push(infer(node.receiver, scope));
            argSpans.push(node.receiver.span);
          }
          for (const arg of node.args) {
            argTypes.push(infer(arg, scope));
            argSpans.push(arg.span);
          }
          return checkCall(node.callee, argTypes, argSpans, node.span);
        }

        case "List": {
          if (node.elements.length === 0) {
            return listType(anyType);
          }
          const elementTypes = node.elements.map((el) => infer(el, scope));
          let combined = elementTypes[0]!;
          for (let i = 1; i < elementTypes.length; i++) {
            combined = combineTypes(combined, elementTypes[i]!);
          }
          return listType(combined);
        }

        case "Map": {
          if (node.entries.length === 0) {
            return mapType(anyType, anyType);
          }
          const allStringLiterals = node.entries.every((e) => e.key._tag === "StringLiteral");
          if (allStringLiterals) {
            const fields: Record<string, ExprType> = {};
            for (const entry of node.entries) {
              const keyName = (entry.key as { readonly value: string }).value;
              fields[keyName] = infer(entry.value, scope);
            }
            return recordType(fields);
          }
          const keyTypes = node.entries.map((e) => infer(e.key, scope));
          const valueTypes = node.entries.map((e) => infer(e.value, scope));
          return mapType(makeUnion(keyTypes), makeUnion(valueTypes));
        }

        case "Macro":
          return checkMacro(node, scope);

        case "Pipe": {
          const leftType = infer(node.left, scope);
          if (node.right._tag === "Call" && node.right.receiver === undefined) {
            const pipedMacroMap: Readonly<Record<string, MacroName>> = {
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
            const macroName = pipedMacroMap[node.right.callee];
            if (macroName !== undefined && node.right.args.length === 1) {
              return checkMacro(
                {
                  _tag: "Macro",
                  name: macroName,
                  target: node.left,
                  predicate: node.right.args[0]!,
                  span: node.right.span,
                },
                scope,
                leftType,
              );
            }
            const argTypes: Array<ExprType> = [leftType];
            const argSpans: Array<SourceSpan> = [node.left.span];
            for (const arg of node.right.args) {
              argTypes.push(infer(arg, scope));
              argSpans.push(arg.span);
            }
            return checkCall(node.right.callee, argTypes, argSpans, node.right.span);
          }
          if (node.right._tag === "Macro") {
            return checkMacro(node.right, withSelf(scope, leftType), leftType);
          }
          return infer(node.right, withSelf(scope, leftType));
        }
      }
    };

    const type = infer(ast, emptyScope);
    return {
      type,
      diagnostics,
      passed: diagnostics.length === 0,
    };
  });

/**
 * Parse and statically typecheck an expression string against a `TypeEnv` or Effect `Schema`.
 */
export const check = (
  source: string,
  envOrSchema: TypeEnv | Schema.Top,
  options?: CheckOptions & ParseOptions,
): Effect.Effect<CheckResult, ExprParseError | ExprLimitError> =>
  Effect.flatMap(parse(source, options), (ast) => {
    const env = Schema.isSchema(envOrSchema) ? envFromSchema(envOrSchema) : envOrSchema;
    return checkAst(ast, env, options);
  });
