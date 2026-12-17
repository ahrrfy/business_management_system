import { TRPCError } from "@trpc/server";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  conversations,
  conversationMessages,
  customers,
  invoiceItems,
  invoices,
  productUnits,
  productVariants,
  products,
  quotationItems,
  quotations,
  shifts,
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
import { money, round2 } from "./money";
import {
  resolvePrintedExtraChargesTotals,
  type InvoiceExtraChargesSummary,
} from "@shared/checkoutCharges";
import { loadInvoiceExtraCharges } from "./invoiceExtraChargesRead";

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

    const mappedPdfItems: OfficialDocumentPdfData["items"] =
      items.length > 0
        ? items.map((item) => ({
            productName:
              item.itemNameSnapshot?.trim() ||
              variantDisplayName({
                productName: item.productName ?? "",
                variantName: item.variantName,
                color: item.color,
                size: item.size,
                variantKind: item.variantKind,
                sku: item.sku,
              }) ||
              "أمر شغل مخصص",
            specText: formatPdfSpec(
              item.specSnapshotJson,
              items.length === 1 ? woPrimary?.customizationText : null,
            ),
            unitName: item.unitName,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            total: item.total,
          }))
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
    const pdfNotes =
      cleanNotes &&
      mappedPdfItems.length === 1 &&
      mappedPdfItems[0]!.productName.trim() === cleanNotes
        ? null
        : cleanNotes;

    const extraCharges = await loadInvoiceExtraCharges(db, {
      id: row.id,
      branchId: row.branchId,
      sourceId: row.sourceId,
      correctionOfInvoiceId: row.correctionOfInvoiceId,
    });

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
      pdfData: {
        kind,
        number: row.number,
        workOrderNumber: woPrimary?.orderNumber ?? null,
        date: row.date,
        customerName: resolvedCustomerName,
        customerPhone: resolvedCustomerPhone,
        subtotal: row.subtotal,
        discountAmount: row.discountAmount,
        taxAmount: row.taxAmount,
        total: row.total,
        paidAmount: row.paidAmount,
        status: row.status,
        returnedTotal: row.returnedTotal,
        paymentMode: row.paymentMode,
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
  return {
    documentId,
    kind,
    branchId: Number(row.branchId),
    ownerId: null,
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
  customerId: number | null,
  phoneE164: string,
): Promise<{ id: number; lastInboundAt: Date | null } | null> {
  const db = getDb();
  if (!db) return null;
  const handle = phoneE164.replace(/^\+/, "");
  return (
    await db
      .select({ id: conversations.id, lastInboundAt: conversations.lastInboundAt })
      .from(conversations)
      .where(and(
        eq(conversations.branchId, branchId),
        eq(conversations.channel, "WHATSAPP"),
        customerId != null
          ? or(eq(conversations.customerId, customerId), eq(conversations.channelHandle, handle))
          : eq(conversations.channelHandle, handle),
      ))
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
    const values = [
      input.document.pdfData.customerName || "عميلنا الكريم",
      input.document.pdfData.number,
      moneyForMessage(
        resolvePrintedExtraChargesTotals({
          goodsTotal: input.document.pdfData.total,
          goodsPaid: input.document.pdfData.paidAmount,
          paymentMode: input.document.pdfData.paymentMode,
          collectCreditOnDelivery: input.document.pdfData.collectCreditOnDelivery,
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
): Promise<{ status: string; lastError: string | null; wamid: string | null } | null> {
  const db = getDb();
  if (!db) return null;
  const row = (
    await db
      .select({
        branchId: waOutbox.branchId,
        status: waOutbox.status,
        lastError: waOutbox.lastError,
        wamid: waOutbox.wamid,
      })
      .from(waOutbox)
      .where(eq(waOutbox.id, outboxId))
      .limit(1)
  )[0];
  if (!row || (scopedBranchId != null && Number(row.branchId) !== scopedBranchId)) return null;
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
