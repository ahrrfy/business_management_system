/**
 * ═══ مصادرُ المشتريات — الطوابيرُ التسعةُ المخفيّة (+ عكسُ الاستلام وعكسُ فاتورة المورّد) ═══
 *
 * هذه بالضبط العلّةُ المقيسة في `shared/decisionRegistry.ts`: شاشةُ اعتماد أوامر الشراء كانت
 * تُرجع `purchaseOrderId` و«عدد النسخة» بلا مورّدٍ ولا إجماليّ ولا صنف. كلُّ مصدرٍ هنا يقرأ
 * **ما يُقرَّر عليه** (المورّد · الأصناف بكمّياتها وأسعارها · الإجماليّ بعملته · الدليل · السبب)
 * ويحسم بدالّة الخدمة نفسها التي يستدعيها الراوتر الأصليّ — بلا منطقٍ ماليّ ثانٍ.
 *
 * **البوّابات كما في الراوترات:** `purchasesManagerProcedure` =
 * `moduleProcedure(["manager","purchasing"], "purchases", "FULL")` لكلّ شيءٍ عدا سداد المورّد
 * واسترداده (`treasuryManagerProcedure` = `["manager","accountant"]` على `treasury`).
 */
import { reportScan, scanPosition } from "../scan";
import { eq, inArray } from "drizzle-orm";
import { money, round2, toDbMoney } from "../../money";
import { assessUnitCostAnomaly, assessUsdRateSanity } from "@shared/balanceTrail";
import { getPurchaseSettlementIntentLabel } from "@shared/purchaseSettlement";
import { purchaseTenderLabel, type PurchaseTenderInput } from "@shared/purchaseTender";
import { paymentMethodCompact, SUPPLIER_PAYMENT_EVIDENCE_LABELS } from "@shared/terms";
import { readReferenceUsdRateTx } from "../../purchase/order";
import {
  goodsReceiptReversalTrigger,
  purchaseChargeControlTrigger,
  purchaseIntegrityResolutionTrigger,
  purchaseOrderControlTrigger,
  purchaseRequisitionControlTrigger,
  purchaseReturnReversalTrigger,
  purchaseReturnTrigger,
  supplierInvoiceApprovalTrigger,
  supplierPaymentRefundTrigger,
  supplierPaymentTrigger,
} from "@shared/approvalTriggers";
import { decisionSubkindLabel, type DecisionKind, type DecisionSummaryItem } from "@shared/decisionRegistry";
import {
  goodsReceiptItems,
  goodsReceiptReversalRequestItems,
  goodsReceiptReversalRequests,
  goodsReceipts,
  productVariants,
  purchaseChargeControlRequests,
  purchaseCharges,
  purchaseIntegrityCases,
  purchaseOrderControlRequests,
  purchaseOrderItems,
  purchaseOrderRevisionItems,
  purchaseOrderRevisions,
  purchaseOrders,
  purchaseRequisitionControlRequests,
  purchaseRequisitionItems,
  purchaseRequisitions,
  purchaseReturnItems,
  purchaseReturnRequestItems,
  purchaseReturnRequests,
  purchaseReturnReversalRequestItems,
  purchaseReturnReversalRequests,
  purchaseReturns,
  supplierInvoiceApprovalRequests,
  supplierInvoiceLines,
  supplierInvoices,
  supplierPaymentRefundRequests,
  supplierPaymentRequestAllocations,
  supplierPaymentRequests,
  supplierPayments,
} from "../../../../drizzle/schema";
import { decidePurchaseOrderControl, listPendingPurchaseOrderControls } from "../../purchase/controls";
import { decideGoodsReceiptReversal, listPendingGoodsReceiptReversals } from "../../purchase/goodsReceipts";
import { decidePurchaseIntegrityResolution, listPurchaseIntegrityCases } from "../../purchase/integrityCases";
import { decidePurchaseChargeControl, listPendingPurchaseChargeControls } from "../../purchase/purchaseCharges";
import { decidePurchaseRequisitionControl, listPendingPurchaseRequisitionControls } from "../../purchase/requisitions";
import {
  decidePurchaseReturn,
  decidePurchaseReturnReversal,
  listPendingPurchaseReturnRequests,
  listPendingPurchaseReturnReversalRequests,
} from "../../purchase/returnGovernance";
import { decideSupplierInvoiceApproval, listPendingSupplierInvoiceApprovals } from "../../purchase/supplierInvoices";
import {
  SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY,
  decideSupplierPayment,
  decideSupplierPaymentRefund,
  listPendingSupplierPaymentRefundRequests,
  listPendingSupplierPaymentRequests,
} from "../../purchase/supplierPayments";
import { requireDb } from "../../tx";
import { serviceActor } from "../gate";
import { buildRow, decided, decisionKeyFor, defaultMessage, itemLabel, moneyText, outcomeFor, pickApproveVariant, statusOf, type RowInput } from "../rows";
import type { DecideInput, DecisionActor, DecisionScope, DecisionSource } from "../types";
import {
  branchIdsFor,
  branchNames,
  freshnessFrom,
  ids,
  sodHidden,
  supplierNames,
  unitNames,
  userNames,
  variantLabels,
  type Db,
} from "./common";

const PURCHASES_GATE = { type: "MODULE", moduleKey: "purchases", roles: ["manager", "purchasing"] } as const;
const TREASURY_GATE = { type: "MODULE", moduleKey: "treasury", roles: ["manager", "accountant"] } as const;
const LIST_LIMIT = 200;
/** كلُّ مصادر الحوكمة الشرائية تحسم بالاعتماد أو الرفض — لا سحبَ من طرف المعتمِد. */
const APPROVE_OR_REJECT = ["APPROVE", "REJECT"] as const;

const PURCHASE_CHARGE_TYPE_LABELS: Readonly<Record<string, string>> = {
  SHIPPING: "شحن",
  CUSTOMS: "كمرك",
  FREIGHT: "نقل",
  INSURANCE: "تأمين",
  INSPECTION: "فحص",
  OTHER: "مصروف آخر",
};

const PURCHASE_EVIDENCE_TYPE_LABELS: Readonly<Record<string, string>> = {
  ...SUPPLIER_PAYMENT_EVIDENCE_LABELS,
  SUPPLIER_INVOICE: "فاتورة مورد",
  CARRIER_INVOICE: "فاتورة ناقل",
  CUSTOMS_RECEIPT: "إيصال كمرك",
  RETURN_NOTE: "مذكرة إرجاع",
  SUPPLIER_ACKNOWLEDGEMENT: "إقرار مورد",
  EMAIL: "بريد إلكتروني",
  EDI: "تبادل إلكتروني",
  SIGNED_APPROVAL: "اعتماد موقع",
  LEGACY_LEDGER: "دفتر إرثي",
  CHECK: "صك",
};

const INTEGRITY_CODE_LABELS: Readonly<Record<string, string>> = {
  GRN_WITHOUT_POSTED_INVOICE: "استلام بلا فاتورة مرحلة",
  INVOICE_WITHOUT_GRN: "فاتورة بلا استلام",
  UNMATCHED_POSTED_INVOICE: "فاتورة مرحلة بلا مطابقة",
  PAYMENT_EXCEEDS_INVOICE: "سداد يتجاوز الفاتورة",
  RETURN_EXCEEDS_MATCH: "مرتجع يتجاوز المطابقة",
  RETURN_WITHOUT_SOURCE: "مرتجع بلا مصدر",
  CHARGE_WITHOUT_EVIDENCE: "مصروف بلا دليل",
  AP_LEDGER_MISMATCH: "اختلاف ذمة المورد والدفتر",
  GRNI_AGING: "استلام غير مفوتر متقادم",
  DUPLICATE_SUPPLIER_DOCUMENT: "مستند مورد مكرر",
  LEGACY_AP_CLASSIFICATION: "تصنيف ذمة إرثية",
  LEGACY_PAYMENT_ALLOCATION_AMBIGUOUS: "تخصيص دفعة إرثية ملتبس",
  LEGACY_PAYMENT_EVIDENCE_INVALID: "دليل دفعة إرثية غير صالح",
  LEGACY_PAYMENT_EXCEEDS_INVOICE: "دفعة إرثية تتجاوز الفاتورة",
  PERIOD_CLOSE_BLOCKER: "مانع إقفال فترة",
  OTHER: "قضية أخرى",
};

const INTEGRITY_SEVERITY_LABELS: Readonly<Record<string, string>> = {
  LOW: "منخفضة",
  MEDIUM: "متوسطة",
  HIGH: "عالية",
  CRITICAL: "حرجة",
};

const INTEGRITY_STATUS_LABELS: Readonly<Record<string, string>> = {
  OPEN: "مفتوحة",
  IN_REVIEW: "قيد المراجعة",
  PENDING_RESOLUTION: "حل بانتظار اعتماد",
  RESOLVED: "محلولة",
  DISMISSED: "مستبعدة بقرار",
};

function evidenceLabel(type: string | null | undefined): string {
  if (!type) return "";
  return PURCHASE_EVIDENCE_TYPE_LABELS[type] ?? type;
}

/**
 * قضيةُ السلامة لها **نتيجتا اعتماد** في الخدمة (`APPROVE_RESOLVED`/`APPROVE_DISMISSED`) عدا الرفض؛
 * كان الصندوق يحوّل كلَّ اعتمادٍ إلى «حُلّت» فيضيع «تُصرَف» (بلاغٌ غير مؤثّر يُغلق بلا معالجة).
 * المُقرِّر يختار صراحةً — بلا افتراضٍ صامت (`pickApproveVariant`).
 */
const INTEGRITY_APPROVE_VARIANTS = [
  { key: "APPROVE_RESOLVED", label: "حلت — المعالجة المقترحة مقبولة" },
  { key: "APPROVE_DISMISSED", label: "تصرف — البلاغ غير مؤثر ويغلق بلا معالجة" },
] as const;

/** الحقولُ المشتركة بين مصادر الحوكمة الشرائية: سببٌ إلزاميّ على القرارين (3–500 محرفاً). */
const GOVERNANCE_DEFAULTS = {
  approveReason: "REQUIRED",
  rejectReason: "REQUIRED",
  reasonMinLength: 3,
} as const satisfies Partial<RowInput>;

async function lookups(db: Db, args: { suppliers?: Array<number | null | undefined>; users?: Array<number | null | undefined>; branches?: Array<number | null | undefined> }) {
  const [sup, usr, br] = await Promise.all([
    supplierNames(db, ids(args.suppliers ?? [])),
    userNames(db, ids(args.users ?? [])),
    branchNames(db, ids(args.branches ?? [])),
  ]);
  return { supplier: (id: unknown) => sup.get(Number(id)) ?? null, user: (id: unknown) => usr.get(Number(id)) ?? null, branch: (id: unknown) => br.get(Number(id)) ?? null };
}

/** يجمع صفوفَ دالّةِ سردٍ تأخذ فرعاً واحداً على كلّ فروع النطاق. */
async function perBranch<T>(db: Db, actor: DecisionActor, scope: DecisionScope, fn: (branchId: number) => Promise<T[]>): Promise<T[]> {
  const branchIds = await branchIdsFor(db, actor, scope);
  const chunks = await Promise.all(branchIds.map((b) => scanPosition(scope, b) === null ? [] : fn(b)));
  return chunks.flat();
}

function outcomeMessage(input: DecideInput, res: unknown, subject: string) {
  const outcome = outcomeFor(input.action, statusOf(res));
  return decided(input, outcome, defaultMessage(outcome, subject));
}

// ───────────────────────────── ١) ضبط أمر الشراء ─────────────────────────────

export const purchaseOrderControlSource: DecisionSource = {
  key: "purchase.order.control",
  kinds: ["purchase.order.control"],
  gate: PURCHASES_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    // الأقدمُ أوّلاً قبل قصّ الخدمة: الأحدثُ أوّلاً كان يُسقط أكثر الطلبات تأخّراً حين يكثر المعلَّق.
    const raw = await listPendingPurchaseOrderControls(serviceActor(actor), { limit: LIST_LIMIT, order: "ASC", scan: scanPosition(scope) });
    reportScan(scope, raw, LIST_LIMIT, { hasMore: raw.length > LIST_LIMIT });
    const rows = raw.filter((r) => (scope.branchIds ? scope.branchIds.includes(Number(r.branchId)) : true));
    if (!rows.length) return [];
    const poIds = ids(rows.map((r) => r.purchaseOrderId));
    const revisionIds = ids(rows.map((r) => r.revisionId));
    const [orders, revisions, revisionItems, orderItems] = await Promise.all([
      db.select().from(purchaseOrders).where(inArray(purchaseOrders.id, poIds)),
      revisionIds.length ? db.select().from(purchaseOrderRevisions).where(inArray(purchaseOrderRevisions.id, revisionIds)) : Promise.resolve([]),
      revisionIds.length ? db.select().from(purchaseOrderRevisionItems).where(inArray(purchaseOrderRevisionItems.revisionId, revisionIds)) : Promise.resolve([]),
      db.select().from(purchaseOrderItems).where(inArray(purchaseOrderItems.purchaseOrderId, poIds)),
    ]);
    const orderById = new Map(orders.map((o) => [Number(o.id), o]));
    const revisionById = new Map(revisions.map((r) => [Number(r.id), r]));
    const allVariantIds = ids([
      ...orderItems.map((i) => i.variantId),
      ...revisionItems.map((i) => i.variantId),
    ]);
    const usdBranchIds = Array.from(
      new Set(
        orders
          .filter((o) => o.agreedCurrency === "USD")
          .map((o) => Number(o.branchId)),
      ),
    );
    const [look, variants, units, variantCostRows, refRatePairs] = await Promise.all([
      lookups(db, {
        suppliers: orders.map((o) => o.supplierId),
        users: [...rows.map((r) => r.requestedBy), ...orders.map((o) => o.createdBy)],
        branches: rows.map((r) => r.branchId),
      }),
      variantLabels(db, allVariantIds),
      unitNames(db, ids(orderItems.map((i) => i.productUnitId))),
      allVariantIds.length
        ? db
            .select({ id: productVariants.id, costPrice: productVariants.costPrice })
            .from(productVariants)
            .where(inArray(productVariants.id, allVariantIds))
        : Promise.resolve([]),
      usdBranchIds.length
        ? Promise.all(
            usdBranchIds.map(async (b) => [b, await readReferenceUsdRateTx(db, b)] as const),
          )
        : Promise.resolve([]),
    ]);
    const costByVariantId = new Map(
      variantCostRows.map((v) => [Number(v.id), v.costPrice]),
    );
    const refRateByBranch = new Map<number, string | null>(refRatePairs);
    return rows
      .filter((r) => {
        const po = orderById.get(Number(r.purchaseOrderId));
        return !sodHidden({
          blocked: [r.requestedBy, po?.createdBy, po?.lastEditedBy],
          actor,
          trigger: purchaseOrderControlTrigger(r.kind, true),
        });
      })
      .map((r) => {
        const po = orderById.get(Number(r.purchaseOrderId));
        const revision = r.revisionId != null ? revisionById.get(Number(r.revisionId)) : undefined;
        const currency = (revision?.agreedCurrency ?? po?.agreedCurrency ?? "IQD") as "IQD" | "USD";
        const usd = currency === "USD";
        const matchingRevItems = revision
          ? revisionItems.filter((i) => Number(i.revisionId) === Number(revision.id))
          : [];
        const matchingOrderItems = revision
          ? []
          : orderItems.filter((i) => Number(i.purchaseOrderId) === Number(r.purchaseOrderId));
        const summaryItems: DecisionSummaryItem[] = revision
          ? matchingRevItems.map((i) => {
              const v = variants.get(Number(i.variantId));
              const variantText = i.variantNameSnapshot?.trim() || v?.descriptor || v?.variantName || null;
              return {
                label: itemLabel([i.productNameSnapshot || v?.productName, variantText]),
                variant: variantText,
                colorHex: v?.colorHex ?? null,
                sku: i.skuSnapshot?.trim() || v?.sku || null,
                qty: i.quantity,
                unit: i.unitNameSnapshot,
                unitPrice: usd ? i.usdUnitPrice : i.unitPrice,
                lineTotal: usd ? i.usdLineTotal : i.lineTotal,
              };
            })
          : matchingOrderItems.map((i) => {
              const v = variants.get(Number(i.variantId));
              const variantText = v?.descriptor || v?.variantName || null;
              return {
                label: itemLabel([v?.productName, variantText]),
                variant: variantText,
                colorHex: v?.colorHex ?? null,
                sku: v?.sku ?? null,
                qty: i.quantity,
                unit: i.productUnitId == null ? null : (units.get(Number(i.productUnitId)) ?? null),
                unitPrice: usd ? i.usdUnitPrice : i.unitPrice,
                lineTotal: usd ? i.usdTotal : i.total,
              };
            });
        const amount = usd ? (revision?.usdTotal ?? po?.usdTotal ?? null) : (revision?.total ?? po?.total ?? null);
        const settlementType = (revision?.settlementType ?? po?.settlementType ?? "CREDIT") as "CASH" | "CREDIT";
        if (r.kind === "APPROVE_REVISION") {
          summaryItems.push({
            label:
              settlementType === "CASH"
                ? "تسوية الفاتورة: نقدي — يصرف النقد فورا عند الاعتماد وتسوى الفاتورة تلقائيا ليصبح المتبقي 0.00"
                : "تسوية الفاتورة: ذمة اجلة — يسجل استحقاق المورد على حسابه دون صرف نقد فوري",
          });
        }
        const shipping = revision ?? po;
        const shippingAmount = round2(money(shipping?.shippingCost ?? "0").plus(money(shipping?.customsCost ?? "0")));
        const creatorName = r.creatorName ?? (po?.createdBy != null ? (look.user(po.createdBy) ?? `#${po.createdBy}`) : "غير معروف");
        const settlementLabel = getPurchaseSettlementIntentLabel(settlementType);
        const totalIqd = round2(money(shipping?.total ?? "0")).toFixed(2);
        const totalWithShippingIqd = round2(money(shipping?.total ?? "0").plus(shippingAmount)).toFixed(2);
        let parsedTender: PurchaseTenderInput | null = null;
        let parsedCashSource: { mode?: "DRAWER" | "TREASURY"; shiftId?: number | null } | null = null;
        if (revision?.payloadCanonical) {
          try {
            const parsed = JSON.parse(revision.payloadCanonical) as {
              tender?: PurchaseTenderInput | null;
              cashSource?: { mode?: "DRAWER" | "TREASURY"; shiftId?: number | null } | null;
            };
            parsedTender = parsed.tender ?? null;
            parsedCashSource = parsed.cashSource ?? null;
          } catch {
            // ignore unparseable historical revision payload
          }
        }
        const cashSourceLabel =
          settlementType !== "CASH"
            ? null
            : parsedTender
              ? purchaseTenderLabel(parsedTender)
              : parsedCashSource?.mode === "DRAWER"
                ? `نقد من الوردية${parsedCashSource.shiftId ? ` #${parsedCashSource.shiftId}` : ""}`
                : parsedCashSource?.mode === "TREASURY"
                  ? "نقد من خزنة الفرع"
                  : "مصدر السداد النقدي يُحدَّد عند الاعتماد";
        const cashSourceFunding =
          settlementType !== "CASH"
            ? null
            : parsedTender
              ? parsedTender.mode === "CARD"
                ? { mode: "BANK" as const, label: cashSourceLabel!, shiftId: null }
                : parsedTender.mode === "TREASURY"
                  ? { mode: "TREASURY" as const, label: cashSourceLabel!, shiftId: null }
                  : { mode: "DRAWER" as const, label: cashSourceLabel!, shiftId: parsedTender.shiftId ?? null }
              : parsedCashSource?.mode === "DRAWER" || parsedCashSource?.mode === "TREASURY"
                ? { mode: parsedCashSource.mode, label: cashSourceLabel!, shiftId: parsedCashSource.shiftId ?? null }
                : null;
        const agreedRate = shipping?.agreedRate ?? po?.agreedRate ?? null;
        const rateSanity = usd
          ? assessUsdRateSanity(agreedRate, refRateByBranch.get(Number(r.branchId)) ?? null)
          : null;
        const costAnomalyMessages: string[] = [];
        if (r.kind === "APPROVE_REVISION") {
          const checkLines = revision
            ? matchingRevItems.map((i) => ({
                variantId: Number(i.variantId),
                baseQty: Number(i.baseQuantity),
                totalIqd: i.lineTotal,
                name: i.productNameSnapshot || variants.get(Number(i.variantId))?.productName || `#${i.variantId}`,
              }))
            : matchingOrderItems.map((i) => ({
                variantId: Number(i.variantId),
                baseQty: Number(i.baseQuantity),
                totalIqd: i.total,
                name: variants.get(Number(i.variantId))?.productName || `#${i.variantId}`,
              }));
          for (const line of checkLines) {
            const curCost = costByVariantId.get(line.variantId);
            if (!curCost || money(curCost).lte(0) || !Number.isFinite(line.baseQty) || line.baseQty <= 0) continue;
            const newUnitCost = money(line.totalIqd).dividedBy(line.baseQty);
            const anomaly = assessUnitCostAnomaly(newUnitCost, curCost, line.name);
            if (anomaly.isAnomalous && anomaly.message) {
              costAnomalyMessages.push(anomaly.message);
            }
          }
        }
        const shippingItems = shippingAmount.gt(0)
          ? [
              {
                label:
                  shipping?.shippingFundingSource === "DRAWER"
                    ? `شحن/كمرك ${shippingAmount.toFixed(2)} د.ع: دفعه منشئ الأمر (${creatorName}) من ورديته #${shipping.shippingFundingShiftId} — يوثق بسند الصرف المستقل`
                    : `شحن/كمرك ${shippingAmount.toFixed(2)} د.ع: غير مدفوع نقداً (لا خصم من درج أو خزينة)`,
              },
            ]
          : [];
        const baseFacts: Array<{ label: string; value: string; tone?: "default" | "info" | "warn" | "success" | "danger" }> = [
          { label: "منشئ الأمر", value: creatorName },
          {
            label: "آلية التسوية",
            value: settlementLabel,
            tone: settlementType === "CASH" ? "info" : "default",
          },
          ...(cashSourceLabel
            ? [{ label: "مصدر السداد النقدي", value: cashSourceLabel, tone: "info" as const }]
            : []),
          ...(usd && agreedRate
            ? [
                {
                  label: "سعر الصرف المثبت",
                  value: `${money(agreedRate).toFixed(2)} د.ع/$ — المعادل ${totalIqd} د.ع`,
                  tone:
                    rateSanity?.status === "ANOMALOUS"
                      ? ("danger" as const)
                      : rateSanity?.status === "WARN"
                        ? ("warn" as const)
                        : ("info" as const),
                },
              ]
            : []),
          ...(shippingAmount.gt(0)
            ? [
                { label: "قيمة البضاعة", value: `${totalIqd} د.ع` },
                { label: "أجور الشحن والكمرك", value: `${shippingAmount.toFixed(2)} د.ع`, tone: "warn" as const },
                { label: "الإجمالي مع الشحن", value: `${totalWithShippingIqd} د.ع`, tone: "info" as const },
              ]
            : []),
          ...(rateSanity?.status === "ANOMALOUS" && rateSanity.message
            ? [{ label: "شذوذ سعر الصرف", value: rateSanity.message, tone: "danger" as const }]
            : []),
          ...(costAnomalyMessages.length > 0
            ? [
                {
                  label: "انحراف تكلفة الوحدة",
                  value: costAnomalyMessages[0] + (costAnomalyMessages.length > 1 ? ` (و${costAnomalyMessages.length - 1} أصناف أخرى)` : ""),
                  tone: "warn" as const,
                },
              ]
            : []),
        ];
        const shippingNotice = shippingAmount.gt(0)
          ? shipping?.shippingFundingSource === "DRAWER"
            ? {
                tone: (r.kind === "CANCEL_ORDER" ? "warn" : "info") as "warn" | "info",
                text: `أجور الشحن/الكمرك (${shippingAmount.toFixed(2)} د.ع) دفعها منشئ الأمر (${creatorName}) من ورديته رقم #${shipping.shippingFundingShiftId}؛ وليست من درج المعتمد. هذا القرار ينشئ طلب صرف معلقاً فقط، ويوثق الدفع عند اعتماد سند الشحن مستقلاً.${r.kind === "CANCEL_ORDER" ? " تنبيه: إلغاء البضاعة يبقي الشحن المدفوع دون استلام بضاعة." : ""}`,
              }
            : {
                tone: "info" as const,
                text: `أجور الشحن/الكمرك (${shippingAmount.toFixed(2)} د.ع) غير مدفوعة نقداً؛ لا يترتب عليها خصم من درج أو خزينة عند الاعتماد.`,
              }
          : null;
        const anomalyTexts = [
          ...(rateSanity && rateSanity.status !== "OK" && rateSanity.message ? [rateSanity.message] : []),
          ...costAnomalyMessages,
        ];
        const smartNotice =
          anomalyTexts.length > 0
            ? {
                tone: "warn" as const,
                text: anomalyTexts.join(" • ") + (shippingNotice ? ` — ${shippingNotice.text}` : ""),
              }
            : shippingNotice;
        const operationalContext = {
          badgeLabel: shippingAmount.gt(0) ? "تفصيل الفاتورة والشحن" : "تفصيل الفاتورة والاعتماد",
          fundingSource: shippingAmount.gt(0)
            ? shipping?.shippingFundingSource === "DRAWER"
              ? {
                  mode: "DRAWER" as const,
                  label: `درج وردية منشئ الأمر (${creatorName})`,
                  shiftId: shipping.shippingFundingShiftId != null ? Number(shipping.shippingFundingShiftId) : null,
                }
              : {
                  mode: "CREDIT" as const,
                  label: `شحن مستحق غير مدفوع نقداً — منشئ الأمر: ${creatorName} (لا خصم من درج أو خزينة)`,
                }
            : cashSourceFunding,
          facts: baseFacts,
          smartNotice,
        };
        return buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "purchase.order.control",
            id: Number(r.id),
            title: `${decisionSubkindLabel(r.kind)} · امر شراء ${r.poNumber}`,
            subkind: decisionSubkindLabel(r.kind),
            party: look.supplier(po?.supplierId),
            amount,
            currency,
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: r.requestedByName ?? look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems: [...summaryItems, ...shippingItems],
            operationalContext,
            reason: r.reason,
            hrefId: Number(r.purchaseOrderId),
            expectedVersion: Number(r.baseOrderVersion),
            confirmations:
              r.kind === "APPROVE_REVISION"
                ? [
                    {
                      key: "confirmedFullReceipt",
                      label:
                        settlementType === "CASH"
                          ? "اقر بان البضاعة وصلت كاملة ومطابقة للامر — الاعتماد يصرف النقد فورا ويسوي الفاتورة في معاملة واحدة"
                          : "اقر بان البضاعة وصلت كاملة ومطابقة للامر — الاعتماد يشغل الاستلام والفاتورة والذمة في معاملة واحدة",
                    },
                  ]
                : [],
            trigger: purchaseOrderControlTrigger(r.kind, true),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: purchaseOrderControlRequests.status }).from(purchaseOrderControlRequests).where(eq(purchaseOrderControlRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decidePurchaseOrderControl(
      {
        requestId: input.id,
        decisionKey: decisionKeyFor(input.clientRequestId),
        approve: input.action === "APPROVE",
        reason: input.reason ?? "",
        confirmedFullReceipt: input.confirmations?.confirmedFullReceipt === true,
        ...(input.cashSource !== undefined ? { cashSource: input.cashSource } : {}),
      },
      serviceActor(actor),
    );
    return outcomeMessage(input, res, `طلب ضبط امر الشراء رقم ${input.id}`);
  },
};

// ───────────────────────────── ٢) طلب الشراء الداخليّ ─────────────────────────────

export const purchaseRequisitionControlSource: DecisionSource = {
  key: "purchase.requisition.control",
  kinds: ["purchase.requisition.control"],
  gate: PURCHASES_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const raw = await listPendingPurchaseRequisitionControls(serviceActor(actor), { limit: LIST_LIMIT, order: "ASC", scan: scanPosition(scope) });
    reportScan(scope, raw, LIST_LIMIT, { hasMore: raw.length > LIST_LIMIT });
    const rows = raw.filter((r) => (scope.branchIds ? scope.branchIds.includes(Number(r.branchId)) : true));
    if (!rows.length) return [];
    const reqIds = ids(rows.map((r) => r.requisitionId));
    const [items, reqs] = await Promise.all([
      db.select().from(purchaseRequisitionItems).where(inArray(purchaseRequisitionItems.requisitionId, reqIds)),
      db.select({ id: purchaseRequisitions.id, purpose: purchaseRequisitions.purpose, neededBy: purchaseRequisitions.neededBy }).from(purchaseRequisitions).where(inArray(purchaseRequisitions.id, reqIds)),
    ]);
    const reqById = new Map(reqs.map((q) => [Number(q.id), q]));
    const [look, variants] = await Promise.all([
      lookups(db, { users: rows.map((r) => r.requestedBy), branches: rows.map((r) => r.branchId), suppliers: items.map((i) => i.preferredSupplierId) }),
      variantLabels(db, ids(items.map((i) => i.variantId))),
    ]);
    return rows
      .filter((r) => !sodHidden({ blocked: [r.requestedBy, r.creatorId, r.submittedBy], actor, ownerExempt: true, trigger: purchaseRequisitionControlTrigger() }))
      .map((r) => {
        const mine = items.filter((i) => Number(i.requisitionId) === Number(r.requisitionId));
        const summaryItems: DecisionSummaryItem[] = mine.map((i) => {
          const v = variants.get(Number(i.variantId));
          const variantText = v?.descriptor || v?.variantName || null;
          const lineTotal =
            i.estimatedUnitPrice != null
              ? round2(money(i.estimatedUnitPrice).times(Number(i.requestedBaseQuantity))).toFixed(2)
              : null;
          return {
            label: itemLabel([v?.productName, variantText]),
            variant: variantText,
            colorHex: v?.colorHex ?? null,
            sku: v?.sku ?? null,
            qty: i.requestedBaseQuantity,
            unit: "بالوحدة الأساس",
            unitPrice: i.estimatedUnitPrice ?? null,
            lineTotal,
          };
        });
        const estimated = mine.reduce(
          (sum, i) =>
            i.estimatedUnitPrice != null
              ? sum.plus(money(i.estimatedUnitPrice).times(money(i.requestedBaseQuantity)))
              : sum,
          money(0),
        );
        const preferred = mine.map((i) => look.supplier(i.preferredSupplierId)).find((s) => !!s) ?? null;
        return buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "purchase.requisition.control",
            id: Number(r.id),
            title: `${decisionSubkindLabel(r.kind)} · طلب شراء ${r.requisitionNumber}`,
            subkind: decisionSubkindLabel(r.kind),
            party: preferred,
            amount: estimated.gt(0) ? toDbMoney(round2(estimated)) : null,
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems,
            reason: [r.reason, reqById.get(Number(r.requisitionId))?.purpose].filter(Boolean).join(" — "),
            expectedVersion: Number(r.baseVersion),
            trigger: purchaseRequisitionControlTrigger(),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: purchaseRequisitionControlRequests.status }).from(purchaseRequisitionControlRequests).where(eq(purchaseRequisitionControlRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decidePurchaseRequisitionControl(
      { requestId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), approve: input.action === "APPROVE", reason: input.reason ?? "" },
      serviceActor(actor),
    );
    return outcomeMessage(input, res, `طلب ضبط طلب الشراء رقم ${input.id}`);
  },
};

// ───────────────────────────── ٣) مصروف الشراء ─────────────────────────────

export const purchaseChargeControlSource: DecisionSource = {
  key: "purchase.charge.control",
  kinds: ["purchase.charge.control"],
  gate: PURCHASES_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const rows = await perBranch(db, actor, scope, (b) => listPendingPurchaseChargeControls(b, serviceActor(actor)));
    if (!rows.length) return [];
    const charges = await db.select().from(purchaseCharges).where(inArray(purchaseCharges.id, ids(rows.map((r) => r.purchaseChargeId))));
    const chargeById = new Map(charges.map((c) => [Number(c.id), c]));
    const look = await lookups(db, { suppliers: charges.map((c) => c.payeeSupplierId), users: rows.map((r) => r.requestedBy), branches: rows.map((r) => r.branchId) });
    return rows
      .filter((r) => !sodHidden({ blocked: [r.requestedBy], actor, ownerExempt: true, trigger: purchaseChargeControlTrigger("APPROVE") }))
      .map((r) => {
        const c = chargeById.get(Number(r.purchaseChargeId));
        return buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "purchase.charge.control",
            id: Number(r.id),
            title: `${decisionSubkindLabel(r.kind)} مصروف شراء ${c?.chargeNumber ?? `#${r.purchaseChargeId}`}`,
            subkind: decisionSubkindLabel(r.kind),
            party: look.supplier(c?.payeeSupplierId),
            amount: c?.amount ?? null,
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems: c
              ? [
                  { label: `نوع المصروف: ${PURCHASE_CHARGE_TYPE_LABELS[c.chargeType] ?? c.chargeType}`, unitPrice: c.amount },
                  { label: `التسوية: ${c.settlement === "PAID" ? "مدفوع" : "ذمة"}${c.paymentMethod ? ` · ${paymentMethodCompact(c.paymentMethod)}` : ""}` },
                  { label: `الدليل: ${r.evidenceReference}` },
                ]
              : [{ label: `الدليل: ${r.evidenceReference}` }],
            reason: r.reason,
            expectedVersion: Number(r.baseChargeVersion),
            trigger: purchaseChargeControlTrigger("APPROVE"),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: purchaseChargeControlRequests.status }).from(purchaseChargeControlRequests).where(eq(purchaseChargeControlRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decidePurchaseChargeControl(
      { requestId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), action: input.action === "APPROVE" ? "APPROVE" : "REJECT", reviewReason: input.reason ?? "" },
      serviceActor(actor),
    );
    return outcomeMessage(input, res, `طلب مصروف الشراء رقم ${input.id}`);
  },
};

// ───────────────────────────── ٤) قضايا السلامة ─────────────────────────────

export const purchaseIntegritySource: DecisionSource = {
  key: "purchase.integrity.resolution",
  kinds: ["purchase.integrity.resolution"],
  gate: PURCHASES_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const rows = await perBranch(db, actor, scope, async (b) => {
      const page = await listPurchaseIntegrityCases({ branchId: b, status: "PENDING_RESOLUTION", limit: LIST_LIMIT, order: "ASC", scan: scanPosition(scope, b) }, serviceActor(actor));
      reportScan(scope, page, LIST_LIMIT, { partition: b, time: row => row.detectedAt });
      return page;
    });
    if (!rows.length) return [];
    const look = await lookups(db, { suppliers: rows.map((r) => r.supplierId), users: rows.map((r) => r.resolutionRequestedBy), branches: rows.map((r) => r.branchId) });
    return rows
      .filter((r) => !sodHidden({ blocked: [r.resolutionRequestedBy], actor, trigger: purchaseIntegrityResolutionTrigger() }))
      .map((r) =>
        buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "purchase.integrity.resolution",
            id: Number(r.id),
            title: `حل قضية سلامة ${r.caseNumber} · ${r.title}`,
            subkind: `${INTEGRITY_CODE_LABELS[r.code] ?? r.code} · ${INTEGRITY_SEVERITY_LABELS[r.severity] ?? r.severity}`,
            party: look.supplier(r.supplierId),
            amount: r.detectedAmount ?? null,
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: r.resolutionRequestedBy == null ? null : Number(r.resolutionRequestedBy),
            requestedByName: look.user(r.resolutionRequestedBy),
            requestedAt: r.resolutionRequestedAt ?? r.detectedAt,
            summaryItems: [
              { label: r.description ?? r.title },
              ...(r.resolutionEvidenceReference ? [{ label: `الدليل: ${r.resolutionEvidenceReference}` }] : []),
            ],
            reason: r.resolutionReason ?? null,
            approveVariants: [...INTEGRITY_APPROVE_VARIANTS],
            trigger: purchaseIntegrityResolutionTrigger(),
          },
          scope.now,
        ),
      );
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: purchaseIntegrityCases.status }).from(purchaseIntegrityCases).where(eq(purchaseIntegrityCases.id, id)).limit(1))[0]?.status,
      ["PENDING_RESOLUTION"],
    ),
  async decide(input, actor) {
    const subject = `قضية السلامة رقم ${input.id}`;
    const variant = input.action === "APPROVE" ? pickApproveVariant(INTEGRITY_APPROVE_VARIANTS, input.variant, subject) : null;
    const res = await decidePurchaseIntegrityResolution(
      { caseId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), decision: variant ?? "REJECT", reason: input.reason ?? "" },
      serviceActor(actor),
    );
    const outcome = input.action === "APPROVE" ? "EXECUTED" : "REJECTED";
    const chosen = variant ? INTEGRITY_APPROVE_VARIANTS.find((v) => v.key === variant)?.label : null;
    return decided(input, outcome, `${defaultMessage(outcome, subject)}${chosen ? ` الصيغة: ${chosen}.` : ""} الحالة الآن ${INTEGRITY_STATUS_LABELS[res.status] ?? res.status}.`);
  },
};

// ───────────────────────────── ٥) مرتجع الشراء ─────────────────────────────

export const purchaseReturnSource: DecisionSource = {
  key: "purchase.return.decide",
  kinds: ["purchase.return.decide"],
  gate: PURCHASES_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const rows = await perBranch(db, actor, scope, (b) => listPendingPurchaseReturnRequests(b, serviceActor(actor)));
    if (!rows.length) return [];
    const items = await db.select().from(purchaseReturnRequestItems).where(inArray(purchaseReturnRequestItems.requestId, ids(rows.map((r) => r.id))));
    const [look, variants] = await Promise.all([
      lookups(db, { suppliers: rows.map((r) => r.supplierId), users: rows.map((r) => r.requestedBy), branches: rows.map((r) => r.branchId) }),
      variantLabels(db, ids(items.map((i) => i.variantId))),
    ]);
    return rows
      .filter((r) => !sodHidden({ blocked: [r.requestedBy], actor, ownerExempt: true, trigger: purchaseReturnTrigger("APPROVE") }))
      .map((r) =>
        buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "purchase.return.decide",
            id: Number(r.id),
            title: `مرتجع شراء${r.sourceKind === "OWNER_EXCEPTION" ? " — استثناء باعتماد المالك" : ""} · ${r.settlement === "CASH" ? `استرداد نقدي (${paymentMethodCompact(r.paymentMethod)})` : "خصم من ذمة المورد"}`,
            subkind: r.settlement === "CASH" ? "نقدي" : "ذمة",
            party: look.supplier(r.supplierId),
            amount: r.requestedTotalAmount,
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems: [
              ...items
                .filter((i) => Number(i.requestId) === Number(r.id))
                .map((i) => {
                  const v = variants.get(Number(i.variantId));
                  const variantText = v?.descriptor || v?.variantName || null;
                  return {
                    label: itemLabel([v?.productName, variantText]),
                    variant: variantText,
                    colorHex: v?.colorHex ?? null,
                    sku: v?.sku ?? null,
                    qty: i.requestedBaseQuantity,
                    unit: "بالوحدة الأساس",
                    unitPrice: i.unitPriceIqd,
                    lineTotal: i.totalAmount,
                  };
                }),
              { label: `الدليل: ${evidenceLabel(r.evidenceType)} — ${r.evidenceReference}` },
            ],
            reason: r.reason,
            // لا `hrefId`: المرتجعُ (`purchaseReturns`) لا يُنشأ إلّا بالاعتماد، والرابطُ طابورُ الحوكمة.
            expectedVersion: r.baseInvoiceVersion ?? undefined,
            trigger: purchaseReturnTrigger("APPROVE"),
          },
          scope.now,
        ),
      );
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: purchaseReturnRequests.status }).from(purchaseReturnRequests).where(eq(purchaseReturnRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decidePurchaseReturn(
      { requestId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), action: input.action === "APPROVE" ? "APPROVE" : "REJECT", reviewReason: input.reason ?? "" },
      serviceActor(actor),
    );
    return outcomeMessage(input, res, `طلب مرتجع الشراء رقم ${input.id}`);
  },
};

// ───────────────────────────── ٦) عكس مرتجع الشراء ─────────────────────────────

export const purchaseReturnReversalSource: DecisionSource = {
  key: "purchase.return.reversal",
  kinds: ["purchase.return.reversal"],
  gate: PURCHASES_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const rows = await perBranch(db, actor, scope, (b) => listPendingPurchaseReturnReversalRequests(b, serviceActor(actor)));
    if (!rows.length) return [];
    const [returns, reqItems] = await Promise.all([
      db.select().from(purchaseReturns).where(inArray(purchaseReturns.id, ids(rows.map((r) => r.purchaseReturnId)))),
      db.select().from(purchaseReturnReversalRequestItems).where(inArray(purchaseReturnReversalRequestItems.requestId, ids(rows.map((r) => r.id)))),
    ]);
    const returnItems = reqItems.length
      ? await db.select().from(purchaseReturnItems).where(inArray(purchaseReturnItems.id, ids(reqItems.map((i) => i.purchaseReturnItemId))))
      : [];
    const returnById = new Map(returns.map((x) => [Number(x.id), x]));
    const returnItemById = new Map(returnItems.map((x) => [Number(x.id), x]));
    const [look, variants] = await Promise.all([
      lookups(db, { suppliers: returns.map((x) => x.supplierId), users: rows.map((r) => r.requestedBy), branches: rows.map((r) => r.branchId) }),
      variantLabels(db, ids(returnItems.map((x) => x.variantId))),
    ]);
    return rows
      .filter((r) => !sodHidden({ blocked: [r.requestedBy], actor, ownerExempt: true, trigger: purchaseReturnReversalTrigger("APPROVE") }))
      .map((r) => {
        const ret = returnById.get(Number(r.purchaseReturnId));
        const mine = reqItems.filter((i) => Number(i.requestId) === Number(r.id));
        const amount = mine.reduce((sum, i) => {
          const src = returnItemById.get(Number(i.purchaseReturnItemId));
          return src ? sum.plus(money(src.unitPrice).times(money(i.baseQuantity))) : sum;
        }, money(0));
        return buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "purchase.return.reversal",
            id: Number(r.id),
            title: `عكس مرتجع شراء ${ret?.returnNumber ?? `#${r.purchaseReturnId}`}`,
            party: look.supplier(ret?.supplierId),
            amount: amount.gt(0) ? toDbMoney(round2(amount)) : (ret?.totalAmount ?? null),
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems: [
              ...mine.map((i) => {
                const src = returnItemById.get(Number(i.purchaseReturnItemId));
                const v = src ? variants.get(Number(src.variantId)) : undefined;
                const variantText = src?.variantNameSnapshot?.trim() || v?.descriptor || v?.variantName || null;
                const lineTotal =
                  src?.unitPrice != null
                    ? round2(money(src.unitPrice).times(Number(i.baseQuantity))).toFixed(2)
                    : null;
                return {
                  label: itemLabel([src?.productNameSnapshot || v?.productName, variantText]),
                  variant: variantText,
                  colorHex: v?.colorHex ?? null,
                  sku: v?.sku ?? null,
                  qty: i.baseQuantity,
                  unit: "بالوحدة الأساس",
                  unitPrice: src?.unitPrice ?? null,
                  lineTotal,
                };
              }),
              { label: `الدليل: ${evidenceLabel(r.evidenceType)} — ${r.evidenceReference}` },
            ],
            reason: r.reason,
            hrefId: Number(r.purchaseReturnId),
            expectedVersion: Number(r.baseReturnVersion),
            trigger: purchaseReturnReversalTrigger("APPROVE"),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: purchaseReturnReversalRequests.status }).from(purchaseReturnReversalRequests).where(eq(purchaseReturnReversalRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decidePurchaseReturnReversal(
      { requestId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), action: input.action === "APPROVE" ? "APPROVE" : "REJECT", reviewReason: input.reason ?? "" },
      serviceActor(actor),
    );
    return outcomeMessage(input, res, `طلب عكس مرتجع الشراء رقم ${input.id}`);
  },
};

// ───────────────────────────── ٧) سداد المورّد ─────────────────────────────

export const supplierPaymentSource: DecisionSource = {
  key: "supplier.payment.decide",
  kinds: ["supplier.payment.decide"],
  gate: TREASURY_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const rows = await perBranch(db, actor, scope, (b) => listPendingSupplierPaymentRequests(b, serviceActor(actor)));
    if (!rows.length) return [];
    const allocations = await db.select().from(supplierPaymentRequestAllocations).where(inArray(supplierPaymentRequestAllocations.requestId, ids(rows.map((r) => r.id))));
    const invoices = allocations.length
      ? await db.select({ id: supplierInvoices.id, invoiceNumber: supplierInvoices.invoiceNumber, externalInvoiceNumber: supplierInvoices.externalInvoiceNumber }).from(supplierInvoices).where(inArray(supplierInvoices.id, ids(allocations.map((a) => a.supplierInvoiceId))))
      : [];
    const invoiceById = new Map(invoices.map((i) => [Number(i.id), i]));
    const look = await lookups(db, {
      suppliers: rows.map((r) => r.supplierId),
      users: [...rows.map((r) => r.requestedBy), ...rows.map((r) => r.cashSource?.payerUserId)],
      branches: rows.map((r) => r.branchId),
    });
    return rows
      .filter((r) => !sodHidden({ blocked: [r.requestedBy], actor, ownerExempt: true, trigger: supplierPaymentTrigger("APPROVE") }))
      .map((r) => {
        const usd = r.currency === "USD";
        const payerName =
          r.cashSource?.payerUserId != null
            ? (look.user(r.cashSource.payerUserId) ?? `#${r.cashSource.payerUserId}`)
            : null;
        const methodLabel = paymentMethodCompact(r.paymentMethod);
        return buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "supplier.payment.decide",
            id: Number(r.id),
            title: `سداد مورد · ${methodLabel}${r.externalReference ? ` · ${r.externalReference}` : ""}`,
            subkind: methodLabel,
            party: look.supplier(r.supplierId),
            amount: usd ? r.requestedCurrencyAmount : r.requestedAmount,
            currency: usd ? "USD" : "IQD",
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems: [
              ...allocations
                .filter((a) => Number(a.requestId) === Number(r.id))
                .map((a) => {
                  const inv = invoiceById.get(Number(a.supplierInvoiceId));
                  return { label: `فاتورة ${inv?.externalInvoiceNumber ?? inv?.invoiceNumber ?? `#${a.supplierInvoiceId}`}`, unitPrice: usd ? a.requestedCurrencyAmount : a.requestedAmount };
                }),
              { label: `الدليل: ${evidenceLabel(r.evidenceType)} — ${r.evidenceReference}` },
              ...(r.paymentMethod === "CASH" ? [{ label: r.cashSource ? r.cashSource.mode === "DRAWER" ? `مصدر السداد: درج الدافع (${payerName})، وردية #${r.cashSource.shiftId}؛ ليس درج المعتمد` : "مصدر السداد: الخزينة المحددة صراحة في الطلب" : "طلب نقدي بلا مصدر موثق: يلزم رفضه وإعادة تقديمه" }] : []),
            ],
            reason: r.reason,
            trigger: supplierPaymentTrigger("APPROVE"),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: supplierPaymentRequests.status }).from(supplierPaymentRequests).where(eq(supplierPaymentRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decideSupplierPayment(
      { requestId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), action: input.action === "APPROVE" ? "APPROVE" : "REJECT", reviewReason: input.reason ?? "" },
      serviceActor(actor),
      SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY,
    );
    return outcomeMessage(input, res, `طلب سداد المورد رقم ${input.id}`);
  },
};

// ───────────────────────────── ٨) استرداد سداد المورّد ─────────────────────────────

export const supplierPaymentRefundSource: DecisionSource = {
  key: "supplier.payment.refund",
  kinds: ["supplier.payment.refund"],
  gate: TREASURY_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const pages = await perBranch(db, actor, scope, async (b) => {
      const position = scanPosition(scope, b);
      const page = await listPendingSupplierPaymentRefundRequests({ branchId: b, limit: LIST_LIMIT,
        cursor: position ? { id: position.id, requestedAt: new Date(position.at!) } : undefined }, serviceActor(actor));
      reportScan(scope, page.rows, LIST_LIMIT, { hasMore: page.hasMore, partition: b, time: row => row.requestedAt });
      return page.rows;
    });
    if (!pages.length) return [];
    const payments = await db.select().from(supplierPayments).where(inArray(supplierPayments.id, ids(pages.map((r) => r.supplierPaymentId))));
    const paymentById = new Map(payments.map((p) => [Number(p.id), p]));
    const look = await lookups(db, {
      suppliers: payments.map((p) => p.supplierId),
      users: [...pages.map((r) => r.requestedBy), ...pages.map((r) => r.cashSource?.receiverUserId)],
      branches: pages.map((r) => r.branchId),
    });
    return pages
      .filter((r) => !sodHidden({ blocked: [r.requestedBy], actor, ownerExempt: true, trigger: supplierPaymentRefundTrigger("APPROVE") }))
      .map((r) => {
        const p = paymentById.get(Number(r.supplierPaymentId));
        const usd = p?.currency === "USD";
        const receiverName =
          r.cashSource?.receiverUserId != null
            ? (look.user(r.cashSource.receiverUserId) ?? `#${r.cashSource.receiverUserId}`)
            : null;
        const refundMethodLabel = paymentMethodCompact(r.refundMethod);
        return buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "supplier.payment.refund",
            id: Number(r.id),
            title: `استرداد سداد مورد ${p?.paymentNumber ?? `#${r.supplierPaymentId}`} · ${refundMethodLabel}`,
            subkind: refundMethodLabel,
            party: look.supplier(p?.supplierId),
            amount: usd ? r.requestedCurrencyAmount : r.requestedAmount,
            currency: usd ? "USD" : "IQD",
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems: [
              { label: `الدفعة الاصلية ${p?.paymentNumber ?? ""}`, unitPrice: p ? (usd ? p.currencyAmount : p.amount) : null },
              { label: `الدليل: ${evidenceLabel(r.evidenceType)} — ${r.evidenceReference}` },
              ...(r.refundMethod === "CASH" ? [{ label: r.cashSource ? r.cashSource.mode === "DRAWER" ? `وجهة القبض: درج المستلم (${receiverName})، وردية #${r.cashSource.shiftId}؛ ليس درج المعتمد` : "وجهة القبض: الخزينة المحددة صراحة في الطلب" : "طلب استرداد نقدي بلا وجهة موثقة: يلزم رفضه وإعادة تقديمه" }] : []),
            ],
            reason: r.reason,
            expectedVersion: Number(r.basePaymentVersion),
            trigger: supplierPaymentRefundTrigger("APPROVE"),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: supplierPaymentRefundRequests.status }).from(supplierPaymentRefundRequests).where(eq(supplierPaymentRefundRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decideSupplierPaymentRefund(
      { requestId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), action: input.action === "APPROVE" ? "APPROVE" : "REJECT", reviewReason: input.reason ?? "" },
      serviceActor(actor),
      SUPPLIER_PAYMENT_TREASURY_DECISION_CAPABILITY,
    );
    return outcomeMessage(input, res, `طلب استرداد سداد المورد رقم ${input.id}`);
  },
};

// ───────────────────────────── ٩) عكس استلام البضاعة ─────────────────────────────

export const goodsReceiptReversalSource: DecisionSource = {
  key: "purchase.goodsReceipt.reversal",
  kinds: ["purchase.goodsReceipt.reversal"],
  gate: PURCHASES_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const rows = await perBranch(db, actor, scope, (b) => listPendingGoodsReceiptReversals(b, serviceActor(actor)));
    if (!rows.length) return [];
    const [receipts, reqItems] = await Promise.all([
      db.select().from(goodsReceipts).where(inArray(goodsReceipts.id, ids(rows.map((r) => r.goodsReceiptId)))),
      db.select().from(goodsReceiptReversalRequestItems).where(inArray(goodsReceiptReversalRequestItems.requestId, ids(rows.map((r) => r.id)))),
    ]);
    const receiptItems = reqItems.length
      ? await db.select().from(goodsReceiptItems).where(inArray(goodsReceiptItems.id, ids(reqItems.map((i) => i.goodsReceiptItemId))))
      : [];
    const receiptById = new Map(receipts.map((x) => [Number(x.id), x]));
    const receiptItemById = new Map(receiptItems.map((x) => [Number(x.id), x]));
    const poIds = ids(receipts.map((x) => x.purchaseOrderId));
    const orders = poIds.length ? await db.select({ id: purchaseOrders.id, createdBy: purchaseOrders.createdBy, approvedBy: purchaseOrders.approvedBy }).from(purchaseOrders).where(inArray(purchaseOrders.id, poIds)) : [];
    const orderById = new Map(orders.map((o) => [Number(o.id), o]));
    const [look, variants] = await Promise.all([
      lookups(db, { suppliers: receipts.map((x) => x.supplierId), users: rows.map((r) => r.requestedBy), branches: rows.map((r) => r.branchId) }),
      variantLabels(db, ids(receiptItems.map((i) => i.variantId))),
    ]);
    return rows
      .filter((r) => {
        const receipt = receiptById.get(Number(r.goodsReceiptId));
        const po = receipt ? orderById.get(Number(receipt.purchaseOrderId)) : undefined;
        return !sodHidden({ blocked: [r.requestedBy, receipt?.createdBy, receipt?.postedBy, po?.createdBy, po?.approvedBy], actor, ownerExempt: true, trigger: goodsReceiptReversalTrigger("APPROVE") });
      })
      .map((r) => {
        const receipt = receiptById.get(Number(r.goodsReceiptId));
        const mine = reqItems.filter((i) => Number(i.requestId) === Number(r.id));
        const amount = mine.reduce((sum, i) => {
          const src = receiptItemById.get(Number(i.goodsReceiptItemId));
          return src ? sum.plus(money(src.unitCostIqd).times(money(i.baseQuantity))) : sum;
        }, money(0));
        return buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "purchase.goodsReceipt.reversal",
            id: Number(r.id),
            title: `عكس استلام بضاعة ${receipt?.receiptNumber ?? `#${r.goodsReceiptId}`}`,
            party: look.supplier(receipt?.supplierId),
            amount: amount.gt(0) ? toDbMoney(round2(amount)) : (receipt?.totalAmount ?? null),
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems: mine.map((i) => {
              const src = receiptItemById.get(Number(i.goodsReceiptItemId));
              const v = src ? variants.get(Number(src.variantId)) : undefined;
              const variantText = v?.descriptor || v?.variantName || null;
              const lineTotal =
                src?.unitCostIqd != null
                  ? round2(money(src.unitCostIqd).times(Number(i.baseQuantity))).toFixed(2)
                  : null;
              return {
                label: itemLabel([v?.productName, variantText]),
                variant: variantText,
                colorHex: v?.colorHex ?? null,
                sku: v?.sku ?? null,
                qty: i.baseQuantity,
                unit: "بالوحدة الأساس",
                unitPrice: src?.unitCostIqd ?? null,
                lineTotal,
              };
            }),
            reason: r.reason,
            expectedVersion: Number(r.baseReceiptVersion),
            trigger: goodsReceiptReversalTrigger("APPROVE"),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: goodsReceiptReversalRequests.status }).from(goodsReceiptReversalRequests).where(eq(goodsReceiptReversalRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decideGoodsReceiptReversal(
      { requestId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), action: input.action === "APPROVE" ? "APPROVE" : "REJECT", reviewReason: input.reason ?? "" },
      serviceActor(actor),
    );
    return outcomeMessage(input, res, `طلب عكس الاستلام رقم ${input.id}`);
  },
};

// ───────────────────────────── ١٠) عكس فاتورة المورّد ─────────────────────────────

export const supplierInvoiceApprovalSource: DecisionSource = {
  key: "purchase.supplierInvoice.reversal",
  kinds: ["purchase.supplierInvoice.reversal"],
  gate: PURCHASES_GATE,
  supportedActions: APPROVE_OR_REJECT,
  async list(actor, scope) {
    const db = requireDb();
    const rows = await perBranch(db, actor, scope, (b) => listPendingSupplierInvoiceApprovals(b, serviceActor(actor)));
    if (!rows.length) return [];
    const invoiceIds = ids(rows.map((r) => r.supplierInvoiceId));
    const [invoices, lines] = await Promise.all([
      db.select().from(supplierInvoices).where(inArray(supplierInvoices.id, invoiceIds)),
      db.select().from(supplierInvoiceLines).where(inArray(supplierInvoiceLines.supplierInvoiceId, invoiceIds)),
    ]);
    const invoiceById = new Map(invoices.map((i) => [Number(i.id), i]));
    const revItemIds = ids(lines.map((l) => l.purchaseOrderRevisionItemId));
    const [look, revItems] = await Promise.all([
      lookups(db, { suppliers: invoices.map((i) => i.supplierId), users: rows.map((r) => r.requestedBy), branches: rows.map((r) => r.branchId) }),
      revItemIds.length
        ? db.select().from(purchaseOrderRevisionItems).where(inArray(purchaseOrderRevisionItems.id, revItemIds))
        : Promise.resolve([]),
    ]);
    const revItemById = new Map(revItems.map((it) => [Number(it.id), it]));
    return rows
      .filter((r) => {
        const inv = invoiceById.get(Number(r.supplierInvoiceId));
        return !sodHidden({ blocked: [r.requestedBy, inv?.createdBy], actor, ownerExempt: true, trigger: supplierInvoiceApprovalTrigger(r.kind, "APPROVE") });
      })
      .map((r) => {
        const inv = invoiceById.get(Number(r.supplierInvoiceId));
        const usd = inv?.currency === "USD";
        const hasNoDiscount = Number(inv?.discountAmount ?? 0) === 0;
        return buildRow(
          {
            ...GOVERNANCE_DEFAULTS,
            kind: "purchase.supplierInvoice.reversal",
            id: Number(r.id),
            title: `${decisionSubkindLabel(r.kind)} · فاتورة مورد ${inv?.externalInvoiceNumber ?? inv?.invoiceNumber ?? `#${r.supplierInvoiceId}`}`,
            subkind: decisionSubkindLabel(r.kind),
            party: look.supplier(inv?.supplierId),
            amount: usd ? (inv?.usdTotal ?? null) : (inv?.totalAmount ?? null),
            currency: usd ? "USD" : "IQD",
            branchId: Number(r.branchId),
            branchName: look.branch(r.branchId),
            requestedBy: Number(r.requestedBy),
            requestedByName: look.user(r.requestedBy),
            requestedAt: r.requestedAt,
            summaryItems: [
              ...lines
                .filter((l) => Number(l.supplierInvoiceId) === Number(r.supplierInvoiceId))
                .map((l) => {
                  const revItem = l.purchaseOrderRevisionItemId != null ? revItemById.get(Number(l.purchaseOrderRevisionItemId)) : undefined;
                  const dashIdx = l.description ? l.description.indexOf(" — ") : -1;
                  const descVariant = dashIdx > 0 ? l.description.slice(dashIdx + 3).trim() || null : null;
                  const variantText = revItem?.variantNameSnapshot || descVariant || null;
                  const canPairLineTotal = hasNoDiscount && Number(l.taxAmount ?? 0) === 0;
                  return {
                    label: l.description || itemLabel([revItem?.productNameSnapshot, variantText]),
                    variant: variantText,
                    sku: revItem?.skuSnapshot ?? null,
                    qty: l.invoicedBaseQuantity,
                    unit: "بالوحدة الأساس",
                    unitPrice: usd ? l.usdUnitPrice : l.unitPriceIqd,
                    lineTotal: canPairLineTotal ? (usd ? (l.usdTotal ?? l.totalAmount) : l.totalAmount) : null,
                  };
                }),
              ...(r.evidenceReference ? [{ label: `الدليل: ${evidenceLabel(r.evidenceType)} — ${r.evidenceReference}` }] : []),
            ],
            reason: r.reason,
            expectedVersion: r.baseInvoiceVersion ?? undefined,
            trigger: supplierInvoiceApprovalTrigger(r.kind, "APPROVE"),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () => (await requireDb().select({ status: supplierInvoiceApprovalRequests.status }).from(supplierInvoiceApprovalRequests).where(eq(supplierInvoiceApprovalRequests.id, id)).limit(1))[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const res = await decideSupplierInvoiceApproval(
      { requestId: input.id, decisionKey: decisionKeyFor(input.clientRequestId), action: input.action === "APPROVE" ? "APPROVE" : "REJECT", reviewReason: input.reason ?? "" },
      serviceActor(actor),
    );
    return outcomeMessage(input, res, `طلب عكس فاتورة المورد رقم ${input.id}`);
  },
};

export const PURCHASING_SOURCES: readonly DecisionSource[] = [
  purchaseOrderControlSource,
  purchaseRequisitionControlSource,
  purchaseChargeControlSource,
  purchaseIntegritySource,
  purchaseReturnSource,
  purchaseReturnReversalSource,
  supplierPaymentSource,
  supplierPaymentRefundSource,
  goodsReceiptReversalSource,
  supplierInvoiceApprovalSource,
];

/** للاختبار: الأنواع التي يغطّيها هذا الملفّ. */
export const PURCHASING_KINDS: readonly DecisionKind[] = PURCHASING_SOURCES.flatMap((s) => s.kinds);

export { moneyText as _moneyText };
