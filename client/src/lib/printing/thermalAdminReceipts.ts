import { formatArabicMoneyWords } from "@shared/tafqit";
import { D, fmt, fmtQty, round2 } from "@/lib/money";
import { CO, type PrintWindowOptions } from "./brand";
import { printDoc, type PrintDoc, type PrintResult } from "./print";
import { printedItemSummary } from "./printedItemSummary";
import type { PrintItemBlock } from "./render";

function asciiBarcode(raw: string | number | null | undefined, prefix: string): string {
  const s = String(raw ?? "").trim();
  if (s && /^[\x20-\x7E]+$/.test(s)) return s;
  const digits = s.replace(/[^\x20-\x7E]/g, "");
  return digits ? `${prefix}-${digits}` : `${prefix}-0`;
}

/* -------------------------------------------------------------------------- */
/* 1. كشف حساب مصغّر 80مم (عميل / مورّد)                                       */
/* -------------------------------------------------------------------------- */
export interface MiniStatementThermalInput {
  partyKind: "CUSTOMER" | "SUPPLIER";
  partyName: string;
  partyPhone?: string | null;
  periodLabel: string;
  openingBalance: string | number;
  totalDebit: string | number;
  totalCredit: string | number;
  closingBalance: string | number;
  closingLabel?: string;
  movements?: Array<{
    date: string;
    label: string;
    amount: string | number;
    runningBalance?: string | number;
  }>;
  maxRows?: number;
}

export function buildMiniStatementThermalDoc(input: MiniStatementThermalInput): PrintDoc {
  const title =
    input.partyKind === "CUSTOMER"
      ? "ملخص كشف حساب عميل"
      : "ملخص كشف حساب مورّد";
  const maxRows = input.maxRows ?? 12;
  const allMovs = input.movements ?? [];
  const shown = allMovs.slice(-maxRows);
  const rows = shown.map((m) => [
    `${m.date} · ${m.label}`,
    fmt(m.amount),
  ]);
  const closingStr = round2(D(input.closingBalance)).toFixed(2);
  return {
    kind: "opening",
    title,
    subtitle: input.periodLabel,
    meta: [
      `${input.partyKind === "CUSTOMER" ? "العميل" : "المورّد"}: ${input.partyName}`,
      ...(input.partyPhone ? [`الهاتف: ${input.partyPhone}`] : []),
      ...(allMovs.length > shown.length
        ? [`عرض آخر ${shown.length} حركة من أصل ${allMovs.length}`]
        : []),
    ],
    ...(rows.length > 0 ? { columns: ["التاريخ والبيان", "المبلغ"], rows } : {}),
    totals: [
      { label: "الرصيد الافتتاحي", value: `${fmt(input.openingBalance)} د.ع` },
      { label: "إجمالي المدين", value: `${fmt(input.totalDebit)} د.ع` },
      { label: "إجمالي الدائن", value: `${fmt(input.totalCredit)} د.ع` },
      {
        label: input.closingLabel ?? "الرصيد الختامي",
        value: `${fmt(closingStr)} د.ع`,
        emphasize: true,
      },
      ...(D(closingStr).abs().gt(0)
        ? [{ label: "تفقيط الرصيد", value: formatArabicMoneyWords(D(closingStr).abs().toFixed(2)) }]
        : []),
    ],
    footer: `كشف مصغّر للمراجعة — ${CO.short}`,
  };
}

export async function printMiniStatementThermal(
  input: MiniStatementThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildMiniStatementThermalDoc(input), options);
}

/* -------------------------------------------------------------------------- */
/* 2. عرض سعر 80مم (Quotation)                                                 */
/* -------------------------------------------------------------------------- */
export interface QuotationThermalInput {
  quotationNumber: string;
  date: string;
  validUntil?: string | null;
  statusLabel?: string | null;
  customerName: string;
  customerPhone?: string | null;
  branchName?: string | null;
  notes?: string | null;
  items: Array<{
    name: string;
    quantity: string | number;
    unitPrice: string | number;
    total: string | number;
  }>;
  subtotal: string | number;
  discount?: string | number | null;
  tax?: string | number | null;
  total: string | number;
}

export function buildQuotationThermalDoc(input: QuotationThermalInput): PrintDoc {
  const itemBlocks: PrintItemBlock[] = input.items.map((it) => ({
    name: it.name,
    quantityPrice: `${fmtQty(it.quantity)} × ${fmt(it.unitPrice)} د.ع`,
    total: `${fmt(it.total)} د.ع`,
  }));
  const totalFixed = round2(D(input.total)).toFixed(2);
  return {
    kind: "receipt",
    title: "عرض سعر",
    subtitle: input.quotationNumber,
    meta: [
      `التاريخ: ${input.date}`,
      ...(input.validUntil ? [`صالح حتى: ${input.validUntil}`] : []),
      ...(input.statusLabel ? [`الحالة: ${input.statusLabel}`] : []),
      `العميل: ${input.customerName}`,
      ...(input.customerPhone ? [`الهاتف: ${input.customerPhone}`] : []),
      ...(input.branchName ? [`الفرع: ${input.branchName}`] : []),
      ...(input.items.length ? [`ملخّص الأصناف: ${printedItemSummary(input.items)}`] : []),
      ...(input.notes ? [`ملاحظات: ${input.notes}`] : []),
    ],
    columns: ["الصنف", "الإجمالي"],
    itemBlocks,
    totals: [
      { label: "المجموع الفرعي", value: `${fmt(input.subtotal)} د.ع` },
      ...(input.discount != null && D(input.discount).gt(0)
        ? [{ label: "الخصم", value: `−${fmt(input.discount)} د.ع` }]
        : []),
      ...(input.tax != null && D(input.tax).gt(0)
        ? [{ label: "الضريبة", value: `${fmt(input.tax)} د.ع` }]
        : []),
      { label: "الإجمالي التقديري", value: `${fmt(totalFixed)} د.ع`, emphasize: true },
      { label: "تفقيط المبلغ", value: formatArabicMoneyWords(totalFixed) },
    ],
    barcodeSet: {
      qrPayload: "",
      barcode128: asciiBarcode(input.quotationNumber, "QT"),
      displayLabel: `عرض سعر: ${input.quotationNumber}`,
    },
    footer: "عرض سعر غير ملزم محاسبياً إلا بعد التحويل لفاتورة رسمية",
  };
}

export async function printQuotationThermal(
  input: QuotationThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildQuotationThermalDoc(input), options);
}

/* -------------------------------------------------------------------------- */
/* 3. أمر شراء / استلام مشتريات 80مم (Purchase Order)                          */
/* -------------------------------------------------------------------------- */
export interface PurchaseOrderThermalInput {
  orderNumber: string;
  date: string;
  statusLabel: string;
  supplierName: string;
  supplierPhone?: string | null;
  branchName?: string | null;
  currency?: string | null;
  agreedCurrency?: string | null;
  exchangeRate?: string | number | null;
  usdTotal?: string | number | null;
  usdSubtotal?: string | number | null;
  usdDiscount?: string | number | null;
  usdPaidAmount?: string | number | null;
  usdRemainingAmount?: string | number | null;
  hideFinancials?: boolean;
  notes?: string | null;
  items: Array<{
    name: string;
    unitName?: string | null;
    quantity: string | number;
    unitCost?: string | number | null;
    total?: string | number | null;
    usdUnitPrice?: string | number | null;
    usdTotal?: string | number | null;
  }>;
  subtotal?: string | number | null;
  discount?: string | number | null;
  total: string | number | null;
  paidAmount?: string | number | null;
  remainingAmount?: string | number | null;
}

export function buildPurchaseOrderThermalDoc(input: PurchaseOrderThermalInput): PrintDoc {
  const hideFinancials = input.hideFinancials === true || input.total == null;
  const effectiveCurrency = input.agreedCurrency ?? input.currency ?? "IQD";
  const isUsd = !hideFinancials && effectiveCurrency === "USD";
  const useUsdLines =
    isUsd &&
    input.usdTotal != null &&
    (input.items.length === 0 ||
      input.items.every((it) => it.usdUnitPrice != null || it.usdTotal != null));

  const fmtMoney = (val: string | number) =>
    useUsdLines ? `$${fmt(round2(D(val)).toFixed(2))}` : `${fmt(val)} د.ع`;

  const meta = [
    `التاريخ: ${input.date}`,
    `الحالة: ${input.statusLabel}`,
    `المورّد: ${input.supplierName}`,
    ...(input.supplierPhone ? [`هاتف المورّد: ${input.supplierPhone}`] : []),
    ...(input.branchName ? [`الفرع: ${input.branchName}`] : []),
    ...(!hideFinancials && isUsd && input.usdTotal != null
      ? [
          `القيمة بالدولار: $${fmt(input.usdTotal)}${input.exchangeRate ? ` (سعر ${fmt(input.exchangeRate)})` : ""}`,
        ]
      : []),
    ...(input.items.length ? [`ملخّص الأصناف: ${printedItemSummary(input.items)}`] : []),
    ...(input.notes ? [`ملاحظات: ${input.notes}`] : []),
  ];

  if (hideFinancials) {
    return {
      kind: "opening",
      title: "إيصال أمر شراء / استلام",
      subtitle: input.orderNumber,
      meta,
      columns: ["الصنف", "الوحدة", "الكمية"],
      rows: input.items.map((it) => [
        it.name,
        it.unitName ?? "—",
        fmtQty(it.quantity),
      ]),
      barcodeSet: {
        qrPayload: "",
        barcode128: asciiBarcode(input.orderNumber, "PO"),
        displayLabel: `أمر شراء: ${input.orderNumber}`,
      },
      footer: "توقيع أمين المخزن والمستلم: ____________________",
    };
  }

  const itemBlocks: PrintItemBlock[] = input.items.map((it) => {
    if (useUsdLines) {
      const unitUsd =
        it.usdUnitPrice != null
          ? it.usdUnitPrice
          : D(it.quantity).gt(0)
            ? D(it.usdTotal ?? 0).div(D(it.quantity)).toFixed(2)
            : "0";
      const lineUsd =
        it.usdTotal != null
          ? it.usdTotal
          : round2(D(unitUsd).times(D(it.quantity))).toFixed(2);
      return {
        name: it.name,
        quantityPrice: `${fmtQty(it.quantity)} × $${fmt(unitUsd)}`,
        total: `$${fmt(lineUsd)}`,
      };
    }
    return {
      name: it.name,
      quantityPrice: `${fmtQty(it.quantity)} × ${fmt(it.unitCost ?? 0)} د.ع`,
      total: `${fmt(it.total ?? 0)} د.ع`,
    };
  });

  const computedUsdSubtotal = useUsdLines
    ? input.usdSubtotal ??
      (input.items.length > 0
        ? round2(
            input.items.reduce(
              (acc, it) =>
                acc.plus(
                  it.usdTotal != null
                    ? D(it.usdTotal)
                    : D(it.usdUnitPrice ?? 0).times(D(it.quantity)),
                ),
              D(0),
            ),
          ).toFixed(2)
        : null)
    : null;

  const effectiveSubtotal = useUsdLines ? computedUsdSubtotal : input.subtotal;
  const effectiveDiscount = useUsdLines ? input.usdDiscount : input.discount;
  const effectiveTotalFixed = round2(
    D(useUsdLines ? (input.usdTotal ?? 0) : (input.total ?? 0)),
  ).toFixed(2);
  const rawEffectiveTax =
    effectiveSubtotal != null
      ? round2(
          D(effectiveTotalFixed)
            .minus(D(effectiveSubtotal))
            .plus(D(effectiveDiscount ?? 0)),
        )
      : D(0);
  const effectiveTax = rawEffectiveTax.gt(0) ? rawEffectiveTax : D(0);
  const effectivePaid = useUsdLines ? input.usdPaidAmount : input.paidAmount;
  const effectiveRemaining = useUsdLines ? input.usdRemainingAmount : input.remainingAmount;
  const iqdTotalForTafqeet =
    input.total != null && (!useUsdLines || (input.exchangeRate != null && D(input.exchangeRate).gt(0)))
      ? round2(D(input.total)).toFixed(2)
      : null;

  return {
    kind: "receipt",
    title: "إيصال أمر شراء / استلام",
    subtitle: input.orderNumber,
    meta,
    columns: ["الصنف", "الإجمالي"],
    itemBlocks,
    totals: [
      ...(effectiveSubtotal != null
        ? [{ label: "المجموع الفرعي", value: fmtMoney(effectiveSubtotal) }]
        : []),
      ...(effectiveDiscount != null && D(effectiveDiscount).gt(0)
        ? [{ label: "الخصم", value: `−${fmtMoney(effectiveDiscount)}` }]
        : []),
      ...(effectiveTax.gt(0)
        ? [{ label: "الضريبة", value: fmtMoney(effectiveTax.toFixed(2)) }]
        : []),
      { label: "إجمالي الأمر", value: fmtMoney(effectiveTotalFixed), emphasize: true },
      ...(effectivePaid != null ? [{ label: "المدفوع", value: fmtMoney(effectivePaid) }] : []),
      ...(effectiveRemaining != null
        ? [{ label: "المتبقي بذمتنا", value: fmtMoney(effectiveRemaining) }]
        : []),
      ...(iqdTotalForTafqeet != null
        ? [
            {
              label: useUsdLines ? "تفقيط المعادل بالدينار" : "تفقيط الإجمالي",
              value: formatArabicMoneyWords(iqdTotalForTafqeet),
            },
          ]
        : []),
    ],
    barcodeSet: {
      qrPayload: "",
      barcode128: asciiBarcode(input.orderNumber, "PO"),
      displayLabel: `أمر شراء: ${input.orderNumber}`,
    },
    footer: "توقيع أمين المخزن والمستلم: ____________________",
  };
}

export async function printPurchaseOrderThermal(
  input: PurchaseOrderThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildPurchaseOrderThermalDoc(input), options);
}

/* -------------------------------------------------------------------------- */
/* 4. تذكرة أمر تصنيع / ورشة 80مم (Production Ticket)                          */
/* -------------------------------------------------------------------------- */
export interface ProductionTicketThermalInput {
  orderNumber: string;
  date: string;
  statusLabel: string;
  branchName?: string | null;
  outputs: Array<{ name: string; quantity: string | number; unitCost?: string | number | null }>;
  materials: Array<{ name: string; quantity: string | number; totalCost?: string | number | null }>;
  totalMaterialCost?: string | number | null;
  extraCosts?: string | number | null;
  grandTotalCost?: string | number | null;
  /** افتراضياً true لتذاكر الورشة حتى لا تتسرّب كلف التصنيع إلى عمّال التشغيل. */
  hideFinancials?: boolean;
  notes?: string | null;
}

export function buildProductionTicketThermalDoc(input: ProductionTicketThermalInput): PrintDoc {
  const hideFinancials = input.hideFinancials !== false;
  const rows: string[][] = [
    ...input.outputs.map((o) => [`[منتج] ${o.name}`, fmtQty(o.quantity)]),
    ...input.materials.map((m) => [`[مادة] ${m.name}`, fmtQty(m.quantity)]),
  ];
  const totals: { label: string; value: string; emphasize?: boolean }[] = [];
  if (!hideFinancials) {
    if (input.totalMaterialCost != null) {
      totals.push({ label: "تكلفة المواد", value: `${fmt(input.totalMaterialCost)} د.ع` });
    }
    if (input.extraCosts != null && D(input.extraCosts).gt(0)) {
      totals.push({ label: "تكاليف إضافية", value: `${fmt(input.extraCosts)} د.ع` });
    }
    if (input.grandTotalCost != null) {
      totals.push({
        label: "إجمالي تكلفة التشغيل",
        value: `${fmt(input.grandTotalCost)} د.ع`,
        emphasize: true,
      });
    }
  }
  return {
    kind: "opening",
    title: "تذكرة تشغيل وتصنيع",
    subtitle: input.orderNumber,
    meta: [
      `التاريخ: ${input.date}`,
      `الحالة: ${input.statusLabel}`,
      ...(input.branchName ? [`الفرع: ${input.branchName}`] : []),
      ...(input.notes ? [`ملاحظات: ${input.notes}`] : []),
    ],
    columns: ["البند (منتج / مادة خام)", "الكمية"],
    rows,
    ...(totals.length ? { totals } : {}),
    barcodeSet: {
      qrPayload: "",
      barcode128: asciiBarcode(input.orderNumber, "PRD"),
      displayLabel: `أمر تصنيع: ${input.orderNumber}`,
    },
    footer: "توقيع مشرف الإنتاج / الورشة: ____________________",
  };
}

export async function printProductionTicketThermal(
  input: ProductionTicketThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildProductionTicketThermalDoc(input), options);
}

/* -------------------------------------------------------------------------- */
/* 5. إيصال تحويل خزينة / تسليم عهدة نقدية 80مم (Treasury Transfer / Custody)   */
/* -------------------------------------------------------------------------- */
export interface TreasuryTransferThermalInput {
  reference: string;
  title?: string;
  date: string;
  statusLabel: string;
  fromLabel: string;
  toLabel: string;
  amount: string | number;
  currency?: string;
  senderName?: string | null;
  receiverName?: string | null;
  notes?: string | null;
}

export function buildTreasuryTransferThermalDoc(input: TreasuryTransferThermalInput): PrintDoc {
  const cur = input.currency || "د.ع";
  const amtFixed = round2(D(input.amount)).toFixed(2);
  return {
    kind: "opening",
    title: input.title ?? "إيصال تحويل خزينة / عهدة نقدية",
    subtitle: input.reference,
    meta: [
      `التاريخ: ${input.date}`,
      `الحالة: ${input.statusLabel}`,
      `من: ${input.fromLabel}`,
      `إلى: ${input.toLabel}`,
      ...(input.senderName ? [`المُسلِّم: ${input.senderName}`] : []),
      ...(input.receiverName ? [`المُستلِم: ${input.receiverName}`] : []),
      ...(input.notes ? [`الملاحظات: ${input.notes}`] : []),
    ],
    totals: [
      { label: `المبلغ (${cur})`, value: `${fmt(amtFixed)} ${cur}`, emphasize: true },
      ...(cur === "د.ع" || cur === "IQD"
        ? [{ label: "تفقيط المبلغ", value: formatArabicMoneyWords(amtFixed) }]
        : []),
    ],
    barcodeSet: {
      qrPayload: "",
      barcode128: asciiBarcode(input.reference, "TRTR"),
      displayLabel: `تحويل خزينة: ${input.reference}`,
    },
    footer: "توقيع المُسلِّم: _______________\nتوقيع المُستلِم: _______________",
  };
}

export async function printTreasuryTransferThermal(
  input: TreasuryTransferThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildTreasuryTransferThermalDoc(input), options);
}

/* -------------------------------------------------------------------------- */
/* 6. ملخص إغلاق اليوم / تقرير الخزينة الحراري 80مم (Z-Summary)                */
/* -------------------------------------------------------------------------- */
export interface DayCloseThermalInput {
  title?: string;
  periodLabel: string;
  branchLabel: string;
  openingBalance?: string | number | null;
  closingBalance?: string | number | null;
  totalIn: string | number;
  totalOut: string | number;
  net: string | number;
  methods?: Array<{ label: string; in: string | number; out: string | number; net: string | number }>;
  shiftsCount?: number;
  totalCounted?: string | number | null;
  totalVariance?: string | number | null;
  extraTotals?: Array<{ label: string; value: string; emphasize?: boolean }>;
  printedBy?: string | null;
}

export function buildDayCloseThermalDoc(input: DayCloseThermalInput): PrintDoc {
  const rows = (input.methods ?? []).map((m) => [
    m.label,
    fmt(m.in),
    fmt(m.net),
  ]);
  const totals: Array<{ label: string; value: string; emphasize?: boolean }> = [
    ...(input.openingBalance != null
      ? [{ label: "الرصيد الافتتاحي", value: `${fmt(input.openingBalance)} د.ع` }]
      : []),
    { label: "إجمالي المقبوضات", value: `${fmt(input.totalIn)} د.ع` },
    { label: "إجمالي المدفوعات", value: `${fmt(input.totalOut)} د.ع` },
    { label: "صافي الحركة", value: `${fmt(input.net)} د.ع`, emphasize: input.closingBalance == null },
    ...(input.closingBalance != null
      ? [{ label: "الرصيد الختامي", value: `${fmt(input.closingBalance)} د.ع`, emphasize: true }]
      : []),
    ...(input.totalCounted != null
      ? [{ label: "النقد المعدود (الورديات)", value: `${fmt(input.totalCounted)} د.ع` }]
      : []),
    ...(input.totalVariance != null
      ? [{ label: "فروقات الورديات", value: `${fmt(input.totalVariance)} د.ع` }]
      : []),
    ...(input.extraTotals ?? []),
  ];
  return {
    kind: "zreport",
    title: input.title ?? "ملخص إغلاق اليوم / الخزينة",
    subtitle: input.periodLabel,
    meta: [
      `الفرع: ${input.branchLabel}`,
      ...(input.shiftsCount != null ? [`عدد الورديات: ${input.shiftsCount}`] : []),
      ...(input.printedBy ? [`أُعدّ بواسطة: ${input.printedBy}`] : []),
    ],
    ...(rows.length ? { columns: ["الوسيلة", "قبض", "الصافي"], rows } : {}),
    totals,
    footer: "توقيع أمين الصندوق / المدير: ____________________",
  };
}

export async function printDayCloseThermal(
  input: DayCloseThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildDayCloseThermalDoc(input), options);
}

/* -------------------------------------------------------------------------- */
/* 7. إيصال مناقلة مخزنية 80مم (Warehouse Stock Transfer)                      */
/* -------------------------------------------------------------------------- */
export interface StockTransferThermalInput {
  transferNumber: string;
  date: string;
  statusLabel: string;
  fromBranch: string;
  toBranch: string;
  actorName?: string | null;
  notes?: string | null;
  items: Array<{ name: string; quantity: string | number; unitName?: string | null }>;
}

export function buildStockTransferThermalDoc(input: StockTransferThermalInput): PrintDoc {
  const rows = input.items.map((it) => [
    it.unitName ? `${it.name} (${it.unitName})` : it.name,
    fmtQty(it.quantity),
  ]);
  return {
    kind: "opening",
    title: "سند مناقلة مخزنية",
    subtitle: input.transferNumber,
    meta: [
      `التاريخ: ${input.date}`,
      `الحالة: ${input.statusLabel}`,
      `من فرع: ${input.fromBranch}`,
      `إلى فرع: ${input.toBranch}`,
      ...(input.actorName ? [`المنفّذ: ${input.actorName}`] : []),
      ...(input.items.length ? [`ملخّص الأصناف: ${printedItemSummary(input.items)}`] : []),
      ...(input.notes ? [`ملاحظات: ${input.notes}`] : []),
    ],
    columns: ["الصنف", "الكمية"],
    rows,
    totals: [
      { label: "عدد الأصناف", value: String(input.items.length), emphasize: true },
    ],
    barcodeSet: {
      qrPayload: "",
      barcode128: asciiBarcode(input.transferNumber, "XFER"),
      displayLabel: `مناقلة مخزنية: ${input.transferNumber}`,
    },
    footer: "توقيع المُرسِل: _______________\nتوقيع المُستلِم: _______________",
  };
}

export async function printStockTransferThermal(
  input: StockTransferThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildStockTransferThermalDoc(input), options);
}

/* -------------------------------------------------------------------------- */
/* 8. إيصال استلام/إرجاع عهدة أصل أو موظف 80مم (Custody Handover)              */
/* -------------------------------------------------------------------------- */
export interface CustodyHandoverThermalInput {
  reference: string;
  actionLabel?: string;
  employeeName: string;
  branchName?: string | null;
  date: string;
  items: Array<{
    name: string;
    code?: string | null;
    serial?: string | null;
    condition?: string | null;
    value?: string | number | null;
  }>;
  notes?: string | null;
}

export function buildCustodyHandoverThermalDoc(input: CustodyHandoverThermalInput): PrintDoc {
  const rows = input.items.map((it) => [
    [it.name, it.code ? `(${it.code})` : "", it.serial ? `رقم تسلسلي: ${it.serial}` : ""]
      .filter(Boolean)
      .join(" "),
    it.condition ?? (it.value != null ? `${fmt(it.value)} د.ع` : "جيدة"),
  ]);
  return {
    kind: "opening",
    title: input.actionLabel ?? "إيصال تسليم / إقرار عهدة",
    subtitle: input.reference,
    meta: [
      `الموظف المستلم: ${input.employeeName}`,
      `التاريخ: ${input.date}`,
      ...(input.branchName ? [`الفرع: ${input.branchName}`] : []),
      ...(input.notes ? [`ملاحظات: ${input.notes}`] : []),
    ],
    columns: ["الأصل / العهدة", "الحالة / القيمة"],
    rows,
    totals: [
      { label: "إجمالي العُهد", value: `${input.items.length} عهدة`, emphasize: true },
    ],
    barcodeSet: {
      qrPayload: "",
      barcode128: asciiBarcode(input.reference, "CUST"),
      displayLabel: `عهدة: ${input.reference}`,
    },
    footer: "أقرّ باستلام العهدة المبيّنة أعلاه بحالة سليمة وأتحمّل مسؤولية حفظها.\nتوقيع الموظف: ____________________",
  };
}

export async function printCustodyHandoverThermal(
  input: CustodyHandoverThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildCustodyHandoverThermalDoc(input), options);
}

/* -------------------------------------------------------------------------- */
/* 9. إيصال أمانات / تسوية بضاعة برسم البيع 80مم (Consignment)                 */
/* -------------------------------------------------------------------------- */
export interface ConsignmentThermalInput {
  kind: "NOTE" | "SETTLEMENT";
  number: string;
  date: string;
  statusLabel: string;
  supplierName: string;
  branchName?: string | null;
  items?: Array<{ name: string; quantity: string | number; total?: string | number | null }>;
  totalAmount?: string | number | null;
  notes?: string | null;
}

export function buildConsignmentThermalDoc(input: ConsignmentThermalInput): PrintDoc {
  const title =
    input.kind === "NOTE"
      ? "إيصال استلام بضاعة برسم البيع"
      : "إيصال تسوية بضاعة برسم البيع";
  const rows = (input.items ?? []).map((it) => [
    it.name,
    it.total != null ? `${fmtQty(it.quantity)} · ${fmt(it.total)}` : fmtQty(it.quantity),
  ]);
  const totalFixed = input.totalAmount != null ? round2(D(input.totalAmount)).toFixed(2) : null;
  return {
    kind: "opening",
    title,
    subtitle: input.number,
    meta: [
      `التاريخ: ${input.date}`,
      `الحالة: ${input.statusLabel}`,
      `المورّد / الشريك: ${input.supplierName}`,
      ...(input.branchName ? [`الفرع: ${input.branchName}`] : []),
      ...(input.notes ? [`ملاحظات: ${input.notes}`] : []),
    ],
    ...(rows.length ? { columns: ["البند", "الكمية / القيمة"], rows } : {}),
    ...(totalFixed != null
      ? {
          totals: [
            { label: "الإجمالي", value: `${fmt(totalFixed)} د.ع`, emphasize: true },
            ...(D(totalFixed).gt(0)
              ? [{ label: "تفقيط المبلغ", value: formatArabicMoneyWords(totalFixed) }]
              : []),
          ],
        }
      : {}),
    barcodeSet: {
      qrPayload: "",
      barcode128: asciiBarcode(input.number, "CONS"),
      displayLabel: `${title}: ${input.number}`,
    },
    footer: "توقيع المسلّم / المستلم: ____________________",
  };
}

export async function printConsignmentThermal(
  input: ConsignmentThermalInput,
  options?: PrintWindowOptions,
): Promise<PrintResult> {
  return printDoc(buildConsignmentThermalDoc(input), options);
}
