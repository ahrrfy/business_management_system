import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { branches, employeeTransfers, employees, hrDeviceUsers, hrFingerprintDevices, shifts, users } from "../../drizzle/schema";
import { getDb, type Tx } from "../db";
import { enqueuePostCommit, withTx, type Actor, type MaybeScopedActor } from "./tx";
import { baghdadToday } from "./businessDay";
import { canCrossBranches } from "../lib/branchAuthority";
import { rethrowIfTransactionFatal } from "../lib/txFatalError";
import { logger } from "../logger";
import { invalidateAuthSessionCache } from "../auth/sessionCacheHooks";
import { evictUserRealtimeStreams } from "../realtime";
import { logAuditTx } from "./auditService";
import { assertHrBranch, lockHrEmployeeTx, resolveHrActorTx } from "./hr/resourceScope";
import {
  assertMakerCheckerOrOwner,
  assertNotSelfBeneficiary,
} from "./hr/selfDealingGuard";

async function assertNoOpenShiftForBranchChangeTx(
  tx: Tx,
  userId: number | null | undefined,
  fromBranchId: number | null | undefined,
  toBranchId: number | null | undefined,
): Promise<void> {
  if (
    userId == null ||
    toBranchId == null ||
    Number(toBranchId) === Number(fromBranchId ?? 0)
  ) {
    return;
  }
  const [openShift] = await tx
    .select({ id: shifts.id, branchId: shifts.branchId })
    .from(shifts)
    .where(and(eq(shifts.userId, Number(userId)), eq(shifts.status, "OPEN")))
    .limit(1);
  if (openShift) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن نقل فرع الموظف أثناء وجود وردية مفتوحة باسمه",
        why: `يوجد صندوق وردية مفتوح (#${openShift.id}) للمستخدم المرتبط بهذا الموظف في الفرع الحالي`,
        doThis: "أغلق الوردية المفتوحة وسوِّ صندوقها أولاً ثم أعد اعتماد أو تنفيذ قرار النقل",
      }),
    });
  }
}

function requireDb() {
  const db = getDb();
  if (!db) throw new Error("DATABASE_URL not set");
  return db;
}

export type TransferStatus = "PENDING" | "APPROVED" | "EFFECTIVE" | "CANCELLED";

export interface RequestTransferInput {
  employeeId: number;
  toBranchId?: number | null;
  toDepartment?: string | null;
  toPosition?: string | null;
  decisionNumber: string;
  transferDate: string;
  effectiveDate: string;
  reason?: string | null;
  notes?: string | null;
}

/** طلب نقل إداري أو فرعي لموظف. */
export async function requestEmployeeTransfer(
  actor: MaybeScopedActor,
  input: RequestTransferInput,
) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(tx, actor, "hrEnterprise.transfers.request");
    const emp = await lockHrEmployeeTx(tx, currentActor, input.employeeId);
    assertHrBranch(currentActor, input.toBranchId ?? emp.branchId);
    assertNotSelfBeneficiary(
      { userId: currentActor.userId, isOwner: currentActor.isOwner === true },
      emp.userId,
      {
        what: "غير مصرّح بإنشاء أمر نقل لنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر نقل ملفك الوظيفي بنفسك لغير المالك النشط",
        doThis: "اطلب من مالك النظام أو مسؤول الموارد البشرية المختص تسجيل أمر النقل",
      },
    );

    const [existingPendingTransfer] = await tx
      .select({
        id: employeeTransfers.id,
        decisionNumber: employeeTransfers.decisionNumber,
      })
      .from(employeeTransfers)
      .where(
        and(
          eq(employeeTransfers.employeeId, input.employeeId),
          eq(employeeTransfers.status, "PENDING"),
        ),
      )
      .for("update")
      .limit(1);
    if (existingPendingTransfer) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "يوجد قرار نقل معلّق بالفعل لهذا الموظف",
          why: `قرار النقل #${existingPendingTransfer.id} (${existingPendingTransfer.decisionNumber}) لا يزال بانتظار الاعتماد`,
          doThis: "اعتمد قرار النقل المعلّق الحالي أو ألغِه قبل تسجيل قرار جديد",
        }),
      });
    }

    if (input.toBranchId) {
      const [br] = await tx
        .select({ id: branches.id })
        .from(branches)
        .where(eq(branches.id, input.toBranchId))
        .limit(1);
      if (!br) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تسجيل أمر النقل",
            why: "الفرع المنقول إليه غير مسجّل في دليل الفروع",
            doThis: "اختر فرعاً صحيحاً ومفعلاً من القائمة",
          }),
        });
      }
    }

    const [res] = await tx.insert(employeeTransfers).values({
      employeeId: input.employeeId,
      fromBranchId: emp.branchId,
      toBranchId: input.toBranchId ?? emp.branchId,
      fromDepartment: emp.department,
      toDepartment: input.toDepartment?.trim() || emp.department,
      fromPosition: emp.position,
      toPosition: input.toPosition?.trim() || emp.position,
      decisionNumber: input.decisionNumber.trim(),
      transferDate: input.transferDate,
      effectiveDate: input.effectiveDate,
      reason: input.reason?.trim() || null,
      notes: input.notes?.trim() || null,
      status: "PENDING",
      createdById: actor.userId,
    });

    return { id: res.insertId, status: "PENDING" };
  });
}

/** اعتماد أمر النقل الإداري وتطبيقه على الموظف (Maker-Checker). */
export async function approveEmployeeTransfer(
  actor: MaybeScopedActor,
  id: number,
) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(tx, actor, "hrEnterprise.transfers.approve");
    const [preview] = await tx
      .select({
        id: employeeTransfers.id,
        employeeId: employeeTransfers.employeeId,
        fromBranchId: employeeTransfers.fromBranchId,
        toBranchId: employeeTransfers.toBranchId,
      })
      .from(employeeTransfers)
      .where(eq(employeeTransfers.id, id))
      .limit(1);

    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر اعتماد أمر النقل",
          why: "أمر النقل المطلوب غير موجود في سجلات النظام",
          doThis: "تحقّق من رقم القرار من القائمة وأعد المحاولة",
        }),
      });
    }

    const emp = await lockHrEmployeeTx(tx, currentActor, preview.employeeId, preview.fromBranchId);
    const [tr] = await tx
      .select()
      .from(employeeTransfers)
      .where(eq(employeeTransfers.id, id))
      .for("update")
      .limit(1);
    if (!tr) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر اعتماد أمر النقل",
          why: "أمر النقل المطلوب غير موجود في سجلات النظام",
          doThis: "تحقّق من رقم القرار من القائمة وأعد المحاولة",
        }),
      });
    }
    assertHrBranch(currentActor, tr.toBranchId);
    if (emp.employmentStatus === "terminated") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن اعتماد أمر نقل لموظف منتهي الخدمة",
          why: "الموظف يحمل حالة منتهي الخدمة (terminated)",
          doThis: "ألغِ طلب النقل المعلّق بدلاً من اعتماده",
        }),
      });
    }
    assertNotSelfBeneficiary(
      { userId: currentActor.userId, isOwner: currentActor.isOwner === true },
      emp.userId,
      {
        what: "غير مصرّح باعتماد أمر نقلك بنفسك",
        why: "مبدأ فصل المهام ومنع التضارب الذاتي يحظر اعتماد أمر نقل يخصّك شخصياً لغير المالك النشط",
        doThis: "اطلب من مالك النظام أو مدير مخوّل مستقل اعتماد أمر النقل",
      },
    );

    if (tr.status !== "PENDING") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يمكن اعتماد أمر النقل",
          why: `حالة أمر النقل الحالية هي (${tr.status}) وليست معلقة`,
          doThis: "يمكن اعتماد أوامر النقل المعلقة (PENDING) فقط",
        }),
      });
    }

    assertMakerCheckerOrOwner(
      { userId: currentActor.userId, isOwner: currentActor.isOwner === true },
      [tr.createdById],
      {
        what: "غير مصرّح باعتماد أمر النقل",
        why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمنشئ أمر النقل اعتماده بنفسه",
        doThis: "اطلب من مدير آخر أو مالك النظام مراجعة واعتماد القرار",
      },
    );

    await assertNoOpenShiftForBranchChangeTx(
      tx,
      emp.userId,
      emp.branchId,
      tr.toBranchId,
    );

    const today = baghdadToday();
    const isEffectiveNow = tr.effectiveDate <= today;
    const finalStatus: TransferStatus = isEffectiveNow ? "EFFECTIVE" : "APPROVED";

    await tx
      .update(employeeTransfers)
      .set({
        status: finalStatus,
        approvedById: actor.userId,
        approvedAt: sql`NOW()`,
      })
      .where(eq(employeeTransfers.id, id));

    // إذا كان تاريخ السريان نافذاً اليوم، نحدّث بطاقة الموظف وحساب المستخدم فوراً
    if (isEffectiveNow) {
      await executeTransferInTx(tx, tr);
    }

    return { id, status: finalStatus };
  });
}

/** إلغاء طلب نقل معلق (PENDING) قبل اعتماده. */
export async function cancelEmployeeTransfer(
  actor: MaybeScopedActor,
  input: { id: number; reason?: string | null },
) {
  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.transfers.cancel",
    );
    const [preview] = await tx
      .select({
        id: employeeTransfers.id,
        employeeId: employeeTransfers.employeeId,
        fromBranchId: employeeTransfers.fromBranchId,
      })
      .from(employeeTransfers)
      .where(eq(employeeTransfers.id, input.id))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء أمر النقل",
          why: "أمر النقل المطلوب غير موجود في السجلات",
          doThis: "حدّث القائمة وتحقّق من رقم القرار",
        }),
      });
    }

    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      preview.fromBranchId,
    );
    assertNotSelfBeneficiary(
      { userId: currentActor.userId, isOwner: currentActor.isOwner === true },
      emp.userId,
      {
        what: "غير مصرّح بإلغاء أمر نقل ذاتي",
        why: "منع تعارض المصالح يحظر تعديل أو إلغاء أمر نقل يخصّ حساب المنفّذ نفسه لغير المالك النشط",
        doThis: "اطلب من مسؤول موارد بشرية آخر أو من المالك تنفيذ الإلغاء",
      },
    );

    const [tr] = await tx
      .select()
      .from(employeeTransfers)
      .where(eq(employeeTransfers.id, input.id))
      .for("update")
      .limit(1);
    if (!tr) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء أمر النقل",
          why: "أمر النقل غير موجود",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }
    if (tr.status !== "PENDING" && tr.status !== "APPROVED") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء أمر النقل",
          why: `حالة أمر النقل الحالية هي (${tr.status}) ولا يُلغى إلا الطلب المعلّق أو المجدول قبل نفاذه`,
          doThis: "يمكن إلغاء أوامر النقل المعلقة (PENDING) أو المجدولة (APPROVED) فقط قبل دخولها حيز التنفيذ",
        }),
      });
    }

    const cancelReason = input.reason?.trim() || "إلغاء إداري للطلب المعلق";
    const updatedNotes = `${tr.notes ? `${tr.notes}\n` : ""}[ملغى بتاريخ ${baghdadToday()}: ${cancelReason}]`;

    await tx
      .update(employeeTransfers)
      .set({
        status: "CANCELLED",
        notes: updatedNotes,
      })
      .where(eq(employeeTransfers.id, tr.id));

    await logAuditTx(
      tx,
      { userId: currentActor.userId, branchId: tr.fromBranchId },
      {
        action: "hrEnterprise.transfers.cancel",
        entityType: "employeeTransfer",
        entityId: Number(tr.id),
        oldValue: { status: tr.status },
        newValue: { status: "CANCELLED", reason: cancelReason },
      },
    );

    return { id: Number(tr.id), status: "CANCELLED" as const };
  });
}

/** رفض طلب نقل معلق (PENDING) من مراجع مستقل وفق Maker-Checker. */
export async function rejectEmployeeTransfer(
  actor: MaybeScopedActor,
  input: { id: number; reason: string },
) {
  const rejectReason = input.reason?.trim() ?? "";
  if (!rejectReason) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب رفض أمر النقل مطلوب",
        why: "يتطلّب رفض القرار الإداري توثيق سبب الرفض في السجل",
        doThis: "أدخل سبب الرفض بوضوح ثم أعد المحاولة",
      }),
    });
  }

  return withTx(async (tx) => {
    const currentActor = await resolveHrActorTx(
      tx,
      actor,
      "hrEnterprise.transfers.reject",
    );
    const [preview] = await tx
      .select({
        id: employeeTransfers.id,
        employeeId: employeeTransfers.employeeId,
        fromBranchId: employeeTransfers.fromBranchId,
      })
      .from(employeeTransfers)
      .where(eq(employeeTransfers.id, input.id))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر رفض أمر النقل",
          why: "أمر النقل المطلوب غير موجود",
          doThis: "حدّث القائمة وتحقّق من السجل",
        }),
      });
    }

    const emp = await lockHrEmployeeTx(
      tx,
      currentActor,
      preview.employeeId,
      preview.fromBranchId,
    );
    assertNotSelfBeneficiary(
      { userId: currentActor.userId, isOwner: currentActor.isOwner === true },
      emp.userId,
      {
        what: "غير مصرّح برفض أمر نقل ذاتي",
        why: "مبدأ فصل المهام يحظر البتّ في أمر نقل يخصّ حسابك شخصياً لغير المالك النشط",
        doThis: "اطلب من مدير مراجع آخر أو المالك البتّ في الطلب",
      },
    );

    const [tr] = await tx
      .select()
      .from(employeeTransfers)
      .where(eq(employeeTransfers.id, input.id))
      .for("update")
      .limit(1);
    if (!tr) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر رفض أمر النقل",
          why: "أمر النقل غير موجود",
          doThis: "حدّث الصفحة وأعد المحاولة",
        }),
      });
    }
    if (tr.status !== "PENDING") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن رفض أمر النقل",
          why: `حالة أمر النقل الحالية هي (${tr.status}) وليست معلقة`,
          doThis: "يمكن البتّ بالرفض في أوامر النقل المعلقة (PENDING) فقط",
        }),
      });
    }

    assertMakerCheckerOrOwner(
      { userId: currentActor.userId, isOwner: currentActor.isOwner === true },
      [tr.createdById],
      {
        what: "غير مصرّح برفض أمر النقل كمراجع",
        why: "مبدأ فصل المهام (Maker-Checker): لا يجوز لمنشئ الطلب البتّ فيه كمراجع مستقل",
        doThis: "استخدم «إلغاء الطلب» لسحب طلبك، أو اطلب من مراجع مستقل أو المالك البتّ فيه",
      },
    );

    const updatedNotes = `${tr.notes ? `${tr.notes}\n` : ""}[مرفوض بتاريخ ${baghdadToday()}: ${rejectReason}]`;
    await tx
      .update(employeeTransfers)
      .set({
        status: "CANCELLED",
        notes: updatedNotes,
      })
      .where(eq(employeeTransfers.id, tr.id));

    await logAuditTx(
      tx,
      { userId: currentActor.userId, branchId: tr.fromBranchId },
      {
        action: "hrEnterprise.transfers.reject",
        entityType: "employeeTransfer",
        entityId: Number(tr.id),
        oldValue: { status: tr.status },
        newValue: { status: "CANCELLED", rejectedReason: rejectReason },
      },
    );

    return { id: Number(tr.id), status: "CANCELLED" as const };
  });
}

/**
 * تطبيق أمر النقل على الموظف والمستخدم المرتبط به ذرياً داخل المعاملة.
 * GAP-09: تحديث employees (branchId, department, position) و users.branchId معاً
 */
export async function executeTransferInTx(
  tx: Tx,
  transfer: {
    id: number;
    employeeId: number;
    fromBranchId?: number | null;
    toBranchId?: number | null;
    toDepartment?: string | null;
    toPosition?: string | null;
  },
) {
  const [emp] = await tx
    .select({
      id: employees.id,
      userId: employees.userId,
      branchId: employees.branchId,
      employmentStatus: employees.employmentStatus,
    })
    .from(employees)
    .where(eq(employees.id, transfer.employeeId))
    .for("update")
    .limit(1);

  if (!emp || emp.employmentStatus === "terminated" || (transfer.fromBranchId !== undefined && emp.branchId !== transfer.fromBranchId)) {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
      what: "تعذّر تنفيذ أمر النقل",
      why:
        emp?.employmentStatus === "terminated"
          ? "الموظف أصبح منتهي الخدمة ولا يجوز تعديل فرعه أو منصبه"
          : "تغيّر فرع الموظف منذ إصدار القرار أو لم يعد الموظف موجوداً",
      doThis: "راجع بطاقة الموظف وألغِ أو أصدر قرار نقل مطابق لوضعه الحالي",
    }) });
  }

  if (emp) {
    await assertNoOpenShiftForBranchChangeTx(
      tx,
      emp.userId,
      emp.branchId,
      transfer.toBranchId,
    );

    const branchChanged =
      transfer.toBranchId != null &&
      Number(transfer.toBranchId) !== Number(emp.branchId ?? 0);

    await tx
      .update(employees)
      .set({
        branchId: transfer.toBranchId,
        department: transfer.toDepartment,
        position: transfer.toPosition,
      })
      .where(eq(employees.id, transfer.employeeId));

    if (branchChanged && emp.branchId != null) {
      const oldBranchDevices = await tx
        .select({ id: hrFingerprintDevices.id })
        .from(hrFingerprintDevices)
        .where(eq(hrFingerprintDevices.branchId, Number(emp.branchId)));
      const oldDeviceIds = oldBranchDevices.map((d) => Number(d.id));
      if (oldDeviceIds.length > 0) {
        await tx
          .update(hrDeviceUsers)
          .set({ effectiveTo: baghdadToday() })
          .where(
            and(
              eq(hrDeviceUsers.employeeId, transfer.employeeId),
              inArray(hrDeviceUsers.deviceId, oldDeviceIds),
              isNull(hrDeviceUsers.effectiveTo),
            ),
          );
      }
    }

    if (emp.userId && transfer.toBranchId) {
      const linkedUserId = Number(emp.userId);
      await tx
        .update(users)
        .set({
          branchId: transfer.toBranchId,
          ...(branchChanged ? { sessionsValidFrom: new Date() } : {}),
        })
        .where(eq(users.id, linkedUserId));
      if (branchChanged) {
        invalidateAuthSessionCache(linkedUserId);
        enqueuePostCommit(tx, () => {
          invalidateAuthSessionCache(linkedUserId);
          evictUserRealtimeStreams(linkedUserId);
        });
      }
    }
  }

  await tx
    .update(employeeTransfers)
    .set({
      status: "EFFECTIVE",
    })
    .where(eq(employeeTransfers.id, transfer.id));
}

/**
 * تنفيذ جميع أوامر النقل المعتمدة المستحقة (effectiveDate <= today).
 * GAP-08: أوامر النقل المستقبلية المعتمدة (APPROVED) تُنفّذ عند حلول تاريخ السريان.
 */
export async function executePendingTransfers(actor?: MaybeScopedActor) {
  if (!actor) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({
    what: "تعذّر تنفيذ أوامر النقل",
    why: "لم يتم تحديد حساب مخوّل لتنفيذ الأوامر المستحقة",
    doThis: "نفّذ الإجراء من حساب الموارد البشرية المخوّل",
  }) });
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const today = baghdadToday();
  const candidates = await db
    .select({ id: employeeTransfers.id, employeeId: employeeTransfers.employeeId, fromBranchId: employeeTransfers.fromBranchId, toBranchId: employeeTransfers.toBranchId })
    .from(employeeTransfers)
    .where(and(eq(employeeTransfers.status, "APPROVED"), sql`${employeeTransfers.effectiveDate} <= ${today}`))
    .orderBy(employeeTransfers.employeeId, employeeTransfers.id);

  const executedIds: number[] = [];
  for (const cand of candidates) {
    try {
      const ran = await withTx(async (tx) => {
        const currentActor = await resolveHrActorTx(tx, actor, "hrEnterprise.transfers.executePending");
        if (!canCrossBranches(currentActor)) {
          if (
            Number(cand.fromBranchId ?? 0) !== Number(currentActor.branchId ?? 0) ||
            Number(cand.toBranchId ?? 0) !== Number(currentActor.branchId ?? 0)
          ) {
            return false;
          }
        }
        await lockHrEmployeeTx(tx, currentActor, cand.employeeId, cand.fromBranchId);
        const [tr] = await tx
          .select()
          .from(employeeTransfers)
          .where(and(eq(employeeTransfers.id, cand.id), eq(employeeTransfers.status, "APPROVED")))
          .for("update")
          .limit(1);
        if (!tr || tr.effectiveDate > today) return false;
        assertHrBranch(currentActor, tr.toBranchId);
        await executeTransferInTx(tx, tr);
        return true;
      });
      if (ran) executedIds.push(Number(cand.id));
    } catch (err) {
      rethrowIfTransactionFatal(err);
      logger.warn({ err, transferId: cand.id }, "Skipping blocked scheduled transfer in executePendingTransfers");
    }
  }

  return {
    success: true,
    executedCount: executedIds.length,
    transferIds: executedIds,
  };
}

export async function applyDueEmployeeTransfersTx(
  tx: Tx,
  upToYmd: string = baghdadToday(),
  employeeIdFilter?: number,
): Promise<number> {
  const conds = [
    eq(employeeTransfers.status, "APPROVED"),
    sql`${employeeTransfers.effectiveDate} <= ${upToYmd}`,
  ];
  if (employeeIdFilter != null) {
    conds.push(eq(employeeTransfers.employeeId, employeeIdFilter));
  }
  const dueRows = await tx
    .select()
    .from(employeeTransfers)
    .where(and(...conds))
    .for("update");

  let executed = 0;
  for (const tr of dueRows) {
    try {
      await executeTransferInTx(tx, tr);
      executed++;
    } catch (err) {
      rethrowIfTransactionFatal(err);
      if (!(err instanceof TRPCError)) throw err;
      // تجاوز آمن مع تسجيل تحذير إذا تغيّر الفرع يدوياً خارج القرار المؤجّل
      logger.warn(
        { err: err.message, code: err.code, transferId: tr.id, employeeId: tr.employeeId },
        "employeeTransfer: تجاوز تنفيذ نقل مؤجّل بسبب تعارض حالة الفرع",
      );
    }
  }
  return executed;
}

/** استعلام تنقلات الموظف مع دعم عزل الفروع. */
export async function listEmployeeTransfers(
  employeeId: number,
  scopedBranchId?: number | null,
) {
  const db = requireDb();
  const conds = [eq(employeeTransfers.employeeId, employeeId)];
  if (scopedBranchId != null) {
    conds.push(
      or(
        eq(employeeTransfers.fromBranchId, scopedBranchId),
        eq(employeeTransfers.toBranchId, scopedBranchId),
      )!,
    );
  }
  return db
    .select()
    .from(employeeTransfers)
    .where(and(...conds))
    .orderBy(desc(employeeTransfers.effectiveDate));
}
