// شراء دولار من الصيرفة (نموذج الدَّين، قرار مالك ٣/٨): الصيرفة تُسلِّم الدولار فوراً نقداً — لا تحويل
// داخل محفظةٍ مزعومة. يخفض control الصيرفة (وقد يحوّله من أصل إلى التزام) مع حفظ كلفة الطرفين، ولا يمسّ الدينار
// إطلاقاً (كان الكود القديم يخصم الدينار المُفتَرَض إيداعه مسبقاً — افتراضٌ لا يطابق واقع التعامل).
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { eq } from "drizzle-orm";
import { exchangeTransactions } from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import { checkIdempotency, idempotencyHash, recordIdempotencyKey } from "../idempotency";
import { adjustExchangeBalanceIqd, postEntry } from "../ledgerService";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { money, round2, toDbMoney } from "../money";
import { withTx, type Actor } from "../tx";
import { lockBranchMonthCloseGate } from "../reports/monthCloseGate";
import { lockHouse, nextExchangeExecutionSeq, nextTxnNumber, toDbRate } from "./helpers";
import { allocateCarryingIqd, calculateSignedUsdMovement, deriveForeignCashUsdPosition, persistSignedUsdControl } from "./reverse";
import { postExchangeControlReclassification } from "./controlClassification";

export interface BuyUsdInput {
  exchangeHouseId: number;
  branchId: number;
  usdAmount: string;
  exchangeRate: string; // دينار/دولار — كلفة الدولار المادي وسعر نشوء الطرف الجديد من control الصيرفة
  notes?: string | null;
  clientRequestId?: string | null;
  /** يُطلَب فقط عند أوّل عبورٍ من رصيدٍ دولاري غير سالب إلى سالب — لا عند كل عملية (دَينٌ متجدّد طبيعي). */
  confirmNegative?: boolean;
}

/** شراء دولار من الصيرفة: استلام أصل USD مادي مقابل خفض control الصيرفة؛ عبور الصفر يغلق الطرف
 *  القديم بكلفته ويفتح الطرف الجديد بسعر الصفقة، مع فرق صرف صريح. */
export async function buyUsdAtExchange(input: BuyUsdInput, actor: Actor): Promise<{ txnId: number; txnNumber: string; newRate: string }> {
  const payloadHash = idempotencyHash({
    exchangeHouseId: input.exchangeHouseId,
    branchId: input.branchId,
    usdAmount: toDbMoney(round2(input.usdAmount)),
    exchangeRate: toDbRate(money(input.exchangeRate)),
    notes: input.notes?.trim() ?? null,
  });
  return withTx(async (tx) => {
    if (input.clientRequestId) {
      const existing = await checkIdempotency(
        tx,
        "exchange.buyUsd",
        input.clientRequestId,
        payloadHash,
        { requireStoredHash: false },
      );
      if (existing != null) {
        const t = (await tx.select().from(exchangeTransactions).where(eq(exchangeTransactions.id, existing)).limit(1))[0];
        return { txnId: existing, txnNumber: t?.txnNumber ?? "", newRate: String(t?.exchangeRate ?? "") };
      }
    }
    const usd = round2(input.usdAmount);
    const rate = money(input.exchangeRate);
    if (usd.lte(0)) throw new TRPCError({ code: "BAD_REQUEST", message: "مبلغ الدولار يجب أن يكون موجباً" });
    if (rate.lte(0)) throw new TRPCError({ code: "BAD_REQUEST", message: "سعر الصرف يجب أن يكون موجباً" });

    const iqdSpent = round2(usd.times(rate)); // قيمة الصفقة authoritative إلى سنت — لا تُعاد من WAVG المخزّن.
    await lockBranchMonthCloseGate(tx, input.branchId);
    const house = await lockHouse(tx, input.exchangeHouseId);
    const availUsd = money(house.balanceUsd);
    if (usd.gt(availUsd) && availUsd.gte(0) && !input.confirmNegative) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `الشراء سيجعل رصيد الدولار لدى الصيرفة سالباً (${availUsd.toFixed(2)}$ متاح مقابل ${usd.toFixed(2)}$ مطلوب) — أي دَيناً دولارياً للصيرفة عليكم. أرسل confirmNegative=true للتجاوز.`,
      });
    }

    // متوسط الكلفة المرجّح الجديد لدَينٍ متعمّق: (قيمة الدَّين القائم بكلفته + قيمة الدَّين الجديد بسعره) / (إجمالي الدولار).
    // كلا الرصيدين (oldUsd الجديد) سالبان عادةً؛ الصيغة سليمة جبرياً لأنها نسبة قيمةٍ إلى كمّيةٍ بإشارتين متطابقتين.
    const oldUsd = money(house.balanceUsd);
    const oldCarrying = money(house.balanceUsdCarryingIqd);
    const movement = calculateSignedUsdMovement(oldUsd, oldCarrying, usd.negated(), iqdSpent);

    await persistSignedUsdControl(tx, input.exchangeHouseId, movement);

    const balIqdAfter = money(house.balanceIqd); // لا يتغيّر إطلاقاً بشراء الدولار.
    const balUsdAfter = movement.balanceUsd;

    const txnNumber = await nextTxnNumber(tx, input.branchId);
    const executionSeq = await nextExchangeExecutionSeq(tx);
    const executedAt = new Date();
    const txRes = await tx.insert(exchangeTransactions).values({
      txnNumber,
      exchangeHouseId: input.exchangeHouseId,
      branchId: input.branchId,
      type: "FX_BUY",
      currency: "USD",
      iqdAmount: toDbMoney(iqdSpent),
      usdAmount: toDbMoney(usd),
      exchangeRate: toDbRate(rate),
      fxDiff: toDbMoney(movement.fxGainIqd),
      balanceIqdAfter: toDbMoney(balIqdAfter),
      balanceUsdAfter: toDbMoney(balUsdAfter),
      status: "ACTIVE",
      executionSeq,
      executedAt,
      notes: input.notes ?? null,
      createdBy: actor.userId,
    });
    const txnId = extractInsertId(txRes);

    await postEntry(tx, {
      entryType: "EXCHANGE_FX_BUY",
      branchId: input.branchId,
      createdBy: actor.userId,
      exchangeHouseId: input.exchangeHouseId,
      amount: iqdSpent,
      dedupeKey: `EXFXB:${txnNumber}`,
      notes: `شراء ${usd.toFixed(2)}$ بسعر ${rate.toFixed(2)}`,
      postingIntent: createPostingIntent(
        "EXCHANGE_FX_BUY",
        "EXCHANGE_FX_BUY",
        [
          debitLine("FOREIGN_CASH_USD", iqdSpent),
          creditLine("EXCHANGE_WALLET_USD", iqdSpent),
        ],
      ),
      postingSourceComponents: {
        roleDebits: { FOREIGN_CASH_USD: iqdSpent },
        roleCredits: { EXCHANGE_WALLET_USD: iqdSpent },
      },
    });

    if (!movement.fxGainIqd.isZero()) {
      const fxAmount = movement.fxGainIqd.abs();
      const fxComponents = movement.fxGainIqd.isPositive()
        ? { roleDebits: { EXCHANGE_WALLET_USD: fxAmount }, roleCredits: { FX_GAIN: fxAmount } }
        : { roleDebits: { FX_LOSS: fxAmount }, roleCredits: { EXCHANGE_WALLET_USD: fxAmount } };
      await postEntry(tx, {
        entryType: "EXCHANGE_FX_DIFF",
        branchId: input.branchId,
        createdBy: actor.userId,
        exchangeHouseId: input.exchangeHouseId,
        amount: movement.fxGainIqd,
        dedupeKey: `EXFXB:FX:${txnNumber}`,
        notes: "فرق كلفة عند استلام دولار فعلي من الصيرفة",
        postingSourceComponents: fxComponents,
        postingIntent: movement.fxGainIqd.isPositive()
          ? createPostingIntent("EXCHANGE_FX_GAIN", "EXCHANGE_FX_DIFF", [debitLine("EXCHANGE_WALLET_USD", fxAmount), creditLine("FX_GAIN", fxAmount)], fxComponents)
          : createPostingIntent("EXCHANGE_FX_LOSS", "EXCHANGE_FX_DIFF", [debitLine("FX_LOSS", fxAmount), creditLine("EXCHANGE_WALLET_USD", fxAmount)], fxComponents),
      });
    }

    await postExchangeControlReclassification(tx, {
      exchangeHouseId: input.exchangeHouseId,
      currency: "USD",
      beforeSignedIqd: oldCarrying,
      afterSignedIqd: movement.balanceCarryingIqd,
      sourceKey: txnNumber,
      notes: `تصنيف ذمة الصيرفة لشراء الدولار ${txnNumber}`,
      createdBy: actor.userId,
    });

    if (input.clientRequestId) {
      await recordIdempotencyKey(tx, "exchange.buyUsd", input.clientRequestId, txnId, payloadHash);
    }
    return { txnId, txnNumber, newRate: toDbRate(movement.usdCostRate) };
  });
}

export interface SellUsdInput {
  exchangeHouseId: number;
  branchId: number;
  usdAmount: string;
  exchangeRate: string;
  notes?: string | null;
  clientRequestId?: string | null;
}

/**
 * بيع دولار مادي من حيازة الفرع إلى الصيرفة مقابل رصيد دينار عراقي لدى الصيرفة:
 * يخرج USD بكلفته الدفترية WAVG من حيازة الفرع، ويزيد balanceIqd لدى الصيرفة بالقيمة البيعية (usd × rate)،
 * ويعترف بفرق الصرف المحقق (FX_GAIN / FX_LOSS) ذرياً.
 */
export async function sellUsdAtExchange(
  input: SellUsdInput,
  actor: Actor,
): Promise<{ txnId: number; txnNumber: string; iqdProceeds: string; fxDiff: string }> {
  const usd = round2(input.usdAmount);
  const sellRate = money(input.exchangeRate);
  if (usd.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل بيع الدولار",
        why: "مبلغ الدولار المدخل يجب أن يكون أكبر من الصفر",
        doThis: "أدخل مبلغاً موجباً بالدولار ثم أعد تنفيذ عملية البيع",
      }),
    });
  }
  if (sellRate.lte(0)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل بيع الدولار",
        why: "سعر الصرف المدخل يجب أن يكون أكبر من الصفر",
        doThis: "أدخل سعر صرف صحيحاً بالدينار لكل دولار ثم أعد المحاولة",
      }),
    });
  }
  const iqdProceeds = round2(usd.times(sellRate));
  const payloadHash = idempotencyHash({
    exchangeHouseId: input.exchangeHouseId,
    branchId: input.branchId,
    usdAmount: toDbMoney(usd),
    exchangeRate: toDbRate(sellRate),
    notes: input.notes?.trim() ?? null,
  });

  return withTx(async (tx) => {
    if (input.clientRequestId) {
      const existing = await checkIdempotency(
        tx,
        "exchange.sellUsd",
        input.clientRequestId,
        payloadHash,
        { requireStoredHash: false },
      );
      if (existing != null) {
        const t = (
          await tx
            .select()
            .from(exchangeTransactions)
            .where(eq(exchangeTransactions.id, existing))
            .limit(1)
        )[0];
        return {
          txnId: existing,
          txnNumber: t?.txnNumber ?? "",
          iqdProceeds: t
            ? toDbMoney(round2(money(t.iqdAmount).plus(money(t.fxDiff))))
            : toDbMoney(iqdProceeds),
          fxDiff: String(t?.fxDiff ?? "0.00"),
        };
      }
    }

    await lockBranchMonthCloseGate(tx, input.branchId);
    const house = await lockHouse(tx, input.exchangeHouseId);
    const custody = await deriveForeignCashUsdPosition(tx, input.exchangeHouseId, input.branchId);
    if (usd.gt(custody.quantityUsd) || custody.wavgRate.lte(0)) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر بيع الدولار لتجاوز الرصيد المتاح في الحيازة",
          why: `الكمية المطلوبة (${usd.toFixed(2)}$) تتجاوز حيازة الدولار الفعلية المتاحة (${custody.quantityUsd.toFixed(2)}$)`,
          doThis: "خفّض مبلغ البيع ليكون ضمن الرصيد المتاح أو سجّل شراء/توريد دولار أولاً",
        }),
      });
    }

    const carryingIqd = allocateCarryingIqd(custody.carryingIqd, usd, custody.quantityUsd);
    const fxDiff = round2(iqdProceeds.minus(carryingIqd));
    const oldIqd = money(house.balanceIqd);
    const balIqdAfter = round2(oldIqd.plus(iqdProceeds));
    const balUsdAfter = money(house.balanceUsd);

    await adjustExchangeBalanceIqd(tx, input.exchangeHouseId, iqdProceeds);

    const txnNumber = await nextTxnNumber(tx, input.branchId);
    const executionSeq = await nextExchangeExecutionSeq(tx);
    const executedAt = new Date();
    // نُسجّلها كحركة DEPOSIT-USD لإخراج الحيازة الدفترية أو FX_BUY سالبة؟ نسجّل حركة DEPOSIT
    // (بـ iqdAmount = carryingIqd لإطفاء الحيازة بدقة في deriveForeignCashUsdPosition) ونثبت رصيد الدينار
    // في balanceIqdAfter وفرق الصرف في fxDiff.
    const txRes = await tx.insert(exchangeTransactions).values({
      txnNumber,
      exchangeHouseId: input.exchangeHouseId,
      branchId: input.branchId,
      type: "DEPOSIT",
      currency: "USD",
      iqdAmount: toDbMoney(carryingIqd),
      usdAmount: toDbMoney(usd),
      exchangeRate: toDbRate(sellRate),
      fxDiff: toDbMoney(fxDiff),
      balanceIqdAfter: toDbMoney(balIqdAfter),
      balanceUsdAfter: toDbMoney(balUsdAfter),
      status: "ACTIVE",
      executionSeq,
      executedAt,
      notes: input.notes?.trim()
        ? `بيع دولار إلى دينار: ${input.notes.trim()}`
        : `بيع دولار إلى دينار: ${usd.toFixed(2)}$ بسعر ${sellRate.toFixed(2)}`,
      createdBy: actor.userId,
    });
    const txnId = extractInsertId(txRes);

    const sellComponents = {
      roleDebits: { EXCHANGE_WALLET_IQD: carryingIqd },
      roleCredits: { FOREIGN_CASH_USD: carryingIqd },
    };
    await postEntry(tx, {
      entryType: "EXCHANGE_DEPOSIT",
      branchId: input.branchId,
      createdBy: actor.userId,
      exchangeHouseId: input.exchangeHouseId,
      amount: carryingIqd,
      dedupeKey: `EXFXS:${txnNumber}`,
      notes: `بيع ${usd.toFixed(2)}$ بسعر ${sellRate.toFixed(2)} (متحصّل ${iqdProceeds.toFixed(2)} د.ع)`,
      postingIntent: createPostingIntent(
        "EXCHANGE_SELL_USD_TO_IQD",
        "EXCHANGE_DEPOSIT",
        [
          debitLine("EXCHANGE_WALLET_IQD", carryingIqd),
          creditLine("FOREIGN_CASH_USD", carryingIqd),
        ],
        sellComponents,
      ),
      postingSourceComponents: sellComponents,
    });

    if (!fxDiff.isZero()) {
      const fxAbs = fxDiff.abs();
      const fxComponents = fxDiff.gt(0)
        ? { roleDebits: { EXCHANGE_WALLET_IQD: fxAbs }, roleCredits: { FX_GAIN: fxAbs } }
        : { roleDebits: { FX_LOSS: fxAbs }, roleCredits: { EXCHANGE_WALLET_IQD: fxAbs } };
      await postEntry(tx, {
        entryType: "EXCHANGE_FX_DIFF",
        branchId: input.branchId,
        createdBy: actor.userId,
        exchangeHouseId: input.exchangeHouseId,
        amount: fxDiff,
        dedupeKey: `EXFXS:FX:${txnNumber}`,
        notes: `فرق صرف بيع ${usd.toFixed(2)}$ بسعر ${sellRate.toFixed(2)}`,
        postingSourceComponents: fxComponents,
        postingIntent: fxDiff.gt(0)
          ? createPostingIntent(
              "EXCHANGE_FX_GAIN",
              "EXCHANGE_FX_DIFF",
              [debitLine("EXCHANGE_WALLET_IQD", fxAbs), creditLine("FX_GAIN", fxAbs)],
              fxComponents,
            )
          : createPostingIntent(
              "EXCHANGE_FX_LOSS",
              "EXCHANGE_FX_DIFF",
              [debitLine("FX_LOSS", fxAbs), creditLine("EXCHANGE_WALLET_IQD", fxAbs)],
              fxComponents,
            ),
      });
    }

    await postExchangeControlReclassification(tx, {
      exchangeHouseId: input.exchangeHouseId,
      currency: "IQD",
      beforeSignedIqd: oldIqd,
      afterSignedIqd: balIqdAfter,
      sourceKey: txnNumber,
      notes: `تصنيف ذمة الصيرفة لبيع الدولار ${txnNumber}`,
      createdBy: actor.userId,
    });

    if (input.clientRequestId) {
      await recordIdempotencyKey(tx, "exchange.sellUsd", input.clientRequestId, txnId, payloadHash);
    }
    return {
      txnId,
      txnNumber,
      iqdProceeds: toDbMoney(iqdProceeds),
      fxDiff: toDbMoney(fxDiff),
    };
  });
}
