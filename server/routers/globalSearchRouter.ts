/**
 * router البحث الشامل — نقطة دخول واحدة (`globalSearch.search`) تُوزِّع
 * الاستعلام على كل وحدات النظام بعد تصنيف نمطه (باركود/مُعرّف/هاتف/نص).
 *
 * RBAC + عزل الفرع: يجريان داخل الخدمة (`globalSearchService.globalSearch`)
 * اعتماداً على `ctx.user.role` و`ctx.user.branchId` ⇒ الراوتر رقيق جداً.
 */

import { z } from "zod";
import { protectedProcedure, router } from "../trpc";
import {
  executeGlobalSearch,
  type SearchEntityType,
} from "../services/globalSearchService";

const ENTITY_TYPES = [
  "PRODUCT",
  "INVOICE",
  "QUOTATION",
  "ONLINE_ORDER",
  "DELIVERY_CONSIGNMENT",
  "PURCHASE_ORDER",
  "SUPPLIER_INVOICE",
  "VOUCHER",
  "WORK_ORDER",
  "CUSTOMER",
  "SUPPLIER",
  "EXPENSE",
  "EMPLOYEE",
  "USER",
] as const satisfies readonly SearchEntityType[];

export const globalSearchRouter = router({
  search: protectedProcedure
    .input(
      z.object({
        query: z.string().max(200),
        scopes: z.array(z.enum(ENTITY_TYPES)).optional(),
        perEntityLimit: z.number().int().min(1).max(20).default(6),
      }),
    )
    .query(({ input, ctx }) =>
      executeGlobalSearch({
        query: input.query,
        branchId: ctx.user.branchId ?? null,
        role: ctx.user.role,
        permissionsOverride: (ctx.user as any).permissionsOverride ?? null,
        operationUser: ctx.user,
        perEntityLimit: input.perEntityLimit,
        scopes: input.scopes,
      }),
    ),
});
