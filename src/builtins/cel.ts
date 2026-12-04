import { Effect } from "effect";
import { ExprEvalError, type SourceSpan } from "../Diagnostic.js";
import { checkStringLength } from "../Limits.js";
import {
  anyType,
  durationType,
  numberType,
  stringType,
  timestampType,
  unionType,
} from "../Type.js";
import { duration, isDuration, isTimestamp, timestamp } from "../Value.js";
import {
  coreBuiltins,
  coreBuiltinTypes,
  coreIntValue,
  expectArityRange,
  expectExactArity,
  expectString,
  typeError,
  type BuiltinImpl,
  type BuiltinRegistry,
  type BuiltinTypeChecker,
  type BuiltinTypeRegistry,
} from "./core.js";

const dynImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("dyn", args, 1, span);
    return args[0]!;
  });

const celIntImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("int", args, 1, span);
    const val = args[0]!;
    const converted = yield* coreIntValue(val, span);
    if (converted !== undefined) {
      return converted;
    }
    if (isTimestamp(val)) {
      return Math.floor(val.getTime() / 1_000);
    }
    if (isDuration(val)) {
      return Math.trunc(val.millis);
    }
    return yield* typeError("int", "number, boolean, string, timestamp, or duration", val, span);
  });

const formatTimestampIso = (date: Date): string =>
  date
    .toISOString()
    .replace(/\.000Z$/, "Z")
    .replace(/(\.\d*?[1-9])0+Z$/, "$1Z");

const formatDurationCel = (millis: number): string => {
  const seconds = millis / 1_000;
  return `${String(seconds)}s`;
};

const celStringImpl: BuiltinImpl = (args, limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("string", args, 1, span);
    const val = args[0]!;
    let result: string;
    if (typeof val === "string") {
      result = val;
    } else if (val === null) {
      result = "null";
    } else if (typeof val === "boolean" || typeof val === "number") {
      result = String(val);
    } else if (isTimestamp(val)) {
      result = formatTimestampIso(val);
    } else if (isDuration(val)) {
      result = formatDurationCel(val.millis);
    } else {
      result = JSON.stringify(val);
    }
    yield* checkStringLength(result.length, limits, span);
    return result;
  });

const CEL_TRUE_STRINGS: ReadonlySet<string> = new Set(["true", "TRUE", "True", "t", "T", "1"]);
const CEL_FALSE_STRINGS: ReadonlySet<string> = new Set(["false", "FALSE", "False", "f", "F", "0"]);

const celBoolImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("bool", args, 1, span);
    const val = args[0]!;
    if (typeof val === "boolean") {
      return val;
    }
    if (typeof val === "number") {
      return val !== 0 && !Number.isNaN(val);
    }
    if (val === null) {
      return false;
    }
    if (typeof val === "string") {
      if (CEL_TRUE_STRINGS.has(val)) {
        return true;
      }
      if (CEL_FALSE_STRINGS.has(val)) {
        return false;
      }
      return yield* Effect.fail(
        new ExprEvalError({ message: `Cannot convert "${val}" to bool`, span }),
      );
    }
    return yield* typeError("bool", "boolean, number, string, or null", val, span);
  });

const timestampImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("timestamp", args, 1, span);
    const val = args[0]!;
    if (typeof val === "number") {
      if (!Number.isFinite(val) || !Number.isInteger(val)) {
        return yield* Effect.fail(
          new ExprEvalError({
            message: `timestamp() expects integer Unix seconds, got ${String(val)}`,
            span,
          }),
        );
      }
      return yield* timestamp(val * 1_000, span);
    }
    if (typeof val === "string" || isTimestamp(val)) {
      return yield* timestamp(val, span);
    }
    return yield* typeError("timestamp", "string, number, or timestamp", val, span);
  });

const durationImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectExactArity("duration", args, 1, span);
    const val = args[0]!;
    if (typeof val === "string" || typeof val === "number") {
      return yield* duration(val, span);
    }
    if (isDuration(val)) {
      return val;
    }
    return yield* typeError("duration", "string, number, or duration", val, span);
  });

interface ZonedDateParts {
  readonly year: number;
  readonly month: number; // 0-based (0..11)
  readonly day: number; // 1-based (1..31)
  readonly dayOfWeek: number; // 0-based (0=Sun..6=Sat)
  readonly dayOfYear: number; // 0-based (0..365)
  readonly hours: number; // 0..23
  readonly minutes: number; // 0..59
  readonly seconds: number; // 0..59
  readonly milliseconds: number; // 0..999
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const FIXED_OFFSET_RE = /^([+-])?(\d{2}):(\d{2})$/;

const computeDayOfYear = (year: number, month: number, day: number): number => {
  const jan1 = new Date(0);
  jan1.setUTCFullYear(year, 0, 1);
  jan1.setUTCHours(0, 0, 0, 0);
  const current = new Date(0);
  current.setUTCFullYear(year, month, day);
  current.setUTCHours(0, 0, 0, 0);
  return Math.round((current.getTime() - jan1.getTime()) / 86_400_000);
};

const utcParts = (date: Date): ZonedDateParts => {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  return {
    year,
    month,
    day,
    dayOfWeek: date.getUTCDay(),
    dayOfYear: computeDayOfYear(year, month, day),
    hours: date.getUTCHours(),
    minutes: date.getUTCMinutes(),
    seconds: date.getUTCSeconds(),
    milliseconds: date.getUTCMilliseconds(),
  };
};

const getZonedParts = (
  date: Date,
  tz: string | undefined,
  span?: SourceSpan,
): Effect.Effect<ZonedDateParts, ExprEvalError> => {
  if (tz === undefined || tz === "UTC" || tz === "Etc/UTC" || tz === "Z") {
    return Effect.succeed(utcParts(date));
  }
  const offsetMatch = FIXED_OFFSET_RE.exec(tz);
  if (offsetMatch !== null) {
    const sign = offsetMatch[1] === "-" ? -1 : 1;
    const hours = Number(offsetMatch[2]);
    const minutes = Number(offsetMatch[3]);
    if (hours > 23 || minutes > 59) {
      return Effect.fail(new ExprEvalError({ message: `Invalid timezone offset: "${tz}"`, span }));
    }
    const offsetMs = sign * (hours * 60 + minutes) * 60_000;
    const shifted = new Date(date.getTime() + offsetMs);
    return Effect.succeed(utcParts(shifted));
  }
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const parts = formatter.formatToParts(date);
    let year = 0;
    let month = 0;
    let day = 1;
    let dayOfWeek = 0;
    let hours = 0;
    let minutes = 0;
    let seconds = 0;
    for (const part of parts) {
      switch (part.type) {
        case "year":
          year = Number(part.value);
          break;
        case "month":
          month = Number(part.value) - 1;
          break;
        case "day":
          day = Number(part.value);
          break;
        case "weekday":
          dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
          break;
        case "hour":
          hours = Number(part.value) % 24;
          break;
        case "minute":
          minutes = Number(part.value);
          break;
        case "second":
          seconds = Number(part.value);
          break;
      }
    }
    return Effect.succeed({
      year,
      month,
      day,
      dayOfWeek,
      dayOfYear: computeDayOfYear(year, month, day),
      hours,
      minutes,
      seconds,
      milliseconds: date.getUTCMilliseconds(),
    });
  } catch (cause) {
    return Effect.fail(new ExprEvalError({ message: `Invalid timezone: "${tz}"`, span, cause }));
  }
};

const timestampGetter =
  (name: string, getter: (parts: ZonedDateParts) => number): BuiltinImpl =>
  (args, _limits, span) =>
    Effect.gen(function* () {
      yield* expectArityRange(name, args, 1, 2, span);
      const val = args[0]!;
      if (!isTimestamp(val)) {
        return yield* typeError(name, "timestamp", val, span);
      }
      const tz = args.length === 2 ? yield* expectString(name, args[1]!, span) : undefined;
      const parts = yield* getZonedParts(val, tz, span);
      return getter(parts);
    });

const getHoursImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("getHours", args, 1, 2, span);
    const val = args[0]!;
    if (isTimestamp(val)) {
      const tz = args.length === 2 ? yield* expectString("getHours", args[1]!, span) : undefined;
      const parts = yield* getZonedParts(val, tz, span);
      return parts.hours;
    }
    if (isDuration(val)) {
      yield* expectExactArity("getHours", args, 1, span);
      return Math.trunc(val.millis / 3_600_000);
    }
    return yield* typeError("getHours", "timestamp or duration", val, span);
  });

const getMinutesImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("getMinutes", args, 1, 2, span);
    const val = args[0]!;
    if (isTimestamp(val)) {
      const tz = args.length === 2 ? yield* expectString("getMinutes", args[1]!, span) : undefined;
      const parts = yield* getZonedParts(val, tz, span);
      return parts.minutes;
    }
    if (isDuration(val)) {
      yield* expectExactArity("getMinutes", args, 1, span);
      return Math.trunc(val.millis / 60_000);
    }
    return yield* typeError("getMinutes", "timestamp or duration", val, span);
  });

const getSecondsImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("getSeconds", args, 1, 2, span);
    const val = args[0]!;
    if (isTimestamp(val)) {
      const tz = args.length === 2 ? yield* expectString("getSeconds", args[1]!, span) : undefined;
      const parts = yield* getZonedParts(val, tz, span);
      return parts.seconds;
    }
    if (isDuration(val)) {
      yield* expectExactArity("getSeconds", args, 1, span);
      return Math.trunc(val.millis / 1_000);
    }
    return yield* typeError("getSeconds", "timestamp or duration", val, span);
  });

const getMillisecondsImpl: BuiltinImpl = (args, _limits, span) =>
  Effect.gen(function* () {
    yield* expectArityRange("getMilliseconds", args, 1, 2, span);
    const val = args[0]!;
    if (isTimestamp(val)) {
      const tz =
        args.length === 2 ? yield* expectString("getMilliseconds", args[1]!, span) : undefined;
      const parts = yield* getZonedParts(val, tz, span);
      return parts.milliseconds;
    }
    if (isDuration(val)) {
      yield* expectExactArity("getMilliseconds", args, 1, span);
      return Math.trunc(val.millis);
    }
    return yield* typeError("getMilliseconds", "timestamp or duration", val, span);
  });

export const celOnlyBuiltins: BuiltinRegistry = {
  dyn: dynImpl,
  int: celIntImpl,
  string: celStringImpl,
  bool: celBoolImpl,
  timestamp: timestampImpl,
  duration: durationImpl,
  getFullYear: timestampGetter("getFullYear", (p) => p.year),
  getMonth: timestampGetter("getMonth", (p) => p.month),
  getDate: timestampGetter("getDate", (p) => p.day),
  getDayOfMonth: timestampGetter("getDayOfMonth", (p) => p.day - 1),
  getDayOfWeek: timestampGetter("getDayOfWeek", (p) => p.dayOfWeek),
  getDayOfYear: timestampGetter("getDayOfYear", (p) => p.dayOfYear),
  getHours: getHoursImpl,
  getMinutes: getMinutesImpl,
  getSeconds: getSecondsImpl,
  getMilliseconds: getMillisecondsImpl,
};

export const celBuiltins: BuiltinRegistry = {
  ...coreBuiltins,
  ...celOnlyBuiltins,
};

const timestampGetterTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(1, 2)) {
    ctx.checkArg(0, timestampType);
    if (ctx.argTypes.length === 2) {
      ctx.checkArg(1, stringType);
    }
  }
  return numberType;
};

const timestampOrDurationGetterTypeChecker: BuiltinTypeChecker = (ctx) => {
  if (ctx.requireArity(1, 2)) {
    if (ctx.argTypes.length === 2) {
      ctx.checkArg(0, timestampType);
      ctx.checkArg(1, stringType);
    } else {
      ctx.checkArg(0, unionType([timestampType, durationType]));
    }
  }
  return numberType;
};

export const celOnlyBuiltinTypes: BuiltinTypeRegistry = {
  dyn: (ctx) => {
    ctx.requireArity(1);
    return anyType;
  },
  timestamp: (ctx) => {
    if (ctx.requireArity(1)) {
      ctx.checkArg(0, unionType([stringType, numberType, timestampType]));
    }
    return timestampType;
  },
  duration: (ctx) => {
    if (ctx.requireArity(1)) {
      ctx.checkArg(0, unionType([stringType, numberType, durationType]));
    }
    return durationType;
  },
  getFullYear: timestampGetterTypeChecker,
  getMonth: timestampGetterTypeChecker,
  getDate: timestampGetterTypeChecker,
  getDayOfMonth: timestampGetterTypeChecker,
  getDayOfWeek: timestampGetterTypeChecker,
  getDayOfYear: timestampGetterTypeChecker,
  getHours: timestampOrDurationGetterTypeChecker,
  getMinutes: timestampOrDurationGetterTypeChecker,
  getSeconds: timestampOrDurationGetterTypeChecker,
  getMilliseconds: timestampOrDurationGetterTypeChecker,
};

export const celBuiltinTypes: BuiltinTypeRegistry = {
  ...coreBuiltinTypes,
  ...celOnlyBuiltinTypes,
};
