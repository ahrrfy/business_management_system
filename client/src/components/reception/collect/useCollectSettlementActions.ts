import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type Decimal from "decimal.js";
import type { RouterInputs } from "@/lib/trpc";
import { D, fmt, round2 } from "@/lib/money";
import { notify } from "@/lib/notify";
import { confirm } from "@/lib/confirm";
import { preopenDocumentWindow } from "@/lib/printing/print";
import type { InvoicePaymentReceiptData } from "@/lib/printing/cashierLifecycleReceipts";
import {
  statementDraftLines,
  statementLineSummary,
  statementQueueRemaining,
  type StatementDecision,
} from "@/components/delivery/companyStatementQueue";
import {
  selectedShipmentRemittance,
  type SelectedCourierShipment,
} from "@/lib/deliveryOperations";
import { baghdadTodayYmd } from "@shared/hr";
import { docBarcode } from "@shared/documentNumber";
import { deliverySourceView } from "@shared/deliverySource";
import {
  financialRetryKey,
  type DeliveryPartyRow,
  type FinancialRetry,
  type LegacyCodCandidate,
  type OpenConsignmentRow,
  type PartyObligation,
} from "./collectTypesAndHelpers";
import type { InboundTenderSelection } from "./DeliveryInboundTenderPicker";

export interface UseCollectSettlementActionsParams {
  branchId: number;
  shift: { id: number; shiftType?: "RETAIL" | "RECEPTION" | "PRINT_SERVICES" } | null;
  cashierName: string | null;
  canReceiveCash: boolean;
  canReconcileLegacy: boolean;
  selectedPartyId: number | null;
  selectedParty: PartyObligation | undefined;
  partyInfo: DeliveryPartyRow | undefined;
  openRows: OpenConsignmentRow[];
  remittableRows: OpenConsignmentRow[];
  zeroCodFeeRows: OpenConsignmentRow[];
  statementRows: OpenConsignmentRow[];
  statementSelectedRows: OpenConsignmentRow[];
  openConsStillLoading: boolean;
  selectedCourierShipments: SelectedCourierShipment[];
  selectedStatementLines: Record<number, boolean>;
  statementAmounts: Record<number, string>;
  claimSnapshots: Record<number, string>;
  statementDecisions: Record<number, StatementDecision>;
  statementNumber: string;
  appendToStatement: boolean;
  statementNotes: string;
  statementFeeBlocked: boolean;
  statementFeeNeedsExplicit: boolean;
  statementFeeMismatch: boolean;
  statementDeductionsNum: Decimal;
  statementExpectedTotal: Decimal;
  statementSelectedCodTotal: Decimal;
  statementNetExpected: Decimal;
  remittanceTender: InboundTenderSelection;
  allowCashRounding: boolean;
  statementTender: InboundTenderSelection;
  pendingRemittance: RouterInputs["delivery"]["recordRemittance"] | null;
  pendingStatement: RouterInputs["delivery"]["recordCompanyStatement"] | null;
  setPendingRemittance: Dispatch<SetStateAction<RouterInputs["delivery"]["recordRemittance"] | null>>;
  setPendingStatement: Dispatch<SetStateAction<RouterInputs["delivery"]["recordCompanyStatement"] | null>>;
  scanSequence: MutableRefObject<number>;
  remittanceRetry: MutableRefObject<FinancialRetry | null>;
  statementRetry: MutableRefObject<FinancialRetry | null>;
  staffConfirmPrintContext: MutableRefObject<{ data: InvoicePaymentReceiptData; window: Window | null } | null>;
  remittancePrintContext: MutableRefObject<{ partyName: string; branchId: number; shiftId: number; window: Window | null } | null>;
  statementPrintContext: MutableRefObject<{
    branchId: number; window: Window | null; companyName: string;
    deductionsTotal: string; notes?: string; statementConsignmentCount: number;
  } | null>;
  reconcileLegacyMut: { isPending: boolean; mutateAsync: (input: { consignmentId: number }) => Promise<unknown> };
  staffConfirmMut: { isPending: boolean; mutate: (input: RouterInputs["delivery"]["staffConfirm"]) => void };
  remitMut: { isPending: boolean; mutate: (input: RouterInputs["delivery"]["recordRemittance"]) => void };
  companyStatementMut: { isPending: boolean; mutate: (input: RouterInputs["delivery"]["recordCompanyStatement"]) => void };
  handleCollectBarcode: (raw: string) => Promise<void>;
  onNavigateToAftercare?: (context: { caseId?: number; executionId?: number; raw?: string }) => void;
}

export function useCollectSettlementActions(p: UseCollectSettlementActionsParams) {
  async function handleReconcileLegacyCandidate(candidate: LegacyCodCandidate) {
    if (!p.canReconcileLegacy || p.reconcileLegacyMut.isPending) return;
    const label = candidate.consignmentNumber ?? `#${candidate.consignmentId}`;
    const invLabel = candidate.invoiceNumber ? ` / فاتورة #${candidate.invoiceNumber}` : "";
    const amt = String(candidate.chargeAmount ?? candidate.amount ?? "0");
    const ok = await confirm({
      variant: "warning",
      title: "إعادة تصنيف أجور إضافية على طلب COD مفتوح",
      description: [
        `الإرسالية: ${label}${invLabel}`,
        `مبلغ الأجور الإضافية المقيد نقداً بالخطأ: ${fmt(amt)} د.ع`,
        candidate.projectedCodAmount != null
          ? `سيصبح المطلوب عند الاستلام (COD): ${fmt(String(candidate.projectedCodAmount))} د.ع`
          : "",
        candidate.shiftId != null
          ? `الوردية الأصلية #${candidate.shiftId} (${candidate.shiftStatus === "OPEN" ? "مفتوحة — عكس بالدرج" : "مغلقة — قيد تسوية محاسبي"})`
          : "",
      ].filter(Boolean).join("\n"),
      confirmText: "تأكيد إعادة التصنيف",
    });
    if (!ok) return;
    await p.reconcileLegacyMut.mutateAsync({ consignmentId: candidate.consignmentId });
  }

  async function handleConfirmDelivery(row: OpenConsignmentRow) {
    if (row.shipmentLeaderConsignmentId != null && row.shipmentInvoiceCount > 1) {
      await p.handleCollectBarcode(docBarcode("CN", row.consignmentNumber));
      return;
    }
    const generation = p.scanSequence.current;
    if (row.sourceType === "AFTERCARE_EXECUTION") {
      p.onNavigateToAftercare?.({
        executionId: row.aftercareExecutionId ?? undefined,
        raw: docBarcode("CN", row.consignmentNumber),
      });
      notify.info("دفعة المعالجة بلا تحصيل من العميل؛ أثبت النتيجة وسوِّ أجرة الناقل من المعالجة");
      return;
    }
    const isGrouped = row.shipmentLeaderConsignmentId != null || (row.shipmentInvoiceCount ?? 0) > 1;
    const shipmentRows =
      row.shipmentLeaderConsignmentId != null
        ? p.openRows.filter((item) => item.shipmentLeaderConsignmentId === row.shipmentLeaderConsignmentId)
        : [row];
    const remainingDec = round2(shipmentRows.reduce((sum, item) => sum.plus(statementQueueRemaining(item)), D(0)));
    const remaining = remainingDec.toNumber();
    const shipmentRefs = shipmentRows
      .map((item) => deliverySourceView(item).reference || item.consignmentNumber)
      .filter(Boolean)
      .join("، ");
    const ok = await confirm({
      title: isGrouped ? "تأكيد تسليم الشحنة كاملة للزبون" : "تأكيد تسليم الطرد للزبون",
      description: [
        `الإرسالية: ${row.shipmentNumber ?? row.consignmentNumber}`,
        isGrouped ? `فواتير الشحنة (${shipmentRows.length}): ${shipmentRefs}` : `المصدر: ${deliverySourceView(row).reference}`,
        row.customerName ? `الزبون: ${row.customerName}` : "",
        `المبلغ المطلوب: ${fmt(remainingDec.toFixed(2))} د.ع`,
        "سيُسجَّل أن المندوب سلّم الطلب للزبون وقبض المبلغ.",
      ].filter(Boolean).join("\n"),
      confirmText: "تأكيد التسليم",
    });
    if (!ok || generation !== p.scanSequence.current) return;

    const rPhone =
      (row as { customerPhone?: string | null; recipientPhone?: string | null }).customerPhone ??
      (row as { recipientPhone?: string | null }).recipientPhone ??
      null;
    p.staffConfirmPrintContext.current = {
      data: {
        receiptNumber: row.shipmentNumber ?? row.consignmentNumber,
        invoiceNumber: isGrouped ? shipmentRefs : deliverySourceView(row).reference || row.consignmentNumber,
        customerName: row.customerName ?? null,
        customerPhone: rPhone,
        invoiceTotal: isGrouped ? remainingDec.toFixed(2) : (row.orderTotal ?? remainingDec.toFixed(2)),
        amountPaid: remainingDec.toFixed(2),
        remainingAfter: "0.00",
        paymentMethod: "CASH",
        reference: `إثبات تسليم ${isGrouped ? "شحنة" : "طرد"} ${row.shipmentNumber ?? row.consignmentNumber}${p.selectedParty?.name ? ` — ${p.selectedParty.name}` : ""}`,
        cashierName: p.cashierName,
      },
      window: preopenDocumentWindow("width=380,height=700"),
    };
    p.staffConfirmMut.mutate({
      ...(isGrouped
        ? { wholeShipment: true, consignmentId: row.shipmentLeaderConsignmentId ?? row.id }
        : { consignmentId: row.id }),
      collectedAmount: remaining.toFixed(2),
      evidence: "تأكيد موظف الاستقبال / عودة المندوب",
      clientRequestId: crypto.randomUUID(),
    });
  }

  async function handleCollect() {
    const generation = p.scanSequence.current;
    if (p.pendingRemittance && !p.remitMut.isPending) {
      p.remitMut.mutate(p.pendingRemittance);
      return;
    }
    if (!p.selectedPartyId || (!p.canReceiveCash && p.remittanceTender.hasCashLeg) || !p.remittanceTender.ready || p.remitMut.isPending || p.openConsStillLoading) return;
    const selection = selectedShipmentRemittance(p.remittableRows, p.selectedCourierShipments);
    if (!selection.ok) {
      notify.err("امسح الشحنة المراد توريدها، أو حدّث بياناتها إذا تغير النقد المثبت أو لم تكتمل القائمة");
      return;
    }
    const amount = D(selection.total);
    const lines = [...selection.lines];
    if (lines.some((line) => p.remittableRows.find((row) => row.id === line.consignmentId)?.feeWithholdingBlocked)) {
      notify.err("راجع قيود أجرة الشحنة وجهتها وفرعها وقاعدة العمولة قبل توريدها");
      return;
    }
    let fees = lines.reduce((sum, line) => {
      const row = p.remittableRows.find((item) => item.id === line.consignmentId);
      return sum.plus(D(row?.feeWithholdingCash ?? "0").clamp(0, D(line.collectedAmount)));
    }, D(0));
    let availForZeroCod = round2(amount.minus(fees));
    for (const zRow of p.zeroCodFeeRows) {
      const zFee = round2(D(zRow.feeWithholdingCash ?? "0"));
      if (zFee.gt(0) && availForZeroCod.gte(zFee)) {
        lines.push({ consignmentId: zRow.id, collectedAmount: "0.00" });
        fees = round2(fees.plus(zFee));
        availForZeroCod = round2(availForZeroCod.minus(zFee));
      }
    }
    const net = round2(amount.minus(fees));
    const tenderFields =
      p.remittanceTender.mode === "SPLIT" && p.remittanceTender.payments?.length
        ? { payments: p.remittanceTender.payments }
        : p.remittanceTender.mode === "CARD"
          ? {
              paymentMethod: "CARD" as const,
              ...(p.remittanceTender.reference ? { reference: p.remittanceTender.reference } : {}),
              ...(p.remittanceTender.externalPaymentAttemptId != null
                ? { externalPaymentAttemptId: p.remittanceTender.externalPaymentAttemptId }
                : {}),
              ...(p.remittanceTender.externalPaymentDeviceId
                ? { externalPaymentDeviceId: p.remittanceTender.externalPaymentDeviceId }
                : {}),
            }
          : { paymentMethod: "CASH" as const };

    const ok = await confirm({
      title: "تأكيد توريد جهة التوصيل للمكتبة",
      description: [
        `الجهة: ${p.selectedParty?.name ?? ""}`,
        `تحصيل المندوب: ${fmt(amount.toFixed(2))} د.ع`,
        ...(fees.gt(0) ? [`أجوره المستحقة بالمقاصة: ${fmt(fees.toFixed(2))} د.ع`] : []),
        `الصافي المسلم: ${fmt(net.toFixed(2))} د.ع (${p.remittanceTender.mode === "CARD" ? "بطاقة" : p.remittanceTender.mode === "SPLIT" ? "تقسيم نقدي + بطاقة" : "نقدي"})`,
        ...lines.map((line) => {
          const row = p.remittableRows.find((item) => item.id === line.consignmentId);
          return `${row ? deliverySourceView(row).reference || row.consignmentNumber : line.consignmentId}: ${fmt(line.collectedAmount)} د.ع`;
        }),
        "تُسوّى الفواتير المعروضة فقط؛ تبقى الشحنات الأخرى بعهدة الجهة.",
      ].join("\n"),
      confirmText: "تسجيل توريد الجهة",
    });
    if (!ok || generation !== p.scanSequence.current) return;
    const payload = {
      partyId: p.selectedPartyId,
      branchId: p.branchId,
      ...(p.shift?.id && p.remittanceTender.hasCashLeg ? { targetShiftId: p.shift.id } : {}),
      lines,
      countedCash: net.toFixed(2),
      ...(p.allowCashRounding && p.remittanceTender.hasCashLeg ? { allowCashRounding: true } : {}),
      ...tenderFields,
    };
    p.remittancePrintContext.current = {
      partyName: p.selectedParty?.name ?? p.partyInfo?.name ?? "جهة التوصيل",
      branchId: p.branchId,
      shiftId: p.shift?.id ?? 0,
      window: preopenDocumentWindow("width=380,height=700"),
    };
    const submitted = { ...payload, clientRequestId: financialRetryKey(p.remittanceRetry, payload) };
    p.setPendingRemittance(submitted);
    p.remitMut.mutate(submitted);
  }

  async function handleCompanyStatementCollect() {
    const generation = p.scanSequence.current;
    if (p.pendingStatement && !p.companyStatementMut.isPending) {
      p.companyStatementMut.mutate(p.pendingStatement);
      return;
    }
    if (!p.selectedPartyId || (!p.canReceiveCash && p.statementTender.hasCashLeg) || !p.statementTender.ready || p.openConsStillLoading || p.companyStatementMut.isPending) return;
    if (!p.statementNumber.trim()) {
      notify.err("يرجى إدخال رقم كشف الشركة");
      return;
    }
    if (p.statementFeeBlocked) {
      notify.err("راجع أجرة الشحنة ونقدها وجهتها وفرعها وقاعدة العمولة قبل التوريد؛ لا تُحسم من شحنة أخرى");
      return;
    }
    if (p.statementFeeNeedsExplicit || p.statementFeeMismatch || p.statementDeductionsNum.gt(p.statementSelectedCodTotal)) {
      notify.err(
        p.statementFeeNeedsExplicit
          ? "أدخل استقطاع الأجرة المثبت في كشف الشركة قبل حساب الصافي"
          : "استقطاع الأجرة لا يطابق نقد وأجور الشحنات المحددة",
      );
      return;
    }
    if (Object.values(p.selectedStatementLines).filter(Boolean).length !== p.statementSelectedRows.length) {
      notify.err("تغيرت قائمة الفواتير المحددة؛ حدّث البيانات وأعد اختيار الشحنة قبل الحفظ");
      return;
    }
    if (p.statementSelectedRows.length === 0) {
      notify.err("يرجى تحديد طرد واحد على الأقل تم تسليمه في الكشف");
      return;
    }
    const lines = statementDraftLines(p.statementSelectedRows, p.statementAmounts, p.claimSnapshots, p.statementDecisions);
    if (!lines) {
      notify.err("راجع مبالغ الكشف ومسؤولية الفروق أو بيانات الفاتورة المتغيرة قبل الحفظ");
      return;
    }
    const cash = p.statementNetExpected;
    if (cash.lte(0) && p.statementNetExpected.gt(0)) {
      notify.err("أدخل المبلغ الصافي المستلم");
      return;
    }
    const ok = await confirm({
      title: "تأكيد تسوية كشف شركة التوصيل",
      description: [
        `الشركة: ${p.partyInfo?.name ?? ""}`,
        `رقم الكشف: ${p.statementNumber}`,
        p.appendToStatement ? "إكمال الكشف السابق بدفعة جديدة للشحنات المحددة فقط" : "تسجيل أول دفعة لهذا الكشف",
        `عدد الطرود المسلّمة بالكشف: ${lines.length}`,
        `المطلوب حسب النظام: ${fmt(p.statementExpectedTotal.toFixed(2))} د.ع`,
        `المثبت في كشف الشركة: ${fmt(p.statementSelectedCodTotal.toFixed(2))} د.ع`,
        ...lines.map((line) =>
          statementLineSummary(
            p.statementSelectedRows.find((row) => row.id === line.consignmentId)!,
            line.collectedAmount,
            p.statementDecisions[line.consignmentId],
          ),
        ),
        p.statementDeductionsNum.gt(0) ? `استقطاعات أجور الشركة: - ${fmt(p.statementDeductionsNum.toFixed(2))} د.ع` : "",
        `صافي النقد المورّد للدرج: ${fmt(cash.toFixed(2))} د.ع`,
        p.statementRows.length - lines.length > 0
          ? `يبقى معلقاً بذمة الشركة: ${p.statementRows.length - lines.length} طرود`
          : "تسوية شاملة لكل الطرود",
      ].filter(Boolean).join("\n"),
      confirmText: "تأكيد كشف الجهة وتوريدها",
    });
    if (!ok || generation !== p.scanSequence.current) return;

    const stmtTenderFields =
      p.statementTender.mode === "SPLIT" && p.statementTender.payments?.length
        ? { payments: p.statementTender.payments }
        : p.statementTender.mode === "CARD"
          ? {
              paymentMethod: "CARD" as const,
              ...(p.statementTender.reference ? { reference: p.statementTender.reference } : {}),
              ...(p.statementTender.externalPaymentAttemptId != null
                ? { externalPaymentAttemptId: p.statementTender.externalPaymentAttemptId }
                : {}),
              ...(p.statementTender.externalPaymentDeviceId
                ? { externalPaymentDeviceId: p.statementTender.externalPaymentDeviceId }
                : {}),
            }
          : { paymentMethod: "CASH" as const };
    const payload = {
      partyId: p.selectedPartyId,
      branchId: p.branchId,
      shiftType: p.shift?.shiftType ?? "RECEPTION",
      ...(p.shift?.id && p.statementTender.hasCashLeg ? { targetShiftId: p.shift.id } : {}),
      statementNumber: p.statementNumber.trim(),
      appendToStatement: p.appendToStatement,
      statementDate: p.appendToStatement ? undefined : baghdadTodayYmd(),
      deductionsTotal: p.statementDeductionsNum.gt(0) ? p.statementDeductionsNum.toFixed(2) : undefined,
      notes: p.statementNotes.trim() || undefined,
      lines,
      countedCash: cash.toFixed(2),
      ...stmtTenderFields,
    };
    p.statementPrintContext.current = {
      branchId: p.branchId,
      companyName: p.partyInfo?.name ?? p.selectedParty?.name ?? "شركة التوصيل",
      deductionsTotal: payload.deductionsTotal ?? "0.00",
      notes: payload.notes,
      statementConsignmentCount: lines.length,
      window: preopenDocumentWindow("width=380,height=700"),
    };
    const submitted = { ...payload, clientRequestId: financialRetryKey(p.statementRetry, payload) };
    p.setPendingStatement(submitted);
    p.companyStatementMut.mutate(submitted);
  }

  return {
    handleReconcileLegacyCandidate,
    handleConfirmDelivery,
    handleCollect,
    handleCompanyStatementCollect,
  };
}
