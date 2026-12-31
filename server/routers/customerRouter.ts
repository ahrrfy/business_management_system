import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import {
  activateCustomer,
  createCustomer,
  deactivateCustomer,
  deleteCustomer,
  findSimilarCustomers,
  getCustomer,
  getCustomer360Dossier,
  listCustomers,
  resolveReceptionCustomerByPhone,
  smartSearchCustomers,
  updateCustomer,
} from "../services/customerService";
import {
  issueCustomerInstantGift,
  listCustomerFeedback,
  markGoogleReviewInviteSent,
  recordCustomerFeedback,
  updateCustomerFeedbackStatus,
} from "../services/customerFeedbackService";
import {
  listContractPricesForCustomer,
  listContractPricesForCustomerPage,
  removeContractPrice,
  setContractPriceActive,
  upsertContractPrice,
} from "../services/contractPriceService";
import { noteIdempotentAuditReplay } from "../services/ambientAuditContext";
import { logAudit } from "../services/auditService";
import { customerBarcodeSet } from "../services/barcodeService";
import { hasModuleAccess, type PermissionMap } from "@shared/permissions";
import { hasOperationPolicy, summarizeOperationModules } from "@shared/operationPermissions";
import { maskCustomerSensitive, isElevated } from "../lib/redact";
import { canCrossBranches, resolveActorBranchId } from "../lib/branchAuthority";
import { positiveMoneyString } from "../lib/schemas";
import {
  customersCashierProcedure,
  customersManagerProcedure,
  customersReadProcedure,
  customersReceptionCreateProcedure,
  managerProcedure,
  router,
  userHasCrmWriteAccess,
} from "../trpc";
import { getCustomerOperations } from "../services/customerOperationsService";
import { withTx } from "../services/tx";
import {
  autoSettleAllAccountsTx,
  autoSettleCustomerAccountTx,
} from "../services/reconciliation/autoSettlementService";
import {
  filterAnomaliesForRole,
  reconcileCustomerCrossBranch,
  scanAccountAnomalies,
} from "../services/accounting/accountAnomalyService";

const priceTier = z.enum(["RETAIL", "WHOLESALE", "GOVERNMENT"]);
const customerType = z.enum(["فرد", "تاجر", "مؤسسة", "شركة", "حكومي"]);
const operationsInput = z.object({
  q: z.string().max(200).optional(),
  customerType: customerType.optional(),
  priceTier: priceTier.optional(),
  includeInactive: z.boolean().default(false),
  balance: z.enum(["RECEIVABLE", "CREDIT", "ZERO"]).optional(),
  collection: z
    .enum(["OVERDUE", "PROMISE_DUE", "PROMISE_FUTURE", "NO_FOLLOWUP"])
    .optional(),
  credit: z
    .enum(["CASH_ONLY", "NEAR_LIMIT", "OVER_LIMIT", "UNLIMITED"])
    .optional(),
  inactivityDays: z
    .union([z.literal(30), z.literal(60), z.literal(90)])
    .optional(),
  sort: z
    .enum(["NAME", "BALANCE_DESC", "OLDEST_DUE", "LAST_PURCHASE"])
    .optional(),
  branchId: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(500).default(50),
  offset: z.number().int().min(0).default(0),
});

/**
 * العملاء — شريحة كاملة:
 * list (بحث+فلاتر+تقسيم صفحات) / get / create / update / deactivate / activate / smartSearch.
 * `list` تبقى متوافقة مع شاشات الكاشير والقوائم المنسدلة (تعرض المفعّلين فقط بحدّ 500).
 *
 * v3-add-screens:
 *  - create: نقلناها لـ cashierProcedure لأن الكاشير قد يُنشئ زبوناً جديداً أثناء أمر شغل/بيع.
 *  - phone2/phone3 مضافان في input.
 *  - smartSearch: بحث مع إحصاءات (عدد طلبات/آخر طلب) لمكوّن `SmartCustomerInput`.
 */
export const customerRouter = router({
  /**
   * مركز العملاء والتحصيل: صفوف تشغيلية + ملخص جميع النتائج المطابقة.
   * محصور بالمدير لأن الحمولة تجمع الذمم والحدود الائتمانية ومؤشرات المخاطر.
   */
  operations: managerProcedure
    .input(operationsInput.optional())
    .query(({ input, ctx }) => {
      const crossBranch = canCrossBranches(ctx.user);
      const branchId = crossBranch
        ? input?.branchId
        : resolveActorBranchId(ctx, input?.branchId);
      return getCustomerOperations({ ...(input ?? {}), branchId });
    }),

  /** قائمة بسيطة سريعة — يحتاجها الكاشير وأوامر الشغل والبيع الآجل. */
  list: customersReadProcedure.query(async ({ ctx }) => {
    const { rows } = await listCustomers({
      includeInactive: false,
      limit: 500,
      skipTotal: true,
    });
    return rows.map((r) => ({
      ...maskCustomerSensitive(r, ctx.user.role),
      isCashOnly: r.creditLimit != null && Number(r.creditLimit) === 0,
    }));
  }),

  /** قائمة كاملة مع بحث وفلاتر وتقسيم صفحات — لشاشة الإدارة. */
  search: customersReadProcedure
    .input(
      z
        .object({
          q: z.string().optional(),
          customerType: customerType.optional(),
          priceTier: priceTier.optional(),
          // فلتر مدينة (نصّ حرّ — الحقل مُدخَل يدوياً في بطاقة العميل، بلا قاموس ثابت).
          city: z.string().max(100).optional(),
          includeInactive: z.boolean().default(false),
          // الفجوة ١٦: الحد الأعلى ٢٠٠٠ مطابقاً للخدمة (افتراضي ١٠٠).
          limit: z.number().int().positive().max(2000).default(100),
          offset: z.number().int().min(0).default(0),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const res = await listCustomers({
        ...input,
        city: input?.city?.trim() || undefined,
      });
      return {
        ...res,
        rows: res.rows.map((r) => maskCustomerSensitive(r, ctx.user.role)),
      };
    }),

  /** بحث ذكي بإحصاءات — لإدخال أمر شغل سريع واختيار العميل في الكاشير. */
  smartSearch: customersReadProcedure
    .input(
      z.object({
        q: z.string().min(1).max(120),
        limit: z.number().int().min(1).max(20).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await smartSearchCustomers(input);
      return rows.map((r) => ({
        ...maskCustomerSensitive(r, ctx.user.role),
        isCashOnly: r.creditLimit != null && Number(r.creditLimit) === 0,
      }));
    }),

  /** dup-detect (٦/٧): مرشّحو تكرار محتمَل لشاشة الإضافة — تحذير حيّ قبل الحفظ (لا حجب).
   *  الاسم مطبَّع عربياً + الهواتف بمطابقة لاحقة، ويشمل المعطَّلين. الرصيد يُحجب لغير المدير. */
  findSimilar: customersReadProcedure
    .input(
      z.object({
        name: z.string().max(255).optional(),
        phones: z.array(z.string().max(25)).max(4).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const rows = await findSimilarCustomers(input);
      return rows.map((r) => maskCustomerSensitive(r, ctx.user.role));
    }),

  get: customersReadProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const c = await getCustomer(input.customerId);
      if (!c) return null;
      const qrPayload = customerBarcodeSet({
        id: c.id,
        name: c.name,
      }).qrPayload;
      const canSeeFinancialBalance =
        isElevated(ctx.user.role) ||
        ctx.user.role === "accountant" ||
        ctx.user.role === "auditor";
      const masked = maskCustomerSensitive(c, ctx.user.role, {
        preserveCurrentBalance: canSeeFinancialBalance,
      });
      const isCashOnly = c.creditLimit != null && Number(c.creditLimit) === 0;
      return {
        ...masked,
        currentBalance: canSeeFinancialBalance ? masked.currentBalance : null,
        balanceHidden: !canSeeFinancialBalance,
        isCashOnly,
        qrPayload,
      };
    }),

  /**
   * هوية عميل الاستقبال: بحثٌ ضيّق برقم عراقي كامل ثم إنشاءٌ اختياري بالاسم.
   * يعمل عبر بوابة محطة الاستقبال نفسها حتى لو كان الدور المخصّص بلا CRM READ، ولا يكشف قائمة
   * العملاء أو الأرصدة أو أي حقول مالية.
   */
  receptionResolveByPhone: customersReceptionCreateProcedure
    .input(
      z.object({
        phone: z.string().trim().min(1).max(32),
        name: z.string().trim().min(2).max(255).optional(),
        // ٣٠/٨/٢٦: حدّ الائتمان للعميل الجديد — أدمن/مدير فقط (تُفرض في الخدمة).
        // "0" = نقديّ فقط (افتراض)، موجب = سقف يُفحَص، "" أو غير مُمرَّر = افتراض.
        // نمرّرها كنصّ لتمييز "" (غير مُقصود) عن "0" (مقصود).
        creditLimit: z
          .string()
          .regex(/^(\d+(\.\d+)?)?$/)
          .optional(),
        branchId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = resolveActorBranchId(ctx, input.branchId);
      const result = await resolveReceptionCustomerByPhone(
        {
          phone: input.phone,
          name: input.name,
          // نمرّرها فقط حين تكون قيمةً غير فارغة (كي لا نطمس افتراض "0" بـ`undefined`).
          ...(input.creditLimit ? { creditLimit: input.creditLimit } : {}),
        },
        {
          userId: ctx.user.id,
          branchId,
          role: ctx.user.role,
          isOwner: Boolean((ctx.user as { isOwner?: boolean }).isOwner),
        },
      );
      if (result.created && result.customerId != null) {
        await logAudit(ctx, {
          action: "customer.receptionResolveCreate",
          entityType: "customer",
          entityId: result.customerId,
          newValue: {
            name: result.name,
            phone: result.phone,
            deferredEligible: result.deferredEligible,
          },
        });
      } else if (!result.created) {
        noteIdempotentAuditReplay();
      }
      return result;
    }),

  /** حسم ضيّق لهوية عميل الاستقبال المختار بالباركود/المحادثة حين لا يوجد هاتف صالح. */
  receptionResolveById: customersReceptionCreateProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const customer = await getCustomer(input.customerId);
      if (!customer) return { status: "NOT_FOUND" as const };
      if (customer.isActive === false) return { status: "INACTIVE" as const };
      return {
        status: "RESOLVED" as const,
        customerId: Number(customer.id),
        defaultPriceTier: customer.defaultPriceTier,
      };
    }),

  // (١٢/٨، اصلاح عاجل بطلب المالك): استُبدلت customersCashierProcedure بـcustomersReceptionCreateProcedure
  // كي يُقبل من يملك crm=FULL **أو** workorders=FULL (كاشير الاستقبال بدور مخصّص حُدَّت فيه crm يدوياً).
  // بقيّة عمليات CRM (notes/update/delete) تبقى محكومة ببوّاباتها الأضيق — التغيير محصور بإنشاء العميل
  // (أساس ربط الطلب بالسجل الدائم) لا بإدارة العملاء بأكملها.
  create: customersReceptionCreateProcedure
    .input(
      z.object({
        name: z.string().min(1).max(255),
        phone: z.string().max(20).nullish(),
        phone2: z.string().max(20).nullish(),
        phone3: z.string().max(20).nullish(),
        whatsapp: z.string().max(20).nullish(),
        address: z.string().nullish(),
        city: z.string().max(100).nullish(),
        district: z.string().max(100).nullish(),
        customerType: customerType.default("فرد"),
        defaultPriceTier: priceTier.default("RETAIL"),
        creditLimit: z.string().nullish(),
        notes: z.string().nullish(),
        // رصيد افتتاحي (حقل مالي مدير فقط — يُجرّد للكاشير أدناه).
        openingBalance: z.string().nullish(),
        openingBalanceDirection: z
          .enum(["OWED_TO_US", "OWED_BY_US"])
          .optional(),
        // dup-detect (٦/٧): مفتاح idempotency من النموذج (UUID لكل فتح) — إعادة الإرسال تعيد نفس العميل.
        clientRequestId: z.string().min(8).max(64).optional(),
        branchId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // سياسة المالك (٢٥/٧): مَن يملك crm=FULL (كاشير/مندوب/مدير + منح صريح) يُسجّل الرصيد
      // الافتتاحي لحظة الإضافة. كان يُجرَّد صامتاً لغير الأدمن/المدير ⇒ **خسارة مالية صامتة**
      // (العميل يُنشأ برصيد صفر بلا قيد OPENING فلا يظهر في الكشف/الأعمار). سقف الائتمان يبقى
      // حقلاً إدارياً للأدمن/المدير وحدهما — قرارُ ائتمانٍ مستقبليّ لا قيمةٌ تاريخية — فنُثبّته "0"
      // (نقدي فقط) لغير المرتفعين، بينما نُبقي الرصيد الافتتاحي كما أُدخِل.
      //
      // (١٢/٨، مراجعة Codex P1): بعد فتح البوّابة لـworkorders=FULL بلا crm=FULL، وجب تجريد
      // الحقول المالية عن هذا المسار الجديد. كاشير الاستقبال لا يملك سلطة إدخال رصيد افتتاحي
      // عبر بوّابة workorders — سيكشف باباً ماليّاً غير مقصود. نجرّد openingBalance/Direction
      // لكل مَن لا يملك crm=FULL كذلك (المدير/الأدمن كما كان).
      const isOwner = Boolean((ctx.user as { isOwner?: boolean }).isOwner);
      const elevated = isOwner || ctx.user.role === "admin" || ctx.user.role === "manager";
      const hasCrmWrite = userHasCrmWriteAccess(ctx.user);
      const safeInput = elevated
        ? input
        : hasCrmWrite
          ? { ...input, creditLimit: "0.00" }
          : {
              ...input,
              creditLimit: "0.00",
              openingBalance: undefined,
              openingBalanceDirection: undefined,
            };
      const branchId = resolveActorBranchId(ctx, input.branchId);
      const r = await createCustomer(safeInput, {
        userId: ctx.user.id,
        branchId,
        role: ctx.user.role,
        isOwner,
      });
      // إعادة تشغيل idempotent = لا كتابة جديدة ⇒ لا نكرّر سجلّ التدقيق.
      if (!r.idempotentReplay) {
        await logAudit(ctx, {
          action: "customer.create",
          entityType: "customer",
          entityId: r.customerId,
          newValue: {
            name: input.name,
            creditLimitSet: elevated && input.creditLimit != null,
            openingBalanceSet: hasCrmWrite && !!input.openingBalance,
          },
        });
      }
      // التوافق: المستهلكون القدامى يقرؤون `.id` (مثل WorkOrderNew)؛ نُبقي الكليهما.
      return {
        id: r.customerId,
        customerId: r.customerId,
        idempotentReplay: !!r.idempotentReplay,
      };
    }),

  update: customersManagerProcedure
    .input(
      z.object({
        customerId: z.number().int().positive(),
        name: z.string().min(1).max(255).optional(),
        phone: z.string().max(20).nullish(),
        phone2: z.string().max(20).nullish(),
        phone3: z.string().max(20).nullish(),
        whatsapp: z.string().max(20).nullish(),
        address: z.string().nullish(),
        city: z.string().max(100).nullish(),
        district: z.string().max(100).nullish(),
        customerType: customerType.optional(),
        defaultPriceTier: priceTier.optional(),
        creditLimit: z.string().nullish(),
        notes: z.string().nullish(),
        // تصحيح الرصيد الافتتاحي (إدخال أوّليّ خاطئ) — حقلٌ ماليّ للأدمن/المدير وحدهما (يُجرَّد أدناه).
        openingBalance: z.string().nullish(),
        openingBalanceDirection: z
          .enum(["OWED_TO_US", "OWED_BY_US"])
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // §٧ audit oldValue: نلتقط لقطة قبل التحديث لمسار تدقيق فروقات حقيقي.
      const before = await getCustomer(input.customerId);
      // تعديل رصيدٍ افتتاحيٍّ قائم (يُزيح الرصيد الجاري) للأدمن/المدير وحدهما — غير المرتفعين يعدّلون
      // بقية الحقول بلا مسّ الرصيد (openingBalance=undefined ⇒ يتخطّاه updateCustomer).
      const isOwner = Boolean((ctx.user as { isOwner?: boolean }).isOwner);
      const elevated = isOwner || ctx.user.role === "admin" || ctx.user.role === "manager";
      const safeInput = elevated
        ? input
        : {
            ...input,
            creditLimit: undefined,
            openingBalance: undefined,
            openingBalanceDirection: undefined,
          };
      const res = await updateCustomer(safeInput, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 0,
        role: ctx.user.role,
        isOwner,
      });
      await logAudit(ctx, {
        action: "customer.update",
        entityType: "customer",
        entityId: input.customerId,
        oldValue: before
          ? {
              name: before.name,
              phone: before.phone,
              phone2: before.phone2,
              phone3: before.phone3,
              whatsapp: before.whatsapp,
              address: before.address,
              city: before.city,
              district: before.district,
              customerType: before.customerType,
              defaultPriceTier: before.defaultPriceTier,
              creditLimit: before.creditLimit,
              notes: before.notes,
            }
          : null,
        newValue: {
          name: input.name,
          phone: input.phone,
          phone2: input.phone2,
          phone3: input.phone3,
          whatsapp: input.whatsapp,
          address: input.address,
          city: input.city,
          district: input.district,
          customerType: input.customerType,
          defaultPriceTier: input.defaultPriceTier,
          creditLimit: safeInput.creditLimit,
          notes: input.notes,
        },
      });
      return res;
    }),

  deactivate: customersManagerProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await deactivateCustomer(input.customerId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
      });
      await logAudit(ctx, {
        action: "customer.deactivate",
        entityType: "customer",
        entityId: input.customerId,
      });
      return res;
    }),

  activate: customersManagerProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await activateCustomer(input.customerId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
      });
      await logAudit(ctx, {
        action: "customer.activate",
        entityType: "customer",
        entityId: input.customerId,
      });
      return res;
    }),

  /** حذف نهائيّ لعميلٍ بلا نشاط — تنظيفُ أخطاء الإدخال الأوّليّ فقط. للأدمن/المدير (لا رجعة فيه).
   *  الحارس البنيويّ في deleteCustomer يرفض أيّ عميلٍ له نشاط (يوجّه للتعطيل بدلاً منه). */
  delete: managerProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const before = await getCustomer(input.customerId);
      const res = await deleteCustomer(input.customerId, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
      });
      await logAudit(ctx, {
        action: "customer.delete",
        entityType: "customer",
        entityId: input.customerId,
        oldValue: before
          ? {
              name: before.name,
              currentBalance: before.currentBalance,
              openingBalance: before.openingBalance,
            }
          : null,
      });
      return res;
    }),

  // ─── بند 12ب (٧/٧): التسعير التعاقدي الخاص بعميل (عقود الدوائر الحكومية) — إدارة بمدير ───

  /** كل الأسعار التعاقدية لعميل (نشطة + معطَّلة) لشاشة الإدارة. */
  contractPricesList: customersManagerProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .query(({ input }) => listContractPricesForCustomer(input.customerId)),

  /** Cursor-paginated contract prices; the legacy array endpoint remains compatible. */
  contractPricesPage: customersManagerProcedure
    .input(
      z.object({
        customerId: z.number().int().positive(),
        limit: z.number().int().positive().max(100).default(50),
        cursor: z.string().max(1000).nullish(),
      }),
    )
    .query(({ input }) => listContractPricesForCustomerPage(input)),

  /** إضافة/تحديث سعر تعاقدي (UNIQUE عميل×وحدة يحسم السباق — التحديث لا يُنشئ صفاً ثانياً). */
  contractPriceUpsert: customersManagerProcedure
    .input(
      z.object({
        customerId: z.number().int().positive(),
        productUnitId: z.number().int().positive(),
        price: positiveMoneyString,
        note: z.string().max(255).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await upsertContractPrice(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? 1,
        role: ctx.user.role,
      });
      await logAudit(ctx, {
        action: res.updated
          ? "customer.contractPrice.update"
          : "customer.contractPrice.create",
        entityType: "customerContractPrice",
        entityId: res.id,
        newValue: {
          customerId: input.customerId,
          productUnitId: input.productUnitId,
          price: input.price,
          note: input.note ?? null,
        },
      });
      return res;
    }),

  /** تعطيل/تفعيل سعر تعاقدي — المعطَّل لا يسري على البيع ويبقى ظاهراً لإعادة التفعيل. */
  contractPriceSetActive: customersManagerProcedure
    .input(z.object({ id: z.number().int().positive(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const res = await setContractPriceActive(input.id, input.isActive);
      await logAudit(ctx, {
        action: input.isActive
          ? "customer.contractPrice.activate"
          : "customer.contractPrice.deactivate",
        entityType: "customerContractPrice",
        entityId: input.id,
        newValue: { isActive: input.isActive },
      });
      return res;
    }),

  /** حذف سعر تعاقدي (بنود الفواتير تُخزّن unitPrice لقطةً — لا مرجعية تاريخية تُكسر). */
  contractPriceRemove: customersManagerProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const res = await removeContractPrice(input.id);
      await logAudit(ctx, {
        action: "customer.contractPrice.remove",
        entityType: "customerContractPrice",
        entityId: input.id,
      });
      return res;
    }),

  /** تسوية فواتير عميل تلقائياً بنظام FIFO مع أي رصيد دائن أو سداد غير مخصص. */
  autoSettle: customersManagerProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const crossBranch = canCrossBranches(ctx.user);
      const scopedBranchId = crossBranch
        ? undefined
        : resolveActorBranchId(ctx);
      const actor = {
        userId: ctx.user.id,
        branchId: scopedBranchId ?? Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      const res = await withTx((tx) =>
        autoSettleCustomerAccountTx(tx, input.customerId, actor, {
          branchId: scopedBranchId,
        }),
      );
      await logAudit(ctx, {
        action: "customer.autoSettle",
        entityType: "customer",
        entityId: input.customerId,
        newValue: {
          branchId: scopedBranchId ?? null,
          settledInvoicesCount: res.settledInvoicesCount,
          partiallySettledInvoicesCount: res.partiallySettledInvoicesCount,
          totalSettledAmount: res.totalSettledAmount,
        },
      });
      return res;
    }),

  /** تسوية شاملة لكافة فواتير العملاء تلقائياً (رصيد صفري أو سدادات غير مخصصة). */
  autoSettleAll: customersManagerProcedure
    .input(
      z
        .object({ limit: z.number().int().positive().max(500).default(100) })
        .optional(),
    )
    .mutation(async ({ input, ctx }) => {
      if (!canCrossBranches(ctx.user)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا تملك صلاحية التسوية الشاملة لجميع العملاء",
            why: "التسوية الشاملة تمس ذمم كل الفروع وهي محصورة بمدير النظام أو المالك",
            doThis: "نفذ تسوية العميل الفردية ضمن فرعك أو اطلب التنفيذ من مدير النظام",
          }),
        });
      }
      const actor = {
        userId: ctx.user.id,
        branchId: Number(ctx.user.branchId ?? 0),
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      const res = await withTx((tx) =>
        autoSettleAllAccountsTx(tx, actor, input?.limit ?? 100),
      );
      await logAudit(ctx, {
        action: "customer.autoSettleAll",
        entityType: "customer",
        newValue: res,
      });
      return res;
    }),

  /**
   * ملف الزبون الشامل 360° (Customer 360° Dossier)
   * يجلب كافة المؤشرات المالية، LTV، الذمة، أوامر الشغل، آخر المعاملات وسجل الشكاوى والتقييمات.
   */
  dossier360: customersReadProcedure
    .input(z.object({ customerId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const crossBranch = canCrossBranches(ctx.user);
      const scopedBranchId = crossBranch ? null : resolveActorBranchId(ctx);
      const policyModules =
        hasOperationPolicy(ctx.user) && ctx.user.resolvedOperationPolicy
          ? summarizeOperationModules(ctx.user.resolvedOperationPolicy)
          : null;
      const override = (ctx.user.permissionsOverride ?? null) as PermissionMap | null;
      const canReadSales =
        crossBranch ||
        (policyModules
          ? (policyModules.sales ?? "NONE") !== "NONE"
          : hasModuleAccess(ctx.user.role, override, "sales", "READ"));
      const canReadCampaigns =
        crossBranch ||
        (policyModules
          ? (policyModules.campaigns ?? "NONE") !== "NONE"
          : hasModuleAccess(ctx.user.role, override, "campaigns", "READ"));
      return getCustomer360Dossier(input.customerId, ctx.user.role, {
        scopedBranchId,
        canReadSales,
        canReadCampaigns,
      });
    }),

  /**
   * استعراض سجل التغذية العكسية والشكاوى لعميل محدد أو عام
   */
  feedbackList: customersReadProcedure
    .input(
      z
        .object({
          customerId: z.number().int().positive().optional(),
          branchId: z.number().int().positive().optional(),
          limit: z.number().int().positive().max(100).default(20),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => listCustomerFeedback(input, ctx.user)),

  /**
   * تسجيل تقييم أو شكوى للعميل مع تحليل المشاعر التلقائي
   */
  createFeedback: customersCashierProcedure
    .input(
      z.object({
        customerId: z.number().int().positive(),
        branchId: z.number().int().positive().nullish(),
        workOrderId: z.number().int().positive().nullish(),
        invoiceId: z.number().int().positive().nullish(),
        rating: z.number().int().min(1).max(5),
        category: z.string().min(1).max(64),
        comment: z.string().max(1000).nullish(),
        rootCauseStation: z.string().max(64).nullish(),
        resolutionAction: z.string().max(1000).nullish(),
        issueStatus: z
          .enum(["NEW", "IN_PROGRESS", "RESOLVED", "CLOSED"])
          .optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = input.branchId
        ? resolveActorBranchId(ctx, input.branchId)
        : (ctx.user.branchId ?? null);
      const actor = {
        userId: ctx.user.id,
        branchId,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      return recordCustomerFeedback(input, actor);
    }),

  /**
   * تحديث حالة الشكوى (جديدة -> قيد المعالجة -> تم الحل والتعويض)
   */
  updateFeedbackStatus: customersCashierProcedure
    .input(
      z.object({
        feedbackId: z.number().int().positive(),
        customerId: z.number().int().positive(),
        issueStatus: z.enum(["NEW", "IN_PROGRESS", "RESOLVED", "CLOSED"]),
        resolutionAction: z.string().max(1000).nullish(),
        rootCauseStation: z.string().max(64).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const branchId = canCrossBranches(ctx.user)
        ? (ctx.user.branchId ?? null)
        : resolveActorBranchId(ctx);
      const actor = {
        userId: ctx.user.id,
        branchId,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      return updateCustomerFeedbackStatus(input, actor);
    }),

  /**
   * إصدار قسيمة هدية فورية لزبون (Instant Gift Coupon) لترضية الشكوى أو مكافأة الولاء
   */
  issueInstantGift: customersCashierProcedure
    .input(
      z.object({
        customerId: z.number().int().positive(),
        amount: positiveMoneyString,
        reason: z.string().max(100).optional(),
        feedbackId: z.number().int().positive().nullish(),
        notes: z.string().max(500).nullish(),
        daysValid: z.number().int().min(1).max(365).default(30),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? null,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      return issueCustomerInstantGift(input, actor);
    }),

  /**
   * تعليم إرسال دعوة مراجعة وتقييم خرائط Google للزبون
   */
  markGoogleReviewInviteSent: customersCashierProcedure
    .input(
      z.object({
        customerId: z.number().int().positive(),
        feedbackId: z.number().int().positive().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? null,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      return markGoogleReviewInviteSent(input, actor);
    }),

  /** مسح الحالات المحاسبية الشاذة للعملاء (مقاصة الفروع وانحرافات الدفتر) مقيداً بصلاحية الفرع والبيانات المالية. */
  anomalies: customersReadProcedure
    .input(
      z
        .object({
          customerId: z.number().int().positive().optional(),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const elevated = isElevated(ctx.user.role);
      if (!elevated && input?.customerId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "المسح الشامل للشذوذ المالي مقتصر على الإدارة",
            why: "عرض نتائج الفحص المحاسبي العام يتضمن أرصدة العملاء وتنبيهات مالية حساسة",
            doThis: "حدّد عميلاً بعينه أو اطلب المراجعة من مدير النظام",
          }),
        });
      }
      const branchId = canCrossBranches(ctx.user)
        ? input?.branchId
        : resolveActorBranchId(ctx, input?.branchId);
      const res = await scanAccountAnomalies({
        partyType: "CUSTOMER",
        customerId: input?.customerId,
        branchId,
      });
      return filterAnomaliesForRole(res, ctx.user.role);
    }),

  /** مقاصة رصيد دائن للعميل من فرع مصدر لسداد فواتير مفتوحة في فرع مستهدف بدون حركة نقدية. */
  reconcileCrossBranch: customersManagerProcedure
    .input(
      z.object({
        customerId: z.number().int().positive(),
        sourceBranchId: z.number().int().positive(),
        targetBranchId: z.number().int().positive(),
        invoiceId: z.number().int().positive().optional(),
        amount: positiveMoneyString.optional(),
        note: z.string().trim().max(500).optional(),
        clientRequestId: z.string().min(1).max(80).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (!canCrossBranches(ctx.user)) {
        if (ctx.user.branchId == null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذر تنفيذ المقاصة بين الفروع",
              why: "حسابك غير مرتبط بفرع مسند",
              doThis: "اطلب من الإدارة إسناد فرع لحسابك أو تنفيذ المقاصة بصلاحية الإدارة",
            }),
          });
        }
        if (Number(ctx.user.branchId) !== input.targetBranchId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "لا تملك صلاحية تسوية فواتير فرع آخر",
              why: "مقاصة فرع آخر تتطلب صلاحية الفرع المستهدف أو صلاحية الإدارة العامة",
              doThis: "اختر فرعك كفرع مستهدف أو اطلب تنفيذ المقاصة من المدير العام",
            }),
          });
        }
      }
      const actor = {
        userId: ctx.user.id,
        branchId: ctx.user.branchId ?? input.targetBranchId,
        role: ctx.user.role,
        isOwner: !!(ctx.user as { isOwner?: boolean }).isOwner,
      };
      return reconcileCustomerCrossBranch(input, actor);
    }),
});
