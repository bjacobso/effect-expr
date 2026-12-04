import type { SourceSpan } from "./Diagnostic.js";

export type Dialect = "cel" | "expr";

export type UnaryOp = "!" | "-" | "+";

export type BinaryOp =
  | "||"
  | "&&"
  | "??"
  | "=="
  | "!="
  | "<"
  | "<="
  | ">"
  | ">="
  | "in"
  | "not in"
  | "contains"
  | "startsWith"
  | "endsWith"
  | "matches"
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "**"
  | "..";

export type MacroName =
  | "all"
  | "exists"
  | "exists_one"
  | "none"
  | "filter"
  | "map"
  | "count"
  | "sum"
  | "find"
  | "has";

export interface NullLiteral {
  readonly _tag: "NullLiteral";
  readonly span: SourceSpan;
}

export interface BooleanLiteral {
  readonly _tag: "BooleanLiteral";
  readonly value: boolean;
  readonly span: SourceSpan;
}

export interface NumberLiteral {
  readonly _tag: "NumberLiteral";
  readonly value: number;
  readonly isFloat?: boolean | undefined;
  readonly span: SourceSpan;
}

export interface StringLiteral {
  readonly _tag: "StringLiteral";
  readonly value: string;
  readonly span: SourceSpan;
}

export interface Identifier {
  readonly _tag: "Identifier";
  readonly name: string;
  readonly span: SourceSpan;
}

export interface Self {
  readonly _tag: "Self";
  readonly span: SourceSpan;
}

export interface Unary {
  readonly _tag: "Unary";
  readonly op: UnaryOp;
  readonly operand: Expr;
  readonly span: SourceSpan;
}

export interface Binary {
  readonly _tag: "Binary";
  readonly op: BinaryOp;
  readonly left: Expr;
  readonly right: Expr;
  readonly span: SourceSpan;
}

export interface Conditional {
  readonly _tag: "Conditional";
  readonly test: Expr;
  readonly consequent: Expr;
  readonly alternate: Expr;
  readonly span: SourceSpan;
}

export interface Member {
  readonly _tag: "Member";
  readonly object: Expr;
  readonly property: string;
  readonly optional: boolean;
  readonly span: SourceSpan;
}

export interface Index {
  readonly _tag: "Index";
  readonly object: Expr;
  readonly index: Expr;
  readonly optional: boolean;
  readonly span: SourceSpan;
}

export interface Slice {
  readonly _tag: "Slice";
  readonly object: Expr;
  readonly start?: Expr | undefined;
  readonly end?: Expr | undefined;
  readonly span: SourceSpan;
}

export interface Call {
  readonly _tag: "Call";
  readonly callee: string;
  readonly receiver?: Expr | undefined;
  readonly args: ReadonlyArray<Expr>;
  readonly span: SourceSpan;
}

export interface List {
  readonly _tag: "List";
  readonly elements: ReadonlyArray<Expr>;
  readonly span: SourceSpan;
}

export interface MapEntry {
  readonly key: Expr;
  readonly value: Expr;
}

export interface MapExpr {
  readonly _tag: "Map";
  readonly entries: ReadonlyArray<MapEntry>;
  readonly span: SourceSpan;
}

export interface Macro {
  readonly _tag: "Macro";
  readonly name: MacroName;
  readonly target: Expr;
  readonly variable?: string | undefined;
  readonly predicate: Expr;
  readonly transform?: Expr | undefined;
  readonly span: SourceSpan;
}

export interface Pipe {
  readonly _tag: "Pipe";
  readonly left: Expr;
  readonly right: Expr;
  readonly span: SourceSpan;
}

export type Expr =
  | NullLiteral
  | BooleanLiteral
  | NumberLiteral
  | StringLiteral
  | Identifier
  | Self
  | Unary
  | Binary
  | Conditional
  | Member
  | Index
  | Slice
  | Call
  | List
  | MapExpr
  | Macro
  | Pipe;
