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
| `effect-expr/expr` | `0.1.0` | 80.0 kB | 19.7 kB | Peer `effect` externalized; expr-lang only (tree-shaken) |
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
| `effect-expr/expr` | 110,399 (9.06 µs) | 59,369 (16.84 µs) | 76,875 (13.01 µs) | 40,943 (24.42 µs) |
| `@marcbachmann/cel-js` | 9,154,795 (0.11 µs) | 2,656,769 (0.38 µs) | 614,648 (1.63 µs) | 1,705,801 (0.59 µs) |
| `@bufbuild/cel` | 3,856,546 (0.26 µs) | 1,034,624 (0.97 µs) | 53,847 (18.57 µs) | 249,872 (4.00 µs) |
| `expr-eval` | 2,790,028 (0.36 µs) | 2,068,560 (0.48 µs) | 249,674 (4.01 µs) | — |
| `jexl` | 837,427 (1.19 µs) | 651,289 (1.54 µs) | 93,555 (10.69 µs) | — |
| `filtrex` | 15,464,270 (0.06 µs) | — | 57,676 (17.34 µs) | — |

> **Why compiled throughput differs:** `effect-expr` evaluates every AST node inside an Effect fiber with per-step resource limit checks (`ExprLimits`), typed `Effect` errors, `Clock` injection, and effectful custom function DI — trading raw micro-loop speed for safe, interruptible, sandboxed execution (~10–24 µs per rule, or ~40k–110k rules/sec on a single core). On cold parse + evaluate, `effect-expr` (~76k ops/sec) is faster than both `@bufbuild/cel` (~54k ops/sec) and `filtrex` (~58k ops/sec).

## License

MIT
