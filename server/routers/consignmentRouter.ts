import { TRPCError } from "@trpc/server";
import { assertSafeAttachmentUrl } from "@shared/attachmentUrl";
import { appErrorMessage } from "@shared/errors";
import { z } from "zod";
import { isDupEntry } from "@shared/errorMap.ar";
import { canCrossBranches } from "../lib/branchAuthority";
import { positiveMoneyString, positiveQtyString } from "../lib/schemas";
import { logAudit } from "../services/auditService";
import {
  consignmentBalancesReport,
  consignmentMarginsReport,
  consignmentSettlementStatement,
  createConsignmentNote,
  getConsignmentNote,
  listConsignmentNotes,
  listConsignorProducts,
  voidConsignmentNote,
} from "../services/consignment/noteService";
import { createVoucher } from "../services/voucher/create";
import { canSeeCostForUser, consignmentReadProcedure, consignmentWriteProcedure, reportViewerProcedure, router, treasuryManagerProcedure } from "../trpc";

/**
 * بضاعة الأمانة — ش٢: سندات الإيداع/السحب/الاستبدال. راجع docs/consignment-design-2026-07-20.md.
 * السند = حركات مخزون بصفر أثر ماليّ. الفرع مقصور (requireOwnBranch عبر البوّابة).
 */
const lineSchema = z.object({
  lineDirection: z.enum(["IN", "OUT"]),
  variantId: z.number().int().positive(),
  productUnitId: z.number().int().positive(),
  quantity: positiveQtyString,
  notes: z.string().nullish(),
});

export const consignmentRouter = router({
  list: consignmentReadProcedure
    .input(
      z.object({
        consignorId: z.number().int().positive().optional(),
        noteType: z.enum(["DEPOSIT", "WITHDRAW", "EXCHANGE"]).optional(),
        branchId: z.number().int().positive().optional(),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        q: z.string().max(50).optional(),
        limit: z.number().int().positive().max(500).default(50),
        offset: z.number().int().min(0).default(0),
      }).optional(),
    )
    // عزل الفرع (تدقيق ٢٥/٧ + عزل مدير الفرع ١٢/٨): غير العابر يرى سندات فرعه فقط — يُحسَب من ctx.user
    // مباشرةً. المالك/الأدمن وحدهما يعبُران الفروع (يحترمان branchId المُرسَل)؛ مدير الفرع صار مقيَّداً بفرعه.
    .query(({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user); // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر عرض سندات بضاعة الأمانة",
            why: "حسابك غير مرتبط بفرع مُسنَد ولا يملك صلاحية عبور الفروع",
            doThis: "اطلب من الإدارة إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      const branchId = elevated ? input?.branchId : Number(ctx.user.branchId);
      return listConsignmentNotes({ ...(input ?? {}), branchId });
    }),

  get: consignmentReadProcedure
    .input(z.object({ noteId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const note = await getConsignmentNote(input.noteId);
      // عزل الفرع (IDOR، تدقيق ٢٥/٧): غير المرتفع لا يرى سند فرعٍ آخر — NOT_FOUND كي لا نكشف وجوده.
      const elevated = canCrossBranches(ctx.user); // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط
      if (note && !elevated && Number(note.branchId) !== Number(ctx.user.branchId)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "السند غير موجود" });
      }
      if (!note || canSeeCostForUser(ctx.user)) return note;
      return {
        ...note,
        lines: note.lines.map((l) => ({
          ...l,
          unitShareSnapshot: null as unknown as typeof l.unitShareSnapshot,
        })),
      };
    }),

  consignorProducts: consignmentReadProcedure
    .input(z.object({ consignorId: z.number().int().positive(), branchId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      // عزل الفرع (تدقيق ٣/٨): غير المرتفع يستعلم بفرعه فقط — مطابقةً لـlist/get (كان branchId مُتجاهَلاً).
      const elevated = canCrossBranches(ctx.user); // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط
      if (!elevated && Number(input.branchId) !== Number(ctx.user.branchId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا يمكن قراءة بيانات فرع آخر" });
      }
      const rows = await listConsignorProducts(input.consignorId, input.branchId);
      // حجب حصة المودِع (= التكلفة، §٥، تدقيق ٣/٨): warehouse/purchasing/auditor يمرّون بوّابة
      // consignments READ لكنهم ليسوا canSeeCost — shared/permissions:173 ينصّ صراحةً أن warehouse
      // «لا يرى الحصة». كان الإندبوينت يعيدها بلا حجب (يناقض تحصين list/get). العميل لا يستهلك share.
      if (!canSeeCostForUser(ctx.user)) return rows.map((r) => ({ ...r, share: null as string | null }));
      return rows;
    }),

  // تقرير أرصدة بضاعة الأمانة — خلف بوّابة التقارير الحمراء (قيمة بالتكلفة/الحصة). §١١.
  balancesReport: reportViewerProcedure
    .input(z.object({ branchId: z.number().int().positive().optional() }).optional())
    .query(({ input, ctx }) => {
      const canCross = ctx.canCrossBranches ?? canCrossBranches(ctx.user);
      const branchId = canCross
        ? input?.branchId
        : (ctx.scopedBranchId ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : undefined));
      if (!canCross && branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا فرع مُسنَد لهذا المستخدم",
            why: "حسابك غير مرتبط بفرع محدّد ولا يملك صلاحية استعراض كافة الفروع",
            doThis: "اطلب من مدير النظام إسناد حسابك إلى الفرع الصحيح من شاشة المستخدمين",
          }),
        });
      }
      return consignmentBalancesReport(branchId);
    }),

  // تقرير هوامش الأمانة — ربح المكتبة المُحقَّق من بيع بضاعة كل مودِع خلال فترة (قراءة فقط، بوّابة التقارير).
  marginsReport: reportViewerProcedure
    .input(z.object({
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "التاريخ بصيغة YYYY-MM-DD"),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "التاريخ بصيغة YYYY-MM-DD"),
      branchId: z.number().int().positive().optional(),
    }))
    .query(({ input, ctx }) => {
      const canCross = ctx.canCrossBranches ?? canCrossBranches(ctx.user);
      const branchId = canCross
        ? input.branchId
        : (ctx.scopedBranchId ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : undefined));
      if (!canCross && branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا فرع مُسنَد لهذا المستخدم",
            why: "حسابك غير مرتبط بفرع محدّد ولا يملك صلاحية استعراض كافة الفروع",
            doThis: "اطلب من مدير النظام إسناد حسابك إلى الفرع الصحيح من شاشة المستخدمين",
          }),
        });
      }
      return consignmentMarginsReport({ ...input, branchId });
    }),

  // كشف تسوية مودِع — تفصيل نشاط الفترة (بيع/حصة/هامش + المتبقّي) للمعاينة/الطباعة (قراءة فقط، بوّابة التقارير).
  settlementStatement: reportViewerProcedure
    .input(z.object({
      consignorId: z.number().int().positive(),
      startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "التاريخ بصيغة YYYY-MM-DD"),
      endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "التاريخ بصيغة YYYY-MM-DD"),
      branchId: z.number().int().positive().optional(),
    }))
    .query(({ input, ctx }) => {
      const canCross = ctx.canCrossBranches ?? canCrossBranches(ctx.user);
      const branchId = canCross
        ? input.branchId
        : (ctx.scopedBranchId ?? (ctx.user.branchId != null ? Number(ctx.user.branchId) : undefined));
      if (!canCross && branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا فرع مُسنَد لهذا المستخدم",
            why: "حسابك غير مرتبط بفرع محدّد ولا يملك صلاحية استعراض كافة الفروع",
            doThis: "اطلب من مدير النظام إسناد حسابك إلى الفرع الصحيح من شاشة المستخدمين",
          }),
        });
      }
      return consignmentSettlementStatement({ ...input, branchId });
    }),

  // بضاعة الأمانة (ش٥): تسوية مودِع = سند صرف على مستحقّه. مديريّ (treasury) ويُنشأ PENDING **دائماً**
  // (حارس createVoucher لمودِع أمانة) + سقف ≤ المستحق يُعاد فحصه عند الاعتماد. الفصل محفوظ (اعتماد مدير آخر).
  createSettlement: treasuryManagerProcedure
    .input(z.object({
      consignorId: z.number().int().positive(),
      amount: positiveMoneyString,
      // «صك» محذوف: قرار المالك «لا تعامل بالصكوك». حارس `voucher/create.ts` مشروطٌ بسندات
      // **القبض** وحدها، وهذا الزود يستدعي `createVoucher` بـPAYMENT ⇒ كان سند صرفٍ بالصك
      // يُنشأ فعلاً عبر tRPC مباشرةً، بينما راوتر السندات العام يمنعه (`creatableMethod`).
      paymentMethod: z.enum(["CASH", "CARD", "TRANSFER"]).default("CASH"),
      referenceNumber: z.string().max(120).nullish(),
      cardLastFour: z.string().regex(/^\d{4}$/, "أدخل آخر أربعة أرقام من البطاقة").nullish(),
      branchId: z.number().int().positive(),
      clientRequestId: z.string().min(8).max(64),
      description: z.string().max(500).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إنشاء تسوية بضاعة الأمانة",
            why: "حسابك غير مرتبط بفرع مُسنَد ولا يملك صلاحية عبور الفروع",
            doThis: "اطلب من الإدارة إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      const branchId = elevated ? input.branchId : Number(ctx.user.branchId);
      const res = await createVoucher({
        voucherType: "PAYMENT", branchId, amount: input.amount, paymentMethod: input.paymentMethod,
        referenceNumber: input.referenceNumber,
        cardLastFour: input.cardLastFour,
        partyType: "SUPPLIER", partyId: input.consignorId,
        clientRequestId: input.clientRequestId,
        description: input.description?.trim() || "تسوية بضاعة أمانة",
      }, { userId: ctx.user.id, branchId, role: ctx.user.role, isOwner: ctx.user.isOwner === true });
      await logAudit(ctx, { action: "consignment.settlementCreate", entityType: "receipt", entityId: res.receiptId, newValue: { consignorId: input.consignorId, amount: input.amount } });
      return res;
    }),

  create: consignmentWriteProcedure
    .input(
      z.object({
        noteType: z.enum(["DEPOSIT", "WITHDRAW", "EXCHANGE"]),
        consignorId: z.number().int().positive(),
        branchId: z.number().int().positive(),
        clientRequestId: z.string().min(8).max(64).optional(),
        notes: z.string().nullish(),
        attachmentUrl: z.string().nullish(),
        lines: z.array(lineSchema).min(1),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      assertSafeAttachmentUrl(input.attachmentUrl);
      const elevated = canCrossBranches(ctx.user);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تسجيل سند بضاعة الأمانة",
            why: "حسابك غير مرتبط بفرع مُسنَد ولا يملك صلاحية عبور الفروع",
            doThis: "اطلب من الإدارة إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      const branchId = elevated ? input.branchId : Number(ctx.user.branchId);
      // إعادة محاولة على تصادم رقم السند (uq_consign_note_number) — نمط idempotency البيع.
      const attempt = () =>
        createConsignmentNote({ ...input, branchId }, { userId: ctx.user.id, branchId });
      let res;
      try {
        res = await attempt();
      } catch (e) {
        if (isDupEntry(e)) res = await attempt();
        else throw e;
      }
      if (!res.idempotentReplay) {
        const action = input.noteType === "DEPOSIT" ? "consignment.deposit" : input.noteType === "WITHDRAW" ? "consignment.withdraw" : "consignment.swap";
        await logAudit(ctx, { action, entityType: "consignmentNote", entityId: res.noteId, newValue: { noteNumber: res.noteNumber, consignorId: input.consignorId, lines: input.lines.length } });
      }
      return res;
    }),

  voidNote: consignmentWriteProcedure
    .input(
      z.object({
        noteId: z.number().int().positive(),
        reason: z.string().trim().min(3, "اكتب سبب إلغاء السند").max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = canCrossBranches(ctx.user);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر إلغاء سند بضاعة الأمانة",
            why: "حسابك غير مرتبط بفرع مُسنَد لعزل إلغاء السندات بفرعك",
            doThis: "اطلب من الإدارة إسناد فرع لحسابك ثم أعد المحاولة",
          }),
        });
      }
      const scopedBranch = elevated ? null : Number(ctx.user.branchId);
      const res = await voidConsignmentNote(
        { noteId: input.noteId, reason: input.reason, branchId: scopedBranch },
        { userId: ctx.user.id, branchId: ctx.user.branchId ?? 0 },
      );
      await logAudit(ctx, {
        action: "consignment.void",
        entityType: "consignmentNote",
        entityId: res.noteId,
        newValue: { noteNumber: res.noteNumber, reason: input.reason, reversedLines: res.reversedLines },
      });
      return res;
    }),
});
