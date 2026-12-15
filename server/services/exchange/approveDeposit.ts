// اعتماد إيداع الدولار المباشر المعلّق (SOD، تدقيق ٢٥/٧) — المعتمِد ≠ المُنشئ (admin مُستثنى).
// قبل الاعتماد لا أثر إطلاقاً (deposit.ts يُنشئ العملية PENDING_APPROVAL بلا رفع رصيد/WAVG/قيد،
// وrecomputeHouseFromLog يرشّح ACTIVE فيستثنيها). عند الاعتماد يُطبَّق الأثر كاملاً تحت قفل المحفظة:
// تتحقق الحيازة المادية المشتقة، ثم تخرجها بـWAVG إلى control الصيرفة وتُرحّل القيد، ثم تُعلَّم ACTIVE.
// لا يُقبل سعر الطلب الحر كمصدر كلفة ولا يُنشأ دولار من العدم.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, eq } from "drizzle-orm";
import { exchangeHouses, exchangeTransactions, receipts } from "../../../drizzle/schema";
import { logAuditTx } from "../auditService";
import { postEntry } from "../ledgerService";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { money, toDbMoney } from "../money";
import { requireDb, withTx, type Actor } from "../tx";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import { lockHouse, nextExchangeExecutionSeq, toDbRate } from "./helpers";
import { allocateCarryingIqd, calculateSignedUsdMovement, deriveForeignCashUsdPosition, persistSignedUsdControl } from "./reverse";
import { postExchangeControlReclassification } from "./controlClassification";
import { resolveApprovalActor } from "../approval/ownerGate";

/** إيداعات الدولار المعلّقة (بانتظار اعتماد ثانٍ) — طابور الاعتماد للراوتر/الواجهة. */
export async function listPendingExchangeDeposits(exchangeHouseId?: number, restrictBranchId?: number | null) {
  const db = requireDb();
  const conds = [
    eq(exchangeTransactions.status, "PENDING_APPROVAL"),
    eq(exchangeTransactions.type, "DEPOSIT"),
    eq(exchangeTransactions.currency, "USD"),
  ];
  if (exchangeHouseId != null) conds.push(eq(exchangeTransactions.exchangeHouseId, exchangeHouseId));
  // عزل مدير الفرع (قرار المالك ١٢/٨): يُمرَّر فرع المدير فيرى طابور فرعه فقط؛ المالك/الأدمن null = كلّ الفروع.
  if (restrictBranchId != null) conds.push(eq(exchangeTransactions.branchId, restrictBranchId));
  return db
    .select({
      id: exchangeTransactions.id,
      txnNumber: exchangeTransactions.txnNumber,
      exchangeHouseId: exchangeTransactions.exchangeHouseId,
      houseName: exchangeHouses.name,
      branchId: exchangeTransactions.branchId,
      usdAmount: exchangeTransactions.usdAmount,
      exchangeRate: exchangeTransactions.exchangeRate,
      notes: exchangeTransactions.notes,
      createdBy: exchangeTransactions.createdBy,
      createdAt: exchangeTransactions.createdAt,
    })
    .from(exchangeTransactions)
    .leftJoin(exchangeHouses, eq(exchangeTransactions.exchangeHouseId, exchangeHouses.id))
    .where(and(...conds))
    .orderBy(asc(exchangeTransactions.id));
}

/**
 * اعتماد إيداع دولار معلّق: يطبّق أثره كاملاً (WAVG + رفع الرصيد الدولاري + قيد إعلاميّ) ويعلّمه ACTIVE.
 * فصل مهام: المعتمِد ≠ مُنشئ الإيداع (admin مُستثنى للتصحيح الإداري). ذرّيّ تحت قفل المحفظة.
 */
export async function approveExchangeDeposit(
  txnId: number,
  actor: Actor,
): Promise<{ txnId: number; txnNumber: string; status: "ACTIVE" }> {
  return withTx(async (tx) => {
    const resolvedActor = await resolveApprovalActor(tx, actor);
    const [preview] = await tx
      .select({
        exchangeHouseId: exchangeTransactions.exchangeHouseId,
        branchId: exchangeTransactions.branchId,
      })
      .from(exchangeTransactions)
      .where(eq(exchangeTransactions.id, txnId))
      .limit(1);
    if (!preview) throw new TRPCError({ code: "NOT_FOUND", message: "عملية الصيرفة غير موجودة" });
    if (preview.branchId == null) {
      throw new TRPCError({ code: "CONFLICT", message: "إيداع الدولار المعلّق بلا فرع حيازة موثّق" });
    }
    const branchId = Number(preview.branchId);
    // ترتيب الأقفال الثابت لكل writers/reversal: branch → house → transaction rows.
    await lockBranchMonthCloseGate(tx, branchId);
    const houseId = Number(preview.exchangeHouseId);
    const house = await lockHouse(tx, houseId);
    const [txn] = await tx
      .select()
      .from(exchangeTransactions)
      .where(eq(exchangeTransactions.id, txnId))
      .for("update")
      .limit(1);
    if (!txn) throw new TRPCError({ code: "NOT_FOUND", message: "عملية الصيرفة غير موجودة" });
    if (Number(txn.exchangeHouseId) !== houseId || Number(txn.branchId) !== branchId) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّرت أطراف إيداع الدولار أثناء الاعتماد — أعد المحاولة" });
    }
    if (txn.status !== "PENDING_APPROVAL") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "لا يوجد إيداع دولار معلّق بهذا المعرّف" });
    }
    if (!(txn.type === "DEPOSIT" && txn.currency === "USD")) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "الاعتماد مخصّص لإيداعات الدولار المعلّقة فقط" });
    }
    // فصل المهام: المعتمِد ≠ المُنشئ (admin مُستثنى).
    if (!resolvedActor.isOwner && txn.createdBy != null && Number(txn.createdBy) === actor.userId) {
      throw new TRPCError({ code: "FORBIDDEN", message: "لا يجوز اعتماد إيداعٍ أنشأته بنفسك — يلزم شخصٌ آخر (فصل المهام)." });
    }
    // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران؛ المدير لا يعتمد إيداع فرعٍ آخر.
    if (!resolvedActor.isOwner && actor.role !== "admin" && txn.branchId != null && Number(txn.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({ code: "FORBIDDEN", message: "عملية الصيرفة تخصّ فرعاً آخر" });
    }

    const amount = money(txn.usdAmount);
    const custody = await deriveForeignCashUsdPosition(tx, houseId, branchId);
    if (amount.gt(custody.quantityUsd)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `الإيداع يتجاوز حيازة الدولار الفعلية (${custody.quantityUsd.toFixed(2)}$ متاح مقابل ${amount.toFixed(2)}$ مطلوب)`,
      });
    }
    if (custody.wavgRate.lte(0)) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا توجد حيازة دولار فعلية بكلفة دفترية معلومة" });
    }
    const carryingIqd = allocateCarryingIqd(custody.carryingIqd, amount, custody.quantityUsd);

    // الإيداع يخرج دولاراً مادياً ويزيد control الصيرفة؛ كل جانب يحتفظ بكلفته المستقلة عند عبور الصفر.
    const oldUsd = money(house.balanceUsd);
    const oldCarrying = money(house.balanceUsdCarryingIqd);
    const movement = calculateSignedUsdMovement(oldUsd, oldCarrying, amount, carryingIqd);

    await persistSignedUsdControl(tx, houseId, movement);
    const executionSeq = await nextExchangeExecutionSeq(tx);
    const executedAt = new Date();
    await tx
      .update(exchangeTransactions)
      .set({
        status: "ACTIVE",
        executionSeq,
        executedAt,
        iqdAmount: toDbMoney(carryingIqd),
        exchangeRate: toDbRate(custody.wavgRate),
        fxDiff: toDbMoney(movement.fxGainIqd),
        balanceIqdAfter: toDbMoney(money(house.balanceIqd)),
        balanceUsdAfter: toDbMoney(movement.balanceUsd),
      })
      .where(eq(exchangeTransactions.id, txnId));

    await postEntry(tx, {
      entryType: "EXCHANGE_DEPOSIT",
      branchId: txn.branchId != null ? Number(txn.branchId) : null,
      createdBy: actor.userId,
      exchangeHouseId: houseId,
      amount: carryingIqd,
      dedupeKey: `EXDEP:${txn.txnNumber}`,
      notes: txn.notes ?? "إيداع دولار مباشر (معتمَد)",
      postingIntent: createPostingIntent(
        "EXCHANGE_DEPOSIT_USD_CASH",
        "EXCHANGE_DEPOSIT",
        [debitLine("EXCHANGE_WALLET_USD", carryingIqd), creditLine("FOREIGN_CASH_USD", carryingIqd)],
      ),
      postingSourceComponents: {
        roleDebits: { EXCHANGE_WALLET_USD: carryingIqd },
        roleCredits: { FOREIGN_CASH_USD: carryingIqd },
      },
    });

    if (!movement.fxGainIqd.isZero()) {
      const fxAmount = movement.fxGainIqd.abs();
      const fxComponents = movement.fxGainIqd.isPositive()
        ? { roleDebits: { EXCHANGE_WALLET_USD: fxAmount }, roleCredits: { FX_GAIN: fxAmount } }
        : { roleDebits: { FX_LOSS: fxAmount }, roleCredits: { EXCHANGE_WALLET_USD: fxAmount } };
      await postEntry(tx, {
        entryType: "EXCHANGE_FX_DIFF",
        branchId: txn.branchId != null ? Number(txn.branchId) : null,
        createdBy: actor.userId,
        exchangeHouseId: houseId,
        amount: movement.fxGainIqd,
        dedupeKey: `EXDEP:FX:${txn.txnNumber}`,
        notes: "فرق كلفة عند إيداع دولار فعلي",
        postingSourceComponents: fxComponents,
        postingIntent: movement.fxGainIqd.isPositive()
          ? createPostingIntent("EXCHANGE_FX_GAIN", "EXCHANGE_FX_DIFF", [debitLine("EXCHANGE_WALLET_USD", fxAmount), creditLine("FX_GAIN", fxAmount)], fxComponents)
          : createPostingIntent("EXCHANGE_FX_LOSS", "EXCHANGE_FX_DIFF", [debitLine("FX_LOSS", fxAmount), creditLine("EXCHANGE_WALLET_USD", fxAmount)], fxComponents),
      });
    }

    await postExchangeControlReclassification(tx, {
      exchangeHouseId: houseId,
      currency: "USD",
      beforeSignedIqd: oldCarrying,
      afterSignedIqd: movement.balanceCarryingIqd,
      sourceKey: txn.txnNumber,
      notes: `تصنيف ذمة الصيرفة لإيداع الدولار ${txn.txnNumber}`,
      createdBy: actor.userId,
    });

    return { txnId, txnNumber: txn.txnNumber, status: "ACTIVE" as const };
  });
}

/**
 * A5 (PR #6): إلغاء/رفض إيداع صيرفة معلّق (USD أو IQD) ذرياً وإغلاق السند المرتبط به (منع السند الزومبي).
 */
export async function rejectPendingExchangeDeposit(
  input: { txnId: number; reason: string },
  actor: Actor & { isOwner?: boolean },
): Promise<{
  txnId: number;
  txnNumber: string;
  currency: "IQD" | "USD";
  rejectedReceiptId: number | null;
  status: "REVERSED";
  idempotent: boolean;
}> {
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب إلغاء إيداع الصيرفة المعلّق قصير جداً",
        why: "يجب توثيق سبب رفض/إلغاء الإيداع المعلّق في سجل التدقيق.",
        doThis: "أدخل سبباً لا يقل عن ٥ أحرف ثم أعد التنفيذ.",
      }),
    });
  }

  return withTx(async (tx) => {
    const resolvedActor = await resolveApprovalActor(tx, actor);
    const [preview] = await tx
      .select({
        exchangeHouseId: exchangeTransactions.exchangeHouseId,
        branchId: exchangeTransactions.branchId,
      })
      .from(exchangeTransactions)
      .where(eq(exchangeTransactions.id, input.txnId))
      .limit(1);
    if (!preview) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "عملية الصيرفة غير موجودة",
          why: `لم يُعثر على عملية صيرفة بالمعرّف #${input.txnId}.`,
          doThis: "حدّث القائمة واختر إيداعاً معلّقاً صحيحاً.",
        }),
      });
    }
    const branchId = preview.branchId != null ? Number(preview.branchId) : null;
    if (branchId != null) {
      await lockBranchMonthCloseGate(tx, branchId);
    }
    const houseId = Number(preview.exchangeHouseId);
    await lockHouse(tx, houseId);

    const [txn] = await tx
      .select()
      .from(exchangeTransactions)
      .where(eq(exchangeTransactions.id, input.txnId))
      .for("update")
      .limit(1);
    if (!txn) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء إيداع الصيرفة",
          why: `عملية الصيرفة رقم ${input.txnId} غير موجودة أو أُزيلت.`,
          doThis: "حدّث قائمة الإيداعات المعلّقة واختر عملية قائمة.",
        }),
      });
    }
    if (txn.type !== "DEPOSIT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "الإلغاء المعلّق مخصص لإيداعات الصيرفة فقط",
          why: `نوع العملية (${txn.type}) ليس إيداعاً.`,
          doThis: "استخدم «عكس عملية صيرفة» للعمليات النافذة الأخرى.",
        }),
      });
    }
    if (txn.status === "REVERSED") {
      return {
        txnId: Number(txn.id),
        txnNumber: txn.txnNumber,
        currency: txn.currency,
        rejectedReceiptId: txn.receiptId != null ? Number(txn.receiptId) : null,
        status: "REVERSED" as const,
        idempotent: true,
      };
    }
    if (txn.status !== "PENDING_APPROVAL") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن إلغاء إيداع صيرفة نافذ من هذا المسار",
          why: `حالة الإيداع (${txn.status}) ليست معلّقة للاعتماد.`,
          doThis: "استخدم «عكس عملية صيرفة» (reverse) لإلغاء الإيداع النافذ.",
        }),
      });
    }
    if (
      !resolvedActor.isOwner &&
      actor.role !== "admin" &&
      txn.branchId != null &&
      Number(txn.branchId) !== Number(actor.branchId)
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر إلغاء إيداع الصيرفة",
          why: "عملية الصيرفة تخصّ فرعاً آخر ولا يملك حسابك صلاحية عبور الفروع.",
          doThis: "افتح شاشة الصيرفة من فرع العملية أو اطلب من المالك إلغاءها.",
        }),
      });
    }

    const now = new Date();
    let rejectedReceiptId: number | null = null;
    if (txn.receiptId != null) {
      const [rec] = await tx
        .select()
        .from(receipts)
        .where(eq(receipts.id, Number(txn.receiptId)))
        .for("update")
        .limit(1);
      if (rec && rec.status === "COMPLETED") {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تم تنفيذ سند الإيداع النقدي بالفعل",
            why: `السند #${rec.id} حالته COMPLETED ولم يعد معلّقاً.`,
            doThis: "حدّث الشاشة واستخدم «عكس عملية صيرفة» بدلاً من الإلغاء المعلّق.",
          }),
        });
      }
      if (rec && rec.status === "PENDING") {
        await tx
          .update(receipts)
          .set({
            status: "FAILED",
            approvalStatus: "REJECTED",
            internalNote: `إلغاء إيداع صيرفة معلّق: ${reason}`.slice(0, 255),
          })
          .where(eq(receipts.id, Number(rec.id)));
        rejectedReceiptId = Number(rec.id);
      }
    }

    await tx
      .update(exchangeTransactions)
      .set({
        status: "REVERSED",
        notes: `${txn.notes ? `${txn.notes} | ` : ""}ملغى قبل الاعتماد: ${reason}`.slice(0, 500),
      })
      .where(eq(exchangeTransactions.id, Number(txn.id)));

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: branchId ?? Number(actor.branchId) },
      {
        action: "exchange.rejectPendingDeposit",
        entityType: "exchangeTransaction",
        entityId: Number(txn.id),
        branchId: branchId ?? Number(actor.branchId),
        newValue: {
          txnNumber: txn.txnNumber,
          currency: txn.currency,
          rejectedReceiptId,
          reason,
        },
      },
    );

    return {
      txnId: Number(txn.id),
      txnNumber: txn.txnNumber,
      currency: txn.currency,
      rejectedReceiptId,
      status: "REVERSED" as const,
      idempotent: false,
    };
  });
}
