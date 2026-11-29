/**
 * منفّذ الكوبون — **يُحرَّر عند الإلغاء** (D8 في خطة v2: كان «لا يُحرَّر أبداً»).
 *
 * أثرُ الاستهلاك (`couponService.recordCouponConsumption`) ثلاثةُ كتاباتٍ ذرّية: صفُّ
 * `couponRedemptions` · `coupons.redemptionCount + 1` · وقلبُ الحالة إلى `REDEEMED` عند بلوغ
 * الحدّ. التحريرُ يعكسها الثلاثة تحت قفل صفّ الكوبون:
 *  · العدّادُ يُنقَص (ولا يهبط تحت الصفر)،
 *  · الحالةُ تعود `ACTIVE` إن كانت `REDEEMED` — و`VOID` **لا تُمسّ**: إبطالٌ إداريّ صريح يعلو
 *    على الإلغاء،
 *  · صفُّ الاسترداد **يُحذَف** لأنّ حدَّ العميل في البرنامج يُعدّ بصفوفه (`lockCouponForSale`
 *    يعدّ `couponRedemptions` للعميل) — بقاؤه كان يحرم العميل من كوبونٍ أُلغيت فاتورتُه.
 *    وحمولةُ الصفّ تُحفَظ كاملةً في صفّ REVERSE (`payloadJson`) فلا يضيع التاريخ.
 */
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";

import { appErrorMessage } from "@shared/errors";
import { todayYmdBaghdad } from "@shared/promotionScheduling";

import { couponPrograms, couponRedemptions, coupons } from "../../../../drizzle/schema";
import type { EffectExecutor, ExecutionOutcome } from "../types";

export const couponExecutor: EffectExecutor = async (tx, effects) => {
  const outcomes: ExecutionOutcome[] = [];
  for (const effect of effects) {
    if (effect.effectTable !== "couponRedemptions" || effect.effectRowId == null) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: appErrorMessage({
          what: "تعذّر تحرير الكوبون",
          why: `أثر الكوبون رقم ${effect.id} لا يشير إلى صفّ استردادٍ (الجدول «${effect.effectTable ?? "—"}»)`,
          doThis: "أوقف العمليّة وأبلغ مسؤول النظام برقم الأثر",
        }),
      });
    }
    const redemption = (
      await tx
        .select()
        .from(couponRedemptions)
        .where(eq(couponRedemptions.id, Number(effect.effectRowId)))
        .for("update")
        .limit(1)
    )[0];
    if (!redemption) {
      // حُرّر سلفاً بمسارٍ آخر — لا شيء يُعاد؛ الأثرُ يُغلق بمرجعه الأصليّ.
      outcomes.push({ status: "REVERSED", effectTable: "couponRedemptions", effectRowId: Number(effect.effectRowId), payloadJson: { alreadyReleased: true } });
      continue;
    }
    const couponRow = (
      await tx
        .select({ coupon: coupons, program: couponPrograms })
        .from(coupons)
        .leftJoin(couponPrograms, eq(coupons.programId, couponPrograms.id))
        .where(eq(coupons.id, Number(redemption.couponId)))
        .for("update")
        .limit(1)
    )[0];
    const coupon = couponRow?.coupon;
    if (coupon) {
      const todayYmd = todayYmdBaghdad();
      const program = couponRow?.program ?? null;
      const validToRaw: Date | string | null | undefined = program?.validTo;
      const validToYmd = validToRaw
        ? validToRaw instanceof Date
          ? validToRaw.toISOString().slice(0, 10)
          : String(validToRaw).slice(0, 10)
        : null;
      const bounceDays = Number((program?.designJson as { bounceBackValidityDays?: number } | null)?.bounceBackValidityDays ?? 0);
      const bounceExpired =
        bounceDays > 0 &&
        coupon.issuedAt != null &&
        todayYmd >
          new Date(new Date(coupon.issuedAt).getTime() + bounceDays * 86_400_000 + 3 * 3_600_000)
            .toISOString()
            .slice(0, 10);
      const directExpiresRaw = (coupon as { expiresAt?: Date | string | null }).expiresAt;
      const directExpired =
        directExpiresRaw != null && new Date(directExpiresRaw).getTime() <= Date.now();
      const couponExpired =
        program?.status === "ENDED" ||
        (validToYmd != null && todayYmd > validToYmd) ||
        bounceExpired ||
        directExpired;

      await tx
        .update(coupons)
        .set({
          redemptionCount: sql`GREATEST(${coupons.redemptionCount} - 1, 0)`,
          status: couponExpired
            ? sql`CASE WHEN ${coupons.status} = 'REDEEMED' THEN 'VOID' ELSE ${coupons.status} END`
            : sql`CASE WHEN ${coupons.status} = 'REDEEMED' THEN 'ACTIVE' ELSE ${coupons.status} END`,
          ...(couponExpired
            ? { voidedAt: sql`CASE WHEN ${coupons.status} = 'REDEEMED' THEN COALESCE(${coupons.voidedAt}, CURRENT_TIMESTAMP) ELSE ${coupons.voidedAt} END` }
            : {}),
        })
        .where(and(eq(coupons.id, Number(coupon.id))));
    }
    await tx.delete(couponRedemptions).where(eq(couponRedemptions.id, Number(redemption.id)));
    outcomes.push({
      status: "REVERSED",
      effectTable: "couponRedemptions",
      effectRowId: Number(redemption.id),
      payloadJson: {
        released: true,
        couponId: Number(redemption.couponId),
        programId: Number(redemption.programId),
        invoiceId: Number(redemption.invoiceId),
        customerId: redemption.customerId == null ? null : Number(redemption.customerId),
        discountAmount: String(redemption.discountAmount),
        redeemedBy: Number(redemption.redeemedBy),
        redeemedAt: redemption.redeemedAt?.toISOString?.() ?? null,
        couponStatusBefore: coupon?.status ?? null,
      },
    });
  }
  return outcomes;
};
