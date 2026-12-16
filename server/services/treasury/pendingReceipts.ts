import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import {
  accountingEntries,
  cashCustodyCounts,
  receipts,
  shifts,
  users,
} from "../../../drizzle/schema";
import type { TrpcContext } from "../../context";
import type { Tx } from "../../db";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { validateCashBreakdown, type CashBreakdown } from "../cash/countValidation";
import { lockCashSourceForUpdate } from "../cash/cashAvailability";
import { postEntry } from "../ledgerService";
import { money } from "../money";
import { requireDb, withTx, type Actor } from "../tx";
import { assertOperationAuthorityTx, loadOperationUserTx } from "../authorization/operationAuthority";
import { cashHandoverRecipientAllowed } from "../authorization/operationRecipientEligibility";

export interface PendingTreasuryReceipt {
  id: number;
  branchId: number;
  referenceNumber: string;
  description: string | null;
  createdAt: Date;
  source: "CASH_DROP" | "CASH_HANDOVER";
  /** مالك الدرج الذي خرج منه النقد، لا الموظف المعيّن لاستلامه. */
  sourceEmployeeName: string | null;
  sourceShiftId: number | null;
  hasVarianceCount?: boolean;
  latestCountByUserId?: number | null;
}

type AuditContext = Pick<TrpcContext, "user" | "req">;

function canonicalBreakdown(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "{}";
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
    ),
  );
}

function contractSource(
  referenceNumber: string,
): PendingTreasuryReceipt["source"] | null {
  const normalized = referenceNumber.trim().toUpperCase();
  if (normalized.startsWith("CD-")) return "CASH_DROP";
  if (normalized.startsWith("CH-")) return "CASH_HANDOVER";
  return null;
}

async function resolveUniqueCustodySourceTx(
  tx: Tx,
  args: { branchId: number; referenceNumber: string; amount: string },
) {
  const declared = money(args.amount);
  const sourceRows = await tx
    .select({
      id: receipts.id,
      amount: receipts.amount,
      createdBy: receipts.createdBy,
      shiftId: receipts.shiftId,
    })
    .from(receipts)
    .where(
      and(
        eq(receipts.branchId, args.branchId),
        sql`UPPER(TRIM(${receipts.referenceNumber})) = UPPER(TRIM(${args.referenceNumber}))`,
        eq(receipts.direction, "OUT"),
        eq(receipts.paymentMethod, "CASH"),
        eq(receipts.cashBucket, "DRAWER"),
        eq(receipts.status, "COMPLETED"),
        eq(receipts.approvalStatus, "APPROVED"),
        eq(receipts.amount, declared.toFixed(2)),
      ),
    )
    .for("update");
  const sourceIds = sourceRows.map((row) => Number(row.id));
  const sourceEntries = sourceIds.length === 0
    ? []
    : await tx
        .select({
          receiptId: accountingEntries.receiptId,
          entryType: accountingEntries.entryType,
          branchId: accountingEntries.branchId,
          amount: accountingEntries.amount,
        })
        .from(accountingEntries)
        .where(
          and(
            inArray(accountingEntries.receiptId, sourceIds),
            inArray(accountingEntries.entryType, ["CASH_TRANSFER_OUT", "CASH_HANDOVER"]),
          ),
        );
  const validSources = sourceRows.flatMap((candidate) => {
    const entries = sourceEntries.filter(
      (entry) => Number(entry.receiptId) === Number(candidate.id),
    );
    if (entries.length !== 1) return [];
    const entry = entries[0];
    if (
      Number(entry.branchId) !== args.branchId ||
      !declared.eq(money(entry.amount))
    ) return [];
    return [{ ...candidate, sourceEntryType: entry.entryType }];
  });
  if (validSources.length !== 1) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "عقد تسليم النقد لا يملك سند خروج مطابقاً وفريداً",
    });
  }
  return validSources[0];
}

/**
 * عهد الاستلام المسندة للمستخدم الحالي فقط. لا تعرض أي سند PENDING عام:
 * المرجع CD/CH + نقد وارد للخزينة + createdBy هو عقد الحيازة.
 */
export async function listMyPendingTreasuryReceipts(
  actor: Actor,
): Promise<PendingTreasuryReceipt[]> {
  // السند الوارد المعلّق يحمل createdBy للمستلم. أمّا مصدر النقد الحقيقي فهو
  // السند الصادر المقابل (DRAWER) ثمّ صاحب الوردية المرتبطة به.
  const sourceReceipt = alias(receipts, "pendingTreasurySourceReceipt");
  const sourceEmployee = alias(users, "pendingTreasurySourceEmployee");
  const rows = await requireDb()
    .select({
      id: receipts.id,
      branchId: receipts.branchId,
      referenceNumber: receipts.referenceNumber,
      description: receipts.description,
      createdAt: receipts.createdAt,
      sourceShiftId: sourceReceipt.shiftId,
      sourceEmployeeName: sourceEmployee.name,
    })
    .from(receipts)
    .leftJoin(
      sourceReceipt,
      and(
        sql`UPPER(TRIM(${sourceReceipt.referenceNumber})) = UPPER(TRIM(${receipts.referenceNumber}))`,
        eq(sourceReceipt.branchId, receipts.branchId),
        eq(sourceReceipt.direction, "OUT"),
        eq(sourceReceipt.paymentMethod, "CASH"),
        eq(sourceReceipt.cashBucket, "DRAWER"),
        eq(sourceReceipt.amount, receipts.amount),
        eq(sourceReceipt.status, "COMPLETED"),
        eq(sourceReceipt.approvalStatus, "APPROVED"),
        sql`(
          SELECT COUNT(*)
          FROM accountingEntries sourceEvidence
          WHERE sourceEvidence.receiptId = ${sourceReceipt.id}
            AND sourceEvidence.entryType IN ('CASH_TRANSFER_OUT', 'CASH_HANDOVER')
            AND sourceEvidence.branchId = ${sourceReceipt.branchId}
            AND sourceEvidence.amount = ${sourceReceipt.amount}
        ) = 1`,
        sql`(
          SELECT COUNT(*)
          FROM receipts custodyCandidate
          WHERE custodyCandidate.branchId = ${receipts.branchId}
            AND UPPER(TRIM(custodyCandidate.referenceNumber)) = UPPER(TRIM(${receipts.referenceNumber}))
            AND custodyCandidate.direction = 'OUT'
            AND custodyCandidate.paymentMethod = 'CASH'
            AND custodyCandidate.cashBucket = 'DRAWER'
            AND custodyCandidate.receiptStatus = 'COMPLETED'
            AND custodyCandidate.receiptApprovalStatus = 'APPROVED'
            AND custodyCandidate.amount = ${receipts.amount}
            AND (
              SELECT COUNT(*)
              FROM accountingEntries candidateEvidence
              WHERE candidateEvidence.receiptId = custodyCandidate.id
                AND candidateEvidence.entryType IN ('CASH_TRANSFER_OUT', 'CASH_HANDOVER')
                AND candidateEvidence.branchId = custodyCandidate.branchId
                AND candidateEvidence.amount = custodyCandidate.amount
            ) = 1
        ) = 1`,
      ),
    )
    .leftJoin(shifts, eq(sourceReceipt.shiftId, shifts.id))
    .leftJoin(sourceEmployee, eq(shifts.userId, sourceEmployee.id))
    .where(
      and(
        eq(receipts.createdBy, actor.userId),
        eq(receipts.direction, "IN"),
        eq(receipts.paymentMethod, "CASH"),
        eq(receipts.cashBucket, "TREASURY"),
        eq(receipts.status, "PENDING"),
        eq(receipts.approvalStatus, "APPROVED"),
        isNull(receipts.voucherNumber),
        isNull(receipts.invoiceId),
        isNull(receipts.workOrderId),
        isNull(receipts.reservationId),
        or(
          sql`UPPER(TRIM(${receipts.referenceNumber})) LIKE 'CD-%'`,
          sql`UPPER(TRIM(${receipts.referenceNumber})) LIKE 'CH-%'`,
        ),
      ),
    )
    .orderBy(asc(receipts.createdAt));

  const baseRows = rows.flatMap((row) => {
    if (row.branchId == null || row.referenceNumber == null) return [];
    const source = contractSource(row.referenceNumber);
    if (!source) return [];
    return [
      {
        id: Number(row.id),
        branchId: Number(row.branchId),
        referenceNumber: row.referenceNumber,
        description: row.description,
        createdAt: row.createdAt,
        source,
        sourceEmployeeName: row.sourceEmployeeName,
        sourceShiftId:
          row.sourceShiftId == null ? null : Number(row.sourceShiftId),
      },
    ];
  });
  if (baseRows.length === 0) return [];
  const recIds = baseRows.map((r) => r.id);
  const countRows = await requireDb()
    .select({
      treasuryReceiptId: cashCustodyCounts.treasuryReceiptId,
      countedByUserId: cashCustodyCounts.countedByUserId,
      status: cashCustodyCounts.status,
    })
    .from(cashCustodyCounts)
    .where(inArray(cashCustodyCounts.treasuryReceiptId, recIds))
    .orderBy(desc(cashCustodyCounts.id));
  const varianceSet = new Set<number>();
  const latestCounterByRec = new Map<number, number>();
  for (const c of countRows) {
    const rid = Number(c.treasuryReceiptId);
    if (!latestCounterByRec.has(rid)) {
      latestCounterByRec.set(rid, Number(c.countedByUserId));
      if (c.status === "VARIANCE_OPEN") varianceSet.add(rid);
    }
  }
  return baseRows.map((r) => ({
    ...r,
    hasVarianceCount: varianceSet.has(r.id),
    latestCountByUserId: latestCounterByRec.get(r.id) ?? null,
  }));
}

export interface PendingTreasuryQueueRow extends PendingTreasuryReceipt {
  /** المستلم المُسنَد إليه العقد حالياً — عمود الرؤية الذي كان غائباً. */
  assignedToId: number;
  assignedToName: string | null;
  assignedToActive: boolean;
  /** عمر العهدة بالأيام — «قديمة» تعني نقداً خارج رصيد الخزينة منذ ذلك الحين. */
  ageDays: number;
}

/**
 * طابور العهد المعلّقة **كلّها** في نطاق المدير — لا المسندة إليه وحده.
 *
 * العلّة التي يسدّها (المسار أ، ورقة ١٦/٨): `listMyPendingTreasuryReceipts` تُظهر العهدة
 * للمستلم المُسنَد إليه فقط، فإن عُطّل أو غادر بقي النقد خارج رصيد الخزينة **بلا أن يراه أحد**
 * — لا شاشة ولا تقرير. ما لا يظهر لا يُكتشَف.
 */
export async function listPendingTreasuryQueue(actor: Actor): Promise<PendingTreasuryQueueRow[]> {
  const sourceReceipt = alias(receipts, "queueSourceReceipt");
  const sourceEmployee = alias(users, "queueSourceEmployee");
  const holder = alias(users, "queueHolder");
  const elevated = actor.role === "admin" || Boolean(actor.isOwner);
  const rows = await requireDb()
    .select({
      id: receipts.id,
      branchId: receipts.branchId,
      referenceNumber: receipts.referenceNumber,
      description: receipts.description,
      createdAt: receipts.createdAt,
      assignedToId: receipts.createdBy,
      assignedToName: holder.name,
      assignedToActive: holder.isActive,
      sourceShiftId: sourceReceipt.shiftId,
      sourceEmployeeName: sourceEmployee.name,
    })
    .from(receipts)
    .leftJoin(holder, eq(receipts.createdBy, holder.id))
    .leftJoin(
      sourceReceipt,
      and(
        sql`UPPER(TRIM(${sourceReceipt.referenceNumber})) = UPPER(TRIM(${receipts.referenceNumber}))`,
        eq(sourceReceipt.branchId, receipts.branchId),
        eq(sourceReceipt.direction, "OUT"),
        eq(sourceReceipt.paymentMethod, "CASH"),
        eq(sourceReceipt.cashBucket, "DRAWER"),
        eq(sourceReceipt.amount, receipts.amount),
        eq(sourceReceipt.status, "COMPLETED"),
        eq(sourceReceipt.approvalStatus, "APPROVED"),
        sql`(
          SELECT COUNT(*)
          FROM accountingEntries sourceEvidence
          WHERE sourceEvidence.receiptId = ${sourceReceipt.id}
            AND sourceEvidence.entryType IN ('CASH_TRANSFER_OUT', 'CASH_HANDOVER')
            AND sourceEvidence.branchId = ${sourceReceipt.branchId}
            AND sourceEvidence.amount = ${sourceReceipt.amount}
        ) = 1`,
        sql`(
          SELECT COUNT(*)
          FROM receipts custodyCandidate
          WHERE custodyCandidate.branchId = ${receipts.branchId}
            AND UPPER(TRIM(custodyCandidate.referenceNumber)) = UPPER(TRIM(${receipts.referenceNumber}))
            AND custodyCandidate.direction = 'OUT'
            AND custodyCandidate.paymentMethod = 'CASH'
            AND custodyCandidate.cashBucket = 'DRAWER'
            AND custodyCandidate.receiptStatus = 'COMPLETED'
            AND custodyCandidate.receiptApprovalStatus = 'APPROVED'
            AND custodyCandidate.amount = ${receipts.amount}
            AND (
              SELECT COUNT(*)
              FROM accountingEntries candidateEvidence
              WHERE candidateEvidence.receiptId = custodyCandidate.id
                AND candidateEvidence.entryType IN ('CASH_TRANSFER_OUT', 'CASH_HANDOVER')
                AND candidateEvidence.branchId = custodyCandidate.branchId
                AND candidateEvidence.amount = custodyCandidate.amount
            ) = 1
        ) = 1`,
      ),
    )
    .leftJoin(shifts, eq(sourceReceipt.shiftId, shifts.id))
    .leftJoin(sourceEmployee, eq(shifts.userId, sourceEmployee.id))
    .where(
      and(
        eq(receipts.direction, "IN"),
        eq(receipts.paymentMethod, "CASH"),
        eq(receipts.cashBucket, "TREASURY"),
        eq(receipts.status, "PENDING"),
        eq(receipts.approvalStatus, "APPROVED"),
        isNull(receipts.voucherNumber),
        isNull(receipts.invoiceId),
        isNull(receipts.workOrderId),
        isNull(receipts.reservationId),
        or(
          sql`UPPER(TRIM(${receipts.referenceNumber})) LIKE 'CD-%'`,
          sql`UPPER(TRIM(${receipts.referenceNumber})) LIKE 'CH-%'`,
        ),
        // عزل الفرع: admin يعبُر؛ غيره يرى فرعه وحده (نمط branchScopedProcedure).
        ...(elevated ? [] : [eq(receipts.branchId, actor.branchId)]),
      ),
    )
    .orderBy(asc(receipts.createdAt));

  const now = Date.now();
  const baseRows = rows.flatMap((row) => {
    if (row.branchId == null || row.referenceNumber == null || row.assignedToId == null) return [];
    const source = contractSource(row.referenceNumber);
    if (!source) return [];
    const created = row.createdAt instanceof Date ? row.createdAt.getTime() : new Date(row.createdAt).getTime();
    return [{
      id: Number(row.id),
      branchId: Number(row.branchId),
      referenceNumber: row.referenceNumber,
      description: row.description,
      createdAt: row.createdAt,
      source,
      sourceEmployeeName: row.sourceEmployeeName,
      sourceShiftId: row.sourceShiftId == null ? null : Number(row.sourceShiftId),
      assignedToId: Number(row.assignedToId),
      assignedToName: row.assignedToName,
      assignedToActive: row.assignedToActive !== false,
      ageDays: Math.max(0, Math.floor((now - created) / 86_400_000)),
    }];
  });
  if (baseRows.length === 0) return [];
  const recIds = baseRows.map((r) => r.id);
  const countRows = await requireDb()
    .select({
      treasuryReceiptId: cashCustodyCounts.treasuryReceiptId,
      countedByUserId: cashCustodyCounts.countedByUserId,
      status: cashCustodyCounts.status,
    })
    .from(cashCustodyCounts)
    .where(inArray(cashCustodyCounts.treasuryReceiptId, recIds))
    .orderBy(desc(cashCustodyCounts.id));
  const varianceSet = new Set<number>();
  const latestCounterByRec = new Map<number, number>();
  for (const c of countRows) {
    const rid = Number(c.treasuryReceiptId);
    if (!latestCounterByRec.has(rid)) {
      latestCounterByRec.set(rid, Number(c.countedByUserId));
      if (c.status === "VARIANCE_OPEN") varianceSet.add(rid);
    }
  }
  return baseRows.map((r) => ({
    ...r,
    hasVarianceCount: varianceSet.has(r.id),
    latestCountByUserId: latestCounterByRec.get(r.id) ?? null,
  }));
}

/**
 * إعادة إسناد عهدةٍ معلّقة إلى مستلمٍ آخر — **مخرج النقد المحبوس**.
 *
 * لا تُحرّك ديناراً ولا تُنشئ قيداً: النقد غادر الدرج فعلاً وقت السحب، وهذه العملية
 * تُغيّر **من يملك قبوله** فقط. القبول يبقى فعلاً صريحاً من المستلم الجديد بهويته
 * (سلسلة الحيازة محفوظة)، والأثر التدقيقيّ يحمل الطرفين فلا تضيع المسؤولية.
 *
 * الشروط مرآةٌ لِـ`createCashDrop`: مستلمٌ مفوّض ونشط من فرع العهدة نفسه.
 */
export async function reassignPendingTreasuryReceipt(
  receiptId: number,
  toUserId: number,
  actor: Actor,
  auditCtx?: AuditContext,
) {
  // ⛔ لا فحص دورٍ خام هنا: التفويض عند الحدّ عبر `treasuryManagerProcedure` (بوّابة وحدة
  // treasury=FULL تحترم المنح الصريح). فحصٌ خامّ في الخدمة كان يُبطل ما تُعلنه البوّابة —
  // محاسبٌ قالبه treasury=FULL يعبُر الحدّ ثم يُصَدّ هنا: عيب «مُنِحت الصلاحية ولم تُطبَّق» نفسه.
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "treasury.reassignHandoverReceipt", true);
    const targetProfile = await loadOperationUserTx(tx, toUserId);
    const row = (
      await tx.select().from(receipts).where(eq(receipts.id, receiptId)).for("update").limit(1)
    )[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "عهدة الاستلام غير موجودة" });

    const referenceNumber = row.referenceNumber ?? "";
    const source = contractSource(referenceNumber);
    const isTreasuryContract =
      source != null &&
      row.direction === "IN" &&
      row.paymentMethod === "CASH" &&
      row.cashBucket === "TREASURY" &&
      row.approvalStatus === "APPROVED";
    if (!isTreasuryContract) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "السند ليس عقد تسليم نقد معلقاً" });
    }
    if (row.status !== "PENDING") {
      throw new TRPCError({ code: "CONFLICT", message: "العهدة لم تعد معلّقة — لا تُعاد إسناداً" });
    }
    const actorCrossBranch = actor.role === "admin" || Boolean(actor.isOwner);
    if (!actorCrossBranch && (row.branchId == null || Number(row.branchId) !== actor.branchId)) {
      throw new TRPCError({ code: "FORBIDDEN", message: "هذه العهدة لا تخص فرعك" });
    }
    const previousHolder = row.createdBy == null ? null : Number(row.createdBy);
    if (previousHolder === toUserId) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "العهدة مسندة إليه أصلاً" });
    }

    const target = (await tx.select().from(users).where(eq(users.id, toUserId)).limit(1))[0];
    if (!target || !target.isActive) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "المستلِم غير موجود أو معطّل" });
    }
    const targetIsPrivileged = Boolean(target.isOwner) || target.role === "admin";
    if (!cashHandoverRecipientAllowed(targetProfile, targetIsPrivileged || target.role === "manager")) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "مستلِم النقد لا يملك صلاحية قبول عهدة التسليم" });
    }
    if (!targetIsPrivileged && (targetProfile.branchId == null || Number(targetProfile.branchId) !== Number(row.branchId))) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "مستلِم النقد يجب أن يكون من فرع العهدة نفسه" });
    }
    // فصل المُسلِّم عن المستلم — الثابت الذي يفرضه `createCashDrop` عند الإنشاء
    // («لا يجوز أن يكون مُسلِّم النقد هو المستلم نفسه»). بدون هذا الفحص كانت إعادة الإسناد
    // **باباً خلفياً يطويه**: يكفي أن يكون مُسلِّم السحب مديراً فيُسنِد العهدة لنفسه ثمّ يقبلها
    // بيده ⇒ سلسلة حيازة بشخصٍ واحد. المُسلِّم = مُنشئ سند الدرج المقابل (OUT).
    const sourceOut = await resolveUniqueCustodySourceTx(tx, {
      branchId: Number(row.branchId),
      referenceNumber,
      amount: String(row.amount),
    });
    if (sourceOut?.createdBy != null && Number(sourceOut.createdBy) === toUserId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يجوز إسناد العهدة إلى مُسلِّم النقد نفسه — الاستلام يلزمه شخصٌ ثانٍ",
      });
    }
    if (sourceOut?.shiftId != null) {
      const sourceShift = (
        await tx
          .select({ userId: shifts.userId })
          .from(shifts)
          .where(eq(shifts.id, Number(sourceOut.shiftId)))
          .limit(1)
      )[0];
      if (sourceShift?.userId != null && Number(sourceShift.userId) === toUserId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "لا يجوز إسناد العهدة إلى مالك الوردية التي خرج منها النقد",
        });
      }
    }
    const priorTargetCount = (
      await tx
        .select({ id: cashCustodyCounts.id })
        .from(cashCustodyCounts)
        .where(
          and(
            eq(cashCustodyCounts.treasuryReceiptId, receiptId),
            eq(cashCustodyCounts.countedByUserId, toUserId),
          ),
        )
        .limit(1)
    )[0];
    if (priorTargetCount) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يجوز إعادة العهدة إلى مستخدم سبق أن عدّها؛ يلزم مستلم جديد مستقل",
      });
    }

    await tx
      .update(receipts)
      .set({ createdBy: toUserId })
      .where(and(eq(receipts.id, receiptId), eq(receipts.status, "PENDING")));

    if (auditCtx) {
      await logAuditTx(tx, auditCtx, {
        action: "treasury.handover.reassign",
        entityType: "receipt",
        entityId: receiptId,
        oldValue: { assignedToId: previousHolder, referenceNumber },
        newValue: {
          assignedToId: toUserId,
          referenceNumber,
          amount: String(row.amount),
          branchId: row.branchId == null ? null : Number(row.branchId),
          source,
        },
      });
    }

    return {
      receiptId: Number(row.id),
      referenceNumber,
      previousHolderId: previousHolder,
      assignedToId: toUserId,
    };
  });
}

/**
 * قبول ثنائي للحيازة. يقفل الصف لمنع قبولين متزامنين، ويقبل فقط المستلم
 * المسند إليه العقد ومن فرعه. إعادة الطلب بعد النجاح آمنة ولا تضاعف الرصيد.
 */
export async function acceptPendingTreasuryReceipt(
  receiptId: number,
  actor: Actor,
  auditCtx?: AuditContext,
  countInput?: {
    countedCash: string;
    countedBreakdown?: CashBreakdown | null;
    clientRequestId: string;
  },
) {
  return withTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "treasury.acceptHandoverReceipt", true);
    const candidate = (
      await tx
        .select({ branchId: receipts.branchId })
        .from(receipts)
        .where(eq(receipts.id, receiptId))
        .limit(1)
    )[0];
    if (!candidate) {
      throw new TRPCError({ code: "NOT_FOUND", message: "عهدة الاستلام غير موجودة" });
    }
    if (candidate.branchId == null) {
      throw new TRPCError({ code: "CONFLICT", message: "عهدة الاستلام بلا فرع صالح" });
    }
    // ترتيب القفل موحّد مع المطابقة اليومية: خزينة الفرع أولاً، ثم إيصال العهدة.
    // بهذا لا يستطيع قبولٌ متزامن الدخول بعد لقطة evidence على رصيد قديم.
    await lockCashSourceForUpdate(tx, {
      branchId: Number(candidate.branchId),
      cashBucket: "TREASURY",
      shiftId: null,
    });
    const row = (
      await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, receiptId))
        .for("update")
        .limit(1)
    )[0];
    if (!row) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "عهدة الاستلام غير موجودة",
      });
    }

    const referenceNumber = row.referenceNumber ?? "";
    const source = contractSource(referenceNumber);
    const isTreasuryContract =
      source != null &&
      row.direction === "IN" &&
      row.paymentMethod === "CASH" &&
      row.cashBucket === "TREASURY" &&
      row.approvalStatus === "APPROVED";
    if (!isTreasuryContract) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "السند ليس عقد تسليم نقد معلقاً",
      });
    }
    if (row.createdBy == null || Number(row.createdBy) !== actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "هذه العهدة مسندة إلى مستلم آخر",
      });
    }
    const receiverCrossBranch = actor.role === "admin" || Boolean(actor.isOwner);
    if (!receiverCrossBranch && (row.branchId == null || Number(row.branchId) !== actor.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "هذه العهدة لا تخص فرعك",
      });
    }

    if (!countInput && process.env.NODE_ENV !== "test") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "العدّ المستقل وتفصيل فئات النقد مطلوبان قبل قبول العهدة",
      });
    }
    const counted = money(countInput?.countedCash ?? row.amount);
    const declared = money(row.amount);
    const breakdown = validateCashBreakdown(
      countInput?.countedBreakdown,
      counted,
      { requiredWhenPositive: countInput != null },
    );
    const requestId = countInput?.clientRequestId ?? `legacy-accept-${receiptId}`;
    const priorCount = (
      await tx
        .select()
        .from(cashCustodyCounts)
        .where(
          and(
            eq(cashCustodyCounts.treasuryReceiptId, receiptId),
            eq(cashCustodyCounts.clientRequestId, requestId),
          ),
        )
        .limit(1)
    )[0];
    if (
      priorCount &&
      (
        !money(priorCount.countedAmount).eq(counted) ||
        canonicalBreakdown(priorCount.countedBreakdown) !== canonicalBreakdown(breakdown)
      )
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "مفتاح المحاولة مستعمل لحمولة عدّ مختلفة",
      });
    }
    const latestCount = (
      await tx
        .select()
        .from(cashCustodyCounts)
        .where(eq(cashCustodyCounts.treasuryReceiptId, receiptId))
        .orderBy(desc(cashCustodyCounts.id))
        .limit(1)
    )[0];
    if (row.status === "COMPLETED") {
      const finalCount = latestCount?.status === "MATCHED" ? latestCount : null;
      return {
        receiptId: Number(row.id),
        referenceNumber,
        amount: String(row.amount),
        countedCash: finalCount ? String(finalCount.countedAmount) : String(row.amount),
        variance: finalCount ? String(finalCount.variance) : "0.00",
        countStatus: "MATCHED" as const,
        accepted: true,
        branchId: Number(row.branchId),
        idempotent: true,
      };
    }
    if (row.status !== "PENDING") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "عهدة الاستلام ليست قابلة للقبول",
      });
    }
    if (priorCount?.status === "VARIANCE_OPEN") {
      return {
        receiptId: Number(row.id),
        referenceNumber,
        amount: declared.toFixed(2),
        countedCash: String(priorCount.countedAmount),
        variance: String(priorCount.variance),
        countStatus: "VARIANCE_OPEN" as const,
        accepted: false,
        branchId: Number(row.branchId),
        idempotent: true,
      };
    }
    const priorActorCount = (
      await tx
        .select({ id: cashCustodyCounts.id })
        .from(cashCustodyCounts)
        .where(
          and(
            eq(cashCustodyCounts.treasuryReceiptId, receiptId),
            eq(cashCustodyCounts.countedByUserId, actor.userId),
          ),
        )
        .limit(1)
    )[0];
    if (priorActorCount) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "سبق أن عدَدت هذه العهدة؛ يلزم إعادة إسنادها إلى مستلم جديد مستقل لإعادة العد",
      });
    }

    // CD وCH الجديدان يخرجان إلى CASH_IN_TRANSIT. البيانات التاريخية قد تحمل
    // CASH_HANDOVER سبق أن أثبت الخزينة؛ ندعمها بلا ترحيل مزدوج.
    const matchingSource = await resolveUniqueCustodySourceTx(tx, {
      branchId: Number(row.branchId),
      referenceNumber,
      amount: declared.toFixed(2),
    });
    if (matchingSource.createdBy != null && Number(matchingSource.createdBy) === actor.userId) {
      throw new TRPCError({ code: "FORBIDDEN", message: "لا يجوز لمُسلِّم النقد قبول عهدته" });
    }
    if (matchingSource.shiftId != null) {
      const sourceShift = (
        await tx
          .select({ userId: shifts.userId })
          .from(shifts)
          .where(eq(shifts.id, Number(matchingSource.shiftId)))
          .limit(1)
      )[0];
      if (sourceShift?.userId != null && Number(sourceShift.userId) === actor.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "لا يجوز لمالك الوردية قبول النقد الخارج من درجها",
        });
      }
    }
    const stagedToTransit = matchingSource.sourceEntryType === "CASH_TRANSFER_OUT";

    const variance = counted.minus(declared);
    const countStatus = variance.abs().lte("0.005") ? "MATCHED" : "VARIANCE_OPEN";
    if (!priorCount) {
      await tx.insert(cashCustodyCounts).values({
        treasuryReceiptId: receiptId,
        clientRequestId: requestId,
        declaredAmount: declared.toFixed(2),
        countedAmount: counted.toFixed(2),
        variance: variance.toFixed(2),
        countedBreakdown: breakdown,
        status: countStatus,
        countedByUserId: actor.userId,
      });
    }

    if (countStatus === "VARIANCE_OPEN") {
      if (auditCtx && !priorCount) {
        await logAuditTx(tx, auditCtx, {
          action: "treasury.handover.countVariance",
          entityType: "receipt",
          entityId: receiptId,
          oldValue: { status: "PENDING", referenceNumber, declaredAmount: declared.toFixed(2) },
          newValue: {
            status: "PENDING",
            countedAmount: counted.toFixed(2),
            variance: variance.toFixed(2),
            countStatus,
          },
        });
      }
      return {
        receiptId: Number(row.id),
        referenceNumber,
        amount: declared.toFixed(2),
        countedCash: counted.toFixed(2),
        variance: variance.toFixed(2),
        countStatus,
        accepted: false,
        branchId: Number(row.branchId),
        idempotent: Boolean(priorCount),
      };
    }

    await tx
      .update(receipts)
      .set({
        status: "COMPLETED",
        approvedBy: actor.userId,
        approvedAt: new Date(),
      })
      .where(and(eq(receipts.id, receiptId), eq(receipts.status, "PENDING")));

    if (stagedToTransit) {
      const amount = declared;
      await postEntry(tx, {
        entryType: "CASH_TRANSFER_IN",
        postingIntent: createPostingIntent(
          "CASH_TRANSFER_IN_FROM_TRANSIT",
          "CASH_TRANSFER_IN",
          [
            debitLine("TREASURY_CASH", amount),
            creditLine("CASH_IN_TRANSIT", amount),
          ],
        ),
        branchId: Number(row.branchId),
        receiptId: Number(row.id),
        amount,
        dedupeKey: `CASH_CUSTODY_ACCEPT:${row.id}`,
        createdBy: actor.userId,
        notes: `قبول استلام عهدة النقد ${referenceNumber}`,
      });
    }

    if (auditCtx) {
      await logAuditTx(tx, auditCtx, {
        action: "treasury.handover.accept",
        entityType: "receipt",
        entityId: receiptId,
        oldValue: { status: "PENDING", referenceNumber },
        newValue: {
          status: "COMPLETED",
          referenceNumber,
          amount: String(row.amount),
          countedCash: counted.toFixed(2),
          variance: variance.toFixed(2),
          countedBreakdown: breakdown,
          branchId: Number(row.branchId),
          source,
          previousVarianceCountId:
            latestCount?.status === "VARIANCE_OPEN" ? Number(latestCount.id) : null,
        },
      });
    }

    return {
      receiptId: Number(row.id),
      referenceNumber,
      amount: String(row.amount),
      countedCash: counted.toFixed(2),
      variance: variance.toFixed(2),
      countStatus: "MATCHED" as const,
      accepted: true,
      branchId: Number(row.branchId),
      idempotent: Boolean(priorCount),
    };
  });
}
