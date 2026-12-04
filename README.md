# effect-expr

Effect-native safe expression engine supporting **CEL** (`"cel"`) and **expr-lang** (`"expr"`) dialects with Effect Schema static typechecking, effectful custom functions, static analysis, and bounded execution limits.

- **Pure TypeScript & Browser-Safe**: Zero `node:*` imports. Runs in Node.js, Bun, Deno, browsers, and edge workers.
- **Two Dialects, One AST**: Evaluate Google CEL (`"cel"`) or expr-lang (`"expr"`) expressions through a unified compiler and interpreter.
- **Schema-Driven Typechecking**: Derive `TypeEnv` directly from `effect/Schema` definitions and catch type errors before evaluation.
- **Effectful Custom Functions**: Register sync or `Effect`-returning custom functions with full dependency injection and typed errors.
- **Defense-in-Depth Limits**: Enforce expression length, AST depth, evaluation step count, collection size, string length, and regex input length via `ExprLimitsService`.

## Installation

```bash
pnpm add effect-expr effect
```

## Quickstart

### CEL Dialect

```ts
import { Effect } from "effect";
import * as Expr from "effect-expr";

const program = Effect.gen(function* () {
  const allowed = yield* Expr.evaluate(
    `user.age >= 18 && user.roles.exists(r, r == "admin") && has(user.email)`,
    {
      user: {
        age: 24,
        roles: ["editor", "admin"],
        email: "ada@example.com",
      },
    },
    { dialect: "cel" },
  );

  return allowed; // true
});
```

### expr-lang Dialect

```ts
import { Effect } from "effect";
import * as Expr from "effect-expr";

const program = Effect.gen(function* () {
  const total = yield* Expr.evaluate(
    `items | filter(#.active) | map(#.price) | sum()`,
    {
      items: [
        { active: true, price: 12 },
        { active: false, price: 99 },
        { active: true, price: 8 },
      ],
    },
    { dialect: "expr" },
  );

  return total; // 20
});
```

### Static Typechecking with Effect Schema

```ts
import { Effect, Schema } from "effect";
import * as Expr from "effect-expr";

const EnvSchema = Schema.Struct({
  user: Schema.Struct({
    name: Schema.String,
    age: Schema.Number,
    tags: Schema.Array(Schema.String),
  }),
});

const program = Effect.gen(function* () {
  const checked = yield* Expr.check(`user.age >= 21 && "vip" in user.tags`, EnvSchema, {
    dialect: "cel",
  });
  // checked.passed === true, checked.type is booleanType

  const compiled = yield* Expr.compile(`user.age >= 21 && "vip" in user.tags`, {
    dialect: "cel",
  });

  return yield* compiled.evaluate({
    user: { name: "Ada", age: 36, tags: ["vip", "founder"] },
  });
});
```

### Effectful Custom Functions

```ts
import { Effect } from "effect";
import * as Expr from "effect-expr";

const program = Expr.evaluate(
  `isFeatureEnabled("dark-mode", user.id)`,
  { user: { id: "usr_123" } },
  {
    dialect: "cel",
    functions: {
      isFeatureEnabled: (flag, userId) =>
        Effect.succeed(flag === "dark-mode" && userId === "usr_123"),
    },
  },
);
```

### Execution Limits

```ts
import { Effect } from "effect";
import * as Expr from "effect-expr";
import { withLimits } from "effect-expr/Limits";

const program = Expr.evaluate(`items.all(x, x > 0)`, { items: [1, 2, 3] }, { dialect: "cel" }).pipe(
  withLimits({
    maxExpressionLength: 2_048,
    maxAstDepth: 32,
    maxSteps: 1_000,
    maxCollectionSize: 500,
    maxStringLength: 8_192,
    maxRegexInputLength: 1_024,
  }),
);
```

### Tree-Shakeable Dialect Layers & Extensions

Import only the dialect and extension packs you need. Bundlers like Rolldown, Vite, and esbuild drop unused dialect builtins when importing from `effect-expr/cel` or `effect-expr/expr`.

```ts
import { Effect } from "effect";
import * as Engine from "effect-expr/Engine";
import { Cel } from "effect-expr/cel";
import { ExprLang } from "effect-expr/expr";
import { EncodersExtension } from "effect-expr/ext/encoders";
import { MathExtension } from "effect-expr/ext/math";
import { StringsExtension } from "effect-expr/ext/strings";
import { CollectionsExtension } from "effect-expr/ext/collections";

// Provide a dialect Layer to Engine.* APIs
const celCheck = Engine.evaluate(`user.age >= 18`, { user: { age: 21 } }).pipe(
  Effect.provide(Cel.layer),
);

// Compose a dialect with tree-shakeable extension packs (runtime + static types)
const encoded = Engine.evaluate(`toBase64(lowerAscii(msg))`, { msg: "Hello" }).pipe(
  Effect.provide(Cel.withExtensions(StringsExtension, EncodersExtension)),
);

const masked = Engine.evaluate(`bitand(median(values), 7)`, { values: [3, 6, 9] }).pipe(
  Effect.provide(ExprLang.withExtensions(MathExtension, CollectionsExtension)),
);
```

## Subpath Exports

| Subpath | Description |
| --- | --- |
| `effect-expr` | High-level `parse`, `check`, `compile`, `evaluate`, and re-exports |
| `effect-expr/Engine` | Dialect-contextual `Engine` APIs, `ExprDialect`, `ExprExtension`, `composeExtensions`, `extendDialect` |
| `effect-expr/cel` | Tree-shakeable CEL dialect (`Cel`, `CelLayer`, `Cel.layer`, `Cel.withExtensions`, pre-bound helpers) |
| `effect-expr/expr` | Tree-shakeable expr-lang dialect (`ExprLang`, `ExprLangLayer`, `ExprLang.layer`, `ExprLang.withExtensions`, pre-bound helpers) |
| `effect-expr/ext/strings` | String extension pack (`StringsExtension`, `StringsExt`) |
| `effect-expr/ext/math` | Math & bitwise extension pack (`MathExtension`, `MathExt`) |
| `effect-expr/ext/encoders` | Base64 & JSON extension pack (`EncodersExtension`, `EncodersExt`) |
| `effect-expr/ext/collections` | Collection extension pack (`CollectionsExtension`, `CollectionsExt`) |
| `effect-expr/Diagnostic` | `SourceSpan` and tagged error classes (`ExprParseError`, `ExprTypeError`, `ExprEvalError`, `ExprLimitError`) |
| `effect-expr/Limits` | `ExprLimits`, `ExprLimitsService`, `getLimits`, `withLimits`, and limit check helpers |
| `effect-expr/Ast` | Unified AST node types for `"cel"` and `"expr"` dialects |
| `effect-expr/Type` | Static `ExprType` system, constructors, `TypeEnv`, and `formatType` |
| `effect-expr/Lexer` | Dialect-aware tokenizer |
| `effect-expr/Parser` | Recursive-descent / Pratt parser |
| `effect-expr/Value` | Runtime value helpers and type guards |
| `effect-expr/Builtins` | Standard library functions and macros |
| `effect-expr/Eval` | Bounded Effect-native evaluator |
| `effect-expr/Schema` | `effect/Schema` to `ExprType` / `TypeEnv` converter |
| `effect-expr/Check` | Static typechecker |
| `effect-expr/Analyze` | AST analysis (free variables, complexity, referenced paths) |

## Conformance

`effect-expr` is tested against both the official Google CEL conformance suites and an `expr-lang/expr` compatibility suite.

### Google CEL (`cel-expr/cel-conformance`)

14 official `.textproto` suites are vendored under `test/conformance/testdata/cel/` and executed via `test/conformance/cel.test.ts`: **770 passed / 0 failed** (767 skipped for intentional JS/non-protobuf non-goals, 1,537 total).

| Suite | Passed | Failed | Skipped |
| --- | ---: | ---: | ---: |
| `basic` | 32 | 0 | 10 |
| `comparisons` | 259 | 0 | 265 |
| `conversions` | 43 | 0 | 66 |
| `dynamic` | 0 | 0 | 226 |
| `fields` | 26 | 0 | 34 |
| `fp_math` | 30 | 0 | 0 |
| `integer_math` | 33 | 0 | 31 |
| `lists` | 31 | 0 | 8 |
| `logic` | 30 | 0 | 0 |
| `macros` | 41 | 0 | 3 |
| `parse` | 126 | 0 | 93 |
| `plumbing` | 5 | 0 | 0 |
| `string` | 45 | 0 | 6 |
| `timestamps` | 69 | 0 | 25 |
| **Total** | **770** | **0** | **767** |

Explicitly skipped non-goals (767): container/namespace resolution (217), `uint64` (207), `bytes` (124), protobuf messages/wrappers/`Any`/`Struct` (102), `int64` beyond JS `Number.MAX_SAFE_INTEGER` (42), `type` values (29), non-string map keys (25), and nanosecond precision (21).

### `expr-lang/expr` Compatibility

`test/conformance/expr.test.ts` verifies **65 passed / 0 failed** across `expr-lang/expr` behavior:

- **Literals & Syntax**: underscore numeric separators, binary/octal/hex literals, backtick raw strings, slices (`arr[1:3]`, `str[:2]`), and ranges (`1..5`).
- **Operators & Control Flow**: unary `+`, right-associative `**`/`^`, pipe `|` precedence, short-circuiting, and nil-safety (`?.`, `??`).
- **Predicates, Macros & Builtins**: `#` predicates/macros (`filter`, `map`, `all`, `any`, `one`, `none`, `count`, `find`, `sum`, `reduce`), string builtins (`trimPrefix`, `trimSuffix`, `split`/`splitAfter`, `repeat`, `lastIndexOf`, `hasPrefix`, `hasSuffix`), collection builtins (`sort` with direction, `take`, `uniq`, `median`), and date builtins (`date`, `timestamp`, `duration`).
- **Static Checking & Safety**: `check()` parity (including piped calls and multi-arity builtins) and execution limit enforcement.

### Running Conformance & Test Suites

```bash
pnpm test
```

## License

MIT
