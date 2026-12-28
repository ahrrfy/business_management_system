import { moneyInput, round2 } from "../../money";
import { BRAND as B, fmt } from "../brand";
import { printStatementV2 } from "@/lib/printing/printTemplatesV2";
import { COMPANY_SETTINGS } from "./v2DocumentAdapters";

/**
 * يستنتج نوع الحركة وشارتها اللونية في كشف الحساب المفصّل **من نصّ البيان نفسه** لا من إشارة
 * مدين/دائن وحدها. الترتيب أهمّ: أخصّ الكلمات المفتاحية أولاً (مرتجع/استرداد قبل فاتورة/سند العامّين).
 */
function inferStatementTypeLabel(
  description: string,
  debit: string | number | null | undefined,
  partyKind?: "customer" | "supplier",
  credit?: string | number | null | undefined,
): { label: string; color: string } {
  const s = description ?? "";
  if (s.includes("رصيد افتتاحي") || s.includes("تصحيح رصيد افتتاحي")) {
    return { label: "رصيد افتتاحي", color: B.textFaint };
  }
  if (s.includes("قيد يدوي")) return { label: "قيد يدوي", color: B.textFaint };
  if (s.includes("تكلفة تنفيذ") || s.includes("أجور تنفيذ") || s.includes("أجر إضافي")) {
    return { label: "أجور تنفيذ", color: B.orange };
  }
  if (s.includes("مرتجع")) return { label: "مرتجع", color: B.orange };
  if (s.includes("استرداد")) return { label: "استرداد", color: B.orange };
  if (s.includes("تسوية") || s.includes("عكس فاتورة")) return { label: "تسوية", color: B.green };
  if (s.includes("سند قبض")) {
    return { label: "سند قبض", color: partyKind === "supplier" ? B.orange : B.green };
  }
  if (s.includes("سند صرف") || s.includes("سند دفع")) {
    return { label: "سند دفع", color: partyKind === "customer" ? "#8A1F11" : B.green };
  }
  if (s.includes("فاتورة مبيعات")) return { label: "فاتورة مبيعات", color: "#8A1F11" };
  if (s.includes("فاتورة مشتريات")) return { label: "فاتورة مشتريات", color: "#8A1F11" };
  if (s.includes("فاتورة")) return { label: "فاتورة", color: "#8A1F11" };
  if (s.includes("أمر شراء")) return { label: "أمر شراء", color: "#8A1F11" };
  if (s.includes("شراء")) return { label: "شراء", color: "#8A1F11" };
  if (s.includes("دفعة")) return { label: "دفعة", color: B.green };
  if (partyKind === "supplier") {
    return moneyInput(credit).gt(0)
      ? { label: "فاتورة شراء", color: "#8A1F11" }
      : moneyInput(debit).gt(0)
        ? { label: "سند دفع", color: B.green }
        : { label: "حركة", color: B.textFaint };
  }
  return moneyInput(debit).gt(0)
    ? { label: "فاتورة مبيعات", color: "#8A1F11" }
    : { label: "سند قبض", color: B.green };
}

export interface CustomerStmtPrintData {
  scopeLabel?: string;
  companyCurrentBalance?: string | number;
  customerName: string;
  customerCode?: string | null;
  customerPhone?: string | null;
  customerAddress?: string | null;
  fromDate?: string | null;
  toDate?: string | null;
  printedByName?: string | null;
  printRequestedAt?: string | null;
  heldDepositsTotal?: string | number | null;
  creditLimit?: string | number | null;
  pendingCodTotal?: string | number | null;
  transactions: {
    date: string;
    ref: string;
    description: string;
    debit?: string | number | null;
    credit?: string | number | null;
    balanceBefore?: string | number | null;
    balance: string | number;
    actor?: string | null;
    items?: {
      productName: string;
      unitName?: string | null;
      quantity: string | number;
      unitPrice: string | number;
      total: string | number;
    }[];
  }[];
  totalDebit: string | number;
  totalCredit: string | number;
  openingBalance?: string | number | null;
  currentBalance?: string | number | null;
  closingBalance: string | number;
}

export function printCustomerStmt(d: CustomerStmtPrintData): boolean {
  const periodLabel = [d.fromDate, d.toDate].filter(Boolean).join(" — ") || "—";
  return printStatementV2({
    partyKind: "customer",
    scopeLabel: d.scopeLabel,
    companyCurrentBalance: d.companyCurrentBalance,
    partyName: d.customerName,
    partyPhone: d.customerPhone,
    periodLabel,
    printedByName: d.printedByName,
    printRequestedAt: d.printRequestedAt,
    heldDepositsTotal: d.heldDepositsTotal ?? null,
    creditLimit: d.creditLimit ?? null,
    pendingCodTotal: d.pendingCodTotal ?? null,
    openingBalance: d.openingBalance ?? 0,
    currentBalance: d.currentBalance ?? null,
    transactionsCount: d.transactions.length,
    transactions: d.transactions.map((t) => {
      const { label, color } = inferStatementTypeLabel(
        t.description,
        t.debit,
        "customer",
        t.credit,
      );
      return {
        date: t.date,
        ref: t.ref,
        description: t.description,
        debit: t.debit ?? null,
        credit: t.credit ?? null,
        balanceBefore: t.balanceBefore ?? null,
        balance: t.balance,
        typeLabel: label,
        typeColor: color,
        details: t.description,
        actor: t.actor,
        items: t.items,
      };
    }),
    totalDebit: d.totalDebit,
    totalCredit: d.totalCredit,
    closingBalance: d.closingBalance,
    settings: COMPANY_SETTINGS,
  });
}

export interface SupplierStmtPrintData {
  supplierName: string;
  supplierCode?: string | null;
  supplierPhone?: string | null;
  supplierAddress?: string | null;
  fromDate?: string | null;
  toDate?: string | null;
  printedByName?: string | null;
  printRequestedAt?: string | null;
  usdReference?: string | number | null;
  transactions: {
    date: string;
    ref: string;
    description: string;
    debit?: string | number | null;
    credit?: string | number | null;
    balanceBefore?: string | number | null;
    balance: string | number;
    actor?: string | null;
    paymentStatusLabel?: string;
    paymentReview?: boolean;
    paidAmount?: string;
    returnedAmount?: string;
    remainingAmount?: string;
    items?: {
      productName: string;
      unitName?: string | null;
      quantity: string | number;
      unitPrice: string | number;
      total: string | number;
    }[];
  }[];
  totalDebit: string | number;
  totalCredit: string | number;
  openingBalance?: string | number | null;
  currentBalance?: string | number | null;
  closingBalance: string | number;
}

export function printSupplierStmt(d: SupplierStmtPrintData): boolean {
  const periodLabel = [d.fromDate, d.toDate].filter(Boolean).join(" — ") || "—";
  return printStatementV2({
    partyKind: "supplier",
    partyName: d.supplierName,
    partyPhone: d.supplierPhone,
    periodLabel,
    printedByName: d.printedByName,
    printRequestedAt: d.printRequestedAt,
    usdReference: d.usdReference ?? null,
    openingBalance: round2(moneyInput(d.openingBalance)).toFixed(2),
    currentBalance: d.currentBalance ?? null,
    transactionsCount: d.transactions.length,
    transactions: d.transactions.map((t) => {
      const { label, color } = inferStatementTypeLabel(
        t.description,
        t.debit,
        "supplier",
        t.credit,
      );
      return {
        date: t.date,
        ref: t.ref,
        description: t.description,
        debit: t.debit ?? null,
        credit: t.credit ?? null,
        balanceBefore: t.balanceBefore ?? null,
        balance: round2(moneyInput(t.balance)).toFixed(2),
        typeLabel: label,
        typeColor: color,
        details: [
          t.description,
          t.paymentStatusLabel ? `حالة السداد: ${t.paymentStatusLabel}` : null,
          t.paidAmount != null ? `المدفوع: ${fmt(t.paidAmount)} د.ع` : null,
          t.returnedAmount != null ? `تخفيض الذمة: ${fmt(t.returnedAmount)} د.ع` : null,
          t.remainingAmount != null ? `المتبقي: ${fmt(t.remainingAmount)} د.ع` : null,
          t.paymentReview ? "يحتاج مراجعة دليل السداد" : null,
        ]
          .filter(Boolean)
          .join(" · "),
        actor: t.actor,
        items: t.items,
      };
    }),
    totalDebit: d.totalDebit,
    totalCredit: d.totalCredit,
    closingBalance: round2(moneyInput(d.closingBalance)).toFixed(2),
    settings: COMPANY_SETTINGS,
  });
}
