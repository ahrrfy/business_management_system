// تقرير مطابقة إقفال اليوم للنقد (Cash Day-Close Reconciliation) — للقراءة فقط.
// يوازن نقد الدرج لكل وردية في **يوم عمل** (يوم UTC عبر businessDay) وفرعٍ من ثلاث زوايا:
//   المتوقَّع (محسوبٌ من الدفتر) مقابل المعدود (نقد الإغلاق) مقابل الفرق (drift).
//
// ── مصدر الحقيقة للمتوقَّع = نفس صيغة shiftService.computeExpectedCash بالضبط ──
//   expected = openingBalance + Σ(IN, CASH, DRAWER) − Σ(OUT, CASH, DRAWER بلا تسليمات الخزينة)
//   ⇒ يساوي shifts.expectedCash المخزَّن عند الإغلاق حرفياً، و drift = counted − expected = shifts.variance.
//   نُظهر أيضاً القيمتَين المخزَّنتَين (storedExpected/storedVariance) لتأكيد التطابق بصرياً.
//
// ⚠️ تسليمات الخزينة (handover — receipts.referenceNumber LIKE 'CH-%') **لا تُطرَح من المتوقَّع**:
//   إنها نقلٌ للنقد المعدود إلى الخزينة الإدارية **بعد** العدّ (closeShift يحسب expected أولاً ثم
//   يُنشئ سند التسليم — راجع shiftService.closeShift: computeExpectedCash يسبق createHandover).
//   طرحُها من المتوقَّع بينما «المعدود» هو الدرج الكامل قبل التسليم = فائضٌ وهميٌّ بمقدار التسليم.
//   لذا تُعرَض منفصلةً («خرج إلى العهدة») مع «المتبقّي في الدرج» = المعدود − التسليمات.
//
// النقد فقط: paymentMethod='CASH' وcashBucket='DRAWER' (تُستبعَد البطاقة/التحويل والخزينة الإدارية).
// لا فلتر receiptStatus — العكوس تُصافَر بإيصالٍ تعويضيّ IN (مطابقةً حرفيةً لـcomputeExpectedCash).
// كل الأموال عبر decimal.js (money/toDbMoney) — ممنوع Number/parseFloat على المال (§٥).
// نطاق اليوم عبر businessDay.utcDayRange (نطاق نصف مفتوح [00:00, +يوم)) — لا بناء Date محليّ
//   (حارس check:date-boundaries). المصدر الوحيد لحدّ اليوم.
//
// السحب النقديّ أثناء الوردية (cash drop, referenceNumber LIKE 'CD-%' — cashDropService): يقع
//   **أثناء** الوردية فيُدرَج في computeExpectedCash (يُنقِص المتوقَّع) والنقد المعدود يُنقِص بالمثل ⇒
//   الفرق لا يتأثّر. يُصنَّف في دلو cashDrops (ضمن الخارج التشغيليّ)، خلافاً لتسليم الإغلاق CH.
import { and, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, ne, notExists, notInArray, notLike, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  accountingEntries,
  branches,
  cashTransfers,
  cashCustodyCounts,
  customers,
  expenseCategories,
  expenses,
  invoices,
  purchaseCharges,
  receipts,
  shifts,
  suppliers,
  users,
  voucherCategories,
  workOrders,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { logger } from "../logger";
import { utcDayRange } from "./businessDay";
import {
  DAY_CLOSE_CARRYOVER_IN_LABEL,
  formatDayCloseCarryoverOutLabel,
  isCrossDayShiftCarryover,
} from "@shared/shiftCarryover";
import { MATERIALIZED_RECEIPT_STATUSES, materializedDrawerCashConditions } from "./cash/cashAvailability";
import {
  isSaleCorrectionBookReversalNote,
  notNettedSaleCorrectionReversalDrizzleSql,
} from "./cash/bookReversalNetting";
import { SHIFT_FLOAT_CONTRACT_CUTOFF } from "./cash/shiftFloatContract";
import {
  isPotentialCashCustodyRecipient,
  type CashCustodyVisibilityActor,
} from "./cash/custodyBlindCount";
import { money, toDbMoney } from "./money";
import { expenseBucketLabel } from "../../shared/expenseCategories";
import { classifyHrReceipt } from "./hr/receiptClassification";
import { withTx } from "./tx";

/** تفصيل حركة نقدية واحدة في درج الوردية (لتوضيح مصدر الإيراد ومستفيد المصروف). */
export interface DayCloseShiftMovementItem {
  id: number;
  direction: "IN" | "OUT";
  categoryType:
    | "SALE"
    | "COLLECTION"
    | "OTHER_IN"
    | "RETURN"
    | "EXPENSE"
    | "CASH_DROP"
    | "HANDOVER"
    | "OTHER_OUT";
  categoryLabel: string;
  amount: string;
  referenceNumber: string | null;
  voucherNumber: string | null;
  partyName: string | null;      // من أين جاء الإيراد / لمن صُرف المصروف
  payee: string | null;          // جهة الصرف المحددة
  description: string | null;    // البيان وسبب الحركة
  classification: string | null; // فئة المصروف أو نوع البيع
  documentNumber: string | null; // رقم الفاتورة أو أمر الشغل أو السند
  createdAt: Date | string;
  createdByName: string | null;
}

/** سطر مطابقة وردية واحدة. كل الحقول المالية نصّية decimal(15,2). */
export interface DayCloseShiftLine {
  shiftId: number;
  branchId: number;
  branchName: string | null;
  userId: number;
  userName: string | null;
  shiftType: "RETAIL" | "RECEPTION" | "PRINT_SERVICES";
  status: "OPEN" | "CLOSED";
  openedAt: Date | string;
  closedAt: Date | string | null;
  /** الرصيد الافتتاحي (بداية الوردية). */
  opening: string;
  // ── الداخل (IN, نقد, درج) ──
  salesCash: string;        // مبيعات نقدية (إيصال مرتبط بفاتورة، بلا رقم سند)
  collectionsCash: string;  // تحصيلات نقدية (سندات قبض RV)
  otherIn: string;          // مقبوضات أخرى (عربون أمر شغل…) — الباقي المتبقّي من cashIn
  cashIn: string;           // = salesCash + collectionsCash + otherIn
  // ── الخارج التشغيليّ (OUT, نقد, درج — يؤثّر على المتوقَّع) ──
  returnsCash: string;      // مرتجعات نقدية (استرداد مرتبط بفاتورة)
  expensesCash: string;     // مصروفات/سندات صرف نقدية (PV أو مصروف مرتبط)
  otherOut: string;         // مصروفات أخرى — الباقي التشغيليّ
  operatingOut: string;     // = returnsCash + expensesCash + otherOut = cashOut − handoversCash
  // ── تسليم الخزينة (لا يؤثّر على المتوقَّع — يُعرَض منفصلاً) ──
  handoversCash: string;    // خرج من الدرج إلى عهدة إغلاق (CH-…)؛ لا يعني أن الخزينة قبلته
  cashDrops: string;        // خطاف شريحة لاحقة (السحب أثناء الوردية) — صفر حالياً
  // ── المطابقة ──
  expected: string;         // opening + cashIn − operatingOut  (== storedExpectedCash)
  counted: string | null;   // shifts.countedCash (null لوردية مفتوحة)
  drift: string | null;     // counted − expected (== storedVariance)؛ +فائض / −عجز
  retainedInDrawer: string | null; // counted − handoversCash (النقد المتبقّي فعلاً بعد التسليم)
  // ── القيم المخزَّنة (تأكيد التطابق مع Z-report) ──
  storedExpectedCash: string | null;
  storedVariance: string | null;
  /** وردية فُتحت في يوم سابق وأُغلقت وسُلّم نقدها الفعلي للخزينة في هذا اليوم. */
  isCrossDayCarryover?: boolean;
  carryoverLabel?: string | null;
  // ── تفاصيل الحركات الفردية (من أين جاء الإيراد ولمن صُرف المصروف) ──
  movements: DayCloseShiftMovementItem[];
}

/** إحالة مرجعية غير مزدوجة الحساب في يوم الفتح الأصلي لوردية أُغلقت في يوم لاحق. */
export interface DayCloseCarryoverReference {
  shiftId: number;
  branchId: number;
  branchName: string | null;
  userId: number;
  userName: string | null;
  shiftType: "RETAIL" | "RECEPTION" | "PRINT_SERVICES";
  status: "OPEN" | "CLOSED";
  openedAt: Date | string;
  closedAt: Date | string | null;
  referenceKind: "CLOSED_LATER" | "STILL_OPEN_FROM_PRIOR_DAY";
  label: string;
}

/** ملخص حركات النقد المباشرة (الخزينة أو خارج الورديات المفتوحة). */
export interface DayCloseDirectSummary {
  salesCash: string;
  collectionsCash: string;
  otherIn: string;
  cashIn: string;
  returnsCash: string;
  expensesCash: string;
  otherOut: string;
  operatingOut: string;
  netCash: string;
  receiptCount: number;
}

export interface DayCloseTotals {
  shiftCount: number;
  openCount: number;
  closedCount: number;
  /**
   * إجماليات الأدراج/الورديات فقط. لا تدخل فيها حركات الخزينة المباشرة؛
   * فهي متاحة صراحةً تحت directOperations والحقول direct* أدناه.
   */
  opening: string;
  salesCash: string;
  collectionsCash: string;
  otherIn: string;
  cashIn: string;
  returnsCash: string;
  expensesCash: string;
  otherOut: string;
  operatingOut: string;
  handoversCash: string;
  cashDrops: string;
  expected: string;  // opening + cashIn - operatingOut للورديات فقط
  counted: string;   // Σ المعدود (الورديات المغلقة فقط)
  drift: string;     // Σ الفرق (الورديات المغلقة فقط)
  retainedInDrawer: string;
  closedExpected: string;
  openRunningExpected: string;
  /** النقد الموجود الآن في الأدراج فقط: المتبقّي من المغلقة + الجاري في المفتوحة. */
  physicalDrawerCash: string;
  // تفكيك المقبوضات/المصروفات المباشرة (الخزينة/خارج الورديات)
  directSalesCash: string;
  directCollectionsCash: string;
  directOtherIn: string;
  directCashIn: string;
  directReturnsCash: string;
  directExpensesCash: string;
  directOtherOut: string;
  directOperatingOut: string;
  directNetCash: string;
  // مبالغ الورديات وحدها
  shiftSalesCash: string;
  shiftCollectionsCash: string;
  shiftCashIn: string;
  shiftOperatingOut: string;
  shiftExpected: string;
}

export interface DayCloseReconciliationResult {
  date: string;
  branchId: number | null;
  shifts: DayCloseShiftLine[];
  /** إحالات مرجعية للورديات العابرة للأيام (لا تدخل مجاميع اليوم لمنع الازدواج المحاسبي). */
  carryoverReferences: DayCloseCarryoverReference[];
  /** ورديات محجوبة عن مستلم محتمل حتى يثبّت أول عدّ أعمى للعهدة. */
  withheldBlindCountShiftCount: number;
  directOperations: DayCloseDirectSummary;
  totals: DayCloseTotals;
  balancedCount: number; // ورديات مغلقة فرقها = صفر
  driftCount: number;    // ورديات مغلقة فرقها ≠ صفر
  overCount: number;     // فائض (drift > 0)
  shortCount: number;    // عجز (drift < 0)
  /** ش٦ — بنود الاستقبال في إقفال اليوم: عرابين معلّقة (لقطة حاضرة لا يوم) + خصم كل موظف. */
  directMovements: { count: number; net: string; in: string; out: string; details: Array<{ id: number; time: string; userName: string | null; direction: 'IN' | 'OUT'; amount: string; description: string; }>; };
  receptionExtras: {
    /** مسوّدات OPEN مموّلة الآن — مالُ زبائن محتجزٌ بلا مستندٍ نهائيّ (عرابين غير مُسلَّمة). */
    fundedDrafts: { count: number; heldNet: string };
    /** متوسّط الخصم اليدويّ (رأس الفاتورة) لكل موظفٍ لفواتير اليوم — بحدود بيانات الرأس. */
    discountByUser: Array<{
      userId: number | null;
      userName: string;
      invoiceCount: number;
      subtotal: string;
      manualDiscount: string;
      avgRatePct: string;
    }>;
  };
  /** موضع النقد النهائي، لا حجم الحركة خلال اليوم. يُحجب إن تعذّر إثبات رقم كامل. */
  cashPosition: {
    branchCount: number;
    expectedTreasuryCash: string;
    expectedDrawersCash: string;
    cashInTransit: string;
    expectedCashOnHand: string;
    isReadyForFinalCount: boolean;
  } | null;
  /** أسماء الأقسام المساعدة التي فشل تحميلها بدل إظهارها أصفاراً صامتة (C4). */
  failedSections: string[];
}

interface ReceiptAgg {
  cashIn: string;
  cashOut: string;
  salesCash: string;
  collectionsCash: string;
  handoversCash: string;
  cashDropsCash: string;
  expensesCash: string;
  returnsCash: string;
}

/**
 * تقرير مطابقة إقفال اليوم لفرعٍ (أو كل الفروع) في يوم عملٍ واحد.
 * @param opts.date تاريخ اليوم YYYY-MM-DD (يوم UTC).
 * @param opts.branchId فرعٌ محدّد، أو undefined لكل الفروع (يفرضه الراوتر بعزلٍ صارم).
 */
export async function getDayCloseReconciliation(opts: {
  date: string;
  branchId?: number;
  actor?: CashCustodyVisibilityActor;
}): Promise<DayCloseReconciliationResult> {
  const emptyDirectSummary: DayCloseDirectSummary = {
    salesCash: "0.00",
    collectionsCash: "0.00",
    otherIn: "0.00",
    cashIn: "0.00",
    returnsCash: "0.00",
    expensesCash: "0.00",
    otherOut: "0.00",
    operatingOut: "0.00",
    netCash: "0.00",
    receiptCount: 0,
  };

  const emptyTotals: DayCloseTotals = {
    shiftCount: 0, openCount: 0, closedCount: 0,
    opening: "0.00", salesCash: "0.00", collectionsCash: "0.00", otherIn: "0.00", cashIn: "0.00",
    returnsCash: "0.00", expensesCash: "0.00", otherOut: "0.00", operatingOut: "0.00",
    handoversCash: "0.00", cashDrops: "0.00", expected: "0.00", counted: "0.00", drift: "0.00",
    retainedInDrawer: "0.00", closedExpected: "0.00", openRunningExpected: "0.00", physicalDrawerCash: "0.00",
    directSalesCash: "0.00", directCollectionsCash: "0.00", directOtherIn: "0.00", directCashIn: "0.00",
    directReturnsCash: "0.00", directExpensesCash: "0.00", directOtherOut: "0.00", directOperatingOut: "0.00",
    directNetCash: "0.00",
    shiftSalesCash: "0.00", shiftCollectionsCash: "0.00", shiftCashIn: "0.00",
    shiftOperatingOut: "0.00", shiftExpected: "0.00",
  };
  const base: DayCloseReconciliationResult = {
    date: opts.date,
    branchId: opts.branchId ?? null,
    shifts: [],
    carryoverReferences: [],
    withheldBlindCountShiftCount: 0,
    directOperations: emptyDirectSummary,
    totals: emptyTotals,
    balancedCount: 0, driftCount: 0, overCount: 0, shortCount: 0,
    directMovements: { count: 0, net: '0.00', in: '0.00', out: '0.00', details: [] },
    receptionExtras: { fundedDrafts: { count: 0, heldNet: "0.00" }, discountByUser: [] },
    cashPosition: null,
    failedSections: [],
  };

  const connection = getDb();
  if (!connection) return base;

  // كل أرقام التقرير تُقرأ من لقطةٍ واحدة؛ وإلا قد تجمع الاستعلامات المتعددة
  // حالاتٍ ماليةً من لحظات مختلفة أثناء ترحيل متزامن.
  return withTx(async (db) => {

  // نطاق اليوم التجاريّ [start, endExclusive) على openedAt (اتّساقاً مع بقية تقارير الخزينة).
  const { start, endExclusive } = utcDayRange(opts.date, opts.date);

  const eventAt = receipts.cashEventAt;
  const custodyEvidenceReceipt = alias(receipts, "dayCloseCustodyEvidenceReceipt");
  const custodySourceEvidence = db
    .select({
      receiptId: accountingEntries.receiptId,
      entryType: sql<string>`MAX(${accountingEntries.entryType})`.as("entryType"),
    })
    .from(accountingEntries)
    .innerJoin(
      custodyEvidenceReceipt,
      eq(custodyEvidenceReceipt.id, accountingEntries.receiptId),
    )
    .where(and(
      isNotNull(accountingEntries.receiptId),
      inArray(accountingEntries.entryType, ["CASH_TRANSFER_OUT", "CASH_HANDOVER"]),
    ))
    .groupBy(accountingEntries.receiptId)
    .having(sql`
      COUNT(*) = 1
      AND MAX(${accountingEntries.branchId}) = MAX(${custodyEvidenceReceipt.branchId})
      AND MAX(${accountingEntries.amount}) = MAX(${custodyEvidenceReceipt.amount})
    `)
    .as("dayCloseCustodySourceEvidence");
  const openingFloatReceipt = alias(receipts, "dayCloseOpeningFloatReceipt");
  const openingFloatEntry = alias(accountingEntries, "dayCloseOpeningFloatEntry");
  const openingFloatEventAt = openingFloatReceipt.cashEventAt;
  const openingFloatEntryJoin = and(
    eq(openingFloatEntry.entryType, "SHIFT_FLOAT_OUT"),
    eq(openingFloatEntry.dedupeKey, sql`CONCAT('SHIFT_FLOAT:', ${shifts.id})`),
  );
  const openingFloatReceiptJoin = eq(openingFloatReceipt.id, openingFloatEntry.receiptId);
  const openingFloatLinkContract = and(
    eq(openingFloatEntry.branchId, shifts.branchId),
    eq(openingFloatEntry.amount, shifts.openingBalance),
    eq(openingFloatReceipt.branchId, shifts.branchId),
    eq(openingFloatReceipt.amount, shifts.openingBalance),
    eq(openingFloatReceipt.direction, "OUT"),
    eq(openingFloatReceipt.cashBucket, "TREASURY"),
    eq(openingFloatReceipt.paymentMethod, "CASH"),
    eq(openingFloatReceipt.approvalStatus, "APPROVED"),
    eq(openingFloatReceipt.status, "COMPLETED"),
  );
  const fundedShiftVisibleAtCutoff = or(
    and(
      sql`${shifts.openingBalance} = 0`,
      isNull(openingFloatEntry.id),
    ),
    // ورديات ما قبل عقد SF التاريخي لا تملك إيصالاً مرتبطاً؛ يبقى openedAt دليلها
    // الوحيد. الغياب بعد بدء العقد فسادٌ مالي، لا مسار توافقٍ تاريخي.
    and(
      lt(shifts.openedAt, SHIFT_FLOAT_CONTRACT_CUTOFF),
      isNull(openingFloatEntry.id),
    ),
    and(
      openingFloatLinkContract,
      lt(openingFloatEventAt, endExclusive),
    ),
  );

  // الورديات المغلقة تُطابق مالياً في يوم إغلاقها الفعلي (مطابقةً ليوم دخول إيصال CH-* إلى الخزينة)،
  // بينما الورديات المفتوحة الجارية تظهر في يوم فتحها؛ وأي وردية فُتحت في هذا اليوم وأُغلقت في يومٍ
  // لاحق تظهر كإحالةٍ مرجعية معلوماتية فقط (carryoverReferences) بلا ازدواج في المجاميع.
  const shiftReconciledOnDay = or(
    and(
      eq(shifts.status, "CLOSED"),
      or(
        and(
          isNotNull(shifts.closedAt),
          gte(shifts.closedAt, start),
          lt(shifts.closedAt, endExclusive),
        ),
        and(
          isNull(shifts.closedAt),
          gte(shifts.openedAt, start),
          lt(shifts.openedAt, endExclusive),
        ),
      ),
    ),
    and(
      eq(shifts.status, "OPEN"),
      gte(shifts.openedAt, start),
      lt(shifts.openedAt, endExclusive),
    ),
  );
  const shiftConds = [
    shiftReconciledOnDay,
    fundedShiftVisibleAtCutoff,
  ];
  if (opts.branchId != null) shiftConds.push(eq(shifts.branchId, opts.branchId));

  const shiftRows = await db
    .select({
      shiftId: shifts.id,
      branchId: shifts.branchId,
      branchName: branches.name,
      userId: shifts.userId,
      userName: users.name,
      shiftType: shifts.shiftType,
      status: shifts.status,
      openedAt: shifts.openedAt,
      closedAt: shifts.closedAt,
      opening: shifts.openingBalance,
      countedCash: shifts.countedCash,
      expectedCash: shifts.expectedCash,
      variance: shifts.variance,
    })
    .from(shifts)
    .leftJoin(branches, eq(branches.id, shifts.branchId))
    .leftJoin(users, eq(users.id, shifts.userId))
    .leftJoin(openingFloatEntry, openingFloatEntryJoin)
    .leftJoin(openingFloatReceipt, openingFloatReceiptJoin)
    .where(and(...shiftConds))
    .orderBy(
      shifts.branchId,
      sql`COALESCE(${shifts.closedAt}, ${shifts.openedAt}) DESC`,
      shifts.id,
    );

  // إحالات مرجعية غير مزدوجة: ورديات فُتحت في هذا اليوم وبقيت مفتوحة ثم أُغلقت في يومٍ لاحق،
  // أو ورديات فُتحت في يومٍ سابق وما زالت مفتوحة عند حدّ اليوم.
  const carryoverRefRows = await db
    .select({
      shiftId: shifts.id,
      branchId: shifts.branchId,
      branchName: branches.name,
      userId: shifts.userId,
      userName: users.name,
      shiftType: shifts.shiftType,
      status: shifts.status,
      openedAt: shifts.openedAt,
      closedAt: shifts.closedAt,
    })
    .from(shifts)
    .leftJoin(branches, eq(branches.id, shifts.branchId))
    .leftJoin(users, eq(users.id, shifts.userId))
    .leftJoin(openingFloatEntry, openingFloatEntryJoin)
    .leftJoin(openingFloatReceipt, openingFloatReceiptJoin)
    .where(
      and(
        ...(opts.branchId != null ? [eq(shifts.branchId, opts.branchId)] : []),
        fundedShiftVisibleAtCutoff,
        or(
          and(
            gte(shifts.openedAt, start),
            lt(shifts.openedAt, endExclusive),
            eq(shifts.status, "CLOSED"),
            isNotNull(shifts.closedAt),
            gte(shifts.closedAt, endExclusive),
          ),
          and(
            lt(shifts.openedAt, start),
            or(
              eq(shifts.status, "OPEN"),
              and(isNotNull(shifts.closedAt), gte(shifts.closedAt, endExclusive)),
            ),
          ),
        ),
      ),
    )
    .orderBy(shifts.branchId, shifts.openedAt, shifts.id);

  const protectedShiftIds = new Set<number>();
  let withholdCashPosition = false;
  if (opts.actor) {
    const sourceReceipt = alias(receipts, "blindCountSourceReceipt");
    const pendingReceipt = alias(receipts, "blindCountPendingReceipt");
    const firstCount = alias(cashCustodyCounts, "blindCountFirstCount");
    const sourceShift = alias(shifts, "blindCountSourceShift");
    const sourceEventAt = sourceReceipt.cashEventAt;
    const pendingBlindRows = await db
      .select({
        shiftId: sourceReceipt.shiftId,
        branchId: sourceReceipt.branchId,
        handedOverByUserId: sourceReceipt.createdBy,
        shiftOwnerUserId: sourceShift.userId,
      })
      .from(sourceReceipt)
      .innerJoin(
        custodySourceEvidence,
        eq(custodySourceEvidence.receiptId, sourceReceipt.id),
      )
      .innerJoin(
        pendingReceipt,
        and(
          eq(pendingReceipt.branchId, sourceReceipt.branchId),
          eq(pendingReceipt.cashBucket, "TREASURY"),
          eq(pendingReceipt.paymentMethod, "CASH"),
          eq(pendingReceipt.approvalStatus, "APPROVED"),
          eq(pendingReceipt.status, "PENDING"),
          eq(pendingReceipt.refNorm, sourceReceipt.refNorm),
          eq(pendingReceipt.amount, sourceReceipt.amount),
          eq(pendingReceipt.direction, "IN"),
          isNull(pendingReceipt.voucherNumber),
          isNull(pendingReceipt.invoiceId),
          isNull(pendingReceipt.workOrderId),
          isNull(pendingReceipt.reservationId),
        ),
      )
      .leftJoin(firstCount, eq(firstCount.treasuryReceiptId, pendingReceipt.id))
      .leftJoin(sourceShift, eq(sourceShift.id, sourceReceipt.shiftId))
      .where(
        and(
          ...(opts.branchId != null ? [eq(sourceReceipt.branchId, opts.branchId)] : []),
          eq(sourceReceipt.direction, "OUT"),
          eq(sourceReceipt.paymentMethod, "CASH"),
          eq(sourceReceipt.cashBucket, "DRAWER"),
          eq(sourceReceipt.status, "COMPLETED"),
          eq(sourceReceipt.approvalStatus, "APPROVED"),
          or(
            sql`${sourceReceipt.refNorm} LIKE 'CH-%'`,
            sql`${sourceReceipt.refNorm} LIKE 'CD-%'`,
          ),
          eq(sourceShift.branchId, sourceReceipt.branchId),
          lt(sourceEventAt, endExclusive),
          isNull(firstCount.id),
        ),
      );

    for (const row of pendingBlindRows) {
      if (
        isPotentialCashCustodyRecipient(opts.actor, {
          branchId: row.branchId == null ? null : Number(row.branchId),
          handedOverByUserId:
            row.handedOverByUserId == null ? null : Number(row.handedOverByUserId),
          shiftOwnerUserId:
            row.shiftOwnerUserId == null ? null : Number(row.shiftOwnerUserId),
        })
      ) {
        if (row.shiftId != null) protectedShiftIds.add(Number(row.shiftId));
        withholdCashPosition = true;
      }
    }
  }

  // لا نعيد صفاً ناقصاً يمكن جمع أجزائه لاستنتاج المبلغ؛ نحجب الوردية ومساهمتها
  // في المجاميع كاملةً حتى أول عد، ونصرّح فقط بعدد الصفوف المحجوبة بلا معرّفات.
  const visibleShiftRows = shiftRows.filter(
    (row) => !protectedShiftIds.has(Number(row.shiftId)),
  );
  const withheldBlindCountShiftCount = shiftRows.length - visibleShiftRows.length;
  const shiftIds = visibleShiftRows.map((r) => Number(r.shiftId));

  // تفكيك مقبوضات/مدفوعات الدرج النقدية لكل وردية عبر SUM(CASE …). البِنى متنافية بالإنشاء:
  //   • تسليم الخزينة يحمل referenceNumber='CH-…' وبلا voucherNumber/expense/invoiceId ⇒ دلوُه وحده.
  //   • salesCash: IN بفاتورة بلا سند. collectionsCash: IN بسند قبض. (otherIn = المتبقّي.)
  //   • expensesCash: OUT بسند صرف أو مصروف عادي/شراء مرتبط. returnsCash: OUT بفاتورة بلا مصروف/CH.
  // cashIn/cashOut إجماليّان (الصيغة القانونية) ⇒ otherIn/otherOut = بواقٍ تضمن التطابق دوماً.
  // المسار ز (١٦/٨): كانت الشروط تُكتب هنا يدوياً بلا حالةٍ ولا اعتماد ⇒ إيصالٌ معلَّق أو
  // غير معتمَد يدخل «المتوقَّع» في التقرير ولا يدخله في حارس الوردية ⇒ فرقٌ يُتَّهم به الكاشير.
  // المصدر صار واحداً بالبناء: materializedDrawerCashConditions.
  const isNotHrCollectionSql = sql`COALESCE(${receipts.voucherNumber}, '') NOT LIKE 'ADVREP-%' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'ADVREP-%' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'EMP-BONUS-RETURN:%' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'TERM-SETTLEMENT-%' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'TERM-RETURN-%'`;
  const isNotHrBalanceSheetOutSql = sql`COALESCE(${receipts.voucherNumber}, '') NOT LIKE 'ADVREP-%' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'ADVREP-%' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'TERM-SETTLEMENT-%' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'TERM-RETURN-%'`;

  const aggByShift = new Map<number, ReceiptAgg>();
  if (shiftIds.length > 0) {
    const isDrawerCash = and(
      inArray(receipts.shiftId, shiftIds),
      ...materializedDrawerCashConditions(),
      sql`COALESCE(${receipts.refNorm}, '') <> CONCAT('SV-', ${shifts.id})`,
      notNettedSaleCorrectionReversalDrizzleSql("NONE"),
    );
    const aggRows = await db
      .select({
        shiftId: receipts.shiftId,
        cashIn: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'SHR-%' THEN ${receipts.amount} ELSE 0 END), 0)`,
        cashOut: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' THEN ${receipts.amount} ELSE 0 END), 0)`,
        salesCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' AND ${receipts.voucherNumber} IS NULL AND ${receipts.invoiceId} IS NOT NULL AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'DLV-FEE-%' THEN ${receipts.amount} ELSE 0 END), 0)`,
        collectionsCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' AND ${receipts.voucherNumber} IS NOT NULL AND ${isNotHrCollectionSql} THEN ${receipts.amount} ELSE 0 END), 0)`,
        handoversCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' AND ${custodySourceEvidence.receiptId} IS NOT NULL AND ${receipts.refNorm} LIKE 'CH-%' THEN ${receipts.amount} WHEN ${receipts.direction} = 'IN' AND ${receipts.refNorm} LIKE 'SHR-%' THEN -${receipts.amount} ELSE 0 END), 0)`,
        cashDropsCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' AND ${custodySourceEvidence.receiptId} IS NOT NULL AND ${receipts.refNorm} LIKE 'CD-%' THEN ${receipts.amount} ELSE 0 END), 0)`,
        expensesCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' AND ${custodySourceEvidence.receiptId} IS NULL AND ((${receipts.voucherNumber} IS NOT NULL AND ${isNotHrBalanceSheetOutSql}) OR ${expenses.id} IS NOT NULL OR ${purchaseCharges.id} IS NOT NULL) THEN ${receipts.amount} ELSE 0 END), 0)`,
        returnsCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' AND ${custodySourceEvidence.receiptId} IS NULL AND ${receipts.voucherNumber} IS NULL AND ${expenses.id} IS NULL AND ${purchaseCharges.id} IS NULL AND ${receipts.invoiceId} IS NOT NULL AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'CN-%' AND COALESCE(${receipts.refNorm}, '') NOT LIKE 'DLV-FEE-%' THEN ${receipts.amount} ELSE 0 END), 0)`,
      })
      .from(receipts)
      .innerJoin(
        shifts,
        and(eq(shifts.id, receipts.shiftId), eq(shifts.branchId, receipts.branchId)),
      )
      .leftJoin(expenses, eq(expenses.receiptId, receipts.id))
      .leftJoin(purchaseCharges, eq(purchaseCharges.paymentReceiptId, receipts.id))
      .leftJoin(custodySourceEvidence, eq(custodySourceEvidence.receiptId, receipts.id))
      .where(isDrawerCash)
      .groupBy(receipts.shiftId);

    for (const r of aggRows) {
      aggByShift.set(Number(r.shiftId), {
        cashIn: r.cashIn, cashOut: r.cashOut, salesCash: r.salesCash,
        collectionsCash: r.collectionsCash, handoversCash: r.handoversCash,
        cashDropsCash: r.cashDropsCash,
        expensesCash: r.expensesCash, returnsCash: r.returnsCash,
      });
    }
  }

  // ── مقبوضات ومدفوعات النقد المباشرة / الخزينة (خارج أدراج الورديات) ──
  // تشمل أي تدفق نقدي مشروع (سند قبض RV، تحصيل، مبيعات مباشرة، سند صرف PV)
  // لا ينتمي لدرج وردية معروضة، لمنع أي فائض أو تسرب صامت في مطابقة إقفال اليوم.
  const directConds = [
    eq(receipts.paymentMethod, "CASH"),
    inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
    eq(receipts.approvalStatus, "APPROVED"),
    gte(eventAt, start),
    lt(eventAt, endExclusive),
    or(
      eq(receipts.cashBucket, "TREASURY"),
      and(
        isNull(receipts.shiftId),
        or(isNull(receipts.cashBucket), ne(receipts.cashBucket, "DRAWER")),
      ),
    ),
    or(
      isNotNull(receipts.voucherNumber),
      isNotNull(receipts.invoiceId),
      isNull(receipts.referenceNumber),
      and(
        notLike(receipts.refNorm, "CH-%"),
        notLike(receipts.refNorm, "CD-%"),
        notLike(receipts.refNorm, "SF-%"),
        notLike(receipts.refNorm, "SHR-%"),
        notLike(receipts.refNorm, "STF-%"),
        notLike(receipts.refNorm, "CT-%"),
        notLike(receipts.refNorm, "CANCEL-CT-%"),
        notLike(receipts.refNorm, "TF-%"),
        notLike(receipts.refNorm, "CANCEL-TF-%"),
        notLike(receipts.refNorm, "CBS-%"),
        notLike(receipts.refNorm, "TEST-TREASURY%"),
        notLike(receipts.refNorm, "TREASURY-SEED%"),
      ),
    ),
    notNettedSaleCorrectionReversalDrizzleSql("CASH_EVENT_DAY"),
    // كل حركة نقد مادية في الخزينة تدخل المطابقة مرة واحدة، بما فيها الرواتب والضرائب.
    // التصنيف يشرح الحركة، لكنه لا يجوز أن يخفيها من معادلة النقد الفعلي.
  ];
  if (opts.branchId != null) {
    directConds.push(eq(receipts.branchId, opts.branchId));
  }
  if (protectedShiftIds.size > 0) {
    directConds.push(
      or(
        isNull(receipts.shiftId),
        notInArray(receipts.shiftId, Array.from(protectedShiftIds)),
      ),
    );
  }

  const directAggRows = await db
    .select({
      count: sql<number>`COUNT(*)`,
      cashIn: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE 0 END), 0)`,
      cashOut: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' THEN ${receipts.amount} ELSE 0 END), 0)`,
      salesCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' AND ${receipts.voucherNumber} IS NULL AND ${receipts.invoiceId} IS NOT NULL THEN ${receipts.amount} ELSE 0 END), 0)`,
      collectionsCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' AND ${receipts.voucherNumber} IS NOT NULL AND ${isNotHrCollectionSql} THEN ${receipts.amount} ELSE 0 END), 0)`,
      expensesCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' AND ((${receipts.voucherNumber} IS NOT NULL AND ${isNotHrBalanceSheetOutSql}) OR ${expenses.id} IS NOT NULL OR ${purchaseCharges.id} IS NOT NULL) THEN ${receipts.amount} ELSE 0 END), 0)`,
      returnsCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' AND ${receipts.voucherNumber} IS NULL AND ${expenses.id} IS NULL AND ${purchaseCharges.id} IS NULL AND ${receipts.invoiceId} IS NOT NULL THEN ${receipts.amount} ELSE 0 END), 0)`,
    })
    .from(receipts)
    .leftJoin(expenses, eq(expenses.receiptId, receipts.id))
    .leftJoin(purchaseCharges, eq(purchaseCharges.paymentReceiptId, receipts.id))
    .where(and(...directConds));

  const directAgg = directAggRows[0];
  const directCount = Number(directAgg?.count ?? 0);
  const directCashIn = money(directAgg?.cashIn ?? 0);
  const directCashOut = money(directAgg?.cashOut ?? 0);
  const directSales = money(directAgg?.salesCash ?? 0);
  const directCollections = money(directAgg?.collectionsCash ?? 0);
  const directOtherIn = directCashIn.minus(directSales).minus(directCollections);
  const directReturns = money(directAgg?.returnsCash ?? 0);
  const directExpenses = money(directAgg?.expensesCash ?? 0);
  const directOtherOut = directCashOut.minus(directReturns).minus(directExpenses);
  const directOperatingOut = directCashOut;
  const directNetCash = directCashIn.minus(directOperatingOut);

  // جلب تفاصيل الحركات النقدية الفردية لكل وردية لبيان مصدر الإيراد ومستفيد المصروف
  const movementsByShift = new Map<number, DayCloseShiftMovementItem[]>();
  if (shiftIds.length > 0) {
    const isDrawerCash = and(
      inArray(receipts.shiftId, shiftIds),
      ...materializedDrawerCashConditions(),
      sql`COALESCE(${receipts.refNorm}, '') <> CONCAT('SV-', ${shifts.id})`,
      sql`COALESCE(${receipts.refNorm}, '') NOT LIKE 'SHR-%'`,
      notNettedSaleCorrectionReversalDrizzleSql("NONE"),
    );
    const partyCustomer = alias(customers, "partyCustomer");
    const invoiceCustomer = alias(customers, "invoiceCustomer");
    const receiptUsers = alias(users, "receiptUsers");

    const movementRows = await db
      .select({
        id: receipts.id,
        shiftId: receipts.shiftId,
        direction: receipts.direction,
        amount: receipts.amount,
        referenceNumber: receipts.referenceNumber,
        voucherNumber: receipts.voucherNumber,
        internalNote: receipts.internalNote,
        payrollEventKind: sql<string | null>`(SELECT pae.payrollAccountingEventKind FROM payrollAccountingEvents pae WHERE pae.receiptId = ${receipts.id} ORDER BY pae.id DESC LIMIT 1)`,
        partyType: receipts.partyType,
        partyId: receipts.partyId,
        counterpartyName: receipts.counterpartyName,
        description: receipts.description,
        createdAt: receipts.createdAt,
        createdBy: sql<number | null>`COALESCE(${receipts.executedBy}, ${receipts.createdBy})`,
        createdByName: receiptUsers.name,
        custodyEvidenceReceiptId: custodySourceEvidence.receiptId,
        // Invoices
        invoiceId: receipts.invoiceId,
        invoiceNumber: invoices.invoiceNumber,
        invoiceSaleType: invoices.sourceType,
        // Expenses
        expenseId: expenses.id,
        expensePayee: expenses.payee,
        expenseDescription: expenses.description,
        expenseCategory: expenses.category,
        expenseCategoryName: expenseCategories.name,
        expenseReferenceNumber: expenses.referenceNumber,
        purchaseChargeId: purchaseCharges.id,
        purchaseChargeType: purchaseCharges.chargeType,
        purchaseChargeEvidence: purchaseCharges.evidenceReference,
        // Vouchers
        voucherCategoryName: voucherCategories.name,
        // Work orders
        workOrderId: receipts.workOrderId,
        workOrderNumber: workOrders.orderNumber,
        workOrderTitle: workOrders.title,
        // Customers
        partyCustomerName: partyCustomer.name,
        invoiceCustomerName: invoiceCustomer.name,
        // Suppliers
        supplierName: suppliers.name,
      })
      .from(receipts)
      .innerJoin(
        shifts,
        and(eq(shifts.id, receipts.shiftId), eq(shifts.branchId, receipts.branchId)),
      )
      .leftJoin(
        receiptUsers,
        eq(receiptUsers.id, sql<number>`COALESCE(${receipts.executedBy}, ${receipts.createdBy})`),
      )
      .leftJoin(expenses, eq(expenses.receiptId, receipts.id))
      .leftJoin(purchaseCharges, eq(purchaseCharges.paymentReceiptId, receipts.id))
      .leftJoin(expenseCategories, eq(expenseCategories.id, expenses.expenseCategoryId))
      .leftJoin(voucherCategories, eq(voucherCategories.id, receipts.voucherCategoryId))
      .leftJoin(invoices, eq(invoices.id, receipts.invoiceId))
      .leftJoin(invoiceCustomer, eq(invoiceCustomer.id, invoices.customerId))
      .leftJoin(
        partyCustomer,
        and(eq(receipts.partyType, "CUSTOMER"), eq(partyCustomer.id, receipts.partyId)),
      )
      .leftJoin(
        suppliers,
        and(eq(receipts.partyType, "SUPPLIER"), eq(suppliers.id, receipts.partyId)),
      )
      .leftJoin(workOrders, eq(workOrders.id, receipts.workOrderId))
      .leftJoin(custodySourceEvidence, eq(custodySourceEvidence.receiptId, receipts.id))
      .where(isDrawerCash)
      .orderBy(desc(receipts.createdAt), desc(receipts.id));

    for (const r of movementRows) {
    if (r.shiftId == null) continue;
    const sId = Number(r.shiftId);
    const ref = (r.referenceNumber ?? "").trim().toUpperCase();
    const hasCustodyEvidence = r.custodyEvidenceReceiptId != null;
    const isHandover = r.direction === "OUT" && hasCustodyEvidence && ref.startsWith("CH-");
    const isCashDrop = r.direction === "OUT" && hasCustodyEvidence && ref.startsWith("CD-");
    const isExpense =
      r.direction === "OUT" &&
      !hasCustodyEvidence &&
      (r.voucherNumber != null || r.expenseId != null || r.purchaseChargeId != null);
    const isDeliveryFeeHeld =
      r.direction === "IN" && ref.startsWith("DLV-FEE-");
    const isDeliveryFeePayout =
      r.direction === "OUT" &&
      (ref.startsWith("CN-") || ref.startsWith("DLV-FEE-"));
    const isReturn =
      r.direction === "OUT" &&
      !hasCustodyEvidence &&
      !isDeliveryFeePayout &&
      r.voucherNumber == null &&
      r.expenseId == null &&
      r.purchaseChargeId == null &&
      r.invoiceId != null;

    const isSale =
      r.direction === "IN" &&
      !isDeliveryFeeHeld &&
      r.voucherNumber == null &&
      r.invoiceId != null;
    const isCollection =
      r.direction === "IN" && r.voucherNumber != null;
    const isWorkOrderDeposit =
      r.direction === "IN" && r.workOrderId != null;

    const hrClass = classifyHrReceipt({
      direction: r.direction,
      voucherNumber: r.voucherNumber,
      referenceNumber: r.referenceNumber,
      internalNote: r.internalNote,
      payrollEventKind: r.payrollEventKind,
    });

    let categoryType: DayCloseShiftMovementItem["categoryType"];
    let categoryLabel: string;
    let payee: string | null = null;
    let partyName: string | null = null;
    let description: string | null = null;
    let classification: string | null = null;
    let documentNumber: string | null = null;

    if (isHandover) {
      categoryType = "HANDOVER";
      categoryLabel = "خرج إلى العهدة";
      payee = "الخزينة الرئيسية";
      partyName = "الخزينة الرئيسية";
      description = r.description || "تسليم نقد الإغلاق إلى الخزينة";
      documentNumber = r.referenceNumber;
    } else if (isCashDrop) {
      categoryType = "CASH_DROP";
      categoryLabel = "سحب أثناء الوردية";
      payee = r.counterpartyName || "أمين الصندوق";
      partyName = r.counterpartyName || "عهدة السحب";
      description = r.description || "سحب نقد تشغيلي أثناء الوردية";
      documentNumber = r.referenceNumber;
    } else if (hrClass) {
      if (r.direction === "IN") {
        categoryType = "OTHER_IN";
        categoryLabel = hrClass.label;
        partyName = r.counterpartyName || "موظف";
        payee = partyName;
        description = r.description || hrClass.label;
        classification = hrClass.shortCategory;
        documentNumber = r.voucherNumber || r.referenceNumber || null;
      } else if (
        hrClass.kind === "SPOT_BONUS" ||
        (hrClass.kind === "EMPLOYEE_ADVANCE" && r.voucherNumber != null)
      ) {
        categoryType = "EXPENSE";
        categoryLabel = hrClass.label;
        payee = r.counterpartyName || "موظف";
        partyName = payee;
        description = r.description || hrClass.label;
        classification = hrClass.shortCategory;
        documentNumber = r.voucherNumber || r.referenceNumber || null;
      } else {
        categoryType = "OTHER_OUT";
        categoryLabel = hrClass.label;
        payee = r.counterpartyName || "موظف";
        partyName = payee;
        description = r.description || hrClass.label;
        classification = hrClass.shortCategory;
        documentNumber = r.voucherNumber || r.referenceNumber || null;
      }
    } else if (isExpense) {
      categoryType = "EXPENSE";
      categoryLabel = r.voucherNumber
        ? "سند صرف"
        : r.purchaseChargeId != null
          ? "مصروف شراء"
          : "مصروف تشغيلي";
      payee =
        r.expensePayee ||
        r.counterpartyName ||
        r.supplierName ||
        r.partyCustomerName ||
        "غير محدد";
      partyName = payee;
      description =
        r.expenseDescription ||
        r.description ||
        r.purchaseChargeEvidence ||
        "مصروف نقدي من الدرج";
      classification =
        r.expenseCategoryName ||
        (r.expenseCategory ? expenseBucketLabel(r.expenseCategory) : null) ||
        r.purchaseChargeType ||
        r.voucherCategoryName ||
        "مصروفات عامة";
      documentNumber =
        r.voucherNumber || r.expenseReferenceNumber || r.referenceNumber || null;
    } else if (r.direction === "OUT" && isSaleCorrectionBookReversalNote(r.internalNote)) {
      categoryType = isReturn ? "RETURN" : "OTHER_OUT";
      categoryLabel = "عكس قيد مقبوض بتصحيح فاتورة";
      partyName = r.invoiceCustomerName || r.partyCustomerName || "زبون";
      payee = partyName;
      description = r.description || "عكس قبض فاتورة سابقة بالتصحيح الكامل — تسوية دفترية";
      classification = "تسوية دفترية (لا مال خرج فعلاً)";
      documentNumber = r.invoiceNumber || r.referenceNumber || null;
    } else if (isReturn) {
      categoryType = "RETURN";
      categoryLabel = "مرتجع مبيعات";
      partyName = r.invoiceCustomerName || r.partyCustomerName || "زبون نقدي";
      payee = partyName;
      description = r.description || "استرداد نقدي لمرتجع مبيعات";
      classification = "مرتجع فاتورة";
      documentNumber = r.invoiceNumber || null;
    } else if (r.direction === "OUT") {
      categoryType = "OTHER_OUT";
      if (ref.startsWith("DRF-REFUND-")) {
        categoryLabel = "استرداد عربون طلب محفوظ";
        payee = r.counterpartyName || r.partyCustomerName || "زبون طلب محفوظ";
        partyName = payee;
        description = r.description || "استرداد نقدي لعربون طلب محفوظ من الدرج";
        classification = "ردّ عربون للزبون";
        documentNumber = r.referenceNumber || null;
      } else if (r.workOrderId != null) {
        categoryLabel = "استرداد عربون أمر شغل";
        payee = r.partyCustomerName || r.counterpartyName || "عميل أمر الشغل";
        partyName = payee;
        description = r.description || "استرداد نقدي لعربون أمر شغل من الدرج";
        classification = "ردّ عربون أمر شغل";
        documentNumber = r.workOrderNumber || r.referenceNumber || null;
      } else {
        categoryLabel = "خارج تشغيلي آخر";
        payee =
          r.counterpartyName ||
          r.partyCustomerName ||
          r.supplierName ||
          "جهة غير محددة";
        partyName = payee;
        description = r.description || "صرف نقدي من الدرج";
        classification = "صرف نقدي";
        documentNumber = r.referenceNumber || null;
      }
    } else if (isDeliveryFeeHeld) {
      categoryType = "OTHER_IN";
      categoryLabel = "أمانة أجرة توصيل";
      partyName = r.invoiceCustomerName || r.partyCustomerName || "زبون توصيل";
      description = r.description || "أمانة أجرة توصيل مقبوضة بالمكتبة لحساب المندوب";
      classification = "تمرير للمندوب";
      documentNumber = r.referenceNumber || r.invoiceNumber || null;
    } else if (isDeliveryFeePayout) {
      categoryType = "OTHER_OUT";
      categoryLabel = "صرف/رد أجرة توصيل";
      payee = r.counterpartyName || r.partyCustomerName || "جهة توصيل";
      partyName = payee;
      description = r.description || "صرف أو رد أجرة توصيل";
      classification = "أجرة توصيل";
      documentNumber = r.referenceNumber || r.invoiceNumber || null;
    } else if (isSale) {
      categoryType = "SALE";
      categoryLabel = "مبيعات نقدية";
      partyName = r.invoiceCustomerName || r.partyCustomerName || "زبون نقدي";
      description =
        r.description ||
        (r.invoiceSaleType ? `فاتورة بيع (${r.invoiceSaleType})` : "مبيعات نقدية بالدرج");
      classification = r.invoiceSaleType || "مبيعات نقطة البيع";
      documentNumber = r.invoiceNumber || null;
    } else if (isCollection) {
      categoryType = "COLLECTION";
      categoryLabel = "تحصيل / سند قبض";
      partyName = r.partyCustomerName || r.counterpartyName || "عميل";
      description = r.description || "سند قبض نقدي بالدرج";
      classification = r.voucherCategoryName || "تحصيل حساب عميل";
      documentNumber = r.voucherNumber || null;
    } else if (isWorkOrderDeposit) {
      categoryType = "OTHER_IN";
      categoryLabel = "عربون أمر شغل";
      partyName = r.partyCustomerName || r.invoiceCustomerName || "عميل أمر الشغل";
      description =
        r.description ||
        (r.workOrderTitle ? `عربون: ${r.workOrderTitle}` : "عربون نقدي لأمر شغل");
      classification = "أمر شغل";
      documentNumber = r.workOrderNumber || null;
    } else {
      categoryType = "OTHER_IN";
      categoryLabel = "مقبوضات أخرى";
      partyName = r.counterpartyName || r.partyCustomerName || "مقبوضات نقدية";
      description = r.description || "إيراد نقدي متنوع بالدرج";
      classification = "مقبوضات نقدية";
      documentNumber = r.referenceNumber || null;
    }

    const item: DayCloseShiftMovementItem = {
      id: Number(r.id),
      direction: r.direction as "IN" | "OUT",
      categoryType,
      categoryLabel,
      amount: r.amount,
      referenceNumber: r.referenceNumber ?? null,
      voucherNumber: r.voucherNumber ?? null,
      partyName,
      payee,
      description,
      classification,
      documentNumber,
      createdAt: r.createdAt,
      createdByName: r.createdByName ?? null,
    };

    const list = movementsByShift.get(sId);
    if (!list) {
      movementsByShift.set(sId, [item]);
    } else {
      list.push(item);
    }
  }
}

  // مُجمِّعات الإجماليات (decimal).
  let tOpening = money(0), tSales = money(0), tColl = money(0), tOtherIn = money(0), tCashIn = money(0);
  let tReturns = money(0), tExpenses = money(0), tOtherOut = money(0), tOpOut = money(0);
  let tHandovers = money(0), tCashDrops = money(0), tExpected = money(0), tCounted = money(0), tDrift = money(0), tRetained = money(0);
  let tClosedExpected = money(0), tOpenRunningExpected = money(0);
  let openCount = 0, closedCount = 0, balancedCount = 0, driftCount = 0, overCount = 0, shortCount = 0;

  const lines: DayCloseShiftLine[] = visibleShiftRows.map((sh) => {
    const agg = aggByShift.get(Number(sh.shiftId));
    const opening = money(sh.opening);
    const cashIn = money(agg?.cashIn ?? 0);
    const cashOut = money(agg?.cashOut ?? 0);
    const salesCash = money(agg?.salesCash ?? 0);
    const collectionsCash = money(agg?.collectionsCash ?? 0);
    const handoversCash = money(agg?.handoversCash ?? 0);
    const cashDrops = money(agg?.cashDropsCash ?? 0); // سحبٌ أثناء الوردية (CD-…) — يُنقِص المتوقَّع
    const expensesCash = money(agg?.expensesCash ?? 0);
    const returnsCash = money(agg?.returnsCash ?? 0);

    // بواقٍ تضمن Σ الأجزاء = الإجمالي القانونيّ حتى لو ظهر نمطٌ غير مصنَّف.
    const otherIn = cashIn.minus(salesCash).minus(collectionsCash);
    // الخارج التشغيليّ (بلا تسليم الإغلاق CH؛ يشمل السحب CD لأنه يقع أثناء الوردية فيُنقِص المتوقَّع).
    const operatingOut = cashOut.minus(handoversCash);
    const otherOut = operatingOut.minus(returnsCash).minus(expensesCash).minus(cashDrops);

    // المتوقَّع في الدرج عند العدّ = الافتتاحيّ + الداخل − الخارج التشغيليّ (بلا تسليم الخزينة).
    const expected = opening.plus(cashIn).minus(operatingOut);

    const isClosed = sh.countedCash != null; // الإغلاق يضع countedCash دائماً؛ المفتوحة NULL.
    const counted = isClosed ? money(sh.countedCash) : null;
    const drift = counted ? counted.minus(expected) : null;
    const retained = counted ? counted.minus(handoversCash) : null;

    if (isClosed) {
      closedCount++;
      tClosedExpected = tClosedExpected.plus(expected);
      if (drift!.isZero()) balancedCount++;
      else {
        driftCount++;
        if (drift!.isPositive()) overCount++;
        else shortCount++;
      }
    } else {
      openCount++;
      tOpenRunningExpected = tOpenRunningExpected.plus(expected);
    }

    // تجميع.
    tOpening = tOpening.plus(opening);
    tSales = tSales.plus(salesCash);
    tColl = tColl.plus(collectionsCash);
    tOtherIn = tOtherIn.plus(otherIn);
    tCashIn = tCashIn.plus(cashIn);
    tReturns = tReturns.plus(returnsCash);
    tExpenses = tExpenses.plus(expensesCash);
    tOtherOut = tOtherOut.plus(otherOut);
    tOpOut = tOpOut.plus(operatingOut);
    tHandovers = tHandovers.plus(handoversCash);
    tCashDrops = tCashDrops.plus(cashDrops);
    tExpected = tExpected.plus(expected);
    if (counted) tCounted = tCounted.plus(counted);
    if (drift) tDrift = tDrift.plus(drift);
    if (retained) tRetained = tRetained.plus(retained);

    return {
      shiftId: Number(sh.shiftId),
      branchId: Number(sh.branchId),
      branchName: sh.branchName ?? null,
      userId: Number(sh.userId),
      userName: sh.userName ?? null,
      shiftType: sh.shiftType as "RETAIL" | "RECEPTION" | "PRINT_SERVICES",
      status: sh.status as "OPEN" | "CLOSED",
      openedAt: sh.openedAt,
      closedAt: sh.closedAt ?? null,
      opening: toDbMoney(opening),
      salesCash: toDbMoney(salesCash),
      collectionsCash: toDbMoney(collectionsCash),
      otherIn: toDbMoney(otherIn),
      cashIn: toDbMoney(cashIn),
      returnsCash: toDbMoney(returnsCash),
      expensesCash: toDbMoney(expensesCash),
      otherOut: toDbMoney(otherOut),
      operatingOut: toDbMoney(operatingOut),
      handoversCash: toDbMoney(handoversCash),
      cashDrops: toDbMoney(cashDrops),
      expected: toDbMoney(expected),
      counted: counted ? toDbMoney(counted) : null,
      drift: drift ? toDbMoney(drift) : null,
      retainedInDrawer: retained ? toDbMoney(retained) : null,
      storedExpectedCash: sh.expectedCash != null ? toDbMoney(money(sh.expectedCash)) : null,
      storedVariance: sh.variance != null ? toDbMoney(money(sh.variance)) : null,
      isCrossDayCarryover:
        isClosed &&
        (new Date(sh.openedAt).getTime() < start.getTime() ||
          isCrossDayShiftCarryover(sh.openedAt, sh.closedAt)),
      carryoverLabel:
        isClosed &&
        (new Date(sh.openedAt).getTime() < start.getTime() ||
          isCrossDayShiftCarryover(sh.openedAt, sh.closedAt))
          ? DAY_CLOSE_CARRYOVER_IN_LABEL
          : null,
      movements: movementsByShift.get(Number(sh.shiftId)) ?? [],
    };
  });

  // ش٦ — بنود الاستقبال: (١) لقطة حاضرة للمسوّدات المموّلة OPEN (مالٌ محتجزٌ بلا مستند —
  // «عرابين غير مُسلَّمة»)؛ (٢) متوسّط الخصم اليدويّ (رأس الفاتورة) لكل موظفٍ لفواتير اليوم.
  const rowsOf = (res: unknown): any[] => {
    const data = (res as any)?.[0] ?? res;
    return Array.isArray(data) ? data : [];
  };
  const branchDraftCond = opts.branchId != null ? sql`AND d.branchId = ${opts.branchId}` : sql``;
  const branchInvCond = opts.branchId != null ? sql`AND i.branchId = ${opts.branchId}` : sql``;
  const directMovementExecutor = alias(users, "directMovementExecutor");
  const directMovementCreator = alias(users, "directMovementCreator");
  const directMovementsRes = await db
    .select({
      id: receipts.id,
      eventAt: sql<Date>`${eventAt}`.as("eventAt"),
      direction: receipts.direction,
      amount: receipts.amount,
      referenceNumber: receipts.referenceNumber,
      description: receipts.description,
      status: receipts.status,
      // 0379: هوية منفذ الحركة مستقلة عن منشئ الطلب. سجلات ما قبل الحقل
      // لا تحمل executedBy، لذا نرجع إلى المنشئ لها وحدها دون طمس التنفيذ الحديث.
      userId: sql<number | null>`COALESCE(${receipts.executedBy}, ${receipts.createdBy})`,
      userName: sql<string | null>`COALESCE(${directMovementExecutor.name}, ${directMovementCreator.name})`,
    })
    .from(receipts)
    .leftJoin(directMovementExecutor, eq(directMovementExecutor.id, receipts.executedBy))
    .leftJoin(directMovementCreator, eq(directMovementCreator.id, receipts.createdBy))
    .where(and(...directConds))
    .orderBy(eventAt, receipts.id);

  const [fundedRes, discRes] = await Promise.all([
    db.execute(sql`
      SELECT COUNT(*) AS c, CAST(COALESCE(SUM(h.heldNet), 0) AS CHAR) AS t
      FROM (
        SELECT d.id,
          -- تدقيق ٦/٨ (ث١٣): البسط كان يقتصر على HELD بينما المقام يطرح **كل** الردود —
          -- فقبضٌ رُدَّ كاملاً (يصير REFUNDED) يُطرح بلا أن يُجمع أصلُه ⇒ الرقم يُبخَس أو
          -- يصير سالباً فيسقط الطلب من التقرير كلّه. الحالتان معاً كتعريف heldNetOfDraft.
          (SELECT COALESCE(SUM(op.amount), 0) FROM orderPayments op
            WHERE op.draftId = d.id AND op.orderPayKind = 'COLLECTION'
              AND op.orderPayStatus IN ('HELD','REFUNDED'))
          - (SELECT COALESCE(SUM(op.amount), 0) FROM orderPayments op
            WHERE op.draftId = d.id AND op.orderPayKind = 'REFUND') AS heldNet
        FROM receptionDrafts d
        WHERE d.draftStatus = 'OPEN' AND d.moneyLocked = 1 ${branchDraftCond}
      ) h
      WHERE h.heldNet > 0
    `).catch((err) => {
      logger.error({ err, subquery: "fundedOpenDrafts" }, "reports.day_close.subquery_failed");
      return null;
    }),
    db.execute(sql`
      SELECT i.createdBy AS userId, u.name AS userName,
        COUNT(*) AS invoiceCount,
        CAST(COALESCE(SUM(i.subtotal), 0) AS CHAR) AS subtotal,
        CAST(COALESCE(SUM(i.discountAmount), 0) AS CHAR) AS manualDiscount
      FROM invoices i
      LEFT JOIN users u ON u.id = i.createdBy
      WHERE i.createdAt >= ${start} AND i.createdAt < ${endExclusive}
        AND i.invoiceStatus NOT IN ('CANCELLED')
        ${branchInvCond}
      GROUP BY i.createdBy, u.name
      HAVING SUM(i.discountAmount) > 0
      ORDER BY SUM(i.discountAmount) DESC
    `).catch((err) => {
      logger.error({ err, subquery: "manualDiscountsByUser" }, "reports.day_close.subquery_failed");
      return null;
    }),
  ]);
  const failedSections: string[] = [];
  if (fundedRes == null) failedSections.push("fundedOpenDrafts");
  if (discRes == null) failedSections.push("manualDiscountsByUser");
  const fundedRow = rowsOf(fundedRes)[0];
  const discountByUser = rowsOf(discRes).map((r) => {
    const sub = money(r.subtotal ?? 0);
    const disc = money(r.manualDiscount ?? 0);
    return {
      userId: r.userId == null ? null : Number(r.userId),
      userName: r.userName ?? "غير معروف",
      invoiceCount: Number(r.invoiceCount ?? 0),
      subtotal: toDbMoney(sub),
      manualDiscount: toDbMoney(disc),
      avgRatePct: sub.gt(0) ? disc.div(sub).times(100).toDecimalPlaces(2).toFixed(2) : "0.00",
    };
  });

  const directOperations: DayCloseDirectSummary = {
    salesCash: toDbMoney(directSales),
    collectionsCash: toDbMoney(directCollections),
    otherIn: toDbMoney(directOtherIn),
    cashIn: toDbMoney(directCashIn),
    returnsCash: toDbMoney(directReturns),
    expensesCash: toDbMoney(directExpenses),
    otherOut: toDbMoney(directOtherOut),
    operatingOut: toDbMoney(directOperatingOut),
    netCash: toDbMoney(directNetCash),
    receiptCount: directCount,
  };

  const cashPosition = withholdCashPosition
    ? null
    : await (async () => {
        if (opts.branchId == null) {
          const [branchlessCash] = await db
            .select({ count: sql<number>`COUNT(*)` })
            .from(receipts)
            .where(and(
              isNull(receipts.branchId),
              eq(receipts.paymentMethod, "CASH"),
              eq(receipts.approvalStatus, "APPROVED"),
              inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
              lt(eventAt, endExclusive),
            ));
          // لا يمكن إسناد هذا النقد إلى أي فرع، ولذلك لا يجوز إسقاطه من موقف المنشأة.
          if (Number(branchlessCash?.count ?? 0) > 0) return null;
        }

        let scopedBranches: Array<{ id: number }>;
        if (opts.branchId != null) {
          scopedBranches = [{ id: opts.branchId }];
        } else {
          // لا نكرّر بناء الأدلة لكل وحدة خاملة: الفروع المؤثرة هي التي تحمل نقد خزينة
          // أو وردية ظاهرة/مفتوحة أو مصدر تحويل، مع بقاء المجموع شاملاً لكل النقد
          // التاريخي المتراكم وعدم إسقاط تحويلٍ فاسد صادر من فرع خامل.
          const [treasuryBranches, shiftBranches, transferBranches] = await Promise.all([
            db.selectDistinct({ id: receipts.branchId }).from(receipts).where(and(
              eq(receipts.cashBucket, "TREASURY"),
              eq(receipts.paymentMethod, "CASH"),
              lt(eventAt, endExclusive),
            )),
            db.selectDistinct({ id: shifts.branchId }).from(shifts).where(lt(shifts.openedAt, endExclusive)),
            db.selectDistinct({ id: cashTransfers.fromBranchId }).from(cashTransfers),
          ]);
          const ids = new Set<number>(lines.map((line) => line.branchId));
          for (const row of [...treasuryBranches, ...shiftBranches, ...transferBranches]) {
            if (row.id != null) ids.add(Number(row.id));
          }
          scopedBranches = Array.from(ids, (id) => ({ id }));
        }

        const scopedBranchIds = scopedBranches.map((branch) => Number(branch.id));
        const scopeReceipt = scopedBranchIds.length > 0
          ? [inArray(receipts.branchId, scopedBranchIds)]
          : [];

        // وجود قيد SF يعني أن الوردية تخضع للعقد الحديث، فلا يجوز إسقاط وردية ذات
        // إيصالٍ مربوط بفرع/مبلغ مختلف وكأنها وردية تاريخية بلا دليل. هذا فساد دليل
        // ماليّ، ولذلك نحجب الموضع النهائي بدلاً من نشر مجموع خزينة ودرج غير متقابلين.
        const [invalidOpeningFloat] = scopedBranchIds.length === 0
          ? [{ count: 0 }]
          : await db
              .select({ count: sql<number>`COUNT(*)` })
              .from(shifts)
              .leftJoin(openingFloatEntry, openingFloatEntryJoin)
              .leftJoin(openingFloatReceipt, openingFloatReceiptJoin)
              .where(and(
                inArray(shifts.branchId, scopedBranchIds),
                lt(shifts.openedAt, endExclusive),
                or(
                  and(
                    sql`${shifts.openingBalance} > 0`,
                    gte(shifts.openedAt, SHIFT_FLOAT_CONTRACT_CUTOFF),
                    isNull(openingFloatEntry.id),
                  ),
                  and(
                    isNotNull(openingFloatEntry.id),
                    sql`NOT COALESCE((${openingFloatLinkContract!}), FALSE)`,
                  ),
                ),
              ));
        if (Number(invalidOpeningFloat?.count ?? 0) > 0) return null;

        // استعلامات موضع محدودة ومجمّعة؛ لا نعيد بناء بصمات دليل اليوم لكل فرع عند
        // عرض «كل الفروع»، فذلك يمسح التاريخ الكامل مرات متكررة بلا حاجة للتقرير.
        const [treasuryRow] = await db
          .select({
            amount: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE -${receipts.amount} END), 0)`,
          })
          .from(receipts)
          .where(and(
            ...scopeReceipt,
            eq(receipts.cashBucket, "TREASURY"),
            eq(receipts.paymentMethod, "CASH"),
            eq(receipts.approvalStatus, "APPROVED"),
            inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
            lt(eventAt, endExclusive),
          ));
        const expectedTreasuryCash = money(treasuryRow?.amount ?? 0);

        const custodySourceReceipt = alias(receipts, "dayCloseCustodySourceReceipt");
        const custodyTargetReceipt = alias(receipts, "dayCloseCustodyTargetReceipt");
        const custodySourceEventAt = custodySourceReceipt.cashEventAt;
        const custodyTargetEventAt = custodyTargetReceipt.cashEventAt;
        const custodyTargetAcceptEvidence = db
          .select({
            receiptId: accountingEntries.receiptId,
            branchId: accountingEntries.branchId,
            amount: accountingEntries.amount,
          })
          .from(accountingEntries)
          .where(and(
            eq(accountingEntries.entryType, "CASH_TRANSFER_IN"),
            isNotNull(accountingEntries.receiptId),
            sql`${accountingEntries.dedupeKey} = CONCAT('CASH_CUSTODY_ACCEPT:', ${accountingEntries.receiptId})`,
          ))
          .groupBy(
            accountingEntries.receiptId,
            accountingEntries.branchId,
            accountingEntries.amount,
          )
          .as("dayCloseCustodyTargetAcceptEvidence");
        const custodyTargetPostingContract = or(
          eq(custodyTargetReceipt.status, "PENDING"),
          and(
            inArray(custodyTargetReceipt.status, [...MATERIALIZED_RECEIPT_STATUSES]),
            gte(custodyTargetEventAt, endExclusive),
          ),
          eq(custodySourceEvidence.entryType, "CASH_HANDOVER"),
          and(
            eq(custodySourceEvidence.entryType, "CASH_TRANSFER_OUT"),
            isNotNull(custodyTargetAcceptEvidence.receiptId),
          ),
        );
        const sourceScope = scopedBranchIds.length > 0
          ? [inArray(custodySourceReceipt.branchId, scopedBranchIds)]
          : [];
        const targetScope = scopedBranchIds.length > 0
          ? [inArray(custodyTargetReceipt.branchId, scopedBranchIds)]
          : [];
        const matchingCustodyTargetBase = and(
          eq(custodyTargetReceipt.branchId, custodySourceReceipt.branchId),
          eq(custodyTargetReceipt.cashBucket, "TREASURY"),
          eq(custodyTargetReceipt.paymentMethod, "CASH"),
          eq(custodyTargetReceipt.approvalStatus, "APPROVED"),
          eq(custodyTargetReceipt.refNorm, custodySourceReceipt.refNorm),
          eq(custodyTargetReceipt.amount, custodySourceReceipt.amount),
          eq(custodyTargetReceipt.direction, "IN"),
          isNull(custodyTargetReceipt.voucherNumber),
          isNull(custodyTargetReceipt.invoiceId),
          isNull(custodyTargetReceipt.workOrderId),
          isNull(custodyTargetReceipt.reservationId),
        );
        const matchingCustodySourceBase = and(
          eq(custodySourceReceipt.branchId, custodyTargetReceipt.branchId),
          eq(custodySourceReceipt.cashBucket, "DRAWER"),
          eq(custodySourceReceipt.paymentMethod, "CASH"),
          eq(custodySourceReceipt.approvalStatus, "APPROVED"),
          eq(custodySourceReceipt.status, "COMPLETED"),
          eq(custodySourceReceipt.refNorm, custodyTargetReceipt.refNorm),
          eq(custodySourceReceipt.amount, custodyTargetReceipt.amount),
          eq(custodySourceReceipt.direction, "OUT"),
          lt(custodySourceEventAt, endExclusive),
        );
        const custodyInTransitTarget = or(
          eq(custodyTargetReceipt.status, "PENDING"),
          and(
            inArray(custodyTargetReceipt.status, [...MATERIALIZED_RECEIPT_STATUSES]),
            gte(custodyTargetEventAt, endExclusive),
          ),
        );
        const custodyTargetContractState = or(
          eq(custodyTargetReceipt.status, "PENDING"),
          inArray(custodyTargetReceipt.status, [...MATERIALIZED_RECEIPT_STATUSES]),
        );
        const custodyReference = or(
          sql`${custodySourceReceipt.refNorm} LIKE 'CH-%'`,
          sql`${custodySourceReceipt.refNorm} LIKE 'CD-%'`,
        );
        const targetCustodyReference = or(
          sql`${custodyTargetReceipt.refNorm} LIKE 'CH-%'`,
          sql`${custodyTargetReceipt.refNorm} LIKE 'CD-%'`,
        );

        // العهدة بالطريق تبدأ عند حدث خروج الدرج، لا عند إنشاء إيصال الاستلام. قد يُنشأ
        // إيصال الطرف الثاني بعد منتصف الليل؛ النقد يبقى موجوداً بالطريق عند حد اليوم.
        const [custodyTransitRow] = await db
          .select({ amount: sql<string>`COALESCE(SUM(${custodySourceReceipt.amount}), 0)` })
          .from(custodySourceReceipt)
          .innerJoin(
            custodySourceEvidence,
            eq(custodySourceEvidence.receiptId, custodySourceReceipt.id),
          )
          .where(and(
            ...sourceScope,
            eq(custodySourceReceipt.direction, "OUT"),
            eq(custodySourceReceipt.cashBucket, "DRAWER"),
            eq(custodySourceReceipt.paymentMethod, "CASH"),
            eq(custodySourceReceipt.approvalStatus, "APPROVED"),
            eq(custodySourceReceipt.status, "COMPLETED"),
            custodyReference,
            lt(custodySourceEventAt, endExclusive),
            exists(
              db.select({ id: custodyTargetReceipt.id })
                .from(custodyTargetReceipt)
                .where(and(matchingCustodyTargetBase, custodyInTransitTarget)),
            ),
          ));

        // أي نصف عقد منفرد يجعل الرقم النهائي غير قابل للإثبات: هدف بلا خروج مادي،
        // أو خروج بلا هدف استلام. لا نخمن مكان النقد ولا نسرّب مبلغ عهدة غير موثقة.
        const custodyTargetGrouped = db
          .select({
            branchId: custodyTargetReceipt.branchId,
            refNorm: custodyTargetReceipt.refNorm,
            amount: custodyTargetReceipt.amount,
            anyTransferAcceptedOrInTransit: sql<number>`MAX(CASE WHEN ${or(
              eq(custodyTargetReceipt.status, "PENDING"),
              and(
                inArray(custodyTargetReceipt.status, [...MATERIALIZED_RECEIPT_STATUSES]),
                gte(custodyTargetEventAt, endExclusive),
              ),
              isNotNull(custodyTargetAcceptEvidence.receiptId),
            )} THEN 1 ELSE 0 END)`.as("anyTransferAcceptedOrInTransit"),
          })
          .from(custodyTargetReceipt)
          .leftJoin(
            custodyTargetAcceptEvidence,
            and(
              eq(custodyTargetAcceptEvidence.receiptId, custodyTargetReceipt.id),
              eq(custodyTargetAcceptEvidence.branchId, custodyTargetReceipt.branchId),
              eq(custodyTargetAcceptEvidence.amount, custodyTargetReceipt.amount),
            ),
          )
          .where(and(
            ...targetScope,
            eq(custodyTargetReceipt.cashBucket, "TREASURY"),
            eq(custodyTargetReceipt.paymentMethod, "CASH"),
            eq(custodyTargetReceipt.approvalStatus, "APPROVED"),
            eq(custodyTargetReceipt.direction, "IN"),
            isNull(custodyTargetReceipt.voucherNumber),
            isNull(custodyTargetReceipt.invoiceId),
            isNull(custodyTargetReceipt.workOrderId),
            isNull(custodyTargetReceipt.reservationId),
            targetCustodyReference,
            custodyTargetContractState,
          ))
          .groupBy(
            custodyTargetReceipt.branchId,
            custodyTargetReceipt.refNorm,
            custodyTargetReceipt.amount,
          )
          .as("dayCloseCustodyTargetGrouped");
        const [invalidCustodySource] = await db
          .select({ count: sql<number>`COUNT(*)` })
          .from(custodySourceReceipt)
          .innerJoin(
            custodySourceEvidence,
            eq(custodySourceEvidence.receiptId, custodySourceReceipt.id),
          )
          .leftJoin(
            custodyTargetGrouped,
            and(
              eq(custodyTargetGrouped.branchId, custodySourceReceipt.branchId),
              eq(custodyTargetGrouped.refNorm, custodySourceReceipt.refNorm),
              eq(custodyTargetGrouped.amount, custodySourceReceipt.amount),
            ),
          )
          .where(and(
            ...sourceScope,
            eq(custodySourceReceipt.direction, "OUT"),
            eq(custodySourceReceipt.cashBucket, "DRAWER"),
            eq(custodySourceReceipt.paymentMethod, "CASH"),
            eq(custodySourceReceipt.approvalStatus, "APPROVED"),
            inArray(custodySourceReceipt.status, [...MATERIALIZED_RECEIPT_STATUSES]),
            custodyReference,
            lt(custodySourceEventAt, endExclusive),
            or(
              ne(custodySourceReceipt.status, "COMPLETED"),
              isNull(custodyTargetGrouped.branchId),
              and(
                ne(custodySourceEvidence.entryType, "CASH_HANDOVER"),
                or(
                  ne(custodySourceEvidence.entryType, "CASH_TRANSFER_OUT"),
                  ne(custodyTargetGrouped.anyTransferAcceptedOrInTransit, 1),
                ),
              ),
            ),
          ));
        const [invalidCustodyTarget] = await db
          .select({ count: sql<number>`COUNT(*)` })
          .from(custodyTargetReceipt)
          .leftJoin(
            custodyTargetAcceptEvidence,
            and(
              eq(custodyTargetAcceptEvidence.receiptId, custodyTargetReceipt.id),
              eq(custodyTargetAcceptEvidence.branchId, custodyTargetReceipt.branchId),
              eq(custodyTargetAcceptEvidence.amount, custodyTargetReceipt.amount),
            ),
          )
          .where(and(
            ...targetScope,
            eq(custodyTargetReceipt.direction, "IN"),
            eq(custodyTargetReceipt.cashBucket, "TREASURY"),
            eq(custodyTargetReceipt.paymentMethod, "CASH"),
            eq(custodyTargetReceipt.approvalStatus, "APPROVED"),
            isNull(custodyTargetReceipt.voucherNumber),
            isNull(custodyTargetReceipt.invoiceId),
            isNull(custodyTargetReceipt.workOrderId),
            isNull(custodyTargetReceipt.reservationId),
            targetCustodyReference,
            lt(custodyTargetEventAt, endExclusive),
            custodyTargetContractState,
            notExists(
              db.select({ id: custodySourceReceipt.id })
                .from(custodySourceReceipt)
                .innerJoin(
                  custodySourceEvidence,
                  eq(custodySourceEvidence.receiptId, custodySourceReceipt.id),
                )
                .where(and(matchingCustodySourceBase, custodyTargetPostingContract)),
            ),
          ));
        const duplicateCustodyTargets = await db
          .select({ receiptId: custodySourceReceipt.id })
          .from(custodySourceReceipt)
          .innerJoin(
            custodySourceEvidence,
            eq(custodySourceEvidence.receiptId, custodySourceReceipt.id),
          )
          .innerJoin(
            custodyTargetReceipt,
            and(matchingCustodyTargetBase, custodyTargetContractState),
          )
          .leftJoin(
            custodyTargetAcceptEvidence,
            and(
              eq(custodyTargetAcceptEvidence.receiptId, custodyTargetReceipt.id),
              eq(custodyTargetAcceptEvidence.branchId, custodyTargetReceipt.branchId),
              eq(custodyTargetAcceptEvidence.amount, custodyTargetReceipt.amount),
            ),
          )
          .where(and(
            ...sourceScope,
            eq(custodySourceReceipt.direction, "OUT"),
            eq(custodySourceReceipt.cashBucket, "DRAWER"),
            eq(custodySourceReceipt.paymentMethod, "CASH"),
            eq(custodySourceReceipt.approvalStatus, "APPROVED"),
            eq(custodySourceReceipt.status, "COMPLETED"),
            custodyReference,
            lt(custodySourceEventAt, endExclusive),
            custodyTargetPostingContract,
          ))
          .groupBy(custodySourceReceipt.id)
          .having(sql`COUNT(DISTINCT ${custodyTargetReceipt.id}) > 1`);
        const duplicateCustodySources = await db
          .select({ receiptId: custodyTargetReceipt.id })
          .from(custodyTargetReceipt)
          .innerJoin(custodySourceReceipt, matchingCustodySourceBase)
          .innerJoin(
            custodySourceEvidence,
            eq(custodySourceEvidence.receiptId, custodySourceReceipt.id),
          )
          .leftJoin(
            custodyTargetAcceptEvidence,
            and(
              eq(custodyTargetAcceptEvidence.receiptId, custodyTargetReceipt.id),
              eq(custodyTargetAcceptEvidence.branchId, custodyTargetReceipt.branchId),
              eq(custodyTargetAcceptEvidence.amount, custodyTargetReceipt.amount),
            ),
          )
          .where(and(
            ...targetScope,
            eq(custodyTargetReceipt.direction, "IN"),
            eq(custodyTargetReceipt.cashBucket, "TREASURY"),
            eq(custodyTargetReceipt.paymentMethod, "CASH"),
            eq(custodyTargetReceipt.approvalStatus, "APPROVED"),
            isNull(custodyTargetReceipt.voucherNumber),
            isNull(custodyTargetReceipt.invoiceId),
            isNull(custodyTargetReceipt.workOrderId),
            isNull(custodyTargetReceipt.reservationId),
            targetCustodyReference,
            lt(custodyTargetEventAt, endExclusive),
            custodyTargetContractState,
            custodyTargetPostingContract,
          ))
          .groupBy(custodyTargetReceipt.id)
          .having(sql`COUNT(DISTINCT ${custodySourceReceipt.id}) > 1`);
        if (
          Number(invalidCustodySource?.count ?? 0) > 0 ||
          Number(invalidCustodyTarget?.count ?? 0) > 0 ||
          duplicateCustodyTargets.length > 0 ||
          duplicateCustodySources.length > 0
        ) return null;

        const sentReceipt = alias(receipts, "dayCloseTransferSentReceipt");
        const receivedReceipt = alias(receipts, "dayCloseTransferReceivedReceipt");
        const reversalReceipt = alias(receipts, "dayCloseTransferReversalReceipt");
        const sentEventAt = sentReceipt.cashEventAt;
        const receivedEventAt = receivedReceipt.cashEventAt;
        const reversalEventAt = reversalReceipt.cashEventAt;
        const sentReceiptContract = and(
          eq(sentReceipt.branchId, cashTransfers.fromBranchId),
          eq(sentReceipt.direction, "OUT"),
          eq(sentReceipt.paymentMethod, "CASH"),
          eq(sentReceipt.cashBucket, "TREASURY"),
          sql`${sentReceipt.refNorm} = UPPER(TRIM(${cashTransfers.transferNumber}))`,
          eq(sentReceipt.amount, cashTransfers.amount),
          eq(sentReceipt.approvalStatus, "APPROVED"),
          eq(sentReceipt.status, "COMPLETED"),
          exists(
            db.select({ id: accountingEntries.id })
              .from(accountingEntries)
              .where(and(
                eq(accountingEntries.receiptId, sentReceipt.id),
                eq(accountingEntries.entryType, "CASH_TRANSFER_OUT"),
                eq(
                  accountingEntries.dedupeKey,
                  sql`CONCAT('CT_OUT:', ${cashTransfers.transferNumber})`,
                ),
                eq(accountingEntries.branchId, cashTransfers.fromBranchId),
                eq(accountingEntries.amount, cashTransfers.amount),
              )),
          ),
          sql`(
            SELECT COUNT(*) FROM accountingEntries dayCloseSentEntryCount
            WHERE dayCloseSentEntryCount.receiptId = ${sentReceipt.id}
              AND dayCloseSentEntryCount.createdAt < ${endExclusive}
          ) = CASE WHEN ${cashTransfers.receivedReceiptId} IS NOT NULL
            AND ${receivedEventAt} < ${endExclusive} THEN 2 ELSE 1 END`,
        );
        const receivedReceiptContract = and(
          eq(receivedReceipt.branchId, cashTransfers.toBranchId),
          eq(receivedReceipt.direction, "IN"),
          eq(receivedReceipt.paymentMethod, "CASH"),
          eq(receivedReceipt.cashBucket, "TREASURY"),
          sql`${receivedReceipt.refNorm} = UPPER(TRIM(${cashTransfers.transferNumber}))`,
          eq(receivedReceipt.amount, cashTransfers.amount),
          eq(receivedReceipt.approvalStatus, "APPROVED"),
          eq(receivedReceipt.status, "COMPLETED"),
          exists(
            db.select({ id: accountingEntries.id })
              .from(accountingEntries)
              .where(and(
                eq(accountingEntries.receiptId, receivedReceipt.id),
                eq(accountingEntries.entryType, "CASH_TRANSFER_IN"),
                eq(
                  accountingEntries.dedupeKey,
                  sql`CONCAT('CT_IN:', ${cashTransfers.transferNumber})`,
                ),
                eq(accountingEntries.branchId, cashTransfers.toBranchId),
                eq(accountingEntries.amount, cashTransfers.amount),
              )),
          ),
          exists(
            db.select({ id: accountingEntries.id })
              .from(accountingEntries)
              .where(and(
                eq(accountingEntries.receiptId, sentReceipt.id),
                eq(accountingEntries.entryType, "CASH_TRANSFER_OUT"),
                eq(
                  accountingEntries.dedupeKey,
                  sql`CONCAT('CT_CLEAR_OUT:', ${cashTransfers.transferNumber})`,
                ),
                eq(accountingEntries.branchId, cashTransfers.fromBranchId),
                eq(accountingEntries.amount, cashTransfers.amount),
              )),
          ),
          sql`(
            SELECT COUNT(*) FROM accountingEntries dayCloseReceivedEntryCount
            WHERE dayCloseReceivedEntryCount.receiptId = ${receivedReceipt.id}
              AND dayCloseReceivedEntryCount.createdAt < ${endExclusive}
          ) = 1`,
        );
        const reversalReceiptContract = and(
          eq(reversalReceipt.branchId, cashTransfers.fromBranchId),
          eq(reversalReceipt.direction, "IN"),
          eq(reversalReceipt.paymentMethod, "CASH"),
          eq(reversalReceipt.cashBucket, "TREASURY"),
          sql`${reversalReceipt.refNorm} = CONCAT('CANCEL-', UPPER(TRIM(${cashTransfers.transferNumber})))`,
          eq(reversalReceipt.amount, cashTransfers.amount),
          eq(reversalReceipt.approvalStatus, "APPROVED"),
          eq(reversalReceipt.status, "COMPLETED"),
          exists(
            db.select({ id: accountingEntries.id })
              .from(accountingEntries)
              .where(and(
                eq(accountingEntries.receiptId, reversalReceipt.id),
                eq(accountingEntries.entryType, "CASH_TRANSFER_IN"),
                eq(
                  accountingEntries.dedupeKey,
                  sql`CONCAT('CT_OUT_REV:', ${cashTransfers.transferNumber})`,
                ),
                eq(accountingEntries.branchId, cashTransfers.fromBranchId),
                eq(accountingEntries.amount, cashTransfers.amount),
              )),
          ),
          sql`(
            SELECT COUNT(*) FROM accountingEntries dayCloseReversalEntryCount
            WHERE dayCloseReversalEntryCount.receiptId = ${reversalReceipt.id}
              AND dayCloseReversalEntryCount.createdAt < ${endExclusive}
          ) = 1`,
        );
        const transferScope = and(
          or(
            inArray(cashTransfers.fromBranchId, scopedBranchIds),
            inArray(cashTransfers.toBranchId, scopedBranchIds),
          ),
          lt(sentEventAt, endExclusive),
        );
        const transferSourceValidationScope = and(
          inArray(cashTransfers.fromBranchId, scopedBranchIds),
          or(
            lt(sentEventAt, endExclusive),
            and(
              isNotNull(cashTransfers.reversalReceiptId),
              lt(reversalEventAt, endExclusive),
            ),
          ),
        );
        const transferValidationScope = or(
          transferSourceValidationScope,
          and(
            inArray(cashTransfers.toBranchId, scopedBranchIds),
            lt(sentEventAt, endExclusive),
          ),
        );
        const unmaterializedSentTransfer = and(
          isNotNull(sentReceipt.id),
          eq(sentReceipt.branchId, cashTransfers.fromBranchId),
          eq(sentReceipt.direction, "OUT"),
          eq(sentReceipt.paymentMethod, "CASH"),
          isNull(sentReceipt.cashBucket),
          eq(sentReceipt.amount, cashTransfers.amount),
          sql`${sentReceipt.status} IN ('PENDING', 'FAILED', 'CANCELLED')`,
          inArray(sentReceipt.approvalStatus, ["PENDING_APPROVAL", "REJECTED"]),
          inArray(cashTransfers.status, ["IN_TRANSIT", "CANCELLED"]),
          or(
            eq(cashTransfers.status, "CANCELLED"),
            and(
              eq(sentReceipt.status, "PENDING"),
              eq(sentReceipt.approvalStatus, "PENDING_APPROVAL"),
            ),
          ),
          isNull(cashTransfers.receivedReceiptId),
          isNull(cashTransfers.reversalReceiptId),
          sql`NOT EXISTS (
            SELECT 1 FROM accountingEntries dayCloseUnmatSentEntry
            WHERE dayCloseUnmatSentEntry.receiptId = ${sentReceipt.id}
          )`,
        );
        const [invalidTransferEvidence] = scopedBranchIds.length === 0
          ? [{ count: 0 }]
          : await db
              .select({ count: sql<number>`COUNT(*)` })
              .from(cashTransfers)
              .leftJoin(sentReceipt, eq(sentReceipt.id, cashTransfers.sentReceiptId))
              .leftJoin(receivedReceipt, eq(receivedReceipt.id, cashTransfers.receivedReceiptId))
              .leftJoin(reversalReceipt, eq(reversalReceipt.id, cashTransfers.reversalReceiptId))
              .where(and(
                transferValidationScope,
                sql`NOT COALESCE((${unmaterializedSentTransfer!}), FALSE)`,
                or(
                  isNull(sentReceipt.id),
                  sql`NOT COALESCE((${sentReceiptContract!}), FALSE)`,
                  and(
                    isNotNull(cashTransfers.receivedReceiptId),
                    lt(receivedEventAt, endExclusive),
                    or(
                      isNull(receivedReceipt.id),
                      sql`NOT COALESCE((${receivedReceiptContract!}), FALSE)`,
                    ),
                  ),
                  and(
                    isNotNull(cashTransfers.reversalReceiptId),
                    lt(reversalEventAt, endExclusive),
                    or(
                      isNull(reversalReceipt.id),
                      sql`NOT COALESCE((${reversalReceiptContract!}), FALSE)`,
                    ),
                  ),
                  and(
                    isNotNull(cashTransfers.receivedReceiptId),
                    isNotNull(cashTransfers.reversalReceiptId),
                    lt(receivedEventAt, endExclusive),
                    lt(reversalEventAt, endExclusive),
                  ),
                ),
              ));
        if (Number(invalidTransferEvidence?.count ?? 0) > 0) return null;
        const [transferTransitRow] = scopedBranchIds.length === 0
          ? [{ amount: "0.00" }]
          : await db
              .select({ amount: sql<string>`COALESCE(SUM(${cashTransfers.amount}), 0)` })
              .from(cashTransfers)
              .innerJoin(sentReceipt, eq(sentReceipt.id, cashTransfers.sentReceiptId))
              .leftJoin(receivedReceipt, eq(receivedReceipt.id, cashTransfers.receivedReceiptId))
              .leftJoin(reversalReceipt, eq(reversalReceipt.id, cashTransfers.reversalReceiptId))
              .where(and(
                transferScope,
                sentReceiptContract,
                lt(sentEventAt, endExclusive),
                or(
                  isNull(cashTransfers.receivedReceiptId),
                  gte(receivedEventAt, endExclusive),
                ),
                or(
                  isNull(cashTransfers.reversalReceiptId),
                  gte(reversalEventAt, endExclusive),
                ),
              ));
        const cashInTransit = money(custodyTransitRow?.amount ?? 0).plus(transferTransitRow?.amount ?? 0);

        // موضع الدرج عند حدّ التقرير لا عند الحالة الحالية للوردية. الوردية التي أُغلقت
        // في اليوم التالي كانت ما تزال مفتوحة عند القطع، وتسليمٌ لاحق لا يمحو رصيدها تاريخياً.
        const cutoffReceiptShift = alias(shifts, "dayCloseCutoffReceiptShift");
        const cutoffDrawerReceipts = db
          .select({
            shiftId: receipts.shiftId,
            cashIn: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'IN' THEN ${receipts.amount} ELSE 0 END), 0)`.as("cashIn"),
            cashOut: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' THEN ${receipts.amount} ELSE 0 END), 0)`.as("cashOut"),
            handoversCash: sql<string>`COALESCE(SUM(CASE WHEN ${receipts.direction} = 'OUT' AND ${custodySourceEvidence.receiptId} IS NOT NULL AND ${receipts.refNorm} LIKE 'CH-%' THEN ${receipts.amount} WHEN ${receipts.direction} = 'IN' AND ${receipts.refNorm} LIKE 'SHR-%' THEN -${receipts.amount} ELSE 0 END), 0)`.as("handoversCash"),
          })
          .from(receipts)
          .innerJoin(
            cutoffReceiptShift,
            and(
              eq(cutoffReceiptShift.id, receipts.shiftId),
              eq(cutoffReceiptShift.branchId, receipts.branchId),
            ),
          )
          .leftJoin(custodySourceEvidence, eq(custodySourceEvidence.receiptId, receipts.id))
          .where(and(
            ...(scopedBranchIds.length > 0 ? [inArray(receipts.branchId, scopedBranchIds)] : []),
            ...materializedDrawerCashConditions(),
            lt(eventAt, endExclusive),
          ))
          .groupBy(receipts.shiftId)
          .as("cutoffDrawerReceipts");
        const closedByCutoff = sql`${shifts.status} = 'CLOSED' AND ${shifts.closedAt} IS NOT NULL AND ${shifts.closedAt} < ${endExclusive}`;
        const drawerAtCutoff = sql`CASE
          WHEN ${closedByCutoff} AND ${shifts.countedCash} IS NOT NULL
            THEN ${shifts.countedCash} - COALESCE(${cutoffDrawerReceipts.handoversCash}, 0)
          ELSE ${shifts.openingBalance}
            + COALESCE(${cutoffDrawerReceipts.cashIn}, 0)
            - COALESCE(${cutoffDrawerReceipts.cashOut}, 0)
          END`;
        const [cutoffPosition] = scopedBranchIds.length === 0
          ? [{ expectedDrawersCash: "0.00", openAtCutoffCount: 0, unsettledDrawerCount: 0 }]
          : await db
              .select({
                expectedDrawersCash: sql<string>`COALESCE(SUM(${drawerAtCutoff}), 0)`,
                openAtCutoffCount: sql<number>`COALESCE(SUM(CASE WHEN NOT (${closedByCutoff}) THEN 1 ELSE 0 END), 0)`,
                unsettledDrawerCount: sql<number>`COALESCE(SUM(CASE WHEN ${drawerAtCutoff} <> 0 OR (${closedByCutoff} AND ${shifts.countedCash} IS NULL) THEN 1 ELSE 0 END), 0)`,
              })
              .from(shifts)
              .leftJoin(cutoffDrawerReceipts, eq(cutoffDrawerReceipts.shiftId, shifts.id))
              .leftJoin(openingFloatEntry, openingFloatEntryJoin)
              .leftJoin(openingFloatReceipt, openingFloatReceiptJoin)
              .where(and(
                inArray(shifts.branchId, scopedBranchIds),
                lt(shifts.openedAt, endExclusive),
                fundedShiftVisibleAtCutoff,
              ));
        const expectedDrawersCash = money(cutoffPosition?.expectedDrawersCash ?? 0);
        const openAtCutoffCount = Number(cutoffPosition?.openAtCutoffCount ?? 0);
        const unsettledDrawerCount = Number(cutoffPosition?.unsettledDrawerCount ?? 0);
        const [unmatchedDay] = scopedBranchIds.length === 0
          ? [{ count: 0 }]
          : await db
              .select({
                count: sql<number>`COALESCE(SUM(CASE WHEN
                  ${shifts.closedAt} IS NULL OR ${shifts.closedAt} >= ${endExclusive}
                  OR (${shifts.reconciliationStatus} <> 'MATCHED' AND ${shifts.reconciliationStatus} <> 'MANAGER_APPROVED')
                  OR (${shifts.reconciliationStatus} = 'MATCHED' AND (
                    ${shifts.variance} IS NULL OR ${shifts.variance} <> 0
                    OR ${shifts.expectedCash} IS NULL OR ${shifts.countedCash} IS NULL
                    OR ${shifts.expectedCash} <> ${shifts.countedCash}
                  ))
                  OR (${shifts.reconciliationStatus} = 'MANAGER_APPROVED' AND (
                    ${shifts.variance} IS NULL
                    OR ${shifts.expectedCash} IS NULL
                    OR ${shifts.countedCash} IS NULL
                    OR (${shifts.variance} <> 0 AND NOT EXISTS (
                      SELECT 1 FROM receipts sv
                      WHERE sv.shiftId = ${shifts.id}
                        AND sv.referenceNumber = CONCAT('SV-', ${shifts.id})
                        AND sv.receiptStatus = 'COMPLETED'
                        AND sv.amount = ABS(${shifts.variance})
                    ))
                  ))
                  THEN 1 ELSE 0 END), 0)`,
              })
              .from(shifts)
              .leftJoin(openingFloatEntry, openingFloatEntryJoin)
              .leftJoin(openingFloatReceipt, openingFloatReceiptJoin)
              .where(and(
                inArray(shifts.branchId, scopedBranchIds),
                shiftReconciledOnDay,
                fundedShiftVisibleAtCutoff,
              ));

        // أي نقد مادي غير منسوب لخزينة أو لوردية لا يدخل المعادلة، ولذلك لا يجوز
        // نشر رقم نهائي ناقص حتى تُعالج السجلات اليتيمة في تقرير المعالجة.
        const orphanReceiptShift = alias(shifts, "dayCloseOrphanReceiptShift");
        const [orphanCash] = await db
          .select({ count: sql<number>`COUNT(*)` })
          .from(receipts)
          .leftJoin(orphanReceiptShift, eq(orphanReceiptShift.id, receipts.shiftId))
          .where(and(
            // في عرض كل الفروع يجب فحص كل النقد المادي مباشرةً؛ قائمة الفروع
            // المشتقة من الخزائن/الورديات لا تشمل فرعاً لا يحمل إلا سجلاً يتيماً.
            ...(opts.branchId != null ? [eq(receipts.branchId, opts.branchId)] : []),
            eq(receipts.paymentMethod, "CASH"),
            eq(receipts.approvalStatus, "APPROVED"),
            inArray(receipts.status, [...MATERIALIZED_RECEIPT_STATUSES]),
            lt(eventAt, endExclusive),
            or(
              isNull(receipts.cashBucket),
              and(
                eq(receipts.cashBucket, "DRAWER"),
                or(
                  isNull(receipts.shiftId),
                  isNull(orphanReceiptShift.id),
                  ne(orphanReceiptShift.branchId, receipts.branchId),
                ),
              ),
            ),
          ));
        if (Number(orphanCash?.count ?? 0) > 0) return null;

        const isReadyForFinalCount =
          openAtCutoffCount === 0 &&
          unsettledDrawerCount === 0 &&
          Number(unmatchedDay?.count ?? 0) === 0 &&
          cashInTransit.isZero();
        return {
          branchCount: scopedBranches.length,
          expectedTreasuryCash: toDbMoney(expectedTreasuryCash),
          expectedDrawersCash: toDbMoney(expectedDrawersCash),
          cashInTransit: toDbMoney(cashInTransit),
          expectedCashOnHand: toDbMoney(expectedTreasuryCash.plus(expectedDrawersCash).plus(cashInTransit)),
          isReadyForFinalCount,
        };
      })();

  const carryoverReferences: DayCloseCarryoverReference[] = carryoverRefRows
    .filter((row) => !protectedShiftIds.has(Number(row.shiftId)))
    .map((row) => {
      const openedBeforeStart = new Date(row.openedAt).getTime() < start.getTime();
      const referenceKind: DayCloseCarryoverReference["referenceKind"] =
        openedBeforeStart ? "STILL_OPEN_FROM_PRIOR_DAY" : "CLOSED_LATER";
      const label =
        referenceKind === "CLOSED_LATER"
          ? formatDayCloseCarryoverOutLabel(row.closedAt)
          : row.status === "CLOSED" && row.closedAt
            ? `وردية مفتوحة من يوم سابق وبقيت جارية في هذا اليوم (${formatDayCloseCarryoverOutLabel(row.closedAt)})`
            : "وردية مفتوحة من يوم سابق وما زالت جارية بدون إغلاق";
      return {
        shiftId: Number(row.shiftId),
        branchId: Number(row.branchId),
        branchName: row.branchName ?? null,
        userId: Number(row.userId),
        userName: row.userName ?? null,
        shiftType: row.shiftType as "RETAIL" | "RECEPTION" | "PRINT_SERVICES",
        status: row.status as "OPEN" | "CLOSED",
        openedAt: row.openedAt,
        closedAt: row.closedAt ?? null,
        referenceKind,
        label,
      };
    });

  return {
    date: opts.date,
    branchId: opts.branchId ?? null,
    shifts: lines,
    carryoverReferences,
    withheldBlindCountShiftCount,
    directOperations,
    directMovements: (() => {
      let tIn = money(0);
      let tOut = money(0);
      const details = directMovementsRes.map((r) => {
        const amt = money(r.amount);
        if (r.direction === 'IN') tIn = tIn.plus(amt);
        else tOut = tOut.plus(amt);
        return {
          id: r.id,
          time: new Date(r.eventAt).toISOString(),
          userName: r.userName,
          direction: r.direction as 'IN' | 'OUT',
          amount: toDbMoney(amt),
          description: r.description || r.referenceNumber || ''
        };
      });
      return {
        count: details.length,
        net: toDbMoney(tIn.minus(tOut)),
        in: toDbMoney(tIn),
        out: toDbMoney(tOut),
        details
      };
    })(),
    receptionExtras: {
      fundedDrafts: {
        count: Number(fundedRow?.c ?? 0),
        heldNet: toDbMoney(money(fundedRow?.t ?? 0)),
      },
      discountByUser,
    },
    cashPosition,
    failedSections,
    totals: {
      shiftCount: lines.length,
      openCount,
      closedCount,
      opening: toDbMoney(tOpening),
      // هذا الكائن يصف الورديات فقط. دمج حركة الخزينة هنا كان يجعل صرف
      // الخزينة يظهر كعجز في الأدراج رغم عدم خروجه منها.
      salesCash: toDbMoney(tSales),
      collectionsCash: toDbMoney(tColl),
      otherIn: toDbMoney(tOtherIn),
      cashIn: toDbMoney(tCashIn),
      returnsCash: toDbMoney(tReturns),
      expensesCash: toDbMoney(tExpenses),
      otherOut: toDbMoney(tOtherOut),
      operatingOut: toDbMoney(tOpOut),
      handoversCash: toDbMoney(tHandovers),
      cashDrops: toDbMoney(tCashDrops),
      expected: toDbMoney(tExpected),
      counted: toDbMoney(tCounted),
      drift: toDbMoney(tDrift),
      retainedInDrawer: toDbMoney(tRetained),
      closedExpected: toDbMoney(tClosedExpected),
      openRunningExpected: toDbMoney(tOpenRunningExpected),
      physicalDrawerCash: toDbMoney(tRetained.plus(tOpenRunningExpected)),
      directSalesCash: toDbMoney(directSales),
      directCollectionsCash: toDbMoney(directCollections),
      directOtherIn: toDbMoney(directOtherIn),
      directCashIn: toDbMoney(directCashIn),
      directReturnsCash: toDbMoney(directReturns),
      directExpensesCash: toDbMoney(directExpenses),
      directOtherOut: toDbMoney(directOtherOut),
      directOperatingOut: toDbMoney(directOperatingOut),
      directNetCash: toDbMoney(directNetCash),
      shiftSalesCash: toDbMoney(tSales),
      shiftCollectionsCash: toDbMoney(tColl),
      shiftCashIn: toDbMoney(tCashIn),
      shiftOperatingOut: toDbMoney(tOpOut),
      shiftExpected: toDbMoney(tExpected),
    },
    balancedCount,
    driftCount,
    overCount,
    shortCount,
  };
  }, { gate: "NONE" });
}
