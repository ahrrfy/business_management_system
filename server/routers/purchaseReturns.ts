import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  getPurchaseReturn,
  listPurchaseReturns,
} from "../services/purchaseReturnsService";
import { canSeeCostForUser, purchasesManagerProcedure, router } from "../trpc";

// تاريخ فلترة YYYY-MM-DD (فلتر الفترة الخادمي على entryDate).
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");

/**
 * مرتجع المشتريات (قراءة السجل والتفاصيل؛ الإنشاء يتم حصرا عبر حوكمة مرتجعات الشراء).
 */
export const purchaseReturnsRouter = router({
  list: purchasesManagerProcedure
    .input(
      z
        .object({
          supplierId: z.number().int().positive().optional(),
          branchId: z.number().int().positive().optional(),
          from: ymd.optional(),
          to: ymd.optional(),
          q: z.string().trim().min(1).optional(),
          limit: z.number().int().positive().max(200).optional(),
          offset: z.number().int().nonnegative().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      // عزل الفرع (تدقيق ١٧/٧): غير الأدمن بلا فرع مُسنَد كان يمرّر undefined ⇒ كل الفروع تُعرَض.
      // نرفض صراحةً مطابقةً لمرآة returnRouter.list (مرتجع البيع).
      let branchId: number | undefined;
      if (ctx.user.role === "admin") {
        branchId = input?.branchId;
      } else if (ctx.user.branchId != null) {
        branchId = Number(ctx.user.branchId);
      } else {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }
      const res = await listPurchaseReturns({ ...(input ?? {}), branchId });
      if (canSeeCostForUser(ctx.user)) return res;
      return {
        ...res,
        rows: res.rows.map((r) => ({
          ...r,
          amount: null as unknown as string,
          cashRefundAmount: null,
          creditOffsetAmount: null,
        })),
      };
    }),

  get: purchasesManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const branchId = ctx.user.role === "admin" ? undefined : Number(ctx.user.branchId);
      if (ctx.user.role !== "admin" && !branchId) throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      const res = await getPurchaseReturn(input.id, branchId);
      if (canSeeCostForUser(ctx.user)) return res;
      return {
        ...res,
        netAmount: null as unknown as string,
        taxAmount: null as unknown as string,
        totalAmount: null as unknown as string,
        cashRefundAmount: null as unknown as string,
        creditOffsetAmount: null as unknown as string,
        items: res.items.map((item) => ({
          ...item,
          unitPrice: null as unknown as string,
          lineTotal: null as unknown as string,
        })),
      };
    }),
});
