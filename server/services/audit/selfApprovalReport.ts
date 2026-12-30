/**
 * تقريرُ الاعتماد الذاتي — الضابطُ التعويضيّ لقرار المالك (٣/٩/٢٦، PR #962):
 * «لا اعتماد ثانٍ بعد المالك». راجع توثيق العقد الكامل في `shared/approvalPolicy.ts`:
 *
 *   «والتقريرُ يحلّ محلّ الفصل، فهو جزءٌ من السياسة لا زينةٌ بعدها: كلُّ ما اعتمده
 *    المالك على نفسه يجب أن يظهر في شاشةٍ واحدة مرتّبةٍ بالمبلغ. بلا هذه الشاشة
 *    تصير القاعدة تبسيطاً بلا رقابة.»
 *
 * هذا الملف هو تلك الشاشة من طرفها الخادميّ: يجمع كل موضعٍ صار فيه صانعُ الطلب هو
 * نفسُه من قرّره. راجع `server/services/approval/ownerGate.ts` وذاكرة
 * [[owner-decision-no-second-approval-2026-09-03]] للخريطة الكاملة.
 *
 * ⛔ **معيارُ الصفّ هو التساوي الحرفيّ بين عمودَي المُنشئ والمُقرِّر، لا `isOwner` الحاليّ**:
 * `users.isOwner` بلا سجلّ تاريخيّ (لا عمود "isOwnerAtDecisionTime")، فقد يُسحَب امتيازُ
 * المالك لاحقاً بينما يبقى القرارُ التاريخيّ ذاتيّاً — وإخفاؤه عندئذٍ يُفرغ التقرير من
 * قيمته التدقيقية. والتساوي وحده دليلٌ كافٍ: لا مسارَ تطبيقيّ ولا قيدَ قاعدةٍ (بعد الهجرة
 * 0333) يسمحان بمُنشئٍ = مُقرِّرٍ لغير مالكٍ نشطٍ وقت اتّخاذ القرار.
 *
 * ⚠️ **استبعادُ إيصالات التجسيد (مراجعة Codex #982):** بعض القرارات المُعتمَدة تُنشئ
 * إيصال `receipts` نظامياً بـ`createdBy=approvedBy=المُقرِّر` كأثرٍ تنفيذيٍّ فقط (سداد
 * مورّد، مصروف شراء، مرتجع شراء وعكسه) — هذا الإيصال **ليس** قراراً ذاتياً مستقلاً، بل
 * نتيجةٌ آليةٌ لقرارٍ نُعِدّه بالفعل من جدول حوكمته الخاص. عدُّه ثانيةً كان يُضاعف
 * المبلغ ويُنتج إيجابياتٍ كاذبة حين يكون مُنشئ الطلب الأصليّ موظّفاً لا المالك. يُستبعَد
 * أيّ إيصالٍ تشير إليه أعمدة `receiptId` في الجداول التنفيذية (supplierPayments،
 * supplierPaymentRefunds) أو `paymentReceiptId`/`reversalReceiptId` في purchaseCharges
 * أو `cashRefundReceiptId`/`cashRepaymentReceiptId` في purchaseReturns/Reversals أو
 * `receiptId` في طلبات تقسيط السلفة.
 */
import { and, desc, eq, gte, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import * as s from "../../../drizzle/schema";
import { baghdadDayRangeUtc } from "../businessDay";
import { money, toDbMoney } from "../money";
import { requireDb } from "../tx";
import {
  SELF_APPROVAL_KIND_LABEL_AR,
  type SelfApprovalKind,
} from "../../../shared/selfApprovalKinds";

export { SELF_APPROVAL_KIND_LABEL_AR, type SelfApprovalKind };

export interface SelfApprovalRecord {
  kind: SelfApprovalKind;
  kindLabel: string;
  id: number;
  subject: string;
  detail: string | null;
  amount: string | null;
  direction: "IN" | "OUT";
  actorUserId: number;
  actorName: string;
  decidedAt: Date;
  branchId: number | null;
  branchName: string | null;
  href: string;
}

export interface SelfApprovalQueryOptions {
  /** YYYY-MM-DD ضمنيّ. بلا حدّ = كامل التاريخ. */
  from?: string;
  /** YYYY-MM-DD ضمنيّ. */
  to?: string;
}

function displayName(row: { name: string | null; username: string | null; email: string | null } | undefined): string {
  return row?.name || row?.username || row?.email || "—";
}

const SOURCE_ROW_CAP = 500;

/** يبني حدّ تاريخٍ مفهرسٍ (sargable) وفق يوم بغداد (UTC+3) بلا التفاف DATE() غير المفهرس. */
function singleDateBound(column: any, from: string | undefined, to: string | undefined): SQL[] {
  const parts: SQL[] = [];
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
    parts.push(gte(column, baghdadDayRangeUtc(from, from).start));
  }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
    parts.push(lt(column, baghdadDayRangeUtc(to, to).endExclusive));
  }
  return parts;
}

/** يبني حدّ تاريخٍ مفهرسٍ لعمودين (قرار فعلي أو تاريخ إنشاء عند غيابه) دون كسر الفهارس بـDATE/COALESCE. */
function coalescedDateBound(
  primaryCol: any,
  fallbackCol: any,
  from: string | undefined,
  to: string | undefined,
): SQL[] {
  const primaryParts = singleDateBound(primaryCol, from, to);
  const fallbackParts = singleDateBound(fallbackCol, from, to);
  if (primaryParts.length === 0 && fallbackParts.length === 0) return [];
  const expr = or(
    and(isNotNull(primaryCol), ...primaryParts),
    and(isNull(primaryCol), ...fallbackParts),
  );
  return expr ? [expr] : [];
}

/** يجمع كلَّ فعلٍ ماليّ نفّذه المالك على نفسه — مرتّبٌ بالمبلغ تنازلياً. */
export async function listSelfApprovalRecords(
  opts: SelfApprovalQueryOptions = {},
): Promise<SelfApprovalRecord[]> {
  const db = requireDb();
  const { from, to } = opts;

  const branchRows = await db.select({ id: s.branches.id, name: s.branches.name }).from(s.branches);
  const branchName = new Map(branchRows.map((b) => [Number(b.id), b.name]));

  const [
    receiptRows,
    supplierPaymentRows,
    supplierPaymentRefundRows,
    purchaseChargeRows,
    purchaseReturnRows,
    purchaseReturnReversalRows,
    goodsReceiptReversalRows,
    supplierInvoiceReversalRows,
    payrollAccrualRows,
    payrollAccrualZeroCompRows,
    payrollPaidRows,
    advanceRepaymentRows,
    remittanceApprovedRows,
    remittancePaidRows,
    hrContractRows,
    hrPromotionRows,
    hrPenaltyRows,
    hrSpotBonusRows,
    hrLoanRows,
    hrTransferRows,
    hrTerminationRows,
    yearEndCloseRows,
    yearEndReopenRows,
    missedDailyCountRows,
    zakatAssessmentRows,
    sadaqahRunRows,
    creditApprovalRows,
    exchangeUsdDepositRows,
  ] = await Promise.all([
    db
      .select({
        id: s.receipts.id,
        direction: s.receipts.direction,
        amount: s.receipts.amount,
        voucherNumber: s.receipts.voucherNumber,
        description: s.receipts.description,
        counterpartyName: s.receipts.counterpartyName,
        workOrderId: s.receipts.workOrderId,
        workOrderNumber: s.workOrders.orderNumber,
        branchId: s.receipts.branchId,
        approvedBy: s.receipts.approvedBy,
        approvedAt: s.receipts.approvedAt,
        createdAt: s.receipts.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
        expenseId: s.expenses.id,
        expenseDescription: s.expenses.description,
        expensePayee: s.expenses.payee,
      })
      .from(s.receipts)
      .leftJoin(s.workOrders, eq(s.receipts.workOrderId, s.workOrders.id))
      .leftJoin(s.expenses, eq(s.expenses.receiptId, s.receipts.id))
      .leftJoin(s.users, eq(s.users.id, s.receipts.approvedBy))
      // استبعادُ إيصالات التجسيد — راجع رأس الملفّ.
      .leftJoin(s.supplierPayments, eq(s.supplierPayments.receiptId, s.receipts.id))
      .leftJoin(s.supplierPaymentRefunds, eq(s.supplierPaymentRefunds.receiptId, s.receipts.id))
      .leftJoin(
        s.purchaseCharges,
        sql`${s.purchaseCharges.paymentReceiptId} = ${s.receipts.id} OR ${s.purchaseCharges.reversalReceiptId} = ${s.receipts.id}`,
      )
      .leftJoin(s.purchaseReturns, eq(s.purchaseReturns.cashRefundReceiptId, s.receipts.id))
      .leftJoin(s.purchaseReturnReversals, eq(s.purchaseReturnReversals.cashRepaymentReceiptId, s.receipts.id))
      .leftJoin(s.employeeAdvanceRepaymentRequests, eq(s.employeeAdvanceRepaymentRequests.receiptId, s.receipts.id))
      .leftJoin(
        s.employeeSpotBonuses,
        sql`${s.employeeSpotBonuses.voucherId} = ${s.receipts.id} OR ${s.employeeSpotBonuses.returnReceiptId} = ${s.receipts.id}`,
      )
      .leftJoin(s.employeeLoanRequests, eq(s.employeeLoanRequests.receiptId, s.receipts.id))
      .leftJoin(s.charityDisbursements, eq(s.charityDisbursements.receiptId, s.receipts.id))
      .where(
        and(
          eq(s.receipts.approvalStatus, "APPROVED"),
          isNotNull(s.receipts.approvedBy),
          sql`${s.receipts.createdBy} = ${s.receipts.approvedBy}`,
          isNull(s.supplierPayments.id),
          isNull(s.supplierPaymentRefunds.id),
          isNull(s.purchaseCharges.id),
          isNull(s.purchaseReturns.id),
          isNull(s.purchaseReturnReversals.id),
          isNull(s.employeeAdvanceRepaymentRequests.id),
          isNull(s.employeeSpotBonuses.id),
          isNull(s.employeeLoanRequests.id),
          isNull(s.charityDisbursements.id),
          sql`COALESCE(${s.receipts.internalNote}, '') NOT LIKE 'ASSET_DISPOSAL:%'`,
          sql`COALESCE(${s.receipts.internalNote}, '') NOT LIKE 'CARD_BATCH_%'`,
          sql`COALESCE(${s.receipts.internalNote}, '') NOT LIKE 'EXCHANGE_WITHDRAW_IQD:%'`,
          ...coalescedDateBound(s.receipts.approvedAt, s.receipts.createdAt, from, to),
        ),
      )
      .orderBy(desc(s.receipts.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.supplierPaymentRequests.id,
        amount: s.supplierPaymentRequests.requestedAmount,
        reason: s.supplierPaymentRequests.reason,
        supplierName: s.suppliers.name,
        branchId: s.supplierPaymentRequests.branchId,
        reviewedBy: s.supplierPaymentRequests.reviewedBy,
        reviewedAt: s.supplierPaymentRequests.reviewedAt,
        requestedAt: s.supplierPaymentRequests.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.supplierPaymentRequests)
      .leftJoin(s.suppliers, eq(s.suppliers.id, s.supplierPaymentRequests.supplierId))
      .leftJoin(s.users, eq(s.users.id, s.supplierPaymentRequests.reviewedBy))
      .where(
        and(
          eq(s.supplierPaymentRequests.status, "APPROVED"),
          sql`${s.supplierPaymentRequests.requestedBy} = ${s.supplierPaymentRequests.reviewedBy}`,
          ...coalescedDateBound(
            s.supplierPaymentRequests.reviewedAt,
            s.supplierPaymentRequests.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.supplierPaymentRequests.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.supplierPaymentRefundRequests.id,
        amount: s.supplierPaymentRefundRequests.requestedAmount,
        reason: s.supplierPaymentRefundRequests.reason,
        branchId: s.supplierPaymentRefundRequests.branchId,
        reviewedBy: s.supplierPaymentRefundRequests.reviewedBy,
        reviewedAt: s.supplierPaymentRefundRequests.reviewedAt,
        requestedAt: s.supplierPaymentRefundRequests.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.supplierPaymentRefundRequests)
      .leftJoin(s.users, eq(s.users.id, s.supplierPaymentRefundRequests.reviewedBy))
      .where(
        and(
          eq(s.supplierPaymentRefundRequests.status, "APPROVED"),
          sql`${s.supplierPaymentRefundRequests.requestedBy} = ${s.supplierPaymentRefundRequests.reviewedBy}`,
          ...coalescedDateBound(
            s.supplierPaymentRefundRequests.reviewedAt,
            s.supplierPaymentRefundRequests.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.supplierPaymentRefundRequests.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.purchaseChargeControlRequests.id,
        kind: s.purchaseChargeControlRequests.kind,
        amount: s.purchaseCharges.amount,
        chargeNumber: s.purchaseCharges.chargeNumber,
        branchId: s.purchaseChargeControlRequests.branchId,
        reviewedBy: s.purchaseChargeControlRequests.reviewedBy,
        reviewedAt: s.purchaseChargeControlRequests.reviewedAt,
        requestedAt: s.purchaseChargeControlRequests.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.purchaseChargeControlRequests)
      .leftJoin(s.purchaseCharges, eq(s.purchaseCharges.id, s.purchaseChargeControlRequests.purchaseChargeId))
      .leftJoin(s.users, eq(s.users.id, s.purchaseChargeControlRequests.reviewedBy))
      .where(
        and(
          eq(s.purchaseChargeControlRequests.status, "APPROVED"),
          sql`${s.purchaseChargeControlRequests.requestedBy} = ${s.purchaseChargeControlRequests.reviewedBy}`,
          ...coalescedDateBound(
            s.purchaseChargeControlRequests.reviewedAt,
            s.purchaseChargeControlRequests.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.purchaseChargeControlRequests.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.purchaseReturnRequests.id,
        amount: s.purchaseReturnRequests.requestedTotalAmount,
        reason: s.purchaseReturnRequests.reason,
        branchId: s.purchaseReturnRequests.branchId,
        reviewedBy: s.purchaseReturnRequests.reviewedBy,
        reviewedAt: s.purchaseReturnRequests.reviewedAt,
        requestedAt: s.purchaseReturnRequests.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.purchaseReturnRequests)
      .leftJoin(s.users, eq(s.users.id, s.purchaseReturnRequests.reviewedBy))
      .where(
        and(
          eq(s.purchaseReturnRequests.status, "APPROVED"),
          sql`${s.purchaseReturnRequests.requestedBy} = ${s.purchaseReturnRequests.reviewedBy}`,
          ...coalescedDateBound(
            s.purchaseReturnRequests.reviewedAt,
            s.purchaseReturnRequests.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.purchaseReturnRequests.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.purchaseReturnReversalRequests.id,
        amount: s.purchaseReturns.totalAmount,
        returnNumber: s.purchaseReturns.returnNumber,
        branchId: s.purchaseReturnReversalRequests.branchId,
        reviewedBy: s.purchaseReturnReversalRequests.reviewedBy,
        reviewedAt: s.purchaseReturnReversalRequests.reviewedAt,
        requestedAt: s.purchaseReturnReversalRequests.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.purchaseReturnReversalRequests)
      .leftJoin(s.purchaseReturns, eq(s.purchaseReturns.id, s.purchaseReturnReversalRequests.purchaseReturnId))
      .leftJoin(s.users, eq(s.users.id, s.purchaseReturnReversalRequests.reviewedBy))
      .where(
        and(
          eq(s.purchaseReturnReversalRequests.status, "APPROVED"),
          sql`${s.purchaseReturnReversalRequests.requestedBy} = ${s.purchaseReturnReversalRequests.reviewedBy}`,
          ...coalescedDateBound(
            s.purchaseReturnReversalRequests.reviewedAt,
            s.purchaseReturnReversalRequests.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.purchaseReturnReversalRequests.id))
      .limit(SOURCE_ROW_CAP),
    // ⭐ توسيعُ قرار المالك (٤/٩/٢٦) على المشتريات: عكسُ استلام البضاعة — الاعتمادُ فقط
    // (goodsReceiptReversalTrigger: APPROVE ⇒ ERASE_EFFECT، وREJECT بلا بوّابة أصلاً فلا
    // يُقاس عليه اعتمادٌ ذاتيّ). ⚠️ (مراجعة Codex على #998): `goodsReceipts.totalAmount`
    // قيمةُ **الإذن كاملاً**، بينما `requestGoodsReceiptReversal` يسمح بعكسٍ جزئيٍّ
    // (بنودٍ/كمّياتٍ مُنتقاة) — فلو عُكس جزءٌ فقط، إظهار إجمالي الإذن كان يُضخّم المبلغ
    // (ويُضاعِفه حرفياً لو تكرّر عكسٌ جزئيٌّ ذاتيٌّ على نفس الإذن مرّتين). المصدر الصحيح
    // `goodsReceiptReversals.totalAmount` — قيمةُ العكس الفعليّ وحده، بربطٍ فريدٍ عبر
    // `requestId` (UNIQUE، سطرٌ واحدٌ لكل طلب).
    db
      .select({
        id: s.goodsReceiptReversalRequests.id,
        amount: s.goodsReceiptReversals.totalAmount,
        receiptNumber: s.goodsReceipts.receiptNumber,
        branchId: s.goodsReceiptReversalRequests.branchId,
        reviewedBy: s.goodsReceiptReversalRequests.reviewedBy,
        reviewedAt: s.goodsReceiptReversalRequests.reviewedAt,
        requestedAt: s.goodsReceiptReversalRequests.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.goodsReceiptReversalRequests)
      .leftJoin(s.goodsReceipts, eq(s.goodsReceipts.id, s.goodsReceiptReversalRequests.goodsReceiptId))
      .leftJoin(s.goodsReceiptReversals, eq(s.goodsReceiptReversals.requestId, s.goodsReceiptReversalRequests.id))
      .leftJoin(s.users, eq(s.users.id, s.goodsReceiptReversalRequests.reviewedBy))
      .where(
        and(
          eq(s.goodsReceiptReversalRequests.status, "APPROVED"),
          sql`${s.goodsReceiptReversalRequests.requestedBy} = ${s.goodsReceiptReversalRequests.reviewedBy}`,
          ...coalescedDateBound(
            s.goodsReceiptReversalRequests.reviewedAt,
            s.goodsReceiptReversalRequests.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.goodsReceiptReversalRequests.id))
      .limit(SOURCE_ROW_CAP),
    // ⭐ توسيعُ قرار المالك (٤/٩/٢٦): عكسُ فاتورة المورّد — `kind='REVERSE_INVOICE'` فقط
    // (supplierInvoiceApprovalTrigger: POST_INVOICE ⇒ null دائماً — ينشئ ذمّةً لا يمحو
    // أثراً ⇒ لا بوّابة أصلاً فلا معنى لـ«اعتمادٍ ذاتيّ» عليه؛ REVERSE_INVOICE+اعتماد فقط
    // ⇒ ERASE_EFFECT الحقيقيّ الوحيد هنا).
    db
      .select({
        id: s.supplierInvoiceApprovalRequests.id,
        amount: s.supplierInvoices.totalAmount,
        invoiceNumber: s.supplierInvoices.invoiceNumber,
        branchId: s.supplierInvoiceApprovalRequests.branchId,
        reviewedBy: s.supplierInvoiceApprovalRequests.reviewedBy,
        reviewedAt: s.supplierInvoiceApprovalRequests.reviewedAt,
        requestedAt: s.supplierInvoiceApprovalRequests.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.supplierInvoiceApprovalRequests)
      .leftJoin(s.supplierInvoices, eq(s.supplierInvoices.id, s.supplierInvoiceApprovalRequests.supplierInvoiceId))
      .leftJoin(s.users, eq(s.users.id, s.supplierInvoiceApprovalRequests.reviewedBy))
      .where(
        and(
          eq(s.supplierInvoiceApprovalRequests.kind, "REVERSE_INVOICE"),
          eq(s.supplierInvoiceApprovalRequests.status, "APPROVED"),
          sql`${s.supplierInvoiceApprovalRequests.requestedBy} = ${s.supplierInvoiceApprovalRequests.reviewedBy}`,
          ...coalescedDateBound(
            s.supplierInvoiceApprovalRequests.reviewedAt,
            s.supplierInvoiceApprovalRequests.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.supplierInvoiceApprovalRequests.id))
      .limit(SOURCE_ROW_CAP),
    // اعتمادُ استحقاق مسيّر — دفتر الأحداث الإلحاقيّ (payrollAccountingEvents) بشرطِ تطابق
    // revisionNo مع payrollRuns **الحاليّ** (مراجعة Codex الثانية على #984، تصحيحٌ لمحاولةٍ
    // أولى كانت تقارن كل حدثٍ تاريخيّ بعمودَي payrollRuns.createdBy/totalNet المتقلّبَين
    // بلا قيدٍ زمنيّ — فكانت تُسيء نسبة/تسعير مراجعاتٍ سابقة عدّلها معدٌّ لاحق):
    //   - `server/services/payroll/update.ts` يعيد كتابة `payrollRuns.createdBy` لآخر معدّلٍ
    //     ماليّ، فمقارنةُ حدثٍ قديم بهذا العمود الحاليّ قد تُسقط اعتماداً ذاتياً حقيقياً أو
    //     تنسبه خطأً لشخصٍ لم يعتمده.
    //   - `totalNet` الحاليّ قد يخصّ مراجعةً لاحقة، لا المراجعة التي وقع فيها ذلك الاعتماد.
    // تطابقُ revisionNo يحسم الالتباس: `reopenPayrollAccrualTx` يرفع revisionNo عند كل
    // إعادة فتحٍ، فطالما لم يتغيّر منذ الحدث، تبقى أعمدة payrollRuns الحالية مرآةً دقيقة
    // لتلك المراجعة بالذات — بلا حاجة للقطةٍ إضافية. **الأثر الجانبي المقصود**: مراجعةٌ
    // أُعيد فتحها ولم تُعتمَد مجدداً بعد (لا تزال مسودّة) لا تظهر مؤقتاً — وهذا صحيحٌ دلالياً
    // (لا اعتماد ذاتيّ "حاليّ" أثناء المسودّة)، وأدقّ من عرض بياناتٍ خاطئة.
    // ⚠️ الفجوة المتبقّية المقصودة: اعتمادٌ ذاتيٌّ من مراجعةٍ سابقةٍ استُبدلت بمراجعةٍ
    // أحدث (سواءٌ آلت الأحدث لاعتمادٍ ذاتيٍّ آخر أو لا تزال مسودّة) لا سبيل لعرضه بدقّة
    // بلا عمودَي لقطةٍ جديدين (maker/amount وقت الاعتماد) — تغييرٌ مخطّطيّ خارج نطاق هذا الـPR.
    // ⚠️ `createdAt` لا `occurredAt` للتاريخ (Codex): `occurredAt` هو تاريخ استحقاق الفترة
    // المحاسبية (accrualDate)، لا لحظة الاعتماد الفعلية — فلترة/عرضٌ به يُصنّف مسيّر آب
    // المُعتمَد في ٥ أيلول كأنه قرارُ آب، ويختفي من تدقيق أيلول.
    db
      .select({
        id: s.payrollRuns.id,
        period: s.payrollRuns.period,
        amount: s.payrollRuns.totalNet,
        branchId: s.payrollRuns.branchId,
        approvedBy: s.payrollAccountingEvents.createdBy,
        approvedAt: s.payrollAccountingEvents.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.payrollAccountingEvents)
      .innerJoin(
        s.payrollRuns,
        and(
          eq(s.payrollRuns.id, s.payrollAccountingEvents.runId),
          eq(s.payrollRuns.revisionNo, s.payrollAccountingEvents.revisionNo),
        ),
      )
      .leftJoin(s.users, eq(s.users.id, s.payrollAccountingEvents.createdBy))
      .where(
        and(
          eq(s.payrollAccountingEvents.eventKind, "ACCRUAL"),
          sql`${s.payrollAccountingEvents.createdBy} = ${s.payrollRuns.createdBy}`,
          ...singleDateBound(s.payrollAccountingEvents.createdAt, from, to),
        ),
      )
      .orderBy(desc(s.payrollAccountingEvents.id))
      .limit(SOURCE_ROW_CAP),
    // مسيّرٌ ذاتيّ الاعتماد **بلا** أيّ حدث ACCRUAL — حالةٌ حقيقية لا عطب (مراجعة Codex):
    // `approvePayrollAccrualTx` لا يكتب حدثاً إلا لبندٍ بمصروفٍ غير صفري
    // (`item.breakdown.expenseTotal.gt(0)`)، فمسيّرٌ كل موظّفيه بتعويضٍ صفريّ (فترة تطوّعية/
    // مجمَّدة) يبقى بلا أثرٍ في الدفتر الإلحاقيّ رغم أنّ عمودَي payrollRuns الحاليّين يثبتان
    // اعتماداً ذاتياً حقيقياً. الاستعلام أعلاه لا يلتقطه فيسقط من التقرير صامتاً؛ هذا يلتقط
    // تلك الحالة النادرة وحدها (LEFT JOIN + IS NULL على أيّ حدث للمراجعة الحالية).
    db
      .select({
        id: s.payrollRuns.id,
        period: s.payrollRuns.period,
        amount: s.payrollRuns.totalNet,
        branchId: s.payrollRuns.branchId,
        approvedBy: s.payrollRuns.approvedBy,
        approvedAt: s.payrollRuns.approvedAt,
        createdAt: s.payrollRuns.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.payrollRuns)
      .leftJoin(
        s.payrollAccountingEvents,
        and(
          eq(s.payrollAccountingEvents.runId, s.payrollRuns.id),
          eq(s.payrollAccountingEvents.revisionNo, s.payrollRuns.revisionNo),
          eq(s.payrollAccountingEvents.eventKind, "ACCRUAL"),
        ),
      )
      .leftJoin(s.users, eq(s.users.id, s.payrollRuns.approvedBy))
      .where(
        and(
          isNotNull(s.payrollRuns.approvedBy),
          sql`${s.payrollRuns.createdBy} = ${s.payrollRuns.approvedBy}`,
          isNull(s.payrollAccountingEvents.id),
          ...coalescedDateBound(s.payrollRuns.approvedAt, s.payrollRuns.createdAt, from, to),
        ),
      )
      .orderBy(desc(s.payrollRuns.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.payrollRuns.id,
        period: s.payrollRuns.period,
        amount: s.payrollRuns.totalNet,
        branchId: s.payrollRuns.branchId,
        paidBy: s.payrollRuns.paidBy,
        paidAt: s.payrollRuns.paidAt,
        createdAt: s.payrollRuns.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.payrollRuns)
      .leftJoin(s.users, eq(s.users.id, s.payrollRuns.paidBy))
      .where(
        and(
          eq(s.payrollRuns.status, "paid"),
          isNotNull(s.payrollRuns.paidBy),
          sql`${s.payrollRuns.createdBy} = ${s.payrollRuns.paidBy}`,
          ...coalescedDateBound(s.payrollRuns.paidAt, s.payrollRuns.createdAt, from, to),
        ),
      )
      .orderBy(desc(s.payrollRuns.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.employeeAdvanceRepaymentRequests.id,
        requestKind: s.employeeAdvanceRepaymentRequests.requestKind,
        amount: s.employeeAdvanceRepaymentRequests.amount,
        evidenceNote: s.employeeAdvanceRepaymentRequests.evidenceNote,
        branchId: s.employeeAdvanceRepaymentRequests.branchId,
        reviewedBy: s.employeeAdvanceRepaymentRequests.reviewedBy,
        reviewedAt: s.employeeAdvanceRepaymentRequests.reviewedAt,
        createdAt: s.employeeAdvanceRepaymentRequests.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.employeeAdvanceRepaymentRequests)
      .leftJoin(s.users, eq(s.users.id, s.employeeAdvanceRepaymentRequests.reviewedBy))
      .where(
        and(
          eq(s.employeeAdvanceRepaymentRequests.status, "APPROVED"),
          sql`${s.employeeAdvanceRepaymentRequests.createdBy} = ${s.employeeAdvanceRepaymentRequests.reviewedBy}`,
          ...coalescedDateBound(
            s.employeeAdvanceRepaymentRequests.reviewedAt,
            s.employeeAdvanceRepaymentRequests.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.employeeAdvanceRepaymentRequests.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.payrollRemittanceRequests.id,
        amount: s.payrollRemittanceRequests.requestedAmount,
        authorityName: s.payrollRemittanceRequests.authorityName,
        branchId: s.payrollRemittanceRequests.payingBranchId,
        approvedBy: s.payrollRemittanceRequests.approvedBy,
        approvedAt: s.payrollRemittanceRequests.approvedAt,
        createdAt: s.payrollRemittanceRequests.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.payrollRemittanceRequests)
      .leftJoin(s.users, eq(s.users.id, s.payrollRemittanceRequests.approvedBy))
      .where(
        and(
          isNotNull(s.payrollRemittanceRequests.approvedBy),
          sql`${s.payrollRemittanceRequests.createdBy} = ${s.payrollRemittanceRequests.approvedBy}`,
          ...coalescedDateBound(
            s.payrollRemittanceRequests.approvedAt,
            s.payrollRemittanceRequests.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.payrollRemittanceRequests.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.payrollRemittanceRequests.id,
        amount: s.payrollRemittanceRequests.requestedAmount,
        authorityName: s.payrollRemittanceRequests.authorityName,
        branchId: s.payrollRemittanceRequests.payingBranchId,
        paidBy: s.payrollRemittanceRequests.paidBy,
        paidAt: s.payrollRemittanceRequests.paidAt,
        createdAt: s.payrollRemittanceRequests.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.payrollRemittanceRequests)
      .leftJoin(s.users, eq(s.users.id, s.payrollRemittanceRequests.paidBy))
      .where(
        and(
          eq(s.payrollRemittanceRequests.status, "PAID"),
          isNotNull(s.payrollRemittanceRequests.paidBy),
          sql`${s.payrollRemittanceRequests.createdBy} = ${s.payrollRemittanceRequests.paidBy}`,
          ...coalescedDateBound(
            s.payrollRemittanceRequests.paidAt,
            s.payrollRemittanceRequests.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.payrollRemittanceRequests.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.employeeContracts.id,
        employeeId: s.employeeContracts.employeeId,
        employeeFirstName: s.employees.firstName,
        employeeLastName: s.employees.lastName,
        basicSalary: s.employeeContracts.basicSalary,
        allowances: s.employeeContracts.allowances,
        contractType: s.employeeContracts.contractType,
        branchId: s.employeeContracts.branchId,
        approvedById: s.employeeContracts.approvedById,
        approvedAt: s.employeeContracts.approvedAt,
        createdAt: s.employeeContracts.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.employeeContracts)
      .leftJoin(s.employees, eq(s.employees.id, s.employeeContracts.employeeId))
      .leftJoin(s.users, eq(s.users.id, s.employeeContracts.approvedById))
      .where(
        and(
          isNotNull(s.employeeContracts.approvedById),
          sql`${s.employeeContracts.createdById} = ${s.employeeContracts.approvedById}`,
          ...coalescedDateBound(
            s.employeeContracts.approvedAt,
            s.employeeContracts.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.employeeContracts.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.employeePromotions.id,
        employeeId: s.employeePromotions.employeeId,
        employeeFirstName: s.employees.firstName,
        employeeLastName: s.employees.lastName,
        employeeBranchId: s.employees.branchId,
        toTitle: s.employeePromotions.toTitle,
        toSalary: s.employeePromotions.toSalary,
        reason: s.employeePromotions.reason,
        approvedBy: s.employeePromotions.approvedBy,
        approvedAt: s.employeePromotions.approvedAt,
        createdAt: s.employeePromotions.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.employeePromotions)
      .leftJoin(s.employees, eq(s.employees.id, s.employeePromotions.employeeId))
      .leftJoin(s.users, eq(s.users.id, s.employeePromotions.approvedBy))
      .where(
        and(
          eq(s.employeePromotions.status, "approved"),
          isNotNull(s.employeePromotions.approvedBy),
          sql`${s.employeePromotions.createdBy} = ${s.employeePromotions.approvedBy}`,
          ...coalescedDateBound(
            s.employeePromotions.approvedAt,
            s.employeePromotions.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.employeePromotions.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.employeePenalties.id,
        employeeId: s.employeePenalties.employeeId,
        employeeFirstName: s.employees.firstName,
        employeeLastName: s.employees.lastName,
        decisionNumber: s.employeePenalties.decisionNumber,
        reason: s.employeePenalties.reason,
        deductionAmount: s.employeePenalties.deductionAmount,
        branchId: s.employeePenalties.branchId,
        approvedById: s.employeePenalties.approvedById,
        approvedAt: s.employeePenalties.approvedAt,
        createdAt: s.employeePenalties.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.employeePenalties)
      .leftJoin(s.employees, eq(s.employees.id, s.employeePenalties.employeeId))
      .leftJoin(s.users, eq(s.users.id, s.employeePenalties.approvedById))
      .where(
        and(
          sql`${s.employeePenalties.status} IN ('APPROVED', 'APPLIED')`,
          isNotNull(s.employeePenalties.approvedById),
          sql`${s.employeePenalties.createdById} = ${s.employeePenalties.approvedById}`,
          ...coalescedDateBound(
            s.employeePenalties.approvedAt,
            s.employeePenalties.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.employeePenalties.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.employeeSpotBonuses.id,
        employeeId: s.employeeSpotBonuses.employeeId,
        employeeFirstName: s.employees.firstName,
        employeeLastName: s.employees.lastName,
        amount: s.employeeSpotBonuses.amount,
        reason: s.employeeSpotBonuses.reason,
        branchId: s.employeeSpotBonuses.branchId,
        approvedById: s.employeeSpotBonuses.approvedById,
        approvedAt: s.employeeSpotBonuses.approvedAt,
        createdAt: s.employeeSpotBonuses.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.employeeSpotBonuses)
      .leftJoin(s.employees, eq(s.employees.id, s.employeeSpotBonuses.employeeId))
      .leftJoin(s.users, eq(s.users.id, s.employeeSpotBonuses.approvedById))
      .where(
        and(
          sql`${s.employeeSpotBonuses.status} IN ('APPROVED', 'PAID')`,
          isNotNull(s.employeeSpotBonuses.approvedById),
          sql`${s.employeeSpotBonuses.createdById} = ${s.employeeSpotBonuses.approvedById}`,
          ...coalescedDateBound(
            s.employeeSpotBonuses.approvedAt,
            s.employeeSpotBonuses.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.employeeSpotBonuses.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.employeeLoanRequests.id,
        employeeId: s.employeeLoanRequests.employeeId,
        employeeFirstName: s.employees.firstName,
        employeeLastName: s.employees.lastName,
        amount: s.employeeLoanRequests.amount,
        reason: s.employeeLoanRequests.reason,
        branchId: s.employeeLoanRequests.branchId,
        reviewedById: s.employeeLoanRequests.reviewedById,
        reviewedAt: s.employeeLoanRequests.reviewedAt,
        createdAt: s.employeeLoanRequests.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.employeeLoanRequests)
      .leftJoin(s.employees, eq(s.employees.id, s.employeeLoanRequests.employeeId))
      .leftJoin(s.users, eq(s.users.id, s.employeeLoanRequests.reviewedById))
      .where(
        and(
          sql`${s.employeeLoanRequests.status} IN ('APPROVED', 'DISBURSED')`,
          isNotNull(s.employeeLoanRequests.reviewedById),
          sql`${s.employeeLoanRequests.createdById} = ${s.employeeLoanRequests.reviewedById}`,
          ...coalescedDateBound(
            s.employeeLoanRequests.reviewedAt,
            s.employeeLoanRequests.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.employeeLoanRequests.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.employeeTransfers.id,
        employeeId: s.employeeTransfers.employeeId,
        employeeFirstName: s.employees.firstName,
        employeeLastName: s.employees.lastName,
        decisionNumber: s.employeeTransfers.decisionNumber,
        reason: s.employeeTransfers.reason,
        toBranchId: s.employeeTransfers.toBranchId,
        fromBranchId: s.employeeTransfers.fromBranchId,
        approvedById: s.employeeTransfers.approvedById,
        approvedAt: s.employeeTransfers.approvedAt,
        createdAt: s.employeeTransfers.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.employeeTransfers)
      .leftJoin(s.employees, eq(s.employees.id, s.employeeTransfers.employeeId))
      .leftJoin(s.users, eq(s.users.id, s.employeeTransfers.approvedById))
      .where(
        and(
          sql`${s.employeeTransfers.status} IN ('APPROVED', 'EFFECTIVE')`,
          isNotNull(s.employeeTransfers.approvedById),
          sql`${s.employeeTransfers.createdById} = ${s.employeeTransfers.approvedById}`,
          ...coalescedDateBound(
            s.employeeTransfers.approvedAt,
            s.employeeTransfers.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.employeeTransfers.id))
      .limit(SOURCE_ROW_CAP),
    db
      .select({
        id: s.employeeTerminations.id,
        employeeId: s.employeeTerminations.employeeId,
        employeeFirstName: s.employees.firstName,
        employeeLastName: s.employees.lastName,
        employeeBranchId: s.employees.branchId,
        terminationType: s.employeeTerminations.terminationType,
        settlement: s.employeeTerminations.settlement,
        reason: s.employeeTerminations.reason,
        recognizedBy: s.employeeTerminations.recognizedBy,
        recognizedAt: s.employeeTerminations.recognizedAt,
        createdAt: s.employeeTerminations.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.employeeTerminations)
      .leftJoin(s.employees, eq(s.employees.id, s.employeeTerminations.employeeId))
      .leftJoin(s.users, eq(s.users.id, s.employeeTerminations.recognizedBy))
      .where(
        and(
          eq(s.employeeTerminations.status, "completed"),
          isNotNull(s.employeeTerminations.recognizedBy),
          sql`${s.employeeTerminations.createdBy} = ${s.employeeTerminations.recognizedBy}`,
          ...coalescedDateBound(
            s.employeeTerminations.recognizedAt,
            s.employeeTerminations.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.employeeTerminations.id))
      .limit(SOURCE_ROW_CAP),
    // إقفال السنة المالية حين يكون منشئ طلب الإقفال هو نفسه منفّذ الإقفال.
    db
      .select({
        id: s.yearEndSnapshots.id,
        year: s.yearEndSnapshots.year,
        revision: s.yearEndSnapshots.revision,
        netProfit: s.yearEndSnapshots.netProfit,
        closedBy: s.yearEndSnapshots.closedBy,
        closedAt: s.yearEndSnapshots.closedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.yearEndSnapshots)
      .innerJoin(
        s.monthCloseCertificates,
        and(
          eq(s.monthCloseCertificates.yearEndSnapshotId, s.yearEndSnapshots.id),
          eq(s.monthCloseCertificates.kind, "YEAR_END"),
        ),
      )
      .innerJoin(
        s.monthCloseRequests,
        eq(s.monthCloseRequests.id, s.monthCloseCertificates.requestId),
      )
      .leftJoin(s.users, eq(s.users.id, s.yearEndSnapshots.closedBy))
      .where(
        and(
          sql`${s.monthCloseRequests.requestedBy} = ${s.yearEndSnapshots.closedBy}`,
          ...singleDateBound(s.yearEndSnapshots.closedAt, from, to),
        ),
      )
      .orderBy(desc(s.yearEndSnapshots.id))
      .limit(SOURCE_ROW_CAP),
    // إعادة فتح السنة المالية باعتماد ذاتي من المالك.
    db
      .select({
        id: s.yearEndReopenRequests.id,
        year: s.yearEndReopenRequests.year,
        reason: s.yearEndReopenRequests.reason,
        decidedBy: s.yearEndReopenRequests.decidedBy,
        decidedAt: s.yearEndReopenRequests.decidedAt,
        requestedAt: s.yearEndReopenRequests.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.yearEndReopenRequests)
      .leftJoin(s.users, eq(s.users.id, s.yearEndReopenRequests.decidedBy))
      .where(
        and(
          eq(s.yearEndReopenRequests.status, "APPROVED"),
          isNotNull(s.yearEndReopenRequests.decidedBy),
          sql`${s.yearEndReopenRequests.requestedBy} = ${s.yearEndReopenRequests.decidedBy}`,
          ...coalescedDateBound(
            s.yearEndReopenRequests.decidedAt,
            s.yearEndReopenRequests.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.yearEndReopenRequests.id))
      .limit(SOURCE_ROW_CAP),
    // استثناء الجرد اليومي الفائت المعتمد ذاتياً من المالك.
    db
      .select({
        id: s.cashMissedDailyCountExceptions.id,
        branchId: s.cashMissedDailyCountExceptions.branchId,
        businessDate: s.cashMissedDailyCountExceptions.businessDate,
        reason: s.cashMissedDailyCountExceptions.reason,
        reviewedByUserId: s.cashMissedDailyCountExceptions.reviewedByUserId,
        reviewedAt: s.cashMissedDailyCountExceptions.reviewedAt,
        requestedAt: s.cashMissedDailyCountExceptions.requestedAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.cashMissedDailyCountExceptions)
      .leftJoin(s.users, eq(s.users.id, s.cashMissedDailyCountExceptions.reviewedByUserId))
      .where(
        and(
          eq(s.cashMissedDailyCountExceptions.status, "APPROVED"),
          isNotNull(s.cashMissedDailyCountExceptions.reviewedByUserId),
          sql`${s.cashMissedDailyCountExceptions.requestedByUserId} = ${s.cashMissedDailyCountExceptions.reviewedByUserId}`,
          ...coalescedDateBound(
            s.cashMissedDailyCountExceptions.reviewedAt,
            s.cashMissedDailyCountExceptions.requestedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.cashMissedDailyCountExceptions.id))
      .limit(SOURCE_ROW_CAP),
    // اعتماد شهادة الزكاة ذاتياً.
    db
      .select({
        id: s.zakatAssessments.id,
        assessmentNumber: s.zakatAssessments.assessmentNumber,
        label: s.zakatAssessments.label,
        zakatDueAmount: s.zakatAssessments.zakatDueAmount,
        approvedBy: s.zakatAssessments.approvedBy,
        approvedAt: s.zakatAssessments.approvedAt,
        createdAt: s.zakatAssessments.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.zakatAssessments)
      .leftJoin(s.users, eq(s.users.id, s.zakatAssessments.approvedBy))
      .where(
        and(
          sql`${s.zakatAssessments.status} IN ('APPROVED', 'PARTIALLY_PAID', 'PAID')`,
          isNotNull(s.zakatAssessments.approvedBy),
          sql`${s.zakatAssessments.createdBy} = ${s.zakatAssessments.approvedBy}`,
          ...coalescedDateBound(
            s.zakatAssessments.approvedAt,
            s.zakatAssessments.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.zakatAssessments.id))
      .limit(SOURCE_ROW_CAP),
    // اعتماد مسيّر الصدقة الشهري ذاتياً.
    db
      .select({
        id: s.sadaqahMonthlyRuns.id,
        month: s.sadaqahMonthlyRuns.month,
        branchId: s.sadaqahMonthlyRuns.branchId,
        netPayable: s.sadaqahMonthlyRuns.netPayable,
        approvedBy: s.sadaqahMonthlyRuns.approvedBy,
        approvedAt: s.sadaqahMonthlyRuns.approvedAt,
        createdAt: s.sadaqahMonthlyRuns.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.sadaqahMonthlyRuns)
      .leftJoin(s.users, eq(s.users.id, s.sadaqahMonthlyRuns.approvedBy))
      .where(
        and(
          sql`${s.sadaqahMonthlyRuns.status} IN ('APPROVED', 'DISBURSED')`,
          isNotNull(s.sadaqahMonthlyRuns.approvedBy),
          sql`${s.sadaqahMonthlyRuns.createdBy} = ${s.sadaqahMonthlyRuns.approvedBy}`,
          ...coalescedDateBound(
            s.sadaqahMonthlyRuns.approvedAt,
            s.sadaqahMonthlyRuns.createdAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.sadaqahMonthlyRuns.id))
      .limit(SOURCE_ROW_CAP),
    // استهلاك المالك لموافقة ائتمان أصدرها بنفسه في فاتورة مبيعات.
    db
      .select({
        id: s.creditApprovals.id,
        branchId: s.creditApprovals.branchId,
        maxAmount: s.creditApprovals.maxAmount,
        notes: s.creditApprovals.notes,
        approvedBy: s.creditApprovals.approvedBy,
        consumedAt: s.creditApprovals.consumedAt,
        invoiceNumber: s.invoices.invoiceNumber,
        customerName: s.customers.name,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.creditApprovals)
      .innerJoin(s.invoices, eq(s.invoices.id, s.creditApprovals.consumedByInvoiceId))
      .leftJoin(s.customers, eq(s.customers.id, s.creditApprovals.customerId))
      .leftJoin(s.users, eq(s.users.id, s.creditApprovals.approvedBy))
      .where(
        and(
          isNotNull(s.creditApprovals.consumedByInvoiceId),
          sql`${s.creditApprovals.approvedBy} = ${s.invoices.createdBy}`,
          ...coalescedDateBound(
            s.creditApprovals.consumedAt,
            s.creditApprovals.approvedAt,
            from,
            to,
          ),
        ),
      )
      .orderBy(desc(s.creditApprovals.id))
      .limit(SOURCE_ROW_CAP),
    // اعتماد إيداع الدولار بالصيرفة ذاتياً من المالك.
    db
      .select({
        id: s.exchangeTransactions.id,
        txnNumber: s.exchangeTransactions.txnNumber,
        branchId: s.exchangeTransactions.branchId,
        iqdAmount: s.exchangeTransactions.iqdAmount,
        usdAmount: s.exchangeTransactions.usdAmount,
        notes: s.exchangeTransactions.notes,
        createdBy: s.exchangeTransactions.createdBy,
        decidedAt: s.auditLogs.createdAt,
        approverName: s.users.name,
        approverUsername: s.users.username,
        approverEmail: s.users.email,
      })
      .from(s.exchangeTransactions)
      .innerJoin(
        s.auditLogs,
        and(
          eq(s.auditLogs.action, "exchange.approveDeposit"),
          eq(s.auditLogs.entityType, "exchangeTransaction"),
          sql`${s.auditLogs.entityId} REGEXP '^[1-9][0-9]*$' AND CAST(${s.auditLogs.entityId} AS UNSIGNED) = ${s.exchangeTransactions.id}`,
          sql`${s.auditLogs.userId} = ${s.exchangeTransactions.createdBy}`,
        ),
      )
      .leftJoin(s.users, eq(s.users.id, s.exchangeTransactions.createdBy))
      .where(
        and(
          eq(s.exchangeTransactions.type, "DEPOSIT"),
          eq(s.exchangeTransactions.currency, "USD"),
          eq(s.exchangeTransactions.status, "ACTIVE"),
          isNotNull(s.exchangeTransactions.createdBy),
          ...singleDateBound(s.auditLogs.createdAt, from, to),
        ),
      )
      .orderBy(desc(s.exchangeTransactions.id))
      .limit(SOURCE_ROW_CAP),
  ]);

  const records: SelfApprovalRecord[] = [];
  const DIR_LABEL: Record<"IN" | "OUT", string> = { IN: "سند قبض", OUT: "سند صرف" };

  for (const row of receiptRows) {
    const isExpense = row.expenseId != null;
    const isWorkOrderRefund = row.workOrderId != null;
    const kind: SelfApprovalKind = isExpense
      ? "expense"
      : isWorkOrderRefund
        ? "workOrderRefund"
        : "voucher";
    records.push({
      kind,
      kindLabel: isExpense || isWorkOrderRefund ? SELF_APPROVAL_KIND_LABEL_AR[kind] : DIR_LABEL[row.direction as "IN" | "OUT"],
      id: Number(row.id),
      subject:
        (isWorkOrderRefund && row.workOrderNumber) ||
        row.voucherNumber ||
        `${row.direction === "IN" ? "قبض" : "صرف"} #${row.id}`,
      detail: isExpense
        ? [row.expenseDescription, row.expensePayee].filter(Boolean).join(" · ") || null
        : row.description || row.counterpartyName || null,
      amount: row.amount,
      direction: row.direction as "IN" | "OUT",
      actorUserId: Number(row.approvedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: isWorkOrderRefund && row.workOrderId ? `/work-orders/${row.workOrderId}` : "/vouchers",
    });
  }

  for (const row of supplierPaymentRows) {
    records.push({
      kind: "supplierPayment",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.supplierPayment,
      id: Number(row.id),
      subject: row.supplierName ? `سداد مورّد — ${row.supplierName}` : `سداد مورّد #${row.id}`,
      detail: row.reason,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.reviewedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.requestedAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/purchases/supplier-payments",
    });
  }

  for (const row of supplierPaymentRefundRows) {
    records.push({
      kind: "supplierPaymentRefund",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.supplierPaymentRefund,
      id: Number(row.id),
      subject: `استرداد سداد مورّد #${row.id}`,
      detail: row.reason,
      amount: row.amount,
      direction: "IN",
      actorUserId: Number(row.reviewedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.requestedAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/purchases/supplier-payments",
    });
  }

  for (const row of purchaseChargeRows) {
    const isReversal = row.kind === "REVERSE";
    const kind: SelfApprovalKind = isReversal ? "purchaseChargeReversal" : "purchaseCharge";
    records.push({
      kind,
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR[kind],
      id: Number(row.id),
      subject: row.chargeNumber || `مصروف شراء #${row.id}`,
      detail: null,
      amount: row.amount,
      direction: isReversal ? "IN" : "OUT",
      actorUserId: Number(row.reviewedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.requestedAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/purchases/charges",
    });
  }

  for (const row of purchaseReturnRows) {
    records.push({
      kind: "purchaseReturn",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.purchaseReturn,
      id: Number(row.id),
      subject: `مرتجع شراء #${row.id}`,
      detail: row.reason,
      amount: row.amount,
      direction: "IN",
      actorUserId: Number(row.reviewedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.requestedAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/returns?tab=purchases",
    });
  }

  for (const row of purchaseReturnReversalRows) {
    records.push({
      kind: "purchaseReturnReversal",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.purchaseReturnReversal,
      id: Number(row.id),
      subject: row.returnNumber ? `عكس ${row.returnNumber}` : `عكس مرتجع شراء #${row.id}`,
      detail: null,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.reviewedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.requestedAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/returns?tab=purchases",
    });
  }

  // ⚠️ `href: "/purchases"` لكلا الحلقتين التاليتين — لا شاشةً مُخصَّصة بعد: اكتشافٌ عرضيّ
  // (٤/٩/٢٦) أنّ `decideGoodsReceiptReversal`/`decideSupplierInvoiceApproval` غيرُ
  // مُوصَّلتين بأيّ إجراء tRPC (لا مستدعيَ في server/routers/** سوى الاختبارات)، فلا مسار
  // UI يُنشئ صفّاً هنا اليوم. الاستعلامان أعلاه صحيحان ومُختبَران فعلياً (إدراجٌ مباشر)
  // تحسّباً ليوم تُوصَّل فيه الشاشة — لا تُصلح الفجوة هنا، خارج نطاق هذه الشريحة.
  for (const row of goodsReceiptReversalRows) {
    records.push({
      kind: "goodsReceiptReversal",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.goodsReceiptReversal,
      id: Number(row.id),
      subject: row.receiptNumber ? `عكس ${row.receiptNumber}` : `عكس استلام #${row.id}`,
      detail: null,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.reviewedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.requestedAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/purchases",
    });
  }

  for (const row of supplierInvoiceReversalRows) {
    records.push({
      kind: "supplierInvoiceReversal",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.supplierInvoiceReversal,
      id: Number(row.id),
      subject: row.invoiceNumber ? `عكس فاتورة ${row.invoiceNumber}` : `عكس فاتورة مورّد #${row.id}`,
      detail: null,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.reviewedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.requestedAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/purchases",
    });
  }

  // حدثٌ واحدٌ لكل مسيّر — الأحداث بند-موظّفٍ فرديّة (JOIN على revisionNo الحاليّ يضمن أنها
  // كلّها لنفس المراجعة)، فتُطوى هنا بأوّل حدثٍ فقط. seenAccrual تُشارَك مع مصدر الاستثناء
  // الصفريّ التالي كي لا يظهر نفس المسيّر مرّتين لو تغيّرت الحالة أثناء القراءتين.
  const seenAccrual = new Set<number>();
  for (const row of payrollAccrualRows) {
    if (seenAccrual.has(Number(row.id))) continue;
    seenAccrual.add(Number(row.id));
    records.push({
      kind: "payrollAccrualApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.payrollAccrualApproval,
      id: Number(row.id),
      subject: `مسيّر ${row.period}`,
      detail: null,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.approvedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/hr?tab=payroll",
    });
  }

  for (const row of payrollAccrualZeroCompRows) {
    if (seenAccrual.has(Number(row.id))) continue;
    seenAccrual.add(Number(row.id));
    records.push({
      kind: "payrollAccrualApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.payrollAccrualApproval,
      id: Number(row.id),
      subject: `مسيّر ${row.period}`,
      detail: null,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.approvedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/hr?tab=payroll",
    });
  }

  for (const row of payrollPaidRows) {
    records.push({
      kind: "payrollNetPayment",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.payrollNetPayment,
      id: Number(row.id),
      subject: `مسيّر ${row.period}`,
      detail: null,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.paidBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.paidAt ?? row.createdAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/hr?tab=payroll",
    });
  }

  for (const row of advanceRepaymentRows) {
    const isReturn = row.requestKind === "RETURN";
    const kind: SelfApprovalKind = isReturn ? "advanceRepaymentReturn" : "advanceRepayment";
    records.push({
      kind,
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR[kind],
      id: Number(row.id),
      subject: isReturn ? `إرجاع تقسيط سلفة #${row.id}` : `تقسيط سلفة #${row.id}`,
      detail: row.evidenceNote,
      amount: row.amount,
      direction: isReturn ? "OUT" : "IN",
      actorUserId: Number(row.reviewedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.createdAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/hr?tab=advances",
    });
  }

  for (const row of remittanceApprovedRows) {
    records.push({
      kind: "payrollRemittanceApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.payrollRemittanceApproval,
      id: Number(row.id),
      subject: row.authorityName || `تحويل استقطاعات #${row.id}`,
      detail: null,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.approvedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/hr?tab=payroll",
    });
  }

  for (const row of remittancePaidRows) {
    records.push({
      kind: "payrollRemittancePayment",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.payrollRemittancePayment,
      id: Number(row.id),
      subject: row.authorityName || `تحويل استقطاعات #${row.id}`,
      detail: null,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.paidBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.paidAt ?? row.createdAt,
      branchId: row.branchId == null ? null : Number(row.branchId),
      branchName: row.branchId == null ? null : (branchName.get(Number(row.branchId)) ?? null),
      href: "/hr?tab=payroll",
    });
  }

  const empLabel = (first?: string | null, last?: string | null, id?: number | null) =>
    `${first ?? ""} ${last ?? ""}`.trim() || `موظف #${id ?? 0}`;

  for (const row of hrContractRows) {
    const pkg = money(row.basicSalary ?? 0).plus(money(row.allowances ?? 0));
    const bId = row.branchId == null ? null : Number(row.branchId);
    records.push({
      kind: "hrContractApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.hrContractApproval,
      id: Number(row.id),
      subject: `عقد ${empLabel(row.employeeFirstName, row.employeeLastName, row.employeeId)}`,
      detail: row.contractType,
      amount: pkg.gt(0) ? toDbMoney(pkg) : null,
      direction: "OUT",
      actorUserId: Number(row.approvedById),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: `/hr/employees/${row.employeeId}`,
    });
  }

  for (const row of hrPromotionRows) {
    const bId = row.employeeBranchId == null ? null : Number(row.employeeBranchId);
    records.push({
      kind: "hrPromotionApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.hrPromotionApproval,
      id: Number(row.id),
      subject: `ترقية ${empLabel(row.employeeFirstName, row.employeeLastName, row.employeeId)}`,
      detail: row.toTitle || row.reason,
      amount: row.toSalary ?? null,
      direction: "OUT",
      actorUserId: Number(row.approvedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: "/hr?tab=promotions",
    });
  }

  for (const row of hrPenaltyRows) {
    const bId = row.branchId == null ? null : Number(row.branchId);
    records.push({
      kind: "hrPenaltyApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.hrPenaltyApproval,
      id: Number(row.id),
      subject: `عقوبة ${row.decisionNumber} — ${empLabel(row.employeeFirstName, row.employeeLastName, row.employeeId)}`,
      detail: row.reason,
      amount: money(row.deductionAmount).gt(0) ? row.deductionAmount : null,
      direction: "IN",
      actorUserId: Number(row.approvedById),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: `/hr/employees/${row.employeeId}`,
    });
  }

  for (const row of hrSpotBonusRows) {
    const bId = row.branchId == null ? null : Number(row.branchId);
    records.push({
      kind: "hrSpotBonusApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.hrSpotBonusApproval,
      id: Number(row.id),
      subject: `مكافأة ${empLabel(row.employeeFirstName, row.employeeLastName, row.employeeId)}`,
      detail: row.reason,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.approvedById),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: `/hr/employees/${row.employeeId}`,
    });
  }

  for (const row of hrLoanRows) {
    const bId = row.branchId == null ? null : Number(row.branchId);
    records.push({
      kind: "hrLoanApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.hrLoanApproval,
      id: Number(row.id),
      subject: `طلب سلفة #${row.id} — ${empLabel(row.employeeFirstName, row.employeeLastName, row.employeeId)}`,
      detail: row.reason,
      amount: row.amount,
      direction: "OUT",
      actorUserId: Number(row.reviewedById),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.createdAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: "/hr?tab=advances",
    });
  }

  for (const row of hrTransferRows) {
    const bId = row.toBranchId != null ? Number(row.toBranchId) : row.fromBranchId != null ? Number(row.fromBranchId) : null;
    records.push({
      kind: "hrTransferApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.hrTransferApproval,
      id: Number(row.id),
      subject: `نقل ${row.decisionNumber} — ${empLabel(row.employeeFirstName, row.employeeLastName, row.employeeId)}`,
      detail: row.reason,
      amount: null,
      direction: "OUT",
      actorUserId: Number(row.approvedById),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: `/hr/employees/${row.employeeId}`,
    });
  }

  for (const row of hrTerminationRows) {
    const bId = row.employeeBranchId == null ? null : Number(row.employeeBranchId);
    records.push({
      kind: "hrTerminationRecognition",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.hrTerminationRecognition,
      id: Number(row.id),
      subject: `إنهاء خدمة ${empLabel(row.employeeFirstName, row.employeeLastName, row.employeeId)}`,
      detail: row.terminationType || row.reason,
      amount: row.settlement,
      direction: "OUT",
      actorUserId: Number(row.recognizedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.recognizedAt ?? row.createdAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: "/hr?tab=promotions&sub=terminations",
    });
  }

  for (const row of yearEndCloseRows) {
    records.push({
      kind: "yearEndClose",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.yearEndClose,
      id: Number(row.id),
      subject: `إقفال سنة ${row.year} (مراجعة ${row.revision})`,
      detail: null,
      amount: row.netProfit,
      direction: money(row.netProfit).gte(0) ? "IN" : "OUT",
      actorUserId: Number(row.closedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.closedAt,
      branchId: null,
      branchName: null,
      href: "/year-end",
    });
  }

  for (const row of yearEndReopenRows) {
    records.push({
      kind: "yearEndReopen",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.yearEndReopen,
      id: Number(row.id),
      subject: `فتح سنة ${row.year} (طلب #${row.id})`,
      detail: row.reason,
      amount: null,
      direction: "OUT",
      actorUserId: Number(row.decidedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.decidedAt ?? row.requestedAt,
      branchId: null,
      branchName: null,
      href: "/year-end",
    });
  }

  for (const row of missedDailyCountRows) {
    const bId = row.branchId == null ? null : Number(row.branchId);
    records.push({
      kind: "missedDailyCountException",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.missedDailyCountException,
      id: Number(row.id),
      subject: `استثناء جرد ${row.businessDate}`,
      detail: row.reason,
      amount: null,
      direction: "OUT",
      actorUserId: Number(row.reviewedByUserId),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.reviewedAt ?? row.requestedAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: "/treasury",
    });
  }

  for (const row of zakatAssessmentRows) {
    records.push({
      kind: "zakatAssessment",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.zakatAssessment,
      id: Number(row.id),
      subject: row.assessmentNumber || `زكاة #${row.id}`,
      detail: row.label,
      amount: row.zakatDueAmount,
      direction: "OUT",
      actorUserId: Number(row.approvedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: null,
      branchName: null,
      href: "/zakat-sadaqah",
    });
  }

  for (const row of sadaqahRunRows) {
    const bId = row.branchId == null ? null : Number(row.branchId);
    records.push({
      kind: "sadaqahMonthlyRun",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.sadaqahMonthlyRun,
      id: Number(row.id),
      subject: `مسيّر صدقة ${row.month}`,
      detail: null,
      amount: row.netPayable,
      direction: "OUT",
      actorUserId: Number(row.approvedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.approvedAt ?? row.createdAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: "/zakat-sadaqah",
    });
  }

  for (const row of creditApprovalRows) {
    const bId = row.branchId == null ? null : Number(row.branchId);
    records.push({
      kind: "creditApproval",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.creditApproval,
      id: Number(row.id),
      subject: row.invoiceNumber ? `موافقة ائتمان للفاتورة ${row.invoiceNumber}` : `موافقة ائتمان #${row.id}`,
      detail: [row.customerName, row.notes].filter(Boolean).join(" · ") || null,
      amount: row.maxAmount,
      direction: "OUT",
      actorUserId: Number(row.approvedBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.consumedAt ?? new Date(),
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: "/credit-approvals",
    });
  }

  for (const row of exchangeUsdDepositRows) {
    const bId = row.branchId == null ? null : Number(row.branchId);
    records.push({
      kind: "exchangeUsdDeposit",
      kindLabel: SELF_APPROVAL_KIND_LABEL_AR.exchangeUsdDeposit,
      id: Number(row.id),
      subject: row.txnNumber || `إيداع صيرفة #${row.id}`,
      detail: [row.usdAmount ? `${row.usdAmount}$` : null, row.notes].filter(Boolean).join(" · ") || null,
      amount: row.iqdAmount,
      direction: "OUT",
      actorUserId: Number(row.createdBy),
      actorName: displayName({ name: row.approverName, username: row.approverUsername, email: row.approverEmail }),
      decidedAt: row.decidedAt,
      branchId: bId,
      branchName: bId == null ? null : (branchName.get(bId) ?? null),
      href: "/exchange",
    });
  }

  records.sort((a, b) => money(b.amount ?? 0).comparedTo(money(a.amount ?? 0)));
  return records;
}
