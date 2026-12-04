import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { eq } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  inboundPaymentRejectionMessage,
  isInboundPaymentMethodEnabled,
  type InboundEnabledPaymentMethod,
} from "@shared/inboundPaymentPolicy";
import { shifts } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import type { AccountRole } from "../accounting/postingEngine";
import { enqueueAppNotificationOutbox } from "../appNotificationOutboxService";
import { resolveApprovalActor } from "../approval/ownerGate";
import {
  assertApprovedTreasuryOutAvailable,
  assertCashOutAvailable,
  authorizeExternalTreasuryDisbursement,
  computeDrawerCashBalance,
  computeTreasuryCashBalance,
  lockCashSourceForUpdate,
  type ExternalTreasuryDisbursementApproval,
  type LockedCashSource,
} from "../cash/cashAvailability";
import { money, round2, toDbMoney, type DecimalInput } from "../money";
import { openShiftIdTx } from "../shiftService";
import type { MaybeScopedActor } from "../tx";

export type EmployeeMoneyPaymentMethod = InboundEnabledPaymentMethod;
export type EmployeeMoneyCashBucket = "TREASURY" | "DRAWER";
export type EmployeeMoneyAssetRole = Extract<
  AccountRole,
  "CASH" | "TREASURY_CASH" | "CARD_BANK" | "PAYMENT_WALLET"
>;

export interface ResolveEmployeeMoneyRailInput {
  direction: "IN" | "OUT";
  branchId: number;
  amount: DecimalInput;
  paymentMethod: string;
  cashBucket?: EmployeeMoneyCashBucket | string | null;
  shiftId?: number | null;
  referenceNumber?: string | null;
  cardLastFour?: string | null;
  /** Default true: active owner may target any open shift in `branchId`. */
  allowAnyOpenBranchShiftForOwner?: boolean;
  /** Human-readable operation description for cash availability / treasury error messages. */
  operation?: string;
  /** Optional maker user IDs recorded when authorizing external treasury OUT. */
  makerUserIds?: Array<number | null | undefined>;
  /**
   * When true, acquires Step 2 (Cash Source) & Step 3 (`users FOR SHARE`) locks immediately,
   * while deferring the Step 8 `receipts FOR UPDATE` balance check until `assertCashOutReadyTx()`
   * is invoked after `employees FOR UPDATE` and HR subledgers.
   * Default false: verifies live cash availability immediately as well.
   */
  deferLiveCashCheck?: boolean;
}

export interface ResolvedEmployeeMoneyRail {
  direction: "IN" | "OUT";
  branchId: number;
  amount: Decimal;
  amountDb: string;
  paymentMethod: EmployeeMoneyPaymentMethod;
  cashBucket: EmployeeMoneyCashBucket | null;
  shiftId: number | null;
  referenceNumber: string | null;
  cardLastFour: string | null;
  assetRole: EmployeeMoneyAssetRole;
  isVerifiedOwner: boolean;
  shiftOwnerUserId: number | null;
  isForeignShift: boolean;
  availableBefore: string | null;
  availableAfter: string | null;
  lockedCashSource: LockedCashSource | null;
  treasuryApproval: ExternalTreasuryDisbursementApproval | null;
  assertCashOutReadyTx: (overrideAmount?: DecimalInput) => Promise<{
    availableBefore: string | null;
    availableAfter: string | null;
  }>;
}

export function employeeMoneyAssetRole(
  paymentMethod: EmployeeMoneyPaymentMethod,
  cashBucket?: EmployeeMoneyCashBucket | null,
): EmployeeMoneyAssetRole {
  if (paymentMethod === "CASH") {
    return cashBucket === "TREASURY" ? "TREASURY_CASH" : "CASH";
  }
  if (paymentMethod === "WALLET") {
    return "PAYMENT_WALLET";
  }
  return "CARD_BANK";
}

async function lockVerifiedActorUserTx(
  tx: Tx,
  actor: Pick<MaybeScopedActor, "userId" | "role" | "branchId" | "isOwner">,
  fallbackBranchId: number,
) {
  const resolved = await resolveApprovalActor(
    tx,
    {
      userId: actor.userId,
      branchId: actor.branchId ?? fallbackBranchId,
      role: actor.role,
      isOwner: actor.isOwner,
    },
    { current: true },
  );
  return {
    userId: Number(actor.userId),
    isActive: true,
    isOwner: Boolean(resolved.isOwner),
  };
}

/**
 * المحلّل والحارس الخادمي الموحّد لـ «طريقة الدفع + مصدر النقد» في كافة عمليات الموظفين:
 * يلتزم بترتيب الأقفال الكلي (Step 2: branches/shifts + cashDailyReconciliations ➔ Step 3: users FOR SHARE)
 * قبل قفل `employees FOR UPDATE`، ويطابق حساب الأصل المحاسبي والمرجع الإلزامي لغير النقد.
 */
export async function resolveEmployeeMoneyRailTx(
  tx: Tx,
  actor: Pick<MaybeScopedActor, "userId" | "role" | "branchId" | "isOwner">,
  input: ResolveEmployeeMoneyRailInput,
): Promise<ResolvedEmployeeMoneyRail> {
  const branchId = Number(input.branchId);
  if (!Number.isInteger(branchId) || branchId <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تحديد فرع الحركة المالية",
        why: "معرّف الفرع المرسل غير صالح",
        doThis: "اختر موظفاً مسنداً إلى فرع صالح ثم أعد المحاولة",
      }),
    });
  }

  let amount: Decimal;
  try {
    amount = round2(money(input.amount));
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "المبلغ المالي غير صالح",
        why: "القيمة المدخلة ليست مبلغاً رقمياً صالحاً",
        doThis: "أدخل مبلغاً موجباً بالدينار العراقي",
      }),
    });
  }
  if (!amount.isFinite() || amount.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "المبلغ المالي غير صالح",
        why: "يجب أن يكون المبلغ أكبر من صفر",
        doThis: "أدخل مبلغاً موجباً أكبر من صفر ثم أعد المحاولة",
      }),
    });
  }
  const amountDb = toDbMoney(amount);

  if (!isInboundPaymentMethodEnabled(input.paymentMethod)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "طريقة الدفع غير مدعومة",
        why: inboundPaymentRejectionMessage(input.paymentMethod),
        doThis: "استخدم النقد أو البطاقة أو التحويل المصرفي أو المحفظة الإلكترونية",
      }),
    });
  }
  const paymentMethod: EmployeeMoneyPaymentMethod = input.paymentMethod;
  const operation =
    input.operation?.trim() ||
    (input.direction === "OUT" ? "صرف مستحق موظف" : "قبض من موظف");

  // ── مسار غير النقد: CARD / TRANSFER / WALLET (cashBucket = null, shiftId = null دائماً) ──
  if (paymentMethod !== "CASH") {
    const rawRef = input.referenceNumber?.trim() || null;
    const referenceNumber = rawRef ? rawRef.toUpperCase() : null;
    const rawLast4 = input.cardLastFour?.trim() || null;

    if (paymentMethod === "CARD") {
      if (rawLast4 != null && !/^\d{4}$/.test(rawLast4)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "بيانات البطاقة غير صالحة",
            why: "آخر أربعة أرقام للبطاقة يجب أن تتكون من 4 أرقام صحيحة",
            doThis: "أدخل آخر 4 أرقام من البطاقة بشكل صحيح",
          }),
        });
      }
      if (!rawLast4 && !referenceNumber) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "مرجع حركة البطاقة مطلوب",
            why: "الدفع أو القبض بالبطاقة يتطلب آخر 4 أرقام للبطاقة أو رقم مرجع العملية",
            doThis: "أدخل آخر 4 أرقام للبطاقة أو رقم المرجع الخارجي ثم أعد المحاولة",
          }),
        });
      }
    } else if (!referenceNumber) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "مرجع العملية غير النقدية مطلوب",
          why:
            paymentMethod === "WALLET"
              ? "حركة المحفظة الإلكترونية تتطلب رقم مرجع التحويل"
              : "التحويل المصرفي يتطلب رقم إشعار أو مرجع الحوالة",
          doThis: "أدخل رقم المرجع الخارجي للعملية ثم أعد المحاولة",
        }),
      });
    }

    const verifiedUser = await lockVerifiedActorUserTx(tx, actor, branchId);
    const cardLastFour = paymentMethod === "CARD" ? rawLast4 : null;
    const assetRole = employeeMoneyAssetRole(paymentMethod, null);

    return {
      direction: input.direction,
      branchId,
      amount,
      amountDb,
      paymentMethod,
      cashBucket: null,
      shiftId: null,
      referenceNumber,
      cardLastFour,
      assetRole,
      isVerifiedOwner: verifiedUser.isOwner,
      shiftOwnerUserId: null,
      isForeignShift: false,
      availableBefore: null,
      availableAfter: null,
      lockedCashSource: null,
      treasuryApproval: null,
      assertCashOutReadyTx: async () => ({
        availableBefore: null,
        availableAfter: null,
      }),
    };
  }

  // ── مسار النقد: CASH (يتطلب TREASURY أو DRAWER صراحةً) ──
  if (input.cashBucket !== "TREASURY" && input.cashBucket !== "DRAWER") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "مصدر النقد مطلوب",
        why: "الحركة النقدية تتطلب تحديد مصدر النقد: خزينة الفرع أو درج وردية مفتوحة",
        doThis: "اختر «خزينة الفرع» أو «درج الكاشير» ثم أعد المحاولة",
      }),
    });
  }
  const cashBucket: EmployeeMoneyCashBucket = input.cashBucket;

  if (cashBucket === "TREASURY") {
    if (input.shiftId != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعارض في مصدر النقد",
          why: "خزينة الفرع لا ترتبط بمعرّف وردية مفتوحة",
          doThis: "امسح اختيار الوردية عند استخدام الخزينة، أو اختر درج الكاشير",
        }),
      });
    }

    // Step 2: branches(branchId) FOR UPDATE -> cashDailyReconciliations FOR UPDATE
    const lockedCashSource = await lockCashSourceForUpdate(tx, {
      branchId,
      cashBucket: "TREASURY",
      shiftId: null,
    });
    // Step 3: users(actor.userId) FOR SHARE
    const verifiedUser = await lockVerifiedActorUserTx(tx, actor, branchId);

    let treasuryApproval: ExternalTreasuryDisbursementApproval | null = null;
    if (input.direction === "OUT") {
      treasuryApproval = await authorizeExternalTreasuryDisbursement(tx, {
        actor: {
          userId: actor.userId,
          branchId,
          role: actor.role,
          isOwner: verifiedUser.isOwner,
        },
        makerUserIds: input.makerUserIds ?? [actor.userId],
        branchIds: [branchId],
        operation,
        prelockedTreasurySources: [lockedCashSource],
        prelockedActiveOwner: verifiedUser,
      });
    }

    const assertCashOutReadyTx = async (overrideAmount?: DecimalInput) => {
      const targetAmt =
        overrideAmount != null ? round2(money(overrideAmount)) : amount;
      if (input.direction === "OUT") {
        const res = await assertApprovedTreasuryOutAvailable(
          tx,
          {
            branchId,
            amount: toDbMoney(targetAmt),
            operation,
          },
          treasuryApproval!,
        );
        return {
          availableBefore: res?.availableBefore ?? null,
          availableAfter: res?.availableAfter ?? null,
        };
      }
      const before = await computeTreasuryCashBalance(tx, branchId);
      return {
        availableBefore: toDbMoney(before),
        availableAfter: toDbMoney(before.plus(targetAmt)),
      };
    };

    const initialBalances = input.deferLiveCashCheck
      ? { availableBefore: null, availableAfter: null }
      : await assertCashOutReadyTx();

    return {
      direction: input.direction,
      branchId,
      amount,
      amountDb,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      shiftId: null,
      referenceNumber: null,
      cardLastFour: null,
      assetRole: "TREASURY_CASH",
      isVerifiedOwner: verifiedUser.isOwner,
      shiftOwnerUserId: null,
      isForeignShift: false,
      availableBefore: initialBalances.availableBefore,
      availableAfter: initialBalances.availableAfter,
      lockedCashSource,
      treasuryApproval,
      assertCashOutReadyTx,
    };
  }

  // ── DRAWER ──
  const allowAnyShiftForOwner = input.allowAnyOpenBranchShiftForOwner !== false;
  let resolvedShiftId: number | null = null;
  if (input.shiftId != null) {
    if (!Number.isInteger(input.shiftId) || Number(input.shiftId) <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "معرّف الوردية غير صالح",
          why: "يجب أن يكون رقم الوردية عدداً صحيحاً موجباً",
          doThis: "اختر وردية مفتوحة صالحة من القائمة",
        }),
      });
    }
    resolvedShiftId = Number(input.shiftId);
  } else {
    resolvedShiftId = await openShiftIdTx(tx, actor.userId, branchId);
    if (resolvedShiftId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا توجد وردية مفتوحة متاحة",
          why: `لا توجد وردية مفتوحة مرتبطة بدرج المنفّذ في الفرع لإتمام: ${operation}`,
          doThis: "افتح ورديتك أولاً أو اختر خزينة الفرع أو حدّد وردية مفتوحة صراحةً (للمالك) ثم أعد المحاولة",
        }),
      });
    }
  }

  // Step 2: shifts(resolvedShiftId) FOR UPDATE -> cashDailyReconciliations FOR UPDATE
  const lockedCashSource = await lockCashSourceForUpdate(tx, {
    branchId,
    cashBucket: "DRAWER",
    shiftId: resolvedShiftId,
  });
  const [lockedShiftRow] = await tx
    .select({ userId: shifts.userId })
    .from(shifts)
    .where(eq(shifts.id, resolvedShiftId))
    .limit(1);

  // Step 3: users(actor.userId) FOR SHARE
  const verifiedUser = await lockVerifiedActorUserTx(tx, actor, branchId);
  const shiftOwnerUserId =
    lockedShiftRow?.userId != null ? Number(lockedShiftRow.userId) : null;
  const isForeignShift =
    shiftOwnerUserId == null || shiftOwnerUserId !== Number(actor.userId);

  if (isForeignShift && (!verifiedUser.isOwner || !allowAnyShiftForOwner)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "غير مصرّح باستخدام درج وردية مستخدم آخر",
        why: "الوردية المحددة تتبع موظفاً آخر ولا يجوز لغير المالك النشط التنفيذ على درج غيره",
        doThis: "استخدم درج ورديتك الشخصية المفتوحة أو اطلب من المالك تنفيذ الحركة",
      }),
    });
  }

  const assertCashOutReadyTx = async (overrideAmount?: DecimalInput) => {
    const targetAmt =
      overrideAmount != null ? round2(money(overrideAmount)) : amount;
    if (input.direction === "OUT") {
      const res = await assertCashOutAvailable(
        tx,
        {
          branchId,
          cashBucket: "DRAWER",
          shiftId: resolvedShiftId,
          amount: toDbMoney(targetAmt),
          operation,
        },
        { prelockedSource: lockedCashSource },
      );
      return {
        availableBefore: res?.availableBefore ?? null,
        availableAfter: res?.availableAfter ?? null,
      };
    }
    const before = await computeDrawerCashBalance(
      tx,
      resolvedShiftId,
      lockedCashSource.openingBalance ?? "0",
    );
    return {
      availableBefore: toDbMoney(before),
      availableAfter: toDbMoney(before.plus(targetAmt)),
    };
  };

  const initialBalances = input.deferLiveCashCheck
    ? { availableBefore: null, availableAfter: null }
    : await assertCashOutReadyTx();

  return {
    direction: input.direction,
    branchId,
    amount,
    amountDb,
    paymentMethod: "CASH",
    cashBucket: "DRAWER",
    shiftId: resolvedShiftId,
    referenceNumber: null,
    cardLastFour: null,
    assetRole: "CASH",
    isVerifiedOwner: verifiedUser.isOwner,
    shiftOwnerUserId,
    isForeignShift,
    availableBefore: initialBalances.availableBefore,
    availableAfter: initialBalances.availableAfter,
    lockedCashSource,
    treasuryApproval: null,
    assertCashOutReadyTx,
  };
}

export async function notifyForeignShiftOwnerIfApplicableTx(
  tx: Tx,
  rail: Pick<
    ResolvedEmployeeMoneyRail,
    | "paymentMethod"
    | "cashBucket"
    | "shiftId"
    | "shiftOwnerUserId"
    | "isForeignShift"
    | "branchId"
    | "direction"
    | "amountDb"
  >,
  context: {
    actorUserId?: number;
    eventKey?: string;
    occurrenceId?: string;
    summary: string;
    entityType?: string;
    entityId?: number;
  },
): Promise<void> {
  if (
    rail.paymentMethod !== "CASH" ||
    rail.cashBucket !== "DRAWER" ||
    !rail.isForeignShift ||
    rail.shiftOwnerUserId == null ||
    rail.shiftId == null
  ) {
    return;
  }
  const actionLabel = rail.direction === "OUT" ? "صرف نقدي" : "قبض نقدي";
  const entityType = context.entityType ?? "shift";
  const entityId = context.entityId ?? rail.shiftId;
  const fallbackId = `${entityType}:${entityId}:shift:${rail.shiftId}:${rail.direction}:${rail.amountDb}`;
  const occurrenceId = (context.occurrenceId ?? fallbackId).slice(0, 80);
  const eventKey = (
    context.eventKey ?? `hr.foreign_shift_cash:${fallbackId}`
  ).slice(0, 190);
  await enqueueAppNotificationOutbox(tx, [
    {
      branchId: rail.branchId,
      streamKey: `shift:${rail.shiftId}:cash`,
      occurrenceId,
      notification: {
        userId: rail.shiftOwnerUserId,
        kind: "SYSTEM",
        family: "OPERATIONS",
        title: `تسجيل ${actionLabel} على درج ورديتك #${rail.shiftId}`,
        body: `${context.summary} — المبلغ: ${rail.amountDb} د.ع`,
        route: "/shifts",
        entityType,
        entityId,
        eventKey,
      },
    },
  ]);
}
