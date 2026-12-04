#!/usr/bin/env node
/**
 * Reproducible bundle-size and runtime performance benchmark comparing
 * `effect-expr` against leading JavaScript CEL & expression engines.
 *
 * Usage:
 *   pnpm run bench
 *   pnpm run bench -- --refresh   # reinstall competitor packages
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, platform, release } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { rolldown } from "rolldown";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const cacheDir = join(rootDir, ".bench-cache");
const refresh = process.argv.includes("--refresh");

const COMPETITORS = [
  "@marcbachmann/cel-js",
  "@bufbuild/cel",
  "expr-eval",
  "jexl",
  "filtrex",
];

function ensureBuilt() {
  if (!existsSync(join(rootDir, "dist", "index.js"))) {
    console.error("Building effect-expr...");
    execSync("pnpm build", { cwd: rootDir, stdio: "inherit" });
  }
}

function ensureCompetitors() {
  if (refresh && existsSync(cacheDir)) {
    rmSync(cacheDir, { recursive: true, force: true });
  }
  const marker = join(cacheDir, "node_modules", "@marcbachmann", "cel-js", "package.json");
  if (!existsSync(marker)) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(
      join(cacheDir, "package.json"),
      JSON.stringify({ name: "effect-expr-bench-cache", private: true, type: "module" }, null, 2),
    );
    console.error(`Installing benchmark competitors into .bench-cache/...`);
    execSync(`npm install --no-audit --no-fund ${COMPETITORS.join(" ")}`, {
      cwd: cacheDir,
      stdio: "inherit",
    });
  }
}

function readVersion(pkgName, baseDir = cacheDir) {
  const pkgPath = join(baseDir, "node_modules", ...pkgName.split("/"), "package.json");
  return JSON.parse(readFileSync(pkgPath, "utf8")).version;
}

async function measureBundle(input, external = []) {
  const bundle = await rolldown({
    input,
    platform: "browser",
    external,
    onwarn() {},
  });
  try {
    const out = await bundle.generate({ format: "esm", minify: true });
    const code = out.output
      .filter((chunk) => chunk.type === "chunk")
      .map((chunk) => chunk.code)
      .join("\n");
    const raw = Buffer.byteLength(code, "utf8");
    const gzip = gzipSync(code, { level: 9 }).byteLength;
    return { raw, gzip };
  } finally {
    await bundle.close();
  }
}

async function measurePackageBundle(pkgName) {
  const entry = join(cacheDir, `_entry_${pkgName.replace(/[^a-z0-9]/gi, "_")}.mjs`);
  writeFileSync(entry, `export * from ${JSON.stringify(pkgName)};\n`);
  try {
    return await measureBundle(entry, []);
  } finally {
    rmSync(entry, { force: true });
  }
}

function benchSync(name, fn, expected, warmupMs = 200, runMs = 500) {
  const check = fn();
  if (check !== expected) {
    throw new Error(`${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(check)}`);
  }
  const warmEnd = performance.now() + warmupMs;
  while (performance.now() < warmEnd) {
    fn();
  }
  let ops = 0;
  const start = performance.now();
  const end = start + runMs;
  while (performance.now() < end) {
    for (let i = 0; i < 64; i++) {
      fn();
    }
    ops += 64;
  }
  const elapsedMs = performance.now() - start;
  const opsPerSec = Math.round((ops / elapsedMs) * 1000);
  const usPerOp = (elapsedMs * 1000) / ops;
  return { opsPerSec, usPerOp };
}

function fmtKB(bytes) {
  return `${(bytes / 1024).toFixed(1)} kB`;
}

function fmtOps(ops) {
  if (ops == null) return "—";
  return ops.toLocaleString("en-US");
}

function fmtUs(us) {
  if (us == null) return "—";
  return `${us.toFixed(2)} µs`;
}

async function main() {
  ensureBuilt();
  ensureCompetitors();

  const selfPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
  const versions = {
    "effect-expr": selfPkg.version,
    ...Object.fromEntries(COMPETITORS.map((p) => [p, readVersion(p)])),
  };

  // --- 1. Bundle Sizes (Rolldown browser ESM, minified + gzip) ---
  const effectExternal = [/^effect(\/.*)?$/];
  const sizeRows = [
    {
      name: `\`effect-expr/Engine\` (core only)`,
      version: versions["effect-expr"],
      notes: "Peer `effect` externalized; zero dialect builtins",
      ...(await measureBundle(join(rootDir, "dist", "Engine.js"), effectExternal)),
    },
    {
      name: `\`effect-expr/cel\``,
      version: versions["effect-expr"],
      notes: "Peer `effect` externalized; CEL only (tree-shaken)",
      ...(await measureBundle(join(rootDir, "dist", "Cel.js"), effectExternal)),
    },
    {
      name: `\`effect-expr/expr-lang\``,
      version: versions["effect-expr"],
      notes: "Peer `effect` externalized; expr-lang only (tree-shaken)",
      ...(await measureBundle(join(rootDir, "dist", "ExprLang.js"), effectExternal)),
    },
    {
      name: `\`effect-expr\` (both dialects)`,
      version: versions["effect-expr"],
      notes: "Peer `effect` externalized; CEL + expr-lang",
      ...(await measureBundle(join(rootDir, "dist", "index.js"), effectExternal)),
    },
    {
      name: `\`@marcbachmann/cel-js\``,
      version: versions["@marcbachmann/cel-js"],
      notes: "Standalone CEL engine",
      ...(await measurePackageBundle("@marcbachmann/cel-js")),
    },
    {
      name: `\`@bufbuild/cel\``,
      version: versions["@bufbuild/cel"],
      notes: "Includes `@bufbuild/protobuf` dependency",
      ...(await measurePackageBundle("@bufbuild/cel")),
    },
    {
      name: `\`expr-eval\``,
      version: versions["expr-eval"],
      notes: "Standalone math/expr evaluator (no CEL)",
      ...(await measurePackageBundle("expr-eval")),
    },
    {
      name: `\`jexl\``,
      version: versions["jexl"],
      notes: "Standalone expression language (no CEL)",
      ...(await measurePackageBundle("jexl")),
    },
    {
      name: `\`filtrex\``,
      version: versions["filtrex"],
      notes: "Standalone filter compiler (uses `new Function`, no CEL)",
      ...(await measurePackageBundle("filtrex")),
    },
  ];

  // --- 2. Runtime Performance ---
  const Effect = await import("effect/Effect");
  const { Cel } = await import(pathToFileURL(join(rootDir, "dist", "Cel.js")).href);
  const { ExprLang } = await import(pathToFileURL(join(rootDir, "dist", "ExprLang.js")).href);

  const celJs = await import(
    pathToFileURL(join(cacheDir, "node_modules", "@marcbachmann", "cel-js", "index.js")).href
  ).catch(async () => {
    const pkg = JSON.parse(
      readFileSync(join(cacheDir, "node_modules", "@marcbachmann", "cel-js", "package.json"), "utf8"),
    );
    const entry = pkg.exports?.["."]?.import ?? pkg.module ?? pkg.main;
    return import(pathToFileURL(join(cacheDir, "node_modules", "@marcbachmann", "cel-js", entry)).href);
  });

  const bufCelPkg = JSON.parse(
    readFileSync(join(cacheDir, "node_modules", "@bufbuild", "cel", "package.json"), "utf8"),
  );
  const bufCelEntry = bufCelPkg.exports?.["."]?.import ?? bufCelPkg.exports?.["."]?.default ?? bufCelPkg.main;
  const bufCel = await import(
    pathToFileURL(join(cacheDir, "node_modules", "@bufbuild", "cel", bufCelEntry)).href
  );

  const exprEvalPkg = JSON.parse(
    readFileSync(join(cacheDir, "node_modules", "expr-eval", "package.json"), "utf8"),
  );
  const exprEvalEntry = exprEvalPkg.module ?? exprEvalPkg.main;
  const exprEvalMod = await import(
    pathToFileURL(join(cacheDir, "node_modules", "expr-eval", exprEvalEntry)).href
  );
  const ExprEvalParser = exprEvalMod.Parser ?? exprEvalMod.default?.Parser;

  const jexlPkg = JSON.parse(
    readFileSync(join(cacheDir, "node_modules", "jexl", "package.json"), "utf8"),
  );
  const jexlMod = await import(
    pathToFileURL(join(cacheDir, "node_modules", "jexl", jexlPkg.main)).href
  );
  const jexl = jexlMod.default ?? jexlMod;

  const filtrexPkg = JSON.parse(
    readFileSync(join(cacheDir, "node_modules", "filtrex", "package.json"), "utf8"),
  );
  const filtrexEntry = filtrexPkg.module ?? filtrexPkg.main;
  const filtrexMod = await import(
    pathToFileURL(join(cacheDir, "node_modules", "filtrex", filtrexEntry)).href
  );
  const compileExpression = filtrexMod.compileExpression ?? filtrexMod.default?.compileExpression;

  // Workloads
  const arithCtx = { age: 25, score: 65 };
  const nestedCtx = { user: { role: "admin", active: true, tier: 3 } };
  const coldCtx = { price: 40, qty: 3, discount: 0.1 };
  const macroCtx = {
    items: [
      { active: true, price: 20 },
      { active: false, price: 99 },
      { active: true, price: 75 },
    ],
  };

  // Pre-compile (use float literals so strict-int64 CEL engines accept plain JS numbers)
  const arithExpr = "age >= 18.0 && score * 2.0 > 100.0";
  const nestedExpr = 'user.role == "admin" && user.active && user.tier >= 2.0';
  const coldExpr = "price * qty * (1.0 - discount) > 100.0";
  const celMacroExpr = "items.filter(x, x.active).exists(x, x.price > 50.0)";
  const exprMacroExpr = "items | filter(#.active) | any(#.price > 50.0)";

  const effectCelArith = Effect.runSync(Cel.compile(arithExpr));
  const effectCelNested = Effect.runSync(Cel.compile(nestedExpr));
  const effectCelMacro = Effect.runSync(Cel.compile(celMacroExpr));

  const effectExprArith = Effect.runSync(ExprLang.compile(arithExpr));
  const effectExprNested = Effect.runSync(ExprLang.compile(nestedExpr));
  const effectExprMacro = Effect.runSync(ExprLang.compile(exprMacroExpr));

  const celJsArith = celJs.parse(arithExpr);
  const celJsNested = celJs.parse(nestedExpr);
  const celJsMacro = celJs.parse(celMacroExpr);

  const bufEnv = bufCel.celEnv();
  const bufArith = bufCel.plan(bufEnv, bufCel.parse(arithExpr));
  const bufNested = bufCel.plan(bufEnv, bufCel.parse(nestedExpr));
  const bufMacro = bufCel.plan(bufEnv, bufCel.parse(celMacroExpr));

  const exprEvalParser = new ExprEvalParser();
  const exprEvalArith = exprEvalParser.parse("age >= 18.0 and score * 2.0 > 100.0");
  const exprEvalNested = exprEvalParser.parse(
    'user.role == "admin" and user.active and user.tier >= 2.0',
  );

  const jexlArith = jexl.compile(arithExpr);
  const jexlNested = jexl.compile(nestedExpr);

  const filtrexArith = compileExpression("age >= 18.0 and score * 2.0 > 100.0");

  const perfRows = [
    {
      name: "`effect-expr/cel`",
      arith: benchSync("effect-expr/cel arith", () => Effect.runSync(effectCelArith.evaluate(arithCtx)), true),
      nested: benchSync("effect-expr/cel nested", () => Effect.runSync(effectCelNested.evaluate(nestedCtx)), true),
      cold: benchSync(
        "effect-expr/cel cold",
        () => Effect.runSync(Cel.evaluate(coldExpr, coldCtx)),
        true,
      ),
      macro: benchSync("effect-expr/cel macro", () => Effect.runSync(effectCelMacro.evaluate(macroCtx)), true),
    },
    {
      name: "`effect-expr/expr-lang`",
      arith: benchSync("effect-expr/expr-lang arith", () => Effect.runSync(effectExprArith.evaluate(arithCtx)), true),
      nested: benchSync("effect-expr/expr-lang nested", () => Effect.runSync(effectExprNested.evaluate(nestedCtx)), true),
      cold: benchSync(
        "effect-expr/expr-lang cold",
        () => Effect.runSync(ExprLang.evaluate(coldExpr, coldCtx)),
        true,
      ),
      macro: benchSync("effect-expr/expr-lang macro", () => Effect.runSync(effectExprMacro.evaluate(macroCtx)), true),
    },
    {
      name: "`@marcbachmann/cel-js`",
      arith: benchSync("cel-js arith", () => celJsArith(arithCtx), true),
      nested: benchSync("cel-js nested", () => celJsNested(nestedCtx), true),
      cold: benchSync("cel-js cold", () => celJs.evaluate(coldExpr, coldCtx), true),
      macro: benchSync("cel-js macro", () => celJsMacro(macroCtx), true),
    },
    {
      name: "`@bufbuild/cel`",
      arith: benchSync("buf-cel arith", () => bufArith(arithCtx), true),
      nested: benchSync("buf-cel nested", () => bufNested(nestedCtx), true),
      cold: benchSync(
        "buf-cel cold",
        () => bufCel.plan(bufEnv, bufCel.parse(coldExpr))(coldCtx),
        true,
      ),
      macro: benchSync("buf-cel macro", () => bufMacro(macroCtx), true),
    },
    {
      name: "`expr-eval`",
      arith: benchSync("expr-eval arith", () => exprEvalArith.evaluate(arithCtx), true),
      nested: benchSync("expr-eval nested", () => exprEvalNested.evaluate(nestedCtx), true),
      cold: benchSync("expr-eval cold", () => exprEvalParser.evaluate(coldExpr, coldCtx), true),
      macro: null,
    },
    {
      name: "`jexl`",
      arith: benchSync("jexl arith", () => jexlArith.evalSync(arithCtx), true),
      nested: benchSync("jexl nested", () => jexlNested.evalSync(nestedCtx), true),
      cold: benchSync("jexl cold", () => jexl.evalSync(coldExpr, coldCtx), true),
      macro: null,
    },
    {
      name: "`filtrex`",
      arith: benchSync("filtrex arith", () => Boolean(filtrexArith(arithCtx)), true),
      nested: null,
      cold: benchSync("filtrex cold", () => Boolean(compileExpression(coldExpr)(coldCtx)), true),
      macro: null,
    },
  ];

  // --- Print Markdown Report ---
  const cpuModel = cpus()[0]?.model ?? "unknown CPU";
  console.log(`# effect-expr Benchmark Report\n`);
  console.log(`- **Node:** ${process.version}`);
  console.log(`- **OS:** ${platform()} ${release()}`);
  console.log(`- **CPU:** ${cpuModel}`);
  console.log(
    `- **Versions:** effect-expr@${versions["effect-expr"]}, @marcbachmann/cel-js@${versions["@marcbachmann/cel-js"]}, @bufbuild/cel@${versions["@bufbuild/cel"]}, expr-eval@${versions["expr-eval"]}, jexl@${versions["jexl"]}, filtrex@${versions["filtrex"]}\n`,
  );

  console.log(`## Browser Bundle Size (Rolldown ESM, minified + gzip)\n`);
  console.log(`| Package / Entrypoint | Version | Minified | Gzip | Notes |`);
  console.log(`| --- | --- | ---: | ---: | --- |`);
  for (const r of sizeRows) {
    console.log(`| ${r.name} | \`${r.version}\` | ${fmtKB(r.raw)} | ${fmtKB(r.gzip)} | ${r.notes} |`);
  }

  console.log(`\n## Runtime Throughput (ops/sec, higher is better)\n`);
  console.log(`| Engine | Arith/Logic (compiled) | Nested Props (compiled) | Cold Parse + Eval | List Macro (compiled) |`);
  console.log(`| --- | ---: | ---: | ---: | ---: |`);
  for (const r of perfRows) {
    console.log(
      `| ${r.name} | ${fmtOps(r.arith?.opsPerSec)} (${fmtUs(r.arith?.usPerOp)}) | ${r.nested ? `${fmtOps(r.nested.opsPerSec)} (${fmtUs(r.nested.usPerOp)})` : "—"} | ${fmtOps(r.cold?.opsPerSec)} (${fmtUs(r.cold?.usPerOp)}) | ${r.macro ? `${fmtOps(r.macro.opsPerSec)} (${fmtUs(r.macro.usPerOp)})` : "—"} |`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
