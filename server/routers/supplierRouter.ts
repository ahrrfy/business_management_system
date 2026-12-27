import { z } from "zod";
import { isSafeAttachmentUrl } from "@shared/attachmentUrl";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { isElevated, maskBankFields, maskSupplierSensitive } from "../lib/redact";
import { canCrossBranches, resolveActorBranchId } from "../lib/branchAuthority";
import { logAudit } from "../services/auditService";
import {
  activateSupplier,
  createSupplier,
  deactivateSupplier,
  deleteSupplier,
  findSimilarSuppliers,
  getSupplier,
  listSuppliers,
  updateSupplier,
} from "../services/supplierService";
import { canSeeCostForUser, managerProcedure, protectedProcedure, router, suppliersManagerProcedure, suppliersReadProcedure } from "../trpc";
import { getSupplierSummary } from "../services/supplierOperationsService";
import { withTx } from "../services/tx";
import {
  autoSettleAllSuppliersTx,
  autoSettleSupplierAccountTx,
} from "../services/reconciliation/autoSettlementService";
import {
  alignSupplierUsdBalance,
  filterAnomaliesForRole,
  reclassifySupplierReceipt,
  scanAccountAnomalies,
} from "../services/accounting/accountAnomalyService";

/**
 * الموردون — شريحة كاملة.
 * v3-add-screens: phone2/phone3 + supplierCategory + leadTimeDays + minOrderAmount + rating + iban + bankName.
 * البريد محتفظ به للتوافق فقط (لا يُعرض في النموذج). الواجهة لا ترسله ⇒ يبقى ما هو مخزّن.
 */
export const supplierRouter = router({
  /** ملخص مالي تشغيلي لكل النتائج المطابقة — محصور بالمدير لأن الأرصدة حساسة. */
  summary: managerProcedure
    .input(
      z.object({
        q: z.string().max(200).optional(),
        includeInactive: z.boolean().default(false),
        kind: z.enum(["REGULAR", "CONSIGNOR"]).optional(),
        branchId: z.number().int().positive().optional(),
      }).optional(),
    )
    .query(({ input, ctx }) => {
      const crossBranch = canCrossBranches(ctx.user);
      const branchId = crossBranch
        ? input?.branchId
        : resolveActorBranchId(ctx, input?.branchId);
      return getSupplierSummary({ ...(input ?? {}), branchId });
    }),

  /** قائمة بسيطة سريعة — لشاشة المشتريات والقوائم (مدير/أدمن فقط). */
  list: suppliersReadProcedure.query(async ({ ctx }) => {
    const canSeeFinancials = canSeeCostForUser(ctx.user);
    const { rows } = await listSuppliers({ includeInactive: false, limit: 500, skipTotal: true });
    return rows.map((r) => maskSupplierSensitive(r, ctx.user.role, { canSeeFinancials }));
  }),

  search: suppliersReadProcedure
    .input(
      z
        .object({
          q: z.string().optional(),
          includeInactive: z.boolean().default(false),
          // الفجوة ١٦: الحد الأعلى ٢٠٠٠ مطابقاً للخدمة (افتراضي ١٠٠).
          limit: z.number().int().positive().max(2000).default(100),
          offset: z.number().int().min(0).default(0),
          // بضاعة الأمانة: فلتر نوع الطرف (منتقي المودِعين + فلتر شاشة الموردين).
          kind: z.enum(["REGULAR", "CONSIGNOR"]).optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const canSeeFinancials = canSeeCostForUser(ctx.user);
      const res = await listSuppliers(input ?? {});
      return { ...res, rows: res.rows.map((r) => maskSupplierSensitive(r, ctx.user.role, { canSeeFinancials })) };
    }),

  get: suppliersReadProcedure
    .input(z.object({ supplierId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const canSeeFinancials = canSeeCostForUser(ctx.user);
      const row = await getSupplier(input.supplierId);
      return maskBankFields(maskSupplierSensitive(row, ctx.user.role, { canSeeFinancials }), ctx.user.role);
    }),

  /** dup-detect (٢٠/٧): مرشّحو تكرار محتمَل لشاشة الإضافة — تحذير حيّ قبل الحفظ (لا حجب).
   *  مرآة customers.findSimilar (أغلبية كلمات على searchNorm + لاحقة هاتف + شمول المعطَّلين).
   *  لا يُعيد أرصدة/حقولاً بنكية ⇒ لا يحتاج حجباً. */
  findSimilar: suppliersReadProcedure
    .input(
      z.object({
        name: z.string().max(255).optional(),
        phones: z.array(z.string().max(25)).max(4).optional(),
      })
    )
    .query(({ input }) => findSimilarSuppliers(input)),

  create: suppliersManagerProcedure
    .input(
      z.object({
        name: z.string().min(1).max(255),
        phone: z.string().max(20).nullish(),
        phone2: z.string().max(20).nullish(),
        phone3: z.string().max(20).nullish(),
        email: z.string().max(320).nullish(),
        whatsapp: z.string().max(20).nullish(),
        address: z.string().nullish(),
        city: z.string().max(100).nullish(),
        taxId: z.string().max(50).nullish(),
        productTypes: z.string().nullish(),
        paymentTerms: z.string().max(100).nullish(),
        supplierCategory: z.string().max(40).nullish(),
        leadTimeDays: z.number().int().min(0).max(365).nullish(),
        minOrderAmount: z.string().nullish(),
        rating: z.number().int().min(0).max(5).nullish(),
        iban: z.string().max(64).nullish(),
        bankName: z.string().max(120).nullish(),
        notes: z.string().nullish(),
        // بضاعة الأمانة (٢٠/٧): نوع الطرف + حقول اتفاقية المودِع.
        supplierKind: z.enum(["REGULAR", "CONSIGNOR"]).optional(),
        settlementCycle: z.string().max(20).nullish(),
        abandonedAfterMonths: z.number().int().min(1).max(120).nullish(),
        autoSettleThreshold: z.string().max(20).nullish(),
        agreementNotes: z.string().nullish(),
        agreementAttachmentUrl: z.string().max(3_000_000).nullish().refine(
          (v) => isSafeAttachmentUrl(v, { allowPdf: true }),
          "رابط مرفق الاتفاقية غير آمن أو بصيغة غير مدعومة.",
        ),
        // رصيد افتتاحي اختياري + اتجاه الدين (المورّد: موجب افتراضاً = «علينا له»).
        openingBalance: z.string().nullish(),
        openingBalanceDirection: z.enum(["OWED_TO_US", "OWED_BY_US"]).optional(),
        // مفتاح idempotency من النموذج (UUID لكل فتح) — إعادة الإرسال تعيد نفس المورّد (هجرة 0090).
        clientRequestId: z.string().min(8).max(64).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // سياسة المالك (٢٥/٧): مَن يملك صلاحية إدارة الموردين (suppliersManagerProcedure — مدير/مخزن/
      // مشتريات + أي منح صريح) يُسجّل الرصيد الافتتاحي لحظة الإضافة. كان AUTHZ-3 القديم يُجرّده صامتاً
      // (null ⇒ لا قيد OPENING) لغير الأدمن/المدير ⇒ **خسارة مالية صامتة**: المورّد يُنشأ برصيدٍ صفر بلا
      // أثر، فلا يظهر في قائمة الموردين ولا كشف الحساب ولا أعمار الذمم — بلا أي رسالة للمُدخِل. الحماية
      // الحقيقية تبقى قائمة: قيد OPENING مُدقَّق باسم الفاعل (logAudit)، وصرف أيّ دفعة للمورّد محكومٌ
      // باعتمادٍ ثانٍ (SOD على سندات الصرف) فلا يُسرَّب نقدٌ برصيدٍ افتتاحيٍّ مُدخَل.
      const r = await createSupplier(input, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1 });
      // إعادة تشغيل idempotent = لا كتابة جديدة ⇒ لا نكرّر سجلّ التدقيق (نمط customerRouter).
      if (!r.idempotentReplay) {
        await logAudit(ctx, { action: "supplier.create", entityType: "supplier", entityId: r.supplierId, newValue: { name: input.name, openingBalanceSet: !!input.openingBalance } });
      }
      return r;
    }),

  update: suppliersManagerProcedure
    .input(
      z.object({
        supplierId: z.number().int().positive(),
        name: z.string().min(1).max(255).optional(),
        phone: z.string().max(20).nullish(),
        phone2: z.string().max(20).nullish(),
        phone3: z.string().max(20).nullish(),
        email: z.string().max(320).nullish(),
        whatsapp: z.string().max(20).nullish(),
        address: z.string().nullish(),
        city: z.string().max(100).nullish(),
        taxId: z.string().max(50).nullish(),
        productTypes: z.string().nullish(),
        paymentTerms: z.string().max(100).nullish(),
        supplierCategory: z.string().max(40).nullish(),
        leadTimeDays: z.number().int().min(0).max(365).nullish(),
        minOrderAmount: z.string().nullish(),
        rating: z.number().int().min(0).max(5).nullish(),
        iban: z.string().max(64).nullish(),
        bankName: z.string().max(120).nullish(),
        notes: z.string().nullish(),
        supplierKind: z.enum(["REGULAR", "CONSIGNOR"]).optional(),
        settlementCycle: z.string().max(20).nullish(),
        abandonedAfterMonths: z.number().int().min(1).max(120).nullish(),
        autoSettleThreshold: z.string().max(20).nullish(),
        agreementNotes: z.string().nullish(),
        agreementAttachmentUrl: z.string().max(3_000_000).nullish().refine(
          (v) => isSafeAttachmentUrl(v, { allowPdf: true }),
          "رابط مرفق الاتفاقية غير آمن أو بصيغة غير مدعومة.",
        ),
        // تصحيح الرصيد الافتتاحي (إدخال أوّليّ خاطئ) — حقلٌ ماليّ للأدمن/المدير وحدهما (يُجرَّد أدناه).
        openingBalance: z.string().nullish(),
        openingBalanceDirection: z.enum(["OWED_TO_US", "OWED_BY_US"]).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const before = await getSupplier(input.supplierId);
      // تعديل رصيدٍ افتتاحيٍّ قائم أخطر من ضبطه ابتداءً (يُزيح الرصيد الجاري) ⇒ للأدمن/المدير وحدهما.
      // غير المرتفعين يعدّلون بقية الحقول بلا مسّ الرصيد (openingBalance=undefined ⇒ يتخطّاه updateSupplier).
      const canEditFinancials =
        canSeeCostForUser(ctx.user) &&
        (ctx.user.role === "admin" || ctx.user.role === "manager" || Boolean((ctx.user as { isOwner?: boolean }).isOwner));
      const safeInput = canEditFinancials
        ? input
        : {
            ...input,
            openingBalance: undefined,
            openingBalanceDirection: undefined,
            iban: undefined,
            bankName: undefined,
          };
      const res = await updateSupplier(safeInput, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1 });
      await logAudit(ctx, {
        action: "supplier.update",
        entityType: "supplier",
        entityId: input.supplierId,
        oldValue: before ? {
          name: before.name, phone: before.phone, phone2: before.phone2, phone3: before.phone3,
          email: before.email, whatsapp: before.whatsapp, address: before.address, city: before.city,
          taxId: before.taxId, productTypes: before.productTypes, paymentTerms: before.paymentTerms,
          supplierCategory: before.supplierCategory, leadTimeDays: before.leadTimeDays,
          minOrderAmount: before.minOrderAmount, rating: before.rating,
          iban: canEditFinancials ? before.iban : null,
          bankName: canEditFinancials ? before.bankName : null,
          notes: before.notes,
        } : null,
        newValue: safeInput,
      });
      return res;
    }),

  deactivate: suppliersManagerProcedure
    .input(z.object({ supplierId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await deactivateSupplier(input.supplierId, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1 });
      await logAudit(ctx, { action: "supplier.deactivate", entityType: "supplier", entityId: input.supplierId });
      return res;
    }),

  activate: suppliersManagerProcedure
    .input(z.object({ supplierId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await activateSupplier(input.supplierId, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1 });
      await logAudit(ctx, { action: "supplier.activate", entityType: "supplier", entityId: input.supplierId });
      return res;
    }),

  /** حذف نهائيّ لمورّدٍ بلا نشاط — تنظيفُ أخطاء الإدخال الأوّليّ فقط. للأدمن/المدير (عمليةٌ لا رجعة
   *  فيها). الحارس البنيويّ في deleteSupplier يرفض أيّ مورّدٍ له حركة (يوجّه للتعطيل بدلاً منه). */
  delete: managerProcedure
    .input(z.object({ supplierId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const before = await getSupplier(input.supplierId);
      const res = await deleteSupplier(input.supplierId, { userId: ctx.user.id, branchId: ctx.user.branchId ?? 1 });
      await logAudit(ctx, {
        action: "supplier.delete",
        entityType: "supplier",
        entityId: input.supplierId,
        oldValue: before ? { name: before.name, currentBalance: before.currentBalance, openingBalance: before.openingBalance } : null,
      });
      return res;
    }),

  /** تسوية أوامر شراء مورد تلقائياً بنظام FIFO مع أي رصيد دائن أو سداد غير مخصص. */
  autoSettle: suppliersManagerProcedure
    .input(z.object({ supplierId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const crossBranch = canCrossBranches(ctx.user);
      if (ctx.user.role === "warehouse") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تملك صلاحية تسوية حسابات الموردين",
            why: "تسوية حساب المورد محصورة بالأدوار المالية المخولة ضمن الفرع المخصص",
            doThis: "تواصل مع مدير الفرع أو المحاسب لإجراء التسوية",
          }),
        });
      }
      const scopedBranchId = crossBranch
        ? undefined
        : resolveActorBranchId(ctx);
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      const res = await withTx((tx) =>
        autoSettleSupplierAccountTx(tx, input.supplierId, actor, { branchId: scopedBranchId }),
      );
      await logAudit(ctx, {
        action: "supplier.autoSettle",
        entityType: "supplier",
        entityId: input.supplierId,
        newValue: { branchId: scopedBranchId ?? null, settledOrdersCount: res.settledOrdersCount, totalSettledAmount: res.totalSettledAmount },
      });
      return res;
    }),

  /** تسوية شاملة لكافة أوامر شراء الموردين تلقائياً (رصيد صفري أو سدادات غير مخصصة). */
  autoSettleAll: suppliersManagerProcedure
    .input(z.object({ limit: z.number().int().positive().max(500).default(100) }).optional())
    .mutation(async ({ input, ctx }) => {
      if (!canCrossBranches(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تملك صلاحية التسوية الشاملة لجميع الموردين",
            why: "التسوية الشاملة تمس ذمم كل الفروع وهي محصورة بمدير النظام أو المالك",
            doThis: "نفذ تسوية المورد الفردية ضمن فرعك أو اطلب التنفيذ من مدير النظام",
          }),
        });
      }
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      const res = await withTx((tx) => autoSettleAllSuppliersTx(tx, actor, input?.limit ?? 100));
      await logAudit(ctx, {
        action: "supplier.autoSettleAll",
        entityType: "supplier",
        newValue: res,
      });
      return res;
    }),

  /** مسح الحالات المحاسبية الشاذة على حسابات الموردين وأوامر الشراء وسندات القبض (مقيد بصلاحية الطرف والبيانات المالية). */
  anomalies: suppliersReadProcedure
    .input(
      z
        .object({
          supplierId: z.number().int().positive().optional(),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const elevated = isElevated(ctx.user.role);
      if (!elevated && input?.supplierId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "المسح الشامل للشذوذ المالي مقتصر على الإدارة",
            why: "عرض نتائج الفحص المحاسبي العام يتضمن أرصدة وتنبيهات مالية حساسة",
            doThis: "حدّد مورداً بعينه أو اطلب المراجعة من مدير النظام",
          }),
        });
      }
      const branchId = canCrossBranches(ctx.user)
        ? input?.branchId
        : resolveActorBranchId(ctx, input?.branchId);
      const res = await scanAccountAnomalies({
        partyType: "SUPPLIER",
        supplierId: input?.supplierId,
        branchId,
      });
      return filterAnomaliesForRole(res, ctx.user.role);
    }),

  /** مواءمة عداد الدولار للمورد ليطابق مجموع التزامات الدولار المفتوحة فعلاً (تنفذ بسلطة المالك الموثق). */
  alignUsdBalance: suppliersManagerProcedure
    .input(
      z.object({
        supplierId: z.number().int().positive(),
        note: z.string().trim().max(500).optional(),
        clientRequestId: z.string().min(1).max(80).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      return alignSupplierUsdBalance(input, actor);
    }),

  /** إعادة تصنيف سند قبض مورد غير مصنف (اعتماد التزام دائن أو عكسه بسند مقابل). */
  reclassifyReceipt: suppliersManagerProcedure
    .input(
      z.object({
        receiptId: z.number().int().positive(),
        action: z.enum(["CONFIRM_CREDIT_OBLIGATION", "REVERSE_RECEIPT"]),
        reason: z.string().trim().max(500).optional(),
        clientRequestId: z.string().min(1).max(80).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      return reclassifySupplierReceipt(input, actor);
    }),
});
