export interface AnyType {
  readonly _tag: "Any";
}

export interface NullType {
  readonly _tag: "Null";
}

export interface BooleanType {
  readonly _tag: "Boolean";
}

export interface NumberType {
  readonly _tag: "Number";
}

export interface StringType {
  readonly _tag: "String";
}

export interface TimestampType {
  readonly _tag: "Timestamp";
}

export interface DurationType {
  readonly _tag: "Duration";
}

export interface ListType {
  readonly _tag: "List";
  readonly element: ExprType;
}

export interface MapType {
  readonly _tag: "Map";
  readonly key: ExprType;
  readonly value: ExprType;
}

export interface RecordType {
  readonly _tag: "Record";
  readonly fields: Readonly<Record<string, ExprType>>;
  readonly optional?: ReadonlySet<string> | undefined;
}

export interface UnionType {
  readonly _tag: "Union";
  readonly members: ReadonlyArray<ExprType>;
}

export interface LiteralType {
  readonly _tag: "Literal";
  readonly value: boolean | number | string | null;
}

export type ExprType =
  | AnyType
  | NullType
  | BooleanType
  | NumberType
  | StringType
  | TimestampType
  | DurationType
  | ListType
  | MapType
  | RecordType
  | UnionType
  | LiteralType;

export type TypeEnv = Readonly<Record<string, ExprType>>;

export const anyType: AnyType = { _tag: "Any" };
export const nullType: NullType = { _tag: "Null" };
export const booleanType: BooleanType = { _tag: "Boolean" };
export const numberType: NumberType = { _tag: "Number" };
export const stringType: StringType = { _tag: "String" };
export const timestampType: TimestampType = { _tag: "Timestamp" };
export const durationType: DurationType = { _tag: "Duration" };

export const listType = (element: ExprType): ListType => ({
  _tag: "List",
  element,
});

export const mapType = (key: ExprType, value: ExprType): MapType => ({
  _tag: "Map",
  key,
  value,
});

export const recordType = (
  fields: Readonly<Record<string, ExprType>>,
  optional?: ReadonlySet<string> | Iterable<string>,
): RecordType => ({
  _tag: "Record",
  fields,
  optional:
    optional === undefined ? undefined : optional instanceof Set ? optional : new Set(optional),
});

export const unionType = (members: ReadonlyArray<ExprType>): UnionType => ({
  _tag: "Union",
  members,
});

export const literalType = (value: boolean | number | string | null): LiteralType => ({
  _tag: "Literal",
  value,
});

export const Type = {
  any: anyType,
  null: nullType,
  boolean: booleanType,
  number: numberType,
  string: stringType,
  timestamp: timestampType,
  duration: durationType,
  list: listType,
  map: mapType,
  record: recordType,
  union: unionType,
  literal: literalType,
} as const;

export const formatType = (type: ExprType): string => {
  switch (type._tag) {
    case "Any":
      return "any";
    case "Null":
      return "null";
    case "Boolean":
      return "boolean";
    case "Number":
      return "number";
    case "String":
      return "string";
    case "Timestamp":
      return "timestamp";
    case "Duration":
      return "duration";
    case "List":
      return `list<${formatType(type.element)}>`;
    case "Map":
      return `map<${formatType(type.key)}, ${formatType(type.value)}>`;
    case "Record": {
      const entries = Object.entries(type.fields).map(([key, value]) => {
        const opt = type.optional?.has(key) ? "?" : "";
        return `${key}${opt}: ${formatType(value)}`;
      });
      return `{ ${entries.join(", ")} }`;
    }
    case "Union":
      return type.members.map(formatType).join(" | ");
    case "Literal":
      return typeof type.value === "string" ? JSON.stringify(type.value) : String(type.value);
  }
};
