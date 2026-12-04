import { type Schema, SchemaAST } from "effect";
import {
  type ExprType,
  type TypeEnv,
  anyType,
  booleanType,
  durationType,
  formatType,
  listType,
  literalType,
  mapType,
  nullType,
  numberType,
  recordType,
  stringType,
  timestampType,
  unionType,
} from "./Type.js";

const MAX_SCHEMA_DEPTH = 64;

const simplifyUnion = (members: ReadonlyArray<ExprType>): ExprType => {
  const flat: Array<ExprType> = [];
  const seen = new Set<string>();

  const push = (member: ExprType): void => {
    if (member._tag === "Union") {
      for (const nested of member.members) {
        push(nested);
      }
      return;
    }
    const key = formatType(member);
    if (!seen.has(key)) {
      seen.add(key);
      flat.push(member);
    }
  };

  for (const member of members) {
    push(member);
  }

  if (flat.length === 0) {
    return anyType;
  }
  if (flat.length === 1) {
    return flat[0]!;
  }
  return unionType(flat);
};

const getDeclarationRepresentationId = (ast: SchemaAST.Declaration): string | undefined => {
  const annotations = ast.annotations as Record<string, unknown> | undefined;
  if (annotations === undefined) {
    return undefined;
  }
  const rep = annotations["representation"];
  if (typeof rep === "object" && rep !== null && "id" in rep) {
    const id = (rep as { readonly id?: unknown }).id;
    if (typeof id === "string") {
      return id;
    }
  }
  return undefined;
};

const getDeclarationExpected = (ast: SchemaAST.Declaration): string | undefined => {
  const annotations = ast.annotations as Record<string, unknown> | undefined;
  if (annotations === undefined) {
    return undefined;
  }
  const expected = annotations["expected"];
  return typeof expected === "string" ? expected : undefined;
};

const visitAst = (
  ast: SchemaAST.AST,
  visiting: Set<SchemaAST.AST>,
  depth: number,
  stripUndefined: boolean = false,
): ExprType => {
  if (depth > MAX_SCHEMA_DEPTH || visiting.has(ast)) {
    return anyType;
  }

  visiting.add(ast);
  let result: ExprType;

  switch (ast._tag) {
    case "String":
      result = stringType;
      break;
    case "Number":
      result = numberType;
      break;
    case "Boolean":
      result = booleanType;
      break;
    case "Null":
    case "Undefined":
    case "Void":
      result = nullType;
      break;
    case "Unknown":
    case "Any":
    case "Never":
    case "BigInt":
    case "Symbol":
    case "UniqueSymbol":
    case "ObjectKeyword":
      result = anyType;
      break;
    case "Literal":
      result = typeof ast.literal === "bigint" ? anyType : literalType(ast.literal);
      break;
    case "Enum": {
      const members: Array<ExprType> = [];
      for (const [, value] of ast.enums) {
        members.push(literalType(value));
      }
      result = simplifyUnion(members);
      break;
    }
    case "Union": {
      const filtered = stripUndefined
        ? ast.types.filter((member) => member._tag !== "Undefined")
        : ast.types;
      if (filtered.length === 0) {
        result = nullType;
      } else {
        result = simplifyUnion(filtered.map((member) => visitAst(member, visiting, depth + 1)));
      }
      break;
    }
    case "Arrays": {
      if (ast.elements.length === 0 && ast.rest.length === 1) {
        result = listType(visitAst(ast.rest[0]!, visiting, depth + 1));
      } else {
        const elementTypes: Array<ExprType> = [];
        for (const el of ast.elements) {
          const isOpt = SchemaAST.isOptional(el);
          const visited = visitAst(el, visiting, depth + 1, isOpt);
          elementTypes.push(isOpt ? simplifyUnion([visited, nullType]) : visited);
        }
        for (const rest of ast.rest) {
          elementTypes.push(visitAst(rest, visiting, depth + 1));
        }
        result = listType(elementTypes.length === 0 ? anyType : simplifyUnion(elementTypes));
      }
      break;
    }
    case "Objects": {
      if (ast.propertySignatures.length === 0 && ast.indexSignatures.length > 0) {
        const keyTypes = ast.indexSignatures.map((sig) =>
          visitAst(sig.parameter, visiting, depth + 1),
        );
        const valueTypes = ast.indexSignatures.map((sig) =>
          visitAst(sig.type, visiting, depth + 1),
        );
        result = mapType(simplifyUnion(keyTypes), simplifyUnion(valueTypes));
      } else {
        const fields: Record<string, ExprType> = {};
        const optional = new Set<string>();
        for (const prop of ast.propertySignatures) {
          if (typeof prop.name === "symbol") {
            continue;
          }
          const key = String(prop.name);
          const isOpt = SchemaAST.isOptional(prop.type);
          if (isOpt) {
            optional.add(key);
          }
          fields[key] = visitAst(prop.type, visiting, depth + 1, isOpt);
        }
        result = recordType(fields, optional.size > 0 ? optional : undefined);
      }
      break;
    }
    case "Declaration": {
      const repId = getDeclarationRepresentationId(ast);
      if (
        repId === "effect/schema/Date" ||
        repId === "effect/schema/DateTimeUtc" ||
        repId === "effect/schema/DateTimeZoned"
      ) {
        result = timestampType;
      } else if (repId === "effect/schema/Duration") {
        result = durationType;
      } else {
        const expected = getDeclarationExpected(ast);
        if (
          expected !== undefined &&
          (expected.includes("Date") || expected.includes("DateTime"))
        ) {
          result = timestampType;
        } else if (expected === "Duration") {
          result = durationType;
        } else {
          result = anyType;
        }
      }
      break;
    }
    case "Suspend":
      result = visitAst(ast.thunk(), visiting, depth + 1, stripUndefined);
      break;
    default:
      result = anyType;
      break;
  }

  visiting.delete(ast);
  return result;
};

/**
 * Convert an Effect v4 `Schema` into an `ExprType` representing its decoded shape.
 */
export const fromSchema = <S extends Schema.Top>(schema: S): ExprType =>
  visitAst(SchemaAST.toType(schema.ast), new Set<SchemaAST.AST>(), 0);

/**
 * Extract top-level struct fields from an Effect v4 `Schema` into a `TypeEnv`.
 * Optional top-level fields are represented as nullable (`T | null`).
 */
export const envFromSchema = <S extends Schema.Top>(schema: S): TypeEnv => {
  const exprType = fromSchema(schema);
  if (exprType._tag !== "Record") {
    return {};
  }

  const env: Record<string, ExprType> = {};
  for (const [key, fieldType] of Object.entries(exprType.fields)) {
    env[key] = exprType.optional?.has(key) ? simplifyUnion([fieldType, nullType]) : fieldType;
  }
  return env;
};
