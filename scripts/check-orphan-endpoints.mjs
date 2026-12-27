#!/usr/bin/env node
// حارِس CI — يَمنَع تراكم إجراءات tRPC «يتيمة» (مُركَّبة في appRouter بلا أيّ مستهلك واجهيّ).
//
// تحسين بنيوي (إغلاق النقاط العمياء الأربع):
//   ١) يقرأ المسارات المنقطة الكاملة من الكتالوج المولَّد `shared/operationPermissionCatalog.part*.generated.ts`
//      فيشمل المجلدات الفرعية (`digitalCards/*`)، والبناة المحليين (`treasuryRead`/`treasuryWrite`/`giftsWrite`)،
//      وأي عمق مسافة بادئة.
//   ٢) يطابق المسار المنقط الكامل (`router.subRouter.proc`) مع استدعاءات `trpc.<path>.(useQuery|useMutation|...)`
//      و`utils(.client)?.<path>` في `client/src/**` فلا يعفي `storeAdmin.banners.list` يتيمَ `storeAdmin.customers.list`،
//      ولا يخلط سلاسل الصلاحيات النصية `can("...")` بالاستدعاءات الفعلية.

import { readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..");
const BASELINE_PATH = path.join(__dirname, "orphan-endpoints-baseline.json");

// (١) قراءة جميع المسارات الخادمية المولَّدة من AST الراوترات (1,523 مساراً منقطاً كاملاً).
const sharedDir = path.join(REPO, "shared");
const catalogFiles = readdirSync(sharedDir)
  .filter((f) => /^operationPermissionCatalog\.part\d+\.generated\.ts$/.test(f))
  .sort();

const serverPaths = new Set();
for (const file of catalogFiles) {
  const src = readFileSync(path.join(sharedDir, file), "utf8");
  for (const m of src.matchAll(/"path":"([^"]+)"/g)) {
    serverPaths.add(m[1]);
  }
}

// (٢) جمع المسارات المنقطة المستدعاة فعلياً عبر trpc / utils في client/src (غير الاختبارية).
const TERMINAL_TRPC_METHODS = new Set([
  "useQuery",
  "useSuspenseQuery",
  "useInfiniteQuery",
  "useMutation",
  "useSubscription",
  "query",
  "mutate",
  "mutateAsync",
  "fetch",
  "prefetch",
  "ensureData",
  "invalidate",
  "cancel",
  "refetch",
  "reset",
  "setData",
  "getData",
  "setInfiniteData",
  "getInfiniteData",
]);

const usedPaths = new Set();

function recordClientChain(chain) {
  const parts = chain.split(".").filter(Boolean);
  if (parts.length < 2) return;
  // قصّ ذيل دوال React Query / tRPC فقط ما دام المسار الحالي ليس إجراءً خادمياً مسجّلاً بذاته (مثل sales.cancel).
  while (
    parts.length > 1 &&
    !serverPaths.has(parts.join(".")) &&
    TERMINAL_TRPC_METHODS.has(parts[parts.length - 1])
  ) {
    parts.pop();
  }
  const candidate = parts.join(".");
  if (serverPaths.has(candidate)) {
    usedPaths.add(candidate);
    return;
  }
  // في حال تمرير كائن راوتر فرعي لمتغير محلي، نسجّل بادئته المطابقة إن طابقت إجراءً مسجّلاً.
  for (let len = parts.length - 1; len >= 2; len--) {
    const prefix = parts.slice(0, len).join(".");
    if (serverPaths.has(prefix)) {
      usedPaths.add(prefix);
      return;
    }
  }
}

function walkClient(dir) {
  for (const name of readdirSync(dir)) {
    const fp = path.join(dir, name);
    const st = statSync(fp);
    if (st.isDirectory()) {
      if (name === "__tests__") continue;
      walkClient(fp);
    } else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".test.ts") && !name.endsWith(".test.tsx")) {
      const src = readFileSync(fp, "utf8");
      for (const m of src.matchAll(/\b(?:trpc|trpcClient|utils(?:\.client)?)\.((?:[A-Za-z0-9_]+\.)*[A-Za-z0-9_]+)/g)) {
        recordClientChain(m[1]);
      }
    }
  }
}
walkClient(path.join(REPO, "client", "src"));

// استعلامات/طفرات تُستدعى عبر عميل داخلي أو بوابات أجهزة/تكامل خارج client/src المباشر إن وُجدت في server/client helpers:
const orphans = [...serverPaths].filter((p) => !usedPaths.has(p)).sort();

if (process.argv.includes("--update")) {
  writeFileSync(
    BASELINE_PATH,
    JSON.stringify(
      {
        generatedNote:
          "يتامى قائمون مسموحون مؤقّتاً (مسار منقط كامل من الكتالوج المولَّد) — قلّصها بحذف الميت أو وصله بواجهة. لا تُوسِّعها.",
        orphans,
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  console.log(`✓ حُدِّث خطّ الأساس الكامل: ${orphans.length} إجراءً يتيماً.`);
  process.exit(0);
}

const baseline = existsSync(BASELINE_PATH)
  ? new Set(JSON.parse(readFileSync(BASELINE_PATH, "utf8")).orphans)
  : new Set();
const newOrphans = orphans.filter((o) => !baseline.has(o));

if (newOrphans.length) {
  console.error("✗ حارِس اليتامى: إجراءات tRPC جديدة بلا مستهلك واجهيّ (خرق DoD — خلفية بلا واجهة):");
  for (const o of newOrphans) console.error("  " + o);
  console.error(
    `\n${newOrphans.length} يتيمٌ جديد. أكمِل الشريحة (اربط الإجراء بواجهة) أو احذفه. إن كان مقصوداً مؤقّتاً حدّث الأساس بـ node scripts/check-orphan-endpoints.mjs --update وبرّره في المراجعة.`,
  );
  process.exit(1);
}
console.log(`✓ حارِس اليتامى: لا إجراءات خادمية يتيمة جديدة (${orphans.length} ضمن خطّ الأساس: ${baseline.size}).`);
