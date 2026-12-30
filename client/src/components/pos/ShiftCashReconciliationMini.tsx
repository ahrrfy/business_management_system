// مكوّن تفصيل وبيان مصادر نقد الوردية ومطابقته (شاشات إغلاق الوردية POS و Reception).
// يُفكّك معادلة النقد المتوقع ويَفرز المبيعات النقدية عن تحصيل الديون والعرابين والمصاريف.

import { useState } from "react";
import { ChevronDown, ChevronUp, ArrowDownLeft, ArrowUpRight, Receipt, Info } from "lucide-react";
import { fmtTime } from "@/lib/date";
import { fmt } from "./posShared";
import { D } from "@/lib/money";

export interface CashTraceItem {
  receiptId?: number | null;
  receiptStatus?: string | null;
  status?: string | null;
  documentType?: string | null;
  documentId?: string | number | null;
  invoiceNumber?: string | null;
  voucherNumber?: number | string | null;
  referenceNumber?: string | null;
  description?: string | null;
  amount: string | number;
  createdByName?: string | null;
  timestamp?: string | Date | null;
  direction?: "IN" | "OUT" | null;
  category?: string | null;
}

export interface CashReconciliationReportData {
  opening?: string | number | null;
  cashSales?: string | number | null;
  priorInvoiceCollections?: string | number | null;
  otherCashIn?: string | number | null;
  cashRefunds?: string | number | null;
  expenses?: string | number | null;
  cashDrops?: string | number | null;
  otherCashOut?: string | number | null;
  expectedCash?: string | number | null;
  breakdown?: {
    opening?: CashTraceItem[];
    cashSales?: CashTraceItem[];
    priorInvoiceCollections?: CashTraceItem[];
    otherCashIn?: CashTraceItem[];
    cashRefunds?: CashTraceItem[];
    expenses?: CashTraceItem[];
    cashDrops?: CashTraceItem[];
    otherCashOut?: CashTraceItem[];
  };
}

interface ShiftCashReconciliationMiniProps {
  cashReconciliation?: CashReconciliationReportData | null;
  invoiceCount?: number;
  salesTotal?: string | number;
  openingBalance?: string | number;
  expectedCash?: string | number | null;
  showExpected?: boolean;
}

function docLabel(item: CashTraceItem, category: string): { label: string; docNo: string; isIncome: boolean } {
  const isIncome = item.direction === "IN" || category === "priorInvoiceCollections" || category === "otherCashIn" || category === "cashSales";
  
  let label = "إيصال نقدي";
  if (category === "priorInvoiceCollections") {
    label = "سداد دين / فاتورة سابقة";
  } else if (category === "otherCashIn") {
    label = item.documentType === "WORK_ORDER" ? "عربون طلب عمل" : item.documentType === "RESERVATION" ? "عربون حجز" : "قبض نقدي وارد";
  } else if (category === "cashSales") {
    label = "مبيعات نقدية";
  } else if (category === "expenses") {
    label = "مصروف نقدي";
  } else if (category === "cashDrops") {
    label = "توريد نقد للخزينة";
  } else if (category === "cashRefunds") {
    label = "مرتجع نقدي";
  } else if (category === "otherCashOut") {
    label = "صرف نقدي خارج";
  }

  const docNo = item.invoiceNumber
    ? `فاتورة #${item.invoiceNumber}`
    : item.referenceNumber
      ? item.referenceNumber
      : item.voucherNumber
        ? `سند #${item.voucherNumber}`
        : item.documentId
          ? `#${item.documentId}`
          : item.receiptId
            ? `إيصال #${item.receiptId}`
            : "—";

  return { label, docNo, isIncome };
}

export function ShiftCashReconciliationMini({
  cashReconciliation,
  invoiceCount = 0,
  salesTotal = "0",
  openingBalance = 0,
  expectedCash = 0,
  showExpected = true,
}: ShiftCashReconciliationMiniProps) {
  const rec = cashReconciliation;
  const breakdown = rec?.breakdown;

  // استخراج جميع الحركات النقدية المفصلة (عدا سطر الافتتاح)
  const allItems: Array<{ item: CashTraceItem; category: string }> = [];
  if (breakdown) {
    const pushCategory = (cat: string, items?: CashTraceItem[]) => {
      if (items && Array.isArray(items)) {
        for (const it of items) {
          allItems.push({ item: it, category: cat });
        }
      }
    };
    pushCategory("priorInvoiceCollections", breakdown.priorInvoiceCollections);
    pushCategory("otherCashIn", breakdown.otherCashIn);
    pushCategory("cashSales", breakdown.cashSales);
    pushCategory("expenses", breakdown.expenses);
    pushCategory("cashRefunds", breakdown.cashRefunds);
    pushCategory("cashDrops", breakdown.cashDrops);
    pushCategory("otherCashOut", breakdown.otherCashOut);
  }

  const priorCollectionsD = D(rec?.priorInvoiceCollections ?? 0);
  const otherInD = D(rec?.otherCashIn ?? 0);
  const cashSalesD = D(rec?.cashSales ?? 0);
  const expensesD = D(rec?.expenses ?? 0);
  const refundsD = D(rec?.cashRefunds ?? 0);
  const dropsD = D(rec?.cashDrops ?? 0);
  const otherOutD = D(rec?.otherCashOut ?? 0);

  // إذا وُجدت مقبوضات واردة غير مرتبطة بمبيعات (مثل حالة سداد الديون أو العرابين عند 0 فواتير)، يُفتح التفصيل افتراضياً
  const hasReversedTrace = allItems.some(({ item }) => {
    const rawStatus = (item.receiptStatus ?? item.status ?? "").trim().toUpperCase();
    const rawRef = String(item.referenceNumber ?? item.voucherNumber ?? "").trim();
    return rawStatus === "REVERSED" || /^REV-/i.test(rawRef);
  });
  const hasSpecialInflow =
    priorCollectionsD.gt(0) ||
    otherInD.gt(0) ||
    hasReversedTrace ||
    (invoiceCount === 0 && allItems.length > 0);
  const [showDetails, setShowDetails] = useState(hasSpecialInflow);

  return (
    <div className="my-3 space-y-2 text-xs">
      {!showExpected ? (
        <div className="rounded-xl border border-border/70 bg-muted/35 p-3 text-xs leading-relaxed text-muted-foreground">
          <p className="font-bold text-foreground mb-1">العدّ الأعمى للدرج مفعّل</p>
          <p>
            عدّ النقد الفعلي الموجود أمامك في الصندوق ثم اضغط «إغلاق الوردية» للمطابقة.
            تُحجب حركة النقد المتوقع وتفاصيل الدرج حتى تكتمل المطابقة أو يصادق المدير عند وجود فرق.
          </p>
        </div>
      ) : (
        <div className="rounded-xl border border-border/70 bg-card/60 p-3 space-y-1.5">
          <div className="flex items-center justify-between pb-1.5 border-b border-border/50 text-xs font-semibold text-muted-foreground">
            <span>حركة النقد في الدرج</span>
            <span className="text-xs">المعادلة الصندوقية</span>
          </div>

          {/* 1. الرصيد الافتتاحي */}
          <div className="flex items-center justify-between text-muted-foreground">
            <span>الرصيد الافتتاحي بالدرج</span>
            <span className="font-semibold text-foreground tabular-nums" dir="ltr">{fmt(Number(openingBalance))} د.ع</span>
          </div>

          {/* 2. مبيعات نقدية للوردية */}
          <div className="flex items-center justify-between text-muted-foreground">
            <span>
              مبيعات نقدية (فواتير الوردية)
              {invoiceCount > 0 && <span className="mr-1 text-xs opacity-75">({invoiceCount} فاتورة)</span>}
            </span>
            <span className={`font-semibold tabular-nums ${cashSalesD.gt(0) ? "text-[var(--sem-pos)] font-bold" : "text-foreground"}`} dir="ltr">
              {cashSalesD.gt(0) ? `+${fmt(cashSalesD.toNumber())}` : "0"} د.ع
            </span>
          </div>

          {/* 3. تحصيل فواتير/ديون سابقة لعملاء */}
          {priorCollectionsD.gt(0) && (
            <div className="flex items-center justify-between bg-[var(--sem-pos-bg)] px-2 py-1 rounded-md text-[var(--sem-pos)] font-medium">
              <span className="flex items-center gap-1">
                <ArrowDownLeft className="h-3.5 w-3.5 shrink-0" />
                تحصيل ديون / فواتير سابقة
              </span>
              <span className="font-bold tabular-nums" dir="ltr">+{fmt(priorCollectionsD.toNumber())} د.ع</span>
            </div>
          )}

          {/* 4. مقبوضات وعرابين نقدية أخرى */}
          {otherInD.gt(0) && (
            <div className="flex items-center justify-between bg-[var(--sem-pos-bg)] px-2 py-1 rounded-md text-[var(--sem-pos)] font-medium">
              <span className="flex items-center gap-1">
                <ArrowDownLeft className="h-3.5 w-3.5 shrink-0" />
                مقبوضات وعرابين نقدية واردة
              </span>
              <span className="font-bold tabular-nums" dir="ltr">+{fmt(otherInD.toNumber())} د.ع</span>
            </div>
          )}

          {/* 5. مصاريف نقدية */}
          {expensesD.gt(0) && (
            <div className="flex items-center justify-between bg-[var(--sem-neg-bg)] px-2 py-1 rounded-md text-[var(--sem-neg)]">
              <span className="flex items-center gap-1">
                <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                مصاريف نقدية من الدرج
              </span>
              <span className="font-bold tabular-nums" dir="ltr">−{fmt(expensesD.toNumber())} د.ع</span>
            </div>
          )}

          {/* 6. مرتجعات نقدية */}
          {refundsD.gt(0) && (
            <div className="flex items-center justify-between text-[var(--sem-neg)]">
              <span className="flex items-center gap-1">
                <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                مرتجعات نقدية للعملاء
              </span>
              <span className="font-bold tabular-nums" dir="ltr">−{fmt(refundsD.toNumber())} د.ع</span>
            </div>
          )}

          {/* 7. سحب نقد إلى الخزينة */}
          {dropsD.gt(0) && (
            <div className="flex items-center justify-between text-[var(--sem-warn)]">
              <span className="flex items-center gap-1">
                <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                توريد نقد للخزينة أثناء الوردية
              </span>
              <span className="font-bold tabular-nums" dir="ltr">−{fmt(dropsD.toNumber())} د.ع</span>
            </div>
          )}

          {/* 8. مدفوعات أخرى خارجة */}
          {otherOutD.gt(0) && (
            <div className="flex items-center justify-between text-[var(--sem-neg)]">
              <span>مدفوعات نقدية أخرى</span>
              <span className="font-bold tabular-nums" dir="ltr">−{fmt(otherOutD.toNumber())} د.ع</span>
            </div>
          )}

          {/* النتيجة النهائية المتوقعة */}
          <div className="pt-2 mt-1 border-t border-border flex items-center justify-between font-bold text-sm">
            <span className="text-foreground">النقد المتوقع في درج الكاشير</span>
            <span className="text-primary text-base font-extrabold tabular-nums" dir="ltr">
              {expectedCash != null ? `${fmt(Number(expectedCash))} د.ع` : "—"}
            </span>
          </div>
        </div>
      )}

      {/* تنبيه تعليمي في حال وجود مقبوضات نقدية دون مبيعات فواتير */}
      {showExpected && invoiceCount === 0 && (priorCollectionsD.gt(0) || otherInD.gt(0)) && (
        <div className="rounded-lg bg-[var(--sem-warn-bg)] border border-[var(--sem-warn)]/30 p-2.5 text-xs text-[var(--sem-warn)] flex items-start gap-2">
          <Info className="h-4 w-4 shrink-0 mt-0.5" />
          <div>
            <strong>توضيح المبلغ المتوقع:</strong> لم تصدر فواتير بيع في هذه الوردية، لكن وُجدت مقبوضات نقدية (مثل تحصيل ديون سابقة أو استلام عربين) دخلت درج الكاشير مباشرة وتُطلب مطابقتها.
          </div>
        </div>
      )}

      {/* زر وقائمة تفاصيل الحركات الفردية */}
      {showExpected && allItems.length > 0 && (
        <div className="rounded-xl border border-border/70 bg-card/40 overflow-hidden">
          <button
            type="button"
            onClick={() => setShowDetails(!showDetails)}
            className="w-full flex items-center justify-between p-2.5 bg-muted/40 hover:bg-muted/70 transition-colors text-right font-semibold text-foreground text-xs"
          >
            <span className="flex items-center gap-1.5">
              <Receipt className="h-3.5 w-3.5 text-primary" />
              تفاصيل الحركات النقدية في درج الكاشير ({allItems.length} حركة)
            </span>
            {showDetails ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </button>

          {showDetails && (
            <div className="p-2 space-y-1.5 max-h-56 overflow-y-auto divide-y divide-border/40">
              {hasReversedTrace && (
                <div className="pb-1.5 text-2xs font-medium text-muted-foreground">
                  ملاحظة: السندات الموسومة «معكوس» وقيودها التعويضية (REV-*) متكافئة محاسبياً ولا تدخل في صافي النقد الحي بالدرج.
                </div>
              )}
              {allItems.map(({ item, category }, idx) => {
                const { label, docNo, isIncome } = docLabel(item, category);
                const amtNum = Number(item.amount);
                const rawStatus = (item.receiptStatus ?? item.status ?? "").trim().toUpperCase();
                const isReversedReceipt = rawStatus === "REVERSED";
                const rawRef = String(item.referenceNumber ?? item.voucherNumber ?? "").trim();
                const isCompensatingRev =
                  /^REV-/i.test(rawRef) ||
                  (item.description ?? "").trim().startsWith("عكس إيصال");
                return (
                  <div
                    key={item.receiptId ?? idx}
                    className={`pt-1.5 first:pt-0 flex items-start justify-between gap-2 ${
                      isReversedReceipt ? "opacity-75" : ""
                    }`}
                  >
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className={`px-1.5 py-0.5 rounded text-2xs font-bold ${
                          isReversedReceipt
                            ? "bg-muted text-muted-foreground border border-border"
                            : isIncome
                              ? "bg-[var(--sem-pos-bg)] text-[var(--sem-pos)]"
                              : "bg-[var(--sem-neg-bg)] text-[var(--sem-neg)]"
                        }`}>
                          {label}
                        </span>
                        {isReversedReceipt && (
                          <span className="px-1.5 py-0.5 rounded border border-destructive/35 bg-destructive/10 text-2xs font-bold text-destructive">
                            معكوس
                          </span>
                        )}
                        {isCompensatingRev && (
                          <span className="px-1.5 py-0.5 rounded border border-[var(--sem-warn)]/40 bg-[var(--sem-warn-bg)] text-2xs font-bold text-[var(--sem-warn)]">
                            قيد عكسي تعويضي
                          </span>
                        )}
                        <span className="text-xs font-mono text-muted-foreground">{docNo}</span>
                      </div>
                      {item.description && (
                        <div className="text-xs text-foreground font-medium truncate max-w-[240px]">
                          {item.description}
                        </div>
                      )}
                      <div className="text-xs text-muted-foreground">
                        {item.timestamp ? fmtTime(item.timestamp) : ""}
                        {item.createdByName ? ` · ${item.createdByName}` : ""}
                      </div>
                    </div>
                    <div className="text-left shrink-0">
                      <span className={`font-bold font-mono text-xs tabular-nums ${
                        isReversedReceipt
                          ? "line-through text-muted-foreground"
                          : isIncome
                            ? "text-[var(--sem-pos)]"
                            : "text-[var(--sem-neg)]"
                      }`} dir="ltr">
                        {isIncome ? "+" : "−"}{fmt(amtNum)} د.ع
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
