import { TRPCError } from "@trpc/server";
import { INVOICE_STATUSES, VOIDED_INVOICE_STATUSES } from "@shared/invoiceStatus";
import { openBalanceExpr } from "@shared/predicates/openBalance";
import {
  deriveWorkOrderHistoricalCostStatus,
  type HistoricalWorkOrderCostStatus,
} from "@shared/workOrderInvoiceContract";
import { and, asc, desc, eq, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { z } from "zod";
import { hasOperationPolicy, operationDecision } from "@shared/operationPermissions";
import { appErrorMessage } from "@shared/errors";
import {
  branches,
  customers,
  invoiceItems,
  invoices,
  productUnits,
  productVariants,
  products,
  purchaseOrderItems,
  purchaseOrders,
  purchaseReturnReversals,
  purchaseReturns,
  suppliers,
  users,
  workOrderMaterials,
  workOrders,
} from "../../drizzle/schema";
import { parseBusinessYmd, utcDayStart, utcNextDayStart } from "../services/businessDay";
import {
  reportInvoiceDeliveryRevenueSql,
  reportInvoiceGoodsRevenueSql,
  reportPaidLineCostSql,
  reportWorkOrderCogsSql,
} from "../services/fulfillment/componentRightsReportSql";
import { maskBankFields } from "../lib/redact";
import { canCrossBranches } from "../lib/branchAuthority";
import { getDb } from "../db";
import {
  getAPAging,
  getARAging,
  getCustomerStatement,
  getDashboardMetrics,
  getProfitByCategory,
  getSlowMovers,
  getSupplierStatement,
  getTopProducts,
  getWIPReport,
} from "../services/reportsService";
import { getTodaySalesComposition } from "../services/reports/todaySales";
import { loadSalesInvoiceProjection } from "../services/reports/salesInvoiceProjection";
import {
  getFinancialReconciliationDetails,
  toFinancialReconciliationSummary,
} from "../services/reports/reconcileSummary";
import { getCustomerJournalBreakdown } from "../services/reports/customerJournalBreakdown";
import {
  getCashFlow,
  getFinancialPosition,
  getProfitAndLoss,
} from "../services/reportsFinancialService";
import { getGeneralLedger } from "../services/reports/generalLedger";
import {
  getDoubleEntryReportAvailability,
  getTrialBalance,
} from "../services/reports/trialBalance";
import {
  getSalesRegister,
  getSalesByDimension,
} from "../services/reportsSalesService";
import {
  getPeriodPurchaseOrderIds,
  getPurchasesReport,
  getPurchaseRegister,
} from "../services/reportsPurchasesService";
import { getArApAgingDetail } from "../services/reportsAgingDetailService";
import {
  getInventoryValuation,
  getStockStatus,
} from "../services/reportsInventoryService";
import { readValuationAt } from "../services/inventory/valuationSnapshot";
import { withTx } from "../services/tx";
import {
  getItemLedger,
  getAbcAnalysis,
} from "../services/reportsInventoryAnalyticsService";
import {
  getTreasurySummary,
  getTreasuryStatement,
  getTreasuryStatementExport,
  getExpensesReport,
  getCashOrphansReport,
} from "../services/reportsTreasuryService";
import { getDayCloseReconciliation } from "../services/reportsDayCloseService";
import {
  getProductionReport,
  getProductionReportPage,
  getWorkOrdersReport,
} from "../services/reportsProductionService";
import { workOrderProfitability } from "../services/reports/workOrderProfitability";
import { getMonthCloseReadiness } from "../services/reports/monthCloseReadiness";
import { getMonthlyClosePack } from "../services/reports/monthlyClosePack";
import {
  getConsignmentAging,
  getCourierPerformance,
} from "../services/reports/courierPerformance";
import { getCreditExposure } from "../services/reportsCreditExposureService";
import { getManagementAlerts } from "../services/reportsAlertsService";
import { getAnomalyWatch } from "../services/reports/anomalyWatch";
import {
  getDeadStockValue,
  getNegativeStock,
  getReorderRisk,
  getStocktakeVariance,
} from "../services/reportsInventoryOpsService";
import {
  agentVolumeReport,
  campaignPerformanceReport,
  csatReport,
  taskResponseReport,
} from "../services/reports/whatsappReports";
import Decimal from "decimal.js";
import { money, toDbMoney } from "../services/money";
import {
  adminProcedure,
  settingsAdminProcedure,
  canViewReports,
  canSeeCostForUser,
  protectedProcedure,
  reportViewerProcedure,
  router,
} from "../trpc";

// RBAC-REPORTS (تدقيق ٢/٧): كل تقارير هذا الراوتر (أرباح، دفتر أستاذ، أعمار ذمم، كشوف حساب، مبيعات)
// قراءةٌ حسّاسة تَخضع لخريطة صلاحية «reports» عبر reportViewerProcedure (manager/accountant/auditor
// + أدوار مخصّصة أساسها أحدها، كلٌّ حسب خريطته). العزل الفرعي مفروض داخل كل معالِج بـscopedBranchId.
const reportsBranchScoped = reportViewerProcedure;
const reportsProcedure = reportViewerProcedure;

/** تاريخ فترة كشف الحساب YYYY-MM-DD — نصّ صريح لا Date (يُمرَّر كما هو لمقارنات SQL). */
const ymdStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "صيغة التاريخ YYYY-MM-DD");
const strictYmdStr = ymdStr.refine((value) => {
  try {
    parseBusinessYmd(value);
    return true;
  } catch {
    return false;
  }
}, "تاريخ تقويمي غير صالح");

/** الشهر المدني المرئي في بغداد؛ لا يُشتق من UTC كي لا ينقلب قرب منتصف الليل المحلي. */
function currentBaghdadMonth(now = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Baghdad",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  if (!year || !month) throw new Error("تعذّر تحديد شهر الأعمال بتوقيت بغداد");
  return `${year}-${month}`;
}

/**
 * يحلّ فرع التقرير مع عزل صارم: admin يعبُر أي فرع (input.branchId أو الكل)؛ غير-admin يُقيَّد بفرعه.
 * يُرفَض غير-admin بلا فرع مُسنَد بـFORBIDDEN بدل أن يسقط Number(null)=0 falsy فتُسقَط فلترة الفرع
 * وتُكشف بيانات كل الفروع (ثغرة عزل أمسكتها المراجعة العدائية). مرآةٌ لحارس dashboardMetrics/branchScopedProcedure.
 */
function scopedBranchId(
  ctx: { user: { role: string; isOwner?: boolean | null; branchId?: number | null } },
  inputBranchId?: number,
): number | undefined {
  if (canCrossBranches(ctx.user)) return inputBranchId;
  if (ctx.user.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "لا فرع مُسنَد لهذا المستخدم",
    });
  }
  return Number(ctx.user.branchId);
}

function assertCostAuthorized(
  user: Parameters<typeof canSeeCostForUser>[0],
  reportTitle: string,
): void {
  if (!canSeeCostForUser(user)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: `صلاحية عرض ${reportTitle} غير متاحة لحسابك`,
        why: "يتضمن هذا التقرير بيانات التكلفة أو هامش الربح المحجوبة عن صلاحيات حسابك الحالي",
        doThis: "اطلب من مدير النظام منح صلاحية الاطلاع على التكلفة والربحية لحسابك إن كان ذلك ضمن مهامك",
      }),
    });
  }
}

export const reportsRouter = router({
  arAging: reportsBranchScoped
    .input(
      z.object({ branchId: z.number().int().positive().optional() }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getARAging({ branchId });
    }),

  /** مركز تنبيهات الإدارة — قلب الكوكبِت: قائمة متابعة مرتّبة بالخطورة (خطر + فعل). manager + عزل الفرع. */
  managementAlerts: reportsBranchScoped
    .input(
      z.object({ branchId: z.number().int().positive().optional() }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getManagementAlerts({
        branchId,
        isAdmin: ctx.user.role === "admin",
        includeCost: canSeeCostForUser(ctx.user),
      });
    }),

  /** رقيب الشذوذ — ٦ كواشف حتمية لمنع تسرّب الأموال (دون الكلفة/خصومات/مرتجعات/عجوزات/عكوس/تسلسل).
   *  بيانات كلفة وربح ⇒ بوابة reportViewerProcedure الحمراء نفسها + عزل الفرع. */
  anomalyWatch: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "رقيب الشذوذ");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getAnomalyWatch({ from: input.from, to: input.to, branchId });
    }),

  /** التعرّض الائتماني للعملاء — أرصدة/متأخّر/حدّ ائتمان/تصنيف خطر. manager + عزل الفرع. */
  creditExposure: reportsBranchScoped
    .input(
      z.object({ branchId: z.number().int().positive().optional() }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getCreditExposure({ branchId });
    }),

  /** المخزون الراكد عالي القيمة — لا بيع منذ N يوماً، مرتّب بقيمة التجميد. manager + عزل الفرع. */
  deadStockValue: reportsBranchScoped
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          sinceDays: z.number().int().min(1).max(730).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير المخزون الراكد بالتكلفة");
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getDeadStockValue({ branchId, sinceDays: input?.sinceDays });
    }),

  /** السوالب — أرصدة تحت الصفر (وضع الافتتاح ١٨/٧): بوصلة أولوية الجرد الافتتاحي. بقيمة التكلفة
   *  ⇒ خلف بوّابة التقارير الحمراء حصراً (خط §٦ — الكاشير/المخزن محجوبان). manager + عزل الفرع. */
  negativeStock: reportsBranchScoped
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          limit: z.number().int().positive().max(2000).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير المخزون السالب بالتكلفة");
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getNegativeStock({ branchId, limit: input?.limit });
    }),

  /** خطر النفاد — مبيعات عالية + رصيد عند/تحت حدّ الطلب. manager + عزل الفرع. */
  reorderRisk: reportsBranchScoped
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          sinceDays: z.number().int().min(1).max(365).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getReorderRisk({ branchId, sinceDays: input?.sinceDays });
    }),

  /** فروقات الجرد المعتمدة — حسب الفرع/التاريخ (stocktakeDecisions). manager + عزل الفرع. */
  stocktakeVariance: reportsBranchScoped
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          from: ymdStr.optional(),
          to: ymdStr.optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير فروقات الجرد بالتكلفة");
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getStocktakeVariance({
        branchId,
        from: input?.from,
        to: input?.to,
      });
    }),

  /** WIP (Work-in-Progress) — قيمة المواد المُستهلَكة في أوامر شغل IN_PROGRESS/READY (لم تصل بعد إلى SALE.cost). */
  wipReport: reportsBranchScoped
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          limit: z.number().int().positive().max(1000).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير أعمال قيد التنفيذ (WIP)");
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getWIPReport({ branchId, limit: input?.limit });
    }),

  customerStatement: reportsBranchScoped
    .input(
      z.object({
        customerId: z.number().int().positive(),
        from: ymdStr.optional(),
        to: ymdStr.optional(),
        includeItems: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      // عزل الفرع (تدقيق ١٧/٧): النمط القديم Number(branchId ?? 0) || undefined كان يمنح غير الأدمن
      // بلا فرعٍ مُسنَد كشفاً بكل الفروع صامتاً. نوحّده مع بقية التقارير عبر scopedBranchId (FORBIDDEN
      // لغير الأدمن بلا فرع). ملاحظة مالك مؤجَّلة (§٧.٣): الكشف الفرعيّ للطرف ذي الرصيد العالميّ
      // غير متّزن بنيوياً (الدفعات/المُرحَّل عالميّة) — قرار العزل عبر الفروع بيد المالك.
      const branchId = scopedBranchId(ctx);
      return getCustomerStatement(input.customerId, {
        from: input.from,
        to: input.to,
        branchId,
        includeItems: input.includeItems,
      });
    }),

  /**
   * Tier-3 #6 (٢٧/٨): تفصيل حساب العميل بالحسابات المحاسبيّة من الدفتر المزدوج.
   * يستهلك أبعاد Tier-3 #2 (`journalLines.customerId + accountId`). في وضع OFF
   * الافتراضيّ يعود فارغاً — لا كذبٌ. نفس عزل الفرع كـcustomerStatement.
   */
  customerJournalBreakdown: reportsBranchScoped
    .input(
      z.object({
        customerId: z.number().int().positive(),
        from: ymdStr.optional(),
        to: ymdStr.optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx);
      return getCustomerJournalBreakdown({
        customerId: input.customerId,
        from: input.from,
        to: input.to,
        branchId,
      });
    }),

  /** Lightweight customer index for the statement picker with optional server-side search and direct selectedId lookup. */
  customersIndex: reportsProcedure
    .input(
      z
        .object({
          q: z.string().trim().max(200).optional(),
          selectedId: z.number().int().positive().optional(),
          limit: z.number().int().positive().max(5000).optional(),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      const db = getDb();
      if (!db) return [];
      const q = input?.q?.trim();
      const maxRows = input?.limit ?? (q ? 50 : 5000);
      const like = q ? `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%` : null;
      const rows = await db
        .select({
          id: customers.id,
          name: customers.name,
          phone: customers.phone,
        })
        .from(customers)
        .where(
          like
            ? or(
                sql`${customers.name} LIKE ${like}`,
                sql`${customers.phone} LIKE ${like}`,
              )
            : undefined,
        )
        .orderBy(asc(customers.name))
        .limit(maxRows);
      if (input?.selectedId && !rows.some((r) => r.id === input.selectedId)) {
        const [selectedRow] = await db
          .select({
            id: customers.id,
            name: customers.name,
            phone: customers.phone,
          })
          .from(customers)
          .where(eq(customers.id, input.selectedId))
          .limit(1);
        if (selectedRow) rows.unshift(selectedRow);
      }
      return rows;
    }),

  apAging: reportsBranchScoped
    .input(
      z.object({ branchId: z.number().int().positive().optional() }).optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير أعمار ذمم الموردين");
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getAPAging({ branchId });
    }),

  supplierStatement: reportsBranchScoped
    .input(
      z.object({
        supplierId: z.number().int().positive(),
        from: ymdStr.optional(),
        to: ymdStr.optional(),
        includeItems: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "كشف حساب المورد");
      // عزل الفرع (تدقيق ١٧/٧): توحيدٌ مع scopedBranchId (كان النمط القديم يُسرّب كل الفروع لغير
      // الأدمن بلا فرع). رصيد المورّد عالميّ ⇒ الكشف الفرعيّ غير متّزن (ملاحظة مالك §٧.٣ مؤجَّلة).
      const branchId = scopedBranchId(ctx);
      const res = await getSupplierStatement(input.supplierId, {
        from: input.from,
        to: input.to,
        branchId,
        includeItems: input.includeItems,
      });
      // حجب الحقول المصرفية (iban/bankName/swift) عن غير المرتفعين (محاسب/مدقّق) — الكشف كان يُرجع
      // صفّ المورّد كاملاً خاماً، التفافاً على الحجب المطبَّق في suppliers.get (تدقيق ١٧/٧).
      return (
        res && { ...res, supplier: maskBankFields(res.supplier, ctx.user.role) }
      );
    }),

  /** Lightweight supplier index for the statement picker with optional server-side search and direct selectedId lookup. */
  suppliersIndex: reportsProcedure
    .input(
      z
        .object({
          q: z.string().trim().max(200).optional(),
          selectedId: z.number().int().positive().optional(),
          limit: z.number().int().positive().max(5000).optional(),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      const db = getDb();
      if (!db) return [];
      const q = input?.q?.trim();
      const maxRows = input?.limit ?? (q ? 50 : 5000);
      const like = q ? `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%` : null;
      const rows = await db
        .select({
          id: suppliers.id,
          name: suppliers.name,
          phone: suppliers.phone,
        })
        .from(suppliers)
        .where(
          like
            ? or(
                sql`${suppliers.name} LIKE ${like}`,
                sql`${suppliers.phone} LIKE ${like}`,
              )
            : undefined,
        )
        .orderBy(asc(suppliers.name))
        .limit(maxRows);
      if (input?.selectedId && !rows.some((r) => r.id === input.selectedId)) {
        const [selectedRow] = await db
          .select({
            id: suppliers.id,
            name: suppliers.name,
            phone: suppliers.phone,
          })
          .from(suppliers)
          .where(eq(suppliers.id, input.selectedId))
          .limit(1);
        if (selectedRow) rows.unshift(selectedRow);
      }
      return rows;
    }),

  /** بحث موردين لمنتقي كشف الحساب (SupplierPicker) تحت بوّابة reports — لا suppliers.
   *  يُحجب الرصيد الجاري (currentBalance) عن غير المخوّلين برؤية التكلفة. */
  supplierSearch: reportsProcedure
    .input(z.object({ q: z.string().max(200).optional(), limit: z.number().int().positive().max(50).default(8) }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return { rows: [] };
      const q = input.q?.trim();
      if (!q) return { rows: [] };
      const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
      const rows = await db
        .select({ id: suppliers.id, name: suppliers.name, phone: suppliers.phone, currentBalance: suppliers.currentBalance })
        .from(suppliers)
        .where(and(eq(suppliers.isActive, true), or(sql`${suppliers.name} LIKE ${like}`, sql`${suppliers.phone} LIKE ${like}`)))
        .orderBy(asc(suppliers.name))
        .limit(input.limit);
      if (canSeeCostForUser(ctx.user)) return { rows };
      return { rows: rows.map((r) => ({ ...r, currentBalance: null })) };
    }),

  /** مورّدٌ واحد لمنتقي كشف الحساب — مرآة supplierSearch أعلاه، مع حجب الرصيد لغير المخوّلين بالتكلفة. */
  supplierGet: reportsProcedure
    .input(z.object({ supplierId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return null;
      const row = (
        await db
          .select({ id: suppliers.id, name: suppliers.name, phone: suppliers.phone, currentBalance: suppliers.currentBalance })
          .from(suppliers)
          .where(eq(suppliers.id, input.supplierId))
          .limit(1)
      )[0];
      if (!row) return null;
      if (canSeeCostForUser(ctx.user)) return row;
      return { ...row, currentBalance: null };
    }),

  /**
   * تقرير المبيعات التفصيلي — نطاق زمني اختياري + فلاتر.
   * يُعيد قائمة الفواتير مع ملخّص الإجماليات في النهاية.
   */
  salesReport: reportsBranchScoped
    .input(
      z.object({
        // ymdStr يرفض صيغاً غير YYYY-MM-DD برسالة عربية بدل localDayStart("abc") = Invalid Date
        // (الذي كان يبني SQL ينتج تقريراً فارغاً صامتاً ⇒ يُضلّل المحاسب).
        from: ymdStr.optional(),
        to: ymdStr.optional(),
        branchId: z.number().int().positive().optional(),
        sourceTypes: z
          .array(z.enum(["POS", "ONLINE", "ORDER", "WORKORDER"]))
          .optional(),
        // `SUPERSEDED` كانت غائبةً هنا وعن خيارات الشاشة معاً ⇒ حالةٌ موجودةٌ في البيانات
        // وغير موجودةٍ في أيّ فلتر: لا تُعرَض ولا تُستبعَد، بينما التقرير **بلا استثناءٍ أساسيّ
        // للحالة** فتدخل الإجمالي وغير المدفوع بقيمتها كاملة (الأصل المُستبدَل يبقى بـtotal
        // كاملاً وreturnedTotal مُصفَّراً). صارت قابلةً للفلترة والاستبعاد صراحةً.
        statuses: z.array(z.enum(INVOICE_STATUSES)).optional(),
        // فلتر طريقة الدفع على invoices.paymentMethod نفسه الذي يعرضه التقرير عموداً —
        // "NONE" = فاتورة بلا طريقة مسجَّلة (آجل/تاريخية قبل بدء التسجيل) أي IS NULL.
        paymentMethods: z
          .array(
            z.enum([
              "CASH",
              "CARD",
              "CHECK",
              "TRANSFER",
              "WALLET",
              "TELECOM",
              "MIXED",
              "NONE",
            ]),
          )
          .optional(),
        // فلتر الكاشير/البائع — الإسناد بمُنشئ الفاتورة (createdBy)، يستفيد من فهرس
        // idx_invoice_salesperson_date.
        // ١٩/٨: صار هذا صحيحاً لفواتير أوامر الشغل أيضاً — `createdBy` يُختَم الآن بمنشئ
        // الطلب لا بالمُسلِّم (deliver.ts/dispatch.ts)، فالتقرير ينسب البيع لبائعه الحقيقيّ.
        // الفواتير التاريخية تبقى منسوبةً للمُسلِّم (append-only — لا إعادة ترحيل بلا قرار).
        salespersonId: z.number().int().positive().optional(),
        // الفجوة ١٦: حدّ صفحة افتراضي ١٠٠٠ بحدٍّ أعلى ٥٠٠٠ ⇒ يمنع DoS صامت
        // عند طلب مدير لنطاق سنوي يستنفد pool الاتصالات. الكاتب فجواتٍ في الواجهة
        // يجمع الصفحات عبر nextCursor.
        limit: z.number().int().min(1).max(5000).default(1000),
        // cursor: آخر invoice.id من الصفحة السابقة. غيابه = أول صفحة.
        // الترتيب desc(id) ⇒ الصفحة التالية = id أصغر من المؤشّر.
        cursor: z.number().int().positive().optional(),
        includeItems: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const showCost = canSeeCostForUser(ctx.user);
      const db = getDb();
      if (!db)
        return {
          rows: [],
          nextCursor: null as number | null,
          totals: {
            count: 0,
            total: "0",
            netSales: "0.00",
            netCOGS: showCost ? "0.00" : null,
            profit: showCost ? "0.00" : null,
            paid: "0",
            unpaid: "0",
          },
        };

      const conditions = [];
      // نصف مفتوح [from, to+يوم) بمنتصف ليل UTC الحتمي (businessDay.ts).
      if (input.from) {
        conditions.push(
          sql`${invoices.invoiceDate} >= ${utcDayStart(input.from)}`,
        );
      }
      if (input.to) {
        conditions.push(
          sql`${invoices.invoiceDate} < ${utcNextDayStart(input.to)}`,
        );
      }
      const effectiveBranchId = scopedBranchId(ctx, input.branchId);
      if (effectiveBranchId) {
        conditions.push(eq(invoices.branchId, effectiveBranchId));
      }
      if (input.sourceTypes && input.sourceTypes.length > 0) {
        conditions.push(inArray(invoices.sourceType, input.sourceTypes));
      }
      if (input.statuses && input.statuses.length > 0) {
        conditions.push(inArray(invoices.status, input.statuses));
      } else {
        // بلا فلتر صريح: تُستبعَد الفواتير المُبطَلة (CANCELLED, SUPERSEDED) لئلا تُضخّم المبيعات
        // وإجماليات التقرير؛ تبقى RETURNED ظاهرةً بصافي مبيعات صفر عبر returnedTotal.
        conditions.push(notInArray(invoices.status, [...VOIDED_INVOICE_STATUSES]));
      }
      if (input.paymentMethods && input.paymentMethods.length > 0) {
        const withCredit = input.paymentMethods.includes("NONE");
        const methods = input.paymentMethods.filter((m) => m !== "NONE");
        const parts = [];
        if (methods.length > 0)
          parts.push(inArray(invoices.paymentMethod, methods));
        if (withCredit) parts.push(isNull(invoices.paymentMethod));
        conditions.push(parts.length === 1 ? parts[0] : or(...parts)!);
      }
      if (input.salespersonId) {
        conditions.push(eq(invoices.createdBy, input.salespersonId));
      }
      // فلتر الإجماليات = كامل النطاق (from/to/branch/source/status/طريقة الدفع/البائع) بلا مؤشّر الصفحة.
      const filterWhere =
        conditions.length > 0 ? and(...conditions) : undefined;
      // مؤشّر keyset للصفوف فقط: id < cursor (الترتيب desc(id) ⇒ الصفحة التالية أقدم).
      // keyset بدل offset: lt(id, cursor) يستفيد من فهرس المفتاح الأساسي مباشرةً.
      const rowConditions =
        input.cursor !== undefined
          ? [...conditions, lt(invoices.id, input.cursor)]
          : conditions;
      const where =
        rowConditions.length > 0 ? and(...rowConditions) : undefined;

      const rows = await db
        .select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          invoiceDate: invoices.invoiceDate,
          sourceType: invoices.sourceType,
          sourceId: invoices.sourceId,
          status: invoices.status,
          branchId: invoices.branchId,
          branchName: branches.name,
          shiftId: invoices.shiftId,
          posDeviceId: invoices.posDeviceId,
          salespersonName: invoices.salespersonNameSnapshot,
          paymentMethod: invoices.paymentMethod,
          priceTier: invoices.priceTier,
          subtotal: invoices.subtotal,
          discountAmount: invoices.discountAmount,
          taxAmount: invoices.taxAmount,
          total: invoices.total,
          paidAmount: invoices.paidAmount,
          returnedTotal: invoices.returnedTotal,
          costTotal: invoices.costTotal,
          customerName: customers.name,
        })
        .from(invoices)
        .leftJoin(customers, eq(invoices.customerId, customers.id))
        .leftJoin(branches, eq(invoices.branchId, branches.id))
        .where(where)
        // الترتيب الأساسي بالـid (desc) ليكون keyset cursor متّسقاً
        // (invoiceDate يبقى مرتبطاً بـid لأن الفواتير تُنشأ بالترتيب الزمني).
        .orderBy(desc(invoices.id))
        .limit(input.limit);

      // الإجماليات على كامل نطاق الفلتر لا الصفحة المجلوبة: تُحسب من صافي المبيعات والتكلفة الفعلية
      // والربح (متطابقةً مع loadSalesInvoiceProjection) لا من جمع invoices.total الخام.
      const matchingIdsSubquery = db
        .select({ id: invoices.id })
        .from(invoices)
        .where(filterWhere);
      const voidedStatusSql = sql.join(
        VOIDED_INVOICE_STATUSES.map((st) => sql`${st}`),
        sql`, `,
      );
      const totLineCostSql = reportPaidLineCostSql(sql`CASE
        WHEN ii.baseQuantity <= 0 THEN ii.lineCost
        WHEN ii.returnedRestockedBaseQuantity >= ii.baseQuantity THEN 0
        ELSE ii.lineCost - ROUND(ii.lineCost * ii.returnedRestockedBaseQuantity / ii.baseQuantity, 2)
      END`);
      const totNetRevSql = sql`CASE WHEN i.invoiceStatus IN (${voidedStatusSql}) THEN 0
        ELSE (${reportInvoiceGoodsRevenueSql()}) + (${reportInvoiceDeliveryRevenueSql()}) END`;
      const totNetCostSql = sql`CASE WHEN i.invoiceStatus IN (${voidedStatusSql}) THEN 0
        ELSE COALESCE(${reportWorkOrderCogsSql()}, lineCosts.netCost, i.costTotal) END`;
      const totOpenBalanceSql = openBalanceExpr(
        {
          total: sql`i.total`,
          paidAmount: sql`i.paidAmount`,
          returnedTotal: sql`i.returnedTotal`,
        },
        "COLLECTIBLE",
      );
      const [totalsQueryRes] = await db.execute(sql`
        SELECT
          COUNT(*) AS cnt,
          CAST(COALESCE(SUM(${totNetRevSql}), 0) AS CHAR) AS netSales,
          CAST(COALESCE(SUM(${totNetCostSql}), 0) AS CHAR) AS netCOGS,
          CAST(COALESCE(SUM(CASE WHEN i.invoiceStatus IN (${voidedStatusSql}) THEN 0 ELSE i.paidAmount END), 0) AS CHAR) AS paid,
          CAST(COALESCE(SUM(CASE WHEN i.invoiceStatus IN (${voidedStatusSql}) THEN 0 ELSE ${totOpenBalanceSql} END), 0) AS CHAR) AS unpaid
        FROM invoices i
        INNER JOIN (${matchingIdsSubquery}) mf ON mf.id = i.id
        LEFT JOIN (
          SELECT ii.invoiceId, SUM(${totLineCostSql}) AS netCost
          FROM invoiceItems ii
          INNER JOIN (${matchingIdsSubquery}) mf2 ON mf2.id = ii.invoiceId
          GROUP BY ii.invoiceId
        ) lineCosts ON lineCosts.invoiceId = i.id
      `);
      const totalsRow = ((totalsQueryRes as unknown as Array<{
        cnt?: number | string;
        netSales?: string;
        netCOGS?: string;
        paid?: string;
        unpaid?: string;
      }>)[0]) ?? {
        cnt: 0,
        netSales: "0",
        netCOGS: "0",
        paid: "0",
        unpaid: "0",
      };
      const totalNetSales = money(totalsRow.netSales ?? "0");
      const totalNetCogs = money(totalsRow.netCOGS ?? "0");
      const totalProfit = totalNetSales.minus(totalNetCogs);
      const totals = {
        count: Number(totalsRow.cnt ?? 0),
        total: totalNetSales,
        netSales: totalNetSales,
        netCOGS: totalNetCogs,
        profit: totalProfit,
        paid: money(totalsRow.paid ?? "0"),
        unpaid: money(totalsRow.unpaid ?? "0"),
      };

      // nextCursor = آخر id في الصفحة إن امتلأت ⇒ ربما بعدها المزيد.
      // أقل من limit ⇒ نهاية النتائج.
      const lastRow = rows[rows.length - 1];
      const nextCursor =
        rows.length === input.limit && lastRow ? lastRow.id : null;

      const projection = await loadSalesInvoiceProjection(rows.map(row => row.id));
      const itemsByInvoiceId = new Map<
        number,
        Array<{
          id: number;
          productId: number | null;
          variantId: number | null;
          productName: string;
          unitName: string | null;
          sku: string | null;
          quantity: string;
          unitPrice: string;
          discountAmount: string;
          total: string;
        }>
      >();
      if (input.includeItems && rows.length > 0) {
        const itemRows = await db
          .select({
            id: invoiceItems.id,
            invoiceId: invoiceItems.invoiceId,
            productId: productVariants.productId,
            variantId: invoiceItems.variantId,
            productName: sql<string>`COALESCE(${invoiceItems.itemNameSnapshot}, ${products.name}, 'أمر شغل مخصص')`,
            unitName: productUnits.unitName,
            sku: productVariants.sku,
            quantity: invoiceItems.quantity,
            unitPrice: invoiceItems.unitPrice,
            discountAmount: invoiceItems.discountAmount,
            total: invoiceItems.total,
          })
          .from(invoiceItems)
          .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
          .leftJoin(products, eq(products.id, productVariants.productId))
          .leftJoin(productUnits, eq(productUnits.id, invoiceItems.productUnitId))
          .where(inArray(invoiceItems.invoiceId, rows.map((r) => r.id)));
        for (const it of itemRows) {
          const list = itemsByInvoiceId.get(Number(it.invoiceId)) ?? [];
          list.push({
            id: Number(it.id),
            productId: it.productId != null ? Number(it.productId) : null,
            variantId: it.variantId != null ? Number(it.variantId) : null,
            productName: it.productName,
            unitName: it.unitName ?? null,
            sku: it.sku ?? null,
            quantity: String(it.quantity ?? "0"),
            unitPrice: toDbMoney(money(it.unitPrice ?? "0")),
            discountAmount: toDbMoney(money(it.discountAmount ?? "0")),
            total: toDbMoney(money(it.total ?? "0")),
          });
          itemsByInvoiceId.set(Number(it.invoiceId), list);
        }
      }

      const woPageInvoiceIds = rows
        .filter((r) => r.sourceType === "WORKORDER")
        .map((r) => Number(r.id));
      const historicalStatusByInvId = new Map<number, HistoricalWorkOrderCostStatus>();
      if (showCost && woPageInvoiceIds.length > 0) {
        const [woMetaRows, itemSnapRows] = await Promise.all([
          db
            .select({
              invoiceId: workOrders.invoiceId,
              woId: workOrders.id,
              woStatus: workOrders.status,
              materialsCost: workOrders.materialsCost,
              allowZero: products.allowZeroMaterialsWorkOrder,
              materialsCount: sql<number>`(SELECT COUNT(*) FROM workOrderMaterials wom WHERE wom.workOrderId = ${workOrders.id})`,
            })
            .from(workOrders)
            .leftJoin(productVariants, eq(productVariants.id, workOrders.baseVariantId))
            .leftJoin(products, eq(products.id, productVariants.productId))
            .where(inArray(workOrders.invoiceId, woPageInvoiceIds)),
          db
            .select({
              invoiceId: invoiceItems.invoiceId,
              lineCost: invoiceItems.lineCost,
              serviceMaterialsSnapshotted: invoiceItems.serviceMaterialsSnapshotted,
              specSnapshotJson: invoiceItems.specSnapshotJson,
            })
            .from(invoiceItems)
            .where(inArray(invoiceItems.invoiceId, woPageInvoiceIds)),
        ]);
        const woByInvId = new Map(
          woMetaRows
            .filter((w) => w.invoiceId != null)
            .map((w) => [Number(w.invoiceId), w]),
        );
        const snapByInvId = new Map<
          number,
          {
            lineCost: Decimal;
            snapshotted: boolean;
            allowZero: boolean;
            confirmedZero: boolean;
          }
        >();
        for (const isr of itemSnapRows) {
          const invId = Number(isr.invoiceId);
          const cur = snapByInvId.get(invId) ?? {
            lineCost: money(0),
            snapshotted: false,
            allowZero: false,
            confirmedZero: false,
          };
          cur.lineCost = cur.lineCost.plus(money(isr.lineCost ?? 0));
          if (isr.serviceMaterialsSnapshotted) cur.snapshotted = true;
          if (isr.specSnapshotJson?.allowZeroMaterials) cur.allowZero = true;
          if (isr.specSnapshotJson?.zeroMaterialsConfirmed) cur.confirmedZero = true;
          snapByInvId.set(invId, cur);
        }
        for (const r of rows) {
          if (r.sourceType !== "WORKORDER") continue;
          const invId = Number(r.id);
          const wm = woByInvId.get(invId);
          const sn = snapByInvId.get(invId);
          const net = projection.get(invId);
          historicalStatusByInvId.set(
            invId,
            deriveWorkOrderHistoricalCostStatus({
              sourceType: r.sourceType,
              invoiceStatus: r.status,
              workOrderId: wm ? Number(wm.woId) : null,
              workOrderStatus: wm?.woStatus ?? null,
              materialsCost: net?.netCOGS ?? wm?.materialsCost ?? null,
              lineCost: sn ? toDbMoney(sn.lineCost) : null,
              costTotal: r.costTotal,
              materialsCount: wm ? Number(wm.materialsCount ?? 0) : null,
              serviceMaterialsSnapshotted: sn?.snapshotted ?? null,
              allowZeroMaterials: Boolean(wm?.allowZero) || Boolean(sn?.allowZero),
              zeroMaterialsConfirmed: Boolean(sn?.confirmedZero),
            }),
          );
        }
      }

      const projectedRows = rows.map(row => {
        const net = projection.get(row.id);
        if (!net) throw new Error("Sales report invoice projection missing");
        const histStatus: HistoricalWorkOrderCostStatus =
          row.sourceType === "WORKORDER"
            ? (historicalStatusByInvId.get(Number(row.id)) ?? "UNATTESTED_ZERO_COST")
            : "NOT_APPLICABLE";
        return {
          ...row,
          netRevenue: net.netRevenue,
          costTotal: showCost ? row.costTotal : null,
          netCOGS: showCost ? net.netCOGS : null,
          profit: showCost ? net.profit : null,
          historicalCostStatus: showCost ? histStatus : null,
          ...(input.includeItems ? { items: itemsByInvoiceId.get(row.id) ?? [] } : {}),
        };
      });

      return {
        rows: projectedRows,
        nextCursor,
        totals: {
          count: totals.count,
          total: toDbMoney(totals.total),
          netSales: toDbMoney(totals.netSales),
          netCOGS: showCost ? toDbMoney(totals.netCOGS) : null,
          profit: showCost ? toDbMoney(totals.profit) : null,
          paid: toDbMoney(totals.paid),
          unpaid: toDbMoney(totals.unpaid),
        },
      };
    }),

  /**
   * مقاييس لوحة التحكم — عدّاد المخزون المنخفض + الذمم المتأخّرة (> ٣٠ يوماً).
   * مرئيٌّ لكل مستخدم مصادَق (Dashboard متاحة للجميع). عزل الفرع:
   *   - الأدمن يمرّر branchId اختيارياً (أو يحصل على كامل النظام إن لم يُحدَّد).
   *   - المدير وبقيّة الأدوار مقيَّدون دائماً بفرعهم (يتجاهل branchId المُمرَّر).
   * lowStockCount: متغيّرات تحت minStock (minStock > 0).
   * overdueAR: فواتير PENDING/PARTIALLY_PAID أعمارها > ٣٠ يوماً مع مجموع المتبقّي.
   */
  dashboardMetrics: protectedProcedure
    .input(
      z.object({
        branchId: z.number().int().positive().optional(),
        includeTodaySales: z.boolean().optional(),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      // عزل الفرع (قرار المالك ١٢/٨: عزل مدير الفرع): المالك/الأدمن وحدهما يعبُران الفروع (branchId
      // اختياريّ لهما)؛ مدير الفرع وغيره يُجبَرون على فرعهم المُسنَد — كان `|| manager` يُريه كلَّ الفروع.
      // G3 (تدقيق ١٤/٦/٢٦): استبدل `?? -1` برميٍ صريح (تجنّب الأصفار الصامتة).
      const elevated = ctx.user.role === "admin";
      let effectiveBranchId: number | null;
      if (elevated) {
        effectiveBranchId = input?.branchId ?? null;
      } else {
        if (ctx.user.branchId == null) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "لا فرع مُسنَد لهذا المستخدم",
          });
        }
        effectiveBranchId = Number(ctx.user.branchId);
      }
      // gap-audit ٥/٧ (HIGH): مدينو الرصيد الافتتاحي (openingScope) للأدمن حصراً — مطابقةً لحصر
      // نطاق openingScope نفسه في arRemindersRouter.ts (لا انتماء فرعيّ لهؤلاء المدينين، ولا مسار
      // للمدير للتصرّف بهم أصلاً — راجع openingWriteBranch).
      //
      // تسريب dashboardMetrics (تدقيق ١٧/٧): الـendpoint على protectedProcedure ليبقى عدّاد
      // lowStock التشغيليّ متاحاً للجميع، لكنّ الأرقام المالية (overdueAR/salesPulse/عدّادا AR في
      // برنامج اليوم) تُحجب عن أدوار reports=NONE عبر نفس بوّابة reportViewerProcedure.
      return getDashboardMetrics({
        branchId: effectiveBranchId,
        includeOpeningBalance: ctx.user.role === "admin",
        includeFinancials: canViewReports(ctx.user),
        includeTodaySales: input?.includeTodaySales === true,
        userId: ctx.user.id,
      });
    }),

  /**
   * أكثر المنتجات مبيعاً — ترتيب بالإيراد أو الكمية، فلاتر زمن+فرع.
   *
   * **عزل الفرع (تدقيق ٢٣/٦/٢٦):** كانت managerProcedure تُسرّب هامش الربح وقائمة منتجات
   * فرعٍ آخر إلى مدير الفرع الحالي ⇒ كَسر حاجز السلطة المالية بين الفروع. الآن
   * reportsBranchScoped تَرفض branchId مختلف عن فرع المدير، و scopedBranchId
   * تَفرض الفرع عند التجميع حتى لو حُذف branchId من الإدخال.
   */
  topProducts: reportsBranchScoped
    .input(
      z
        .object({
          from: ymdStr.optional(),
          to: ymdStr.optional(),
          branchId: z.number().int().positive().optional(),
          // رُفع من ١٠٠ (تدقيق التقارير): الكتالوج قد يتجاوز عدد المنتجات المُباعة السقف القديم صامتاً.
          limit: z.number().int().positive().max(2000).default(20),
          by: z.enum(["revenue", "qty", "profit", "margin"]).default("revenue"),
          orderDir: z.enum(["asc", "desc"]).default("desc"),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير الأصناف الأكثر مبيعاً والربحية");
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getTopProducts({ ...(input ?? {}), branchId });
    }),

  /** بطيئات الحركة — منتجات بمخزون موجب بلا بيع في النافذة. عزل الفرع: مدير الفرع لا يَرى
   *  حركة فرعٍ آخر (انظر شرح topProducts). */
  slowMovers: reportsBranchScoped
    .input(
      z
        .object({
          sinceDays: z.number().int().positive().max(365).default(90),
          branchId: z.number().int().positive().optional(),
          limit: z.number().int().positive().max(200).default(50),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getSlowMovers({ ...(input ?? {}), branchId });
    }),

  /** ربح حسب الفئة — تجميع revenue/cost/profit/margin على categoryId.
   *  عزل الفرع: مدير الفرع لا يَرى ربح فرعٍ آخر (انظر شرح topProducts). */
  profitByCategory: reportsBranchScoped
    .input(
      z
        .object({
          from: ymdStr.optional(),
          to: ymdStr.optional(),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير الربح حسب الفئة");
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getProfitByCategory({ ...(input ?? {}), branchId });
    }),

  /**
   * قائمة الأرباح والخسائر المبسّطة — إيراد صافٍ − تكلفة المبيعات − مصروفات تشغيلية.
   * تكشف التكلفة/الربح ⇒ manager فأعلى + عزل الفرع. مقارنة فترة اختيارية (compareFrom/To).
   */
  profitAndLoss: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
        compareFrom: ymdStr.optional(),
        compareTo: ymdStr.optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "قائمة الأرباح والخسائر");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getProfitAndLoss({
        from: input.from,
        to: input.to,
        branchId,
        compareFrom: input.compareFrom,
        compareTo: input.compareTo,
      });
    }),

  /** ميزان مراجعة رسمي من أسطر الدفتر المزدوج — لا اشتقاق لحقوق الملكية ولا موازنة مصطنعة. */
  /**
   * نافذة إتاحة تقارير الدفتر بعد القطع. القراءة تتبع بوابة التقارير الحمراء،
   * ولا تكشف موانع التفعيل أو اعتماد السياسة أو تفاصيل لقطة الافتتاح.
   */
  doubleEntryReportAvailability: reportsBranchScoped.query(async () =>
    getDoubleEntryReportAvailability(),
  ),

  trialBalance: reportsBranchScoped
    .input(
      z
        .object({
          from: strictYmdStr,
          to: strictYmdStr,
          branchId: z.number().int().positive().optional(),
        })
        .refine((value) => value.from <= value.to, {
          message: "تاريخ البداية يجب ألا يكون بعد تاريخ النهاية",
          path: ["to"],
        }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "ميزان المراجعة");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getTrialBalance({ from: input.from, to: input.to, branchId });
    }),

  /**
   * دفتر أستاذ حساب واحد من journalEntries/journalLines، برصيد افتتاحي وجارٍ وربط بالمستند المصدر.
   * reportViewerProcedure + scopedBranchId يفرضان بوابة التقارير وعزل الفرع (س٩).
   */
  generalLedger: reportsBranchScoped
    .input(
      z
        .object({
          accountId: z.number().int().positive(),
          from: strictYmdStr,
          to: strictYmdStr,
          branchId: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(2000).default(200),
          offset: z.number().int().min(0).default(0),
        })
        .refine((value) => value.from <= value.to, {
          message: "تاريخ البداية يجب ألا يكون بعد تاريخ النهاية",
          path: ["to"],
        }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "دفتر الأستاذ العام");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getGeneralLedger({
        accountId: input.accountId,
        from: input.from,
        to: input.to,
        branchId,
        limit: input.limit,
        offset: input.offset,
      });
    }),

  /**
   * المركز المالي (لقطة) — يُغذّي ميزان المراجعة والميزانية العمومية المبسّطة.
   * يكشف الأرصدة/المخزون ⇒ manager فأعلى + عزل الفرع (النقد/المخزون حسب الفرع؛ الذمم على مستوى الشركة).
   */
  financialPosition: reportsBranchScoped
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          // «كما في تاريخ» — اختياري، افتراضياً اللقطة الحيّة الآن (بلا تغيير سلوكيّ إن غاب).
          asOf: ymdStr.optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير المركز المالي");
      const branchId = scopedBranchId(ctx, input?.branchId);
      const allowCompanyWideExchange =
        branchId == null && Boolean(ctx.canCrossBranches ?? canCrossBranches(ctx.user));
      return getFinancialPosition({
        branchId,
        asOf: input?.asOf,
        allowCompanyWideExchange,
      });
    }),

  /**
   * تقييمُ المخزون كما كان في تاريخٍ معيّن (P1-#2، ٢٥/٨). يفضّل لقطةً محفوظة في
   * `inventoryValuationSnapshots` إن وُجدت للفترة المُقفَلة (source=SNAPSHOT)، وإلّا يعود
   * إلى الحالة الحيّة موسومةً بـLIVE (fallback للفترات ما قبل هجرة 0266). المستدعي يرى
   * المصدر صراحةً كي لا يُعرَض LIVE بوصفه تاريخياً.
   */
  inventoryValuationAt: reportsBranchScoped
    .input(
      z.object({
        cutoffDate: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقييم المخزون في تاريخ");
      return withTx((tx) =>
        readValuationAt(tx, input.cutoffDate, scopedBranchId(ctx, input.branchId)),
      );
    }),

  /** التدفّق النقدي (أساس نقدي مباشر) — صافي المقبوضات حسب اتّجاه/طريقة الدفع. manager + عزل الفرع. */
  cashFlow: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getCashFlow({ from: input.from, to: input.to, branchId });
    }),

  /** سجلّ المبيعات المفصّل — بنود الفواتير سطر-سطر + إجماليات + ترقيم. manager + عزل الفرع. */
  salesRegister: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
        // بحث نصّي حرّ (رقم فاتورة/عميل/منتج) — اختياري، لا يمسّ العزل/الفلاتر القائمة.
        q: z.string().trim().max(200).optional(),
        limit: z.number().int().min(1).max(2000).default(200),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "سجل المبيعات والربحية");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getSalesRegister({
        from: input.from,
        to: input.to,
        branchId,
        q: input.q,
        limit: input.limit,
        offset: input.offset,
      });
    }),

  /** المبيعات حسب بُعد (عميل/فرع/طريقة دفع/كاشير/صنف) + إجماليات وربحية. manager + عزل الفرع. */
  salesByDimension: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
        // بند 9 (٧/٧): بُعد «الصنف» — تجميع على مستوى بنود الفواتير بربحية بصيغة سجلّ المبيعات.
        dimension: z.enum([
          "customer",
          "branch",
          "paymentMethod",
          "cashier",
          "product",
        ]),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير المبيعات والربحية حسب البعد");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getSalesByDimension({
        from: input.from,
        to: input.to,
        branchId,
        dimension: input.dimension,
      });
    }),

  /** بند 11 (٧/٧): حزمة الإقفال الشهري — مبيعات/ربح/مشتريات/مصاريف/خزينة/لقطة ذمم لشهر واحد.
   *  نفس بوّابة التقارير (تكشف ربحاً وتكلفة) + عزل الفرع بـscopedBranchId. */
  monthlyClosePack: reportsBranchScoped
    .input(
      z.object({
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "صيغة الشهر YYYY-MM"),
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "حزمة الإقفال الشهري");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getMonthlyClosePack({ month: input.month, branchId });
    }),

  /** ش٥ (١١/٨): جاهزية الإقفال الشهري — البنود الحاجزة والتنبيهية التي تحكم زرّ الإقفال.
   *  قراءةٌ محضة. نفس بوّابة حزمة الإقفال وعزلها (تُعرَض بجانبها في الشاشة نفسها).
   *  تصنيف المالك: وردياتٌ مفتوحة وسنداتٌ معلَّقة تحجب؛ الباقي تنبيه. */
  monthCloseReadiness: reportsBranchScoped
    .input(
      z.object({
        month: z
          .string()
          .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "صيغة الشهر YYYY-MM"),
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getMonthCloseReadiness({ month: input.month, branchId });
    }),

  /** تقرير المشتريات — ملخّص حسب المورّد (أوامر مؤكَّدة/مستلَمة). manager + عزل الفرع. */
  purchasesReport: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
        includeItems: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير المشتريات");
      const branchId = scopedBranchId(ctx, input.branchId);
      const report = await getPurchasesReport({ from: input.from, to: input.to, branchId });
      if (!input.includeItems || report.rows.length === 0) {
        return report;
      }
      const db = getDb();
      if (!db) return report;
      const supplierIds = report.rows
        .map((r) => r.supplierId)
        .filter((id): id is number => id != null);
      if (supplierIds.length === 0) return report;

      const periodPoIds = await getPeriodPurchaseOrderIds({
        from: input.from,
        to: input.to,
        branchId,
        supplierIds,
      });

      const poRows = periodPoIds.length > 0
        ? await db
            .select({
              id: purchaseOrders.id,
              supplierId: purchaseOrders.supplierId,
              poNumber: purchaseOrders.poNumber,
              orderDate: purchaseOrders.orderDate,
              status: purchaseOrders.status,
              agreedCurrency: purchaseOrders.agreedCurrency,
              agreedRate: purchaseOrders.agreedRate,
              total: purchaseOrders.total,
              paidAmount: purchaseOrders.paidAmount,
            })
            .from(purchaseOrders)
            .where(
              and(
                inArray(purchaseOrders.id, periodPoIds),
                inArray(purchaseOrders.supplierId, supplierIds),
                inArray(purchaseOrders.status, ["CONFIRMED", "RECEIVED"]),
                branchId != null ? eq(purchaseOrders.branchId, branchId) : undefined,
              ),
            )
            .orderBy(desc(purchaseOrders.orderDate), desc(purchaseOrders.id))
        : [];

      const poIds = poRows.map((p) => Number(p.id));
      const itemsByPo = new Map<
        number,
        Array<{
          id: number;
          variantId: number;
          productName: string;
          sku: string | null;
          quantity: string;
          unitPrice: string;
          usdUnitPrice: string | null;
          total: string;
        }>
      >();
      if (poIds.length > 0) {
        const poItemRows = await db
          .select({
            id: purchaseOrderItems.id,
            poId: purchaseOrderItems.purchaseOrderId,
            variantId: purchaseOrderItems.variantId,
            productName: sql<string>`COALESCE(${products.name}, 'صنف')`,
            sku: productVariants.sku,
            quantity: purchaseOrderItems.quantity,
            unitPrice: purchaseOrderItems.unitPrice,
            total: purchaseOrderItems.total,
            usdTotal: purchaseOrderItems.usdTotal,
          })
          .from(purchaseOrderItems)
          .leftJoin(productVariants, eq(productVariants.id, purchaseOrderItems.variantId))
          .leftJoin(products, eq(products.id, productVariants.productId))
          .where(inArray(purchaseOrderItems.purchaseOrderId, poIds));
        for (const it of poItemRows) {
          const list = itemsByPo.get(Number(it.poId)) ?? [];
          const qty = money(it.quantity ?? "0");
          const usdUnitPrice =
            it.usdTotal != null && qty.gt(0)
              ? toDbMoney(money(it.usdTotal).div(qty))
              : null;
          list.push({
            id: Number(it.id),
            variantId: Number(it.variantId),
            productName: it.productName,
            sku: it.sku ?? null,
            quantity: String(it.quantity ?? "0"),
            unitPrice: toDbMoney(money(it.unitPrice ?? "0")),
            usdUnitPrice,
            total: toDbMoney(money(it.total ?? "0")),
          });
          itemsByPo.set(Number(it.poId), list);
        }
      }

      const ordersBySup = new Map<
        number,
        Array<{
          purchaseOrderId: number;
          poNumber: string;
          orderDate: Date;
          status: string;
          agreedCurrency: string;
          agreedRate: string | null;
          total: string;
          paidAmount: string;
          items: Array<{
            id: number;
            variantId: number;
            productName: string;
            sku: string | null;
            quantity: string;
            unitPrice: string;
            usdUnitPrice: string | null;
            total: string;
          }>;
        }>
      >();
      for (const po of poRows) {
        const supId = Number(po.supplierId);
        const list = ordersBySup.get(supId) ?? [];
        list.push({
          purchaseOrderId: Number(po.id),
          poNumber: po.poNumber,
          orderDate: po.orderDate,
          status: po.status,
          agreedCurrency: po.agreedCurrency,
          agreedRate: po.agreedRate,
          total: toDbMoney(money(po.total)),
          paidAmount: toDbMoney(money(po.paidAmount)),
          items: itemsByPo.get(Number(po.id)) ?? [],
        });
        ordersBySup.set(supId, list);
      }

      return {
        ...report,
        rows: report.rows.map((r) => ({
          ...r,
          ordersDetail: r.supplierId != null ? (ordersBySup.get(r.supplierId) ?? []) : [],
        })),
      };
    }),

  /** بيانات الفواتير المجمعة للطباعة والتصدير الجماعي لعميل أو مورد ضمن فترة وحالة محددة. */
  batchInvoicesData: reportsBranchScoped
    .input(
      z.object({
        partyType: z.enum(["CUSTOMER", "SUPPLIER"]),
        partyId: z.number().int().positive(),
        from: ymdStr.optional(),
        to: ymdStr.optional(),
        includeItems: z.boolean().default(true),
        statusFilter: z.enum(["ALL", "COMPLETED_ONLY", "OPEN_ONLY"]).default("COMPLETED_ONLY"),
      }),
    )
    .query(async ({ input, ctx }) => {
      const BATCH_INVOICES_LIMIT = 500;
      if (input.partyType === "SUPPLIER") {
        assertCostAuthorized(ctx.user, "بيانات فواتير المورد المجمعة");
      }
      const db = getDb();
      if (!db) {
        return {
          partyType: input.partyType,
          partyId: input.partyId,
          partyName: "",
          currentBalance: "0.00",
          currentBalanceUsd: null as string | null,
          invoices: [] as Array<{
            id: number;
            documentNumber: string;
            date: string;
            branchId: number;
            branchName: string | null;
            status: string;
            paymentMethod: string | null;
            currency: "IQD" | "USD";
            agreedRate: string | null;
            usdTotal: string | null;
            subtotal: string;
            discountAmount: string;
            taxAmount: string;
            total: string;
            paidAmount: string;
            returnedTotal: string;
            remainingAmount: string;
            notes: string | null;
            createdByName: string | null;
            approvedByName: string | null;
            items: Array<{
              id: number;
              productName: string;
              unitName: string | null;
              sku: string | null;
              quantity: string;
              unitPrice: string;
              discount: string;
              total: string;
            }>;
          }>,
          totals: { count: 0, total: "0.00", paid: "0.00", returned: "0.00", remaining: "0.00" },
          hasMore: false,
        };
      }
      const branchId = scopedBranchId(ctx);

      if (input.partyType === "CUSTOMER") {
        const [cust] = await db
          .select({
            id: customers.id,
            name: customers.name,
            currentBalance: customers.currentBalance,
          })
          .from(customers)
          .where(eq(customers.id, input.partyId))
          .limit(1);
        if (!cust) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذر تحميل فواتير العميل",
              why: `العميل رقم ${input.partyId} غير موجود في السجلات`,
              doThis: "تحقق من اختيار العميل الصحيح وأعد المحاولة",
            }),
          });
        }

        const invCreator = alias(users, "batchInvCreator");
        const invRows = await db
          .select({
            id: invoices.id,
            invoiceNumber: invoices.invoiceNumber,
            invoiceDate: invoices.invoiceDate,
            status: invoices.status,
            branchId: invoices.branchId,
            branchName: branches.name,
            subtotal: invoices.subtotal,
            taxAmount: invoices.taxAmount,
            discountAmount: invoices.discountAmount,
            total: invoices.total,
            paidAmount: invoices.paidAmount,
            returnedTotal: invoices.returnedTotal,
            paymentMethod: invoices.paymentMethod,
            notes: invoices.notes,
            createdByName: sql<string | null>`COALESCE(${invoices.salespersonNameSnapshot}, ${invCreator.name})`,
          })
          .from(invoices)
          .leftJoin(branches, eq(branches.id, invoices.branchId))
          .leftJoin(invCreator, eq(invCreator.id, invoices.createdBy))
          .where(
            and(
              eq(invoices.customerId, input.partyId),
              branchId != null ? eq(invoices.branchId, branchId) : undefined,
              input.from ? sql`${invoices.invoiceDate} >= ${utcDayStart(input.from)}` : undefined,
              input.to ? sql`${invoices.invoiceDate} < ${utcNextDayStart(input.to)}` : undefined,
              input.statusFilter === "COMPLETED_ONLY"
                ? sql`${invoices.status} NOT IN ('CANCELLED', 'SUPERSEDED')`
                : input.statusFilter === "OPEN_ONLY"
                  ? sql`${invoices.status} IN ('PENDING', 'PARTIALLY_PAID')`
                  : undefined,
            ),
          )
          .orderBy(desc(invoices.invoiceDate), desc(invoices.id))
          .limit(BATCH_INVOICES_LIMIT + 1);

        const hasMore = invRows.length > BATCH_INVOICES_LIMIT;
        const cappedInvRows = hasMore ? invRows.slice(0, BATCH_INVOICES_LIMIT) : invRows;
        const filtered = cappedInvRows.filter((row) => {
          if (input.statusFilter !== "OPEN_ONLY") return true;
          return money(row.total).minus(row.returnedTotal ?? 0).minus(row.paidAmount).gt(0);
        });

        const invIds = filtered.map((r) => Number(r.id));
        const itemsByDoc = new Map<
          number,
          Array<{
            id: number;
            productName: string;
            unitName: string | null;
            sku: string | null;
            quantity: string;
            unitPrice: string;
            discount: string;
            total: string;
          }>
        >();
        if (input.includeItems && invIds.length > 0) {
          const itemRows = await db
            .select({
              id: invoiceItems.id,
              invoiceId: invoiceItems.invoiceId,
              productName: sql<string>`COALESCE(${invoiceItems.itemNameSnapshot}, ${products.name}, 'بند')`,
              unitName: productUnits.unitName,
              sku: productVariants.sku,
              quantity: invoiceItems.quantity,
              unitPrice: invoiceItems.unitPrice,
              discountAmount: invoiceItems.discountAmount,
              total: invoiceItems.total,
            })
            .from(invoiceItems)
            .leftJoin(productVariants, eq(productVariants.id, invoiceItems.variantId))
            .leftJoin(products, eq(products.id, productVariants.productId))
            .leftJoin(productUnits, eq(productUnits.id, invoiceItems.productUnitId))
            .where(inArray(invoiceItems.invoiceId, invIds));
          for (const it of itemRows) {
            const list = itemsByDoc.get(Number(it.invoiceId)) ?? [];
            list.push({
              id: Number(it.id),
              productName: it.productName,
              unitName: it.unitName ?? null,
              sku: it.sku ?? null,
              quantity: String(it.quantity ?? "0"),
              unitPrice: toDbMoney(money(it.unitPrice ?? "0")),
              discount: toDbMoney(money(it.discountAmount ?? "0")),
              total: toDbMoney(money(it.total ?? "0")),
            });
            itemsByDoc.set(Number(it.invoiceId), list);
          }
        }

        let sumTotal = money(0);
        let sumPaid = money(0);
        let sumReturned = money(0);
        let sumRemaining = money(0);
        const batchInvoices = filtered.map((r) => {
          const tot = money(r.total);
          const paid = money(r.paidAmount);
          const ret = money(r.returnedTotal ?? 0);
          const rem = Decimal.max(0, tot.minus(ret).minus(paid));
          sumTotal = sumTotal.plus(tot);
          sumPaid = sumPaid.plus(paid);
          sumReturned = sumReturned.plus(ret);
          sumRemaining = sumRemaining.plus(rem);
          return {
            id: Number(r.id),
            documentNumber: r.invoiceNumber,
            date: r.invoiceDate instanceof Date ? r.invoiceDate.toISOString() : String(r.invoiceDate),
            branchId: Number(r.branchId),
            branchName: r.branchName ?? null,
            status: r.status,
            paymentMethod: r.paymentMethod ?? null,
            currency: "IQD" as const,
            agreedRate: null as string | null,
            usdTotal: null as string | null,
            subtotal: toDbMoney(money(r.subtotal)),
            discountAmount: toDbMoney(money(r.discountAmount ?? 0)),
            taxAmount: toDbMoney(money(r.taxAmount ?? 0)),
            total: toDbMoney(tot),
            paidAmount: toDbMoney(paid),
            returnedTotal: toDbMoney(ret),
            remainingAmount: toDbMoney(rem),
            notes: r.notes ?? null,
            createdByName: r.createdByName ?? null,
            approvedByName: null as string | null,
            items: itemsByDoc.get(Number(r.id)) ?? [],
          };
        });

        return {
          partyType: input.partyType,
          partyId: input.partyId,
          partyName: cust.name,
          currentBalance: toDbMoney(money(cust.currentBalance)),
          currentBalanceUsd: null as string | null,
          invoices: batchInvoices,
          totals: {
            count: batchInvoices.length,
            total: toDbMoney(sumTotal),
            paid: toDbMoney(sumPaid),
            returned: toDbMoney(sumReturned),
            remaining: toDbMoney(sumRemaining),
          },
          hasMore,
        };
      }

      const [sup] = await db
        .select({
          id: suppliers.id,
          name: suppliers.name,
          currentBalance: suppliers.currentBalance,
          currentBalanceUsd: suppliers.currentBalanceUsd,
        })
        .from(suppliers)
        .where(eq(suppliers.id, input.partyId))
        .limit(1);
      if (!sup) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذر تحميل فواتير المورد",
            why: `المورد رقم ${input.partyId} غير موجود في السجلات`,
            doThis: "تحقق من اختيار المورد الصحيح وأعد المحاولة",
          }),
        });
      }

      const poCreator = alias(users, "batchPoCreator");
      const poApprover = alias(users, "batchPoApprover");
      const poRows = await db
        .select({
          id: purchaseOrders.id,
          poNumber: purchaseOrders.poNumber,
          orderDate: purchaseOrders.orderDate,
          status: purchaseOrders.status,
          branchId: purchaseOrders.branchId,
          branchName: branches.name,
          settlementType: purchaseOrders.settlementType,
          agreedCurrency: purchaseOrders.agreedCurrency,
          agreedRate: purchaseOrders.agreedRate,
          usdTotal: purchaseOrders.usdTotal,
          subtotal: purchaseOrders.subtotal,
          taxAmount: purchaseOrders.taxAmount,
          invoiceDiscount: purchaseOrders.invoiceDiscount,
          total: purchaseOrders.total,
          paidAmount: purchaseOrders.paidAmount,
          notes: purchaseOrders.notes,
          createdByName: poCreator.name,
          approvedByName: poApprover.name,
        })
        .from(purchaseOrders)
        .leftJoin(branches, eq(branches.id, purchaseOrders.branchId))
        .leftJoin(poCreator, eq(poCreator.id, purchaseOrders.createdBy))
        .leftJoin(poApprover, eq(poApprover.id, purchaseOrders.approvedBy))
        .where(
          and(
            eq(purchaseOrders.supplierId, input.partyId),
            branchId != null ? eq(purchaseOrders.branchId, branchId) : undefined,
            input.from ? sql`${purchaseOrders.orderDate} >= ${utcDayStart(input.from)}` : undefined,
            input.to ? sql`${purchaseOrders.orderDate} < ${utcNextDayStart(input.to)}` : undefined,
            input.statusFilter === "COMPLETED_ONLY" || input.statusFilter === "OPEN_ONLY"
              ? inArray(purchaseOrders.status, ["CONFIRMED", "RECEIVED"])
              : undefined,
          ),
        )
        .orderBy(desc(purchaseOrders.orderDate), desc(purchaseOrders.id))
        .limit(BATCH_INVOICES_LIMIT + 1);

      const hasMore = poRows.length > BATCH_INVOICES_LIMIT;
      const cappedPoRows = hasMore ? poRows.slice(0, BATCH_INVOICES_LIMIT) : poRows;
      const poIds = cappedPoRows.map((p) => Number(p.id));
      const retMap = new Map<number, Decimal>();
      if (poIds.length > 0) {
        const [retRows, revRows] = await Promise.all([
          db
            .select({
              poId: purchaseReturns.purchaseOrderId,
              ret: sql<string>`COALESCE(SUM(${purchaseReturns.creditOffsetAmount}), 0)`,
            })
            .from(purchaseReturns)
            .where(
              and(
                inArray(purchaseReturns.purchaseOrderId, poIds),
                eq(purchaseReturns.settlement, "CREDIT"),
                sql`${purchaseReturns.status} <> 'REVERSED'`,
              ),
            )
            .groupBy(purchaseReturns.purchaseOrderId),
          db
            .select({
              poId: purchaseReturns.purchaseOrderId,
              rev: sql<string>`COALESCE(SUM(${purchaseReturnReversals.totalAmount}), 0)`,
            })
            .from(purchaseReturnReversals)
            .innerJoin(
              purchaseReturns,
              eq(purchaseReturns.id, purchaseReturnReversals.purchaseReturnId),
            )
            .where(
              and(
                inArray(purchaseReturns.purchaseOrderId, poIds),
                eq(purchaseReturns.settlement, "CREDIT"),
                sql`${purchaseReturns.status} <> 'REVERSED'`,
              ),
            )
            .groupBy(purchaseReturns.purchaseOrderId),
        ]);
        for (const rr of retRows) {
          if (rr.poId != null) retMap.set(Number(rr.poId), money(rr.ret));
        }
        for (const rv of revRows) {
          if (rv.poId == null) continue;
          const poId = Number(rv.poId);
          const netRet = Decimal.max(
            0,
            (retMap.get(poId) ?? money(0)).minus(rv.rev),
          );
          retMap.set(poId, netRet);
        }
      }

      const filteredPos = cappedPoRows.filter((row) => {
        if (input.statusFilter !== "OPEN_ONLY") return true;
        const ret = retMap.get(Number(row.id)) ?? money(0);
        return money(row.total).minus(ret).minus(row.paidAmount).gt(0);
      });

      const filteredPoIds = filteredPos.map((p) => Number(p.id));
      const itemsByPo = new Map<
        number,
        Array<{
          id: number;
          productName: string;
          unitName: string | null;
          sku: string | null;
          quantity: string;
          unitPrice: string;
          discount: string;
          total: string;
        }>
      >();
      if (input.includeItems && filteredPoIds.length > 0) {
        const poItemRows = await db
          .select({
            id: purchaseOrderItems.id,
            poId: purchaseOrderItems.purchaseOrderId,
            productName: sql<string>`COALESCE(${products.name}, 'صنف')`,
            unitName: productUnits.unitName,
            sku: productVariants.sku,
            quantity: purchaseOrderItems.quantity,
            unitPrice: purchaseOrderItems.unitPrice,
            total: purchaseOrderItems.total,
          })
          .from(purchaseOrderItems)
          .leftJoin(productVariants, eq(productVariants.id, purchaseOrderItems.variantId))
          .leftJoin(products, eq(products.id, productVariants.productId))
          .leftJoin(productUnits, eq(productUnits.id, purchaseOrderItems.productUnitId))
          .where(inArray(purchaseOrderItems.purchaseOrderId, filteredPoIds));
        for (const it of poItemRows) {
          const list = itemsByPo.get(Number(it.poId)) ?? [];
          list.push({
            id: Number(it.id),
            productName: it.productName,
            unitName: it.unitName ?? null,
            sku: it.sku ?? null,
            quantity: String(it.quantity ?? "0"),
            unitPrice: toDbMoney(money(it.unitPrice ?? "0")),
            discount: "0.00",
            total: toDbMoney(money(it.total ?? "0")),
          });
          itemsByPo.set(Number(it.poId), list);
        }
      }

      let sumTotal = money(0);
      let sumPaid = money(0);
      let sumReturned = money(0);
      let sumRemaining = money(0);
      const batchInvoices = filteredPos.map((po) => {
        const tot = money(po.total);
        const paid = money(po.paidAmount);
        const ret = retMap.get(Number(po.id)) ?? money(0);
        const rem = Decimal.max(0, tot.minus(ret).minus(paid));
        sumTotal = sumTotal.plus(tot);
        sumPaid = sumPaid.plus(paid);
        sumReturned = sumReturned.plus(ret);
        sumRemaining = sumRemaining.plus(rem);
        return {
          id: Number(po.id),
          documentNumber: po.poNumber,
          date: po.orderDate instanceof Date ? po.orderDate.toISOString() : String(po.orderDate),
          branchId: Number(po.branchId),
          branchName: po.branchName ?? null,
          status: po.status,
          paymentMethod: po.settlementType,
          currency: (po.agreedCurrency === "USD" ? "USD" : "IQD") as "IQD" | "USD",
          agreedRate: po.agreedRate ?? null,
          usdTotal: po.usdTotal ?? null,
          subtotal: toDbMoney(money(po.subtotal)),
          discountAmount: toDbMoney(money(po.invoiceDiscount ?? 0)),
          taxAmount: toDbMoney(money(po.taxAmount ?? 0)),
          total: toDbMoney(tot),
          paidAmount: toDbMoney(paid),
          returnedTotal: toDbMoney(ret),
          remainingAmount: toDbMoney(rem),
          notes: po.notes ?? null,
          createdByName: po.createdByName ?? null,
          approvedByName: po.approvedByName ?? null,
          items: itemsByPo.get(Number(po.id)) ?? [],
        };
      });

      return {
        partyType: input.partyType,
        partyId: input.partyId,
        partyName: sup.name,
        currentBalance: toDbMoney(money(sup.currentBalance)),
        currentBalanceUsd: toDbMoney(money(sup.currentBalanceUsd ?? "0")),
        invoices: batchInvoices,
        totals: {
          count: batchInvoices.length,
          total: toDbMoney(sumTotal),
          paid: toDbMoney(sumPaid),
          returned: toDbMoney(sumReturned),
          remaining: toDbMoney(sumRemaining),
        },
        hasMore,
      };
    }),

  /** سجلّ المشتريات — تفصيل بنود أوامر الشراء (عدا الملغاة) + ترقيم. manager + عزل الفرع. */
  purchaseRegister: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
        supplierId: z.number().int().positive().optional(),
        // بحث نصّي حرّ (رقم أمر/مورّد/منتج) — اختياري.
        q: z.string().trim().max(200).optional(),
        limit: z.number().int().min(1).max(2000).default(200),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "سجل المشتريات");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getPurchaseRegister({
        from: input.from,
        to: input.to,
        branchId,
        supplierId: input.supplierId,
        q: input.q,
        limit: input.limit,
        offset: input.offset,
      });
    }),

  /** تفصيل أعمار الذمم — مستندٌ بمستند (AR فواتير / AP أوامر شراء). manager + عزل الفرع. */
  arApAgingDetail: reportsBranchScoped
    .input(
      z.object({
        side: z.enum(["AR", "AP"]),
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      if (input.side === "AP") {
        assertCostAuthorized(ctx.user, "تفصيل أعمار ذمم الموردين");
      }
      const branchId = scopedBranchId(ctx, input.branchId);
      return getArApAgingDetail({ side: input.side, branchId });
    }),

  /** تقييم المخزون بالتكلفة حسب الفئة (لقطة). manager + عزل الفرع. */
  inventoryValuation: reportsBranchScoped
    .input(
      z.object({ branchId: z.number().int().positive().optional() }).optional(),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير تقييم المخزون بالتكلفة");
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getInventoryValuation({ branchId });
    }),

  /** حالة المخزون / إعادة الطلب — رصيد كل صنف مقابل minStock. manager + عزل الفرع. */
  stockStatus: reportsBranchScoped
    .input(
      z.object({
        branchId: z.number().int().positive().optional(),
        onlyAlerts: z.boolean().optional(),
        limit: z.number().int().positive().max(5000).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getStockStatus({
        branchId,
        onlyAlerts: input.onlyAlerts,
        limit: input.limit,
      });
    }),

  /** بطاقة الصنف (Kardex) — حركات متغيّر واحد زمنياً برصيد متحرّك. manager + عزل الفرع. */
  itemLedger: reportsBranchScoped
    .input(
      z.object({
        variantId: z.number().int().positive(),
        branchId: z.number().int().positive().optional(),
        from: ymdStr.optional(),
        to: ymdStr.optional(),
        limit: z.number().int().positive().max(500).default(100),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getItemLedger({
        variantId: input.variantId,
        branchId,
        from: input.from,
        to: input.to,
        limit: input.limit,
        offset: input.offset,
      });
    }),

  /** تحليل ABC — تصنيف المنتجات حسب الإيراد (باريتو). manager + عزل الفرع. */
  abcAnalysis: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getAbcAnalysis({ from: input.from, to: input.to, branchId });
    }),

  /** ملخّص الخزينة — مقبوضات/مدفوعات حسب طريقة الدفع + فروقات الورديات. manager + عزل الفرع. */
  treasurySummary: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getTreasurySummary({ from: input.from, to: input.to, branchId });
    }),

  /** كشف حركة الخزينة النقدية — رصيدٌ جارٍ يشرح كل داخل/خارج؛ الرصيد الختاميّ ≡ رصيد الخزينة. manager + عزل الفرع. */
  treasuryStatement: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(5000).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getTreasuryStatement({
        from: input.from,
        to: input.to,
        branchId,
        limit: input.limit,
      });
    }),

  /** تصدير كشف الخزينة كاملاً — مسار مستقلّ بلا حدّ العرض، من لقطة ذرّية واحدة. */
  treasuryStatementExport: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getTreasuryStatementExport({
        from: input.from,
        to: input.to,
        branchId,
      });
    }),

  /** تركيب مبيعات اليوم (نقد/غير نقد/آجل) — جسر «لماذا لا تساوي المبيعاتُ النقدَ في الدرج». manager + عزل الفرع. */
  todaySalesComposition: reportsBranchScoped
    .input(z.object({ branchId: z.number().int().positive().optional() }).optional())
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getTodaySalesComposition(branchId ?? undefined);
    }),

  /** تقرير المصروفات — مصنّفةً حسب الفئة + أكبر جهات الصرف. manager + عزل الفرع. */
  expensesReport: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
        // حدّ جهات الصرف المُعادة — افتراضي ٢٠ (كالسابق)، حتى ٢٠٠.
        payeeLimit: z.number().int().positive().max(200).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getExpensesReport({
        from: input.from,
        to: input.to,
        branchId,
        payeeLimit: input.payeeLimit,
      });
    }),

  /**
   * المعاملات النقدية اليتيمة — receipts بـshiftId IS NULL وpaymentMethod='CASH'.
   * هذه المعاملات تختفي من Z-report (computeExpectedCash يفلتر بـeq(receipts.shiftId, shiftId))
   * فيظهر فرق صامت في تسوية الصندوق. التقرير لقراءة فقط ليرصدها المالك تاريخياً
   * ويسوّيها يدوياً. بعد تفعيل إنفاذ الوردية للمعاملات النقدية، لن تُكتب أي معاملة جديدة في
   * هذه الحالة (الخدمات ترمي PRECONDITION_FAILED قبل الكتابة). manager + عزل الفرع.
   */
  cashOrphans: reportsBranchScoped
    .input(
      z
        .object({
          from: ymdStr.optional(),
          to: ymdStr.optional(),
          branchId: z.number().int().positive().optional(),
          limit: z.number().int().min(1).max(5000).optional(),
          category: z.enum(["TREASURY", "TRUE_ORPHAN"]).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getCashOrphansReport({
        from: input?.from,
        to: input?.to,
        branchId,
        limit: input?.limit,
        category: input?.category,
      });
    }),

  /**
   * مطابقة إقفال اليوم للنقد — لكل وردية في يومٍ (UTC) وفرع: المتوقَّع (من الدفتر، مطابقٌ لصيغة
   * computeExpectedCash) مقابل المعدود (نقد الإغلاق) مقابل الفرق (drift = variance الوردية). يكشف
   * قيمة/تحصيل النقد ⇒ نفس بوّابة التقارير (reportViewerProcedure) + عزل الفرع بـscopedBranchId.
   */
  dayCloseReconciliation: reportsBranchScoped
    .input(
      z.object({
        date: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return getDayCloseReconciliation({
        date: input.date,
        branchId,
        actor: {
          userId: ctx.user.id,
          role: ctx.user.role,
          branchId: ctx.user.branchId == null ? null : Number(ctx.user.branchId),
          operationPolicyEnabled: hasOperationPolicy(ctx.user),
          canAcceptHandover: operationDecision(ctx.user, "treasury.acceptHandoverReceipt").allowed,
        },
      });
    }),

  /** تقرير الإنتاج — مستندات الإنتاج المؤكَّدة + تفصيل الكلفة. manager + عزل الفرع. */
  productionReport: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير الإنتاج والتكلفة");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getProductionReport({ from: input.from, to: input.to, branchId });
    }),

  /**
   * ربحية أوامر الشغل (Job Costing) — أمرٌ-أمراً: إيراد (صافٍ قبل الضريبة عبر الفاتورة
   * المرتبطة) − تكلفة مواد − كلفة عملٍ اختيارية بالساعة (workSeconds × laborRatePerHour).
   * تكشف التكلفة/الربح ⇒ نفس بوّابة بقية التقارير (reportViewerProcedure: manager/accountant/
   * auditor + منح صريح — لا requireModule عارٍ، خط أحمر §٦) + عزل الفرع بـscopedBranchId.
   */
  workOrderProfitability: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
        laborRatePerHour: z
          .string()
          .trim()
          .regex(
            /^\d+(\.\d{1,2})?$/,
            "قيمة مالية غير صالحة (رقم موجب بمنزلتين كحدّ أقصى)",
          )
          .optional(),
        limit: z.number().int().min(1).max(2000).default(500),
        offset: z.number().int().min(0).default(0),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير ربحية أوامر الشغل");
      const branchId = scopedBranchId(ctx, input.branchId);
      return workOrderProfitability({
        from: input.from,
        to: input.to,
        branchId,
        laborRatePerHour: input.laborRatePerHour ?? null,
        limit: input.limit,
        offset: input.offset,
      });
    }),

  /** تقرير أوامر الشغل — توزيع الحالات + القنوات + ربحية المُسلَّم. manager + عزل الفرع. */
  workOrdersReport: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertCostAuthorized(ctx.user, "تقرير أوامر الشغل والتكلفة");
      const branchId = scopedBranchId(ctx, input.branchId);
      return getWorkOrdersReport({ from: input.from, to: input.to, branchId });
    }),

  /**
   * أداء المناديب / جهات التوصيل — لطلبات المتجر الإلكتروني (COD) خلال فترة بتاريخ الطلب:
   * المُسنَد/المُسلَّم/قيد التوصيل/المتعذّر + قيمة المُسلَّم + COD المُحصَّل + معدّل التعذّر + العهدة القائمة.
   * يكشف قيمة/تحصيل النقد ⇒ نفس بوّابة التقارير (reportViewerProcedure) + عزل الفرع بـscopedBranchId.
   */
  courierPerformance: reportsBranchScoped
    .input(
      z
        .object({
          from: ymdStr.optional(),
          to: ymdStr.optional(),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getCourierPerformance({
        from: input?.from,
        to: input?.to,
        branchId,
      });
    }),

  /** أعمار الإرساليات المفتوحة (١٠/٨) — نظير أعمار الذمم لعُهد المناديب: دلاء زمنية من تاريخ
   *  الإرسال بقيمة متبقّي COD لكل جهة. نفس بوّابة التقارير + عزل الفرع. */
  consignmentAging: reportsBranchScoped
    .input(
      z.object({ branchId: z.number().int().positive().optional() }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input?.branchId);
      return getConsignmentAging({ branchId });
    }),

  // ─────────────────────── تقارير مركز واتساب (S6، T6.1) ───────────────────────
  // الأربعة خلف reportViewerProcedure + عزل الفرع (بيانات أداء موظفين/كلفة حملات — خط §٦ الأحمر).
  // لا واجهة تستهلكها بعد (T6.2) — check:orphans سيُبلّغ عن يتمٍ متوقَّع حتى ذلك الحين.

  /** زمن أول رد P50/P90 + زمن الحل P50/P90 + التزام SLA + الحل من أول تواصل + معدّل إعادة الفتح،
   *  إجمالاً وتجميعاً حسب نوع المهمة (taskKind). الفترة = تاريخ إنشاء المهمة (createdAt). */
  whatsappTaskResponse: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return taskResponseReport({ from: input.from, to: input.to, branchId });
    }),

  /** أحجام العمل لكل موظف مُسنَد — **حِمل عمل لا مراقبة أداء** (لا عدّ رسائل/زمن اتصال، فقط
   *  إسناد/إنجاز/CSAT). الفترة = تاريخ إنشاء المهمة (createdAt). */
  whatsappAgentVolume: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return agentVolumeReport({ from: input.from, to: input.to, branchId });
    }),

  /** توزيع درجات CSAT (١-٥) + المتوسط + معدّل الاستجابة. الفترة = تاريخ طلب التقييم
   *  (csatRequestedAt) — عمداً لا createdAt، راجع تعليق whatsappReports.ts أعلى الملف. */
  whatsappCsat: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return csatReport({ from: input.from, to: input.to, branchId });
    }),

  /** قمع أداء الحملات التسويقية (أُرسل→سُلّم→قُرئ) لكل حملة ضمن الفترة + الكلفة التقديرية مقابل
   *  الفعلية. الفترة = تاريخ إنشاء الحملة (waBroadcasts.createdAt). */
  whatsappCampaignPerformance: reportsBranchScoped
    .input(
      z.object({
        from: ymdStr,
        to: ymdStr,
        branchId: z.number().int().positive().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = scopedBranchId(ctx, input.branchId);
      return campaignPerformanceReport({
        from: input.from,
        to: input.to,
        branchId,
      });
    }),

  /** مطابقة شهر/فرع + حالة بوابة ACTIVE الحيّة. التحميل الكسول يبقي هذا الراوتر الضخم مستقراً. */
  reconcile: adminProcedure
    .input(
      z
        .object({
          month: z
            .string()
            .regex(/^\d{4}-(0[1-9]|1[0-2])$/, "صيغة الشهر YYYY-MM")
            .optional(),
          branchId: z.number().int().positive().optional(),
        })
        .optional(),
    )
    .query(async ({ input }) => {
      const [{ reconcileDoubleEntry }, { canActivate }, { getOperationalAuditLogs }] = await Promise.all([
        import("../services/reconcileService"),
        import("../services/accounting/activationGate"),
        import("../services/reports/operationalAuditService"),
      ]);
      const month = input?.month ?? currentBaghdadMonth();
      const [details, doubleEntry, activation, operationalAudit] = await Promise.all([
        getFinancialReconciliationDetails(),
        reconcileDoubleEntry({ month, branchId: input?.branchId ?? null }),
        canActivate({ requireStatutoryCompliance: true }),
        getOperationalAuditLogs(input?.branchId ?? null),
      ]);
      return { ...details, doubleEntry, activation, operationalAudit };
    }),

  /** الانتقالات كلها مدققة؛ ACTIVE حصراً عبر البوابة، وOFF طوارئ بسببٍ إلزامي بلا حذف اليومية. */
  prepareDoubleEntryShadow: settingsAdminProcedure
    .input(
      z.object({
        allocations: z
          .array(
            z.object({
              role: z.enum([
                "CAPITAL",
                "RETAINED_EARNINGS",
                "OWNER_CURRENT",
                "LOAN_PAYABLE",
              ]),
              branchId: z.number().int().positive().nullable(),
              debit: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
              credit: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
            }),
          )
          .max(400)
          .default([]),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { prepareDoubleEntryShadowOpening } = await import(
        "../services/accounting/doubleEntrySettings"
      );
      return prepareDoubleEntryShadowOpening({
        actorId: ctx.user.id,
        allocations: input.allocations,
      });
    }),

  setDoubleEntryMode: settingsAdminProcedure
    .input(
      z.discriminatedUnion("target", [
        z.object({
          target: z.literal("SHADOW"),
          preparationToken: z.string().min(40).max(100_000),
          expectedOpeningHash: z.string().regex(/^[a-f0-9]{64}$/),
          allocations: z
            .array(
              z.object({
                role: z.enum([
                  "CAPITAL",
                  "RETAINED_EARNINGS",
                  "OWNER_CURRENT",
                  "LOAN_PAYABLE",
                ]),
                branchId: z.number().int().positive().nullable(),
                debit: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
                credit: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
              }),
            )
            .max(400),
        }),
        z.object({ target: z.literal("ACTIVE") }),
        z.object({
          target: z.literal("OFF"),
          reason: z.string().trim().min(10, "سبب الإيقاف مطلوب (10 أحرف على الأقل)").max(500),
        }),
      ]),
    )
    .mutation(async ({ input, ctx }) => {
      const [{ withTx }, { activateDoubleEntry, startDoubleEntryShadow, stopDoubleEntry }] =
        await Promise.all([
          import("../services/tx"),
          import("../services/accounting/doubleEntrySettings"),
        ]);
      return withTx(async (tx) => {
        if (input.target === "SHADOW") {
          return startDoubleEntryShadow(tx, {
            actorId: ctx.user.id,
            preparationToken: input.preparationToken,
            expectedOpeningHash: input.expectedOpeningHash,
            allocations: input.allocations,
            auditContext: ctx,
          });
        }
        if (input.target === "ACTIVE") {
          return activateDoubleEntry(tx, {
            actorId: ctx.user.id,
            auditContext: ctx,
          });
        }
        return stopDoubleEntry(tx, {
          actorId: ctx.user.id,
          reason: input.reason,
          auditContext: ctx,
        });
      });
    }),

  /** مرجع مصادقة محاسب بشري على سياسات الخرائط الملتبسة؛ حوكمة داخلية لا ادعاء معياري. */
  setDoubleEntryPolicyApproval: settingsAdminProcedure
    .input(
      z.discriminatedUnion("action", [
        z.object({
          action: z.literal("APPROVE"),
          reference: z.string().trim().min(10).max(255),
          accountantName: z.string().trim().min(3).max(150),
        }),
        z.object({
          action: z.literal("CLEAR"),
          reason: z.string().trim().min(10).max(500),
        }),
      ]),
    )
    .mutation(async ({ input, ctx }) => {
      const [txModule, settingsModule] = await Promise.all([
        import("../services/tx"),
        import("../services/accounting/doubleEntrySettings"),
      ]);
      return txModule.withTx(async (tx) =>
        input.action === "APPROVE"
          ? settingsModule.approveDoubleEntryPolicy(tx, {
              actorId: ctx.user.id,
              reference: input.reference,
              accountantName: input.accountantName,
              auditContext: ctx,
            })
          : settingsModule.clearDoubleEntryPolicyApproval(tx, {
              actorId: ctx.user.id,
              reason: input.reason,
              auditContext: ctx,
            }),
      );
    }),
});
