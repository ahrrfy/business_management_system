// سقوف استرداد مرتجع البيع — **مصدر الحقيقة الوحيد** المشترك بين مسار القراءة
// (`returns.getInvoice` ⇒ ما تعرضه الشاشة) ومسار الكتابة (`returnSaleInTx` ⇒ ما يقبله الخادم).
//
// لماذا وُحِّد (بلاغ المالك ١٧/٨/٢٦): كانت الشاشة تحسب السقوف بنفسها بمنطقٍ مقارِب
// (`Returns.tsx` كان يجمع `paidByMethod` وحده) بينما الخادم يحسبها بمنطقٍ أوسع (حصص العرابين
// + تحصيل المندوب + استبعاد أمانة أجرة التوصيل + طيّ رصيد زين). فكانت الشاشة **تسمح ببناء طلبٍ
// مرفوضٍ حتماً**: يملأ الموظف الكميات والمبلغ ثم يرفضه الخادم برسالة سقفٍ لا يفهمها. المرتجع
// عمليةٌ يوميّةٌ متكرّرة (مزاج الزبائن متقلّب — نصّ المالك)، فوجب أن تكون «غير قابلة للخطأ
// بالبناء»: لا تُعرَض طريقةٌ سيُرفَض بها الاسترداد أصلاً.
//
// ⭐ قرار المالك (١٧/٨/٢٦) — **رافدا القبض كثيرةٌ ورافدا الردّ اثنان: نقدٌ أو بطاقة**:
//   «ممكن العميل دافع بطاقة وممكن نقد وممكن تحويل وممكن رصيد زين، فيتم الردّ إليه نقداً أو
//   عن طريق البطاقة فقط». قبل هذا كان سقف كلّ طريقةٍ محصوراً برافد قبضها ⇒ فاتورةُ بطاقةٍ
//   لزبونٍ عابر **بلا أيّ مسار استرداد بنيوياً** (سقف النقد صفر، وغير النقد يتطلّب عميلاً
//   مسجَّلاً ثمّ سند صرفٍ معلَّقاً باعتماد المالك فيغادر الزبون بلا مال) — علّة
//   INV-1-20260816-00118. مطابقٌ للمبدأ المالي الحاكم: «مالٌ محتجَز يلزمه مسار خروجٍ ممكنٌ دائماً».
//
// 🔒 الثابت المحروس الذي يمنع التسريب: **الوعاء (pool) هو السقف الحاكم لكلا الرافدين**.
//   pool = Σ(المقبوض بكل الطرق) − Σ(المسترَدّ بكل الطرق)، مقصوصاً عند الصفر
//   سقف النقد = سقف البطاقة = pool
//   ⇒ Σ(المسترَدّ) ≤ Σ(المقبوض) حتماً مهما تعدّدت المرتجعات الجزئية: كلّ استردادٍ يُنقص
//   الوعاء نفسه، فلا يمكن استرداد ١٠٠ نقداً ثمّ ١٠٠ بطاقةً على فاتورةٍ قبضت ١٠٠.
//   (الطرق الأخرى — تحويل/صك/محفظة — تبقى **رافدَ قبضٍ لا رافدَ ردّ**: سقفها محصورٌ برافدها
//    وبالوعاء معاً، ولا تُعرَض في الشاشة أصلاً. إبقاؤها محسوبةً يحفظ توافق المسارات القديمة.)
//
// السقف النهائي لكل طريقة يُقصّ إضافةً بقيمة المرتجع الجاري (`returnedTotal`) في نقطة الاستدعاء.
import Decimal from "decimal.js";
import { sql, type SQL } from "drizzle-orm";
import { receipts } from "../../../drizzle/schema";
import {
  fulfillmentChargePayments,
  fulfillmentCharges,
} from "../../../drizzle/fulfillmentSchema";
import { digitalIntentSettlements } from "../../../drizzle/digitalSettlementSchema";
import { customerReceiptAllocationRowsSql, loadCustomerReceiptAllocationRows } from "../customerReceiptProjection";
import { money } from "../money";
import { effectiveDeliveryLedgerEntrySql } from "../delivery/legacyLedger";

/** طرق الاسترداد التي يقبلها عقد الخادم (TELECOM ليست طريقة **ردٍّ** — تُطوى في النقد). */
export const REFUND_METHODS = ["CASH", "CARD", "CHECK", "TRANSFER", "WALLET"] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

/**
 * رافدا الردّ **المعروضان** (قرار المالك ١٧/٨/٢٦): نقدٌ أو بطاقة لا غير.
 * الباقي يبقى مقبولاً في العقد للمسارات القديمة/الآلية لكنّه لا يُعرَض للموظف — «لا تُفتَح
 * طريقةٌ في شاشة قبل التحقّق أنّ عقد الخادم يقبل حمولتها»، وهنا العكس: لا تُعرَض طريقةٌ
 * لا يريدها العمل ولو قبِلها العقد. راجع ذاكرة [[inbound-payment-policy-2026-08-16]].
 */
export const SURFACED_REFUND_METHODS = ["CASH", "CARD"] as const satisfies readonly RefundMethod[];

/** هل يستوعب هذا الرافد الوعاء كلّه (رافد ردٍّ) أم يقتصر على ما قُبض به (رافد قبضٍ فقط)؟ */
export function isSurfacedRefundMethod(m: RefundMethod): boolean {
  return (SURFACED_REFUND_METHODS as readonly string[]).includes(m);
}

/** رافد القبض كما يُخزَّن — TELECOM (رصيد زين) رافدُ قبضٍ لا رافدَ ردّ. */
type InboundRail = RefundMethod | "TELECOM";

/** أصغر واجهة تنفيذٍ نحتاجها: تعمل على `Tx` (كتابة، مع أقفال) و`DB` (قراءة) سواءً. */
interface SqlExecutor {
  execute(query: SQL): Promise<unknown>;
}

function rowsOf(res: unknown): any[] {
  const data = (res as any)?.[0] ?? res;
  return Array.isArray(data) ? data : [];
}

/** يطوي رافد القبض على طريقة الردّ المقابلة: رصيد زين يُستردّ **نقداً** (لا سكّة ردٍّ لرصيدٍ شُحن). */
function railToRefundMethod(rail: string): RefundMethod | null {
  if (rail === "TELECOM") return "CASH";
  return (REFUND_METHODS as readonly string[]).includes(rail) ? (rail as RefundMethod) : null;
}

type RefundInputRow = {
  rail?: unknown;
  direction?: unknown;
  amount?: unknown;
  shiftId?: unknown;
};

function refundCapSnapshot(
  receiptRows: RefundInputRow[],
  applicationRows: RefundInputRow[],
  remittedAmount: unknown,
  unremittedAmount?: unknown,
  remittanceRows: RefundInputRow[] = [],
  retainedFeeAmount: unknown = "0",
): RefundCapSnapshot {
  const inByMethod = new Map<RefundMethod, Decimal>();
  const outByMethod = new Map<RefundMethod, Decimal>();
  const cashNetByShift = new Map<number, Decimal>();
  const add = (target: Map<RefundMethod, Decimal>, m: RefundMethod, v: Decimal) =>
    target.set(m, (target.get(m) ?? money(0)).plus(v));
  const addCashShift = (row: RefundInputRow, amount: Decimal) => {
    const shiftId = Number(row.shiftId);
    if (!Number.isSafeInteger(shiftId) || shiftId <= 0) return;
    cashNetByShift.set(shiftId, (cashNetByShift.get(shiftId) ?? money(0)).plus(amount));
  };

  for (const r of receiptRows) {
    const m = railToRefundMethod(String(r.rail ?? "") as InboundRail);
    if (!m) continue;
    const amount = money(String(r.amount ?? "0"));
    const isIn = r.direction === "IN";
    add(isIn ? inByMethod : outByMethod, m, amount);
    if (m === "CASH") addCashShift(r, isIn ? amount : amount.negated());
  }
  for (const r of applicationRows) {
    const m = railToRefundMethod(String(r.rail ?? "") as InboundRail);
    if (!m) continue;
    const amount = money(String(r.amount ?? "0"));
    add(inByMethod, m, amount);
    if (m === "CASH") addCashShift(r, amount);
  }
  // Signed on purpose: an actual refund may consume some courier funding too.
  const nonCourierNet = Array.from(inByMethod.values()).reduce((sum, amount) => sum.plus(amount), money(0))
    .minus(Array.from(outByMethod.values()).reduce((sum, amount) => sum.plus(amount), money(0)));
  // النقد المورّد فعلاً إلى الخزينة/الدرج عبر توريد معتمد (remittanceId IS NOT NULL)
  add(inByMethod, "CASH", money(String(remittedAmount ?? "0")));
  for (const r of remittanceRows) addCashShift(r, money(String(r.amount ?? "0")));

  const retainedFee = Decimal.max(
    money(0),
    money(String(retainedFeeAmount ?? "0")),
  );
  if (retainedFee.gt(0)) {
    let leftToConsume = retainedFee;
    for (const m of REFUND_METHODS) {
      if (!leftToConsume.gt(0)) break;
      const avail = Decimal.max(
        money(0),
        (inByMethod.get(m) ?? money(0)).minus(outByMethod.get(m) ?? money(0)),
      );
      if (!avail.gt(0)) continue;
      const take = Decimal.min(avail, leftToConsume);
      add(outByMethod, m, take);
      leftToConsume = leftToConsume.minus(take);
    }
  }

  const unremittedCustody = money(String(unremittedAmount ?? "0"));

  let totalIn = money(0);
  let totalOut = money(0);
  inByMethod.forEach((v) => { totalIn = totalIn.plus(v); });
  outByMethod.forEach((v) => { totalOut = totalOut.plus(v); });
  const pool = Decimal.max(money(0), totalIn.minus(totalOut));

  const netByMethod = new Map<RefundMethod, Decimal>();
  const capByMethod = new Map<RefundMethod, Decimal>();
  for (const m of REFUND_METHODS) {
    const net = Decimal.max(money(0), (inByMethod.get(m) ?? money(0)).minus(outByMethod.get(m) ?? money(0)));
    netByMethod.set(m, net);
    capByMethod.set(m, isSurfacedRefundMethod(m) ? pool : Decimal.min(pool, net));
  }

  return {
    pool,
    nonCourierNet,
    grossIn: totalIn,
    grossOut: totalOut,
    netByMethod,
    capByMethod,
    cashReceiptShiftIds: Array.from(cashNetByShift.entries())
      .filter(([, amount]) => amount.gt(0))
      .map(([shiftId]) => shiftId)
      .sort((a, b) => a - b),
    cashNetByShift,
    unremittedDeliveryCustody: unremittedCustody,
    hasUnremittedDelivery: unremittedCustody.gt(0),
  };
}

export interface RefundCapSnapshot {
  /** Signed store/deposit/FIFO sources minus actual OUT, excluding courier remittance. */
  nonCourierNet?: Decimal;
  /** الوعاء الحاكم: Σ(المقبوض بكل الطرق) − Σ(المسترَدّ بكل الطرق)، مقصوصاً عند الصفر. */
  pool: Decimal;
  /**
   * Σ(المقبوض بكل الطرق) **قبل** طرح المستردّ — أساسُ أثر `PAID_AMOUNT` (APPLY) في محرّك العكس.
   * ⭐ مُجسِّدُ الفاتورة (`reversal/materialize/invoice.ts`) يقرأ الوعاء من هنا **لا من استعلامٍ
   * موازٍ**: كان له استعلامُه الخاصّ الذي يغفل حصصَ العربون المطبَّقة على **أمر الشغل** وتحصيلَ
   * المندوب المورَّد، فيُجسِّد مقبوضَ فاتورة التسليم صفراً ولا يخرج ردٌّ من الدرج بينما هذا
   * الملفّ يُجيز ٱسترداده (أمسكه `receptionDeposits.test.ts` R1: عجزٌ −15,000 في الدرج).
   */
  grossIn: Decimal;
  /** Σ(المستردّ بكل الطرق) سلفاً — إيصالاتُ OUT المتجسِّدة على الفاتورة. */
  grossOut: Decimal;
  /** صافي المقبوض لكل طريقة ردّ (زين مطويٌّ في النقد) — إفصاحٌ للموظف وسقفٌ لغير النقد. */
  netByMethod: Map<RefundMethod, Decimal>;
  /** السقف الأقصى لكل طريقة **قبل** قصّه بقيمة المرتجع الجاري. */
  capByMethod: Map<RefundMethod, Decimal>;
  /** الورديات التي ما زال لها قبض نقدي موجب على الفاتورة؛ تُستعمل لحصر الرد المباشر بدرج القبض. */
  cashReceiptShiftIds: number[];
  /** صافي النقد المنسوب لكل وردية؛ الرد المباشر لا يتجاوز مساهمة الوردية المختارة. */
  cashNetByShift: Map<number, Decimal>;
  /** عهدة المندوب غير المورّدة كما يثبتها دفتر التوصيل بعد التوريد/التحرير/الشطب الجزئي. */
  unremittedDeliveryCustody: Decimal;
  /** هل الفاتورة مرتبطة بعهدة توصيل غير مورّدة؟ */
  hasUnremittedDelivery: boolean;
}

/**
 * يحسب لقطة سقوف الاسترداد لفاتورةٍ واحدة.
 *
 * @param exec  `tx` داخل المعاملة (مع `lock`) أو `db` للقراءة.
 * @param lock  يضيف `FOR UPDATE` على إيصالات الفاتورة — إلزاميّ في مسار الكتابة كي لا يُبنى
 *              السقف على لقطةٍ قديمة بينما استردادٌ متزامنٌ يستهلك الوعاء نفسه.
 */
export async function loadRefundCaps(
  exec: SqlExecutor,
  invoiceId: number,
  opts: { lock?: boolean; includeExtraCharges?: boolean } = {},
): Promise<RefundCapSnapshot> {
  const lockClause = opts.lock ? sql` FOR UPDATE` : sql``;
  const excludeChargeReceiptsClause = opts.includeExtraCharges
    ? sql``
    : sql`
        AND NOT EXISTS (
          SELECT 1 FROM fulfillmentChargePayments fcp
          WHERE fcp.receiptId = ${receipts.id}
        )`;

  // ① إيصالات الفاتورة المختومة بها — مادّية ومعتمَدة فقط.
  //    استبعاد **أمانة أجرة التوصيل**: مالُ طرفٍ ثالث مختومٌ بالفاتورة تشغيلياً ولم يمسّ
  //    `paidAmount`؛ احتسابه «مقبوضاً» كان يفتح رداً من أمانة المندوب (تدقيق ٦/٨: ث٣/ث٥/ث١٢).
  //    بصمته البنيوية: قيد `DELIVERY_FEE_HELD` مربوطٌ بالإيصال.
  // ⚠️ أسماء الأعمدة الخام ≠ أسماء خصائص drizzle (`status` ⇒ `receiptStatus`،
  //    `approvalStatus` ⇒ `receiptApprovalStatus`). لذلك نُدرج مراجع الأعمدة من المخطّط
  //    (بلا alias للجدول) بدل كتابتها نصّاً — فلا تنكسر الاستعلامات عند إعادة التسمية.
  const receiptRows = rowsOf(
    await exec.execute(sql`
      SELECT ${receipts.paymentMethod} AS rail,
             ${receipts.direction} AS direction,
             ${receipts.shiftId} AS shiftId,
             CAST(${receipts.amount} AS CHAR) AS amount
      FROM ${receipts}
      WHERE ${receipts.invoiceId} = ${invoiceId}
        AND ${receipts.status} IN ('COMPLETED','REVERSED')
        AND ${receipts.approvalStatus} = 'APPROVED'
        AND NOT EXISTS (
          SELECT 1 FROM accountingEntries ae
          WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD'
        )
        AND COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'DLV-EXTRA-REFUND-%'${excludeChargeReceiptsClause}${lockClause}
    `),
  );

  // Generic customer receipts keep their original invoiceId NULL. Only the
  // invoice's funded portion belongs to this pool, on its original cash rail.
  const allocationRows = await loadCustomerReceiptAllocationRows(exec, [invoiceId], opts);
  const extraChargeReceiptRows = opts.includeExtraCharges
    ? rowsOf(
        await exec.execute(sql`
          SELECT ${receipts.paymentMethod} AS rail,
                 CASE WHEN fcp.kind = 'REFUND' THEN 'OUT' ELSE ${receipts.direction} END AS direction,
                 ${receipts.shiftId} AS shiftId,
                 CAST(COALESCE(SUM(fcp.amount), 0) AS CHAR) AS amount
          FROM ${fulfillmentChargePayments} fcp
          JOIN ${fulfillmentCharges} fc ON fc.id = fcp.chargeId
          LEFT JOIN ${fulfillmentChargePayments} orig ON orig.id = fcp.originalPaymentId
          JOIN ${receipts} ON ${receipts.id} = COALESCE(fcp.receiptId, orig.receiptId)
          WHERE COALESCE(fc.invoiceId, ${receipts.invoiceId}) = ${invoiceId}
            AND (
              fcp.kind = 'COLLECTION'
              OR (
                fcp.kind = 'REFUND'
                AND (
                  fcp.receiptId IS NOT NULL
                  OR orig.kind IN ('COLLECTION', 'COURIER_REMITTANCE')
                )
              )
            )
            AND ${receipts.status} IN ('COMPLETED', 'REVERSED')
            AND ${receipts.approvalStatus} = 'APPROVED'
            AND (
              fcp.receiptId IS NULL
              OR ${receipts.invoiceId} IS NULL
              OR ${receipts.invoiceId} <> ${invoiceId}
            )
          GROUP BY ${receipts.paymentMethod},
                   CASE WHEN fcp.kind = 'REFUND' THEN 'OUT' ELSE ${receipts.direction} END,
                   ${receipts.shiftId}
        `),
      )
    : [];

  // ② حصص العرابين المُطبَّقة على هذه الفاتورة (أو على أمر شغلها) التي **إيصال أمّها غير مختوم**
  //    بها — تدخل `paidAmount` ولا يراها ① ⇒ فاتورةٌ PAID كان مرتجعُها بلا مسار استرداد.
  //    نستبعد ما إيصال أمّه مختومٌ بهذه الفاتورة (محسوبٌ في ① سلفاً — لا ازدواج).
  const applicationRows = rowsOf(
    await exec.execute(sql`
      SELECT coll.orderPayMethod AS rail, pr.shiftId AS shiftId,
             CAST(COALESCE(SUM(app.amount), 0) AS CHAR) AS amount
      FROM orderPayments app
      JOIN orderPayments coll ON coll.id = app.parentPaymentId
      LEFT JOIN receipts pr ON pr.id = coll.receiptId
      WHERE app.orderPayKind = 'APPLICATION'
        AND (
          (app.orderPayAppliedKind = 'INVOICE' AND app.appliedId = ${invoiceId})
          OR (app.orderPayAppliedKind = 'WORKORDER' AND app.appliedId IN (
            SELECT wo.id FROM workOrders wo WHERE wo.invoiceId = ${invoiceId}
          ))
        )
        AND (pr.id IS NULL OR pr.invoiceId IS NULL OR pr.invoiceId <> ${invoiceId})
      GROUP BY coll.orderPayMethod, pr.shiftId
    `),
  );
  // The original capture remains an immutable liability receipt. Only this invoice's
  // sold allocation enters its refund pool; the non-issued refund is a separate source.
  applicationRows.push(...rowsOf(await exec.execute(sql`
    SELECT ${receipts.paymentMethod} AS rail, ${receipts.shiftId} AS shiftId,
           CAST(ds.saleAmount AS CHAR) AS amount
    FROM ${digitalIntentSettlements} ds
    JOIN ${receipts} ON ${receipts.id} = ds.collectionReceiptId
    WHERE ds.invoiceId = ${invoiceId} AND ds.settlementStatus = 'COMPLETED'
      AND ${receipts.status} = 'COMPLETED' AND ${receipts.approvalStatus} = 'APPROVED'
      AND ${receipts.invoiceId} IS NULL
  `)));

  // ③ ما ورّده المندوب فعلاً: إيصال التوريد مجمَّعٌ لعدّة فواتير بلا `invoiceId` فلا يراه ①.
  //    قرار المالك (٦/٨): مالٌ نقديّ وصلنا فعلاً ومُورَّد إلى صندوق الشركة ⇒ يدخل الوعاء برافدٍ نقديّ.
  // ④ العهدة الحية = التحصيل + العجز المسند − التوريد/التحرير/الشطب، لكل إرسالية.
  //    لا نستعمل remittanceId كعلمٍ ثنائي: التوريد قد يكون جزئياً، والتحصيل المثبت قد يقل عن COD.
  const deliveryRows = rowsOf(
    await exec.execute(sql`
      SELECT
        CAST(COALESCE(SUM(x.remittedAmount), 0) AS CHAR) AS remittedAmount,
        CAST(COALESCE(SUM(GREATEST(0, x.custodyAmount)), 0) AS CHAR) AS unremittedAmount
      FROM (
        SELECT cn.id,
          COALESCE(SUM(CASE WHEN dle.entryType = 'COD_REMITTED' AND dle.remittanceId IS NOT NULL THEN dle.amount ELSE 0 END), 0) AS remittedAmount,
          COALESCE(SUM(CASE
            WHEN dle.entryType IN ('COD_COLLECTED','SHORTFALL_ASSIGNED') THEN dle.amount
            WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF','SHORTFALL_SETTLED') THEN -dle.amount
            ELSE 0 END), 0) AS custodyAmount
        FROM deliveryConsignments cn
        LEFT JOIN deliveryLedgerEntries dle ON dle.consignmentId = cn.id AND ${effectiveDeliveryLedgerEntrySql("dle")}
        WHERE cn.invoiceId = ${invoiceId}
        GROUP BY cn.id
      ) x
    `),
  );
  const remittanceRows = rowsOf(
    await exec.execute(sql`
      SELECT dr.shiftId AS shiftId,
             CAST(COALESCE(SUM(dle.amount), 0) AS CHAR) AS amount
      FROM deliveryConsignments cn
      JOIN deliveryLedgerEntries dle ON dle.consignmentId = cn.id AND ${effectiveDeliveryLedgerEntrySql("dle")}
      JOIN deliveryRemittances dr ON dr.id = dle.remittanceId
      WHERE cn.invoiceId = ${invoiceId}
        AND dle.entryType = 'COD_REMITTED'
        AND dr.shiftId IS NOT NULL
      GROUP BY dr.shiftId
    `),
  );

  let adjustedRemitted = deliveryRows[0]?.remittedAmount;
  let adjustedUnremitted = deliveryRows[0]?.unremittedAmount;
  let adjustedRemittanceRows: RefundInputRow[] = remittanceRows;

  if (!opts.includeExtraCharges) {
    const extraCourierSummaryRows = rowsOf(
      await exec.execute(sql`
        SELECT
          CAST(COALESCE(SUM(CASE WHEN fcp.kind = 'COURIER_REMITTANCE' THEN fcp.amount ELSE 0 END), 0) AS CHAR) AS remittedExtra,
          CAST(COALESCE(SUM(CASE WHEN fcp.kind = 'COURIER_COLLECTION' THEN fcp.amount ELSE 0 END), 0) AS CHAR) AS collectedExtra,
          CAST(COALESCE(SUM(CASE WHEN fcp.kind = 'REFUND' AND orig.kind = 'COURIER_COLLECTION' THEN fcp.amount ELSE 0 END), 0) AS CHAR) AS refundedCollExtra
        FROM ${fulfillmentChargePayments} fcp
        LEFT JOIN ${fulfillmentCharges} fc ON fc.id = fcp.chargeId
        LEFT JOIN ${fulfillmentChargePayments} orig ON orig.id = fcp.originalPaymentId
        WHERE (
          fc.invoiceId = ${invoiceId}
          OR fcp.consignmentId IN (
            SELECT cn.id FROM deliveryConsignments cn WHERE cn.invoiceId = ${invoiceId}
          )
        )
          AND fcp.kind IN ('COURIER_REMITTANCE', 'COURIER_COLLECTION', 'REFUND')
      `),
    );
    const extraCourierRemittedD = money(
      String(extraCourierSummaryRows[0]?.remittedExtra ?? "0"),
    );
    const extraCourierCollectedD = money(
      String(extraCourierSummaryRows[0]?.collectedExtra ?? "0"),
    );
    const extraCourierRefundedCollD = money(
      String(extraCourierSummaryRows[0]?.refundedCollExtra ?? "0"),
    );
    const extraCourierUnremittedD = Decimal.max(
      0,
      extraCourierCollectedD
        .minus(extraCourierRemittedD)
        .minus(extraCourierRefundedCollD),
    );
    if (extraCourierRemittedD.gt(0) || extraCourierUnremittedD.gt(0)) {
      adjustedRemitted = Decimal.max(
        0,
        money(String(adjustedRemitted ?? "0")).minus(extraCourierRemittedD),
      ).toFixed(2);
      adjustedUnremitted = Decimal.max(
        0,
        money(String(adjustedUnremitted ?? "0")).minus(extraCourierUnremittedD),
      ).toFixed(2);
      const extraShiftRows = rowsOf(
        await exec.execute(sql`
          SELECT r.shiftId AS shiftId,
                 CAST(COALESCE(SUM(fcp.amount), 0) AS CHAR) AS amount
          FROM ${fulfillmentChargePayments} fcp
          LEFT JOIN ${fulfillmentCharges} fc ON fc.id = fcp.chargeId
          LEFT JOIN ${receipts} r ON r.id = fcp.receiptId
          WHERE (
            fc.invoiceId = ${invoiceId}
            OR fcp.consignmentId IN (
              SELECT cn.id FROM deliveryConsignments cn WHERE cn.invoiceId = ${invoiceId}
            )
          )
            AND fcp.kind = 'COURIER_REMITTANCE'
          GROUP BY r.shiftId
        `),
      );
      const extraByShift = new Map<number, Decimal>();
      let unattributedExtra = money(0);
      for (const sr of extraShiftRows) {
        const amtD = money(String(sr.amount ?? "0"));
        if (!amtD.gt(0)) continue;
        const sid = sr.shiftId != null ? Number(sr.shiftId) : null;
        if (sid != null && Number.isSafeInteger(sid)) {
          extraByShift.set(sid, (extraByShift.get(sid) ?? money(0)).plus(amtD));
        } else {
          unattributedExtra = unattributedExtra.plus(amtD);
        }
      }
      const nextRemitRows: RefundInputRow[] = [];
      for (const rr of remittanceRows) {
        const sid = rr.shiftId != null ? Number(rr.shiftId) : null;
        let remAmt = money(String(rr.amount ?? "0"));
        if (sid != null && extraByShift.has(sid)) {
          const deduct = Decimal.min(remAmt, extraByShift.get(sid)!);
          remAmt = remAmt.minus(deduct);
          const leftForShift = extraByShift.get(sid)!.minus(deduct);
          extraByShift.set(sid, leftForShift);
          if (leftForShift.gt(0)) unattributedExtra = unattributedExtra.plus(leftForShift);
        }
        nextRemitRows.push({ ...rr, amount: remAmt.toFixed(2) });
      }
      if (unattributedExtra.gt(0)) {
        for (let i = 0; i < nextRemitRows.length && unattributedExtra.gt(0); i++) {
          const cur = money(String(nextRemitRows[i]!.amount ?? "0"));
          const take = Decimal.min(cur, unattributedExtra);
          nextRemitRows[i] = { ...nextRemitRows[i]!, amount: cur.minus(take).toFixed(2) };
          unattributedExtra = unattributedExtra.minus(take);
        }
      }
      adjustedRemittanceRows = nextRemitRows.filter((r) => money(String(r.amount ?? "0")).gt(0));
    }
  }

  const retainedFeeRows = rowsOf(
    await exec.execute(sql`
      SELECT CAST(COALESCE(SUM(ae.amount), 0) AS CHAR) AS retainedFee
      FROM accountingEntries ae
      WHERE ae.invoiceId = ${invoiceId}
        AND ae.entryType = 'ADJUST'
        AND ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_ACCRUAL:RETURN_FEE_DEDUCT:INV:', ${invoiceId})
    `),
  );

  return refundCapSnapshot(
    [...receiptRows, ...allocationRows, ...extraChargeReceiptRows],
    applicationRows,
    adjustedRemitted,
    adjustedUnremitted,
    adjustedRemittanceRows,
    retainedFeeRows[0]?.retainedFee ?? "0",
  );
}

/**
 * نسخة القراءة المجمّعة لصناديق القرارات والتقارير. تنفّذ أربع قراءات ثابتة مهما بلغ عدد
 * الفواتير، ثم تبني لكل فاتورة اللقطة نفسها التي تبنيها `loadRefundCaps`. لا تُستعمل في
 * التنفيذ المالي؛ مسار الكتابة يحتاج قفل `FOR UPDATE` الخاص بالدالة المفردة أعلاه.
 */
export async function loadRefundCapsByInvoiceIds(
  exec: SqlExecutor,
  requestedInvoiceIds: number[],
  opts: { includeExtraCharges?: boolean } = {},
): Promise<Map<number, RefundCapSnapshot>> {
  const invoiceIds = Array.from(new Set(requestedInvoiceIds.filter(Number.isSafeInteger)));
  if (!invoiceIds.length) return new Map();
  const idList = sql.join(invoiceIds.map((id) => sql`${id}`), sql`, `);
  const excludeChargeReceiptsClause = opts.includeExtraCharges
    ? sql``
    : sql`
        AND NOT EXISTS (
          SELECT 1 FROM fulfillmentChargePayments fcp
          WHERE fcp.receiptId = ${receipts.id}
        )`;

  const rawRows = await Promise.all([
    exec.execute(sql`
      SELECT ${receipts.invoiceId} AS invoiceId,
             ${receipts.paymentMethod} AS rail,
             ${receipts.direction} AS direction,
             ${receipts.shiftId} AS shiftId,
             CAST(COALESCE(SUM(${receipts.amount}), 0) AS CHAR) AS amount
      FROM ${receipts}
      WHERE ${receipts.invoiceId} IN (${idList})
        AND ${receipts.status} IN ('COMPLETED','REVERSED')
        AND ${receipts.approvalStatus} = 'APPROVED'
        AND NOT EXISTS (
          SELECT 1 FROM accountingEntries ae
          WHERE ae.receiptId = ${receipts.id} AND ae.entryType = 'DELIVERY_FEE_HELD'
        )
        AND COALESCE(${receipts.referenceNumber}, '') NOT LIKE 'DLV-EXTRA-REFUND-%'${excludeChargeReceiptsClause}
      GROUP BY ${receipts.invoiceId}, ${receipts.paymentMethod}, ${receipts.direction}, ${receipts.shiftId}
      UNION ALL
      ${customerReceiptAllocationRowsSql(invoiceIds)}
    `),
    exec.execute(sql`
      SELECT CASE
               WHEN app.orderPayAppliedKind = 'INVOICE' THEN app.appliedId
               ELSE wo.invoiceId
             END AS invoiceId,
             coll.orderPayMethod AS rail,
             pr.shiftId AS shiftId,
             CAST(COALESCE(SUM(app.amount), 0) AS CHAR) AS amount
      FROM orderPayments app
      JOIN orderPayments coll ON coll.id = app.parentPaymentId
      LEFT JOIN receipts pr ON pr.id = coll.receiptId
      LEFT JOIN workOrders wo
        ON app.orderPayAppliedKind = 'WORKORDER' AND wo.id = app.appliedId
      WHERE app.orderPayKind = 'APPLICATION'
        AND (
          (app.orderPayAppliedKind = 'INVOICE' AND app.appliedId IN (${idList}))
          OR (app.orderPayAppliedKind = 'WORKORDER' AND wo.invoiceId IN (${idList}))
        )
        AND (
          pr.id IS NULL OR pr.invoiceId IS NULL OR pr.invoiceId <>
            CASE WHEN app.orderPayAppliedKind = 'INVOICE' THEN app.appliedId ELSE wo.invoiceId END
        )
      GROUP BY invoiceId, coll.orderPayMethod, pr.shiftId
      UNION ALL
      SELECT ds.invoiceId AS invoiceId,
             ${receipts.paymentMethod} AS rail,
             ${receipts.shiftId} AS shiftId,
             CAST(ds.saleAmount AS CHAR) AS amount
      FROM ${digitalIntentSettlements} ds
      JOIN ${receipts} ON ${receipts.id} = ds.collectionReceiptId
      WHERE ds.invoiceId IN (${idList})
        AND ds.settlementStatus = 'COMPLETED'
        AND ${receipts.status} = 'COMPLETED'
        AND ${receipts.approvalStatus} = 'APPROVED'
        AND ${receipts.invoiceId} IS NULL
    `),
    exec.execute(sql`
      SELECT x.invoiceId,
             CAST(COALESCE(SUM(x.remittedAmount), 0) AS CHAR) AS remittedAmount,
             CAST(COALESCE(SUM(x.remittedAmount), 0) AS CHAR) AS amount,
             CAST(COALESCE(SUM(GREATEST(0, x.custodyAmount)), 0) AS CHAR) AS unremittedAmount
      FROM (
        SELECT cn.invoiceId, cn.id,
          COALESCE(SUM(CASE WHEN dle.entryType = 'COD_REMITTED' AND dle.remittanceId IS NOT NULL THEN dle.amount ELSE 0 END), 0) AS remittedAmount,
          COALESCE(SUM(CASE
            WHEN dle.entryType IN ('COD_COLLECTED','SHORTFALL_ASSIGNED') THEN dle.amount
            WHEN dle.entryType IN ('COD_REMITTED','COD_RETURNED','COD_WRITTEN_OFF','SHORTFALL_SETTLED') THEN -dle.amount
            ELSE 0 END), 0) AS custodyAmount
        FROM deliveryConsignments cn
        LEFT JOIN deliveryLedgerEntries dle ON dle.consignmentId = cn.id AND ${effectiveDeliveryLedgerEntrySql("dle")}
        WHERE cn.invoiceId IN (${idList})
        GROUP BY cn.invoiceId, cn.id
      ) x
      GROUP BY x.invoiceId
    `),
    exec.execute(sql`
      SELECT cn.invoiceId, dr.shiftId AS shiftId,
             CAST(COALESCE(SUM(dle.amount), 0) AS CHAR) AS amount
      FROM deliveryConsignments cn
      JOIN deliveryLedgerEntries dle ON dle.consignmentId = cn.id AND ${effectiveDeliveryLedgerEntrySql("dle")}
      JOIN deliveryRemittances dr ON dr.id = dle.remittanceId
      WHERE cn.invoiceId IN (${idList})
        AND dle.entryType = 'COD_REMITTED'
        AND dr.shiftId IS NOT NULL
      GROUP BY cn.invoiceId, dr.shiftId
    `),
    ...(opts.includeExtraCharges
      ? [
          exec.execute(sql`
            SELECT COALESCE(fc.invoiceId, ${receipts.invoiceId}) AS invoiceId,
                   ${receipts.paymentMethod} AS rail,
                   CASE WHEN fcp.kind = 'REFUND' THEN 'OUT' ELSE ${receipts.direction} END AS direction,
                   ${receipts.shiftId} AS shiftId,
                   CAST(COALESCE(SUM(fcp.amount), 0) AS CHAR) AS amount
            FROM ${fulfillmentChargePayments} fcp
            JOIN ${fulfillmentCharges} fc ON fc.id = fcp.chargeId
            LEFT JOIN ${fulfillmentChargePayments} orig ON orig.id = fcp.originalPaymentId
            JOIN ${receipts} ON ${receipts.id} = COALESCE(fcp.receiptId, orig.receiptId)
            WHERE COALESCE(fc.invoiceId, ${receipts.invoiceId}) IN (${idList})
              AND (
                fcp.kind = 'COLLECTION'
                OR (
                  fcp.kind = 'REFUND'
                  AND (
                    fcp.receiptId IS NOT NULL
                    OR orig.kind IN ('COLLECTION', 'COURIER_REMITTANCE')
                  )
                )
              )
              AND ${receipts.status} IN ('COMPLETED', 'REVERSED')
              AND ${receipts.approvalStatus} = 'APPROVED'
              AND (
                fcp.receiptId IS NULL
                OR ${receipts.invoiceId} IS NULL
                OR ${receipts.invoiceId} <> COALESCE(fc.invoiceId, ${receipts.invoiceId})
              )
            GROUP BY COALESCE(fc.invoiceId, ${receipts.invoiceId}),
                     ${receipts.paymentMethod},
                     CASE WHEN fcp.kind = 'REFUND' THEN 'OUT' ELSE ${receipts.direction} END,
                     ${receipts.shiftId}
          `),
        ]
      : [
          exec.execute(sql`
            SELECT
              COALESCE(fc.invoiceId, cn.invoiceId) AS invoiceId,
              CAST(COALESCE(SUM(CASE WHEN fcp.kind = 'COURIER_REMITTANCE' THEN fcp.amount ELSE 0 END), 0) AS CHAR) AS remittedExtra,
              CAST(COALESCE(SUM(CASE WHEN fcp.kind = 'COURIER_COLLECTION' THEN fcp.amount ELSE 0 END), 0) AS CHAR) AS collectedExtra,
              CAST(COALESCE(SUM(CASE WHEN fcp.kind = 'REFUND' AND orig.kind = 'COURIER_COLLECTION' THEN fcp.amount ELSE 0 END), 0) AS CHAR) AS refundedCollExtra
            FROM ${fulfillmentChargePayments} fcp
            LEFT JOIN ${fulfillmentCharges} fc ON fc.id = fcp.chargeId
            LEFT JOIN deliveryConsignments cn ON cn.id = fcp.consignmentId
            LEFT JOIN ${fulfillmentChargePayments} orig ON orig.id = fcp.originalPaymentId
            WHERE (fc.invoiceId IN (${idList}) OR cn.invoiceId IN (${idList}))
              AND fcp.kind IN ('COURIER_REMITTANCE', 'COURIER_COLLECTION', 'REFUND')
            GROUP BY COALESCE(fc.invoiceId, cn.invoiceId)
          `),
          exec.execute(sql`
            SELECT
              COALESCE(fc.invoiceId, cn.invoiceId) AS invoiceId,
              r.shiftId AS shiftId,
              CAST(COALESCE(SUM(fcp.amount), 0) AS CHAR) AS amount
            FROM ${fulfillmentChargePayments} fcp
            LEFT JOIN ${fulfillmentCharges} fc ON fc.id = fcp.chargeId
            LEFT JOIN deliveryConsignments cn ON cn.id = fcp.consignmentId
            LEFT JOIN ${receipts} r ON r.id = fcp.receiptId
            WHERE (fc.invoiceId IN (${idList}) OR cn.invoiceId IN (${idList}))
              AND fcp.kind = 'COURIER_REMITTANCE'
            GROUP BY COALESCE(fc.invoiceId, cn.invoiceId), r.shiftId
          `),
        ]),
  ]);
  const receiptRows = rowsOf(rawRows[0]);
  const applicationRows = rowsOf(rawRows[1]);
  const deliveryRows = rowsOf(rawRows[2]);
  const remittanceRows = rowsOf(rawRows[3]);
  const extraChargeReceiptRows = opts.includeExtraCharges ? rowsOf(rawRows[4]) : [];
  const extraCourierRows = opts.includeExtraCharges ? [] : rowsOf(rawRows[4]);
  const extraCourierShiftRows = opts.includeExtraCharges ? [] : rowsOf(rawRows[5]);

  const groupedReceipts = new Map<number, RefundInputRow[]>();
  const groupedApplications = new Map<number, RefundInputRow[]>();
  const groupedRemittances = new Map<number, RefundInputRow[]>();
  const remittedByInvoice = new Map<number, unknown>();
  const unremittedByInvoice = new Map<number, unknown>();
  const append = (target: Map<number, RefundInputRow[]>, row: any) => {
    const invoiceId = Number(row.invoiceId);
    if (!Number.isSafeInteger(invoiceId)) return;
    const current = target.get(invoiceId) ?? [];
    current.push(row);
    target.set(invoiceId, current);
  };
  receiptRows.forEach((row) => append(groupedReceipts, row));
  extraChargeReceiptRows.forEach((row) => append(groupedReceipts, row));
  applicationRows.forEach((row) => append(groupedApplications, row));
  remittanceRows.forEach((row) => append(groupedRemittances, row));
  for (const row of deliveryRows) {
    const invoiceId = Number(row.invoiceId);
    if (Number.isSafeInteger(invoiceId)) {
      remittedByInvoice.set(
        invoiceId,
        (row as any).remittedAmount ?? (row as any).amount,
      );
      unremittedByInvoice.set(invoiceId, (row as any).unremittedAmount ?? "0");
    }
  }
  if (!opts.includeExtraCharges && extraCourierRows.length > 0) {
    const extraShiftMap = new Map<number, { byShift: Map<number, Decimal>; unattributed: Decimal }>();
    for (const sr of extraCourierShiftRows) {
      const invId = Number(sr.invoiceId);
      if (!Number.isSafeInteger(invId)) continue;
      const amtD = money(String(sr.amount ?? "0"));
      if (!amtD.gt(0)) continue;
      const entry = extraShiftMap.get(invId) ?? { byShift: new Map(), unattributed: money(0) };
      const sid = sr.shiftId != null ? Number(sr.shiftId) : null;
      if (sid != null && Number.isSafeInteger(sid)) {
        entry.byShift.set(sid, (entry.byShift.get(sid) ?? money(0)).plus(amtD));
      } else {
        entry.unattributed = entry.unattributed.plus(amtD);
      }
      extraShiftMap.set(invId, entry);
    }
    for (const er of extraCourierRows) {
      const invId = Number(er.invoiceId);
      if (!Number.isSafeInteger(invId)) continue;
      const remExtra = money(String(er.remittedExtra ?? "0"));
      const collExtra = money(String(er.collectedExtra ?? "0"));
      const refCollExtra = money(String(er.refundedCollExtra ?? "0"));
      const unremExtra = Decimal.max(0, collExtra.minus(remExtra).minus(refCollExtra));
      if (remExtra.gt(0)) {
        remittedByInvoice.set(
          invId,
          Decimal.max(0, money(String(remittedByInvoice.get(invId) ?? "0")).minus(remExtra)).toFixed(2),
        );
        const shiftEntry = extraShiftMap.get(invId);
        const origRows = groupedRemittances.get(invId) ?? [];
        if (shiftEntry && origRows.length > 0) {
          let leftExtra = shiftEntry.unattributed;
          const nextRows = origRows.map((rr) => {
            const sid = rr.shiftId != null ? Number(rr.shiftId) : null;
            let amt = money(String(rr.amount ?? "0"));
            if (sid != null && shiftEntry.byShift.has(sid)) {
              const deduct = Decimal.min(amt, shiftEntry.byShift.get(sid)!);
              amt = amt.minus(deduct);
              const remShift = shiftEntry.byShift.get(sid)!.minus(deduct);
              if (remShift.gt(0)) leftExtra = leftExtra.plus(remShift);
            }
            return { ...rr, amount: amt.toFixed(2) };
          });
          for (let i = 0; i < nextRows.length && leftExtra.gt(0); i++) {
            const cur = money(String(nextRows[i]!.amount ?? "0"));
            const take = Decimal.min(cur, leftExtra);
            nextRows[i] = { ...nextRows[i]!, amount: cur.minus(take).toFixed(2) };
            leftExtra = leftExtra.minus(take);
          }
          groupedRemittances.set(
            invId,
            nextRows.filter((r) => money(String(r.amount ?? "0")).gt(0)),
          );
        }
      }
      if (unremExtra.gt(0)) {
        unremittedByInvoice.set(
          invId,
          Decimal.max(0, money(String(unremittedByInvoice.get(invId) ?? "0")).minus(unremExtra)).toFixed(2),
        );
      }
    }
  }

  const retainedFeeBatchRows = rowsOf(
    await exec.execute(sql`
      SELECT ae.invoiceId AS invoiceId,
             CAST(COALESCE(SUM(ae.amount), 0) AS CHAR) AS retainedFee
      FROM accountingEntries ae
      WHERE ae.invoiceId IN (${idList})
        AND ae.entryType = 'ADJUST'
        AND ae.dedupeKey = CONCAT('FULFILLMENT_CHARGE_ACCRUAL:RETURN_FEE_DEDUCT:INV:', ae.invoiceId)
      GROUP BY ae.invoiceId
    `),
  );
  const retainedFeeByInvoice = new Map<number, unknown>();
  for (const row of retainedFeeBatchRows) {
    const invId = Number(row.invoiceId);
    if (Number.isSafeInteger(invId)) {
      retainedFeeByInvoice.set(invId, row.retainedFee ?? "0");
    }
  }

  return new Map(invoiceIds.map((invoiceId) => [
    invoiceId,
    refundCapSnapshot(
      groupedReceipts.get(invoiceId) ?? [],
      groupedApplications.get(invoiceId) ?? [],
      remittedByInvoice.get(invoiceId) ?? "0",
      unremittedByInvoice.get(invoiceId) ?? "0",
      groupedRemittances.get(invoiceId) ?? [],
      retainedFeeByInvoice.get(invoiceId) ?? "0",
    ),
  ]));
}

/** السقف الفعليّ لطريقةٍ بعد قصّه بقيمة المرتجع الجاري — نفس المعادلة في القراءة والكتابة. */
export function effectiveRefundCap(
  snapshot: RefundCapSnapshot,
  method: RefundMethod,
  returnedTotal: Decimal,
): Decimal {
  return Decimal.min(returnedTotal, snapshot.capByMethod.get(method) ?? money(0));
}
