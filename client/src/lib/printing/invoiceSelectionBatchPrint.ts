import { notify } from "@/lib/notify";
import { publicVerificationOrigin } from "@/lib/siteHosts";
import { VOIDED_INVOICE_STATUSES } from "@shared/invoiceStatus";
import { COMPANY_SETTINGS } from "./docs/v2DocumentAdapters";
import { reservePrintWindow, releaseReservedPrintWindow } from "./brand";
import { printInvoicesBatch, type BatchInvoiceItem } from "./batchInvoicePrint";
import { invoiceDetailPrintData } from "./invoiceDetailPrintData";
import {
  beginInvoicePrintAttempt,
  completeInvoicePrintAttempt,
  hasPendingFirstInvoicePrint,
} from "./invoicePrintAttempt";
import { qrCodeSvgSync } from "./qr";
import { invoicePrintAmounts } from "./receiptLayoutInvoiceAmounts";
import { resolveQrUrl } from "./render";
import type { trpc } from "../trpc";

type Utils = ReturnType<typeof trpc.useUtils>;

export async function printSelectedSalesInvoices(params: {
  selectedIds: number[];
  utils: Utils;
  userId: number;
  userName?: string | null;
  companyTaxId?: string | null;
  canFirstPrint?: boolean;
  canReprint?: boolean;
}): Promise<void> {
  const {
    selectedIds,
    utils,
    userId,
    userName,
    companyTaxId = null,
    canFirstPrint = true,
    canReprint = true,
  } = params;
  if (!selectedIds.length) return;
  if (!canFirstPrint && !canReprint) {
    notify.warn("طباعة الفواتير المختارة غير مفوّضة لحسابك.");
    return;
  }

  // Validate per-invoice print eligibility upfront when user lacks reprint permission
  // so we never open a popup or burn first-print authorization on a mixed batch.
  if (!canReprint) {
    const missingFirstPrint = selectedIds.some(
      (id) => !hasPendingFirstInvoicePrint(userId, id, "A4"),
    );
    if (missingFirstPrint) {
      notify.warn("إعادة طباعة الفواتير المختارة تتطلب صلاحية إعادة الطباعة.");
      return;
    }
  }

  reservePrintWindow();
  try {
    const fetched = await Promise.all(
      selectedIds.map((invoiceId) => utils.sales.get.fetch({ invoiceId })),
    );
    const validDocs = fetched.filter(
      (d): d is NonNullable<typeof d> => d != null,
    );
    if (!validDocs.length || validDocs.length !== selectedIds.length) {
      notify.err("تعذّر جلب الفواتير المختارة");
      return;
    }

    const voided = validDocs.find((d) =>
      (VOIDED_INVOICE_STATUSES as readonly string[]).includes(d.status),
    );
    if (voided) {
      notify.warn(
        `لا يمكن طباعة الفاتورة ${voided.invoiceNumber} لأنها ملغاة أو مستبدلة.`,
      );
      return;
    }

    const planned = validDocs.map((d) => {
      const useFirstPrint =
        canFirstPrint && hasPendingFirstInvoicePrint(userId, d.id, "A4");
      if (!useFirstPrint && !canReprint) {
        return null;
      }
      const attempt = beginInvoicePrintAttempt(
        userId,
        d.id,
        "A4",
        !useFirstPrint,
        canFirstPrint,
      );
      return { d, attempt };
    });

    if (planned.some((entry) => entry == null)) {
      notify.warn("إعادة طباعة الفواتير المختارة تتطلب صلاحية إعادة الطباعة.");
      return;
    }
    const authorizedEntries = planned.filter(
      (entry): entry is NonNullable<typeof entry> => entry != null,
    );

    await Promise.all(
      authorizedEntries.map(({ d, attempt }) =>
        utils.client.invoicePrinting[
          attempt.mode === "PRINT" ? "requestPrint" : "requestReprint"
        ].mutate({
          invoiceId: d.id,
          requestId: attempt.requestId,
          purpose: "A4",
        }),
      ),
    );

    const origin = publicVerificationOrigin(
      typeof window !== "undefined" ? window.location.origin : "",
    );

    const batchItems: BatchInvoiceItem[] = authorizedEntries.map(({ d }) => {
      const printData = invoiceDetailPrintData(d, companyTaxId);
      const facts = invoicePrintAmounts(printData);
      const qrTarget = printData.qrPayload?.trim()
        ? resolveQrUrl(printData.qrPayload.trim())
        : origin
          ? `${origin}/verify?ref=${encodeURIComponent(printData.invoiceNumber)}`
          : `/verify?ref=${encodeURIComponent(printData.invoiceNumber)}`;
      const qrSvg = qrCodeSvgSync(qrTarget, { size: 88, margin: 1 }) || null;

      return {
        id: d.id,
        documentNumber: printData.invoiceNumber,
        date: printData.invoiceDate ?? d.invoiceDate,
        customerName: printData.customerName ?? null,
        customerPhone: printData.customerPhone ?? null,
        customerAddress: printData.customerAddress ?? null,
        customerBalanceBefore: facts.balanceBefore,
        customerBalanceAfter: facts.balanceAfter,
        salesRep: printData.salespersonName ?? null,
        workOrderNumber: printData.workOrderNumber ?? null,
        branchId: d.branchId,
        status: printData.status,
        statusLabel: facts.statusLabel,
        statusColor: facts.statusColor,
        paymentMethod: d.paymentMethod,
        paymentMode: printData.paymentMode,
        collectCreditOnDelivery: printData.collectCreditOnDelivery,
        paymentLegs: printData.paymentLegs ?? null,
        subtotal: printData.subtotal,
        discountAmount: printData.discountAmount,
        taxAmount: printData.taxAmount,
        taxRate: printData.taxRate ?? null,
        cashRoundingAdjustment: printData.cashRoundingAdjustment ?? null,
        heldDeliveryFee: printData.heldDeliveryFee ?? null,
        deliveryFee: printData.deliveryFee ?? null,
        deliveryFree: printData.deliveryFree ?? null,
        deliveryWaivedAmount: printData.deliveryWaivedAmount ?? null,
        courierDelivery: printData.courierDelivery ?? null,
        extraCharges: printData.extraCharges ?? null,
        promoSummary: printData.promoSummary ?? null,
        total: printData.total,
        currentTotal: facts.currentTotal,
        paidAmount: printData.paidAmount,
        returnedTotal: facts.returnedTotal,
        remainingAmount: facts.remainingAmount,
        notes: printData.notes,
        createdByName: printData.salespersonName ?? null,
        qrSvg,
        companyTaxId,
        items: printData.items.map((it) => ({
          productName: it.productName,
          specText: it.specText ?? null,
          unitName: it.unitName,
          baseUnitName: it.baseUnitName,
          baseQuantity: it.baseQuantity,
          quantity: it.quantity,
          unitPrice: it.unitPrice,
          taxAmount: it.taxAmount ?? null,
          total: it.total,
          isGift: it.isGift ?? null,
          barcode: it.barcode ?? null,
          barcodeSvg: it.barcodeSvg ?? null,
        })),
      };
    });

    const distinctNames = Array.from(
      new Set(batchItems.map((b) => b.customerName?.trim() || "عميل نقدي")),
    );
    const singleCustomer = distinctNames.length === 1;
    const coverPartyName = singleCustomer ? distinctNames[0]! : "فواتير مختارة";
    const coverPartyPhone = singleCustomer
      ? (batchItems[0]?.customerPhone ?? null)
      : null;

    const res = await printInvoicesBatch({
      partyType: "CUSTOMER",
      partyName: coverPartyName,
      partyPhone: coverPartyPhone,
      invoices: batchItems,
      mode: "merged",
      detailLevel: "detailed",
      printedByName: userName ?? null,
      settings: {
        ...COMPANY_SETTINGS,
        taxId: companyTaxId ?? COMPANY_SETTINGS.taxId,
      },
    });
    if (res.ok) {
      for (const { attempt } of authorizedEntries) {
        completeInvoicePrintAttempt(attempt);
      }
    } else {
      notify.err("تعذّرت الطباعة", "اسمح بالنوافذ المنبثقة ثم أعد المحاولة");
    }
  } catch (e) {
    notify.err(e, "تعذّرت طباعة الفواتير المختارة");
  } finally {
    releaseReservedPrintWindow();
  }
}
