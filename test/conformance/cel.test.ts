import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { evaluate, Value } from "../../src/index.js";
import type { ExprRecord, ExprValue } from "../../src/Value.js";
import {
  type CelProtoValue,
  parseSimpleTestFile,
  type SimpleTest,
  type SimpleTestFile,
} from "./textproto.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TESTDATA_DIR = join(__dirname, "testdata", "cel");

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

// JS Date supports +/- 8,640,000,000,000,000 ms (~year -271821 to +275760),
// whereas CEL Timestamp supports 0001-01-01T00:00:00Z to 9999-12-31T23:59:59.999999999Z.
// Both fit in JS Date's millisecond range, EXCEPT nanosecond sub-millisecond precision.

type SkipCategory =
  | "protobuf-message"
  | "bytes-type"
  | "uint64-type"
  | "type-value"
  | "enum-type"
  | "non-string-map-key"
  | "container-namespace"
  | "unknown-or-error-binding"
  | "check-only"
  | "disable-macros"
  | "int64-beyond-js-safe-integer"
  | "nanosecond-precision";

interface SkipInfo {
  readonly category: SkipCategory;
  readonly reason: string;
}

const inspectProtoValue = (val: CelProtoValue): SkipInfo | undefined => {
  switch (val.kind) {
    case "null":
    case "bool":
    case "double":
    case "string":
      return undefined;
    case "int64":
      if (val.value > MAX_SAFE_BIGINT || val.value < MIN_SAFE_BIGINT) {
        return {
          category: "int64-beyond-js-safe-integer",
          reason: `int64 value ${val.value.toString()} exceeds JS Number.MAX_SAFE_INTEGER`,
        };
      }
      return undefined;
    case "uint64":
      return {
        category: "uint64-type",
        reason: "CEL uint64 is an intentional non-goal (JS single number type)",
      };
    case "bytes":
      return {
        category: "bytes-type",
        reason: "CEL bytes type is an intentional non-goal",
      };
    case "type":
      return {
        category: "type-value",
        reason: "CEL first-class type values are an intentional non-goal",
      };
    case "enum":
      return {
        category: "enum-type",
        reason: "Protobuf enum values are an intentional non-goal",
      };
    case "object":
      return {
        category: "protobuf-message",
        reason: `Protobuf object value (${val.typeUrl}) is an intentional non-goal`,
      };
    case "timestamp":
      if (val.nanos % 1_000_000 !== 0) {
        return {
          category: "nanosecond-precision",
          reason: `Sub-millisecond timestamp nanos (${val.nanos}) cannot be represented in JS Date`,
        };
      }
      return undefined;
    case "duration":
      if (val.nanos % 1_000_000 !== 0) {
        return {
          category: "nanosecond-precision",
          reason: `Sub-millisecond duration nanos (${val.nanos}) loses precision in millisecond DurationValue`,
        };
      }
      return undefined;
    case "list":
      for (const item of val.values) {
        const skip = inspectProtoValue(item);
        if (skip !== undefined) {
          return skip;
        }
      }
      return undefined;
    case "map":
      for (const entry of val.entries) {
        if (entry.key.kind !== "string") {
          return {
            category: "non-string-map-key",
            reason: `Map key of kind '${entry.key.kind}' is an intentional non-goal (JS string-keyed records)`,
          };
        }
        const valSkip = inspectProtoValue(entry.value);
        if (valSkip !== undefined) {
          return valSkip;
        }
      }
      return undefined;
  }
};

// Regexes for expressions that explicitly exercise intentional non-goals
// even when the expected result is a bool or eval_error.
const BYTES_EXPR_RE = /(?:^|[^a-zA-Z0-9_])(?:b|B|rB|rb|Br|br)["']|\bbytes\s*\(/;
const UINT_LITERAL_RE = /(?:^|[^a-zA-Z0-9_])(?:0[xX][0-9a-fA-F]+|\d+)[uU]\b|\buint\s*\(/;
const PROTO_MSG_EXPR_RE = /\b(?:google\.protobuf\.|cel\.expr\.|TestAllTypes|NestedTestAllTypes)/;
const TYPE_FN_EXPR_RE = /\btype\s*\(/;
const NON_STRING_MAP_LITERAL_RE = /\{(?:[^}]*,)?\s*(?:-?\d+|true|false|null)\s*:/;
const INT64_OUT_OF_SAFE_RE = /\b\d{16,}\b|0[xX][0-9a-fA-F]{14,}\b/;
const NANOSECOND_EXPR_RE = /\d+(?:ns|us|µs|μs)\b|\.\d{4,}Z/;

const getSkipReason = (
  suiteName: string,
  sectionName: string,
  test: SimpleTest,
): SkipInfo | undefined => {
  if (test.checkOnly) {
    return { category: "check-only", reason: "check_only test (no evaluation phase)" };
  }
  if (test.disableMacros) {
    return {
      category: "disable-macros",
      reason: "disable_macros parser option is not exposed",
    };
  }
  if (test.container !== undefined && test.container.length > 0) {
    return {
      category: "container-namespace",
      reason: `Container namespace resolution ('${test.container}') is an intentional non-goal`,
    };
  }
  if (test.matcher.kind === "unknown" || test.matcher.kind === "any_unknowns") {
    return {
      category: "unknown-or-error-binding",
      reason: "CEL unknown set evaluation is an intentional non-goal",
    };
  }

  // Inspect bindings
  for (const binding of test.bindings) {
    if (binding.value.kind !== "value") {
      return {
        category: "unknown-or-error-binding",
        reason: `Binding '${binding.key}' has non-value kind '${binding.value.kind}'`,
      };
    }
    const skip = inspectProtoValue(binding.value.value);
    if (skip !== undefined) {
      return skip;
    }
  }

  // Inspect expected value
  if (test.matcher.kind === "value") {
    const skip = inspectProtoValue(test.matcher.value);
    if (skip !== undefined) {
      return skip;
    }
  } else if (test.matcher.kind === "typed_result" && test.matcher.result !== undefined) {
    const skip = inspectProtoValue(test.matcher.result);
    if (skip !== undefined) {
      return skip;
    }
  }

  // Entire `dynamic` suite tests protobuf wrapper/Any/Struct/Value messages
  if (suiteName === "dynamic") {
    return {
      category: "protobuf-message",
      reason: "Suite 'dynamic' tests protobuf wrapper/Any/Struct/Value interop",
    };
  }

  // Inspect expression for intentional non-goal features
  if (PROTO_MSG_EXPR_RE.test(test.expr)) {
    return {
      category: "protobuf-message",
      reason: "Expression references protobuf message types",
    };
  }
  if (BYTES_EXPR_RE.test(test.expr)) {
    return {
      category: "bytes-type",
      reason: "Expression uses CEL bytes literal or bytes() conversion",
    };
  }
  if (UINT_LITERAL_RE.test(test.expr)) {
    return {
      category: "uint64-type",
      reason: "Expression uses CEL uint literal or uint() conversion",
    };
  }
  if (TYPE_FN_EXPR_RE.test(test.expr)) {
    return {
      category: "type-value",
      reason: "Expression uses CEL type() first-class type values",
    };
  }
  if (NON_STRING_MAP_LITERAL_RE.test(test.expr)) {
    return {
      category: "non-string-map-key",
      reason: "Expression uses non-string map literal keys",
    };
  }
  if (INT64_OUT_OF_SAFE_RE.test(test.expr)) {
    return {
      category: "int64-beyond-js-safe-integer",
      reason: "Expression uses 64-bit integer literal exceeding JS Number.MAX_SAFE_INTEGER",
    };
  }
  if (NANOSECOND_EXPR_RE.test(test.expr)) {
    return {
      category: "nanosecond-precision",
      reason:
        "Expression requires sub-millisecond precision beyond JS Date / millisecond DurationValue",
    };
  }
  if (
    suiteName === "integer_math" &&
    (sectionName.includes("uint") ||
      test.name.includes("overflow") ||
      test.name.includes("min_int"))
  ) {
    return {
      category: sectionName.includes("uint") ? "uint64-type" : "int64-beyond-js-safe-integer",
      reason: `64-bit integer boundary/uint test (${sectionName}/${test.name})`,
    };
  }

  return undefined;
};

const protoValueToExprValue = (val: CelProtoValue): ExprValue => {
  switch (val.kind) {
    case "null":
      return null;
    case "bool":
      return val.value;
    case "int64":
      return Number(val.value);
    case "double":
      return val.value;
    case "string":
      return val.value;
    case "timestamp": {
      const ms = Number(val.seconds) * 1000 + Math.trunc(val.nanos / 1_000_000);
      return new Date(ms);
    }
    case "duration": {
      const millis = Number(val.seconds) * 1000 + val.nanos / 1_000_000;
      return { _tag: "Duration", millis };
    }
    case "list":
      return val.values.map(protoValueToExprValue);
    case "map": {
      const rec: Record<string, ExprValue> = {};
      for (const entry of val.entries) {
        if (entry.key.kind !== "string") {
          throw new Error(`Unexpected non-string map key: ${entry.key.kind}`);
        }
        rec[entry.key.value] = protoValueToExprValue(entry.value);
      }
      return rec as ExprRecord;
    }
    default:
      throw new Error(`Unsupported CelProtoValue kind for evaluation: ${val.kind}`);
  }
};

const celDeepEqual = (actual: ExprValue, expected: ExprValue): boolean => {
  if (typeof actual === "number" && typeof expected === "number") {
    if (Number.isNaN(actual) && Number.isNaN(expected)) {
      return true;
    }
    return actual === expected;
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) {
      return false;
    }
    for (let i = 0; i < actual.length; i++) {
      if (!celDeepEqual(actual[i]!, expected[i]!)) {
        return false;
      }
    }
    return true;
  }
  if (Value.isExprRecord(actual) && Value.isExprRecord(expected)) {
    const keysA = Object.keys(actual);
    const keysB = Object.keys(expected);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.hasOwn(expected, key)) {
        return false;
      }
      if (!celDeepEqual(actual[key]!, expected[key]!)) {
        return false;
      }
    }
    return true;
  }
  return Value.deepEqual(actual, expected);
};

const formatValue = (v: ExprValue): string => {
  if (typeof v === "number") {
    return Object.is(v, -0) ? "-0" : String(v);
  }
  if (v instanceof Date) {
    return `Timestamp(${v.toISOString()})`;
  }
  if (Value.isDuration(v)) {
    return `Duration(${String(v.millis)}ms)`;
  }
  return JSON.stringify(v);
};

const loadSuites = (): ReadonlyArray<SimpleTestFile> => {
  const files = readdirSync(TESTDATA_DIR)
    .filter((f) => f.endsWith(".textproto"))
    .sort();
  return files.map((file) => {
    const raw = readFileSync(join(TESTDATA_DIR, file), "utf8");
    return parseSimpleTestFile(raw);
  });
};

const suites = loadSuites();

describe("CEL Conformance Suite (cel-expr/cel-conformance)", () => {
  for (const suite of suites) {
    describe(suite.name, () => {
      for (const section of suite.sections) {
        describe(section.name, () => {
          for (const test of section.tests) {
            const skip = getSkipReason(suite.name, section.name, test);
            if (skip !== undefined) {
              it.skip(`[${skip.category}] ${test.name}: ${test.expr}`, () => {
                // Intentionally skipped: non-goal in effect-expr
              });
              continue;
            }

            it(`${test.name}: ${test.expr}`, async () => {
              const context: Record<string, ExprValue> = {};
              for (const binding of test.bindings) {
                if (binding.value.kind === "value") {
                  context[binding.key] = protoValueToExprValue(binding.value.value);
                }
              }

              const exit = await Effect.runPromiseExit(
                evaluate(test.expr, context, { dialect: "cel" }),
              );

              if (test.matcher.kind === "eval_error" || test.matcher.kind === "any_eval_errors") {
                expect(
                  exit._tag,
                  `Expected eval error for expr: ${test.expr}, but succeeded with: ${
                    exit._tag === "Success" ? formatValue(exit.value) : ""
                  }`,
                ).toBe("Failure");
                return;
              }

              if (exit._tag === "Failure") {
                expect.fail(
                  `Expected success for expr: ${test.expr}, but failed with: ${String(exit.cause)}`,
                );
              }

              const expectedProto =
                test.matcher.kind === "value"
                  ? test.matcher.value
                  : test.matcher.kind === "typed_result"
                    ? test.matcher.result
                    : undefined;

              if (expectedProto === undefined) {
                return;
              }

              const expected = protoValueToExprValue(expectedProto);
              const actual = exit.value;
              expect(
                celDeepEqual(actual, expected),
                `Mismatch for expr: ${test.expr}\n  expected: ${formatValue(expected)}\n  actual:   ${formatValue(actual)}`,
              ).toBe(true);
            });
          }
        });
      }
    });
  }
});
