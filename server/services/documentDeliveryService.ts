import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  accountingEntries,
  conversations,
  conversationMessages,
  customers,
  deliveryConsignments,
  digitalOfferings,
  digitalSaleDetails,
  digitalSaleIntentItems,
  invoiceItems,
  invoices,
  productUnits,
  productVariants,
  products,
  quotationItems,
  quotations,
  receipts,
  shifts,
  users,
  waOutbox,
  waTemplates,
  workOrders,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { normalizeIraqPhoneE164 } from "../lib/phone";
import { phoneMatchSuffix } from "../lib/similarMatch";
import {
  generateOfficialDocumentPdf,
  officialDocumentFilename,
  type OfficialDocumentKind,
  type OfficialDocumentPdfData,
} from "./officialDocumentPdf";
import { enqueueAndDispatch, getActiveWaIntegration } from "./whatsapp/outboxService";
import { variantDisplayName } from "../../shared/variantDisplay";
import {
  buildWorkOrderInvoiceItemName,
  type WorkOrderInvoiceSpecSnapshot,
} from "../../shared/workOrderInvoiceContract";
import {
  DIGITAL_BASKET_REFERENCE_LABEL,
  digitalSaleReferenceLabel,
} from "../../shared/digitalSale";
import { money, round2 } from "./money";
import { isDeadInvoiceStatus } from "../../shared/invoiceStatus";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import { loadInvoiceExtraCharges } from "./invoiceExtraChargesRead";
import { loadCustomerReceiptInvoicePayments } from "./customerReceiptProjection";
import { getCompanyProfile, type CompanyProfileView } from "./companyProfileService";
import type { CompanyIdentityData } from "../../shared/companyIdentity";

function toCompanyIdentityPartial(
  profile: CompanyProfileView | null,
): Partial<CompanyIdentityData> | null {
  if (!profile) return null;
  return {
    name: profile.name,
    sub: profile.tradeName ?? undefined,
    short: profile.shortName ?? undefined,
    subtitle: profile.legalSubtitle ?? undefined,
    footer: profile.footerText ?? undefined,
    address: profile.address ?? undefined,
    taxId: profile.taxNumber ?? "",
    commercialRegistry: profile.commercialRegistry ?? "",
    chamberLicense: profile.chamberLicense ?? "",
    phones: profile.phones.length
      ? profile.phones.map((p) => ({ l: p.label, n: p.number }))
      : undefined,
    logoUrl: profile.logoUrl,
  };
}
import { consignmentCreditCollectionSql } from "./delivery/creditCollectionTerms";
import type { TenderBreakdownLeg } from "@shared/tenderBreakdown";

export interface OfficialDigitalSaleDetailSnapshot {
  invoiceItemId: number;
  offeringType: string;
  referenceLabel: string;
  providerReference: string | null;
  studentNameSnapshot: string | null;
  studentPhoneSnapshot: string | null;
  guardianPhoneSnapshot: string | null;
  studentAddressSnapshot: string | null;
  subscriptionDurationDays: number | null;
  expiresAt: string | null;
}

const BAGHDAD_OFFSET_MS = 3 * 3600_000;
const pad2 = (n: number) => String(n).padStart(2, "0");

export function computeOfficialSubscriptionExpiryBaghdad(
  durationDays: number | null | undefined,
  baseDate: string | Date | null | undefined,
): string | null {
  const days =
    typeof durationDays === "number" &&
    Number.isFinite(durationDays) &&
    durationDays > 0
      ? Math.trunc(durationDays)
      : null;
  if (days == null || baseDate == null || baseDate === "") return null;
  let y: number;
  let m: number;
  let d: number;
  if (typeof baseDate === "string") {
    const trimmed = baseDate.trim();
    if (!trimmed) return null;
    const ymd = /^(\d{4})[-/](\d{2})[-/](\d{2})$/.exec(trimmed);
    const dmy = !ymd ? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(trimmed) : null;
    if (ymd || dmy) {
      y = ymd ? Number(ymd[1]) : Number(dmy![3]);
      m = ymd ? Number(ymd[2]) : Number(dmy![2]);
      d = ymd ? Number(ymd[3]) : Number(dmy![1]);
      const check = new Date(Date.UTC(y, m - 1, d));
      if (
        check.getUTCFullYear() !== y ||
        check.getUTCMonth() !== m - 1 ||
        check.getUTCDate() !== d
      ) {
        return null;
      }
    } else {
      const dt = new Date(trimmed);
      if (Number.isNaN(dt.getTime())) return null;
      const b = new Date(dt.getTime() + BAGHDAD_OFFSET_MS);
      y = b.getUTCFullYear();
      m = b.getUTCMonth() + 1;
      d = b.getUTCDate();
    }
  } else {
    if (Number.isNaN(baseDate.getTime())) return null;
    const b = new Date(baseDate.getTime() + BAGHDAD_OFFSET_MS);
    y = b.getUTCFullYear();
    m = b.getUTCMonth() + 1;
    d = b.getUTCDate();
  }
  const target = new Date(Date.UTC(y, m - 1, d + days));
  return `${target.getUTCFullYear()}/${pad2(target.getUTCMonth() + 1)}/${pad2(target.getUTCDate())}`;
}

export function formatOfficialDigitalSaleDetailSpec(
  detail: {
    fulfillmentStatus?: string | null;
    offeringType?: string | null;
    providerBasketKey?: string | null;
    referenceLabel?: string | null;
    providerReference?: string | null;
    studentNameSnapshot?: string | null;
    studentPhoneSnapshot?: string | null;
    guardianPhoneSnapshot?: string | null;
    studentAddressSnapshot?: string | null;
    subscriptionDurationDays?: number | null;
    createdAt?: string | Date | null;
  },
  fallbackInvoiceDate?: string | Date | null,
): string | null {
  if (
    detail.fulfillmentStatus === "REVERSED" ||
    detail.fulfillmentStatus === "LOSS_REFUND"
  ) {
    const parts: string[] = [];
    if (detail.studentNameSnapshot?.trim()) {
      parts.push(`الطالب: ${detail.studentNameSnapshot.trim()}`);
    }
    parts.push(
      detail.fulfillmentStatus === "LOSS_REFUND"
        ? "الحالة: مسترد — ملغى (غير فعال)"
        : "الحالة: معكوس — ملغى (غير فعال)",
    );
    return parts.join(" · ");
  }

  const parts: string[] = [];
  if (detail.studentNameSnapshot?.trim()) {
    parts.push(`الطالب: ${detail.studentNameSnapshot.trim()}`);
  }
  if (detail.studentPhoneSnapshot?.trim()) {
    parts.push(`هاتف الطالب: ${detail.studentPhoneSnapshot.trim()}`);
  }
  if (detail.guardianPhoneSnapshot?.trim()) {
    parts.push(`هاتف ولي الأمر: ${detail.guardianPhoneSnapshot.trim()}`);
  }
  if (detail.studentAddressSnapshot?.trim()) {
    parts.push(`العنوان: ${detail.studentAddressSnapshot.trim()}`);
  }
  if (detail.providerReference?.trim()) {
    const refLabel =
      detail.referenceLabel?.trim() ||
      (detail.providerBasketKey
        ? DIGITAL_BASKET_REFERENCE_LABEL
        : digitalSaleReferenceLabel(detail.offeringType));
    parts.push(`${refLabel}: ${detail.providerReference.trim()}`);
  }
  const days =
    typeof detail.subscriptionDurationDays === "number" &&
    Number.isFinite(detail.subscriptionDurationDays) &&
    detail.subscriptionDurationDays > 0
      ? Math.trunc(detail.subscriptionDurationDays)
      : null;
  const expiryYmd = computeOfficialSubscriptionExpiryBaghdad(
    days,
    detail.createdAt ?? fallbackInvoiceDate ?? null,
  );
  if (days != null && expiryYmd) {
    parts.push(`مدة الاشتراك: ${days} يوم · ينتهي في: ${expiryYmd}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export interface OfficialDocumentSnapshot {
  documentId: number;
  kind: OfficialDocumentKind;
  branchId: number;
  ownerId: number | null;
  shiftType?: string | null;
  sourceType?: string | null;
  workOrderOwnerId?: number | null;
  workOrderOwnerIds?: number[];
  customerId: number | null;
  customerPhone: string | null;
  customerConsent: "UNKNOWN" | "OPTED_IN" | "OPTED_OUT";
  extraCharges?: InvoiceExtraChargesSummary | null;
  digitalSaleDetails?: OfficialDigitalSaleDetailSnapshot[];
  pdfData: OfficialDocumentPdfData;
}

export interface DocumentAccessScope {
  scopedBranchId: number | null;
  scopedOwnerId: number | null;
  invoiceScope?: "sales" | "reception" | "print" | null;
}

function notFound(): never {
  throw new TRPCError({ code: "NOT_FOUND", message: "المستند غير موجود أو لا تملك صلاحية الوصول إليه." });
}

export function assertOfficialDocumentAccess(
  document: OfficialDocumentSnapshot,
  scope: DocumentAccessScope,
): void {
  if (scope.scopedBranchId != null && document.branchId !== scope.scopedBranchId) notFound();
  if (document.kind === "INVOICE") {
    if (scope.invoiceScope === "print" && document.shiftType !== "PRINT_SERVICES") {
      notFound();
    }
    if (
      scope.invoiceScope === "reception" &&
      document.shiftType !== "RECEPTION" &&
      document.sourceType !== "WORKORDER" &&
      document.sourceType !== "ORDER" &&
      !(document.workOrderOwnerIds && document.workOrderOwnerIds.length > 0)
    ) {
      notFound();
    }
  }
  if (
    document.kind === "INVOICE"
    && scope.scopedOwnerId != null
    && document.ownerId !== scope.scopedOwnerId
    && document.workOrderOwnerId !== scope.scopedOwnerId
    && !(document.workOrderOwnerIds ?? []).includes(scope.scopedOwnerId)
  ) {
    notFound();
  }
  if (
    document.kind === "QUOTATION"
    && scope.scopedOwnerId != null
    && document.ownerId !== scope.scopedOwnerId
  ) {
    notFound();
  }
}

export async function loadOfficialDocumentSnapshot(
  kind: OfficialDocumentKind,
  documentId: number,
): Promise<OfficialDocumentSnapshot> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة." });

  if (kind === "INVOICE") {
    const row = (
      await db
        .select({
          id: invoices.id,
          branchId: invoices.branchId,
          ownerId: invoices.createdBy,
          customerId: invoices.customerId,
          number: invoices.invoiceNumber,
          date: invoices.invoiceDate,
          customerName: customers.name,
          customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
          customerConsent: customers.waConsent,
          contactName: invoices.contactName,
          contactPhone: invoices.contactPhone,
          subtotal: invoices.subtotal,
          discountAmount: invoices.discountAmount,
          taxAmount: invoices.taxAmount,
          total: invoices.total,
          paidAmount: invoices.paidAmount,
          // status + returnedTotal يحدّدان دورة الحياة (ميّتة/حيّة) وحساب المطالبة.
          // انظر CP-OUT-PDF-01: PDF فاتورة مرتجعة كان يعرض «المتبقي 250» بلا وسم لأنّ
          // هذين الحقلين لم يكونا محمولَين في اللقطة.
          status: invoices.status,
          returnedTotal: invoices.returnedTotal,
          paymentMode: invoices.paymentMode,
          paymentMethod: invoices.paymentMethod,
          deliveryFee: invoices.deliveryFee,
          deliveryFree: invoices.deliveryFree,
          deliveryWaivedAmount: invoices.deliveryWaivedAmount,
          cashRoundingAdjustment: invoices.cashRoundingAdjustment,
          notes: invoices.notes,
          sourceType: invoices.sourceType,
          sourceId: invoices.sourceId,
          correctionOfInvoiceId: invoices.correctionOfInvoiceId,
          shiftType: shifts.shiftType,
        })
        .from(invoices)
        .leftJoin(customers, eq(invoices.customerId, customers.id))
        .leftJoin(shifts, eq(invoices.shiftId, shifts.id))
        .where(eq(invoices.id, documentId))
        .limit(1)
    )[0];
    if (!row) notFound();
    const woCustomer = alias(customers, "wo_doc_customer");
    const woRows = await db
      .select({
        id: workOrders.id,
        orderNumber: workOrders.orderNumber,
        title: workOrders.title,
        customizationText: workOrders.customizationText,
        quantity: workOrders.quantity,
        createdBy: workOrders.createdBy,
        customerId: workOrders.customerId,
        woCustomerName: woCustomer.name,
        woCustomerPhone: sql<string | null>`COALESCE(NULLIF(${woCustomer.whatsapp}, ''), NULLIF(${woCustomer.phone}, ''), NULLIF(${woCustomer.phone2}, ''), NULLIF(${woCustomer.phone3}, ''))`,
        woCustomerConsent: woCustomer.waConsent,
        contactName: workOrders.contactName,
        contactPhone: workOrders.contactPhone,
        deliveryPhone: workOrders.deliveryPhone,
      })
      .from(workOrders)
      .leftJoin(woCustomer, eq(workOrders.customerId, woCustomer.id))
      .where(eq(workOrders.invoiceId, documentId));
    const workOrderOwnerIds = Array.from(
      new Set(woRows.map((w) => w.createdBy).filter((id): id is number => id != null).map(Number)),
    );
    const woWithCustomer = woRows.find((w) => w.customerId != null);
    const woWithName = woRows.find((w) => w.woCustomerName?.trim());
    const woWithPhone = woRows.find((w) => w.woCustomerPhone?.trim());
    const woWithContactName = woRows.find((w) => w.contactName?.trim());
    const woWithContactPhone = woRows.find((w) => w.contactPhone?.trim());
    const woWithDeliveryPhone = woRows.find((w) => w.deliveryPhone?.trim());
    const resolvedCustomerId =
      row.customerId != null
        ? Number(row.customerId)
        : woWithCustomer?.customerId != null
          ? Number(woWithCustomer.customerId)
          : null;
    const resolvedCustomerName =
      row.customerName?.trim()
      || woWithName?.woCustomerName?.trim()
      || row.contactName?.trim()
      || woWithContactName?.contactName?.trim()
      || null;
    const resolvedCustomerPhone =
      row.customerPhone?.trim()
      || woWithPhone?.woCustomerPhone?.trim()
      || row.contactPhone?.trim()
      || woWithContactPhone?.contactPhone?.trim()
      || woWithDeliveryPhone?.deliveryPhone?.trim()
      || null;
    const resolvedCustomerConsent =
      row.customerId != null
        ? (row.customerConsent ?? "UNKNOWN")
        : (woWithCustomer?.woCustomerConsent ?? "UNKNOWN");
    const items = await db
      .select({
        id: invoiceItems.id,
        productName: products.name,
        itemNameSnapshot: invoiceItems.itemNameSnapshot,
        specSnapshotJson: invoiceItems.specSnapshotJson,
        variantName: productVariants.variantName,
        color: productVariants.color,
        size: productVariants.size,
        colorHex: productVariants.colorHex,
        variantKind: productVariants.variantKind,
        sku: productVariants.sku,
        unitName: productUnits.unitName,
        quantity: invoiceItems.quantity,
        unitPrice: invoiceItems.unitPrice,
        total: invoiceItems.total,
      })
      .from(invoiceItems)
      .leftJoin(productVariants, eq(invoiceItems.variantId, productVariants.id))
      .leftJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(productUnits, eq(invoiceItems.productUnitId, productUnits.id))
      .where(eq(invoiceItems.invoiceId, documentId));

    const digitalRows =
      items.length > 0
        ? await db
            .select({
              invoiceItemId: digitalSaleDetails.invoiceItemId,
              fulfillmentStatus: digitalSaleDetails.fulfillmentStatus,
              providerReference: digitalSaleDetails.providerReference,
              studentNameSnapshot: digitalSaleDetails.studentNameSnapshot,
              studentPhoneSnapshot: digitalSaleDetails.studentPhoneSnapshot,
              guardianPhoneSnapshot: digitalSaleDetails.guardianPhoneSnapshot,
              studentAddressSnapshot: digitalSaleDetails.studentAddressSnapshot,
              createdAt: digitalSaleDetails.createdAt,
              offeringType: digitalOfferings.offeringType,
              subscriptionDurationDays:
                digitalSaleDetails.subscriptionDurationDaysSnapshot,
              providerBasketKey: digitalSaleIntentItems.providerBasketKey,
            })
            .from(digitalSaleDetails)
            .innerJoin(
              digitalOfferings,
              eq(digitalSaleDetails.offeringId, digitalOfferings.id),
            )
            .leftJoin(
              digitalSaleIntentItems,
              eq(digitalSaleDetails.intentItemId, digitalSaleIntentItems.id),
            )
            .where(eq(digitalSaleDetails.invoiceId, documentId))
            .orderBy(asc(digitalSaleDetails.id))
        : [];
    const digitalRowByItemId = new Map(
      digitalRows.map((d) => [Number(d.invoiceItemId), d]),
    );
    const activeDigitalSnapshots: OfficialDigitalSaleDetailSnapshot[] =
      digitalRows
        .filter(
          (d) =>
            d.fulfillmentStatus !== "REVERSED" &&
            d.fulfillmentStatus !== "LOSS_REFUND",
        )
        .map((d) => {
          const days =
            typeof d.subscriptionDurationDays === "number" &&
            d.subscriptionDurationDays > 0
              ? Math.trunc(d.subscriptionDurationDays)
              : null;
          return {
            invoiceItemId: Number(d.invoiceItemId),
            offeringType: d.offeringType,
            referenceLabel: d.providerBasketKey
              ? DIGITAL_BASKET_REFERENCE_LABEL
              : digitalSaleReferenceLabel(d.offeringType),
            providerReference: d.providerReference ?? null,
            studentNameSnapshot: d.studentNameSnapshot ?? null,
            studentPhoneSnapshot: d.studentPhoneSnapshot ?? null,
            guardianPhoneSnapshot: d.guardianPhoneSnapshot ?? null,
            studentAddressSnapshot: d.studentAddressSnapshot ?? null,
            subscriptionDurationDays: days,
            expiresAt: computeOfficialSubscriptionExpiryBaghdad(
              days,
              d.createdAt ?? row.date,
            ),
          };
        });

    const woPrimary = woRows[0] ?? null;
    const formatPdfSpec = (
      spec: WorkOrderInvoiceSpecSnapshot | null | undefined,
      fallback: string | null | undefined,
    ): string | null => {
      if (spec) {
        const parts = [
          spec.dimensionsLabel ? `المقاس: ${spec.dimensionsLabel}` : null,
          spec.mediaName ? `الخامة: ${spec.mediaName}` : null,
          spec.finishingLabels?.length ? spec.finishingLabels.join("، ") : null,
          spec.customizationText &&
          spec.customizationText !== spec.dimensionsLabel &&
          spec.customizationText !== spec.mediaName
            ? spec.customizationText
            : null,
        ].filter(Boolean);
        if (parts.length > 0) return parts.join(" · ");
      }
      return fallback?.trim() || null;
    };

    const longDigitalNoteLines: string[] = [];
    const mappedPdfItems: OfficialDocumentPdfData["items"] =
      items.length > 0
        ? items.map((item) => {
            const productName =
              item.itemNameSnapshot?.trim() ||
              variantDisplayName({
                productName: item.productName ?? "",
                variantName: item.variantName,
                color: item.color,
                size: item.size,
                variantKind: item.variantKind,
                sku: item.sku,
              }) ||
              "أمر شغل مخصص";
            const baseSpec = formatPdfSpec(
              item.specSnapshotJson,
              items.length === 1 ? woPrimary?.customizationText : null,
            );
            const digitalRow = digitalRowByItemId.get(Number(item.id));
            const digitalSpec = digitalRow
              ? formatOfficialDigitalSaleDetailSpec(digitalRow, row.date)
              : null;
            const combinedSpec =
              [baseSpec, digitalSpec].filter(Boolean).join(" · ") || null;
            if (
              digitalRow &&
              digitalSpec &&
              digitalRow.fulfillmentStatus !== "REVERSED" &&
              digitalRow.fulfillmentStatus !== "LOSS_REFUND" &&
              (combinedSpec ?? digitalSpec).length > 26
            ) {
              longDigitalNoteLines.push(`${productName}: ${digitalSpec}`);
            }
            return {
              productName,
              specText: combinedSpec,
              unitName: item.unitName,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              total: item.total,
            };
          })
        : woPrimary || row.notes?.trim()
          ? (() => {
              const qty = Math.max(1, Number(woPrimary?.quantity ?? 1));
              return [
                {
                  productName: buildWorkOrderInvoiceItemName({
                    orderNumber: woPrimary?.orderNumber ?? null,
                    title: woPrimary?.title ?? null,
                    fallbackLabel: row.notes ?? null,
                  }),
                  specText: formatPdfSpec(null, woPrimary?.customizationText ?? null),
                  unitName: "طلب",
                  quantity: qty,
                  unitPrice: round2(money(row.subtotal).div(qty)).toFixed(2),
                  total: row.subtotal,
                },
              ];
            })()
          : [];

    const cleanNotes = row.notes?.trim() || null;
    const basePdfNotes =
      cleanNotes &&
      mappedPdfItems.length === 1 &&
      mappedPdfItems[0]!.productName.trim() === cleanNotes
        ? null
        : cleanNotes;
    const pdfNotes =
      [basePdfNotes, ...longDigitalNoteLines].filter(Boolean).join("  |  ") ||
      null;

    const extraCharges = await loadInvoiceExtraCharges(db, {
      id: row.id,
      branchId: row.branchId,
      sourceId: row.sourceId,
      correctionOfInvoiceId: row.correctionOfInvoiceId,
    });

    const companyProfile = await getCompanyProfile().catch(() => null);
    const woIds = woRows
      .map((w) => Number(w.id ?? 0))
      .filter((id) => Number.isFinite(id) && id > 0);
    const receiptConds = [
      eq(receipts.invoiceId, documentId),
      ...(woIds.length > 0 ? [inArray(receipts.workOrderId, woIds)] : []),
    ];
    const receiptRows = await db
      .select({
        id: receipts.id,
        direction: receipts.direction,
        amount: receipts.amount,
        paymentMethod: receipts.paymentMethod,
        cashBucket: receipts.cashBucket,
        shiftId: receipts.shiftId,
        referenceNumber: receipts.referenceNumber,
        status: receipts.status,
        approvalStatus: receipts.approvalStatus,
        shiftUserName: users.name,
        isExtraCharge: sql<number>`EXISTS (SELECT 1 FROM fulfillmentChargePayments fcp WHERE fcp.receiptId = ${receipts.id})`,
        isDeliveryFeeReceipt: sql<number>`EXISTS (SELECT 1 FROM accountingEntries ae WHERE ae.receiptId = ${receipts.id} AND ae.entryType IN ('DELIVERY_FEE_HELD', 'DELIVERY_FEE'))`,
      })
      .from(receipts)
      .leftJoin(shifts, eq(receipts.shiftId, shifts.id))
      .leftJoin(users, eq(shifts.userId, users.id))
      .where(
        and(
          or(...receiptConds),
          eq(receipts.status, "COMPLETED"),
          eq(receipts.approvalStatus, "APPROVED"),
        ),
      )
      .orderBy(asc(receipts.id));
    const allocatedPayments = await loadCustomerReceiptInvoicePayments(db, documentId);
    const directReceiptIds = new Set(receiptRows.map((r) => Number(r.id)));
    const isFeeRef = (ref: string | null | undefined) =>
      typeof ref === "string" && /^DLV-FEE-(?:INV|WO)-\d+$/.test(ref.trim());
    const isBookReversalRef = (ref: string | null | undefined) =>
      typeof ref === "string" && /^(?:CANCEL-VCH|CORR-REV)-\d+$/i.test(ref.trim());
    const isExtraRefundRef = (ref: string | null | undefined) =>
      typeof ref === "string" && /^DLV-EXTRA-REFUND-/i.test(ref.trim());
    const heldFeeNet = round2(
      receiptRows
        .filter((r) => isFeeRef(r.referenceNumber))
        .reduce(
          (sum, r) =>
            r.direction === "OUT"
              ? sum.minus(money(r.amount))
              : sum.plus(money(r.amount)),
          money(0),
        )
        .clamp(0, Infinity),
    );

    type MutableGoodsLeg = {
      method: string;
      amountD: ReturnType<typeof money>;
      cashBucket: "DRAWER" | "TREASURY" | null;
      shiftId: number | null;
      shiftUserName: string | null;
      reference: string | null;
    };
    const goodsInLegs: MutableGoodsLeg[] = [];
    const goodsOutEvents: Array<{ method: string; amountD: ReturnType<typeof money> }> = [];
    const extraReceiptMetaByRef = new Map<
      string,
      {
        cashBucket: "DRAWER" | "TREASURY" | null;
        shiftId: number | null;
        shiftUserName: string | null;
      }
    >();

    for (const r of receiptRows) {
      if (
        isFeeRef(r.referenceNumber) ||
        isBookReversalRef(r.referenceNumber) ||
        isExtraRefundRef(r.referenceNumber) ||
        Boolean(Number(r.isDeliveryFeeReceipt))
      )
        continue;
      const amtD = money(r.amount);
      if (!amtD.gt(0)) continue;
      if (Boolean(Number(r.isExtraCharge))) {
        if (r.direction === "IN") {
          const key = `${r.paymentMethod}|${r.referenceNumber ?? ""}`;
          if (!extraReceiptMetaByRef.has(key)) {
            extraReceiptMetaByRef.set(key, {
              cashBucket: (r.cashBucket as "DRAWER" | "TREASURY" | null) ?? null,
              shiftId: r.shiftId ?? null,
              shiftUserName: r.shiftUserName ?? null,
            });
          }
        }
        continue;
      }
      if (r.direction === "IN") {
        goodsInLegs.push({
          method: r.paymentMethod,
          amountD: amtD,
          cashBucket: (r.cashBucket as "DRAWER" | "TREASURY" | null) ?? null,
          shiftId: r.shiftId ?? null,
          shiftUserName: r.shiftUserName ?? null,
          reference: r.referenceNumber ?? null,
        });
      } else if (r.direction === "OUT") {
        goodsOutEvents.push({ method: r.paymentMethod, amountD: amtD });
      }
    }

    for (const p of allocatedPayments) {
      if (directReceiptIds.has(Number(p.id))) continue;
      if (
        p.status !== "COMPLETED" ||
        isFeeRef(p.referenceNumber) ||
        isBookReversalRef(p.referenceNumber)
      )
        continue;
      const amtD = money(p.amount);
      if (!amtD.gt(0)) continue;
      if (p.direction === "IN") {
        goodsInLegs.push({
          method: p.paymentMethod,
          amountD: amtD,
          cashBucket: null,
          shiftId: null,
          shiftUserName: null,
          reference: p.referenceNumber ?? p.voucherNumber ?? null,
        });
      } else if (p.direction === "OUT") {
        goodsOutEvents.push({ method: p.paymentMethod, amountD: amtD });
      }
    }

    for (const out of goodsOutEvents) {
      let rem = out.amountD;
      for (let i = goodsInLegs.length - 1; i >= 0 && rem.gt(0); i--) {
        const leg = goodsInLegs[i]!;
        if (leg.method !== out.method || !leg.amountD.gt(0)) continue;
        const deduct = leg.amountD.gt(rem) ? rem : leg.amountD;
        leg.amountD = round2(leg.amountD.minus(deduct));
        rem = round2(rem.minus(deduct));
      }
      for (let i = goodsInLegs.length - 1; i >= 0 && rem.gt(0); i--) {
        const leg = goodsInLegs[i]!;
        if (!leg.amountD.gt(0)) continue;
        const deduct = leg.amountD.gt(rem) ? rem : leg.amountD;
        leg.amountD = round2(leg.amountD.minus(deduct));
        rem = round2(rem.minus(deduct));
      }
    }

    const extraChargeLegs: TenderBreakdownLeg[] = (extraCharges?.payments ?? [])
      .filter((leg) => money(leg.amount ?? 0).gt(0))
      .map((leg) => {
        const meta = extraReceiptMetaByRef.get(`${leg.method}|${leg.reference ?? ""}`);
        return {
          method: leg.method,
          amount: round2(money(leg.amount)).toFixed(2),
          cashBucket: meta?.cashBucket ?? null,
          shiftId: meta?.shiftId ?? null,
          shiftUserName: meta?.shiftUserName ?? null,
          reference: leg.reference ?? null,
        };
      });

    const paymentLegs: TenderBreakdownLeg[] = [
      ...goodsInLegs
        .filter((leg) => leg.amountD.gt(0))
        .map((leg) => ({
          method: leg.method,
          amount: round2(leg.amountD).toFixed(2),
          cashBucket: leg.cashBucket,
          shiftId: leg.shiftId,
          shiftUserName: leg.shiftUserName,
          reference: leg.reference,
        })),
      ...extraChargeLegs,
    ];
    const consignmentRow = (
      await db
        .select({
          collectCreditOnDelivery: consignmentCreditCollectionSql,
          status: deliveryConsignments.status,
        })
        .from(deliveryConsignments)
        .where(eq(deliveryConsignments.invoiceId, documentId))
        .orderBy(sql`${deliveryConsignments.id} DESC`)
        .limit(1)
    )[0];
    const collectCreditOnDelivery =
      consignmentRow && consignmentRow.status !== "CANCELLED"
        ? Boolean(consignmentRow.collectCreditOnDelivery)
        : false;

    const badDebtRow = (
      await db
        .select({
          total: sql<string>`GREATEST(COALESCE(SUM(${accountingEntries.amount}), 0), 0)`,
        })
        .from(accountingEntries)
        .where(
          and(
            eq(accountingEntries.invoiceId, documentId),
            eq(accountingEntries.entryType, "ADJUST"),
            like(accountingEntries.dedupeKey, "AR_BAD_DEBT_WRITEOFF:%"),
          ),
        )
        .limit(1)
    )[0];
    const badDebtWriteOffTotal = round2(money(badDebtRow?.total ?? "0"));

    return {
      documentId,
      kind,
      branchId: Number(row.branchId),
      ownerId: row.ownerId == null ? null : Number(row.ownerId),
      shiftType: row.shiftType ?? null,
      sourceType: row.sourceType ?? null,
      workOrderOwnerId: workOrderOwnerIds[0] ?? null,
      workOrderOwnerIds,
      customerId: resolvedCustomerId,
      customerPhone: resolvedCustomerPhone,
      customerConsent: resolvedCustomerConsent,
      extraCharges,
      digitalSaleDetails: activeDigitalSnapshots,
      pdfData: {
        kind,
        number: row.number,
        workOrderNumber: woPrimary?.orderNumber ?? null,
        date: row.date,
        customerName: resolvedCustomerName,
        customerPhone: resolvedCustomerPhone,
        companyProfile: toCompanyIdentityPartial(companyProfile),
        subtotal: row.subtotal,
        discountAmount: row.discountAmount,
        taxAmount: row.taxAmount,
        total: row.total,
        paidAmount: row.paidAmount,
        status: row.status,
        returnedTotal: row.returnedTotal,
        badDebtWriteOffTotal: badDebtWriteOffTotal.gt(0)
          ? badDebtWriteOffTotal.toFixed(2)
          : null,
        paymentMode: row.paymentMode,
        paymentMethod:
          row.paymentMethod ??
          (row.paymentMode === "CREDIT" && !collectCreditOnDelivery
            ? "CREDIT"
            : null),
        payments: paymentLegs,
        deliveryFee: row.deliveryFee,
        deliveryFree: row.deliveryFree,
        deliveryWaivedAmount: row.deliveryWaivedAmount,
        heldDeliveryFee: heldFeeNet.gt(0) ? heldFeeNet.toFixed(2) : null,
        cashRoundingAdjustment: row.cashRoundingAdjustment,
        collectCreditOnDelivery,
        extraCharges,
        notes: pdfNotes,
        items: mappedPdfItems,
      },
    };
  }

  const row = (
    await db
      .select({
        id: quotations.id,
        branchId: quotations.branchId,
        ownerId: quotations.createdBy,
        customerId: quotations.customerId,
        number: quotations.quoteNumber,
        date: quotations.quoteDate,
        validUntil: quotations.validUntil,
        customerName: customers.name,
        customerPhone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
        customerConsent: customers.waConsent,
        subtotal: quotations.subtotal,
        discountAmount: quotations.discountAmount,
        taxAmount: quotations.taxAmount,
        total: quotations.total,
        notes: quotations.notes,
      })
      .from(quotations)
      .leftJoin(customers, eq(quotations.customerId, customers.id))
      .where(eq(quotations.id, documentId))
      .limit(1)
  )[0];
  if (!row) notFound();
  const items = await db
    .select({
      productName: products.name,
      variantName: productVariants.variantName,
      color: productVariants.color,
      size: productVariants.size,
      colorHex: productVariants.colorHex,
      variantKind: productVariants.variantKind,
      sku: productVariants.sku,
      unitName: productUnits.unitName,
      quantity: quotationItems.quantity,
      unitPrice: quotationItems.unitPrice,
      total: quotationItems.total,
    })
    .from(quotationItems)
    .leftJoin(productVariants, eq(quotationItems.variantId, productVariants.id))
    .leftJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(productUnits, eq(quotationItems.productUnitId, productUnits.id))
    .where(eq(quotationItems.quotationId, documentId));
  const companyProfile = await getCompanyProfile().catch(() => null);
  return {
    documentId,
    kind,
    branchId: Number(row.branchId),
    ownerId: row.ownerId == null ? null : Number(row.ownerId),
    customerId: row.customerId == null ? null : Number(row.customerId),
    customerPhone: row.customerPhone ?? null,
    customerConsent: row.customerConsent ?? "UNKNOWN",
    pdfData: {
      kind,
      number: row.number,
      date: row.date,
      validUntil: row.validUntil,
      customerName: row.customerName,
      customerPhone: row.customerPhone,
      companyProfile: toCompanyIdentityPartial(companyProfile),
      subtotal: row.subtotal,
      discountAmount: row.discountAmount,
      taxAmount: row.taxAmount,
      total: row.total,
      notes: row.notes,
      items: items.map((item) => ({
        productName: variantDisplayName({
          productName: item.productName ?? "",
          variantName: item.variantName,
          color: item.color,
          size: item.size,
          variantKind: item.variantKind,
          sku: item.sku,
        }),
        unitName: item.unitName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        total: item.total,
      })),
    },
  };
}

function hasDocumentHeader(components: unknown): boolean {
  return Array.isArray(components)
    && components.some((component) => {
      const value = component as { type?: unknown; format?: unknown };
      return value.type === "HEADER" && value.format === "DOCUMENT";
    });
}

async function findConversation(
  branchId: number,
  _customerId: number | null,
  phoneE164: string,
): Promise<{ id: number; lastInboundAt: Date | null } | null> {
  const db = getDb();
  if (!db) return null;
  const handle = phoneE164.replace(/^\+/, "");
  // نافذة الـ24 ساعة لدى Meta مرتبطة بالرقم المرسَل إليه تحديداً (channelHandle)،
  // ولا يجوز مطابقة محادثة مفتوحة لرقم بديل لنفس العميل مما يؤدي لرفض Meta بخطأ 131047.
  return (
    await db
      .select({ id: conversations.id, lastInboundAt: conversations.lastInboundAt })
      .from(conversations)
      .where(and(
        eq(conversations.branchId, branchId),
        eq(conversations.channel, "WHATSAPP"),
        eq(conversations.channelHandle, handle),
      ))
      .orderBy(desc(conversations.lastInboundAt), desc(conversations.id))
      .limit(1)
  )[0] ?? null;
}

async function findDocumentTemplate(
  kind: OfficialDocumentKind,
): Promise<{ name: string; language: string; variableCount: number } | null> {
  const db = getDb();
  if (!db) return null;
  const names = kind === "INVOICE"
    ? ["invoice_pdf_ar", "invoice_pdf"]
    : ["quotation_pdf_ar", "quotation_pdf"];
  const rows = await db
    .select({
      name: waTemplates.name,
      language: waTemplates.language,
      variableCount: waTemplates.variableCount,
      componentsJson: waTemplates.componentsJson,
    })
    .from(waTemplates)
    .where(and(
      inArray(waTemplates.name, names),
      eq(waTemplates.templateStatus, "APPROVED"),
    ));
  const row = rows.find((candidate) => hasDocumentHeader(candidate.componentsJson));
  return row
    ? { name: row.name, language: row.language, variableCount: Number(row.variableCount) }
    : null;
}

export interface DeliveryReadiness {
  automaticAvailable: boolean;
  mode: "SESSION" | "TEMPLATE" | "MANUAL";
  phone: string | null;
  filename: string;
  reason: string | null;
  templateName: string | null;
}

function isDifferentRecipientPhone(
  documentPhone: string | null,
  phoneOverride?: string | null,
): boolean {
  const trimmedOverride = phoneOverride?.trim();
  if (!trimmedOverride) return false;
  const overrideE164 = normalizeIraqPhoneE164(trimmedOverride);
  const trimmedDoc = documentPhone?.trim();
  if (!trimmedDoc) return true;
  const docE164 = normalizeIraqPhoneE164(trimmedDoc);
  if (overrideE164 && docE164 && overrideE164 === docE164) return false;
  const overrideSuffix = phoneMatchSuffix(overrideE164 || trimmedOverride);
  const docSuffix = phoneMatchSuffix(docE164 || trimmedDoc);
  return !(overrideSuffix && docSuffix && overrideSuffix === docSuffix);
}

export async function getDocumentDeliveryReadiness(
  document: OfficialDocumentSnapshot,
  phoneOverride?: string | null,
): Promise<DeliveryReadiness> {
  const rawPhone = phoneOverride?.trim() || document.customerPhone?.trim() || "";
  const phone = rawPhone ? normalizeIraqPhoneE164(rawPhone) : null;
  const isOverrideRecipient = isDifferentRecipientPhone(document.customerPhone, phoneOverride);
  const effectiveCustomerId = isOverrideRecipient ? null : document.customerId;
  const filename = officialDocumentFilename(document.kind, document.pdfData.number);
  if (!phone || !/^\+\d{8,15}$/.test(phone)) {
    return {
      automaticAvailable: false,
      mode: "MANUAL",
      phone,
      filename,
      reason: "رقم واتساب العميل غير موجود أو غير صالح.",
      templateName: null,
    };
  }
  if (!isOverrideRecipient && document.customerConsent === "OPTED_OUT") {
    return {
      automaticAvailable: false,
      mode: "MANUAL",
      phone,
      filename,
      reason: "العميل مسجل كرافض لاستلام رسائل واتساب.",
      templateName: null,
    };
  }
  const suffix = phoneMatchSuffix(phone);
  if (suffix) {
    const db = getDb();
    if (db) {
      const [optedOutByPhone] = await db
        .select({ id: customers.id })
        .from(customers)
        .where(
          and(
            eq(customers.waConsent, "OPTED_OUT"),
            or(
              sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.whatsapp}, ''), '[^0-9]', ''), 10) = ${suffix}`,
              sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone}, ''), '[^0-9]', ''), 10) = ${suffix}`,
              sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone2}, ''), '[^0-9]', ''), 10) = ${suffix}`,
              sql`RIGHT(REGEXP_REPLACE(COALESCE(${customers.phone3}, ''), '[^0-9]', ''), 10) = ${suffix}`,
            ),
          ),
        )
        .limit(1);
      if (optedOutByPhone) {
        return {
          automaticAvailable: false,
          mode: "MANUAL",
          phone,
          filename,
          reason: "الرقم المدخل مسجل كرافض لاستلام رسائل واتساب.",
          templateName: null,
        };
      }
    }
  }
  if (!(await getActiveWaIntegration(document.branchId))) {
    return {
      automaticAvailable: false,
      mode: "MANUAL",
      phone,
      filename,
      reason: "تكامل WhatsApp Cloud API غير مفعّل لهذا الفرع.",
      templateName: null,
    };
  }
  const conversation = await findConversation(document.branchId, effectiveCustomerId, phone);
  const inFreeWindow = !!conversation?.lastInboundAt
    && Date.now() - conversation.lastInboundAt.getTime() < 24 * 3600 * 1000;
  if (inFreeWindow) {
    return {
      automaticAvailable: true,
      mode: "SESSION",
      phone,
      filename,
      reason: null,
      templateName: null,
    };
  }
  const template = await findDocumentTemplate(document.kind);
  if (template) {
    return {
      automaticAvailable: true,
      mode: "TEMPLATE",
      phone,
      filename,
      reason: null,
      templateName: template.name,
    };
  }
  return {
    automaticAvailable: false,
    mode: "MANUAL",
    phone,
    filename,
    reason: "نافذة المحادثة مغلقة ولا يوجد قالب PDF معتمد من Meta.",
    templateName: null,
  };
}

export async function downloadOfficialDocumentPdf(
  document: OfficialDocumentSnapshot,
): Promise<{ filename: string; bytesBase64: string }> {
  const bytes = await generateOfficialDocumentPdf(document.pdfData);
  return {
    filename: officialDocumentFilename(document.kind, document.pdfData.number),
    bytesBase64: Buffer.from(bytes).toString("base64"),
  };
}

export async function enqueueOfficialDocumentWhatsApp(input: {
  document: OfficialDocumentSnapshot;
  phoneOverride?: string | null;
  caption?: string | null;
  clientRequestId: string;
  createdBy: number;
}): Promise<{ outboxId: number; mode: "SESSION" | "TEMPLATE"; phone: string; filename: string }> {
  const readiness = await getDocumentDeliveryReadiness(input.document, input.phoneOverride);
  if (!readiness.automaticAvailable || readiness.mode === "MANUAL" || !readiness.phone) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: readiness.reason ?? "الإرسال التلقائي غير متاح.",
    });
  }
  const isOverrideRecipient = isDifferentRecipientPhone(
    input.document.customerPhone,
    input.phoneOverride,
  );
  const effectiveCustomerId = isOverrideRecipient ? null : input.document.customerId;
  const conversation = await findConversation(
    input.document.branchId,
    effectiveCustomerId,
    readiness.phone,
  );
  const caption = input.caption?.trim()
    || `${input.document.kind === "INVOICE" ? "فاتورة المبيعات" : "عرض السعر"} رقم ${input.document.pdfData.number}`;
  const documentPayload = {
    pdfData: input.document.pdfData,
    filename: readiness.filename,
    caption,
  };

  let templateName: string | null = null;
  let templateLang: string | null = null;
  let bodyParams: string[] = [];
  if (readiness.mode === "TEMPLATE") {
    const template = await findDocumentTemplate(input.document.kind);
    if (!template) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "قالب PDF المعتمد لم يعد متاحاً." });
    }
    templateName = template.name;
    templateLang = template.language;
    const isDeadDoc =
      input.document.kind === "INVOICE"
        ? isDeadInvoiceStatus(input.document.pdfData.status)
        : false;
    const goodsTotalD = round2(money(input.document.pdfData.total ?? 0));
    const returnedD = round2(money(input.document.pdfData.returnedTotal ?? 0));
    const goodsCurrentTotal = goodsTotalD.minus(returnedD).gt(0)
      ? round2(goodsTotalD.minus(returnedD)).toFixed(2)
      : "0.00";
    const values = [
      input.document.pdfData.customerName || "عميلنا الكريم",
      input.document.pdfData.number,
      moneyForMessage(
        resolvePrintedExtraChargesTotals({
          goodsTotal: input.document.pdfData.total,
          goodsCurrentTotal,
          goodsPaid: input.document.pdfData.paidAmount,
          paymentMode: input.document.pdfData.paymentMode,
          collectCreditOnDelivery: input.document.pdfData.collectCreditOnDelivery,
          isDead: isDeadDoc,
          extraCharges: input.document.pdfData.extraCharges,
        }).combinedTotal,
      ),
    ];
    bodyParams = values.slice(0, template.variableCount);
    if (bodyParams.length !== template.variableCount) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "قالب PDF المعتمد يحتوي متغيرات أكثر من المدعوم في المستند.",
      });
    }
  }

  const queued = await enqueueAndDispatch({
    dedupeKey: `DOC_PDF:${input.document.kind}:${input.document.documentId}:${input.clientRequestId}`,
    branchId: input.document.branchId,
    conversationId: conversation?.id ?? null,
    customerId: effectiveCustomerId,
    toPhoneE164: readiness.phone,
    kind: readiness.mode === "SESSION" ? "MEDIA" : "TEMPLATE",
    payloadJson: { document: documentPayload, bodyParams },
    templateName,
    templateLang,
    createdBy: input.createdBy,
  });
  return {
    outboxId: queued.id,
    mode: readiness.mode,
    phone: readiness.phone,
    filename: readiness.filename,
  };
}

function moneyForMessage(value: string | number): string {
  return Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export async function getDocumentOutboxStatus(
  outboxId: number,
  scopedBranchId: number | null,
  scopedOwnerId: number | null = null,
): Promise<{ status: string; lastError: string | null; wamid: string | null } | null> {
  const db = getDb();
  if (!db) return null;
  const row = (
    await db
      .select({
        branchId: waOutbox.branchId,
        createdBy: waOutbox.createdBy,
        dedupeKey: waOutbox.dedupeKey,
        status: waOutbox.status,
        lastError: waOutbox.lastError,
        wamid: waOutbox.wamid,
      })
      .from(waOutbox)
      .where(and(eq(waOutbox.id, outboxId), like(waOutbox.dedupeKey, "DOC_PDF:%")))
      .limit(1)
  )[0];
  if (!row || (scopedBranchId != null && Number(row.branchId) !== scopedBranchId)) return null;
  if (scopedOwnerId != null && Number(row.createdBy ?? 0) !== scopedOwnerId) return null;
  let status: string = row.status;
  if (row.wamid) {
    const message = (
      await db
        .select({ deliveryStatus: conversationMessages.deliveryStatus })
        .from(conversationMessages)
        .where(eq(conversationMessages.externalId, row.wamid))
        .limit(1)
    )[0];
    if (
      message?.deliveryStatus === "DELIVERED"
      || message?.deliveryStatus === "READ"
      || message?.deliveryStatus === "FAILED"
    ) {
      status = message.deliveryStatus;
    }
  }
  return { status, lastError: row.lastError, wamid: row.wamid };
}
