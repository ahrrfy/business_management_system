import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACCOUNT_CATEGORY_PLURAL_LABELS,
  ACCOUNT_CATEGORY_SINGULAR_LABELS,
  AGING_SIDE_LABELS,
  CASH_VARIANCE_STATUS_LABELS,
  CHANNEL_TERMS,
  CONSIGNMENT_VERIFICATION_STATUS_LABELS,
  COUPON_PROGRAM_STATUS_LABELS,
  COUPON_VOUCHER_STATUS_LABELS,
  DELIVERY_PARTY_TYPE_LABELS,
  GOODS_RECEIPT_REVERSAL_STATUS_LABELS,
  INVOICE_SOURCE_TYPE_LABELS,
  LEDGER_BALANCE_SIDE_LABELS,
  LOYALTY_LEDGER_ENTRY_TYPE_LABELS,
  LOYALTY_PROGRAM_STATUS_LABELS,
  PAYMENT_METHOD_TERMS,
  PAYMENT_MODE_LABELS,
  PRICE_TIER_LABELS,
  PURCHASE_GOVERNANCE_STATUS_LABELS,
  PURCHASE_REQUISITION_STATUS_LABELS,
  SHIFT_RECONCILIATION_LABELS,
  SHIFT_STATION_TYPE_LABELS,
  SHIFT_STATUS_LABELS,
  STATUTORY_CHART_STATUS_LABELS,
  STORE_PRODUCT_REVIEW_STATUS_LABELS,
  STORE_QUOTE_REQUEST_STATUS_LABELS,
  STORE_QUOTE_REQUEST_TYPE_LABELS,
  SUPPLIER_PAYMENT_EVIDENCE_LABELS,
  TREASURY_MOVEMENT_WARNING_LABELS,
  TREASURY_PERIOD_LABELS,
  TREASURY_TRANSFER_STATUS_LABELS,
  TREASURY_TRANSFER_WARNING_LABELS,
  VOUCHER_CATEGORY_DIRECTION_LABELS,
  VOUCHER_DIRECTION_LABELS,
  VOUCHER_PARTY_TYPE_LABELS,
  WA_AP_SEND_SKIP_REASON_LABELS,
  WA_AR_SEND_SKIP_REASON_LABELS,
  WHATSAPP_TASK_KIND_LABELS,
  WORK_ORDER_FLOW_STEP_STATE_LABELS,
  WORK_ORDER_SECTION_PRIORITY_LABELS,
  WORK_PRIORITY_FEMININE_LABELS,
  WORK_PRIORITY_LABELS,
  paymentModeLabel,
} from "@shared/terms";
import { toArabicMessage } from "@shared/errorMap.ar";
import { CHARITY_PAYMENT_METHOD_TERMS } from "@shared/zakatSadaqahTerms";
import {
  buildCourierAssignmentMessage,
  buildCourierSettlementReminderMessage,
  buildCourierUrgentDispatchMessage,
  buildOnlineOrderFollowupMessage,
} from "../whatsapp";

const TASHKEEL_RE = /[\u064B-\u0652\u0653-\u065F\u0670]/;
const EMOJI_RE = new RegExp("\\p{Extended_Pictographic}", "u");
const REPO_ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

const COMPACT_DICTIONARIES: ReadonlyArray<{
  name: string;
  dict: Readonly<Record<string, string>>;
}> = [
  { name: "PAYMENT_MODE_LABELS", dict: PAYMENT_MODE_LABELS },
  { name: "PRICE_TIER_LABELS", dict: PRICE_TIER_LABELS },
  { name: "INVOICE_SOURCE_TYPE_LABELS", dict: INVOICE_SOURCE_TYPE_LABELS },
  { name: "SHIFT_STATUS_LABELS", dict: SHIFT_STATUS_LABELS },
  { name: "SHIFT_STATION_TYPE_LABELS", dict: SHIFT_STATION_TYPE_LABELS },
  { name: "SHIFT_RECONCILIATION_LABELS", dict: SHIFT_RECONCILIATION_LABELS },
  { name: "DELIVERY_PARTY_TYPE_LABELS", dict: DELIVERY_PARTY_TYPE_LABELS },
  { name: "CONSIGNMENT_VERIFICATION_STATUS_LABELS", dict: CONSIGNMENT_VERIFICATION_STATUS_LABELS },
  { name: "WORK_PRIORITY_LABELS", dict: WORK_PRIORITY_LABELS },
  { name: "WORK_PRIORITY_FEMININE_LABELS", dict: WORK_PRIORITY_FEMININE_LABELS },
  { name: "WORK_ORDER_SECTION_PRIORITY_LABELS", dict: WORK_ORDER_SECTION_PRIORITY_LABELS },
  { name: "WORK_ORDER_FLOW_STEP_STATE_LABELS", dict: WORK_ORDER_FLOW_STEP_STATE_LABELS },
  { name: "PURCHASE_REQUISITION_STATUS_LABELS", dict: PURCHASE_REQUISITION_STATUS_LABELS },
  { name: "PURCHASE_GOVERNANCE_STATUS_LABELS", dict: PURCHASE_GOVERNANCE_STATUS_LABELS },
  { name: "GOODS_RECEIPT_REVERSAL_STATUS_LABELS", dict: GOODS_RECEIPT_REVERSAL_STATUS_LABELS },
  { name: "SUPPLIER_PAYMENT_EVIDENCE_LABELS", dict: SUPPLIER_PAYMENT_EVIDENCE_LABELS },
  { name: "STATUTORY_CHART_STATUS_LABELS", dict: STATUTORY_CHART_STATUS_LABELS },
  { name: "ACCOUNT_CATEGORY_PLURAL_LABELS", dict: ACCOUNT_CATEGORY_PLURAL_LABELS },
  { name: "ACCOUNT_CATEGORY_SINGULAR_LABELS", dict: ACCOUNT_CATEGORY_SINGULAR_LABELS },
  { name: "LEDGER_BALANCE_SIDE_LABELS", dict: LEDGER_BALANCE_SIDE_LABELS },
  { name: "AGING_SIDE_LABELS", dict: AGING_SIDE_LABELS },
  { name: "VOUCHER_DIRECTION_LABELS", dict: VOUCHER_DIRECTION_LABELS },
  { name: "VOUCHER_CATEGORY_DIRECTION_LABELS", dict: VOUCHER_CATEGORY_DIRECTION_LABELS },
  { name: "VOUCHER_PARTY_TYPE_LABELS", dict: VOUCHER_PARTY_TYPE_LABELS },
  { name: "TREASURY_PERIOD_LABELS", dict: TREASURY_PERIOD_LABELS },
  { name: "TREASURY_MOVEMENT_WARNING_LABELS", dict: TREASURY_MOVEMENT_WARNING_LABELS },
  { name: "TREASURY_TRANSFER_STATUS_LABELS", dict: TREASURY_TRANSFER_STATUS_LABELS },
  { name: "TREASURY_TRANSFER_WARNING_LABELS", dict: TREASURY_TRANSFER_WARNING_LABELS },
  { name: "CASH_VARIANCE_STATUS_LABELS", dict: CASH_VARIANCE_STATUS_LABELS },
  { name: "WHATSAPP_TASK_KIND_LABELS", dict: WHATSAPP_TASK_KIND_LABELS },
  { name: "WA_AR_SEND_SKIP_REASON_LABELS", dict: WA_AR_SEND_SKIP_REASON_LABELS },
  { name: "WA_AP_SEND_SKIP_REASON_LABELS", dict: WA_AP_SEND_SKIP_REASON_LABELS },
  { name: "STORE_QUOTE_REQUEST_STATUS_LABELS", dict: STORE_QUOTE_REQUEST_STATUS_LABELS },
  { name: "STORE_QUOTE_REQUEST_TYPE_LABELS", dict: STORE_QUOTE_REQUEST_TYPE_LABELS },
  { name: "LOYALTY_PROGRAM_STATUS_LABELS", dict: LOYALTY_PROGRAM_STATUS_LABELS },
  { name: "LOYALTY_LEDGER_ENTRY_TYPE_LABELS", dict: LOYALTY_LEDGER_ENTRY_TYPE_LABELS },
  { name: "STORE_PRODUCT_REVIEW_STATUS_LABELS", dict: STORE_PRODUCT_REVIEW_STATUS_LABELS },
  { name: "COUPON_PROGRAM_STATUS_LABELS", dict: COUPON_PROGRAM_STATUS_LABELS },
  { name: "COUPON_VOUCHER_STATUS_LABELS", dict: COUPON_VOUCHER_STATUS_LABELS },
];

describe("Forensic Wave 5 — توحيد المصطلحات التجارية العراقية وقواميس @shared/terms", () => {
  it("يضمن خلو كافة التسميات المختصرة وقواميس @shared/terms من التشكيل والإيموجي والمختصرات الأجنبية المسربة", () => {
    for (const [k, term] of Object.entries(CHANNEL_TERMS)) {
      expect(TASHKEEL_RE.test(term.compact), `CHANNEL_TERMS.${k}.compact`).toBe(false);
      expect(EMOJI_RE.test(term.compact), `CHANNEL_TERMS.${k} emoji`).toBe(false);
    }
    for (const [k, term] of Object.entries(PAYMENT_METHOD_TERMS)) {
      expect(TASHKEEL_RE.test(term.compact), `PAYMENT_METHOD_TERMS.${k}.compact`).toBe(false);
      expect(EMOJI_RE.test(term.compact), `PAYMENT_METHOD_TERMS.${k} emoji`).toBe(false);
    }

    for (const { name, dict } of COMPACT_DICTIONARIES) {
      const entries = Object.entries(dict);
      expect(entries.length, `${name} non-empty`).toBeGreaterThan(0);
      for (const [key, label] of entries) {
        expect(label.trim().length, `${name}.${key}`).toBeGreaterThan(0);
        expect(
          TASHKEEL_RE.test(label),
          `${name}.${key} يحوي تشكيلاً أو شدة: "${label}"`,
        ).toBe(false);
        expect(EMOJI_RE.test(label), `${name}.${key} emoji`).toBe(false);
        expect(label).not.toMatch(/\b(SKU|COD|PREPAID|B2B|OTP|PIN)\b/);
      }
    }
  });

  it("يعرب حقل sku في shared/errorMap.ar.ts إلى «رمز الصنف» بدلاً من المختصر اللاتيني SKU", () => {
    const inner = Object.assign(new Error("Column 'sku' cannot be null"), {
      code: "ER_BAD_NULL_ERROR",
      sqlMessage: "Column 'sku' cannot be null",
    });
    const cause = Object.assign(new Error("Failed query"), { cause: inner });
    const msg = toArabicMessage({
      trpcCode: "INTERNAL_SERVER_ERROR",
      originalMessage: cause.message,
      cause,
    });
    expect(msg).toContain("«رمز الصنف»");
    expect(msg).not.toContain("«SKU»");
  });

  it("يفصل مالياً بشكل قاطع بين «درج الكاشير» و«خزينة الفرع» ويزيل كلمة «الصندوق» الملتبسة", () => {
    const shiftOpenSrc = readRepoFile("client/src/components/pos/POSShiftOpenScreen.tsx");
    expect(shiftOpenSrc).toContain("الرصيد الافتتاحي لدرج الكاشير (د.ع)");
    expect(shiftOpenSrc).not.toContain("للصندوق");

    const shiftReconSrc = readRepoFile("client/src/components/pos/ShiftCashReconciliationMini.tsx");
    expect(shiftReconSrc).toContain("النقد المتوقع في درج الكاشير");
    expect(shiftReconSrc).toContain("دخلت درج الكاشير مباشرة");
    expect(shiftReconSrc).not.toContain("النقد المتوقع بالصندوق");

    expect(CHARITY_PAYMENT_METHOD_TERMS.CASH.tooltip).toContain("خزينة الفرع");
    expect(CHARITY_PAYMENT_METHOD_TERMS.CASH.tooltip.includes("صندوق " + "الفرع")).toBe(false);
  });

  it("يعرب مختصرات الدفع في قوالب رسائل واتساب (الدفع عند الاستلام / مدفوع مسبقا / حساب آجل) بلا COD أو PREPAID أو CREDIT", () => {
    expect(paymentModeLabel("COD")).toBe("الدفع عند الاستلام");
    expect(paymentModeLabel("PREPAID")).toBe("مدفوع مسبقا");
    expect(paymentModeLabel("CREDIT")).toBe("حساب آجل");

    const codAssign = buildCourierAssignmentMessage({
      consignmentNumber: "CN-500",
      codAmount: 45000,
    });
    expect(codAssign).toContain("مبلغ التحصيل (الدفع عند الاستلام): 45,000 د.ع");
    expect(codAssign).not.toContain("(COD)");

    const prepaidAssign = buildCourierAssignmentMessage({
      consignmentNumber: "CN-501",
      codAmount: 0,
      paymentMode: "PREPAID",
    });
    expect(prepaidAssign).toContain("مدفوع مسبقا");
    expect(prepaidAssign).not.toContain("PREPAID");

    const creditAssign = buildCourierAssignmentMessage({
      consignmentNumber: "CN-502",
      codAmount: 0,
      paymentMode: "CREDIT",
    });
    expect(creditAssign).toContain("حساب آجل");
    expect(creditAssign).not.toContain("CREDIT");

    const urgentMsg = buildCourierUrgentDispatchMessage({
      consignmentNumber: "CN-503",
      codAmount: 20000,
    });
    expect(urgentMsg).toContain("مبلغ التحصيل (الدفع عند الاستلام): 20,000 د.ع");
    expect(urgentMsg).not.toContain("(COD)");

    const settleMsg = buildCourierSettlementReminderMessage({
      courierName: "حيدر",
      openConsignmentsCount: 3,
      totalCodAmount: 120000,
    });
    expect(settleMsg).toContain("إجمالي مبالغ التحصيل (الدفع عند الاستلام) المستحقة");
    expect(settleMsg).not.toContain("(COD)");

    const followupCredit = buildOnlineOrderFollowupMessage({
      orderNumber: "SO-900",
      total: 80000,
      paymentMode: "CREDIT",
    });
    expect(followupCredit).toContain("الإجمالي (حساب آجل): 80,000 د.ع.");
  });

  it("يوحد المصطلحات في واجهات المتجر والتوصيل والسندات والخزينة ونقاط البيع والمشتريات والسقوف التشغيلية", () => {
    const b2bBtn = readRepoFile("client/src/components/storefront/StorefrontB2BQuoteButton.tsx");
    expect(b2bBtn).toContain("عرض سعر رسمي (PDF)");
    expect(b2bBtn).not.toContain("B2B PDF");

    const trackingPanel = readRepoFile("client/src/components/storefront/StorefrontTrackingPanel.tsx");
    expect(trackingPanel).toContain("رمز استلام الطلب");
    expect(trackingPanel).not.toContain("Handshake PIN");

    const transitDialogs = readRepoFile("client/src/components/delivery/TransitActionDialogs.tsx");
    expect(transitDialogs).toContain("رمز استلام الطلب");
    expect(transitDialogs).not.toContain("Handshake OTP");

    const vouchersSrc = readRepoFile("client/src/pages/Vouchers.tsx");
    expect(vouchersSrc).not.toContain("ذريا");

    const treasurySrc = readRepoFile("client/src/pages/Treasury.tsx");
    expect(treasurySrc).toContain("حفظ الجرد واعتماده");
    expect(treasurySrc).not.toContain("حفظ العد ومحاولة القبول");
    expect(treasurySrc).toContain('"إيصال #"');
    expect(treasurySrc).toContain('"مصروف #"');
    expect(treasurySrc).toContain("قيد #");
    expect(treasurySrc).not.toContain("EXP#{row.original.expenseId}");
    expect(treasurySrc).not.toContain("JE#{row.original.ledgerEntryId}");

    const cartPanelSrc = readRepoFile("client/src/components/pos/CartPanel.tsx");
    expect(cartPanelSrc).toContain("نسب المبيعات للمندوب");
    expect(cartPanelSrc).not.toContain("Sales Rep Attribution");

    const purchasesSrc = readRepoFile("client/src/pages/Purchases.tsx");
    expect(purchasesSrc).toContain('label: "ملخص سريع"');
    expect(purchasesSrc).toContain('label: "فتح المستند"');
    expect(purchasesSrc).not.toContain('label: "معاينة التفاصيل"');
    expect(purchasesSrc).not.toContain('label: "عرض التفاصيل"');

    const capsPanelSrc = readRepoFile("client/src/components/permissions/OperationalCapsPanel.tsx");
    expect(capsPanelSrc).toContain(
      "اتركه فارغا لعدم تقييد الدور بسقف مخصص، أو أدخل القيمة لتفعيل السقف",
    );
    expect(capsPanelSrc).toContain("تعبئة السقوف الاسترشادية للدور");
  });

  it("يتحقق من وصل 30 شاشة ومكوناً في client/src بالقواميس المركزية في @shared/terms", () => {
    const migratedFiles = [
      "client/src/components/reception/cartMath.ts",
      "client/src/pages/APReminders.tsx",
      "client/src/pages/ARReminders.tsx",
      "client/src/pages/CourierPerformanceReport.tsx",
      "client/src/pages/DeliveryAgingReport.tsx",
      "client/src/pages/Shifts.tsx",
      "client/src/pages/TreasuryReport.tsx",
      "client/src/components/expenses/expenseView.ts",
      "client/src/pages/WorkOrderDetail.tsx",
      "client/src/components/invoice/InvoiceWorkOrderSection.tsx",
      "client/src/pages/PurchaseRequisitions.tsx",
      "client/src/pages/StatutoryAccounting.tsx",
      "client/src/pages/TrialBalance.tsx",
      "client/src/pages/GeneralLedger.tsx",
      "client/src/pages/ArApAgingDetail.tsx",
      "client/src/pages/CashOrphanReport.tsx",
      "client/src/pages/VoucherCategories.tsx",
      "client/src/pages/Treasury.tsx",
      "client/src/pages/TreasuryTransfers.tsx",
      "client/src/components/treasury/CashVarianceResolutionPanel.tsx",
      "client/src/pages/VerifyDocument.tsx",
      "client/src/pages/WhatsappHubReport.tsx",
      "client/src/pages/store/StoreQuoteRequests.tsx",
      "client/src/pages/store/LoyaltyManager.tsx",
      "client/src/pages/store/StoreProductReviewManager.tsx",
      "client/src/pages/Coupons.tsx",
      "client/src/components/purchases/purchaseGovernanceUiPolicy.ts",
      "client/src/components/purchases/GoodsReceiptReversalGovernanceWorkspace.tsx",
      "client/src/components/purchases/QuickSupplierPaymentDialog.tsx",
      "client/src/components/workOrders/WorkOrderFlowStepper.tsx",
    ];

    expect(migratedFiles.length).toBeGreaterThanOrEqual(25);
    for (const relPath of migratedFiles) {
      const src = readRepoFile(relPath);
      expect(src, `${relPath} must import @shared/terms`).toMatch(
        /from\s+["']@shared\/terms["']/,
      );
    }
  });
});
