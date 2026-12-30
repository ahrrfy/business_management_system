import {
  matchTrackingCandidates,
  trackingCoreKey,
} from "@shared/barcodeScanner";
import {
  matchesDeliverySearch,
  scoreDeliverySearch,
  type DeliverySearchTarget,
} from "@shared/deliverySearch";
import { digitsArabicToLatin } from "@shared/numberNormalize";
import { D, round2 } from "@/lib/money";
import {
  shipmentStatementCandidates,
  statementQueueRemaining,
  type CompanyStatementQueueCandidate,
} from "@/components/delivery/companyStatementQueue";

export interface OperationalSearchRow {
  id?: number;
  invoiceId?: number | null;
  customerName?: string | null;
  recipientName?: string | null;
  title?: string | null;
  partyName?: string | null;
  driverName?: string | null;
  customerPhone?: string | null;
  recipientPhone?: string | null;
  deliveryPhone?: string | null;
  address?: string | null;
  deliveryAddress?: string | null;
  returnDeclaredReason?: string | null;
  orderNumber?: string | null;
  invoiceNumber?: string | null;
  consignmentNumber?: string | null;
  externalTrackingRef?: string | null;
  shipmentNumber?: string | null;
  shipmentTrackingRef?: string | null;
}

export type SelectedCourierShipment = {
  key: string;
  memberIds: number[];
  expectedCash: string;
};

/** Build the cash receipt only from the shipments explicitly scanned by the operator. */
export function selectedShipmentRemittance(
  rows: readonly { id: number; cashInCourierCustody: string | number }[],
  shipments: readonly SelectedCourierShipment[],
): { ok: true; total: string; lines: { consignmentId: number; collectedAmount: string }[] } | { ok: false } {
  if (!shipments.length) return { ok: false };
  const seen = new Set<number>();
  const keys = new Set<string>();
  const lines: { consignmentId: number; collectedAmount: string }[] = [];
  let total = D(0);
  for (const shipment of shipments) {
    if (keys.has(shipment.key) || !shipment.memberIds.length) return { ok: false };
    keys.add(shipment.key);
    const members = new Set(shipment.memberIds);
    if (members.size !== shipment.memberIds.length || Array.from(members).some((id) => seen.has(id))) return { ok: false };
    members.forEach((id) => seen.add(id));
    let groupTotal = D(0);
    for (const row of rows) {
      if (!members.has(row.id)) continue;
      const cash = round2(D(row.cashInCourierCustody));
      if (!cash.isFinite() || cash.lt(0)) return { ok: false };
      if (cash.gt(0)) {
        lines.push({ consignmentId: row.id, collectedAmount: cash.toFixed(2) });
        groupTotal = groupTotal.plus(cash);
      }
    }
    if (!groupTotal.gt(0) || !groupTotal.eq(round2(D(shipment.expectedCash)))) return { ok: false };
    total = total.plus(groupTotal);
  }
  return { ok: true, total: round2(total).toFixed(2), lines };
}

export function operationalSearchTarget(
  row: OperationalSearchRow,
): DeliverySearchTarget {
  return {
    names: [
      row.customerName,
      row.recipientName,
      row.title,
      row.partyName,
      row.driverName,
    ],
    phones: [row.customerPhone, row.recipientPhone, row.deliveryPhone],
    addresses: [row.address, row.deliveryAddress, row.returnDeclaredReason],
    references: [
      row.orderNumber,
      row.invoiceNumber,
      row.consignmentNumber,
      row.externalTrackingRef,
      row.shipmentNumber,
      row.shipmentTrackingRef,
      row.id,
      row.invoiceId,
    ],
  };
}

export function filterOperationalRows<T extends OperationalSearchRow>(
  rows: readonly T[],
  query: string,
): T[] {
  return rows
    .filter((row) => matchesDeliverySearch(operationalSearchTarget(row), query))
    .sort(
      (a, b) =>
        scoreDeliverySearch(operationalSearchTarget(b), query) -
        scoreDeliverySearch(operationalSearchTarget(a), query),
    );
}

/** Change only displayed IDs; hidden selections and manually entered amounts survive. */
export function mergeDisplayedSelection<T>(
  current: Readonly<Record<number, T>>,
  displayed: readonly { id: number }[],
  value: (id: number) => NoInfer<T>,
) {
  const next = { ...current };
  for (const row of displayed) next[row.id] = value(row.id);
  return next;
}

export function manifestCanPrint(state: {
  isLoading: boolean;
  isFetching: boolean;
  isError: boolean;
  hasNextPage: boolean;
  requestedIds?: readonly number[];
  availableIds: readonly number[];
}) {
  return (
    !state.isLoading &&
    !state.isFetching &&
    !state.isError &&
    !state.hasNextPage &&
    state.availableIds.length > 0 &&
    (!state.requestedIds ||
      (state.requestedIds.length > 0 &&
        state.requestedIds.every((id) => state.availableIds.includes(id))))
  );
}

export type StatementImportSource = {
  consignmentId?: unknown;
  externalTrackingRef?: unknown;
  invoiceNumber?: unknown;
  orderNumber?: unknown;
  collectedAmount?: unknown;
  deliveryFee?: unknown;
  fee?: unknown;
  netAmount?: unknown;
  net?: unknown;
  status?: unknown;
  partyId?: unknown;
  [extraColumn: string]: unknown;
};

const STATEMENT_IDENTITY_HEADERS = new Set([
  "consignmentId",
  "externalTrackingRef",
  "invoiceNumber",
  "orderNumber",
  "partyId",
]);

const STATEMENT_HEADER_ALIASES: ReadonlyArray<[string, ReadonlyArray<string>]> = [
  [
    "externalTrackingRef",
    [
      "externaltrackingref",
      "trackingref",
      "trackingnumber",
      "tracking",
      "waybill",
      "waybillnumber",
      "awb",
      "barcode",
      "رقمتتبع",
      "رقمالتتبع",
      "التتبع",
      "تتبع",
      "رقمالوصل",
      "رقمالبوليصه",
      "البوليصه",
      "بوليصه",
      "بوليصهالشركه",
      "رقمبوليصهالشركه",
      "رقمالبوليصهالتتبع",
      "رقمالتتبعالبوليصه",
      "بوليصهتتبع",
      "تتبعبوليصه",
      "بوليصهالتتبع",
      "رقمبوليصهالتوصيل",
      "كودالتتبع",
      "رمزالتتبع",
      "باركود",
      "الباركود",
      "باركودالكشف",
      "رقمالشحنه",
      "مرجعالشركه",
      "مرجعالتتبع",
    ],
  ],
  [
    "collectedAmount",
    [
      "collectedamount",
      "collected",
      "codamount",
      "cod",
      "amount",
      "المبلغالمحصل",
      "المحصل",
      "مبلغالتحصيل",
      "التحصيل",
      "مبلغالكشف",
      "المبلغ",
      "المبلغالمستلم",
      "قيمهالوصل",
      "مبلغالبوليصه",
      "قيمهالبوليصه",
      "مبلغالطرد",
      "اجماليالوصل",
    ],
  ],
  [
    "consignmentId",
    [
      "consignmentid",
      "معرفالارساليه",
      "معرفالطرد",
      "رقمالارساليهالداخلي",
    ],
  ],
  [
    "invoiceNumber",
    [
      "invoicenumber",
      "invoice",
      "رقمالفاتوره",
      "الفاتوره",
    ],
  ],
  [
    "orderNumber",
    [
      "ordernumber",
      "order",
      "رقمالطلب",
      "الطلب",
    ],
  ],
  [
    "deliveryFee",
    [
      "deliveryfee",
      "fee",
      "shippingfee",
      "carrierfee",
      "اجرهالتوصيل",
      "الاجره",
      "اجورالتوصيل",
      "اجرهالشحن",
      "اجورالشحن",
      "العموله",
      "استقطاعالتوصيل",
      "استقطاعاتالتوصيل",
      "اجرهالشركه",
      "اجورالشركه",
      "اجرهالكشف",
      "اجورالكشف",
      "رسومالتوصيل",
      "رسومالشحن",
      "كلفهالتوصيل",
      "كلفهالشحن",
    ],
  ],
  [
    "netAmount",
    [
      "netamount",
      "net",
      "الصافي",
      "المبلغالصافي",
      "صافيالمبلغ",
      "صافيالتسليم",
      "صافيالوصل",
    ],
  ],
  [
    "status",
    [
      "status",
      "الحاله",
      "حالهالطرد",
      "حالهالتسليم",
      "حالهالشحنه",
    ],
  ],
  [
    "partyId",
    [
      "partyid",
      "معرفالجهه",
      "معرفشركهالتوصيل",
    ],
  ],
];

const STATEMENT_INVISIBLE_MARKS =
  /[\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

const STATEMENT_HEADER_LOOKUP = new Map<string, string>(
  STATEMENT_HEADER_ALIASES.flatMap(([canonical, aliases]) =>
    aliases.map((alias) => [alias, canonical] as const),
  ),
);

export function canonicalizeStatementHeader(rawHeader: string): string {
  const trimmed = rawHeader.replace(STATEMENT_INVISIBLE_MARKS, "").trim();
  const compact = digitsArabicToLatin(trimmed)
    .replace(/ـ/g, "")
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[\s_/-]+/g, "")
    .toLowerCase();
  return STATEMENT_HEADER_LOOKUP.get(compact) ?? trimmed;
}

function unwrapStatementCell(cell: unknown, header?: string): unknown {
  if (cell == null || typeof cell !== "object") return cell;
  const isIdentity = header != null && STATEMENT_IDENTITY_HEADERS.has(header);
  if (cell instanceof Date) {
    if (isIdentity) {
      throw new Error("معرّف الإرسالية أو البوليصة لا يصحّ أن يكون تاريخاً");
    }
    return cell.toISOString();
  }
  if ("formula" in cell || "sharedFormula" in cell) {
    if (isIdentity) {
      throw new Error(
        "استخدم قيماً نصية ورقمية ثابتة لمعرّفات الشحنات؛ المعادلات في أعمدة الهوية غير مقبولة",
      );
    }
    const result = (cell as { result?: unknown }).result;
    if (result != null && typeof result === "object") {
      throw new Error("نتيجة معادلة Excel غير صالحة؛ راجع خلايا المبالغ والأجور");
    }
    return result ?? "";
  }
  if ("result" in cell) {
    if (isIdentity) {
      throw new Error(
        "استخدم قيماً نصية ورقمية ثابتة لمعرّفات الشحنات؛ الخلايا المركبة في أعمدة الهوية غير مقبولة",
      );
    }
    const result = (cell as { result?: unknown }).result;
    if (result != null && typeof result === "object") {
      throw new Error("قيمة خلية مركبة غير صالحة في ملف الكشف");
    }
    return result ?? "";
  }
  if (
    "richText" in cell &&
    Array.isArray((cell as { richText?: Array<{ text?: string }> }).richText)
  ) {
    return (cell as { richText: Array<{ text?: string }> }).richText
      .map((part) => String(part?.text ?? ""))
      .join("");
  }
  throw new Error(
    "استخدم قيماً نصية ورقمية ثابتة؛ المعادلات والروابط والخلايا المركبة غير مقبولة",
  );
}

/** This financial-preview reader rejects malformed/ragged files instead of dropping cells. */
export async function readStatementImportFile(file: File) {
  const buffer = await file.arrayBuffer();
  let matrix: unknown[][];
  if (/\.csv$/i.test(file.name)) {
    const { default: Papa } = await import("papaparse");
    const text = new TextDecoder("utf-8", { fatal: true })
      .decode(buffer)
      .replace(/^\uFEFF/, "");
    const header = text.split(/\r?\n/, 1)[0];
    const delimiter = header.includes("\t")
      ? "\t"
      : header.includes(",")
        ? ","
        : ";";
    const parsed = Papa.parse<string[]>(text, {
      header: false,
      skipEmptyLines: false,
      delimiter,
    });
    if (parsed.errors.length)
      throw new Error("ملف CSV غير سليم؛ راجع علامات الاقتباس والفواصل");
    matrix = parsed.data;
  } else if (/\.xlsx$/i.test(file.name)) {
    const { default: ExcelJS } = await import("exceljs");
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const sheet = workbook.worksheets[0];
    if (!sheet || sheet.rowCount > 2001)
      throw new Error("يلزم ملف من 1 إلى 2000 سطر بيانات في الورقة الأولى");
    matrix = [];
    sheet.eachRow({ includeEmpty: true }, (row, index) => {
      matrix[index - 1] = (row.values as unknown[]).slice(1);
    });
  } else throw new Error("الصيغة المقبولة CSV أو XLSX");
  const first = (matrix[0] ?? []).map((cell) => unwrapStatementCell(cell));
  if (
    first.some(
      (header) =>
        typeof header !== "string" ||
        !header.replace(STATEMENT_INVISIBLE_MARKS, "").trim(),
    )
  )
    throw new Error("ترويسات الأعمدة يجب أن تكون نصوصاً غير فارغة");
  const headers = first.map((header) => canonicalizeStatementHeader(String(header)));
  if (new Set(headers).size !== headers.length)
    throw new Error("ترويسات الأعمدة مكررة");
  if (
    !headers.includes("collectedAmount") ||
    (!headers.includes("consignmentId") &&
      !headers.includes("externalTrackingRef") &&
      !headers.includes("invoiceNumber") &&
      !headers.includes("orderNumber"))
  )
    throw new Error(
      "يلزم عمود «المبلغ المحصّل» مع عمود «رقم البوليصة / التتبع» أو «رقم الفاتورة» أو «رقم الطلب» أو «معرّف الإرسالية»",
    );
  const rows: StatementImportSource[] = [],
    rowNumbers: number[] = [];
  for (let index = 1; index < matrix.length; index++) {
    const rawCells = matrix[index] ?? [];
    const cells = rawCells.map((cell, col) =>
      unwrapStatementCell(cell, headers[col]),
    );
    if (cells.every((cell) => cell == null || String(cell).trim() === ""))
      continue;
    if (
      /\.csv$/i.test(file.name)
        ? cells.length !== headers.length
        : cells.length > headers.length
    )
      throw new Error(`عدد الخلايا لا يطابق الترويسات في السطر ${index + 1}`);
    rows.push(
      Object.fromEntries(
        headers.map((header, column) => [header, cells[column] ?? ""]),
      ),
    );
    rowNumbers.push(index + 1);
  }
  if (!rows.length || rows.length > 2000)
    throw new Error("يجب أن يحتوي الملف من 1 إلى 2000 سطر بيانات");
  return { rows, rowNumbers };
}
export type StatementImportVerdict =
  | "READY"
  | "INVALID_AMOUNT"
  | "INVALID_REFERENCE"
  | "EXCESS_AMOUNT"
  | "SHORT_AMOUNT"
  | "INVALID_ID"
  | "UNMATCHED"
  | "AMBIGUOUS"
  | "WRONG_PARTY"
  | "IDENTIFIER_CONFLICT"
  | "INCOMPLETE_SHIPMENT"
  | "DUPLICATE"
  | "ALREADY_SELECTED";
export const STATEMENT_IMPORT_REASON: Record<StatementImportVerdict, string> = {
  READY: "جاهز للإضافة",
  INVALID_AMOUNT: "مبلغ غير صالح: قيمة غير سالبة بمنزلتين كحد أقصى",
  INVALID_REFERENCE: "رقم البوليصة غير صالح: يجب أن يكون نصاً أو عدداً صحيحاً آمناً",
  INVALID_ID: "معرّف الإرسالية غير صالح",
  UNMATCHED: "لا إرسالية مفتوحة مطابقة للشركة المختارة",
  AMBIGUOUS: "رقم التتبع يطابق أكثر من إرسالية",
  WRONG_PARTY: "السطر يخص جهة أخرى",
  IDENTIFIER_CONFLICT: "معرّف الإرسالية ورقم التتبع لا يتطابقان",
  INCOMPLETE_SHIPMENT: "فواتير الشحنة غير مكتملة في القائمة؛ حدّثها أو استورد بمعرّفات الفواتير",
  DUPLICATE: "إرسالية مكررة داخل الملف",
  ALREADY_SELECTED: "الإرسالية محددة مسبقاً؛ المبلغ الحالي محفوظ",
  EXCESS_AMOUNT: "المبلغ يتجاوز المتبقي على الإرسالية",
  SHORT_AMOUNT: "المبلغ الجزئي يحتاج معرّف الإرسالية لتحديد الفاتورة دون تخمين",
};
const cellText = (value: unknown) =>
  digitsArabicToLatin(String(value ?? "").replace(STATEMENT_INVISIBLE_MARKS, "")).trim();
const validId = (value: string) =>
  /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const normalizeDocRefCore = (value: unknown): string => {
  const raw = cellText(value).toUpperCase();
  if (!raw) return "";
  const stripped = raw.replace(/^(?:INV|ORD|WO|CN|CNS|SHP)[-/\s]*/i, "").trim();
  return /^\d+$/.test(stripped) ? stripped.replace(/^0+(?=\d)/, "") : stripped;
};
const parseOptionalImportMoney = (value: unknown): string | null => {
  const raw = cellText(value).replace(/٫/g, ".");
  if (!raw) return null;
  if (!/^-?(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(raw)) return null;
  const dec = D(raw);
  return dec.isFinite() && dec.abs().lte("9999999999999.99")
    ? round2(dec).toFixed(2)
    : null;
};

const isValidTrackingCellValue = (value: unknown): boolean => {
  if (value == null || value === "") return true;
  if (typeof value === "string") return true;
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0;
  return false;
};

export function sumStatementDeclaredFees(
  rows: ReadonlyArray<{ verdict: StatementImportVerdict; declaredFee?: string | null }>,
): string | null {
  let hasAny = false;
  let sum = D(0);
  for (const row of rows) {
    if (row.verdict !== "READY" || row.declaredFee == null) continue;
    const fee = D(row.declaredFee);
    if (!fee.isFinite()) continue;
    hasAny = true;
    sum = sum.plus(fee.abs());
  }
  return hasAny ? round2(sum).toFixed(2) : null;
}

/** Tiered tracking identities (exact match wins Tier 1; leading-zero-stripped match wins Tier 2 when unambiguous), accepting safe numeric XLSX integer cells. */
export function previewStatementImport(
  sources: readonly StatementImportSource[],
  candidates: readonly CompanyStatementQueueCandidate[],
  partyId: number,
  selectedIds: ReadonlySet<number>,
) {
  const preview = sources.map((source, index) => {
    const rawId = cellText(source.consignmentId);
    const validTrackingType = isValidTrackingCellValue(source.externalTrackingRef);
    const tracking = validTrackingType ? cellText(source.externalTrackingRef) : "";
    const invoiceRef = normalizeDocRefCore(source.invoiceNumber);
    const orderRef = normalizeDocRefCore(source.orderNumber);
    const hasExplicitInvoiceOrOrder = Boolean(invoiceRef || orderRef);
    const rawAmount = cellText(source.collectedAmount).replace(/٫/g, ".");
    const rawFeeCell = source.deliveryFee ?? source.fee;
    const hasRawFee = cellText(rawFeeCell) !== "";
    const declaredFee = hasRawFee ? parseOptionalImportMoney(rawFeeCell) : null;
    const declaredNet = parseOptionalImportMoney(source.netAmount ?? source.net);
    const declaredStatus = cellText(source.status) || null;
    let verdict: StatementImportVerdict = "READY";
    const trackingResolution =
      !rawId && tracking
        ? matchTrackingCandidates(
            candidates,
            tracking,
            (c) => [c.externalTrackingRef, c.shipmentTrackingRef],
            {
              getGroupKey: (c) => c.shipmentLeaderConsignmentId ?? c.id,
              normalizeScanner: false,
            },
          )
        : null;
    const matches = rawId
      ? candidates.filter((c) => String(c.id) === rawId)
      : tracking
        ? (trackingResolution?.matches ?? [])
        : invoiceRef
          ? candidates.filter(
              (c) => normalizeDocRefCore(c.invoiceNumber) === invoiceRef,
            )
          : orderRef
            ? candidates.filter(
                (c) => normalizeDocRefCore(c.orderNumber) === orderRef,
              )
            : [];
    const matchedGroups = new Set(matches.map((row) => row.shipmentLeaderConsignmentId ?? row.id));
    const singleInvoiceMatch =
      (rawId || invoiceRef) && matches.length === 1 ? matches[0] : undefined;
    const candidate = singleInvoiceMatch ?? (matchedGroups.size === 1 ? matches[0] : undefined);
    // A carrier tracking reference identifies the physical shipment; an explicit internal ID or invoiceNumber identifies one invoice.
    const targetsSingleMember = Boolean(rawId || invoiceRef);
    const members = candidate
      ? (!targetsSingleMember && candidate.shipmentLeaderConsignmentId != null
          ? shipmentStatementCandidates(candidates, candidate.id)
          : [candidate])
      : [];
    const invoiceConflict =
      Boolean(invoiceRef && candidate && normalizeDocRefCore(candidate.invoiceNumber) !== invoiceRef);
    const orderConflict =
      Boolean(orderRef && candidate && normalizeDocRefCore(candidate.orderNumber) !== orderRef);
    if (
      cellText(source.partyId) &&
      cellText(source.partyId) !== String(partyId)
    )
      verdict = "WRONG_PARTY";
    else if (rawId && !validId(rawId)) verdict = "INVALID_ID";
    else if (!validTrackingType)
      verdict = "INVALID_REFERENCE";
    else if (
      !/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(rawAmount) ||
      D(rawAmount || "0").gt("9999999999999.99") ||
      (hasRawFee && declaredFee == null)
    )
      verdict = "INVALID_AMOUNT";
    else if (!singleInvoiceMatch && (matchedGroups.size > 1 || (hasExplicitInvoiceOrOrder && matches.length > 1)))
      verdict = "AMBIGUOUS";
    else if (!candidate) verdict = "UNMATCHED";
    else if (
      (rawId &&
        tracking &&
        ![candidate.externalTrackingRef, candidate.shipmentTrackingRef].some(
          (ref) =>
            ref != null &&
            trackingCoreKey(String(ref), { normalizeScanner: false }) ===
              trackingCoreKey(tracking, { normalizeScanner: false }),
        )) ||
      invoiceConflict ||
      orderConflict
    )
      verdict = "IDENTIFIER_CONFLICT";
    else if (members.some((member) => selectedIds.has(member.id))) verdict = "ALREADY_SELECTED";
    else if (D(rawAmount).gt(members.reduce((sum, member) => sum.plus(statementQueueRemaining(member)), D(0))))
      verdict = "EXCESS_AMOUNT";
    else if (!targetsSingleMember && D(rawAmount).lt(members.reduce((sum, member) => sum.plus(statementQueueRemaining(member)), D(0))))
      verdict = "SHORT_AMOUNT";
    let unallocated = verdict === "READY" ? D(rawAmount) : D(0);
    const allocations: Array<{ consignmentId: number; collectedAmount: string }> = verdict === "READY"
      ? [...members].sort((a, b) => a.id - b.id).map((member) => {
          const capacity = statementQueueRemaining(member);
          const amount = unallocated.lte(capacity) ? unallocated : capacity;
          unallocated = unallocated.minus(amount);
          return { consignmentId: member.id, collectedAmount: amount.toFixed(2) };
        })
      : [];
    return {
      rowNumber: index + 2,
      reference: rawId || tracking || cellText(source.invoiceNumber) || cellText(source.orderNumber),
      candidate,
      collectedAmount: verdict === "READY" ? D(rawAmount).toFixed(2) : null,
      sourceCollectedAmount: rawAmount,
      declaredFee,
      declaredNet,
      declaredStatus,
      allocations,
      memberIds: members.map((member) => member.id),
      verdict,
    };
  });
  const counts = new Map<number, number>();
  for (const row of preview)
    for (const id of row.memberIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  const validIds = new Set(preview.filter((row) => row.verdict === "READY").flatMap((row) => row.memberIds));
  selectedIds.forEach((id) => validIds.add(id));
  return preview.map(({ memberIds, ...row }) => {
    if (row.verdict === "READY" && memberIds.some((id) => (counts.get(id) ?? 0) > 1))
      return { ...row, verdict: "DUPLICATE" as const, collectedAmount: null, allocations: [] };
    if (row.verdict === "READY" && row.candidate && shipmentStatementCandidates(candidates, row.candidate.id).some((member) => !validIds.has(member.id)))
      return { ...row, verdict: "INCOMPLETE_SHIPMENT" as const, collectedAmount: null, allocations: [] };
    return row;
  });
}
