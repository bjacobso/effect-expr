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

## Subpath Exports

| Subpath | Description |
| --- | --- |
| `effect-expr` | High-level `parse`, `check`, `compile`, `evaluate`, and re-exports |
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

## License

MIT
