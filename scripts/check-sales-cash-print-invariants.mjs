#!/usr/bin/env node
/**
 * حارس التحصين الدائم لمطبوعات المبيعات والاستقبال والتوريد والقبض وسياسة الدفع التشغيلية.
 *
 * يفحص ٤ ثوابت تشغيلية ومعمارية:
 *  ١) منع تسريب قيم قاعدة البيانات الإنجليزية الخام (${r.paymentMethod} / ${r.cashBucket} / ${line.paymentMethod})
 *     في إيصال التوريد (printRemittanceReceipt.ts)، وإلزام تعريبها عبر formatPaymentMethodLabelAr و formatCashContainerLabelAr.
 *  ٢) إلزام حسابات المال بـ Decimal / D في إيصالي تسوية كشف الشركة والتوريد
 *     (printCompanyStatementReceipt.ts و printRemittanceReceipt.ts) ومنع Number(...) / parseFloat(...) على المبالغ.
 *  ٣) إلزام رسالة إسناد المندوب على واتساب (whatsapp.ts -> buildCourierAssignmentMessage) بحراسة
 *     حالات التوصيل المجاني/المدفوع مسبقاً (SHOP / COUNTER / deliveryFree) مع تنبيه صريح بعدم التحصيل من الزبون.
 *  ٤) بقاء السياسة التشغيلية لطرق الدفع POS_ENABLED_PAYMENT_METHODS محصورةً بصرامة في ["CASH", "CARD"].
 *
 * الاستخدام:
 *   node scripts/check-sales-cash-print-invariants.mjs --selftest
 *   node scripts/check-sales-cash-print-invariants.mjs
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//")) return "";
      const idx = line.indexOf("//");
      if (idx === -1) return line;
      // لا تقتطع روابط http:// أو https:// داخل النصوص
      if (idx > 0 && line[idx - 1] === ":") return line;
      return line.slice(0, idx);
    })
    .join("\n");
}

export function checkRemittanceReceiptSource(source, fileLabel = "client/src/components/delivery/printRemittanceReceipt.ts") {
  const clean = stripComments(source);
  const violations = [];

  const rawInterpolationPatterns = [
    {
      label: "raw ${r.paymentMethod} interpolation",
      re: /\$\{\s*r\.paymentMethod\s*\}/,
    },
    {
      label: "raw ${r.cashBucket} interpolation",
      re: /\$\{\s*r\.cashBucket\s*\}/,
    },
    {
      label: "raw ${line.paymentMethod} interpolation",
      re: /\$\{\s*line\.paymentMethod\s*\}/,
    },
  ];

  for (const pat of rawInterpolationPatterns) {
    if (pat.re.test(clean)) {
      violations.push({
        file: fileLabel,
        rule: "REMITTANCE_NO_RAW_ENGLISH_ENUM",
        detail: `تسريب قيمة خام بلا تعريب في إيصال التوريد: ${pat.label}`,
      });
    }
  }

  if (!/\bformatPaymentMethodLabelAr\s*\(/.test(clean)) {
    violations.push({
      file: fileLabel,
      rule: "REMITTANCE_MISSING_METHOD_FORMATTER",
      detail: "إيصال التوريد يجب أن يستخدم formatPaymentMethodLabelAr لتعريب طريقة الدفع.",
    });
  }
  if (!/\bformatCashContainerLabelAr\s*\(/.test(clean)) {
    violations.push({
      file: fileLabel,
      rule: "REMITTANCE_MISSING_BUCKET_FORMATTER",
      detail: "إيصال التوريد يجب أن يستخدم formatCashContainerLabelAr لتعريب وعاء النقد.",
    });
  }

  return violations;
}

export function checkSettlementDecimalMath(source, fileLabel) {
  const clean = stripComments(source);
  const violations = [];

  if (!/\b(?:Decimal|D)\b/.test(clean)) {
    violations.push({
      file: fileLabel,
      rule: "SETTLEMENT_MISSING_DECIMAL",
      detail: "باني مطبوع التسوية/التوريد يجب أن يستخدم Decimal / D لحسابات المبالغ.",
    });
  }

  const floatMoneyRe = /\b(?:Number|parseFloat)\s*\(/g;
  let match;
  while ((match = floatMoneyRe.exec(clean)) !== null) {
    const snippet = clean.slice(match.index, Math.min(clean.length, match.index + 80)).replace(/\s+/g, " ");
    violations.push({
      file: fileLabel,
      rule: "SETTLEMENT_FLOAT_MONEY_MATH",
      detail: `يُمنع استخدام حسابات الفاصلة العائمة Number/parseFloat في مطبوعات التسوية: ${snippet}`,
    });
  }

  return violations;
}

export function checkWhatsAppCourierGuard(source, fileLabel = "client/src/lib/whatsapp.ts") {
  const clean = stripComments(source);
  const violations = [];

  const fnIdx = clean.indexOf("function buildCourierAssignmentMessage");
  if (fnIdx === -1) {
    violations.push({
      file: fileLabel,
      rule: "WHATSAPP_COURIER_FN_MISSING",
      detail: "لم يُعثر على الدالة buildCourierAssignmentMessage في whatsapp.ts.",
    });
    return violations;
  }

  const nextExportIdx = clean.indexOf("export interface OperationalContactMessageData", fnIdx);
  const fnBody = nextExportIdx !== -1 ? clean.slice(fnIdx, nextExportIdx) : clean.slice(fnIdx, fnIdx + 3500);

  if (!/["']SHOP["']/.test(fnBody) || !/["']COUNTER["']/.test(fnBody)) {
    violations.push({
      file: fileLabel,
      rule: "WHATSAPP_COURIER_MISSING_SHOP_COUNTER_GUARD",
      detail: "رسالة إسناد المندوب يجب أن تتحقق صراحةً من حالتَي SHOP و COUNTER.",
    });
  }

  if (!/deliveryFree/.test(fnBody)) {
    violations.push({
      file: fileLabel,
      rule: "WHATSAPP_COURIER_MISSING_FREE_SHIPPING_GUARD",
      detail: "رسالة إسناد المندوب يجب أن تفحص علم التوصيل المجاني deliveryFree.",
    });
  }

  if (!/تنبيه أجرة التوصيل/.test(fnBody) || !/لا تُحصَّل من الزبون/.test(fnBody)) {
    violations.push({
      file: fileLabel,
      rule: "WHATSAPP_COURIER_MISSING_DO_NOT_COLLECT_WARNING",
      detail: "رسالة إسناد المندوب يجب أن تطبع تحذير «*تنبيه أجرة التوصيل:* لا تُحصَّل من الزبون (مقيدة لك لدى المكتبة)».",
    });
  }

  if (/\b(?:Number|parseFloat)\s*\(\s*d\.(?:codAmount|deliveryFee)/.test(fnBody)) {
    violations.push({
      file: fileLabel,
      rule: "WHATSAPP_COURIER_FLOAT_MATH",
      detail: "رسالة إسناد المندوب يجب أن تستخدم D(...) بدل Number(...) على codAmount و deliveryFee.",
    });
  }

  return violations;
}

export function checkPosPaymentPolicySource(source, fileLabel = "shared/posPaymentPolicy.ts") {
  const clean = stripComments(source);
  const violations = [];

  const m = /POS_ENABLED_PAYMENT_METHODS\s*=\s*\[([^\]]*)\]/.exec(clean);
  if (!m) {
    violations.push({
      file: fileLabel,
      rule: "POS_PAYMENT_POLICY_MISSING",
      detail: "لم يُعثر على تعريف POS_ENABLED_PAYMENT_METHODS كمصفوفة ثابتة.",
    });
    return violations;
  }

  const items = m[1]
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => token.replace(/^["']|["']$/g, ""));

  const isExactCashAndCard =
    items.length === 2 && items[0] === "CASH" && items[1] === "CARD";

  if (!isExactCashAndCard) {
    violations.push({
      file: fileLabel,
      rule: "POS_PAYMENT_POLICY_DRIFT",
      detail: `يجب أن تبقى POS_ENABLED_PAYMENT_METHODS محصورةً بـ ["CASH", "CARD"] حصراً؛ القيمة الحالية: [${items.map((x) => `"${x}"`).join(", ")}]`,
    });
  }

  return violations;
}

function runSelftest() {
  const badCases = [
    {
      name: "remittance raw paymentMethod interpolation",
      fn: () =>
        checkRemittanceReceiptSource(
          'import { formatCashContainerLabelAr } from "@shared/tenderBreakdown"; const x = `طريقة الدفع: ${r.paymentMethod}`; formatCashContainerLabelAr({});',
        ),
    },
    {
      name: "remittance raw cashBucket interpolation",
      fn: () =>
        checkRemittanceReceiptSource(
          'import { formatPaymentMethodLabelAr, formatCashContainerLabelAr } from "@shared/tenderBreakdown"; const x = `وجهة النقد: ${r.cashBucket}`; formatPaymentMethodLabelAr("CASH"); formatCashContainerLabelAr({});',
        ),
    },
    {
      name: "company statement Number(d.collectedTotal) float math",
      fn: () =>
        checkSettlementDecimalMath(
          'import { D } from "@/lib/money"; const collectedNum = Number(d.collectedTotal || 0); const x = D(0);',
          "printCompanyStatementReceipt.ts",
        ),
    },
    {
      name: "settlement missing Decimal/D",
      fn: () =>
        checkSettlementDecimalMath(
          'export function build() { return { totals: [] }; }',
          "printCompanyStatementReceipt.ts",
        ),
    },
    {
      name: "whatsapp courier missing SHOP/COUNTER warning",
      fn: () =>
        checkWhatsAppCourierGuard(
          'export function buildCourierAssignmentMessage(d) { const cod = D(d.codAmount); if (d.feeCollection === "COURIER") return "ok"; return "no-warning"; }',
        ),
    },
    {
      name: "whatsapp courier float math on codAmount",
      fn: () =>
        checkWhatsAppCourierGuard(
          'export function buildCourierAssignmentMessage(d) { const cod = Number(d.codAmount); const w = d.deliveryFree || d.feeCollection === "SHOP" || d.feeCollection === "COUNTER" ? "*تنبيه أجرة التوصيل:* لا تُحصَّل من الزبون (مقيدة لك لدى المكتبة)" : ""; return w; }',
        ),
    },
    {
      name: "POS_ENABLED_PAYMENT_METHODS includes TRANSFER",
      fn: () =>
        checkPosPaymentPolicySource(
          'export const POS_ENABLED_PAYMENT_METHODS = ["CASH", "CARD", "TRANSFER"] as const;',
        ),
    },
    {
      name: "POS_ENABLED_PAYMENT_METHODS missing CARD",
      fn: () =>
        checkPosPaymentPolicySource(
          'export const POS_ENABLED_PAYMENT_METHODS = ["CASH"] as const;',
        ),
    },
  ];

  const goodCases = [
    {
      name: "remittance with Arabic formatters and Decimal math",
      fn: () => [
        ...checkRemittanceReceiptSource(
          'import { D } from "@/lib/money"; import { formatPaymentMethodLabelAr, formatCashContainerLabelAr } from "@shared/tenderBreakdown"; const m = formatPaymentMethodLabelAr(r.paymentMethod); const b = formatCashContainerLabelAr({ cashBucket: r.cashBucket }); const v = D(r.collectedTotal);',
        ),
        ...checkSettlementDecimalMath(
          'import { D } from "@/lib/money"; const v = D(d.collectedTotal).minus(D(d.feesTotal ?? 0));',
          "printCompanyStatementReceipt.ts",
        ),
      ],
    },
    {
      name: "whatsapp courier message with SHOP/COUNTER/deliveryFree guard & Decimal",
      fn: () =>
        checkWhatsAppCourierGuard(
          'export function buildCourierAssignmentMessage(d) { const cod = D(d.codAmount ?? 0); const isFree = d.deliveryFree === true || d.feeCollection === "SHOP" || d.feeCollection === "COUNTER"; return isFree ? "*تنبيه أجرة التوصيل:* لا تُحصَّل من الزبون (مقيدة لك لدى المكتبة)" : String(cod); }',
        ),
    },
    {
      name: "POS_ENABLED_PAYMENT_METHODS strictly CASH and CARD",
      fn: () =>
        checkPosPaymentPolicySource(
          'export const POS_ENABLED_PAYMENT_METHODS = ["CASH", "CARD"] as const;',
        ),
    },
  ];

  let ok = true;
  for (const tc of badCases) {
    const res = tc.fn();
    if (res.length === 0) {
      console.error(`  MISS (should flag): ${tc.name}`);
      ok = false;
    }
  }
  for (const tc of goodCases) {
    const res = tc.fn();
    if (res.length > 0) {
      console.error(
        `  FALSE-POSITIVE (should pass): ${tc.name} :: ${res.map((v) => v.detail).join(" | ")}`,
      );
      ok = false;
    }
  }

  if (!ok) {
    console.error("✗ فشل الاختبار الذاتي لحارس مطبوعات المبيعات والتوريد وسياسة الدفع.");
    process.exit(1);
  }
  console.log(
    `✓ selftest: رُصدت ${badCases.length} حالات انتهاك بنجاح وعبرت ${goodCases.length} حالات سليمة.`,
  );
}

function runRepoScan() {
  const remittancePath = path.join(
    REPO_ROOT,
    "client/src/components/delivery/printRemittanceReceipt.ts",
  );
  const companyStmtPath = path.join(
    REPO_ROOT,
    "client/src/lib/printing/printCompanyStatementReceipt.ts",
  );
  const whatsappPath = path.join(REPO_ROOT, "client/src/lib/whatsapp.ts");
  const posPolicyPath = path.join(REPO_ROOT, "shared/posPaymentPolicy.ts");

  const remittanceSrc = readFileSync(remittancePath, "utf8");
  const companyStmtSrc = readFileSync(companyStmtPath, "utf8");
  const whatsappSrc = readFileSync(whatsappPath, "utf8");
  const posPolicySrc = readFileSync(posPolicyPath, "utf8");

  const violations = [
    ...checkRemittanceReceiptSource(
      remittanceSrc,
      "client/src/components/delivery/printRemittanceReceipt.ts",
    ),
    ...checkSettlementDecimalMath(
      remittanceSrc,
      "client/src/components/delivery/printRemittanceReceipt.ts",
    ),
    ...checkSettlementDecimalMath(
      companyStmtSrc,
      "client/src/lib/printing/printCompanyStatementReceipt.ts",
    ),
    ...checkWhatsAppCourierGuard(whatsappSrc, "client/src/lib/whatsapp.ts"),
    ...checkPosPaymentPolicySource(posPolicySrc, "shared/posPaymentPolicy.ts"),
  ];

  if (violations.length > 0) {
    console.error(
      `✗ حارس ثوابت الطباعة والتوريد وسياسة الدفع رصد ${violations.length} انتهاكاً:\n`,
    );
    for (const v of violations) {
      console.error(`  [${v.rule}] ${v.file}: ${v.detail}`);
    }
    process.exit(1);
  }

  console.log(
    "✓ حارس ثوابت الطباعة والتوريد والواتساب وسياسة الدفع (CASH/CARD): جميع الثوابت الـ 4 محققة 100%.",
  );
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  if (process.argv.includes("--selftest")) {
    runSelftest();
  } else {
    runSelftest();
    runRepoScan();
  }
}
