#!/usr/bin/env node
/**
 * حارس حدود المعاملات في الراوترات (Forensic Wave 6) — يمنع تسرّب استدعاءات
 * `withTx(` و`requireDb(` الجديدة إلى طبقة الراوترات (`server/routers/**`).
 *
 * القاعدة (CLAUDE.md §٢):
 *   «الراوتر بلا منطق أعمال، والخدمة لا تقرأ ctx — تستقبل Actor { userId, branchId, role }».
 *   تملُّك المعاملة (`withTx`) أو مقبض القاعدة (`requireDb`) هو مسؤولية طبقة الخدمات
 *   (`server/services/**`) لا طبقة الراوترات.
 *
 * المِسنَنة تنازلية لكلّ ملفّ (`scripts/ratchet-core.mjs` + `scripts/router-tx-boundary-baseline.json`):
 *   • جميع الراوترات النظيفة مقفلة عند ٠ استدعاء مباشر لـ`withTx(` أو `requireDb(`.
 *   • الراوترات الإرثية المجمَّدة تنزل مع الترحيل التدريجي إلى `server/services/**` ولا ترتفع أبداً.
 *
 * الاستخدام:
 *   node scripts/check-router-tx-boundary.mjs
 *   node scripts/check-router-tx-boundary.mjs --selftest
 *   node scripts/check-router-tx-boundary.mjs --report
 *   node scripts/check-router-tx-boundary.mjs --update-baseline
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { assertMonotonicDescent, reportSlack } from "./ratchet-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const ROUTERS_DIR = path.join(REPO_ROOT, "server", "routers");
const BASELINE_PATH = path.join(__dirname, "router-tx-boundary-baseline.json");
const BASELINE_REL = "scripts/router-tx-boundary-baseline.json";

export const FORBIDDEN_ROUTER_TX_HELPERS = Object.freeze(["withTx", "requireDb"]);
const FORBIDDEN_SET = new Set(FORBIDDEN_ROUTER_TX_HELPERS);

/**
 * يرصد جميع استدعاءات `withTx(` و`requireDb(` المباشرة (بما فيها الأسماء المستعارة
 * عبر `import { withTx as runTx }` أو الاستدعاء عبر namespace مثل `txMod.withTx(...)`)
 * داخل شيفرة راوتر واحد باستعمال شجرة AST الرسمية لـTypeScript، مع تجاهل التعليقات
 * والنصوص الحرفية وتعبيرات الأنواع الممحيّة.
 *
 * @param {string} source
 * @param {string} [fileName]
 * @returns {Array<{ helper: "withTx" | "requireDb", callee: string, line: number }>}
 */
export function detectRouterTxBoundaryViolations(source, fileName = "router.ts") {
  const sf = ts.createSourceFile(
    fileName,
    String(source ?? ""),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  /** @type {Map<string, "withTx" | "requireDb">} */
  const aliasToHelper = new Map([
    ["withTx", "withTx"],
    ["requireDb", "requireDb"],
  ]);

  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      stmt.importClause &&
      !stmt.importClause.isTypeOnly &&
      stmt.importClause.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) {
        if (el.isTypeOnly) continue;
        const importedName = (el.propertyName ?? el.name).text;
        if (FORBIDDEN_SET.has(importedName)) {
          aliasToHelper.set(
            el.name.text,
            /** @type {"withTx" | "requireDb"} */ (importedName),
          );
        }
      }
    }
  }

  /** @type {Array<{ helper: "withTx" | "requireDb", callee: string, line: number }>} */
  const violations = [];

  const visit = (node) => {
    if (ts.isTypeNode(node)) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr) && aliasToHelper.has(expr.text)) {
        const { line } = sf.getLineAndCharacterOfPosition(expr.getStart(sf));
        violations.push({
          helper: /** @type {"withTx" | "requireDb"} */ (aliasToHelper.get(expr.text)),
          callee: expr.text,
          line: line + 1,
        });
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        FORBIDDEN_SET.has(expr.name.text)
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(expr.name.getStart(sf));
        violations.push({
          helper: /** @type {"withTx" | "requireDb"} */ (expr.name.text),
          callee: expr.getText(sf),
          line: line + 1,
        });
      } else if (
        ts.isElementAccessExpression(expr) &&
        expr.argumentExpression &&
        ts.isStringLiteralLike(expr.argumentExpression) &&
        FORBIDDEN_SET.has(expr.argumentExpression.text)
      ) {
        const { line } = sf.getLineAndCharacterOfPosition(expr.getStart(sf));
        violations.push({
          helper: /** @type {"withTx" | "requireDb"} */ (expr.argumentExpression.text),
          callee: expr.getText(sf),
          line: line + 1,
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

/**
 * يقيّم خريطة أعداد الاستدعاءات الفعلية مقابل خط الأساس التنازلي.
 *
 * @param {{
 *   actualCounts: Record<string, number> | Map<string, number>,
 *   detailByFile?: Map<string, Array<{ helper: string, callee: string, line: number }>>,
 *   baseline: Record<string, number>,
 * }} params
 */
export function evaluateRouterTxBoundaryBaseline({
  actualCounts,
  detailByFile = new Map(),
  baseline,
}) {
  const entries =
    actualCounts instanceof Map
      ? [...actualCounts.entries()]
      : Object.entries(actualCounts ?? {});
  const sortedEntries = entries
    .filter(([, count]) => Number(count) > 0)
    .sort(([a], [b]) => a.localeCompare(b));

  const invalidBaselineKeys = Object.keys(baseline ?? {}).filter(
    (key) =>
      !key.startsWith("server/routers/") ||
      /\.(?:test|spec)\.ts$/.test(key) ||
      key.includes("/__tests__/") ||
      !Number.isInteger(baseline[key]) ||
      baseline[key] <= 0,
  );

  const violations = [];
  for (const [rel, count] of sortedEntries) {
    const allowed = Number(baseline?.[rel] ?? 0);
    if (count > allowed) {
      violations.push({
        rel,
        count,
        allowed,
        hits: detailByFile.get(rel) ?? [],
      });
    }
  }

  return {
    ok: invalidBaselineKeys.length === 0 && violations.length === 0,
    invalidBaselineKeys,
    violations,
    sortedEntries,
  };
}

function* walkRouterFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      yield* walkRouterFiles(full);
    } else if (
      entry.isFile() &&
      /\.ts$/.test(entry.name) &&
      !/\.(?:test|spec)\.ts$/.test(entry.name)
    ) {
      yield full;
    }
  }
}

export function runSelfTest({ quiet = false } = {}) {
  const fails = [];
  const eq = (label, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      fails.push(
        `${label}: توقّعنا ${JSON.stringify(want)} فجاء ${JSON.stringify(got)}`,
      );
    }
  };

  eq(
    "يقبل الراوتر النظيف المفوِّض للخدمة",
    detectRouterTxBoundaryViolations(
      `import { createSale } from "../services/saleService";
       export const cleanRouter = {
         create: async ({ input, ctx }) => createSale(input, ctx.actor),
       };`,
    ).length,
    0,
  );

  eq(
    "يرصد استدعاء withTx المباشر",
    detectRouterTxBoundaryViolations(
      `import { withTx } from "../services/tx";
       export async function handler() {
         return withTx(async (tx) => tx);
       }`,
    ).map((h) => h.helper),
    ["withTx"],
  );

  eq(
    "يرصد استدعاء requireDb المباشر",
    detectRouterTxBoundaryViolations(
      `import { requireDb } from "../services/tx";
       export function readRows() {
         const db = requireDb();
         return db;
       }`,
    ).map((h) => h.helper),
    ["requireDb"],
  );

  eq(
    "يرصد الأسماء المستعارة واستدعاءات الكائنات (alias + namespace)",
    detectRouterTxBoundaryViolations(
      `import { withTx as runInTx } from "../services/tx";
       import * as txNs from "../services/tx";
       export async function handler() {
         await runInTx(async () => {});
         return txNs.requireDb();
       }`,
    ).map((h) => h.helper),
    ["withTx", "requireDb"],
  );

  eq(
    "يتجاهل التعليقات والنصوص الحرفية وتعبيرات الأنواع الممحيّة",
    detectRouterTxBoundaryViolations(
      `import type { Actor } from "../services/tx";
       // await withTx(async (tx) => tx);
       /* const db = requireDb(); */
       type DbHandle = ReturnType<typeof import("../services/tx").requireDb>;
       const note = "withTx(tx) and requireDb() must live in services";
       export const actorName = (a: Actor) => a.userId + note.length;`,
    ).length,
    0,
  );

  const cleanEval = evaluateRouterTxBoundaryBaseline({
    actualCounts: { "server/routers/legacyRouter.ts": 2 },
    baseline: { "server/routers/legacyRouter.ts": 2 },
  });
  eq("يقبل الراوتر الإرثي ضمن سقفه دون تجاوز", cleanEval.ok, true);

  const newLeakEval = evaluateRouterTxBoundaryBaseline({
    actualCounts: {
      "server/routers/cleanRouter.ts": 1,
      "server/routers/legacyRouter.ts": 2,
    },
    baseline: { "server/routers/legacyRouter.ts": 2 },
  });
  eq("يرفض أي راوتر نظيف يدخل إليه withTx/requireDb جديد", newLeakEval.ok, false);
  eq(
    "يحدد الراوتر المخالف بدقة",
    newLeakEval.violations.map((v) => v.rel),
    ["server/routers/cleanRouter.ts"],
  );

  const spikeEval = evaluateRouterTxBoundaryBaseline({
    actualCounts: { "server/routers/legacyRouter.ts": 3 },
    baseline: { "server/routers/legacyRouter.ts": 2 },
  });
  eq("يرفض ارتفاع العدد في راوتر إرثي قائم", spikeEval.ok, false);

  if (fails.length > 0) {
    console.error("✗ الاختبار الذاتيّ لحارس حدود معاملات الراوترات فشل:");
    for (const f of fails) console.error(`  - ${f}`);
    throw new Error(`ROUTER_TX_BOUNDARY_SELFTEST_FAILED: ${fails.join("; ")}`);
  }
  if (!quiet) {
    console.log(
      "✓ الاختبار الذاتيّ لحارس حدود معاملات الراوترات (check-router-tx-boundary): سليم.",
    );
  }
}

function main(argv = process.argv.slice(2)) {
  const selftestOnly = argv.includes("--selftest");
  const updateBaseline = argv.includes("--update-baseline");
  const reportOnly = argv.includes("--report");

  runSelfTest({ quiet: !selftestOnly });
  if (selftestOnly) return;

  const actualMap = new Map();
  const detailByFile = new Map();
  let routerCount = 0;

  for (const fullPath of walkRouterFiles(ROUTERS_DIR)) {
    routerCount += 1;
    const rel = path.relative(REPO_ROOT, fullPath).replace(/\\/g, "/");
    const src = readFileSync(fullPath, "utf8");
    const hits = detectRouterTxBoundaryViolations(src, rel);
    if (hits.length > 0) {
      actualMap.set(rel, hits.length);
      detailByFile.set(rel, hits);
    }
  }

  const sortedEntries = [...actualMap.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  );

  if (updateBaseline) {
    const obj = Object.fromEntries(sortedEntries);
    writeFileSync(BASELINE_PATH, JSON.stringify(obj, null, 2) + "\n", "utf8");
    const total = sortedEntries.reduce((s, [, n]) => s + n, 0);
    console.log(
      `✓ حُدِّث ${BASELINE_REL}: ${sortedEntries.length} راوتراً إرثياً (${total} استدعاء withTx/requireDb) من أصل ${routerCount} راوتر.`,
    );
    return;
  }

  if (!existsSync(BASELINE_PATH)) {
    console.error(`✗ ملفّ خطّ الأساس مفقود: ${BASELINE_REL}`);
    process.exit(1);
  }

  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  const evaluation = evaluateRouterTxBoundaryBaseline({
    actualCounts: actualMap,
    detailByFile,
    baseline,
  });

  if (evaluation.invalidBaselineKeys.length > 0) {
    console.error(
      `✗ مفاتيح غير صالحة في ${BASELINE_REL}: ${evaluation.invalidBaselineKeys.join(", ")}`,
    );
    process.exit(1);
  }

  const descent = assertMonotonicDescent({
    baselinePath: BASELINE_REL,
    baseline,
    label: "حدود معاملات الراوترات (check-router-tx-boundary)",
  });

  if (reportOnly) {
    const total = sortedEntries.reduce((s, [, n]) => s + n, 0);
    console.log(
      `تقرير حدود المعاملات (server/routers/**): ${routerCount - sortedEntries.length}/${routerCount} راوتر نظيف (٠ withTx/requireDb مباشر) · ${sortedEntries.length} راوتر إرثي (${total} استدعاء).`,
    );
    return;
  }

  if (!descent.ok || !evaluation.ok) {
    if (!descent.ok) {
      console.error(descent.message);
    }
    if (evaluation.violations.length > 0) {
      console.error(
        `✗ انتهاك حدود المعاملات في server/routers/** (${evaluation.violations.length} راوتر يتجاوز خطّ الأساس):`,
      );
      for (const v of evaluation.violations) {
        const summary = v.hits
          .map((h) => `${h.helper}@L${h.line}`)
          .join(", ");
        console.error(
          `  - ${v.rel}: ${v.count} استدعاء مباشر (المسموح في الأساس: ${v.allowed}) ← [${summary}]`,
        );
      }
      console.error(
        "\nالقاعدة (CLAUDE.md §٢): الراوتر لا يستدعي withTx( أو requireDb( مباشرةً؛ فوِّض المعاملة والاستعلام إلى دالة خدمة في server/services/**.",
      );
    }
    process.exit(1);
  }

  const slack = reportSlack({
    actual: actualMap,
    baseline,
    label: "حدود معاملات الراوترات (check-router-tx-boundary)",
    updateHint: "node scripts/check-router-tx-boundary.mjs --update-baseline",
  });
  const totalFrozen = Object.values(baseline).reduce(
    (s, n) => s + Number(n),
    0,
  );
  console.log(
    `✓ حدود معاملات الراوترات: ${routerCount - sortedEntries.length}/${routerCount} راوتر عند ٠ withTx/requireDb مباشر (${sortedEntries.length} إرثي مجمَّد عند ${totalFrozen}).`,
  );
  if (slack.total > 0) {
    console.log(slack.message);
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
