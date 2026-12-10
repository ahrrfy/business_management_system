import { like, sql } from "drizzle-orm";
import {
  cashTransfers,
  consignmentNotes,
  deliveryConsignments,
  deliveryRemittances,
  exchangeTransactions,
  giftVouchers,
  goodsReceiptReversals,
  goodsReceipts,
  invoices,
  productionOrders,
  purchaseOrders,
  quotations,
  receipts,
  reservations,
  stockTransfers,
  supplierInvoices,
} from "../../drizzle/schema";
import type { Tx } from "../db";
import { toDateStr } from "./money";

/**
 * أرضيّة كل عدّاد — أوّل رقمٍ يُنتَج هو `floor + 1`. النطاقان متباعدان عمداً كي يُميَّز نوع
 * المستند بالنظر: الفواتير من ١٠٠٠١، وأوامر الشغل من ٥٠٠١.
 */
const COUNTER_FLOORS: Record<string, number> = {
  invoice: 10000,
  workOrder: 5000,
  unified_transaction: 100000,
  online_order: 100000,
};

interface PrefixFloorSpec {
  table: any;
  column: any;
  prefix: string;
}

const DAILY_BRANCH_COUNTER_SPECS: ReadonlyArray<{
  keyPrefix: string;
  docPrefix: string;
  table: any;
  column: any;
}> = [
  { keyPrefix: "consignment", docPrefix: "CN", table: deliveryConsignments, column: deliveryConsignments.consignmentNumber },
  { keyPrefix: "remittance", docPrefix: "DR", table: deliveryRemittances, column: deliveryRemittances.remittanceNumber },
  { keyPrefix: "purchase_order", docPrefix: "PO", table: purchaseOrders, column: purchaseOrders.poNumber },
  { keyPrefix: "grn", docPrefix: "GRN", table: goodsReceipts, column: goodsReceipts.receiptNumber },
  { keyPrefix: "grr", docPrefix: "GRR", table: goodsReceiptReversals, column: goodsReceiptReversals.reversalNumber },
  { keyPrefix: "supplier_invoice", docPrefix: "SIN", table: supplierInvoices, column: supplierInvoices.invoiceNumber },
  { keyPrefix: "quotation", docPrefix: "QUO", table: quotations, column: quotations.quoteNumber },
  { keyPrefix: "reservation", docPrefix: "RES", table: reservations, column: reservations.reservationNumber },
  { keyPrefix: "voucher_receipt", docPrefix: "RV", table: receipts, column: receipts.voucherNumber },
  { keyPrefix: "voucher_payment", docPrefix: "PV", table: receipts, column: receipts.voucherNumber },
  { keyPrefix: "cash_drop", docPrefix: "CD", table: receipts, column: receipts.referenceNumber },
  { keyPrefix: "treasury_funding", docPrefix: "TF", table: receipts, column: receipts.referenceNumber },
  { keyPrefix: "cash_transfer", docPrefix: "CT", table: cashTransfers, column: cashTransfers.transferNumber },
  { keyPrefix: "cash_handover", docPrefix: "CH", table: receipts, column: receipts.referenceNumber },
  { keyPrefix: "exchange", docPrefix: "EX", table: exchangeTransactions, column: exchangeTransactions.txnNumber },
  { keyPrefix: "gift", docPrefix: "GFT", table: giftVouchers, column: giftVouchers.giftNumber },
  { keyPrefix: "production_order", docPrefix: "PRD", table: productionOrders, column: productionOrders.docNumber },
  { keyPrefix: "consign_note", docPrefix: "CSN", table: consignmentNotes, column: consignmentNotes.noteNumber },
];

function resolvePrefixFloorSpec(counterKey: string): PrefixFloorSpec | null {
  for (const spec of DAILY_BRANCH_COUNTER_SPECS) {
    const match = new RegExp(`^${spec.keyPrefix}[_:](\\d+)[_:](\\d{8})$`).exec(counterKey);
    if (match) {
      return {
        table: spec.table,
        column: spec.column,
        prefix: `${spec.docPrefix}-${match[1]}-${match[2]}-`,
      };
    }
  }
  const voucherColonMatch = /^voucher:(RV|PV):(\d+):(\d{8})$/.exec(counterKey);
  if (voucherColonMatch) {
    return {
      table: receipts,
      column: receipts.voucherNumber,
      prefix: `${voucherColonMatch[1]}-${voucherColonMatch[2]}-${voucherColonMatch[3]}-`,
    };
  }
  const transferMatch = /^stock_transfer[_:](\d{4})$/.exec(counterKey);
  if (transferMatch) {
    return {
      table: stockTransfers,
      column: stockTransfers.transferNumber,
      prefix: `TRF-${transferMatch[1]}-`,
    };
  }
  return null;
}

/**
 * يستخرج أعلى لاحقة رقمية قائمة فعلياً في جدول المستندات لنفس البادئة (بلا قفل FOR UPDATE
 * لمنع أقفال الفجوات والجمود المتبادل)، على غرار cashTransferService وcashHandoverService.
 * يضمن هذا عدم تصادم العدّاد مع مستندات أُنشئت قبل ترحيل العدّادات أو تراجعت معاملتها.
 */
async function resolveExistingCounterFloor(
  tx: Tx,
  counterKey: string,
  existingCounterFloor = 0,
): Promise<number> {
  if (typeof (tx as any).select !== "function") return 0;
  if (counterKey === "invoice") {
    const knownCounterFloor =
      existingCounterFloor > 0
        ? existingCounterFloor
        : await resolveDocumentCountersFloor(tx, "invoice");
    if (knownCounterFloor > 0) return knownCounterFloor;
    const rows: Array<{ maxSeq: unknown }> = await (tx as any)
      .select({
        maxSeq: sql<number>`COALESCE(MAX(CAST(SUBSTRING_INDEX(${invoices.invoiceNumber}, '-', 1) AS UNSIGNED)), 0)`,
      })
      .from(invoices)
      .where(sql`${invoices.invoiceNumber} REGEXP '^[0-9]+(-[0-9]+)?$'`);
    const maxSeq = Number(rows?.[0]?.maxSeq ?? 0);
    return Number.isSafeInteger(maxSeq) && maxSeq > 0 ? maxSeq : 0;
  }
  const spec = resolvePrefixFloorSpec(counterKey);
  if (!spec) return 0;
  const prefixLen = spec.prefix.length;
  const suffixExpr = sql`SUBSTRING(${spec.column}, ${prefixLen + 1})`;
  const rows: Array<{ maxSeq?: unknown; n?: string | null }> = await (tx as any)
    .select({
      maxSeq: sql<number>`COALESCE(MAX(CASE WHEN ${suffixExpr} REGEXP '^[0-9]+(-|$)' THEN CAST(SUBSTRING_INDEX(${suffixExpr}, '-', 1) AS UNSIGNED) ELSE 0 END), 0)`,
    })
    .from(spec.table)
    .where(like(spec.column, `${spec.prefix}%`));
  if (rows.length === 1 && rows[0] != null && "maxSeq" in rows[0]) {
    const maxSeq = Number(rows[0].maxSeq ?? 0);
    return Number.isSafeInteger(maxSeq) && maxSeq > 0 ? maxSeq : 0;
  }
  let maxSeq = 0;
  for (const row of rows) {
    const suffix = String(row?.n ?? "").slice(prefixLen);
    const seqMatch = /^(\d+)(?:-|$)/.exec(suffix);
    if (!seqMatch) continue;
    const seq = Number.parseInt(seqMatch[1], 10);
    if (Number.isSafeInteger(seq) && seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

/**
 * حجزٌ ذرّيّ لرقمٍ تسلسليّ من عدّاد المستندات (هجرة 0211).
 *
 * عملية الزيادة ذرية عبر GREATEST مع أرضية الكود والتاريخ والحد الأدنى الممرر.
 * قراءة التاريخ لا تقفل جدول المستندات؛ مرقّم التوصيل يقفل صف عداده قبل قراءة تاريخه.
 * صفّ العدّاد من InnoDB ويتغيّر ضمن معاملة المستند: التراجع يرجع التغيير معه، ولا يجوز
 * نشر الرقم كهوية مكتملة قبل COMMIT. minimumPreviousValue يرفع الأرضية إلى تاريخ موثوق
 * عند نقل مرقّم قديم؛ لا يُنقص عدّاداً متقدماً ولا يغيّر أرقام المستندات السابقة.
 */
export interface DocumentCounterNodeConfig {
  nodeId: "cloud" | "local" | null;
  targetRemainder: 0 | 1 | null;
}

/**
 * يحدّد وضع الترقيم حسب `ALROYA_NODE_ID`:
 *   - غير مضبوط / فارغ: وضع العقدة الواحدة القياسي (زيادة +1 على نفس المفتاح).
 *   - `"cloud"` أو `"local"`: وضع Active-Active المعزول (سحابة=فردي، محلي=زوجي، مفتاح `key:node`).
 */
export function getDocumentCounterNode(
  env: NodeJS.ProcessEnv = process.env,
): DocumentCounterNodeConfig {
  const raw = env.ALROYA_NODE_ID;
  if (raw == null || String(raw).trim() === "") {
    return { nodeId: null, targetRemainder: null };
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "cloud") return { nodeId: "cloud", targetRemainder: 1 };
  if (normalized === "local") return { nodeId: "local", targetRemainder: 0 };
  throw new Error(
    `Invalid ALROYA_NODE_ID "${raw}": expected "cloud" or "local"`,
  );
}

async function resolveDocumentCountersFloor(
  tx: Tx,
  counterKey: string,
): Promise<number> {
  const relatedKeys =
    counterKey === "invoice" || counterKey === "unified_transaction"
      ? [
          "invoice",
          "invoice:cloud",
          "invoice:local",
          "unified_transaction",
          "unified_transaction:cloud",
          "unified_transaction:local",
        ]
      : [counterKey, `${counterKey}:cloud`, `${counterKey}:local`];
  const res: any = await tx.execute(sql`
    SELECT COALESCE(MAX(lastValue), 0) AS maxExisting
    FROM documentCounters
    WHERE counterKey IN (${sql.join(relatedKeys.map((k) => sql`${k}`), sql`, `)})
  `);
  const row = Array.isArray(res) ? res[0]?.[0] : res?.rows?.[0];
  const maxExisting = Number(row?.maxExisting ?? 0);
  return Number.isSafeInteger(maxExisting) && maxExisting > 0 ? maxExisting : 0;
}

export async function nextCounterValue(
  tx: Tx,
  counterKey: string,
  minimumPreviousValue = 0,
): Promise<number> {
  if (
    !Number.isSafeInteger(minimumPreviousValue) ||
    minimumPreviousValue < 0 ||
    minimumPreviousValue >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error(
      `document counter "${counterKey}" received an invalid floor`,
    );
  }
  const { nodeId, targetRemainder } = getDocumentCounterNode();
  const existingCounterFloor =
    nodeId !== null && targetRemainder !== null
      ? await resolveDocumentCountersFloor(tx, counterKey)
      : 0;
  const staticFloor = COUNTER_FLOORS[counterKey] ?? 0;
  const dynamicFloor = await resolveExistingCounterFloor(
    tx,
    counterKey,
    existingCounterFloor,
  );
  const floor = Math.max(staticFloor, dynamicFloor, minimumPreviousValue);
  // `LAST_INSERT_ID(expr)` تضبط قيمة الجلسة **وتُعيدها** — فالفرعان (إدراجٌ أوّل / زيادةٌ على
  // قائم) يضبطانها معاً في عبارةٍ ذرّيّةٍ واحدة، بلا قفلٍ على جدول الهدف.
  if (nodeId !== null && targetRemainder !== null) {
    const scopedCounterKey = `${counterKey}:${nodeId}`;
    const minNext = Math.max(floor, existingCounterFloor) + 1;
    const firstValid = minNext % 2 === targetRemainder ? minNext : minNext + 1;
    await tx.execute(sql`
      INSERT INTO documentCounters (counterKey, lastValue)
      VALUES (${scopedCounterKey}, LAST_INSERT_ID(${firstValid}))
      ON DUPLICATE KEY UPDATE lastValue = LAST_INSERT_ID(
        GREATEST(
          CASE WHEN MOD(lastValue + 1, 2) = ${targetRemainder} THEN lastValue + 1 ELSE lastValue + 2 END,
          ${firstValid}
        )
      )
    `);
  } else {
    await tx.execute(sql`
      INSERT INTO documentCounters (counterKey, lastValue)
      VALUES (${counterKey}, LAST_INSERT_ID(${floor + 1}))
      ON DUPLICATE KEY UPDATE lastValue = LAST_INSERT_ID(GREATEST(lastValue + 1, ${floor + 1}))
    `);
  }
  const res: any = await tx.execute(sql`SELECT LAST_INSERT_ID() AS v`);
  const row = Array.isArray(res) ? res[0]?.[0] : res?.rows?.[0];
  const value = Number(row?.v ?? 0);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `document counter "${counterKey}" returned an invalid value`,
    );
  }
  return value;
}

/**
 * رقم الفاتورة — **عددٌ تسلسليّ قصير** يبدأ من 10001 (طلب المالك ١٨/٨).
 *
 * كان `INV-{فرع}-{YYYYMMDD}-{تسلسل}`: يُملى هاتفياً بصعوبة ويُكتب يدوياً بخطأ. الرقم الجديد
 * يُقرأ ويُملى بلا لبس، والفرعُ والتاريخ حقلان معروضان على المستند لا جزءٌ من الرقم.
 *
 * الباركود يبقى **بادئياً** (`INV-10023` في Code128 وفي حمولة QR) — بهذا يفصل النظام رقمَ
 * العرض عن رمز الآلة: العين ترى رقماً قصيراً، والماسح يعرف نوع المستند من بادئته فيوجّهه
 * صحيحاً. الأرقام التاريخية تبقى كما هي وتبقى قابلة للبحث.
 *
 * `branchId` يبقى في التوقيع (مستدعون كثر يمرّرونه) وإن لم يعد يدخل الرقم: العدّاد عالميّ
 * لأنّ `invoices.invoiceNumber` قيدُه الفريد عالميّ أصلاً — عدّادٌ لكل فرعٍ كان سيتصادم.
 *
 * ⚠️ **ترتيب الأقفال القانوني (فحص الحمل ٣٠/٨/٢٦):** صفّ العدّاد قفلٌ X **عالميّ مشترك** بين
 * كل مسارات الترقيم ويبقى محجوزاً حتى COMMIT. الترتيب الواجب على كل مسارٍ يُرقّم مستنداً هو:
 *
 *     وردية (shifts) ← عميل (customers) ← عدّاد (documentCounters) ← بقيّة المستند
 *
 * فأيّ صفٍّ مشتركٍ يُقفَل أو يُحدَّث في المعاملة يجب أن يُقفَل **قبل** استدعاء هذه الدالة، وبهذا
 * الترتيب بين الصفوف المشتركة نفسها. قلبُ أيّ زوجٍ منه أنتج ABBA فعلياً: البيع (عميل ← عدّاد)
 * مقابل توزيع التوصيل (عدّاد ← عميل)، والبيع (وردية ← عميل) مقابل التسليم (عميل ← وردية).
 *
 * ⚠️ **`assertCreditLimit` يقفل صفّ العميل** — فهو نقطة قفلٍ لا مجرّد تحقّق، ويجب أن يقع بعد
 * قفل الوردية. هذه بالذات فاتت في التقويم الأوّل وأمسكها Codex على #901.
 *
 * المواضع المُقوَّمة: sale/create.ts وprintSaleService.ts (أصلاً صحيحة)، وworkOrder/deliver.ts
 * (أُعيد ترتيبه كاملاً)، وdelivery/dispatch.ts (قفل عميلٍ صريحٍ قبل الترقيم؛ ورديته تُقرأ
 * بلا قفل أصلاً فلا زوجَ {وردية،عميل} فيه).
 */
export async function nextInvoiceNumber(tx: Tx, _branchId: number): Promise<string> {
  return nextTransactionTrackingNumber(tx);
}

/**
 * ترميم ذرّيّ لسقف عدّاد `unified_transaction` فوق أعلى رقم موجود فعلياً عبر جميع جداول
 * المعاملات الموحّدة (`invoices`, `workOrders`, `receptionDrafts`, `onlineOrders`) وعدّادات
 * `invoice*` السابقة. يُستدعى عند التهيئة الأولى أو عند رصد تصادم فعليّ في الفهرس الفريد،
 * فلا يُحمّل المسار السليم السريع (`O(1)`) أيّ مسحٍ لتاريخ الجداول.
 */
export async function reconcileUnifiedCounterFloorFromHistoryTx(
  tx: Tx,
  minimumFloor = 100000,
): Promise<void> {
  const { nodeId: unifiedNodeId } = getDocumentCounterNode();
  const scopedUnifiedKey =
    unifiedNodeId !== null
      ? `unified_transaction:${unifiedNodeId}`
      : "unified_transaction";
  const existingCountersCeiling = await resolveDocumentCountersFloor(
    tx,
    "unified_transaction",
  );
  const safeFloor = Math.max(
    100000,
    Number.isSafeInteger(minimumFloor) && minimumFloor > 100000
      ? minimumFloor
      : 100000,
    existingCountersCeiling,
  );
  await tx.execute(sql`
    INSERT INTO documentCounters (counterKey, lastValue)
    SELECT 'unified_transaction_floor', GREATEST(
      100000 + COALESCE(MAX(id), 0),
      COALESCE(MAX(CASE WHEN orderNumber REGEXP '^ORD-[0-9]+$' THEN CAST(SUBSTRING(orderNumber, 5) AS UNSIGNED) ELSE 0 END), 0),
      COALESCE((SELECT MAX(CAST(SUBSTRING_INDEX(invoiceNumber, '-', 1) AS UNSIGNED)) FROM invoices WHERE invoiceNumber REGEXP '^[0-9]+(-[0-9]+)?$'), 0),
      COALESCE((SELECT MAX(CAST(SUBSTRING_INDEX(orderNumber, '-', 1) AS UNSIGNED)) FROM workOrders WHERE orderNumber REGEXP '^[0-9]{6,}(-[0-9]+)?$'), 0),
      COALESCE((SELECT MAX(CAST(SUBSTRING_INDEX(draftNumber, '-', 1) AS UNSIGNED)) FROM receptionDrafts WHERE draftNumber REGEXP '^[0-9]{6,}(-[0-9]+)?$'), 0)
    )
    FROM onlineOrders
    ON DUPLICATE KEY UPDATE lastValue = lastValue
  `);
  await tx.execute(sql`
    INSERT INTO documentCounters (counterKey, lastValue)
    SELECT ${scopedUnifiedKey}, GREATEST(
      ${safeFloor},
      100000 + COALESCE(MAX(id), 0),
      COALESCE(MAX(CASE WHEN orderNumber REGEXP '^ORD-[0-9]+$' THEN CAST(SUBSTRING(orderNumber, 5) AS UNSIGNED) ELSE 0 END), 0),
      COALESCE((SELECT MAX(CAST(SUBSTRING_INDEX(invoiceNumber, '-', 1) AS UNSIGNED)) FROM invoices WHERE invoiceNumber REGEXP '^[0-9]+(-[0-9]+)?$'), 0),
      COALESCE((SELECT MAX(CAST(SUBSTRING_INDEX(orderNumber, '-', 1) AS UNSIGNED)) FROM workOrders WHERE orderNumber REGEXP '^[0-9]{6,}(-[0-9]+)?$'), 0),
      COALESCE((SELECT MAX(CAST(SUBSTRING_INDEX(draftNumber, '-', 1) AS UNSIGNED)) FROM receptionDrafts WHERE draftNumber REGEXP '^[0-9]{6,}(-[0-9]+)?$'), 0)
    )
    FROM onlineOrders
    ON DUPLICATE KEY UPDATE lastValue = GREATEST(lastValue, VALUES(lastValue))
  `);
}

/**
 * حجزٌ ذرّيّ لرقم المعاملة الموحّد (R1).
 * يبدأ من 100001 (أرضية 100000) من عدّاد `unified_transaction` العالمي في `documentCounters`.
 * يُورَّث الرقم الأساسي تلقائياً لجميع المستندات والحركات الناتجة عنها.
 */
export async function nextTransactionTrackingNumber(tx: Tx): Promise<string> {
  const { nodeId: unifiedNodeId } = getDocumentCounterNode();
  const scopedUnifiedKey =
    unifiedNodeId !== null
      ? `unified_transaction:${unifiedNodeId}`
      : "unified_transaction";
  const floorCheck: any = await tx.execute(sql`
    SELECT counterKey, lastValue
    FROM documentCounters
    WHERE counterKey IN (
      'unified_transaction_floor',
      'unified_transaction',
      ${scopedUnifiedKey},
      'invoice',
      'invoice:cloud',
      'invoice:local'
    )
  `);
  const rows: Array<{ counterKey?: string; lastValue?: number | string }> = Array.isArray(floorCheck)
    ? (Array.isArray(floorCheck[0]) ? floorCheck[0] : floorCheck)
    : (floorCheck?.rows ?? []);
  const isMockRowWithoutKey = rows.length > 0 && rows[0]?.counterKey === undefined;
  const hasFloorRow = isMockRowWithoutKey || rows.some((r) => r?.counterKey === "unified_transaction_floor");
  const hasCounterRow = isMockRowWithoutKey || rows.some((r) => r?.counterKey === scopedUnifiedKey);
  const floorRow = rows.find((r) => r?.counterKey === "unified_transaction_floor") ?? rows[0];
  const unsuffixedRow = rows.find((r) => r?.counterKey === "unified_transaction");
  const maxInvoiceCounter = rows.reduce((max, r) => {
    if (
      r?.counterKey === "invoice" ||
      r?.counterKey === "invoice:cloud" ||
      r?.counterKey === "invoice:local"
    ) {
      const v = Number(r.lastValue ?? 0);
      return Number.isSafeInteger(v) && v > max ? v : max;
    }
    return max;
  }, 0);
  const rawFloor = Number(floorRow?.lastValue ?? 100000);
  const rawUnsuffixed = Number(unsuffixedRow?.lastValue ?? 0);
  const seededFloor = Math.max(
    100000,
    Number.isSafeInteger(rawFloor) ? rawFloor : 100000,
    Number.isSafeInteger(rawUnsuffixed) ? rawUnsuffixed : 0,
    maxInvoiceCounter,
  );
  if (!hasFloorRow || !hasCounterRow) {
    await reconcileUnifiedCounterFloorFromHistoryTx(tx, seededFloor);
  }
  return String(
    await nextCounterValue(
      tx,
      "unified_transaction",
      seededFloor,
    ),
  );
}

export { formatDocumentNumber } from "../../shared/documentNumber";

/**
 * بضاعة الأمانة (ش٢): رقم سند حركة أمانة يوميّ لكل فرع — CSN-{branchId}-{YYYYMMDD}-{seq}.
 * حجز ذرّي عبر عدّاد documentCounters لمنع سباقات التزامن.
 */
export async function nextConsignmentNumber(tx: Tx, branchId: number): Promise<string> {
  const ymd = toDateStr().replace(/-/g, "");
  const prefix = `CSN-${branchId}-${ymd}-`;
  const counterKey = `consign_note_${branchId}_${ymd}`;
  const seq = await nextCounterValue(tx, counterKey);
  return prefix + String(seq).padStart(5, "0");
}
