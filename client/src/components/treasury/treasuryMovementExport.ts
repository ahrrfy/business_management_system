import type { FinancialCellProvenancePayload } from "@shared/financialProvenance";
import { TREASURY_MOVEMENT_WARNING_LABELS } from "@shared/terms";
import { fmtDate, fmtDateTime } from "@/lib/date";
import type { ExportColumn } from "@/lib/export";

export interface TreasuryMovementRow {
  id: string;
  rawId: number;
  source: "RECEIPT" | "EXPENSE";
  direction: "IN" | "OUT";
  amount: string;
  paymentMethod: string;
  paymentMethodLabel: string;
  cashBucket: "DRAWER" | "TREASURY" | null;
  branchId: number | null;
  branchName: string | null;
  description: string | null;
  voucherNumber: string | null;
  status: string | null;
  approvalStatus: string | null;
  approvedAt: string | null;
  shiftId: number | null;
  shiftOwnerId: number | null;
  shiftOwnerName: string | null;
  createdBy: number | null;
  createdByName: string | null;
  partyType: string | null;
  partyId: number | null;
  partyName: string | null;
  approvedBy: number | null;
  approvedByName: string | null;
  referenceNumber: string | null;
  invoiceId: number | null;
  invoiceNumber?: string | null;
  workOrderId: number | null;
  workOrderNumber?: string | null;
  reservationId: number | null;
  expenseId: number | null;
  expensePayee: string | null;
  expenseCategory: string | null;
  costCenter: string | null;
  ledgerEntryId: number | null;
  documentDate: string | null;
  integrityWarnings: string[];
  createdAt: string;
  provenance?: FinancialCellProvenancePayload;
}

export const MOVEMENT_APPROVAL_LABEL: Record<string, string> = {
  APPROVED: "معتمد",
  PENDING: "بانتظار الاعتماد",
  PENDING_APPROVAL: "بانتظار الاعتماد",
  REJECTED: "مرفوض",
  WITHDRAWN: "مسحوب",
  CANCELLED: "ملغى",
  NOT_REQUIRED: "بلا مسار اعتماد",
  NONE: "بلا مسار اعتماد",
};

export const MOVEMENT_STATUS_LABEL: Record<string, string> = {
  COMPLETED: "مكتمل",
  ACTIVE: "نافذ",
  PENDING: "معلّق",
  PENDING_APPROVAL: "بانتظار الاعتماد",
  REVERSED: "معكوس",
  CANCELLED: "ملغى",
  REJECTED: "مرفوض",
  WITHDRAWN: "مسحوب",
};

export function formatApprovalLabel(raw: string | null | undefined): string {
  if (!raw) return "بلا مسار اعتماد";
  return MOVEMENT_APPROVAL_LABEL[raw] ?? raw;
}

export function formatMovementStatusLabel(
  raw: string | null | undefined,
): string {
  if (!raw) return "—";
  return MOVEMENT_STATUS_LABEL[raw] ?? raw;
}

const fmtDT = (d: string | number | Date | null | undefined) => fmtDateTime(d);
const MOVEMENT_WARNING_LABEL: Record<string, string> =
  TREASURY_MOVEMENT_WARNING_LABELS;

export const TREASURY_MOVEMENT_EXPORT_COLUMNS: ExportColumn<TreasuryMovementRow>[] =
  [
    {
      key: "source",
      header: "نوع المستند",
      map: (r) => (r.source === "RECEIPT" ? "إيصال" : "مصروف"),
    },
    { key: "rawId", header: "معرّف المستند", map: (r) => r.rawId },
    {
      key: "voucherNumber",
      header: "رقم السند",
      map: (r) => r.voucherNumber ?? "",
    },
    {
      key: "referenceNumber",
      header: "المرجع",
      map: (r) => r.referenceNumber ?? "",
    },
    {
      key: "invoiceId",
      header: "الفاتورة",
      map: (r) => r.invoiceId ?? "",
    },
    {
      key: "workOrderId",
      header: "أمر الشغل",
      map: (r) => r.workOrderId ?? "",
    },
    {
      key: "reservationId",
      header: "الحجز",
      map: (r) => r.reservationId ?? "",
    },
    {
      key: "expenseId",
      header: "المصروف",
      map: (r) => r.expenseId ?? "",
    },
    {
      key: "ledgerEntryId",
      header: "القيد المحاسبي",
      map: (r) => r.ledgerEntryId ?? "",
    },
    {
      key: "documentDate",
      header: "تاريخ المستند",
      map: (r) => (r.documentDate ? fmtDate(r.documentDate) : ""),
    },
    {
      key: "createdAt",
      header: "وقت التنفيذ",
      map: (r) => fmtDT(r.createdAt),
    },
    {
      key: "direction",
      header: "الاتجاه",
      map: (r) => (r.direction === "IN" ? "وارد" : "صادر"),
    },
    { key: "amount", header: "المبلغ", map: (r) => Number(r.amount) },
    { key: "paymentMethodLabel", header: "الطريقة" },
    {
      key: "cashBucket",
      header: "مكان النقد",
      map: (r) =>
        r.cashBucket === "DRAWER"
          ? "درج"
          : r.cashBucket === "TREASURY"
            ? "خزينة"
            : "حساب البطاقة / المصرف",
    },
    {
      key: "branchName",
      header: "الفرع",
      map: (r) => r.branchName ?? "—",
    },
    { key: "shiftId", header: "الوردية", map: (r) => r.shiftId ?? "" },
    {
      key: "shiftOwnerName",
      header: "صاحب الدرج",
      map: (r) => r.shiftOwnerName ?? "",
    },
    {
      key: "description",
      header: "الوصف",
      map: (r) => r.description ?? "",
    },
    {
      key: "expensePayee",
      header: "الطرف / المستفيد",
      map: (r) => r.partyName ?? r.expensePayee ?? "",
    },
    {
      key: "expenseCategory",
      header: "الفئة",
      map: (r) => r.expenseCategory ?? "",
    },
    {
      key: "costCenter",
      header: "مركز التكلفة",
      map: (r) => r.costCenter ?? "",
    },
    {
      key: "createdByName",
      header: "نفّذ العملية",
      map: (r) => r.createdByName ?? (r.createdBy ? `#${r.createdBy}` : ""),
    },
    {
      key: "approvedByName",
      header: "اعتمد العملية",
      map: (r) => r.approvedByName ?? (r.approvedBy ? `#${r.approvedBy}` : ""),
    },
    {
      key: "approvalStatus",
      header: "حالة الاعتماد",
      map: (r) => formatApprovalLabel(r.approvalStatus),
    },
    {
      key: "approvedAt",
      header: "وقت الاعتماد",
      map: (r) => (r.approvedAt ? fmtDT(r.approvedAt) : ""),
    },
    {
      key: "status",
      header: "الحالة",
      map: (r) => formatMovementStatusLabel(r.status),
    },
    {
      key: "integrityWarnings",
      header: "ملاحظات التدقيق",
      map: (r) =>
        r.integrityWarnings
          .map((warning) => MOVEMENT_WARNING_LABEL[warning] ?? warning)
          .join("؛ "),
    },
  ];
