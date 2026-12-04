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

Import an isolated, tree-shakeable dialect entrypoint — `effect-expr/cel` (`Cel.evaluate`, `Cel.layer`, `Cel.print`) or `effect-expr/expr-lang` (`ExprLang.evaluate`, `ExprLang.layer`, `ExprLang.print`) — as the primary API.

> **Deprecation notice:** Passing `{ dialect: "cel" | "expr" }` to root `effect-expr` helpers (`evaluate`, `compile`, `parse`, `check`, `partialEval`) is `@deprecated` in favor of isolated `effect-expr/cel` and `effect-expr/expr-lang` imports (or `Engine.*` with `Cel.layer` / `ExprLang.layer`). It remains supported for backward compatibility.

### CEL Dialect

```ts
import { Effect } from "effect";
import { Cel } from "effect-expr/cel";

const program = Effect.gen(function* () {
  const allowed = yield* Cel.evaluate(
    `user.age >= 18 && user.roles.exists(r, r == "admin") && has(user.email)`,
    {
      user: {
        age: 24,
        roles: ["editor", "admin"],
        email: "ada@example.com",
      },
    },
  );

  return allowed; // true
});
```

### expr-lang Dialect

```ts
import { Effect } from "effect";
import { ExprLang } from "effect-expr/expr-lang";

const program = Effect.gen(function* () {
  const total = yield* ExprLang.evaluate(`items | filter(#.active) | map(#.price) | sum()`, {
    items: [
      { active: true, price: 12 },
      { active: false, price: 99 },
      { active: true, price: 8 },
    ],
  });

  return total; // 20
});
```

### Static Typechecking with Effect Schema

```ts
import { Effect, Schema } from "effect";
import { Cel } from "effect-expr/cel";

const EnvSchema = Schema.Struct({
  user: Schema.Struct({
    name: Schema.String,
    age: Schema.Number,
    tags: Schema.Array(Schema.String),
  }),
});

const program = Effect.gen(function* () {
  const checked = yield* Cel.check(`user.age >= 21 && "vip" in user.tags`, EnvSchema);
  // checked.passed === true, checked.type is booleanType

  const compiled = yield* Cel.compile(`user.age >= 21 && "vip" in user.tags`);

  return yield* compiled.evaluate({
    user: { name: "Ada", age: 36, tags: ["vip", "founder"] },
  });
});
```

### Compile-Time Type-Safe Expressions (`effect-expr/TypedExpr`)

Build expressions with compile-time checked dotted paths (`Paths<Context>`), standalone functional DSL combinators (`and`, `or`, `eq`, `gte`, `lit`, etc.), Schema-validated custom functions (`exprFunction`), and statically checked expression strings (`checkString`). The same typed AST can be evaluated or printed to either dialect via `Cel.print`, `ExprLang.print`, or `Engine.print`:

```ts
import { Effect, Schema } from "effect";
import * as Engine from "effect-expr/Engine";
import { Cel } from "effect-expr/cel";
import { ExprLang } from "effect-expr/expr-lang";
import { and, eq, exprFunction, gte, typedExprFromSchema } from "effect-expr/TypedExpr";

const EnvSchema = Schema.Struct({
  user: Schema.Struct({
    age: Schema.Number,
    role: Schema.String,
  }),
  subtotal: Schema.Number,
});

const e = typedExprFromSchema(EnvSchema);

// Standalone functional combinators with compile-time checked paths and operand types
const rule = and(gte(e.get("user.age"), 18), eq(e.get("user.role"), "admin"));

// Print the same typed AST to CEL or expr-lang source syntax
const celSource = Cel.print(rule); // 'user.age >= 18 && user.role == "admin"'
const exprSource = ExprLang.print(rule); // 'user.age >= 18 && user.role == "admin"'

// Schema-driven custom function (generates both runtime validation and static type signature)
const applyDiscount = exprFunction(
  "applyDiscount",
  [Schema.Number, Schema.Number],
  Schema.Number,
  (price, rate) => Effect.succeed(price * (1 - rate)),
);
const discounted = e.call(applyDiscount, e.get("subtotal"), 0.2);

const program = Effect.gen(function* () {
  const ctx = { user: { age: 24, role: "admin" }, subtotal: 100 };

  // Evaluate typed AST expressions (typed as boolean / number)
  const eligible = yield* e.evaluate(rule, ctx); // true
  const finalPrice = yield* e.evaluate(discounted, ctx); // 80

  // Print using the dialect provided in the Effect context
  const printed = yield* Engine.print(rule); // 'user.age >= 18 && user.role == "admin"'

  // Parse + statically typecheck a raw string against EnvSchema and an expected return Schema
  const checkedRule = yield* e.checkString(`user.age >= 18 && subtotal > 50`, Schema.Boolean);
  const passed = yield* checkedRule.evaluate(ctx); // true

  return { eligible, finalPrice, printed, passed, celSource, exprSource };
}).pipe(Effect.provide(Cel.withExtensions(applyDiscount.toExtension())));
```

When you do not need custom functions, provide `Cel.layer` (or `ExprLang.layer`) directly:

```ts
const verified = e.checkString(`user.age >= 18`, Schema.Boolean).pipe(
  Effect.flatMap((compiled) =>
    compiled.evaluate({ user: { age: 24, role: "admin" }, subtotal: 100 }),
  ),
  Effect.provide(Cel.layer),
);
```

### Effectful Custom Functions

```ts
import { Effect } from "effect";
import { Cel } from "effect-expr/cel";

const program = Cel.evaluate(
  `isFeatureEnabled("dark-mode", user.id)`,
  { user: { id: "usr_123" } },
  {
    functions: {
      isFeatureEnabled: (flag, userId) =>
        Effect.succeed(flag === "dark-mode" && userId === "usr_123"),
    },
  },
);
```

### Execution Limits

```ts
import { Cel } from "effect-expr/cel";
import { withLimits } from "effect-expr/Limits";

const program = Cel.evaluate(`items.all(x, x > 0)`, { items: [1, 2, 3] }).pipe(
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

Import only the dialect and extension packs you need. Bundlers like Rolldown, Vite, and esbuild drop unused dialect builtins when importing from `effect-expr/cel` or `effect-expr/expr-lang`.

```ts
import { Effect } from "effect";
import * as Engine from "effect-expr/Engine";
import { Cel } from "effect-expr/cel";
import { ExprLang } from "effect-expr/expr-lang";
import { EncodersExtension } from "effect-expr/ext/encoders";
import { MathExtension } from "effect-expr/ext/math";
import { StringsExtension } from "effect-expr/ext/strings";
import { CollectionsExtension } from "effect-expr/ext/collections";

// Provide a dialect Layer to Engine.* APIs
const celCheck = Engine.evaluate(`user.age >= 18`, { user: { age: 21 } }).pipe(
  Effect.provide(Cel.layer),
);

const exprCheck = Engine.evaluate(`items | sum()`, { items: [1, 2, 3] }).pipe(
  Effect.provide(ExprLang.layer),
);

// Compose a dialect with tree-shakeable extension packs (runtime + static types)
const encoded = Engine.evaluate(`toBase64(lowerAscii(msg))`, { msg: "Hello" }).pipe(
  Effect.provide(Cel.withExtensions(StringsExtension, EncodersExtension)),
);

const masked = Engine.evaluate(`bitand(median(values), 7)`, { values: [3, 6, 9] }).pipe(
  Effect.provide(ExprLang.withExtensions(MathExtension, CollectionsExtension)),
);
```

> **Deprecated root `{ dialect }` API:** For backward compatibility with existing multi-dialect code, the root `effect-expr` entrypoint still accepts `{ dialect: "cel" | "expr" }`, though new code should prefer `effect-expr/cel`, `effect-expr/expr-lang`, or `Engine.*` with `Cel.layer` / `ExprLang.layer`:

```ts
import * as Expr from "effect-expr";

// @deprecated — prefer Cel.evaluate(...) from "effect-expr/cel"
const result = Expr.evaluate(`user.age >= 18`, { user: { age: 21 } }, { dialect: "cel" });
```

## Subpath Exports

| Subpath | Description |
| --- | --- |
| `effect-expr` | Root re-exports and legacy `{ dialect }` helpers (`@deprecated` in favor of `effect-expr/cel` & `effect-expr/expr-lang`) |
| `effect-expr/Engine` | Dialect-contextual `Engine` APIs (`evaluate`, `compile`, `check`, `print`, etc.), `ExprDialect`, `ExprExtension`, `composeExtensions`, `extendDialect` |
| `effect-expr/TypedExpr` | Compile-time typed expressions (`typedExpr`, `typedExprFromSchema`, standalone combinators `lit`, `eq`, `gte`, `and`, `or`, etc., `exprFunction`, `Paths`) |
| `effect-expr/cel` | Tree-shakeable CEL dialect (`Cel`, `CelLayer`, `Cel.layer`, `Cel.withExtensions`, `Cel.print` / `toCel`, pre-bound helpers) |
| `effect-expr/expr-lang` | Tree-shakeable expr-lang dialect (`ExprLang`, `ExprLangLayer`, `ExprLang.layer`, `ExprLang.withExtensions`, `ExprLang.print` / `toExprLang`, pre-bound helpers) |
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

## Comparison & Benchmarks

All size and throughput numbers below are reproducible on your own machine with:

```bash
pnpm run bench
```

The script ([scripts/benchmark.mjs](./scripts/benchmark.mjs)) installs the comparison libraries into a gitignored `.bench-cache/` directory, bundles each entrypoint with `rolldown` (`platform: "browser"`, `minify: true`), and runs timed warmup + evaluation loops.

### Feature Comparison

| Feature | `effect-expr` | `@marcbachmann/cel-js` | `@bufbuild/cel` | `expr-eval` | `jexl` | `filtrex` |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| CEL dialect | Yes | Yes | Yes | No | No | No |
| `expr-lang` dialect (pipes, `#`, slices, ranges) | Yes | No | No | No | Partial (`\|`) | No |
| Tree-shakeable dialect layers & extensions | Yes | No | No | No | No | No |
| Effect `Schema` static typechecking | Yes | Custom | Protobuf | No | No | No |
| Effectful / async custom functions & DI | Yes (Effect) | Sync only | Sync only | Sync only | Promises | Sync only |
| Built-in resource limits (steps, depth, size) | Yes | No | No | No | No | No |
| Zero `eval` / `new Function` (CSP-safe) | Yes | Yes | Yes | Yes | Yes | No (`new Function`) |
| 100% browser-safe (zero `node:*` / `Buffer`) | Yes | Yes | Yes | Yes | Yes | Yes |

### Browser Bundle Size (Rolldown ESM, minified + gzip)

Measured with Node v24.13.0 on Apple M2 Max (`effect` peer dependency externalized for `effect-expr`):

| Package / Entrypoint | Version | Minified | Gzip | Notes |
| --- | --- | ---: | ---: | --- |
| `effect-expr/Engine` (core only) | `0.1.0` | 62.6 kB | 15.5 kB | Peer `effect` externalized; zero dialect builtins |
| `effect-expr/cel` | `0.1.0` | 74.6 kB | 18.7 kB | Peer `effect` externalized; CEL only (tree-shaken) |
| `effect-expr/expr-lang` | `0.1.0` | 80.0 kB | 19.7 kB | Peer `effect` externalized; expr-lang only (tree-shaken) |
| `effect-expr` (both dialects) | `0.1.0` | 90.7 kB | 22.8 kB | Peer `effect` externalized; CEL + expr-lang |
| `@marcbachmann/cel-js` | `8.0.0` | 83.2 kB | 23.7 kB | Standalone CEL engine |
| `@bufbuild/cel` | `0.6.2` | 273.8 kB | 66.0 kB | Includes `@bufbuild/protobuf` dependency |
| `expr-eval` | `2.0.2` | 24.8 kB | 7.7 kB | Standalone math/expr evaluator (no CEL) |
| `jexl` | `2.3.0` | 19.2 kB | 5.1 kB | Standalone expression language (no CEL) |
| `filtrex` | `3.1.0` | 25.6 kB | 7.4 kB | Standalone filter compiler (uses `new Function`, no CEL) |

### Runtime Throughput (ops/sec, higher is better)

Measured with `pnpm run bench` (Node v24.13.0, Apple M2 Max, 200ms warmup + 500ms timed run per workload):

| Engine | Arith/Logic (compiled) | Nested Props (compiled) | Cold Parse + Eval | List Macro (compiled) |
| --- | ---: | ---: | ---: | ---: |
| `effect-expr/cel` | 100,515 (9.95 µs) | 59,156 (16.90 µs) | 76,097 (13.14 µs) | 41,399 (24.16 µs) |
| `effect-expr/expr-lang` | 110,399 (9.06 µs) | 59,369 (16.84 µs) | 76,875 (13.01 µs) | 40,943 (24.42 µs) |
| `@marcbachmann/cel-js` | 9,154,795 (0.11 µs) | 2,656,769 (0.38 µs) | 614,648 (1.63 µs) | 1,705,801 (0.59 µs) |
| `@bufbuild/cel` | 3,856,546 (0.26 µs) | 1,034,624 (0.97 µs) | 53,847 (18.57 µs) | 249,872 (4.00 µs) |
| `expr-eval` | 2,790,028 (0.36 µs) | 2,068,560 (0.48 µs) | 249,674 (4.01 µs) | — |
| `jexl` | 837,427 (1.19 µs) | 651,289 (1.54 µs) | 93,555 (10.69 µs) | — |
| `filtrex` | 15,464,270 (0.06 µs) | — | 57,676 (17.34 µs) | — |

> **Why compiled throughput differs:** `effect-expr` evaluates every AST node inside an Effect fiber with per-step resource limit checks (`ExprLimits`), typed `Effect` errors, `Clock` injection, and effectful custom function DI — trading raw micro-loop speed for safe, interruptible, sandboxed execution (~10–24 µs per rule, or ~40k–110k rules/sec on a single core). On cold parse + evaluate, `effect-expr` (~76k ops/sec) is faster than both `@bufbuild/cel` (~54k ops/sec) and `filtrex` (~58k ops/sec).

## License

MIT
