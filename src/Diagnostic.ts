import { Data } from "effect";

export interface SourceSpan {
  readonly start: number;
  readonly end: number;
}

export const mergeSpans = (start: SourceSpan, end: SourceSpan): SourceSpan => ({
  start: Math.min(start.start, end.start),
  end: Math.max(start.end, end.end),
});

export class ExprParseError extends Data.TaggedError("ExprParseError")<{
  readonly message: string;
  readonly span?: SourceSpan | undefined;
  readonly source?: string | undefined;
}> {}

export class ExprTypeError extends Data.TaggedError("ExprTypeError")<{
  readonly message: string;
  readonly span?: SourceSpan | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
}> {}

export class ExprEvalError extends Data.TaggedError("ExprEvalError")<{
  readonly message: string;
  readonly span?: SourceSpan | undefined;
  readonly cause?: unknown;
}> {}

export class ExprLimitError extends Data.TaggedError("ExprLimitError")<{
  readonly message: string;
  readonly limit: string;
  readonly actual: number;
  readonly max: number;
  readonly span?: SourceSpan | undefined;
}> {}

export type ExprError = ExprParseError | ExprTypeError | ExprEvalError | ExprLimitError;
