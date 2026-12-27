import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, eq, inArray, like, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import {
  accountingEntries,
  customers,
  deliveryConsignments,
  installmentPlans,
  invoices,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { adjustCustomerBalance, postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { withTx, type Actor } from "../tx";

export interface BadDebtWriteOffInput {
  invoiceId: number;
  /** مبلغ الشطب (اختياري؛ افتراضياً كامل المتبقي غير المشطوب على الفاتورة). */
  amount?: string | null;
  reason: string;
  clientRequestId: string;
}

export interface BadDebtWriteOffResult {
  invoiceId: number;
  invoiceNumber: string;
  customerId: number;
  writtenOffAmount: string;
  remainingAfterWriteOff: string;
  replayed: boolean;
}

/**
 * تعبير SQL صافي شطب الديون المعدومة على فاتورة محددة (موقَّع بعد طرح أي قيد عكس شطب لاحق).
 */
export function invoiceBadDebtWrittenOffSql(invoiceIdExpr: SQLWrapper): SQL<string> {
  return sql<string>`GREATEST(COALESCE((SELECT SUM(ae.amount) FROM accountingEntries ae WHERE ae.invoiceId = ${invoiceIdExpr} AND ae.entryType = 'ADJUST' AND ae.dedupeKey LIKE 'AR_BAD_DEBT_WRITEOFF:%'), 0), 0)`;
}

/**
 * قراءة إجمالي شطب الديون المعدومة المسجَّل على فاتورة محددة داخل المعاملة
 * لمنع التحصيل المزدوج أو الخصم المزدوج للذمة في مسارات القبض والمرتجع والتقسيط والتوصيل.
 */
export async function getInvoiceBadDebtWriteOffTotalTx(
  tx: Tx,
  invoiceId: number,
): Promise<Decimal> {
  const [row] = await tx
    .select({
      total: sql<string>`GREATEST(COALESCE(SUM(${accountingEntries.amount}), 0), 0)`,
    })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.invoiceId, invoiceId),
        eq(accountingEntries.entryType, "ADJUST"),
        like(accountingEntries.dedupeKey, `AR_BAD_DEBT_WRITEOFF:${invoiceId}:%`),
      ),
    );
  return round2(money(row?.total ?? "0"));
}

/** قراءة مجمَّعة لإجمالي شطب الديون المعدومة لمجموعة فواتير بلا N+1. */
export async function getInvoicesBadDebtWriteOffMapTx(
  tx: DB | Tx,
  invoiceIds: number[],
): Promise<Map<number, Decimal>> {
  const ids = Array.from(new Set(invoiceIds.filter((id) => Number.isInteger(id) && id > 0)));
  const out = new Map<number, Decimal>();
  if (ids.length === 0) return out;
  const rows = await tx
    .select({
      invoiceId: accountingEntries.invoiceId,
      total: sql<string>`GREATEST(COALESCE(SUM(${accountingEntries.amount}), 0), 0)`,
    })
    .from(accountingEntries)
    .where(
      and(
        inArray(accountingEntries.invoiceId, ids),
        eq(accountingEntries.entryType, "ADJUST"),
        like(accountingEntries.dedupeKey, "AR_BAD_DEBT_WRITEOFF:%"),
      ),
    )
    .groupBy(accountingEntries.invoiceId);
  for (const r of rows) {
    if (r.invoiceId != null) {
      out.set(Number(r.invoiceId), round2(money(r.total ?? "0")));
    }
  }
  return out;
}

/**
 * عكس الجزء الفائض من شطب الدين المعدوم تلقائياً عند إرجاع أو إلغاء أو تصحيح فاتورة سبق شطبها،
 * بحيث لا تُخصم ذمة العميل مرتين ولا يبقى قيد شطب يتيم على فاتورة مرتجعة أو مستبدَلة (SUPERSEDED).
 */
export async function reverseExcessInvoiceBadDebtWriteOffInTx(
  tx: Tx,
  params: {
    invoiceId: number;
    invoiceNumber: string;
    branchId: number;
    customerId: number;
    maxRetainedWriteOff: Decimal;
    reason: string;
    dedupeSuffix: string;
    actorUserId: number;
  },
): Promise<Decimal> {
  const priorWrittenOff = await getInvoiceBadDebtWriteOffTotalTx(tx, params.invoiceId);
  if (priorWrittenOff.lte(0)) return money(0);
  const cap = round2(Decimal.max(0, params.maxRetainedWriteOff));
  const excess = round2(Decimal.max(0, priorWrittenOff.minus(cap)));
  if (excess.lte(0)) return money(0);

  const postingSource = {
    roleDebits: { AR: excess },
    roleCredits: { LOSSES: excess },
  };
  await postEntry(tx, {
    entryType: "ADJUST",
    dedupeKey: `AR_BAD_DEBT_WRITEOFF:${params.invoiceId}:REV:${params.dedupeSuffix}`,
    branchId: params.branchId,
    invoiceId: params.invoiceId,
    customerId: params.customerId,
    amount: excess.neg(),
    profit: excess,
    notes: `عكس شطب دين معدوم — فاتورة ${params.invoiceNumber}: ${params.reason}`,
    createdBy: params.actorUserId,
    postingIntent: createPostingIntent(
      "ADJUST_AR_BAD_DEBT_WRITEOFF_REVERSAL",
      "ADJUST",
      [debitLine("AR", excess), creditLine("LOSSES", excess)],
      postingSource,
    ),
    postingSourceComponents: postingSource,
  });

  await adjustCustomerBalance(tx, params.customerId, excess);
  return excess;
}

/**
 * شطب دين معدوم محكوم باعتماد المالك (`E1 = أ`):
 * - قيد محاسبي متوازن `ADJUST_AR_BAD_DEBT_WRITEOFF` على الدور المعتمد `LOSSES` (327): `Dr LOSSES / Cr AR`.
 * - معزول كلياً عن `DELIVERY_WRITEOFF` (لا يقبل فاتورة عليها إرسالية COD نشطة غير مسترجعة/مسوّاة).
 * - يخفض ذمة العميل مباشرةً ويدخل تلقائياً في استرداد عمولات البائع (NET_SALES / PROFIT) في `clawbackPosting.ts`.
 */
export async function writeOffInvoiceBadDebtInTx(
  tx: Tx,
  input: BadDebtWriteOffInput,
  actor: Actor & { isOwner?: boolean; role?: string },
): Promise<BadDebtWriteOffResult> {
  if (!actor.isOwner && actor.role !== "admin") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "شطب الديون المعدومة محصور بالمالك فقط",
        why: "إعدام ذمة عميل يترتب عليه خسارة محاسبية مباشرة وعكس عمولة البائع",
        doThis: "اطلب من المالك تنفيذ شطب الدين المعدوم من شاشة الفاتورة أو كشف العميل",
      }),
    });
  }
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب شطب الدين المعدوم مطلوب",
        why: "يجب توثيق سبب مفصل (5 إلى 500 محرف) للتدقيق المالي",
        doThis: "اكتب سبب تعذّر التحصيل بشكل واضح ثم أعد المحاولة",
      }),
    });
  }
  const clientRequestId = input.clientRequestId?.trim() ?? "";
  if (!clientRequestId || clientRequestId.length > 120) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "معرّف العملية مطلوب",
        why: "يلزم معرّف عدم تكرار صالح لمنع شطب الفاتورة مرتين",
        doThis: "حدّث الصفحة وأعد تنفيذ العملية",
      }),
    });
  }

  const fingerprint = idempotencyHash({
    invoiceId: input.invoiceId,
    amount: input.amount ?? null,
    reason,
  });
  const priorId = await checkIdempotency(tx, "ar.badDebtWriteOff", clientRequestId, fingerprint, {
    requireStoredHash: true,
  });

  const [inv] = await tx
    .select()
    .from(invoices)
    .where(eq(invoices.id, input.invoiceId))
    .for("update")
    .limit(1);
  if (!inv) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "الفاتورة غير موجودة",
        why: `لم يُعثر على فاتورة بالمعرّف #${input.invoiceId}`,
        doThis: "تحقق من رقم الفاتورة وحدّث القائمة",
      }),
    });
  }

  if (priorId != null) {
    const [priorEntry] = await tx
      .select({ amount: accountingEntries.amount })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.invoiceId, input.invoiceId),
          eq(accountingEntries.dedupeKey, `AR_BAD_DEBT_WRITEOFF:${input.invoiceId}:${clientRequestId}`),
        ),
      )
      .limit(1);
    return {
      invoiceId: Number(inv.id),
      invoiceNumber: inv.invoiceNumber,
      customerId: Number(inv.customerId ?? 0),
      writtenOffAmount: round2(money(priorEntry?.amount ?? "0")).toFixed(2),
      remainingAfterWriteOff: "0.00",
      replayed: true,
    };
  }

  if (inv.customerId == null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن شطب دين معدوم لفاتورة بلا عميل مسجّل",
        why: "الشطب المحكوم يخفض ذمة عميل محددة في دفتر الذمم المدينة (AR)",
        doThis: "تأكد من اختيار فاتورة آجلة مربوطة بحساب عميل مسجّل",
      }),
    });
  }
  if (inv.status === "CANCELLED" || inv.status === "RETURNED" || inv.status === "SUPERSEDED") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن شطب فاتورة ملغاة أو مرتجعة",
        why: `حالة الفاتورة الحالية هي ${inv.status} ولا تحمل ذمة قائمة`,
        doThis: "اختر فاتورة نشطة عليها رصيد غير مسدّد",
      }),
    });
  }

  // عزل تام عن مسار عهدة المندوبين (DELIVERY_WRITEOFF): لا يُشطب دين عميل والفاتورة ما زالت في عهدة توصيل حية!
  const activeCodConsignment = await tx
    .select({ id: deliveryConsignments.id, consignmentNumber: deliveryConsignments.consignmentNumber })
    .from(deliveryConsignments)
    .where(
      and(
        eq(deliveryConsignments.invoiceId, Number(inv.id)),
        inArray(deliveryConsignments.status, ["DISPATCHED", "PARTIAL"]),
        sql`${deliveryConsignments.codAmount} > 0`,
      ),
    )
    .limit(1);
  if (activeCodConsignment.length > 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "الفاتورة ما زالت في عهدة توصيل نشطة",
        why: `توجد إرسالية COD حية (${activeCodConsignment[0]!.consignmentNumber}) لهذه الفاتورة، وشطب الدين المعدوم معزول عن عهد المندوبين`,
        doThis: "أنهِ دورة التوصيل أو استخدم تسوية/شطب عهدة المندوب من شاشة التوصيل أولاً",
      }),
    });
  }

  const [activeInstallmentPlan] = await tx
    .select({ id: installmentPlans.id })
    .from(installmentPlans)
    .where(
      and(
        eq(installmentPlans.invoiceId, Number(inv.id)),
        eq(installmentPlans.status, "ACTIVE"),
      ),
    )
    .for("update")
    .limit(1);
  if (activeInstallmentPlan) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "الفاتورة مربوطة بخطة أقساط نشطة",
        why: `توجد خطة أقساط نشطة (#${activeInstallmentPlan.id}) على هذه الفاتورة ولا يجوز إعدام الذمة مع بقاء جدول الأقساط مفتوحاً`,
        doThis: "ألغِ أو أغلق خطة الأقساط النشطة أولاً ثم نفّذ شطب الدين المعدوم",
      }),
    });
  }

  await assertPeriodOpen(tx, new Date());

  // قفل العميل لحماية الرصيد
  const [cust] = await tx
    .select({ id: customers.id })
    .from(customers)
    .where(eq(customers.id, Number(inv.customerId)))
    .for("update")
    .limit(1);
  if (!cust) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "حساب العميل المرتبط بالفاتورة غير موجود",
        why: `لم يُعثر على العميل #${inv.customerId}`,
        doThis: "راجع سجل العملاء قبل تنفيذ الشطب",
      }),
    });
  }

  const [priorWriteOffRow] = await tx
    .select({
      total: sql<string>`COALESCE(SUM(${accountingEntries.amount}), 0)`,
    })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.invoiceId, Number(inv.id)),
        eq(accountingEntries.entryType, "ADJUST"),
        like(accountingEntries.dedupeKey, `AR_BAD_DEBT_WRITEOFF:${Number(inv.id)}:%`),
      ),
    );
  const priorWrittenOff = round2(money(priorWriteOffRow?.total ?? "0"));
  const invoiceOutstanding = round2(
    Decimal.max(
      0,
      money(inv.total)
        .minus(money(inv.returnedTotal ?? "0"))
        .minus(money(inv.paidAmount ?? "0"))
        .minus(priorWrittenOff),
    ),
  );
  if (invoiceOutstanding.lte(0)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يوجد رصيد متبقٍ قابل للشطب على هذه الفاتورة",
        why: "الفاتورة مسدّدة بالكامل أو مشطوبة مسبقاً",
        doThis: "راجع كشف حساب العميل وتأكد من الفواتير المفتوحة فعلياً",
      }),
    });
  }

  const writeOffAmount =
    input.amount != null && String(input.amount).trim() !== ""
      ? round2(money(input.amount))
      : invoiceOutstanding;
  if (writeOffAmount.lte(0) || writeOffAmount.gt(invoiceOutstanding)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مبلغ الشطب غير صالح",
        why: `المبلغ المطلوب (${writeOffAmount.toFixed(2)}) يجب أن يكون أكبر من صفر وألا يتجاوز المتبقي (${invoiceOutstanding.toFixed(2)} د.ع)`,
        doThis: `أدخل مبلغاً حتى ${invoiceOutstanding.toFixed(2)} د.ع أو اتركه فارغاً لشطب كامل المتبقي`,
      }),
    });
  }

  const dedupeKey = `AR_BAD_DEBT_WRITEOFF:${Number(inv.id)}:${clientRequestId}`;
  const postingSource = {
    roleDebits: { LOSSES: writeOffAmount },
    roleCredits: { AR: writeOffAmount },
  };
  await postEntry(tx, {
    entryType: "ADJUST",
    dedupeKey,
    branchId: Number(inv.branchId),
    invoiceId: Number(inv.id),
    customerId: Number(inv.customerId),
    amount: writeOffAmount,
    profit: writeOffAmount.neg(),
    notes: `شطب دين معدوم — فاتورة ${inv.invoiceNumber}: ${reason}`,
    createdBy: actor.userId,
    postingIntent: createPostingIntent(
      "ADJUST_AR_BAD_DEBT_WRITEOFF",
      "ADJUST",
      [debitLine("LOSSES", writeOffAmount), creditLine("AR", writeOffAmount)],
      postingSource,
    ),
    postingSourceComponents: postingSource,
  });

  await adjustCustomerBalance(tx, Number(inv.customerId), writeOffAmount.neg());

  const remainingAfterWriteOff = round2(invoiceOutstanding.minus(writeOffAmount));
  await tx
    .update(invoices)
    .set({
      notes: `${inv.notes ? `${inv.notes} · ` : ""}شطب دين معدوم (${toDbMoney(writeOffAmount)} د.ع): ${reason}`,
    })
    .where(eq(invoices.id, Number(inv.id)));

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: Number(inv.branchId) },
    {
      action: "invoice.badDebtWriteOff",
      entityType: "invoice",
      entityId: Number(inv.id),
      branchId: Number(inv.branchId),
      oldValue: { outstandingBefore: invoiceOutstanding.toFixed(2) },
      newValue: {
        invoiceNumber: inv.invoiceNumber,
        customerId: Number(inv.customerId),
        writtenOffAmount: toDbMoney(writeOffAmount),
        remainingAfterWriteOff: toDbMoney(remainingAfterWriteOff),
        reason,
        dedupeKey,
      },
    },
  );

  await recordIdempotencyKey(tx, "ar.badDebtWriteOff", clientRequestId, Number(inv.id), fingerprint);

  return {
    invoiceId: Number(inv.id),
    invoiceNumber: inv.invoiceNumber,
    customerId: Number(inv.customerId),
    writtenOffAmount: toDbMoney(writeOffAmount),
    remainingAfterWriteOff: toDbMoney(remainingAfterWriteOff),
    replayed: false,
  };
}

export async function writeOffInvoiceBadDebt(
  input: BadDebtWriteOffInput,
  actor: Actor & { isOwner?: boolean; role?: string },
): Promise<BadDebtWriteOffResult> {
  return withTx((tx) => writeOffInvoiceBadDebtInTx(tx, input, actor));
}
