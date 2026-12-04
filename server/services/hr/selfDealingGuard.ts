import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { employees, users } from "../../../drizzle/schema";
import type { Tx } from "../../db";

export interface SelfDealingActorInput {
  userId: number;
  role?: string | null;
  branchId?: number | null;
  isOwner?: boolean | null;
}

export interface VerifiedSelfDealingActor {
  userId: number;
  role: string | null;
  branchId: number | null;
  /** `true` حصراً حين يكون الحساب في قاعدة البيانات نشطاً غير منتهي الصلاحية ويحمل `users.isOwner = true`. */
  isOwner: boolean;
  isActive: boolean;
}

/**
 * يحسم هوية الفاعل وملكيّته الفعليّة من قاعدة البيانات (`users.isOwner === true`)
 * بترتيب الأقفال القانوني (`users` قبل `employees` والدفاتر الفرعية).
 *
 * ⛔ لا يُعتدّ أبداً بـ `role === "admin"` ولا `canCrossBranches` ولا قيمة `actor.isOwner`
 * الممرّرة بالذاكرة وحدها لتجاوز حظر التضارب الذاتي أو مبدأ فصل المهام (Maker-Checker).
 */
export async function resolveSelfDealingActorTx(
  tx: Tx,
  actor: SelfDealingActorInput,
  options?: { lockShare?: boolean },
): Promise<VerifiedSelfDealingActor> {
  if (!Number.isInteger(actor.userId) || actor.userId <= 0) {
    return {
      userId: Number(actor.userId || 0),
      role: actor.role ?? null,
      branchId: actor.branchId ?? null,
      isOwner: false,
      isActive: false,
    };
  }
  const baseQuery = tx
    .select({
      role: users.role,
      branchId: users.branchId,
      isActive: users.isActive,
      isOwner: users.isOwner,
      accessExpiresAt: users.accessExpiresAt,
    })
    .from(users)
    .where(eq(users.id, actor.userId))
    .limit(1);
  const [row] =
    options?.lockShare === false
      ? await baseQuery
      : await baseQuery.for("share");
  if (!row) {
    return {
      userId: actor.userId,
      role: actor.role ?? null,
      branchId: actor.branchId ?? null,
      isOwner: false,
      isActive: false,
    };
  }
  const notExpired =
    row.accessExpiresAt == null || row.accessExpiresAt.getTime() > Date.now();
  const active = row.isActive === true && notExpired;
  return {
    userId: actor.userId,
    role: row.role ?? actor.role ?? null,
    branchId: row.branchId ?? actor.branchId ?? null,
    isOwner: active && row.isOwner === true,
    isActive: active,
  };
}

export interface SelfDealingErrorSpec {
  what: string;
  why?: string;
  doThis?: string;
}

/**
 * يتحقق من عدم كون الفاعل هو نفسه الموظف المستفيد/المستهدف (`employee.userId === actor.userId`).
 * الاستثناء الوحيد المسموح به نظاماً هو المالك النشط (`actor.isOwner === true` المثبت من قاعدة البيانات).
 */
export function assertNotSelfBeneficiary(
  verifiedActor: { userId: number; isOwner: boolean },
  employeeUserId: number | null | undefined,
  spec: SelfDealingErrorSpec,
): void {
  if (verifiedActor.isOwner === true) return;
  if (
    employeeUserId != null &&
    Number(employeeUserId) > 0 &&
    Number(employeeUserId) === Number(verifiedActor.userId)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: spec.what,
        why:
          spec.why ??
          "مبدأ فصل المهام ومنع التضارب الذاتي: لا يجوز تنفيذ هذا الإجراء المالي أو التعاقدي على ملفك الوظيفي بنفسك",
        doThis:
          spec.doThis ??
          "اطلب من مالك النظام أو مسؤول مخوّل آخر مراجعة وتنفيذ الإجراء",
      }),
    });
  }
}

/**
 * نسخة معاملاتية تقرأ `employees.userId` (أو تستقبلها جاهزة) وتتحقق من `users.isOwner` الفعلي.
 * إن كانت أقفال `employees` لم تُؤخذ بعد، مرّر `employeeUserId` أو استدعِ `resolveSelfDealingActorTx` أولاً.
 */
export async function assertNotSelfBeneficiaryTx(
  tx: Tx,
  actor: SelfDealingActorInput,
  target: { employeeId?: number; employeeUserId?: number | null },
  spec: SelfDealingErrorSpec,
  options?: { preverifiedActor?: VerifiedSelfDealingActor },
): Promise<VerifiedSelfDealingActor> {
  const verified =
    options?.preverifiedActor ??
    (await resolveSelfDealingActorTx(tx, actor, {
      lockShare: target.employeeUserId === undefined,
    }));
  let empUserId = target.employeeUserId;
  if (empUserId === undefined && target.employeeId != null) {
    const [emp] = await tx
      .select({ userId: employees.userId })
      .from(employees)
      .where(eq(employees.id, target.employeeId))
      .limit(1);
    empUserId = emp?.userId ?? null;
  }
  assertNotSelfBeneficiary(verified, empUserId, spec);
  return verified;
}

/**
 * يفرض مبدأ فصل المهام (Maker-Checker): لا يعتمد/يصرف/يلغي السجل من أنشأه أو راجعه سابقاً،
 * والاستثناء الوحيد هو المالك النشط (`verifiedActor.isOwner === true`) قطعيّاً.
 */
export function assertMakerCheckerOrOwner(
  verifiedActor: { userId: number; isOwner: boolean },
  priorActorUserIds: Array<number | null | undefined>,
  spec: SelfDealingErrorSpec,
): void {
  if (verifiedActor.isOwner === true) return;
  for (const priorId of priorActorUserIds) {
    if (
      priorId != null &&
      Number(priorId) > 0 &&
      Number(priorId) === Number(verifiedActor.userId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: spec.what,
          why:
            spec.why ??
            "مبدأ فصل المهام (Maker-Checker): لا يجوز لمنشئ أو مُعتمِد الطلب استكمال هذه المرحلة بنفسه منعاً لتعارض المصالح",
          doThis:
            spec.doThis ??
            "اطلب من مسؤول آخر مخوّل أو من مالك النظام استكمال المراجعة أو التنفيذ",
        }),
      });
    }
  }
}

/** يفرض حصر الإجراء بمالك النظام النشط وحده (`users.isOwner === true`). */
export function assertOwnerOnly(
  verifiedActor: { isOwner: boolean },
  spec: SelfDealingErrorSpec,
): void {
  if (verifiedActor.isOwner === true) return;
  throw new TRPCError({
    code: "FORBIDDEN",
    message: appErrorMessage({
      what: spec.what,
      why:
        spec.why ??
        "هذا الإجراء ذو أثر مالي أو تعاقدي استثنائي ومحصور بحساب مالك النظام النشط فقط",
      doThis:
        spec.doThis ??
        "اطلب من مالك النظام النشط مراجعة المستند وتنفيذ الإجراء",
    }),
  });
}
