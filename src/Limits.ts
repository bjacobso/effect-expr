import { Context, Effect, Function as Fn, Layer, Option } from "effect";
import { ExprLimitError, type SourceSpan } from "./Diagnostic.js";

export interface ExprLimits {
  readonly maxExpressionLength: number;
  readonly maxAstDepth: number;
  readonly maxSteps: number;
  readonly maxCollectionSize: number;
  readonly maxStringLength: number;
  readonly maxRegexInputLength: number;
}

export type ExprLimitName = keyof ExprLimits;

export const defaultLimits: ExprLimits = {
  maxExpressionLength: 8_192,
  maxAstDepth: 64,
  maxSteps: 10_000,
  maxCollectionSize: 10_000,
  maxStringLength: 65_536,
  maxRegexInputLength: 4_096,
};

export const resolveLimits = (overrides?: Partial<ExprLimits>): ExprLimits => ({
  maxExpressionLength: overrides?.maxExpressionLength ?? defaultLimits.maxExpressionLength,
  maxAstDepth: overrides?.maxAstDepth ?? defaultLimits.maxAstDepth,
  maxSteps: overrides?.maxSteps ?? defaultLimits.maxSteps,
  maxCollectionSize: overrides?.maxCollectionSize ?? defaultLimits.maxCollectionSize,
  maxStringLength: overrides?.maxStringLength ?? defaultLimits.maxStringLength,
  maxRegexInputLength: overrides?.maxRegexInputLength ?? defaultLimits.maxRegexInputLength,
});

export class ExprLimitsService extends Context.Service<ExprLimitsService, ExprLimits>()(
  "effect-expr/ExprLimitsService",
) {
  static readonly Default: Layer.Layer<ExprLimitsService> = Layer.succeed(
    ExprLimitsService,
    defaultLimits,
  );

  static readonly layer = (overrides: Partial<ExprLimits>): Layer.Layer<ExprLimitsService> =>
    Layer.succeed(ExprLimitsService, resolveLimits(overrides));
}

export const getLimits = (overrides?: Partial<ExprLimits>): Effect.Effect<ExprLimits> =>
  Effect.serviceOption(ExprLimitsService).pipe(
    Effect.map((option) => {
      const base = Option.getOrElse(option, () => defaultLimits);
      if (overrides === undefined) {
        return base;
      }
      return {
        maxExpressionLength: overrides.maxExpressionLength ?? base.maxExpressionLength,
        maxAstDepth: overrides.maxAstDepth ?? base.maxAstDepth,
        maxSteps: overrides.maxSteps ?? base.maxSteps,
        maxCollectionSize: overrides.maxCollectionSize ?? base.maxCollectionSize,
        maxStringLength: overrides.maxStringLength ?? base.maxStringLength,
        maxRegexInputLength: overrides.maxRegexInputLength ?? base.maxRegexInputLength,
      };
    }),
  );

export const withLimits: {
  (
    overrides: Partial<ExprLimits>,
  ): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, ExprLimitsService>>;
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    overrides: Partial<ExprLimits>,
  ): Effect.Effect<A, E, Exclude<R, ExprLimitsService>>;
} = Fn.dual(
  2,
  <A, E, R>(
    self: Effect.Effect<A, E, R>,
    overrides: Partial<ExprLimits>,
  ): Effect.Effect<A, E, Exclude<R, ExprLimitsService>> =>
    Effect.flatMap(getLimits(overrides), (limits) =>
      Effect.provideService(self, ExprLimitsService, limits),
    ),
);

const checkNumericLimit = (
  limit: ExprLimitName,
  actual: number,
  max: number,
  span?: SourceSpan,
): Effect.Effect<void, ExprLimitError> =>
  actual > max
    ? Effect.fail(
        new ExprLimitError({
          message: `Expression ${limit} limit exceeded: ${actual} > ${max}`,
          limit,
          actual,
          max,
          span,
        }),
      )
    : Effect.void;

export const checkExpressionLength = (
  actual: number,
  limits: ExprLimits | number = defaultLimits,
  span?: SourceSpan,
): Effect.Effect<void, ExprLimitError> =>
  checkNumericLimit(
    "maxExpressionLength",
    actual,
    typeof limits === "number" ? limits : limits.maxExpressionLength,
    span,
  );

export const checkAstDepth = (
  actual: number,
  limits: ExprLimits | number = defaultLimits,
  span?: SourceSpan,
): Effect.Effect<void, ExprLimitError> =>
  checkNumericLimit(
    "maxAstDepth",
    actual,
    typeof limits === "number" ? limits : limits.maxAstDepth,
    span,
  );

export const checkSteps = (
  actual: number,
  limits: ExprLimits | number = defaultLimits,
  span?: SourceSpan,
): Effect.Effect<void, ExprLimitError> =>
  checkNumericLimit(
    "maxSteps",
    actual,
    typeof limits === "number" ? limits : limits.maxSteps,
    span,
  );

export const checkCollectionSize = (
  actual: number,
  limits: ExprLimits | number = defaultLimits,
  span?: SourceSpan,
): Effect.Effect<void, ExprLimitError> =>
  checkNumericLimit(
    "maxCollectionSize",
    actual,
    typeof limits === "number" ? limits : limits.maxCollectionSize,
    span,
  );

export const checkStringLength = (
  actual: number,
  limits: ExprLimits | number = defaultLimits,
  span?: SourceSpan,
): Effect.Effect<void, ExprLimitError> =>
  checkNumericLimit(
    "maxStringLength",
    actual,
    typeof limits === "number" ? limits : limits.maxStringLength,
    span,
  );

export const checkRegexInputLength = (
  actual: number,
  limits: ExprLimits | number = defaultLimits,
  span?: SourceSpan,
): Effect.Effect<void, ExprLimitError> =>
  checkNumericLimit(
    "maxRegexInputLength",
    actual,
    typeof limits === "number" ? limits : limits.maxRegexInputLength,
    span,
  );
