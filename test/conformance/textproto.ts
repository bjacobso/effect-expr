/**
 * Zero-dependency parser for Google CEL `SimpleTestFile` `.textproto` fixtures.
 *
 * Supports the protobuf text format subset used by `cel-expr/cel-conformance`
 * (`tests/simple/testdata/*.textproto`), including:
 * - `#` line comments
 * - Message blocks `{ ... }` and `< ... >`
 * - Extension / Any type URL fields `[type.googleapis.com/...]`
 * - Single- and double-quoted strings with adjacent concatenation and
 *   C/protobuf escape sequences (octal, `\x`, `\u`, `\U`)
 * - Signed/unsigned 64-bit integers (as `bigint`), floats (`inf`, `nan`), booleans, enums
 */

export type TextProtoValue =
  | { readonly kind: "string"; readonly bytes: Uint8Array; readonly text: string }
  | { readonly kind: "number"; readonly raw: string }
  | { readonly kind: "ident"; readonly name: string }
  | { readonly kind: "message"; readonly fields: TextProtoMessage }
  | { readonly kind: "list"; readonly items: ReadonlyArray<TextProtoValue> };

export type TextProtoMessage = ReadonlyMap<string, ReadonlyArray<TextProtoValue>>;

export type CelProtoValue =
  | { readonly kind: "null" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "int64"; readonly value: bigint }
  | { readonly kind: "uint64"; readonly value: bigint }
  | { readonly kind: "double"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "bytes"; readonly value: Uint8Array }
  | { readonly kind: "enum"; readonly type: string; readonly value: bigint }
  | { readonly kind: "type"; readonly value: string }
  | { readonly kind: "timestamp"; readonly seconds: bigint; readonly nanos: number }
  | { readonly kind: "duration"; readonly seconds: bigint; readonly nanos: number }
  | { readonly kind: "object"; readonly typeUrl: string; readonly fields: TextProtoMessage }
  | { readonly kind: "list"; readonly values: ReadonlyArray<CelProtoValue> }
  | {
      readonly kind: "map";
      readonly entries: ReadonlyArray<{
        readonly key: CelProtoValue;
        readonly value: CelProtoValue;
      }>;
    };

export type SimpleTestBindingValue =
  | { readonly kind: "value"; readonly value: CelProtoValue }
  | { readonly kind: "error" }
  | { readonly kind: "unknown" };

export interface SimpleTestBinding {
  readonly key: string;
  readonly value: SimpleTestBindingValue;
}

export type SimpleTestMatcher =
  | { readonly kind: "value"; readonly value: CelProtoValue }
  | { readonly kind: "typed_result"; readonly result: CelProtoValue | undefined }
  | { readonly kind: "eval_error"; readonly messages: ReadonlyArray<string> }
  | { readonly kind: "any_eval_errors" }
  | { readonly kind: "unknown" }
  | { readonly kind: "any_unknowns" };

export interface SimpleTest {
  readonly name: string;
  readonly description: string;
  readonly expr: string;
  readonly disableMacros: boolean;
  readonly disableCheck: boolean;
  readonly checkOnly: boolean;
  readonly container: string | undefined;
  readonly locale: string | undefined;
  readonly hasTypeEnv: boolean;
  readonly bindings: ReadonlyArray<SimpleTestBinding>;
  readonly matcher: SimpleTestMatcher;
}

export interface SimpleTestSection {
  readonly name: string;
  readonly description: string;
  readonly tests: ReadonlyArray<SimpleTest>;
}

export interface SimpleTestFile {
  readonly name: string;
  readonly description: string;
  readonly sections: ReadonlyArray<SimpleTestSection>;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

class TextProtoParser {
  private readonly input: string;
  private pos = 0;

  constructor(input: string) {
    this.input = input;
  }

  parseMessage(terminator?: string): TextProtoMessage {
    const fields = new Map<string, Array<TextProtoValue>>();
    this.skipWhitespaceAndComments();

    while (this.pos < this.input.length) {
      if (terminator !== undefined && this.input[this.pos] === terminator) {
        this.pos++;
        return fields;
      }

      const fieldName = this.parseFieldName();
      this.skipWhitespaceAndComments();

      let value: TextProtoValue;
      const ch = this.input[this.pos];
      if (ch === ":") {
        this.pos++;
        this.skipWhitespaceAndComments();
        value = this.parseValue();
      } else if (ch === "{" || ch === "<") {
        value = this.parseValue();
      } else {
        throw this.error(`Expected ':' or '{' after field '${fieldName}'`);
      }

      const existing = fields.get(fieldName);
      if (existing !== undefined) {
        existing.push(value);
      } else {
        fields.set(fieldName, [value]);
      }

      this.skipWhitespaceAndComments();
      if (this.input[this.pos] === "," || this.input[this.pos] === ";") {
        this.pos++;
        this.skipWhitespaceAndComments();
      }
    }

    if (terminator !== undefined) {
      throw this.error(`Unexpected EOF, expected '${terminator}'`);
    }
    return fields;
  }

  private parseFieldName(): string {
    const ch = this.input[this.pos];
    if (ch === "[") {
      const start = this.pos;
      this.pos++;
      while (this.pos < this.input.length && this.input[this.pos] !== "]") {
        this.pos++;
      }
      if (this.input[this.pos] !== "]") {
        throw this.error("Unterminated bracketed field name");
      }
      this.pos++;
      return this.input.slice(start, this.pos);
    }

    const start = this.pos;
    while (this.pos < this.input.length && isIdentChar(this.input[this.pos]!)) {
      this.pos++;
    }
    if (this.pos === start) {
      throw this.error(`Expected field name, got '${this.input[this.pos] ?? "EOF"}'`);
    }
    return this.input.slice(start, this.pos);
  }

  private parseValue(): TextProtoValue {
    const ch = this.input[this.pos];
    if (ch === undefined) {
      throw this.error("Unexpected EOF while parsing value");
    }

    if (ch === "{") {
      this.pos++;
      return { kind: "message", fields: this.parseMessage("}") };
    }
    if (ch === "<") {
      this.pos++;
      return { kind: "message", fields: this.parseMessage(">") };
    }
    if (ch === "[") {
      return this.parseList();
    }
    if (ch === '"' || ch === "'") {
      return this.parseString();
    }
    if (ch === "-" || ch === "+" || ch === "." || isDigit(ch)) {
      return this.parseNumberOrSignedIdent();
    }
    if (isIdentStart(ch)) {
      return { kind: "ident", name: this.parseIdent() };
    }

    throw this.error(`Unexpected character '${ch}' while parsing value`);
  }

  private parseList(): TextProtoValue {
    this.pos++; // skip '['
    const items: Array<TextProtoValue> = [];
    this.skipWhitespaceAndComments();

    while (this.pos < this.input.length && this.input[this.pos] !== "]") {
      items.push(this.parseValue());
      this.skipWhitespaceAndComments();
      if (this.input[this.pos] === ",") {
        this.pos++;
        this.skipWhitespaceAndComments();
      } else if (this.input[this.pos] !== "]") {
        throw this.error(`Expected ',' or ']' in list`);
      }
    }

    if (this.input[this.pos] !== "]") {
      throw this.error("Unterminated list");
    }
    this.pos++;
    return { kind: "list", items };
  }

  private parseString(): TextProtoValue {
    const byteChunks: Array<number> = [];

    while (this.pos < this.input.length) {
      const quote = this.input[this.pos];
      if (quote !== '"' && quote !== "'") {
        break;
      }
      this.pos++;

      while (this.pos < this.input.length && this.input[this.pos] !== quote) {
        const ch = this.input[this.pos]!;
        if (ch === "\\") {
          this.pos++;
          this.parseEscape(byteChunks);
        } else {
          const codePoint = this.input.codePointAt(this.pos)!;
          const charStr = String.fromCodePoint(codePoint);
          for (const b of utf8Encoder.encode(charStr)) {
            byteChunks.push(b);
          }
          this.pos += charStr.length;
        }
      }

      if (this.input[this.pos] !== quote) {
        throw this.error("Unterminated string literal");
      }
      this.pos++;

      // Protobuf text format allows adjacent string literals to concatenate
      this.skipWhitespaceAndComments();
    }

    const bytes = new Uint8Array(byteChunks);
    return { kind: "string", bytes, text: utf8Decoder.decode(bytes) };
  }

  private parseEscape(out: Array<number>): void {
    const ch = this.input[this.pos];
    if (ch === undefined) {
      throw this.error("Unexpected EOF in escape sequence");
    }

    switch (ch) {
      case "a":
        this.pos++;
        out.push(0x07);
        return;
      case "b":
        this.pos++;
        out.push(0x08);
        return;
      case "f":
        this.pos++;
        out.push(0x0c);
        return;
      case "n":
        this.pos++;
        out.push(0x0a);
        return;
      case "r":
        this.pos++;
        out.push(0x0d);
        return;
      case "t":
        this.pos++;
        out.push(0x09);
        return;
      case "v":
        this.pos++;
        out.push(0x0b);
        return;
      case "?":
        this.pos++;
        out.push(0x3f);
        return;
      case "\\":
        this.pos++;
        out.push(0x5c);
        return;
      case '"':
        this.pos++;
        out.push(0x22);
        return;
      case "'":
        this.pos++;
        out.push(0x27);
        return;
      case "x":
      case "X": {
        this.pos++;
        let hex = "";
        while (
          hex.length < 2 &&
          this.pos < this.input.length &&
          isHexDigit(this.input[this.pos]!)
        ) {
          hex += this.input[this.pos]!;
          this.pos++;
        }
        if (hex.length === 0) {
          throw this.error("Invalid \\x escape sequence");
        }
        out.push(Number.parseInt(hex, 16));
        return;
      }
      case "u": {
        this.pos++;
        const hex = this.input.slice(this.pos, this.pos + 4);
        if (hex.length !== 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw this.error(`Invalid \\u escape sequence: ${hex}`);
        }
        this.pos += 4;
        const cp = Number.parseInt(hex, 16);
        for (const b of utf8Encoder.encode(String.fromCodePoint(cp))) {
          out.push(b);
        }
        return;
      }
      case "U": {
        this.pos++;
        const hex = this.input.slice(this.pos, this.pos + 8);
        if (hex.length !== 8 || !/^[0-9a-fA-F]{8}$/.test(hex)) {
          throw this.error(`Invalid \\U escape sequence: ${hex}`);
        }
        this.pos += 8;
        const cp = Number.parseInt(hex, 16);
        for (const b of utf8Encoder.encode(String.fromCodePoint(cp))) {
          out.push(b);
        }
        return;
      }
      default: {
        if (ch >= "0" && ch <= "7") {
          let oct = "";
          while (
            oct.length < 3 &&
            this.pos < this.input.length &&
            this.input[this.pos]! >= "0" &&
            this.input[this.pos]! <= "7"
          ) {
            oct += this.input[this.pos]!;
            this.pos++;
          }
          out.push(Number.parseInt(oct, 8) & 0xff);
          return;
        }
        throw this.error(`Unknown escape sequence '\\${ch}'`);
      }
    }
  }

  private parseNumberOrSignedIdent(): TextProtoValue {
    const start = this.pos;
    if (this.input[this.pos] === "-" || this.input[this.pos] === "+") {
      this.pos++;
      this.skipWhitespaceAndComments();
      // Handle -inf, -infinity, -nan
      if (this.pos < this.input.length && isIdentStart(this.input[this.pos]!)) {
        const ident = this.parseIdent();
        return { kind: "number", raw: `${this.input[start]!}${ident}` };
      }
    }

    if (
      this.input[this.pos] === "0" &&
      (this.input[this.pos + 1] === "x" || this.input[this.pos + 1] === "X")
    ) {
      this.pos += 2;
      while (this.pos < this.input.length && isHexDigit(this.input[this.pos]!)) {
        this.pos++;
      }
      return { kind: "number", raw: this.input.slice(start, this.pos) };
    }

    while (this.pos < this.input.length && isDigit(this.input[this.pos]!)) {
      this.pos++;
    }
    if (this.input[this.pos] === ".") {
      this.pos++;
      while (this.pos < this.input.length && isDigit(this.input[this.pos]!)) {
        this.pos++;
      }
    }
    if (this.input[this.pos] === "e" || this.input[this.pos] === "E") {
      this.pos++;
      if (this.input[this.pos] === "+" || this.input[this.pos] === "-") {
        this.pos++;
      }
      while (this.pos < this.input.length && isDigit(this.input[this.pos]!)) {
        this.pos++;
      }
    }
    if (this.input[this.pos] === "f" || this.input[this.pos] === "F") {
      this.pos++;
    }

    return { kind: "number", raw: this.input.slice(start, this.pos) };
  }

  private parseIdent(): string {
    const start = this.pos;
    while (this.pos < this.input.length && isIdentChar(this.input[this.pos]!)) {
      this.pos++;
    }
    return this.input.slice(start, this.pos);
  }

  private skipWhitespaceAndComments(): void {
    while (this.pos < this.input.length) {
      const ch = this.input[this.pos]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        this.pos++;
      } else if (ch === "#") {
        while (this.pos < this.input.length && this.input[this.pos] !== "\n") {
          this.pos++;
        }
      } else {
        break;
      }
    }
  }

  private error(message: string): Error {
    const prefix = this.input.slice(0, this.pos);
    const lines = prefix.split("\n");
    const line = lines.length;
    const col = (lines[lines.length - 1]?.length ?? 0) + 1;
    return new Error(`TextProto parse error at ${line}:${col}: ${message}`);
  }
}

const isDigit = (ch: string): boolean => ch >= "0" && ch <= "9";
const isHexDigit = (ch: string): boolean =>
  isDigit(ch) || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
const isIdentStart = (ch: string): boolean =>
  (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
const isIdentChar = (ch: string): boolean => isIdentStart(ch) || isDigit(ch);

export const parseTextProto = (source: string): TextProtoMessage => {
  const parser = new TextProtoParser(source);
  return parser.parseMessage();
};

const getSingle = (msg: TextProtoMessage, key: string): TextProtoValue | undefined => {
  const vals = msg.get(key);
  return vals !== undefined && vals.length > 0 ? vals[vals.length - 1] : undefined;
};

const getString = (msg: TextProtoMessage, key: string): string | undefined => {
  const v = getSingle(msg, key);
  if (v === undefined) {
    return undefined;
  }
  if (v.kind !== "string") {
    throw new Error(`Expected string for field '${key}', got ${v.kind}`);
  }
  return v.text;
};

const getBool = (msg: TextProtoMessage, key: string): boolean => {
  const v = getSingle(msg, key);
  if (v === undefined) {
    return false;
  }
  if (v.kind === "ident") {
    return v.name === "true" || v.name === "True" || v.name === "t";
  }
  if (v.kind === "number") {
    return v.raw !== "0";
  }
  throw new Error(`Expected bool for field '${key}', got ${v.kind}`);
};

const parseBigIntValue = (v: TextProtoValue): bigint => {
  if (v.kind !== "number") {
    throw new Error(`Expected integer number, got ${v.kind}`);
  }
  const raw = v.raw.trim();
  if (raw.startsWith("-0x") || raw.startsWith("-0X")) {
    return -BigInt(raw.slice(1));
  }
  if (raw.startsWith("+")) {
    return BigInt(raw.slice(1));
  }
  return BigInt(raw);
};

const parseDoubleValue = (v: TextProtoValue): number => {
  if (v.kind === "ident") {
    const lower = v.name.toLowerCase();
    if (lower === "inf" || lower === "infinity") {
      return Number.POSITIVE_INFINITY;
    }
    if (lower === "nan") {
      return Number.NaN;
    }
    throw new Error(`Unexpected identifier for double_value: ${v.name}`);
  }
  if (v.kind !== "number") {
    throw new Error(`Expected number for double_value, got ${v.kind}`);
  }
  const lower = v.raw.toLowerCase();
  if (lower === "inf" || lower === "+inf" || lower === "infinity" || lower === "+infinity") {
    return Number.POSITIVE_INFINITY;
  }
  if (lower === "-inf" || lower === "-infinity") {
    return Number.NEGATIVE_INFINITY;
  }
  if (lower === "nan" || lower === "-nan" || lower === "+nan") {
    return Number.NaN;
  }
  const cleaned = lower.replace(/f$/, "");
  return Number(cleaned);
};

const parseCelProtoValue = (msg: TextProtoMessage): CelProtoValue => {
  if (msg.has("null_value")) {
    return { kind: "null" };
  }
  const boolVal = getSingle(msg, "bool_value");
  if (boolVal !== undefined) {
    return { kind: "bool", value: getBool(msg, "bool_value") };
  }
  const int64Val = getSingle(msg, "int64_value");
  if (int64Val !== undefined) {
    return { kind: "int64", value: parseBigIntValue(int64Val) };
  }
  const uint64Val = getSingle(msg, "uint64_value");
  if (uint64Val !== undefined) {
    return { kind: "uint64", value: parseBigIntValue(uint64Val) };
  }
  const doubleVal = getSingle(msg, "double_value");
  if (doubleVal !== undefined) {
    return { kind: "double", value: parseDoubleValue(doubleVal) };
  }
  const stringVal = getSingle(msg, "string_value");
  if (stringVal !== undefined) {
    if (stringVal.kind !== "string") {
      throw new Error(`Expected string for string_value, got ${stringVal.kind}`);
    }
    return { kind: "string", value: stringVal.text };
  }
  const bytesVal = getSingle(msg, "bytes_value");
  if (bytesVal !== undefined) {
    if (bytesVal.kind !== "string") {
      throw new Error(`Expected string for bytes_value, got ${bytesVal.kind}`);
    }
    return { kind: "bytes", value: bytesVal.bytes };
  }
  const enumVal = getSingle(msg, "enum_value");
  if (enumVal !== undefined && enumVal.kind === "message") {
    const typeName = getString(enumVal.fields, "type") ?? "";
    const val = getSingle(enumVal.fields, "value");
    return {
      kind: "enum",
      type: typeName,
      value: val !== undefined ? parseBigIntValue(val) : 0n,
    };
  }
  const typeVal = getSingle(msg, "type_value");
  if (typeVal !== undefined) {
    if (typeVal.kind !== "string") {
      throw new Error(`Expected string for type_value, got ${typeVal.kind}`);
    }
    return { kind: "type", value: typeVal.text };
  }
  const objVal = getSingle(msg, "object_value");
  if (objVal !== undefined && objVal.kind === "message") {
    return parseObjectValue(objVal.fields);
  }
  const listVal = getSingle(msg, "list_value");
  if (listVal !== undefined && listVal.kind === "message") {
    const values = (listVal.fields.get("values") ?? []).flatMap((item) => {
      if (item.kind === "message") {
        return [parseCelProtoValue(item.fields)];
      }
      if (item.kind === "list") {
        return item.items.map((el) => {
          if (el.kind !== "message") {
            throw new Error(`Expected message in list_value.values, got ${el.kind}`);
          }
          return parseCelProtoValue(el.fields);
        });
      }
      throw new Error(`Unexpected list_value.values item kind: ${item.kind}`);
    });
    return { kind: "list", values };
  }
  const mapVal = getSingle(msg, "map_value");
  if (mapVal !== undefined && mapVal.kind === "message") {
    const entries = (mapVal.fields.get("entries") ?? []).flatMap((item) => {
      const entryMsgs =
        item.kind === "message"
          ? [item.fields]
          : item.kind === "list"
            ? item.items.map((el) => {
                if (el.kind !== "message") {
                  throw new Error(`Expected message in map_value.entries, got ${el.kind}`);
                }
                return el.fields;
              })
            : [];
      return entryMsgs.map((entry) => {
        const k = getSingle(entry, "key");
        const v = getSingle(entry, "value");
        if (k === undefined || k.kind !== "message" || v === undefined || v.kind !== "message") {
          throw new Error("Invalid map_value entry: missing key or value message");
        }
        return {
          key: parseCelProtoValue(k.fields),
          value: parseCelProtoValue(v.fields),
        };
      });
    });
    return { kind: "map", entries };
  }

  throw new Error(`Unsupported cel.expr.Value fields: [${[...msg.keys()].join(", ")}]`);
};

const parseObjectValue = (fields: TextProtoMessage): CelProtoValue => {
  // protobuf Any in textproto can be:
  //   [type.googleapis.com/google.protobuf.Timestamp] { seconds: ... nanos: ... }
  // or:
  //   type_url: "type.googleapis.com/..." value: "..."
  for (const [key, vals] of fields.entries()) {
    if (key.startsWith("[") && key.endsWith("]")) {
      const typeUrl = key.slice(1, -1);
      const inner = vals[vals.length - 1];
      const innerFields: TextProtoMessage =
        inner !== undefined && inner.kind === "message" ? inner.fields : new Map();

      if (typeUrl === "type.googleapis.com/google.protobuf.Timestamp") {
        const secVal = getSingle(innerFields, "seconds");
        const nanosVal = getSingle(innerFields, "nanos");
        return {
          kind: "timestamp",
          seconds: secVal !== undefined ? parseBigIntValue(secVal) : 0n,
          nanos: nanosVal !== undefined ? Number(parseBigIntValue(nanosVal)) : 0,
        };
      }
      if (typeUrl === "type.googleapis.com/google.protobuf.Duration") {
        const secVal = getSingle(innerFields, "seconds");
        const nanosVal = getSingle(innerFields, "nanos");
        return {
          kind: "duration",
          seconds: secVal !== undefined ? parseBigIntValue(secVal) : 0n,
          nanos: nanosVal !== undefined ? Number(parseBigIntValue(nanosVal)) : 0,
        };
      }
      return { kind: "object", typeUrl, fields: innerFields };
    }
  }

  const typeUrl = getString(fields, "type_url") ?? "";
  return { kind: "object", typeUrl, fields };
};

const parseBinding = (msg: TextProtoMessage): SimpleTestBinding => {
  const key = getString(msg, "key");
  if (key === undefined) {
    throw new Error("Binding missing key");
  }
  const valField = getSingle(msg, "value");
  if (valField === undefined || valField.kind !== "message") {
    throw new Error(`Binding '${key}' missing value message`);
  }
  const exprValue = valField.fields;
  if (exprValue.has("error")) {
    return { key, value: { kind: "error" } };
  }
  if (exprValue.has("unknown")) {
    return { key, value: { kind: "unknown" } };
  }
  const innerValue = getSingle(exprValue, "value");
  if (innerValue === undefined || innerValue.kind !== "message") {
    throw new Error(`Binding '${key}' ExprValue missing value/error/unknown`);
  }
  return { key, value: { kind: "value", value: parseCelProtoValue(innerValue.fields) } };
};

const parseErrorMessages = (errorSetMsg: TextProtoMessage): ReadonlyArray<string> => {
  const messages: Array<string> = [];
  for (const err of errorSetMsg.get("errors") ?? []) {
    if (err.kind === "message") {
      const m = getString(err.fields, "message");
      if (m !== undefined) {
        messages.push(m);
      }
    }
  }
  return messages;
};

const parseTest = (msg: TextProtoMessage): SimpleTest => {
  const name = getString(msg, "name") ?? "";
  const description = getString(msg, "description") ?? "";
  const expr = getString(msg, "expr") ?? "";
  const disableMacros = getBool(msg, "disable_macros");
  const disableCheck = getBool(msg, "disable_check");
  const checkOnly = getBool(msg, "check_only");
  const container = getString(msg, "container");
  const locale = getString(msg, "locale");
  const hasTypeEnv = msg.has("type_env");

  const bindings: Array<SimpleTestBinding> = [];
  for (const b of msg.get("bindings") ?? []) {
    if (b.kind === "message") {
      bindings.push(parseBinding(b.fields));
    }
  }

  let matcher: SimpleTestMatcher;
  const valueField = getSingle(msg, "value");
  const typedResultField = getSingle(msg, "typed_result");
  const evalErrorField = getSingle(msg, "eval_error");

  if (valueField !== undefined && valueField.kind === "message") {
    matcher = { kind: "value", value: parseCelProtoValue(valueField.fields) };
  } else if (typedResultField !== undefined && typedResultField.kind === "message") {
    const resField = getSingle(typedResultField.fields, "result");
    matcher = {
      kind: "typed_result",
      result:
        resField !== undefined && resField.kind === "message"
          ? parseCelProtoValue(resField.fields)
          : undefined,
    };
  } else if (evalErrorField !== undefined && evalErrorField.kind === "message") {
    matcher = { kind: "eval_error", messages: parseErrorMessages(evalErrorField.fields) };
  } else if (msg.has("any_eval_errors")) {
    matcher = { kind: "any_eval_errors" };
  } else if (msg.has("unknown")) {
    matcher = { kind: "unknown" };
  } else if (msg.has("any_unknowns")) {
    matcher = { kind: "any_unknowns" };
  } else {
    // Per simple.proto: "An unspecified result defaults to a matcher for the true boolean value."
    matcher = { kind: "value", value: { kind: "bool", value: true } };
  }

  return {
    name,
    description,
    expr,
    disableMacros,
    disableCheck,
    checkOnly,
    container,
    locale,
    hasTypeEnv,
    bindings,
    matcher,
  };
};

export const parseSimpleTestFile = (source: string): SimpleTestFile => {
  const root = parseTextProto(source);
  const name = getString(root, "name") ?? "";
  const description = getString(root, "description") ?? "";
  const sections: Array<SimpleTestSection> = [];

  for (const secVal of root.get("section") ?? []) {
    if (secVal.kind !== "message") {
      continue;
    }
    const secName = getString(secVal.fields, "name") ?? "";
    const secDesc = getString(secVal.fields, "description") ?? "";
    const tests: Array<SimpleTest> = [];
    for (const testVal of secVal.fields.get("test") ?? []) {
      if (testVal.kind === "message") {
        tests.push(parseTest(testVal.fields));
      }
    }
    sections.push({ name: secName, description: secDesc, tests });
  }

  return { name, description, sections };
};
