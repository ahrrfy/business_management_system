// راوتر الحجوزات (R-م٣/م٤). Procedures من المُصدَّرات (branchScopedProcedure + requireModule) تفادياً لتعديل trpc.ts.
// إغلاق ثغرة صلاحية (مراجعة Codex P1): كل الطفرات — بما فيها التمديد المديريّ — تمرّ ببوّابة وحدة `reservations`
// (requireModule) لا بمجرّد الدور، فمديرٌ صلاحيته reservations=NONE/READ لا يتجاوز.
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, asc, desc, eq, gt, gte, inArray, like, lt, or, sql, type SQL } from "drizzle-orm";
import {
  branchStock, customers, products, productUnits, productVariants, reservationLines, reservations, reservationStock,
} from "../../drizzle/schema";
import { nonNegMoneyString, positiveMoneyString } from "../lib/schemas";
import { previewReservationConversion } from "../services/reservations/convert";
import { logAudit } from "../services/auditService";
import { utcDayStart, utcNextDayStart } from "../services/businessDay";
import { money, round2, toDbMoney } from "../services/money";
import {
  cancelReservation, convertReservationToSale, createReservation, expireDueReservations, extendReservation,
} from "../services/reservations";
import { requireDb } from "../services/tx";
import { logger } from "../logger";
import { branchScopedProcedure, requireAtomicPermission, requireModule, router } from "../trpc";
import { INBOUND_PAYMENT_DISABLED_MESSAGE, isInboundPaymentMethodEnabled } from "@shared/inboundPaymentPolicy";
import { publishRealtimeEvent } from "../realtime";
import { REALTIME_EVENT_TYPES } from "../../shared/realtimeEvents";
import { canonicalOperationAllowed } from "../operationAuthorization";

const reservationsRead = branchScopedProcedure
  .use(requireModule("reservations", "READ"))
  .use(requireAtomicPermission("inventory.reservation.view"));
const reservationsWrite = branchScopedProcedure.use(requireModule("reservations", "FULL"));

/**
 * فحصٌ كسول لانتهاء **حجزٍ بعينه** — يُشغَّل قبل `get` بفلتر id فيعالَج المطلوب حتماً وحده.
 * ملاحظات Codex على PR #557:
 * - **P1**: الكنسُ العامّ بحدّ ٥٠ قد يُعالج ٥٠ صفّاً من فرعٍ آخر بينما الحجز المطلوب يبقى ACTIVE.
 *   بفلتر id نضمن معالجة المطلوب حصراً.
 * - **P2 (deadlock)**: الكنس العام يقفل `reservations` قبل `reservationStock`، بينما `createReservation`
 *   يقفل `reservationStock` قبل `reservations` (numbering) — تعارض ممكن تحت الحمل. كنسُ id واحدٍ
 *   لا يمرّ بذلك المسار على تعدّد الصفوف. الكرون الخلفيّ يتولّى الدفعات العامّة (لا في مسار الطلب).
 * - `list` لا يستدعي هذه الدالة إطلاقاً (نعتمد الكرون كلّ ٥د) — فرق العرض الأقصى ٥ دقائق مقبول.
 */
async function sweepExpiredById(reservationId: number): Promise<void> {
  try {
    const res = await expireDueReservations({ reservationId, limit: 1 });
    if (res.expired > 0) logger.info({ reservationId }, "reservations.lazy-sweep(id) expired one");
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err), reservationId }, "reservations.lazy-sweep(id) failed (non-fatal)");
  }
}

const reservationStatus = z.enum(["ACTIVE", "PARTIALLY_FULFILLED", "FULFILLED", "EXPIRED", "CANCELLED", "RELEASED"]);
const reservationChannel = z.enum(["PHONE", "WALK_IN", "WHATSAPP", "STORE"]);
const posPaymentMethod = z
  .enum(["CASH", "CARD", "CHECK", "TRANSFER", "WALLET", "TELECOM"])
  .refine(isInboundPaymentMethodEnabled, { message: INBOUND_PAYMENT_DISABLED_MESSAGE });

const reservationPaymentLegSchema = z.object({
  amount: positiveMoneyString,
  method: posPaymentMethod,
  reference: z.string().trim().max(100).nullish(),
  externalPaymentAttemptId: z.number().int().positive().nullish(),
  externalPaymentDeviceId: z.string().trim().min(1).max(64).nullish(),
});

function assertElevated(role: string | undefined) {
  if (role !== "admin" && role !== "manager") {
    throw new TRPCError({ code: "FORBIDDEN", message: "هذه العملية تتطلب صلاحية مدير" });
  }
}

const ymdString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح");

export const reservationsRouter = router({
  /** إفصاح تشغيلي دفعي للسلال: من حجز هذا المتغيّر وكم بقي من حجزه؟
   * لا يكشف إلا حجوزات الفرع المسموح للمستخدم، ويستبعد المنتهية والصفوف المستوفاة. */
  activeAllocations: reservationsRead
    .input(z.object({
      branchId: z.number().int().positive().optional(),
      variantIds: z.array(z.number().int().positive()).min(1).max(100),
    }))
    .query(async ({ ctx, input }) => {
      const db = requireDb();
      const branchId = ctx.scopedBranchId ?? input.branchId;
      if (branchId == null) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "اختر الفرع لعرض حجوزات المنتجات" });
      }
      const variantIds = Array.from(new Set(input.variantIds));
      const remaining = sql<number>`${reservationLines.baseQuantity} - ${reservationLines.fulfilledBase}`;
      const rows = await db
        .select({
          reservationId: reservations.id,
          reservationNumber: reservations.reservationNumber,
          variantId: reservationLines.variantId,
          remainingBase: remaining,
          customerName: sql<string>`COALESCE(NULLIF(${reservations.contactName}, ''), NULLIF(${customers.name}, ''), 'عميل غير مسمى')`,
          expiresAt: reservations.expiresAt,
        })
        .from(reservationLines)
        .innerJoin(reservations, eq(reservations.id, reservationLines.reservationId))
        .leftJoin(customers, eq(customers.id, reservations.customerId))
        .where(and(
          eq(reservations.branchId, branchId),
          inArray(reservations.status, ["ACTIVE", "PARTIALLY_FULFILLED"]),
          gt(reservations.expiresAt, new Date()),
          inArray(reservationLines.variantId, variantIds),
          gt(remaining, 0),
        ))
        .orderBy(asc(reservations.expiresAt), asc(reservations.id));

      return rows.map((row) => ({
        reservationId: Number(row.reservationId),
        reservationNumber: row.reservationNumber,
        variantId: Number(row.variantId),
        remainingBase: Number(row.remainingBase),
        customerName: row.customerName,
        expiresAt: row.expiresAt,
      }));
    }),

  /** القائمة — فلاتر مدى تاريخ الانتهاء (from/to شامِلَين) + ترتيب «ينتهي أولاً» افتراضياً (طابور
   *  الصباح) + offset/hasMore بدل الاقتطاع الصامت. الاستعلام مباشر هنا (لا listReservations من
   *  الخدمة، القاصرة عن المدى/الترتيب/hasMore — تبقى بلا مسّ) بنفس شروط العزل حرفياً. */
  list: reservationsRead
    .input(
      z
        .object({
          status: reservationStatus.optional(),
          branchId: z.number().int().positive().optional(),
          q: z.string().max(200).optional(),
          from: ymdString.optional(),
          to: ymdString.optional(),
          sort: z.enum(["EXPIRY", "NEWEST"]).optional(),
          limit: z.number().int().positive().max(200).optional(),
          offset: z.number().int().min(0).max(100_000).optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      // `list` لا يستدعي كنسَ الانتهاء بعد الآن — الكرون الخلفيّ (`reservationsSweeper` كلّ ٥د)
      // يتكفّل بالدفعات العامّة، فلا يُدخل مسارُ القراءة عالي التردّد سباقَ أقفال مع `createReservation`.
      const db = requireDb();
      const conds: (SQL | undefined)[] = [];
      // عزل الفرع: غير المرتفع (scopedBranchId مضبوط) يرى فرعه فقط؛ المرتفع يفلتر بـbranchId اختيارياً.
      const branch = ctx.scopedBranchId ?? input?.branchId;
      if (branch != null) conds.push(eq(reservations.branchId, branch));
      if (input?.status) conds.push(eq(reservations.status, input.status));
      if (input?.q?.trim()) {
        const pat = `%${input.q.trim()}%`;
        conds.push(or(
          like(reservations.reservationNumber, pat),
          like(reservations.contactPhone, pat),
          like(reservations.contactName, pat),
        ));
      }
      // مدى الانتهاء بيوم أعمال UTC (businessDay): [from 00:00, to+يوم 00:00) — حدّ أعلى حصريّ.
      if (input?.from) conds.push(gte(reservations.expiresAt, utcDayStart(input.from)));
      if (input?.to) conds.push(lt(reservations.expiresAt, utcNextDayStart(input.to)));

      const limit = Math.min(input?.limit ?? 100, 200);
      const offset = input?.offset ?? 0;
      const order = (input?.sort ?? "EXPIRY") === "NEWEST"
        ? [desc(reservations.id)]
        : [asc(reservations.expiresAt), asc(reservations.id)];
      const rows = await db
        .select()
        .from(reservations)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(...order)
        .limit(limit + 1)
        .offset(offset);
      const hasMore = rows.length > limit;
      return { rows: hasMore ? rows.slice(0, limit) : rows, hasMore };
    }),

  /** تفاصيل حجز واحد ببنوده (منتجات/كميات/أسعار) — «ماذا حجزتُ لك؟» لشاشة التفاصيل وحوار التحويل.
   *  الكمية المعروضة بوحدة الحجز (baseQuantity ÷ conversionFactor)، والإجماليات بـdecimal.js. */
  get: reservationsRead
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ ctx, input }) => {
      // فحصٌ كسول محدَّد بالـid: أيّ حجزٍ فُتحت تفاصيله بعد انقضاء مدّته يُصبح EXPIRED قبل عرضه —
      // لا يبقى ACTIVE. الفلتر بـid يمنع كنسَ صفوف عشوائيّة ويُلغي تعارض الأقفال مع createReservation.
      await sweepExpiredById(input.id);
      const db = requireDb();
      const head = (
        await db.select().from(reservations).where(eq(reservations.id, input.id)).limit(1)
      )[0];
      // عزل الفرع: لا نكشف وجود حجز فرع آخر ⇒ NOT_FOUND لا FORBIDDEN (نمط صندوق الوارد).
      if (!head || (ctx.scopedBranchId != null && Number(head.branchId) !== ctx.scopedBranchId)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "الحجز غير موجود" });
      }
      const rawLines = await db
        .select({
          id: reservationLines.id,
          variantId: reservationLines.variantId,
          productUnitId: reservationLines.productUnitId,
          baseQuantity: reservationLines.baseQuantity,
          fulfilledBase: reservationLines.fulfilledBase,
          quotedUnitPrice: reservationLines.quotedUnitPrice,
          productName: products.name,
          variantName: productVariants.variantName,
          color: productVariants.color,
          colorHex: productVariants.colorHex,
          size: productVariants.size,
          variantKind: productVariants.variantKind,
          unitName: productUnits.unitName,
          conversionFactor: productUnits.conversionFactor,
        })
        .from(reservationLines)
        .innerJoin(productVariants, eq(reservationLines.variantId, productVariants.id))
        .innerJoin(products, eq(productVariants.productId, products.id))
        .innerJoin(productUnits, eq(reservationLines.productUnitId, productUnits.id))
        .where(eq(reservationLines.reservationId, input.id))
        .orderBy(asc(reservationLines.id));

      // لقطة الاستعداد للتحويل: ATP تحذيري، أمّا الحارس الصارم فهو الرصيد الفعلي المتاح لصاحب
      // الحجز. نعيد الرقمين كي تميّز الواجهة انخفاض المتاح بسبب حجوزات لاحقة (لا يحجب الأولوية)
      // من خروج فعلي جعل تنفيذ الحجز نفسه مستحيلاً.
      const variantIds = Array.from(new Set(rawLines.map((line) => Number(line.variantId))));
      const [onHandRows, reservedRows] = variantIds.length
        ? await Promise.all([
            db
              .select({ variantId: branchStock.variantId, quantity: branchStock.quantity })
              .from(branchStock)
              .where(and(eq(branchStock.branchId, Number(head.branchId)), inArray(branchStock.variantId, variantIds))),
            db
              .select({ variantId: reservationStock.variantId, reservedBase: reservationStock.reservedBase })
              .from(reservationStock)
              .where(and(eq(reservationStock.branchId, Number(head.branchId)), inArray(reservationStock.variantId, variantIds))),
          ])
        : [[], []];
      const onHandByVariant = new Map(onHandRows.map((row) => [Number(row.variantId), Number(row.quantity)]));
      const reservedByVariant = new Map(reservedRows.map((row) => [Number(row.variantId), Number(row.reservedBase)]));

      let total = money(0);
      let hasUnpriced = false;
      const lines = rawLines.map((l) => {
        const factor = money(l.conversionFactor ?? "1");
        // كمية عرض بوحدة الحجز (ليست مالاً) — القسمة على المعامل تعكس تحويل الإنشاء.
        const qty = factor.gt(0) ? money(l.baseQuantity).div(factor) : money(l.baseQuantity);
        const lineTotal = l.quotedUnitPrice != null ? round2(qty.mul(money(l.quotedUnitPrice))) : null;
        const variantId = Number(l.variantId);
        const currentOnHandBase = onHandByVariant.get(variantId) ?? 0;
        const currentReservedBase = reservedByVariant.get(variantId) ?? 0;
        if (lineTotal != null) total = total.add(lineTotal);
        else hasUnpriced = true;
        return {
          id: Number(l.id),
          variantId,
          productUnitId: Number(l.productUnitId),
          productName: l.productName,
          variantName: l.variantName,
          color: l.color,
          size: l.size,
          unitName: l.unitName,
          quantity: qty.toNumber(),
          baseQuantity: Number(l.baseQuantity),
          fulfilledBase: Number(l.fulfilledBase),
          currentOnHandBase,
          currentReservedBase,
          currentAvailableBase: currentOnHandBase - currentReservedBase,
          quotedUnitPrice: l.quotedUnitPrice,
          lineTotal: lineTotal != null ? toDbMoney(lineTotal) : null,
        };
      });
      return {
        ...head,
        lines,
        // إجمالي الأسطر المسعَّرة فقط؛ hasUnpriced يعلم الواجهة أن الإجمالي جزئيّ (سطر بلا سعر مرجعي).
        total: toDbMoney(total),
        hasUnpriced,
      };
    }),

  create: reservationsWrite
    .input(
      z.object({
        branchId: z.number().int().positive(),
        customerId: z.number().int().positive().nullish(),
        contactName: z.string().max(200).nullish(),
        contactPhone: z.string().min(3).max(32),
        channel: reservationChannel.optional(),
        expiresInHours: z.number().int().positive().max(72).nullish(),
        notes: z.string().max(2000).nullish(),
        lines: z
          .array(
            z.object({
              variantId: z.number().int().positive(),
              productUnitId: z.number().int().positive(),
              quantity: z.number().positive(),
              quotedUnitPrice: z.string().regex(/^\d+(\.\d{1,2})?$/, "سعر غير صالح").nullish(),
            }),
          )
          .min(1),
      }),
    )
    .use(requireAtomicPermission("inventory.reservation.create"))
    .mutation(async ({ ctx, input }) => {
      // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران؛ المدير يحجز بفرعه المُسنَد فقط.
      const elevated = ctx.user.role === "admin";
      if (!elevated && Number(ctx.user.branchId) !== input.branchId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا تستطيع الحجز لفرع آخر" });
      }
      const res = await createReservation(input, { userId: ctx.user.id, branchId: input.branchId, role: ctx.user.role });
      await logAudit(ctx, {
        action: "reservation.create",
        entityType: "reservation",
        entityId: res.reservationId,
        newValue: { reservationNumber: res.reservationNumber, lines: input.lines.length, overbooked: res.overbookedVariantIds.length },
      });
      publishRealtimeEvent(
        REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
        {
          heldOrderId: res.reservationId,
          branchId: input.branchId,
          action: "HELD",
          lockedByUserId: null,
        },
        {
          branchId: input.branchId,
        },
      );
      return res;
    }),

  cancel: reservationsWrite
    .use(requireAtomicPermission("inventory.reservation.cancel"))
    .input(z.object({ id: z.number().int().positive(), reason: z.string().max(300).nullish() }))
    .mutation(async ({ ctx, input }) => {
      const res = await cancelReservation(input.id, input.reason ?? null, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
      });
      await logAudit(ctx, { action: "reservation.cancel", entityType: "reservation", entityId: input.id, newValue: { reason: input.reason ?? null } });
      publishRealtimeEvent(
        REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
        {
          heldOrderId: input.id,
          branchId: Number(ctx.user.branchId ?? 0),
          action: "RELEASED",
          lockedByUserId: null,
        },
        {
          branchId: Number(ctx.user.branchId ?? 0),
        },
      );
      return res;
    }),

  // التمديد مديريّ (مراجعة Codex P1): بوّابة وحدة reservations (requireModule عبر reservationsWrite) + دور مدير.
  extend: reservationsWrite
    .use(requireAtomicPermission("inventory.reservation.edit"))
    .input(z.object({ id: z.number().int().positive(), hours: z.number().int().positive().max(72) }))
    .mutation(async ({ ctx, input }) => {
      if (!canonicalOperationAllowed(ctx.user, "reservations.extend")) assertElevated(ctx.user.role);
      const res = await extendReservation(input.id, input.hours, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
      });
      await logAudit(ctx, { action: "reservation.extend", entityType: "reservation", entityId: input.id, newValue: { hours: input.hours } });
      publishRealtimeEvent(
        REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
        {
          heldOrderId: input.id,
          branchId: Number(ctx.user.branchId ?? 0),
          action: "LOCKED",
          lockedByUserId: null,
        },
        {
          branchId: Number(ctx.user.branchId ?? 0),
        },
      );
      return res;
    }),

  previewConversion: reservationsWrite
    .input(z.object({
      reservationId: z.number().int().positive(),
      shiftId: z.number().int().positive().nullish(),
      payment: reservationPaymentLegSchema.nullish(),
      payments: z.array(reservationPaymentLegSchema).min(1).max(10).nullish(),
    }))
    .query(({ ctx, input }) => previewReservationConversion(input, {
      userId: ctx.user.id, branchId: Number(ctx.user.branchId ?? 0), role: ctx.user.role,
    })),

  // تحويل الحجز إلى فاتورة بيع (R-م٤): عبر createSale — يخصم المخزون ويحرّر المحجوز المنفَّذ.
  convert: reservationsWrite
    .input(
      z.object({
        reservationId: z.number().int().positive(),
        pricingConfirmation: z.object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/), total: nonNegMoneyString }),
        shiftId: z.number().int().positive().nullish(),
        payment: reservationPaymentLegSchema.nullish(),
        payments: z.array(reservationPaymentLegSchema).min(1).max(10).nullish(),
      }).superRefine((input, refinement) => {
        const legs = input.payments && input.payments.length > 0
          ? input.payments.map((leg, idx) => ({ leg, pathPrefix: ["payments", idx] as (string | number)[] }))
          : input.payment
            ? [{ leg: input.payment, pathPrefix: ["payment"] as (string | number)[] }]
            : [];
        for (const { leg, pathPrefix } of legs) {
          if (leg.method !== "CASH" && !leg.externalPaymentAttemptId) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...pathPrefix, "externalPaymentAttemptId"],
              message: "أكّد الدفع الخارجي قبل تحويل الحجز",
            });
          }
          if (leg.method !== "CASH" && !leg.externalPaymentDeviceId) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...pathPrefix, "externalPaymentDeviceId"],
              message: "جهاز محاولة الدفع مطلوب",
            });
          }
          if (
            leg.method === "CASH" &&
            (leg.externalPaymentAttemptId != null || leg.externalPaymentDeviceId != null)
          ) {
            refinement.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...pathPrefix, "externalPaymentAttemptId"],
              message: "الدفع النقدي لا يحمل محاولة دفع خارجية",
            });
          }
        }
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const res = await convertReservationToSale(input, {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: "reservation.convert",
        entityType: "reservation",
        entityId: input.reservationId,
        newValue: { invoiceId: res.invoiceId, invoiceNumber: res.invoiceNumber, total: res.total },
      });
      publishRealtimeEvent(
        REALTIME_EVENT_TYPES.HELD_ORDER_UPDATED,
        {
          heldOrderId: input.reservationId,
          branchId: Number(ctx.user.branchId ?? 0),
          action: "RESUMED",
          lockedByUserId: null,
        },
        {
          branchId: Number(ctx.user.branchId ?? 0),
        },
      );
      return res;
    }),
});
