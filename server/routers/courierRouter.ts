/**
 * courierRouter — شاشة المندوب الذاتية «توصيلاتي» (courier فقط، admin يعبُر البوّابة).
 *
 * عزل ذاتي صارم: كل نقطة تحلّ partyId من ctx.user (deliveryParties.userId) داخل الخدمة —
 * لا يمرّر العميل partyId، فلا يرى/يؤكّد مندوبٌ إلا طلباته. لا أثر مالي في القراءة؛ التأكيد
 * يُسدّد الفاتورة (ذمّة العميل↓) ويرفع عهدة المندوب (delivery.settle يُورّدها للمتجر لاحقاً).
 */
import { z } from "zod";
import {
  SHORTFALL_REASONS,
  type ShortfallReason,
} from "@shared/shortfallReason";
import { nonNegMoneyString } from "../lib/schemas";
import { courierProcedure, router } from "../trpc";
import { logAudit } from "../services/auditService";
import {
  confirmConsignmentDelivery,
  confirmCourierDelivery,
  failCourierDelivery,
  listMyDeliveries,
  transitionConsignmentParcel,
} from "../services/deliveryService";
import { isDupEntry } from "@shared/errorMap.ar";
import { retryOnDeadlock } from "../lib/retryDeadlock";
import { acknowledgeConsignmentClaim } from "../services/delivery/courier";

export const courierRouter = router({
  acknowledgeConsignmentClaim: courierProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        expectedClaimVersion: z.number().int().positive(),
        expectedConsignmentIds: z.array(z.number().int().positive()).min(1).max(30).optional(),
        expectedClaimAmount: nonNegMoneyString.optional(),
        expectedConsignmentClaims: z.array(z.object({
          consignmentId: z.number().int().positive(), amount: nonNegMoneyString,
        })).min(1).max(30).optional(),
        clientRequestId: z.string().trim().min(8).max(80),
      }),
    )
    .mutation(({ input, ctx }) =>
      retryOnDeadlock(() =>
        acknowledgeConsignmentClaim(input, { userId: ctx.user.id }),
      ),
    ),
  /** توصيلاتي: قيد التوصيل + المُسلّمة حديثاً + عهدتي (غير مرتبط ⇒ linked:false). */
  myDeliveries: courierProcedure.query(({ ctx }) =>
    listMyDeliveries(ctx.user.id),
  ),

  /** تأكيد تسليم + تحصيل COD كاملاً لطلبٍ من توصيلاتي (مع فحص Handshake OTP). */
  confirmDelivery: courierProcedure
    .input(
      z.object({
        onlineOrderId: z.number().int().positive(),
        handshakeOtp: z.string().trim().regex(/^\d{4}$/, "رمز التسليم السري يجب ان يتكون من 4 ارقام"),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = { userId: ctx.user.id };
      let res;
      try {
        res = await confirmCourierDelivery(
          {
            onlineOrderId: input.onlineOrderId,
            handshakeOtp: input.handshakeOtp,
          },
          actor,
        );
      } catch (e) {
        // سباق قيد مزدوج نادر (dedupeKey) ⇒ إعادة محاولة واحدة (الثانية ترى DELIVERED فتُرجِع idempotent).
        if (isDupEntry(e))
          res = await confirmCourierDelivery(
            {
              onlineOrderId: input.onlineOrderId,
              handshakeOtp: input.handshakeOtp,
            },
            actor,
          );
        else throw e;
      }
      await logAudit(ctx, {
        action: "courier.confirmDelivery",
        entityType: "onlineOrder",
        entityId: input.onlineOrderId,
        newValue: {
          collected: res.collected,
          custodyAfter: res.custodyAfter,
          ...(input.handshakeOtp ? { handshakeOtpVerified: true } : {}),
        },
      });
      return res;
    }),

  /**
   * تأكيد التسليم الفعلي والتحصيل: يغلق ذمّة العميل وينقل COD إلى عهدة الجهة.
   * إدخال النقد في الدرج يبقى بيد الموظف عبر delivery.recordRemittance.
   *
   * م١ (PR-4، العيب ج): كان الختم من البوّابة يشترط قبض المتبقّي **كاملاً** بلا أيّ مسارٍ للعجز من
   * الميدان — فالمندوب الذي قبض أقلّ (تاجرٌ رفض العمولة، خصمٌ لحظيّ…) لم يكن يستطيع الختم أصلاً.
   * الآن `collectedAmount` اختياريّ (غيابُه = المتبقّي كاملاً كما كان)، وأيُّ عجزٍ يلزمه `shortfallReason`
   * من القائمة المغلقة فيُقيَّد `SHORTFALL_ASSIGNED` ذمّةً فوريّة على الجهة — نفس القاعدة الحاكمة
   * لمسارَي الكاشير (DFP1) بلا نسخةٍ ثانية من المنطق (`confirmConsignmentDelivery` واحدة).
   */
  confirmConsignmentDelivery: courierProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        clientRequestId: z.string().trim().min(8).max(100),
        expectedClaimVersion: z.number().int().positive().optional(),
        expectedConsignmentIds: z.array(z.number().int().positive()).min(1).max(30).optional(),
        expectedClaimAmount: nonNegMoneyString.optional(),
        expectedConsignmentClaims: z.array(z.object({
          consignmentId: z.number().int().positive(), amount: nonNegMoneyString,
        })).min(1).max(30).optional(),
        collectedAmount: nonNegMoneyString.optional(),
        collectionEvidence: z.string().trim().min(5).max(2000).optional(),
        handshakeOtp: z.string().trim().regex(/^\d{4}$/, "رمز التسليم السري يجب ان يتكون من 4 ارقام").optional(),
        shortfallReason: z
          .enum(
            SHORTFALL_REASONS as unknown as [
              ShortfallReason,
              ...ShortfallReason[],
            ],
          )
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await retryOnDeadlock(() =>
        confirmConsignmentDelivery(input, { userId: ctx.user.id }),
      );
      await logAudit(ctx, {
        action: "courier.confirmConsignmentDelivery",
        entityType: "deliveryConsignment",
        entityId: input.consignmentId,
        newValue: {
          deliveredAt: res.deliveredAt,
          alreadyDelivered: res.alreadyDelivered ?? false,
          collectedAmount: input.collectedAmount ?? null,
          expectedClaimVersion: input.expectedClaimVersion ?? null,
          expectedConsignmentIds: input.expectedConsignmentIds ?? null,
          expectedClaimAmount: input.expectedClaimAmount ?? null,
          expectedConsignmentClaims: input.expectedConsignmentClaims ?? null,
          shortfallReason: input.shortfallReason ?? null,
          ...(input.handshakeOtp ? { handshakeOtpVerified: true } : {}),
        },
      });
      return res;
    }),

  parcelTransition: courierProcedure
    .input(
      z.object({
        consignmentId: z.number().int().positive(),
        toStatus: z.enum([
          "ASSIGNED",
          "ACCEPTED",
          "PICKED_UP",
          "OUT_FOR_DELIVERY",
          "FAILED",
        ]),
        reason: z.string().trim().min(2).max(500).nullish(),
        clientRequestId: z.string().trim().min(8).max(100),
      }),
    )
    .mutation(({ input, ctx }) =>
      retryOnDeadlock(() =>
        transitionConsignmentParcel(input, { userId: ctx.user.id }),
      ),
    ),

  /** تعذّر التسليم: إعلان وطلب رجوع فقط؛ لا عكس مالي أو مخزني قبل الاستلام والفحص. */
  failDelivery: courierProcedure
    .input(
      z.object({
        onlineOrderId: z.number().int().positive(),
        reason: z.string().trim().min(3).max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = { userId: ctx.user.id };
      let res;
      try {
        res = await failCourierDelivery(
          { onlineOrderId: input.onlineOrderId, reason: input.reason },
          actor,
        );
      } catch (e) {
        if (isDupEntry(e))
          res = await failCourierDelivery(
            { onlineOrderId: input.onlineOrderId, reason: input.reason },
            actor,
          );
        else throw e;
      }
      await logAudit(ctx, {
        action: "courier.failDelivery",
        entityType: "onlineOrder",
        entityId: input.onlineOrderId,
        newValue: {
          reason: input.reason,
          returnDeclared: true,
          financialOrInventoryReversal: false,
        },
      });
      return res;
    }),
});
