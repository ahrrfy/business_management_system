/**
 * تطبيع رقم فاتورة المورد الورقية وفحص التكرار الفعال لكل مورد.
 *
 * القواعد:
 *  1) تحويل الأرقام العربية-الهندية (٠-٩) والفارسية (۰-۹) إلى أرقام لاتينية (0-9).
 *  2) تطبيق NFKC وتقليم الأطراف وتوحيد حالة الأحرف اللاتينية.
 *  3) دمج وتقليم الفواصل (- / \ والمسافات) في فاصل موحد (-).
 *  4) إزالة الأصفار البادئة من الأرقام الصرفة (مثل ٠٠١٢٥ -> 125 مع إبقاء 000 -> 0).
 *  5) استبعاد الفواتير الملغاة أو المبطلة أو المعكوسة (VOIDED / CANCELLED / REVERSED) من حجب إعادة الاستخدام.
 */

export const NON_BLOCKING_SUPPLIER_INVOICE_STATUSES = [
  "VOIDED",
  "CANCELLED",
  "REVERSED",
] as const;

const ARABIC_INDIC_ZERO = 0x0660;
const EXTENDED_ARABIC_INDIC_ZERO = 0x06f0;

function toAsciiDigits(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= ARABIC_INDIC_ZERO && code <= ARABIC_INDIC_ZERO + 9) {
      out += String(code - ARABIC_INDIC_ZERO);
    } else if (
      code >= EXTENDED_ARABIC_INDIC_ZERO &&
      code <= EXTENDED_ARABIC_INDIC_ZERO + 9
    ) {
      out += String(code - EXTENDED_ARABIC_INDIC_ZERO);
    } else {
      out += ch;
    }
  }
  return out;
}

export function normalizeSupplierExternalInvoiceNumber(value: string): string {
  const nfkc = toAsciiDigits(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLocaleLowerCase("en-US");
  if (!nfkc) return "";

  const collapsed = nfkc
    .replace(/[\s\-/\\]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!collapsed) return nfkc;

  if (/^\d+$/.test(collapsed)) {
    return collapsed.replace(/^0+(?=\d)/, "");
  }
  return collapsed;
}

export function isBlockingSupplierInvoiceRecord(row: {
  status?: string | null;
  draftState?: string | null;
}): boolean {
  if (row.draftState === "VOIDED") return false;
  if (
    row.status != null &&
    (NON_BLOCKING_SUPPLIER_INVOICE_STATUSES as readonly string[]).includes(
      row.status,
    )
  ) {
    return false;
  }
  return true;
}

export function findConflictingSupplierExternalInvoice<
  T extends {
    id: number | string;
    supplierId?: number | string | null;
    externalInvoiceNumber?: string | null;
    externalNumberNorm?: string | null;
    status?: string | null;
    draftState?: string | null;
  },
>(
  rows: readonly T[],
  candidate: {
    supplierId: number;
    externalInvoiceNumber: string;
    excludeSupplierInvoiceId?: number | null;
  },
): T | null {
  const targetNorm = normalizeSupplierExternalInvoiceNumber(
    candidate.externalInvoiceNumber,
  );
  if (!targetNorm) return null;
  const excludeId =
    candidate.excludeSupplierInvoiceId == null
      ? null
      : Number(candidate.excludeSupplierInvoiceId);

  for (const row of rows) {
    if (
      row.supplierId == null ||
      Number(row.supplierId) !== Number(candidate.supplierId)
    ) {
      continue;
    }
    if (excludeId != null && Number(row.id) === excludeId) continue;
    if (!isBlockingSupplierInvoiceRecord(row)) continue;

    const rowNorm = row.externalInvoiceNumber
      ? normalizeSupplierExternalInvoiceNumber(row.externalInvoiceNumber)
      : row.externalNumberNorm
        ? normalizeSupplierExternalInvoiceNumber(row.externalNumberNorm)
        : "";
    if (rowNorm === targetNorm) {
      return row;
    }
  }
  return null;
}
