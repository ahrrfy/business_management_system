// راوتر «الصيرفة» (الصرّاف/التحويل) — managerProcedure (تأثير مالي مباشر على أرصدة الشركة).
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { z } from "zod";
import { logAudit } from "../services/auditService";
import {
  approveExchangeDeposit,
  buyUsdAtExchange,
  createExchangeHouse,
  depositToExchange,
  getExchangeHouse,
  listPendingExchangeDeposits,
  getExchangeStatement,
  listExchangeHouses,
  reconcileExchange,
  rejectPendingExchangeDeposit,
  reverseExchangeTransaction,
  sellUsdAtExchange,
  setExchangeActive,
  settleSupplierViaExchange,
  updateExchangeHouse,
  withdrawFromExchange,
} from "../services/exchangeHouseService";
import { canCrossBranches } from "../lib/branchAuthority";
import { requireAtomicPermission, router, treasuryManagerProcedure, treasuryManagerReadProcedure } from "../trpc";
import { isDupEntry } from "@shared/errorMap.ar";

const moneyStr = z.string().regex(/^\d+(\.\d{1,2})?$/, "مبلغ غير صالح (موجب، منزلتان كحدّ أقصى)");
const signedMoneyStr = z.string().regex(/^-?\d+(\.\d{1,2})?$/, "مبلغ غير صالح");
const rateStr = z.string().regex(/^\d+(\.\d{1,4})?$/, "سعر صرف غير صالح (موجب، ٤ منازل كحدّ أقصى)");
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");

/** يحلّ فرع العملية النقدية: العابر للفروع (admin/owner) يمرّر branchId أو فرعه المُسنَد؛ المقيّد بفرع يُلزم بفرعه حصراً دون افتراض فرع صامت. */
function resolveBranchId(ctx: any, inputBranchId?: number): number {
  if (canCrossBranches(ctx.user)) {
    const b =
      inputBranchId != null
        ? Number(inputBranchId)
        : ctx.user.branchId != null
          ? Number(ctx.user.branchId)
          : undefined;
    if (!b || b <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تحديد فرع عملية الصيرفة",
          why: "حسابك عابر للفروع ولم يُحدَّد فرع مستهدف لهذه الحركة",
          doThis: "اختر الفرع المطلوب من قائمة الفروع في نموذج الصيرفة ثم أعد الإرسال",
        }),
      });
    }
    return b;
  }
  if (ctx.user.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "لا فرع مُسنَد لهذا المستخدم",
        why: "حسابك غير مرتبط بفرع ولا يملك صلاحية عبور الفروع",
        doThis: "اطلب من المالك أو مدير النظام إسناد فرع لحسابك ثم أعد المحاولة",
      }),
    });
  }
  const assigned = Number(ctx.user.branchId);
  if (inputBranchId != null && Number(inputBranchId) !== assigned) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذّر تنفيذ حركة صيرفة لفرع آخر",
        why: `صلاحيتك محصورة بفرعك المُسنَد (#${assigned}) بينما الطلب موجّه للفرع (#${inputBranchId})`,
        doThis: "اختر فرعك الحالي أو اطلب من المالك تنفيذ الحركة عبر الفروع",
      }),
    });
  }
  return assigned;
}

function actorOf(ctx: any, branchId: number) {
  return {
    userId: ctx.user.id,
    branchId,
    role: ctx.user.role,
    isOwner: Boolean(ctx.user.isOwner),
  };
}

export const exchangeRouter = router({
  list: treasuryManagerReadProcedure
    .use(requireAtomicPermission("treasury.exchange.view"))
    .input(
      z
        .object({
          q: z.string().max(120).optional(),
          activeOnly: z.boolean().optional(),
          limit: z.number().int().min(1).max(200).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .optional(),
    )
    .query(async ({ input }) => listExchangeHouses(input ?? {})),

  create: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.create"))
    .input(
      z.object({
        name: z.string().min(1).max(255),
        phone: z.string().max(20).nullish(),
        phone2: z.string().max(20).nullish(),
        legacyCode: z.string().max(40).nullish(),
        notes: z.string().max(2000).nullish(),
        openingBalanceIqd: signedMoneyStr.nullish(),
        openingBalanceUsd: signedMoneyStr.nullish(),
        openingUsdRate: rateStr.nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = ctx.user.branchId == null ? 0 : Number(ctx.user.branchId);
      const res = await createExchangeHouse(input, actorOf(ctx, branchId));
      await logAudit(ctx, { action: "exchange.create", entityType: "exchangeHouse", entityId: res.id, newValue: { name: input.name } });
      return res;
    }),

  update: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.create"))
    .input(
      z.object({
        id: z.number().int().positive(),
        name: z.string().min(1).max(255).optional(),
        phone: z.string().max(20).nullish(),
        phone2: z.string().max(20).nullish(),
        legacyCode: z.string().max(40).nullish(),
        notes: z.string().max(2000).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await updateExchangeHouse(input, actorOf(ctx, 0));
      // AUDIT-DETAIL (تدقيق ٢/٧): كان سطر التدقيق فارغاً تماماً من القيم رغم تغيير name/phone/legacyCode.
      // نلتقط الحقول المُرسَلة للتعديل (الموجودة في الحمولة) فيصبح السطر كاشفاً لِما تغيّر فعلاً.
      await logAudit(ctx, {
        action: "exchange.update",
        entityType: "exchangeHouse",
        entityId: input.id,
        newValue: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.phone2 !== undefined ? { phone2: input.phone2 } : {}),
          ...(input.legacyCode !== undefined ? { legacyCode: input.legacyCode } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
        },
      });
      return res;
    }),

  setActive: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.create"))
    .input(z.object({ id: z.number().int().positive(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const res = await setExchangeActive(input.id, input.isActive, actorOf(ctx, 0));
      await logAudit(ctx, { action: "exchange.setActive", entityType: "exchangeHouse", entityId: input.id, newValue: { isActive: input.isActive } });
      return res;
    }),

  deposit: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.create"))
    .input(
      z.object({
        exchangeHouseId: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        amount: moneyStr,
        currency: z.enum(["IQD", "USD"]).default("IQD"),
        exchangeRate: rateStr.nullish(),
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().min(1).max(80),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = resolveBranchId(ctx, input.branchId);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await depositToExchange({ ...input, branchId }, actorOf(ctx, branchId));
          await logAudit(ctx, { action: "exchange.deposit", entityType: "exchangeTransaction", entityId: res.txnId, newValue: { exchangeHouseId: input.exchangeHouseId, amount: input.amount, currency: input.currency } });
          if (input.currency === "USD" && res.autoApproved) {
            await logAudit(ctx, {
              action: "exchange.approveDeposit",
              entityType: "exchangeTransaction",
              entityId: res.txnId,
              newValue: { txnNumber: res.txnNumber, status: "ACTIVE", autoApprovedByOwner: true },
            });
          }
          return res;
        } catch (e: any) {
          if (isDupEntry(e) && attempt < 2) continue;
          throw e;
        }
      }
      throw new TRPCError({ code: "CONFLICT", message: "تعذّر تسجيل الإيداع (تكرار)" });
    }),

  withdraw: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.create"))
    .input(
      z.object({
        exchangeHouseId: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        amount: moneyStr,
        currency: z.enum(["IQD", "USD"]).default("IQD"),
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().min(1).max(80),
        confirmNegative: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = resolveBranchId(ctx, input.branchId);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await withdrawFromExchange({ ...input, branchId }, actorOf(ctx, branchId));
          await logAudit(ctx, { action: "exchange.withdraw", entityType: "exchangeTransaction", entityId: res.txnId, newValue: { exchangeHouseId: input.exchangeHouseId, amount: input.amount, currency: input.currency } });
          return res;
        } catch (e: any) {
          if (isDupEntry(e) && attempt < 2) continue;
          throw e;
        }
      }
      throw new TRPCError({ code: "CONFLICT", message: "تعذّر تسجيل السحب (تكرار)" });
    }),

  buyUsd: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.exchange_rate"))
    .input(
      z.object({
        exchangeHouseId: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        usdAmount: moneyStr,
        exchangeRate: rateStr,
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().min(1).max(80),
        confirmNegative: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = resolveBranchId(ctx, input.branchId);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await buyUsdAtExchange({ ...input, branchId }, actorOf(ctx, branchId));
          await logAudit(ctx, { action: "exchange.buyUsd", entityType: "exchangeTransaction", entityId: res.txnId, newValue: { exchangeHouseId: input.exchangeHouseId, usdAmount: input.usdAmount, exchangeRate: input.exchangeRate } });
          return res;
        } catch (e: any) {
          if (isDupEntry(e) && attempt < 2) continue;
          throw e;
        }
      }
      throw new TRPCError({ code: "CONFLICT", message: "تعذّر تسجيل شراء الدولار (تكرار)" });
    }),

  settle: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.settle"))
    .input(
      z.object({
        exchangeHouseId: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        supplierId: z.number().int().positive(),
        purchaseOrderId: z.number().int().positive().optional(),
        allocationMode: z.literal("ACCOUNT").optional(),
        currency: z.enum(["USD", "IQD"]),
        walletAmount: moneyStr,
        settledIqd: moneyStr.optional(),
        settledUsd: moneyStr.optional(),
        commission: moneyStr.nullish(),
        exchangeRate: rateStr.nullish(),
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().min(1).max(80),
        confirmNegative: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = resolveBranchId(ctx, input.branchId);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await settleSupplierViaExchange({ ...input, branchId }, actorOf(ctx, branchId));
          await logAudit(ctx, {
            action: "exchange.settle",
            entityType: "exchangeTransaction",
            entityId: res.txnId,
            newValue: {
              exchangeHouseId: input.exchangeHouseId,
              supplierId: input.supplierId,
              purchaseOrderId: input.purchaseOrderId,
              settledUsd: input.settledUsd,
              settledIqd: input.settledIqd,
              currency: input.currency,
            },
          });
          return res;
        } catch (e: any) {
          if (isDupEntry(e) && attempt < 2) continue;
          throw e;
        }
      }
      throw new TRPCError({ code: "CONFLICT", message: "تعذّر تسجيل التسديد (تكرار)" });
    }),

  reverse: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.settle"))
    .input(z.object({ txnId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const branchId = ctx.user.branchId == null ? 0 : Number(ctx.user.branchId);
      const res = await reverseExchangeTransaction(input.txnId, actorOf(ctx, branchId));
      await logAudit(ctx, {
        action: "exchange.reverse",
        entityType: "exchangeTransaction",
        entityId: input.txnId,
        newValue: { txnNumber: res.txnNumber },
      });
      return res;
    }),

  // اعتماد ثانٍ (SOD، تدقيق ٢٥/٧) لإيداع الدولار المباشر المعلّق: طابور المعلّقات + الاعتماد.
  pendingDeposits: treasuryManagerReadProcedure
    .use(requireAtomicPermission("treasury.exchange.view"))
    .input(z.object({ exchangeHouseId: z.number().int().positive().optional() }).optional())
    .query(async ({ input, ctx }) => {
      const centralUnassigned =
        canCrossBranches(ctx.user) ||
        (ctx.user.role === "accountant" && ctx.user.branchId == null);
      if (!centralUnassigned && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مسند لهذا المستخدم" });
      }
      const restrictBranchId = centralUnassigned && ctx.user.branchId == null ? null : (canCrossBranches(ctx.user) ? null : Number(ctx.user.branchId));
      return listPendingExchangeDeposits(input?.exchangeHouseId, restrictBranchId);
    }),

  approveDeposit: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.settle"))
    .input(z.object({ txnId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const centralUnassigned =
        canCrossBranches(ctx.user) ||
        (ctx.user.role === "accountant" && ctx.user.branchId == null);
      if (!centralUnassigned && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مسند لهذا المستخدم" });
      }
      const branchId = ctx.user.branchId == null ? 0 : Number(ctx.user.branchId);
      const res = await approveExchangeDeposit(input.txnId, actorOf(ctx, branchId));
      await logAudit(ctx, {
        action: "exchange.approveDeposit",
        entityType: "exchangeTransaction",
        entityId: input.txnId,
        newValue: { txnNumber: res.txnNumber, status: res.status },
      });
      return res;
    }),

  rejectPendingDeposit: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.settle"))
    .input(
      z.object({
        txnId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const centralUnassigned =
        canCrossBranches(ctx.user) ||
        (ctx.user.role === "accountant" && ctx.user.branchId == null);
      if (!centralUnassigned && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إلغاء إيداع الصيرفة المعلّق",
            why: "حسابك غير مرتبط بفرع ولا يحمل صلاحية مركزية لعبور الفروع.",
            doThis: "اطلب من المالك ربط حسابك بالفرع المناسب أو تنفيذ الإلغاء.",
          }),
        });
      }
      const branchId = ctx.user.branchId == null ? 0 : Number(ctx.user.branchId);
      const res = await rejectPendingExchangeDeposit(input, {
        ...actorOf(ctx, branchId),
        isOwner: Boolean(ctx.user.isOwner),
      });
      await logAudit(ctx, {
        action: "exchange.rejectPendingDeposit",
        entityType: "exchangeTransaction",
        entityId: input.txnId,
        newValue: {
          txnNumber: res.txnNumber,
          currency: res.currency,
          rejectedReceiptId: res.rejectedReceiptId,
          reason: input.reason,
        },
      });
      return res;
    }),

  sellUsd: treasuryManagerProcedure
    .use(requireAtomicPermission("treasury.exchange.create"))
    .input(
      z.object({
        exchangeHouseId: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        usdAmount: moneyStr,
        exchangeRate: rateStr,
        notes: z.string().max(500).nullish(),
        clientRequestId: z.string().min(1).max(80),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = resolveBranchId(ctx, input.branchId);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await sellUsdAtExchange({ ...input, branchId }, actorOf(ctx, branchId));
          await logAudit(ctx, {
            action: "exchange.sellUsd",
            entityType: "exchangeTransaction",
            entityId: res.txnId,
            newValue: {
              exchangeHouseId: input.exchangeHouseId,
              usdAmount: input.usdAmount,
              exchangeRate: input.exchangeRate,
              iqdProceeds: res.iqdProceeds,
              fxDiff: res.fxDiff,
            },
          });
          return res;
        } catch (e: any) {
          if (isDupEntry(e) && attempt < 2) continue;
          throw e;
        }
      }
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر تسجيل بيع الدولار بسبب تكرار الطلب",
          why: "حدث تضارب متزامن على رقم حركة الصيرفة أو مفتاح الطلب أثناء التسجيل",
          doThis: "حدّث كشف الصيرفة للتأكد من عدم تسجيل الحركة ثم أعد المحاولة",
        }),
      });
    }),

  statement: treasuryManagerReadProcedure
    .use(requireAtomicPermission("treasury.exchange.statement"))
    .input(
      z.object({
        exchangeHouseId: z.number().int().positive(),
        from: ymd.optional(),
        to: ymd.optional(),
        branchId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(2000).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const canCross = canCrossBranches(ctx.user);
      const effectiveBranchId = canCross
        ? (input.branchId ?? null)
        : ctx.user.branchId != null
          ? Number(ctx.user.branchId)
          : null;
      if (!canCross && input.branchId != null && effectiveBranchId != null && input.branchId !== effectiveBranchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يمكن عرض كشف صيرفة لفرع آخر",
            why: `صلاحيتك محصورة بفرعك المُسنَد (#${effectiveBranchId}) بينما الكشف المطلوب يخص الفرع (#${input.branchId})`,
            doThis: "اعرض كشف فرعك الحالي أو اطلب من المالك مراجعة كشوفات الفروع الأخرى",
          }),
        });
      }
      return getExchangeStatement({ ...input, branchId: effectiveBranchId });
    }),

  reconcile: treasuryManagerReadProcedure
    .use(requireAtomicPermission("treasury.exchange.settle"))
    .input(
      z.object({
        exchangeHouseId: z.number().int().positive(),
        statedBalanceIqd: signedMoneyStr,
        statedBalanceUsd: signedMoneyStr,
        asOfDate: ymd.optional(),
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const canCross = canCrossBranches(ctx.user);
      if (!canCross && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا فرع مُسنَد لهذا المستخدم",
            why: "مطابقة أرصدة الصيرفة لغير الإدارة العامة تتطلب فرعاً تشغيلياً مسنداً",
            doThis: "اطلب من مدير النظام إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      const effectiveBranchId = canCross
        ? (input.branchId ?? null)
        : Number(ctx.user.branchId);
      if (!canCross && input.branchId != null && input.branchId !== effectiveBranchId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا يمكن مطابقة صيرفة لفرع آخر",
            why: `صلاحيتك محصورة بفرعك المُسنَد (#${effectiveBranchId}) بينما المطابقة المطلوبة تخص الفرع (#${input.branchId})`,
            doThis: "نفذ المطابقة لفرعك الحالي أو اطلب من المالك مراجعة الفروع الأخرى",
          }),
        });
      }
      return reconcileExchange({ ...input, branchId: effectiveBranchId });
    }),
});
