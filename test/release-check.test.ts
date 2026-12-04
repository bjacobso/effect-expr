import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import * as EffectModule from "effect";
import * as EffectEncodingModule from "effect/encoding";
import { Effect, Schema } from "effect";
import { rolldown } from "rolldown";
import { describe, expect, it } from "vitest";
import * as Expr from "../src/index.js";
import type * as CelModule from "../src/Cel.js";
import type * as ExprLangModule from "../src/ExprLang.js";
import type * as LimitsModule from "../src/Limits.js";
import type * as TypedExprModule from "../src/TypedExpr.js";
import type * as CollectionsExtModule from "../src/ext/collections.js";
import type * as EncodersExtModule from "../src/ext/encoders.js";
import type * as MathExtModule from "../src/ext/math.js";
import type * as StringsExtModule from "../src/ext/strings.js";
import { withLimits } from "../src/Limits.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

interface ExportTarget {
  readonly types: string;
  readonly import: string;
}

interface PackageJson {
  readonly exports: Record<string, ExportTarget>;
}

const readPackageJson = (): PackageJson =>
  JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as PackageJson;

describe("1. Package exports & build artifacts", () => {
  it("resolves every package.json export to non-empty dist/*.js and dist/*.d.ts files", () => {
    const pkg = readPackageJson();
    const entries = Object.entries(pkg.exports);
    expect(entries.length).toBeGreaterThanOrEqual(20);

    for (const [subpath, target] of entries) {
      expect(target.import, `${subpath} import path`).toMatch(/^\.\/dist\/.+\.js$/);
      expect(target.types, `${subpath} types path`).toMatch(/^\.\/dist\/.+\.d\.ts$/);

      const jsPath = resolve(repoRoot, target.import);
      const dtsPath = resolve(repoRoot, target.types);

      const jsStat = statSync(jsPath);
      const dtsStat = statSync(dtsPath);

      expect(jsStat.isFile(), `${target.import} should be a file`).toBe(true);
      expect(jsStat.size, `${target.import} should be non-empty`).toBeGreaterThan(0);
      expect(dtsStat.isFile(), `${target.types} should be a file`).toBe(true);
      expect(dtsStat.size, `${target.types} should be non-empty`).toBeGreaterThan(0);
    }
  });
});

describe("2. Browser bundle verification (rolldown)", () => {
  it("bundles every export for browser with zero warnings and zero Node/unsafe references", async () => {
    const pkg = readPackageJson();
    const entries = Object.entries(pkg.exports);

    for (const [subpath, target] of entries) {
      const warnings: Array<string> = [];
      const bundle = await rolldown({
        input: resolve(repoRoot, target.import),
        platform: "browser",
        external: [/^effect(\/.*)?$/],
        onwarn(warning) {
          warnings.push(warning.message);
        },
      });

      const generated = await bundle.generate({ format: "esm" });
      await bundle.close();

      expect(warnings, `rolldown warnings for ${subpath}`).toEqual([]);
      expect(generated.output.length).toBeGreaterThan(0);

      for (const chunk of generated.output) {
        if (chunk.type !== "chunk") {
          continue;
        }
        const code = chunk.code;
        expect(code, `${subpath} must not import node:*`).not.toMatch(/["']node:[^"']+["']/);
        expect(code, `${subpath} must not reference Buffer.`).not.toMatch(/\bBuffer\./);
        expect(code, `${subpath} must not call eval(`).not.toMatch(/\beval\s*\(/);
        expect(code, `${subpath} must not call new Function`).not.toMatch(/\bnew\s+Function\b/);
      }
    }
  });

  it("tree-shakes unused dialect builtins across effect-expr/cel, effect-expr/expr-lang, effect-expr/Engine, and effect-expr/TypedExpr", async () => {
    const bundleBrowserEsm = async (entryRelativePath: string): Promise<string> => {
      const warnings: Array<string> = [];
      const bundle = await rolldown({
        input: resolve(repoRoot, entryRelativePath),
        platform: "browser",
        external: [/^effect(\/.*)?$/],
        onwarn(warning) {
          warnings.push(warning.message);
        },
      });
      const generated = await bundle.generate({ format: "esm" });
      await bundle.close();
      expect(warnings, `rolldown warnings for ${entryRelativePath}`).toEqual([]);
      return generated.output
        .filter((item) => item.type === "chunk")
        .map((item) => item.code)
        .join("\n");
    };

    const [rootCode, celCode, exprCode, engineCode, typedExprCode] = await Promise.all([
      bundleBrowserEsm("dist/index.js"),
      bundleBrowserEsm("dist/Cel.js"),
      bundleBrowserEsm("dist/ExprLang.js"),
      bundleBrowserEsm("dist/Engine.js"),
      bundleBrowserEsm("dist/TypedExpr.js"),
    ]);

    // effect-expr/cel must contain zero expr-lang-only builtins or printers
    for (const forbidden of [
      "trimPrefix",
      "splitAfter",
      "median",
      "lastIndexOf",
      "hasPrefix",
      "exprOnlyBuiltins",
      "toExprLang",
    ]) {
      expect(celCode, `dist/Cel.js must not contain ${forbidden}`).not.toContain(forbidden);
    }

    // effect-expr/expr-lang must contain zero CEL-only builtins or printers
    for (const forbidden of ["getDayOfYear", "getDayOfMonth", "celOnlyBuiltins", "toCel"]) {
      expect(exprCode, `dist/ExprLang.js must not contain ${forbidden}`).not.toContain(forbidden);
    }

    // effect-expr/Engine must contain neither dialect's builtins
    for (const forbidden of ["celOnlyBuiltins", "exprOnlyBuiltins"]) {
      expect(engineCode, `dist/Engine.js must not contain ${forbidden}`).not.toContain(forbidden);
    }

    // effect-expr/TypedExpr must be browser-safe and contain neither dialect's builtins
    expect(typedExprCode, "dist/TypedExpr.js must not import node:*").not.toMatch(
      /["']node:[^"']+["']/,
    );
    expect(typedExprCode, "dist/TypedExpr.js must not reference Buffer.").not.toMatch(/\bBuffer\./);
    for (const forbidden of ["celOnlyBuiltins", "exprOnlyBuiltins"]) {
      expect(typedExprCode, `dist/TypedExpr.js must not contain ${forbidden}`).not.toContain(
        forbidden,
      );
    }

    // Dialect and core bundles must each be strictly smaller than the full root bundle
    expect(celCode.length).toBeLessThan(rootCode.length);
    expect(exprCode.length).toBeLessThan(rootCode.length);
    expect(engineCode.length).toBeLessThan(celCode.length);
    expect(engineCode.length).toBeLessThan(exprCode.length);
    expect(typedExprCode.length).toBeLessThan(rootCode.length);
  });
});

describe("3. Browser VM sandbox test (clean node:vm context)", () => {
  it("executes built package in a clean VM without Node globals across CEL and expr dialects", async () => {
    const bundle = await rolldown({
      input: resolve(repoRoot, "dist/index.js"),
      platform: "browser",
      external: [/^effect(\/.*)?$/],
    });
    const generated = await bundle.generate({ format: "cjs" });
    await bundle.close();

    const chunk = generated.output.find((o) => o.type === "chunk");
    expect(chunk).toBeDefined();
    if (chunk === undefined || chunk.type !== "chunk") {
      return;
    }

    const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
    const sandbox = vm.createContext({
      exports: moduleObj.exports,
      module: moduleObj,
      require: (id: string) => {
        if (id === "effect") {
          return EffectModule;
        }
        throw new Error(`Disallowed require in browser sandbox: ${id}`);
      },
    });

    // Confirm Node globals are absent from the VM context
    expect(vm.runInContext("typeof process", sandbox)).toBe("undefined");
    expect(vm.runInContext("typeof Buffer", sandbox)).toBe("undefined");
    expect(vm.runInContext("typeof global", sandbox)).toBe("undefined");

    vm.runInContext(chunk.code, sandbox);
    const vmExpr = moduleObj.exports as typeof Expr;

    // 1. CEL evaluate
    const celVal = await Effect.runPromise(
      vmExpr.evaluate(
        `user.age >= 18 && user.roles.exists(r, r == "admin") && has(user.email)`,
        {
          user: {
            age: 24,
            roles: ["editor", "admin"],
            email: "ada@example.com",
          },
        },
        { dialect: "cel" },
      ),
    );
    expect(celVal).toBe(true);

    // 2. expr evaluate
    const exprVal = await Effect.runPromise(
      vmExpr.evaluate(
        `items | filter(#.active) | map(#.price) | sum()`,
        {
          items: [
            { active: true, price: 12 },
            { active: false, price: 99 },
            { active: true, price: 8 },
          ],
        },
        { dialect: "expr" },
      ),
    );
    expect(exprVal).toBe(20);

    // 3. compile (both dialects)
    const compiledCel = await Effect.runPromise(vmExpr.compile(`x * 2 + 1`, { dialect: "cel" }));
    expect(await Effect.runPromise(compiledCel.evaluate({ x: 5 }))).toBe(11);

    const compiledExpr = await Effect.runPromise(
      vmExpr.compile(`user?.name ?? "anon"`, { dialect: "expr" }),
    );
    expect(await Effect.runPromise(compiledExpr.evaluate({ user: null }))).toBe("anon");
    expect(await Effect.runPromise(compiledExpr.evaluate({ user: { name: "Ada" } }))).toBe("Ada");

    // 4. partialEval
    const parsed = await Effect.runPromise(
      vmExpr.parse(`flag && user.age >= 18`, { dialect: "cel" }),
    );
    const partial = await Effect.runPromise(
      vmExpr.partialEval(parsed, { flag: true }, { dialect: "cel" }),
    );
    expect(partial._tag).toBe("Binary");
    expect(await Effect.runPromise(vmExpr.evaluateAst(partial, { user: { age: 21 } }))).toBe(true);

    // 5. fromSchema / envFromSchema + check (both dialects)
    const EnvSchema = Schema.Struct({
      user: Schema.Struct({
        name: Schema.String,
        age: Schema.Number,
        tags: Schema.Array(Schema.String),
      }),
    });
    const schemaType = vmExpr.fromSchema(EnvSchema);
    expect(schemaType._tag).toBe("Record");

    const env = vmExpr.envFromSchema(EnvSchema);
    const celCheck = await Effect.runPromise(
      vmExpr.check(`user.age >= 21 && "vip" in user.tags`, env, { dialect: "cel" }),
    );
    expect(celCheck.passed).toBe(true);
    expect(celCheck.type._tag).toBe("Boolean");

    const exprCheck = await Effect.runPromise(
      vmExpr.check(`user.tags | map(size(#)) | sum()`, EnvSchema, { dialect: "expr" }),
    );
    expect(exprCheck.passed).toBe(true);
    expect(exprCheck.type._tag).toBe("Number");

    // 6. analyze
    const analysis = await Effect.runPromise(
      vmExpr.analyze(`user.roles.exists(r, r == requiredRole) && has(user.email)`, {
        dialect: "cel",
      }),
    );
    expect(analysis.roots).toEqual(expect.arrayContaining(["user", "requiredRole"]));
    expect(analysis.roots).not.toContain("r");
    expect(analysis.paths).toEqual(expect.arrayContaining(["user.roles", "user.email"]));

    // 7. Custom ExprFunctions (both service layer and inline option)
    const customViaLayer = await Effect.runPromise(
      vmExpr
        .evaluate(
          `isFeatureEnabled("dark-mode", user.id)`,
          { user: { id: "usr_123" } },
          { dialect: "cel" },
        )
        .pipe(
          Effect.provide(
            vmExpr.Builtins.ExprFunctions.layer({
              isFeatureEnabled: (flag, userId) =>
                Effect.succeed(flag === "dark-mode" && userId === "usr_123"),
            }),
          ),
        ),
    );
    expect(customViaLayer).toBe(true);

    const customViaOptions = await Effect.runPromise(
      vmExpr.evaluate(
        `double(n)`,
        { n: 21 },
        {
          dialect: "expr",
          functions: {
            double: (n) => Effect.succeed(typeof n === "number" ? n * 2 : 0),
          },
        },
      ),
    );
    expect(customViaOptions).toBe(42);
  });

  it("executes Engine.evaluate with dialect layers and extension packs in a clean browser VM", async () => {
    const virtualEntryId = "\0virtual-browser-extensions-entry";
    const enginePath = JSON.stringify(resolve(repoRoot, "dist/Engine.js"));
    const celPath = JSON.stringify(resolve(repoRoot, "dist/Cel.js"));
    const exprPath = JSON.stringify(resolve(repoRoot, "dist/ExprLang.js"));
    const encodersPath = JSON.stringify(resolve(repoRoot, "dist/ext/encoders.js"));
    const mathPath = JSON.stringify(resolve(repoRoot, "dist/ext/math.js"));

    const bundle = await rolldown({
      input: virtualEntryId,
      platform: "browser",
      external: [/^effect(\/.*)?$/],
      plugins: [
        {
          name: "virtual-browser-extensions-entry",
          resolveId(id) {
            if (id === virtualEntryId) {
              return virtualEntryId;
            }
            return null;
          },
          load(id) {
            if (id === virtualEntryId) {
              return [
                `export * as Engine from ${enginePath};`,
                `export { Cel } from ${celPath};`,
                `export { ExprLang } from ${exprPath};`,
                `export { EncodersExtension } from ${encodersPath};`,
                `export { MathExtension } from ${mathPath};`,
              ].join("\n");
            }
            return null;
          },
        },
      ],
    });

    const generated = await bundle.generate({ format: "cjs" });
    await bundle.close();

    const chunk = generated.output.find((o) => o.type === "chunk");
    expect(chunk).toBeDefined();
    if (chunk === undefined || chunk.type !== "chunk") {
      return;
    }

    const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
    const sandbox = vm.createContext({
      exports: moduleObj.exports,
      module: moduleObj,
      require: (id: string) => {
        if (id === "effect") {
          return EffectModule;
        }
        if (id === "effect/encoding") {
          return EffectEncodingModule;
        }
        throw new Error(`Disallowed require in browser sandbox: ${id}`);
      },
    });

    expect(vm.runInContext("typeof process", sandbox)).toBe("undefined");
    expect(vm.runInContext("typeof Buffer", sandbox)).toBe("undefined");
    expect(vm.runInContext("typeof global", sandbox)).toBe("undefined");

    vm.runInContext(chunk.code, sandbox);

    const vmExports = moduleObj.exports as {
      Engine: typeof Expr.Engine;
      Cel: typeof Expr.Cel;
      ExprLang: typeof Expr.ExprLang;
      EncodersExtension: Expr.ExprExtension;
      MathExtension: Expr.ExprExtension;
    };

    const encoded = await Effect.runPromise(
      vmExports.Engine.evaluate(`toBase64("hello")`).pipe(
        Effect.provide(vmExports.Cel.withExtensions(vmExports.EncodersExtension)),
      ),
    );
    expect(encoded).toBe("aGVsbG8=");

    const bitandResult = await Effect.runPromise(
      vmExports.Engine.evaluate(`bitand(6, 3)`).pipe(
        Effect.provide(vmExports.ExprLang.withExtensions(vmExports.MathExtension)),
      ),
    );
    expect(bitandResult).toBe(2);
  });

  it("executes TypedExpr (standalone combinators, printers, exprFunction, Cel.withExtensions) in a clean browser VM", async () => {
    const virtualEntryId = "\0virtual-browser-typed-expr-entry";
    const typedExprPath = JSON.stringify(resolve(repoRoot, "dist/TypedExpr.js"));
    const celPath = JSON.stringify(resolve(repoRoot, "dist/Cel.js"));
    const exprPath = JSON.stringify(resolve(repoRoot, "dist/ExprLang.js"));
    const enginePath = JSON.stringify(resolve(repoRoot, "dist/Engine.js"));

    const bundle = await rolldown({
      input: virtualEntryId,
      platform: "browser",
      external: [/^effect(\/.*)?$/],
      plugins: [
        {
          name: "virtual-browser-typed-expr-entry",
          resolveId(id) {
            if (id === virtualEntryId) {
              return virtualEntryId;
            }
            return null;
          },
          load(id) {
            if (id === virtualEntryId) {
              return [
                `export * as TypedExpr from ${typedExprPath};`,
                `export { Cel } from ${celPath};`,
                `export { ExprLang } from ${exprPath};`,
                `export * as Engine from ${enginePath};`,
              ].join("\n");
            }
            return null;
          },
        },
      ],
    });

    const generated = await bundle.generate({ format: "cjs" });
    await bundle.close();

    const chunk = generated.output.find((o) => o.type === "chunk");
    expect(chunk).toBeDefined();
    if (chunk === undefined || chunk.type !== "chunk") {
      return;
    }

    const moduleObj: { exports: Record<string, unknown> } = { exports: {} };
    const sandbox = vm.createContext({
      exports: moduleObj.exports,
      module: moduleObj,
      require: (id: string) => {
        if (id === "effect") {
          return EffectModule;
        }
        throw new Error(`Disallowed require in browser sandbox: ${id}`);
      },
    });

    expect(vm.runInContext("typeof process", sandbox)).toBe("undefined");
    expect(vm.runInContext("typeof Buffer", sandbox)).toBe("undefined");
    expect(vm.runInContext("typeof global", sandbox)).toBe("undefined");

    vm.runInContext(chunk.code, sandbox);

    const vmExports = moduleObj.exports as {
      TypedExpr: typeof TypedExprModule;
      Cel: typeof Expr.Cel;
      ExprLang: typeof Expr.ExprLang;
      Engine: typeof Expr.Engine;
    };

    const EnvSchema = Schema.Struct({
      user: Schema.Struct({
        age: Schema.Number,
        role: Schema.String,
      }),
      subtotal: Schema.Number,
    });

    const e = vmExports.TypedExpr.typedExprFromSchema(EnvSchema);
    const { and, eq, gte } = vmExports.TypedExpr;
    const applyDiscount = vmExports.TypedExpr.exprFunction(
      "applyDiscount",
      [Schema.Number, Schema.Number],
      Schema.Number,
      (price, rate) => Effect.succeed(price * (1 - rate)),
    );

    const isEligible = and(gte(e.get("user.age"), 18), eq(e.get("user.role"), "admin"));
    const discounted = e.call(applyDiscount, e.get("subtotal"), 0.25);

    expect(vmExports.Cel.print(isEligible)).toBe(`user.age >= 18 && user.role == "admin"`);
    expect(vmExports.ExprLang.print(isEligible)).toBe(`user.age >= 18 && user.role == "admin"`);
    expect(
      await Effect.runPromise(
        vmExports.Engine.print(isEligible).pipe(Effect.provide(vmExports.Cel.layer)),
      ),
    ).toBe(`user.age >= 18 && user.role == "admin"`);
    expect(
      await Effect.runPromise(
        vmExports.Engine.print(isEligible).pipe(Effect.provide(vmExports.ExprLang.layer)),
      ),
    ).toBe(`user.age >= 18 && user.role == "admin"`);

    const ctx = { user: { age: 28, role: "admin" }, subtotal: 200 };
    const layer = vmExports.Cel.withExtensions(applyDiscount.toExtension());

    const eligible = await Effect.runPromise(
      e.evaluate(isEligible, ctx).pipe(Effect.provide(vmExports.Cel.layer)),
    );
    expect(eligible).toBe(true);

    const finalPrice = await Effect.runPromise(
      e.evaluate(discounted, ctx).pipe(Effect.provide(layer)),
    );
    expect(finalPrice).toBe(150);

    const checked = await Effect.runPromise(
      e.checkString(`applyDiscount(subtotal, 0.1) >= 150`, Schema.Boolean).pipe(
        Effect.flatMap((compiled) => compiled.evaluate(ctx)),
        Effect.provide(layer),
      ),
    );
    expect(checked).toBe(true);
  });
});

describe("4. Cross-module integration checks (parser + eval + checker)", () => {
  const env = {
    a: { b: { c: 42 } },
    nums: [1, 2, 3, 4],
    items: [
      { active: true, price: 10 },
      { active: false, price: 20 },
      { active: true, price: 30 },
    ],
  };

  const typeEnv: Expr.TypeEnv = {
    a: Expr.Type.record({
      b: Expr.Type.record({
        c: Expr.Type.number,
      }),
    }),
    nums: Expr.Type.list(Expr.Type.number),
    items: Expr.Type.list(
      Expr.Type.record({
        active: Expr.Type.boolean,
        price: Expr.Type.number,
      }),
    ),
  };

  it("agrees on #8 macro AST conventions across parser, eval, and checker", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly source: string;
      readonly dialect: Expr.Dialect;
      readonly expectedValue: unknown;
      readonly expectedTypeTag: Expr.ExprType["_tag"];
    }> = [
      {
        label: "has(a.b.c)",
        source: "has(a.b.c)",
        dialect: "cel",
        expectedValue: true,
        expectedTypeTag: "Boolean",
      },
      {
        label: "CEL 2-arg map",
        source: "nums.map(x, x * 2)",
        dialect: "cel",
        expectedValue: [2, 4, 6, 8],
        expectedTypeTag: "List",
      },
      {
        label: "CEL 3-arg map (with filter predicate)",
        source: "nums.map(x, x > 2, x * 10)",
        dialect: "cel",
        expectedValue: [30, 40],
        expectedTypeTag: "List",
      },
      {
        label: "CEL filter",
        source: "nums.filter(x, x % 2 == 0)",
        dialect: "cel",
        expectedValue: [2, 4],
        expectedTypeTag: "List",
      },
      {
        label: "CEL all",
        source: "nums.all(x, x > 0)",
        dialect: "cel",
        expectedValue: true,
        expectedTypeTag: "Boolean",
      },
      {
        label: "CEL exists",
        source: "nums.exists(x, x == 3)",
        dialect: "cel",
        expectedValue: true,
        expectedTypeTag: "Boolean",
      },
      {
        label: "CEL exists_one",
        source: "nums.exists_one(x, x == 3)",
        dialect: "cel",
        expectedValue: true,
        expectedTypeTag: "Boolean",
      },
      {
        label: "expr 1-arg count",
        source: "count(nums)",
        dialect: "expr",
        expectedValue: 4,
        expectedTypeTag: "Number",
      },
      {
        label: "expr 2-arg count",
        source: "count(nums, # > 2)",
        dialect: "expr",
        expectedValue: 2,
        expectedTypeTag: "Number",
      },
      {
        label: "expr 1-arg sum",
        source: "sum(nums)",
        dialect: "expr",
        expectedValue: 10,
        expectedTypeTag: "Number",
      },
      {
        label: "expr 2-arg sum",
        source: "sum(items, #.price)",
        dialect: "expr",
        expectedValue: 60,
        expectedTypeTag: "Number",
      },
      {
        label: "expr functional map with #",
        source: "map(nums, # + 1)",
        dialect: "expr",
        expectedValue: [2, 3, 4, 5],
        expectedTypeTag: "List",
      },
      {
        label: "expr functional filter with #",
        source: "filter(items, #.active)",
        dialect: "expr",
        expectedValue: [
          { active: true, price: 10 },
          { active: true, price: 30 },
        ],
        expectedTypeTag: "List",
      },
      {
        label: "expr pipe chain with # and sum()",
        source: "items | filter(#.active) | map(#.price) | sum()",
        dialect: "expr",
        expectedValue: 40,
        expectedTypeTag: "Number",
      },
    ];

    for (const tc of cases) {
      const ast = await Effect.runPromise(Expr.parse(tc.source, { dialect: tc.dialect }));
      const checkResult = await Effect.runPromise(
        Expr.checkAst(ast, typeEnv, { dialect: tc.dialect }),
      );
      expect(
        checkResult.passed,
        `${tc.label}: checker diagnostics ${JSON.stringify(checkResult.diagnostics)}`,
      ).toBe(true);
      expect(checkResult.type._tag, `${tc.label}: checker type`).toBe(tc.expectedTypeTag);

      const value = await Effect.runPromise(Expr.evaluateAst(ast, env, { dialect: tc.dialect }));
      expect(value, `${tc.label}: eval result`).toEqual(tc.expectedValue);
    }
  });

  it("blocks prototype pollution across member access, index access, and has()", async () => {
    const forbiddenExprs = [
      `a.__proto__`,
      `a.constructor`,
      `a.prototype`,
      `a["__proto__"]`,
      `a["constructor"]`,
      `has(a.__proto__)`,
      `__proto__`,
    ];

    for (const source of forbiddenExprs) {
      const exit = await Effect.runPromiseExit(Expr.evaluate(source, env, { dialect: "cel" }));
      expect(exit._tag, `Expected failure for ${source}`).toBe("Failure");
    }
  });

  it("enforces ExprLimits across parse, eval steps, collection size, and string length", async () => {
    // Expression length limit
    const lenExit = await Effect.runPromiseExit(
      Expr.evaluate("1 + 1 + 1 + 1", {}, { dialect: "cel", limits: { maxExpressionLength: 5 } }),
    );
    expect(lenExit._tag).toBe("Failure");

    // Step limit via withLimits
    const stepExit = await Effect.runPromiseExit(
      Expr.evaluate(`nums.map(x, x + 1)`, env, { dialect: "cel" }).pipe(
        withLimits({ maxSteps: 3 }),
      ),
    );
    expect(stepExit._tag).toBe("Failure");

    // Collection size limit
    const collExit = await Effect.runPromiseExit(
      Expr.evaluate(`[1, 2, 3, 4]`, {}, { dialect: "cel", limits: { maxCollectionSize: 2 } }),
    );
    expect(collExit._tag).toBe("Failure");

    // String length limit
    const strExit = await Effect.runPromiseExit(
      Expr.evaluate(`"abcd" + "efgh"`, {}, { dialect: "cel", limits: { maxStringLength: 5 } }),
    );
    expect(strExit._tag).toBe("Failure");
  });
});

describe("5. README.md quickstart examples", () => {
  it("runs all README quickstart examples cleanly against the real built dist", async () => {
    const loadDist = <T>(relativePath: string): Promise<T> =>
      import(pathToFileURL(resolve(repoRoot, relativePath)).href) as Promise<T>;

    const [
      distRoot,
      distCel,
      distExprLang,
      distEngine,
      distTypedExpr,
      distLimits,
      distStrings,
      distMath,
      distEncoders,
      distCollections,
    ] = await Promise.all([
      loadDist<typeof Expr>("dist/index.js"),
      loadDist<typeof CelModule>("dist/Cel.js"),
      loadDist<typeof ExprLangModule>("dist/ExprLang.js"),
      loadDist<typeof Expr.Engine>("dist/Engine.js"),
      loadDist<typeof TypedExprModule>("dist/TypedExpr.js"),
      loadDist<typeof LimitsModule>("dist/Limits.js"),
      loadDist<typeof StringsExtModule>("dist/ext/strings.js"),
      loadDist<typeof MathExtModule>("dist/ext/math.js"),
      loadDist<typeof EncodersExtModule>("dist/ext/encoders.js"),
      loadDist<typeof CollectionsExtModule>("dist/ext/collections.js"),
    ]);

    const { Cel } = distCel;
    const { ExprLang } = distExprLang;
    const { and, eq, exprFunction, gte, typedExprFromSchema } = distTypedExpr;

    // Quickstart 1: CEL Dialect
    const allowed = await Effect.runPromise(
      Cel.evaluate(`user.age >= 18 && user.roles.exists(r, r == "admin") && has(user.email)`, {
        user: {
          age: 24,
          roles: ["editor", "admin"],
          email: "ada@example.com",
        },
      }),
    );
    expect(allowed).toBe(true);

    // Quickstart 2: expr-lang Dialect
    const total = await Effect.runPromise(
      ExprLang.evaluate(`items | filter(#.active) | map(#.price) | sum()`, {
        items: [
          { active: true, price: 12 },
          { active: false, price: 99 },
          { active: true, price: 8 },
        ],
      }),
    );
    expect(total).toBe(20);

    // Quickstart 3: Static Typechecking with Effect Schema
    const EnvSchema = Schema.Struct({
      user: Schema.Struct({
        name: Schema.String,
        age: Schema.Number,
        tags: Schema.Array(Schema.String),
      }),
    });
    const checked = await Effect.runPromise(
      Cel.check(`user.age >= 21 && "vip" in user.tags`, EnvSchema),
    );
    expect(checked.passed).toBe(true);
    expect(checked.type._tag).toBe("Boolean");

    const compiled = await Effect.runPromise(Cel.compile(`user.age >= 21 && "vip" in user.tags`));
    const isVipAdult = await Effect.runPromise(
      compiled.evaluate({
        user: { name: "Ada", age: 36, tags: ["vip", "founder"] },
      }),
    );
    expect(isVipAdult).toBe(true);

    // Quickstart 4: Compile-Time Type-Safe Expressions (effect-expr/TypedExpr)
    const TypedEnvSchema = Schema.Struct({
      user: Schema.Struct({
        age: Schema.Number,
        role: Schema.String,
      }),
      subtotal: Schema.Number,
    });
    const e = typedExprFromSchema(TypedEnvSchema);
    const rule = and(gte(e.get("user.age"), 18), eq(e.get("user.role"), "admin"));
    const celSource = Cel.print(rule);
    const exprSource = ExprLang.print(rule);
    const applyDiscount = exprFunction(
      "applyDiscount",
      [Schema.Number, Schema.Number],
      Schema.Number,
      (price, rate) => Effect.succeed(price * (1 - rate)),
    );
    const discounted = e.call(applyDiscount, e.get("subtotal"), 0.2);

    const typedResult = await Effect.runPromise(
      Effect.gen(function* () {
        const ctx = { user: { age: 24, role: "admin" }, subtotal: 100 };
        const eligible = yield* e.evaluate(rule, ctx);
        const finalPrice = yield* e.evaluate(discounted, ctx);
        const printed = yield* distEngine.print(rule);
        const checkedRule = yield* e.checkString(`user.age >= 18 && subtotal > 50`, Schema.Boolean);
        const passed = yield* checkedRule.evaluate(ctx);
        return { eligible, finalPrice, printed, passed, celSource, exprSource };
      }).pipe(Effect.provide(Cel.withExtensions(applyDiscount.toExtension()))),
    );
    expect(typedResult).toEqual({
      eligible: true,
      finalPrice: 80,
      printed: `user.age >= 18 && user.role == "admin"`,
      passed: true,
      celSource: `user.age >= 18 && user.role == "admin"`,
      exprSource: `user.age >= 18 && user.role == "admin"`,
    });

    const verified = await Effect.runPromise(
      e.checkString(`user.age >= 18`, Schema.Boolean).pipe(
        Effect.flatMap((compiledRule) =>
          compiledRule.evaluate({ user: { age: 24, role: "admin" }, subtotal: 100 }),
        ),
        Effect.provide(Cel.layer),
      ),
    );
    expect(verified).toBe(true);

    // Quickstart 5: Effectful Custom Functions
    const enabled = await Effect.runPromise(
      Cel.evaluate(
        `isFeatureEnabled("dark-mode", user.id)`,
        { user: { id: "usr_123" } },
        {
          functions: {
            isFeatureEnabled: (flag, userId) =>
              Effect.succeed(flag === "dark-mode" && userId === "usr_123"),
          },
        },
      ),
    );
    expect(enabled).toBe(true);

    // Quickstart 6: Execution Limits
    const allPositive = await Effect.runPromise(
      Cel.evaluate(`items.all(x, x > 0)`, { items: [1, 2, 3] }).pipe(
        distLimits.withLimits({
          maxExpressionLength: 2_048,
          maxAstDepth: 32,
          maxSteps: 1_000,
          maxCollectionSize: 500,
          maxStringLength: 8_192,
          maxRegexInputLength: 1_024,
        }),
      ),
    );
    expect(allPositive).toBe(true);

    // Quickstart 7: Tree-Shakeable Dialect Layers & Extensions
    const celCheck = await Effect.runPromise(
      distEngine.evaluate(`user.age >= 18`, { user: { age: 21 } }).pipe(Effect.provide(Cel.layer)),
    );
    expect(celCheck).toBe(true);

    const exprCheck = await Effect.runPromise(
      distEngine
        .evaluate(`items | sum()`, { items: [1, 2, 3] })
        .pipe(Effect.provide(ExprLang.layer)),
    );
    expect(exprCheck).toBe(6);

    const encoded = await Effect.runPromise(
      distEngine
        .evaluate(`toBase64(lowerAscii(msg))`, { msg: "Hello" })
        .pipe(
          Effect.provide(
            Cel.withExtensions(distStrings.StringsExtension, distEncoders.EncodersExtension),
          ),
        ),
    );
    expect(encoded).toBe("aGVsbG8=");

    const masked = await Effect.runPromise(
      distEngine
        .evaluate(`bitand(median(values), 7)`, { values: [3, 6, 9] })
        .pipe(
          Effect.provide(
            ExprLang.withExtensions(distMath.MathExtension, distCollections.CollectionsExtension),
          ),
        ),
    );
    expect(masked).toBe(6);

    // Quickstart 8: Root multi-dialect effect-expr & ExprFunctions layer
    const rootResult = await Effect.runPromise(
      distRoot.evaluate(`user.age >= 18`, { user: { age: 21 } }, { dialect: "cel" }),
    );
    expect(rootResult).toBe(true);

    const viaService = await Effect.runPromise(
      distRoot.evaluate(`greet(name)`, { name: "World" }, { dialect: "cel" }).pipe(
        Effect.provide(
          distRoot.Builtins.ExprFunctions.layer({
            greet: (name) => Effect.succeed(`Hello, ${String(name)}!`),
          }),
        ),
      ),
    );
    expect(viaService).toBe("Hello, World!");
  });
});
