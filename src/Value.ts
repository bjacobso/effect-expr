import { Effect } from "effect";
import { ExprEvalError, type SourceSpan } from "./Diagnostic.js";

export interface DurationValue {
  readonly _tag: "Duration";
  readonly millis: number;
}

export type TimestampValue = Date;

export interface ExprRecord {
  readonly [key: string]: ExprValue;
}

export type ExprValue =
  | null
  | boolean
  | number
  | string
  | Date
  | DurationValue
  | ReadonlyArray<ExprValue>
  | ExprRecord;

export const BLOCKED_PROPERTIES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const isBlockedProperty = (name: string): boolean => BLOCKED_PROPERTIES.has(name);

export const isDuration = (value: unknown): value is DurationValue =>
  typeof value === "object" &&
  value !== null &&
  (value as { readonly _tag?: unknown })._tag === "Duration" &&
  typeof (value as { readonly millis?: unknown }).millis === "number";

export const isTimestamp = (value: unknown): value is TimestampValue => value instanceof Date;

export const isExprRecord = (value: unknown): value is Readonly<Record<string, ExprValue>> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof Date) &&
  !isDuration(value);

export const MIN_TIMESTAMP_MS = -62_135_596_800_000;
export const MAX_TIMESTAMP_MS = 253_402_300_799_999;
export const MIN_DURATION_MS = -315_576_000_000_000;
export const MAX_DURATION_MS = 315_576_000_000_000;

export const validateDurationMillis = (
  millis: number,
  span?: SourceSpan,
): Effect.Effect<DurationValue, ExprEvalError> => {
  if (!Number.isFinite(millis) || millis < MIN_DURATION_MS || millis > MAX_DURATION_MS) {
    return Effect.fail(
      new ExprEvalError({
        message: `Duration out of range: ${String(millis)}ms`,
        span,
      }),
    );
  }
  return Effect.succeed({ _tag: "Duration", millis });
};

export const validateTimestampMillis = (
  millis: number,
  span?: SourceSpan,
): Effect.Effect<TimestampValue, ExprEvalError> => {
  if (!Number.isFinite(millis) || millis < MIN_TIMESTAMP_MS || millis > MAX_TIMESTAMP_MS) {
    return Effect.fail(
      new ExprEvalError({
        message: `Timestamp out of range: ${String(millis)}`,
        span,
      }),
    );
  }
  const date = new Date(millis);
  if (Number.isNaN(date.getTime())) {
    return Effect.fail(
      new ExprEvalError({
        message: `Timestamp out of range: ${String(millis)}`,
        span,
      }),
    );
  }
  return Effect.succeed(date);
};

const DURATION_UNITS_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const DURATION_PART_RE = /(\d+(?:\.\d+)?|\.\d+)(ns|us|µs|μs|ms|s|m|h|d)/gy;

export const duration = (
  input: string | number,
  span?: SourceSpan,
): Effect.Effect<DurationValue, ExprEvalError> => {
  if (typeof input === "number") {
    return validateDurationMillis(input, span);
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new ExprEvalError({
        message: `Invalid duration string: ""`,
        span,
      }),
    );
  }

  let sign = 1;
  let index = 0;
  if (trimmed[0] === "-") {
    sign = -1;
    index = 1;
  } else if (trimmed[0] === "+") {
    index = 1;
  }

  const body = trimmed.slice(index);
  if (body === "0") {
    return Effect.succeed({ _tag: "Duration", millis: 0 });
  }
  if (body.length === 0) {
    return Effect.fail(
      new ExprEvalError({
        message: `Invalid duration string: "${input}"`,
        span,
      }),
    );
  }

  DURATION_PART_RE.lastIndex = 0;
  let totalMs = 0;
  let matchedLength = 0;

  while (matchedLength < body.length) {
    DURATION_PART_RE.lastIndex = matchedLength;
    const match = DURATION_PART_RE.exec(body);
    if (match === null) {
      return Effect.fail(
        new ExprEvalError({
          message: `Invalid duration string: "${input}"`,
          span,
        }),
      );
    }
    const numStr = match[1];
    const unit = match[2];
    if (numStr === undefined || unit === undefined) {
      return Effect.fail(
        new ExprEvalError({
          message: `Invalid duration string: "${input}"`,
          span,
        }),
      );
    }
    const amount = Number(numStr);
    const factor = DURATION_UNITS_MS[unit];
    if (!Number.isFinite(amount) || factor === undefined) {
      return Effect.fail(
        new ExprEvalError({
          message: `Invalid duration unit in "${input}"`,
          span,
        }),
      );
    }
    totalMs += amount * factor;
    matchedLength = DURATION_PART_RE.lastIndex;
  }

  const millis = sign * totalMs;
  return validateDurationMillis(millis, span);
};

export const timestamp = (
  input: string | number | Date,
  span?: SourceSpan,
): Effect.Effect<TimestampValue, ExprEvalError> => {
  if (input instanceof Date) {
    const ms = input.getTime();
    if (Number.isNaN(ms)) {
      return Effect.fail(
        new ExprEvalError({
          message: "Invalid Date value for timestamp",
          span,
        }),
      );
    }
    return validateTimestampMillis(ms, span);
  }

  if (typeof input === "number") {
    return validateTimestampMillis(input, span);
  }

  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new ExprEvalError({
        message: `Invalid timestamp string: ""`,
        span,
      }),
    );
  }

  const date = new Date(trimmed);
  const ms = date.getTime();
  if (Number.isNaN(ms)) {
    return Effect.fail(
      new ExprEvalError({
        message: `Invalid timestamp string: "${input}"`,
        span,
      }),
    );
  }
  return validateTimestampMillis(ms, span);
};

export const deepEqual = (a: ExprValue, b: ExprValue): boolean => {
  if (a === b) {
    return true;
  }
  if (a === null || b === null) {
    return false;
  }
  if (isTimestamp(a) && isTimestamp(b)) {
    return a.getTime() === b.getTime();
  }
  if (isDuration(a) && isDuration(b)) {
    return a.millis === b.millis;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i]!, b[i]!)) {
        return false;
      }
    }
    return true;
  }
  if (isExprRecord(a) && isExprRecord(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.hasOwn(b, key)) {
        return false;
      }
      if (!deepEqual(a[key]!, b[key]!)) {
        return false;
      }
    }
    return true;
  }
  return false;
};

export const typeOfValue = (v: ExprValue): string => {
  if (v === null) {
    return "null";
  }
  if (typeof v === "boolean") {
    return "boolean";
  }
  if (typeof v === "number") {
    return "number";
  }
  if (typeof v === "string") {
    return "string";
  }
  if (isTimestamp(v)) {
    return "timestamp";
  }
  if (isDuration(v)) {
    return "duration";
  }
  if (Array.isArray(v)) {
    return "list";
  }
  return "map";
};

export const compareValues = (
  a: ExprValue,
  b: ExprValue,
  span?: SourceSpan,
): Effect.Effect<number, ExprEvalError> => {
  if (typeof a === "number" && typeof b === "number") {
    if (Number.isNaN(a) || Number.isNaN(b)) {
      return Effect.fail(new ExprEvalError({ message: "Cannot compare NaN values", span }));
    }
    return Effect.succeed(a < b ? -1 : a > b ? 1 : 0);
  }
  if (typeof a === "string" && typeof b === "string") {
    return Effect.succeed(a < b ? -1 : a > b ? 1 : 0);
  }
  if (typeof a === "boolean" && typeof b === "boolean") {
    return Effect.succeed(a === b ? 0 : a ? 1 : -1);
  }
  if (isTimestamp(a) && isTimestamp(b)) {
    const ta = a.getTime();
    const tb = b.getTime();
    return Effect.succeed(ta < tb ? -1 : ta > tb ? 1 : 0);
  }
  if (isDuration(a) && isDuration(b)) {
    return Effect.succeed(a.millis < b.millis ? -1 : a.millis > b.millis ? 1 : 0);
  }
  return Effect.fail(
    new ExprEvalError({
      message: `Cannot compare values of type ${typeOfValue(a)} and ${typeOfValue(b)}`,
      span,
    }),
  );
};

export const toExprValue = (
  value: unknown,
  span?: SourceSpan,
): Effect.Effect<ExprValue, ExprEvalError> => {
  if (value === null || value === undefined) {
    return Effect.succeed(null);
  }
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return Effect.succeed(value);
  }
  if (value instanceof Date) {
    return Effect.succeed(value);
  }
  if (isDuration(value)) {
    return Effect.succeed(value);
  }
  if (Array.isArray(value)) {
    return Effect.gen(function* () {
      const result: Array<ExprValue> = [];
      for (const item of value) {
        result.push(yield* toExprValue(item, span));
      }
      return result;
    });
  }
  if (typeof value === "object") {
    return Effect.gen(function* () {
      const result: Record<string, ExprValue> = {};
      for (const key of Object.keys(value)) {
        if (isBlockedProperty(key)) {
          continue;
        }
        const raw = (value as Record<string, unknown>)[key];
        result[key] = yield* toExprValue(raw, span);
      }
      return result;
    });
  }
  return Effect.fail(
    new ExprEvalError({
      message: `Unsupported value type in expression context: ${typeof value}`,
      span,
    }),
  );
};
