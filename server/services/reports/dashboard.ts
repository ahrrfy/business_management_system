// مقاييس لوحة التحكم (بطاقات المخزون المنخفض والذمم المتأخّرة + برنامج اليوم).
import { eq, sql } from "drizzle-orm";
import { users } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { money, toDbMoney } from "../money";
import { getReminderQueue } from "../arRemindersService";
import { getTodayNetSales } from "./todaySales";
import { canCrossBranches } from "@shared/predicates";
import { openBalanceExpr } from "@shared/predicates/openBalance";
import type { PermissionMap } from "@shared/permissions";
import { DEFAULT_DECISION_SLA_HOURS } from "@shared/decisionRegistry";
import { listDecisionInbox } from "../decisions";
import { financialCacheKey } from "../../realtime/financialCache";

/**
 * أعمدةُ مسند «الرصيد المفتوح» بالاسم المستعار `i` (نمطُ SQL الخامّ في هذا الملفّ) —
 * `openBalanceExpr` لا تستورد المخطّط عمداً فتقبل أيّ جزءِ SQL، ولذلك تصلح هنا كما تصلح
 * على جدول drizzle مباشرةً. ملاحظة: `CAST(… AS DECIMAL(15,2))` الذي تُضيفه لا أثرَ له رقمياً
 * على هذه الأعمدة (`decimal(15,2)` في المخطّط) — هو تثبيتٌ يمنع استنتاج `DOUBLE` حين يمرّ
 * المسند فوق عمودٍ عابرٍ من انضمامٍ يساريّ أو جدولٍ مشتقّ.
 */
const INVOICE_ALIAS_OPEN_BALANCE_COLS = {
  total: sql`i.total`,
  paidAmount: sql`i.paidAmount`,
  returnedTotal: sql`i.returnedTotal`,
};

import { createTtlCache } from "../../lib/ttlCache";

const dashboardTaskBriefCache = createTtlCache<
  string,
  { open: number; overdueInScope: number }
>({
  ttlMs: 30_000,
  maxEntries: 256,
});

async function computeMyTaskBriefCountsUncached(
  userId: number,
  overdueBranchId?: number | null,
): Promise<{ open: number; overdueInScope: number }> {
  const db = getDb();
  if (!db) return { open: 0, overdueInScope: 0 };
  try {
    const [u] = await db
      .select({
        id: users.id,
        branchId: users.branchId,
        role: users.role,
        isOwner: users.isOwner,
        isActive: users.isActive,
        permissionsOverride: users.permissionsOverride,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!u || u.isActive === false) return { open: 0, overdueInScope: 0 };
    const actorBranchId = u.branchId == null ? null : Number(u.branchId);
    const crossBranch = canCrossBranches({ role: u.role, isOwner: u.isOwner === true });
    const scopedBranch =
      overdueBranchId != null && (crossBranch || actorBranchId === overdueBranchId)
        ? overdueBranchId
        : undefined;
    const inbox = await listDecisionInbox(
      {
        userId: Number(u.id),
        branchId: actorBranchId,
        role: String(u.role),
        isOwner: u.isOwner === true,
        permissionsOverride: (u.permissionsOverride ?? null) as PermissionMap | null,
        crossBranch,
      },
      { branchId: scopedBranch, limit: 500 },
    );
    const overdueInScope = inbox.rows.filter((r) =>
      r.sla ? r.sla.breached : r.ageHours >= DEFAULT_DECISION_SLA_HOURS,
    ).length;
    return { open: inbox.total, overdueInScope };
  } catch {
    return { open: 0, overdueInScope: 0 };
  }
}

export async function getMyTaskBriefCounts(
  userId: number,
  overdueBranchId?: number | null,
  opts?: { skipCache?: boolean },
): Promise<{ open: number; overdueInScope: number }> {
  if (!Number.isInteger(userId) || userId <= 0) {
    return { open: 0, overdueInScope: 0 };
  }
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const shouldSkipCache = opts?.skipCache ?? isTest;
  if (shouldSkipCache) {
    return computeMyTaskBriefCountsUncached(userId, overdueBranchId);
  }
  const key = financialCacheKey(
    `taskBrief:${userId}:${overdueBranchId ?? "all"}`,
  );
  return dashboardTaskBriefCache.get(key, () =>
    computeMyTaskBriefCountsUncached(userId, overdueBranchId),
  );
}

export async function getMyOpenTasksCount(
  userId: number,
  overdueBranchId?: number | null,
): Promise<number> {
  return (await getMyTaskBriefCounts(userId, overdueBranchId)).open;
}

export interface DashboardMetricsResult {
  /** Explicit provenance health so fallback zeroes are never mistaken for measurements. */
  health: {
    status: "ok" | "degraded";
    sourceErrors: string[];
  };
  lowStockCount: number;
  /** مبيعات اليوم الصافية وعدد فواتيرها ضمن يوم بغداد ونطاق الفرع. */
  todaySales: { total: string; invoiceCount: number };
  overdueAR: { count: number; total: string };
  /** نبض المبيعات: مبيعات أمس مقابل معدّل آخر ٧ أيام + اتجاه (بطاقة شريط المقاييس، ٥/٧). */
  salesPulse: {
    /** مبيعات أمس (صافي = total − returnedTotal). */
    yesterday: string;
    /** معدّل المبيعات اليومي عبر آخر ٧ أيام مكتملة (المجموع ÷ ٧). */
    avg7d: string;
    /** اتجاه أمس مقابل المعدّل (نطاق ±٣٪ = flat لتفادي ضجيج الأرقام الصغيرة). */
    direction: "up" | "down" | "flat";
    /** نسبة التغيّر عن المعدّل (عدد صحيح، +/−؛ 0 حين لا مبيعات سابقة). */
    changePct: number;
  };
  /** برنامج اليوم — بطاقات فعل صباحية للمدير/الأدمن (٤/٧/٢٦). */
  morningBrief: {
    /** تذكيرات ذمم مستحقّة اليوم (≥٧ أيام + خارج تبريد ٧ أيام) — من `getReminderQueue`. */
    arRemindersDue: number;
    /** عملاء موعودون بالدفع اليوم (`isPromiseDue=true`) — يتصدّرون قائمة التذكيرات. */
    promisedToday: number;
    /** أوامر شغل متجاوزة `dueDate` وحالتها غير مُسلَّمة/ملغاة — تحتاج متابعة إنتاج. */
    overdueWorkOrders: number;
    /** مهامي المفتوحة (نظام المهام الموحّد S2) — مُسنَدة لمستخدم الطلب (`opts.userId`) وغير
     *  منتهية (لا RESOLVED/CANCELLED). صفرٌ حين لا `userId` (المستدعي لا يريد رقماً شخصياً). */
    myOpenTasks: number;
    /** مهام متأخّرة ضمن نطاق الفرع نفسه المُستعمَل لبقيّة هذه البطاقة (تشغيليّ — لا يتطلّب
     *  رؤية تقارير، بنفس منطق overdueWorkOrders). */
    overdueTasks: number;
  };
}

export type SharedDashboardMetrics = Omit<DashboardMetricsResult, "morningBrief"> & {
  morningBrief: Omit<DashboardMetricsResult["morningBrief"], "myOpenTasks">;
};

const dashboardSharedMetricsCache = createTtlCache<string, SharedDashboardMetrics>({
  ttlMs: 20_000,
  maxEntries: 100,
});

export function clearDashboardMetricsCache(): void {
  dashboardSharedMetricsCache.clear();
  dashboardTaskBriefCache.clear();
}

/**
 * مقاييس البطاقتين المعطّلتين في Dashboard.MetricsBar:
 *  - lowStockCount: متغيّرات تحت minStock (minStock>0) ضمن الفرع المُحدَّد (أو الكل إن null).
 *  - overdueAR: عدد ومجموع المتبقّي على فواتير PENDING/PARTIALLY_PAID أعمارها > ٣٠ يوماً.
 *  - morningBrief: ٣ بطاقات فعل صباحية (تذكيرات AR + وعود اليوم + أوامر شغل متأخّرة).
 * لا تطبّق صلاحيات/عزل فرع هنا — يقع ذلك على المستدعي (الراوتر) قبل تمرير `branchId`.
 */
export async function getDashboardMetrics(
  opts: {
    branchId?: number | null;
    /** أدرِج مدينِي الرصيد الافتتاحي (نطاق openingScope) في arRemindersDue/promisedToday — يقرّره
     *  المستدعي حسب دور المستخدم (أدمن حصراً؛ راجع reportsRouter.ts وmorningPushScheduler.ts). لا
     *  أثر إلا حين branchId=null أيضاً (هؤلاء المدينون بلا انتماء فرعيّ — عرض فرع محدَّد يبقى بلا تغيير). */
    includeOpeningBalance?: boolean;
    /** أدرِج الأرقام المالية (AR/إيراد): overdueAR + salesPulse + عدّادا برنامج اليوم AR
     *  (arRemindersDue/promisedToday). يقرّره المستدعي بـ`canViewReports` — أدوار reports=NONE
     *  (كاشير/مخزن/فنّي/مندوب) تتلقّى أصفاراً محايدة لا الأرقام الحقيقية (تدقيق ١٧/٧، تسريب
     *  dashboardMetrics). الافتراضي `true` للتوافق مع المستدعين المُتحقَّق منهم (المجدول/التنفيذيّة).
     *  lowStockCount وoverdueWorkOrders تشغيليّان ⇒ يُحسبان دائماً بلا تقييد. */
    includeFinancials?: boolean;
    /** احسب تجميع مبيعات اليوم عند طلب سطحٍ يستهلكه فعلاً. يبقى false افتراضياً حتى لا نضيف
     *  استعلاماً إلى مستدعي الإشعارات/التنفيذيّة اللذين يملكان مسارهما المخصّص. */
    includeTodaySales?: boolean;
    /** مستخدم الطلب — يُستعمل حصراً لحساب `morningBrief.myOpenTasks` الشخصي. الراوتر الحيّ
     *  والتنفيذيّة يمرّرانه؛ غيابه عند المستدعي المجدول يُبقي الرقم صفراً. */
    userId?: number | null;
    /** تجاوز كاش الذاكرة عمداً (يُستعمل في الاختبارات الدقيقة أو عند التحديث القسري). */
    skipCache?: boolean;
  } = {}
): Promise<DashboardMetricsResult> {
  const includeFinancials = opts.includeFinancials ?? true;
  const includeTodaySales = opts.includeTodaySales ?? false;
  const includeOpeningBalance = opts.includeOpeningBalance ?? false;
  const branchId = opts.branchId ?? null;

  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const shouldSkipCache = opts.skipCache ?? isTest;

  const cacheKey = financialCacheKey(`${branchId ?? "all"}:${includeOpeningBalance ? 1 : 0}:${includeFinancials ? 1 : 0}:${includeTodaySales ? 1 : 0}`);

  const sharedPromise = shouldSkipCache
    ? fetchSharedDashboardMetrics(branchId, includeOpeningBalance, includeFinancials, includeTodaySales)
    : dashboardSharedMetricsCache.get(cacheKey, () =>
        fetchSharedDashboardMetrics(branchId, includeOpeningBalance, includeFinancials, includeTodaySales),
      );

  const [shared, taskBrief] = await Promise.all([
    sharedPromise,
    opts.userId != null
      ? getMyTaskBriefCounts(opts.userId, branchId, {
          skipCache: opts.skipCache,
        })
      : Promise.resolve({ open: 0, overdueInScope: 0 }),
  ]);

  return {
    ...shared,
    morningBrief: {
      ...shared.morningBrief,
      myOpenTasks: taskBrief.open,
      overdueTasks: taskBrief.overdueInScope || shared.morningBrief.overdueTasks,
    },
  };
}

async function fetchSharedDashboardMetrics(
  branchId: number | null,
  includeOpeningBalance: boolean,
  includeFinancials: boolean,
  includeTodaySales: boolean,
): Promise<SharedDashboardMetrics> {
  const db = getDb();
  if (!db) {
    return {
      health: { status: "degraded", sourceErrors: ["database"] },
      lowStockCount: 0,
      todaySales: { total: toDbMoney(money(0)), invoiceCount: 0 },
      overdueAR: { count: 0, total: toDbMoney(money(0)) },
      salesPulse: { yesterday: toDbMoney(money(0)), avg7d: toDbMoney(money(0)), direction: "flat", changePct: 0 },
      morningBrief: { arRemindersDue: 0, promisedToday: 0, overdueWorkOrders: 0, overdueTasks: 0 },
    };
  }
  const sourceErrors: string[] = [];
  const branchFilterStock = branchId == null ? sql`` : sql`AND bs.branchId = ${branchId}`;
  const branchFilterInv = branchId == null ? sql`` : sql`AND i.branchId = ${branchId}`;
  const branchFilterAe = branchId == null ? sql`` : sql`AND ae.branchId = ${branchId}`;
  const branchFilterWo = branchId == null ? sql`` : sql`AND wo.branchId = ${branchId}`;

  // مبيعات اليوم من التعريف التشغيلي الحاكم نفسه المستعمل في المسارات التنفيذية والموبايل.
  // التجميع خادميّ بلا limit، وحدود اليوم هي يوم بغداد المدني لا تاريخ جهاز المستخدم.
  let todaySales: DashboardMetricsResult["todaySales"] = {
    total: toDbMoney(money(0)),
    invoiceCount: 0,
  };
  if (includeFinancials && includeTodaySales) try {
    const current = await getTodayNetSales(branchId ?? undefined);
    todaySales = { total: current.total, invoiceCount: current.invoiceCount };
  } catch {
    sourceErrors.push("todaySales");
  }

  const lowRows = await db.execute(sql`
    SELECT COUNT(*) AS c
    FROM branchStock bs
    INNER JOIN productVariants v ON v.id = bs.variantId
    INNER JOIN products p ON p.id = v.productId
    LEFT JOIN variantBranchThresholds vbt ON vbt.variantId = v.id AND vbt.branchId = bs.branchId
    WHERE COALESCE(vbt.minStock, v.minStock) > 0
      AND bs.quantity <= COALESCE(vbt.minStock, v.minStock)
      AND v.isActive = TRUE
      AND p.isActive = TRUE
      AND p.isService = FALSE
      ${branchFilterStock}
  `);
  const lowData = (lowRows as any)[0] ?? lowRows;
  const lowStockCount = Number(
    (Array.isArray(lowData) ? lowData[0]?.c : 0) ?? 0
  );

  // overdueAR ماليّ ⇒ يُحسب فقط لمن يملك رؤية التقارير. غير المخوّل يتلقّى صفراً محايداً (لا الرقم
  // الحقيقي) — يُغلق تسريب الـendpoint لأدوار reports=NONE مع إبقاء اللوحة متاحة (lowStock).
  let arRow: { c?: number | string; t?: string } | null = null;
  if (includeFinancials) {
    const arRows = await db.execute(sql`
      SELECT
        COUNT(*) AS c,
        CAST(COALESCE(SUM(${openBalanceExpr(INVOICE_ALIAS_OPEN_BALANCE_COLS, "COLLECTIBLE")}), 0) AS CHAR) AS t
      FROM invoices i
      -- ⚠️ قائمةٌ بيضاء أضيقُ من «غير ميتة» (تُسقِط CONFIRMED) — تُرِكت كما هي: توسيعُها يرفع
      -- بطاقةَ «الذمم المتأخّرة» في اللوحة ⇒ قرارُ سياسة لا توحيدُ مسند (جرد الانحراف، بند د).
      WHERE i.invoiceStatus IN ('PENDING', 'PARTIALLY_PAID')
        -- S2 (٢٩/٦/٢٦): مطابق DATEDIFF(NOW(),invoiceDate)>30 تماماً (DATEDIFF يتجاهل الوقت، TZ=UTC) لكنه قابل للفهرسة.
        AND i.invoiceDate < DATE_SUB(UTC_DATE(), INTERVAL 30 DAY)
        ${branchFilterInv}
    `);
    const arData = (arRows as any)[0] ?? arRows;
    arRow = Array.isArray(arData) ? arData[0] : null;
  }

  // برنامج اليوم — تذكيرات AR وعدد الموعودين اليوم (يعيد استخدام getReminderQueue الذي يطبّق
  // منطق ≥٧ أيام + تبريد ٧ + وعد اليوم). العزل عبر الفرع (يمرَّر عبر opts.branchId).
  // حين branchId=null (مرتفع يرى الكل) ⇒ getReminderQueue تجمع كل الفروع — مثل بقية عدّادات
  // هذه الحمولة (lowStock/overdueAR/overdueWorkOrders). (مراجعة ٥/٧: كان `?? 1` يثبّت العدّادين
  // على الفرع ١ صامتاً فيناقض التعليق والشاشة المرتبطة.)
  //
  // ⚠️ getReminderQueue لا تُرجع الوعود المستقبلية (promisedDate > اليوم مُستبعَد) — الحقل
  // promisedToday يعدّ فقط الوعود المستحقّة اليوم (isPromiseDue=true).
  let arRemindersDue = 0;
  let promisedToday = 0;
  // عدّادا برنامج اليوم AR ماليّان (ذمم مستحقّة/موعودة) ⇒ محجوبان عن reports=NONE. الواجهة تُخفي
  // بانر برنامج اليوم أصلاً عن غير المدير، وهذا يُغلق تسريب الـAPI أيضاً (دفاع بالطبقتين).
  if (includeFinancials) try {
    const queue = await getReminderQueue({ branchId });
    arRemindersDue = queue.length;
    promisedToday = queue.filter((r) => r.isPromiseDue).length;
    // gap-audit ٥/٧ (HIGH): مدينو الرصيد الافتتاحي (قرار مالك PR #142 — أدرِجهم للمتابعة) كانوا
    // غائبين كلياً عن هذين العدّادين رغم أنهما القناتان اليوميّتان المصمَّمتان خصيصاً لهذا الغرض.
    // نضيفهم فقط حين المستدعي طلب ذلك صراحةً (includeOpeningBalance — الأدمن حصراً، مطابقةً لحصر
    // openingScope في الراوتر) وفي العرض المجمَّع فقط (لا انتماء فرعيّ لهؤلاء المدينين).
    if (includeOpeningBalance && branchId == null) {
      const openingQueue = await getReminderQueue({ branchId: null, openingOnly: true });
      arRemindersDue += openingQueue.length;
      promisedToday += openingQueue.filter((r) => r.isPromiseDue).length;
    }
  } catch {
    sourceErrors.push("receivableReminders");
    // فشل استعلام queue لا يجب أن يُسقط لوحة التحكم — نُعيد أصفاراً وتظهر بقية البطاقات.
  }

  // أوامر شغل متأخّرة: dueDate < UTC_DATE() وحالة نشطة (لا DELIVERED/CANCELLED).
  // القيمة الافتراضية 0 حين لا مصفوفة (احتراز مبالغ فيه — الاستعلام دائماً يُرجع صفّاً).
  const woRows = await db.execute(sql`
    SELECT COUNT(*) AS c
    FROM workOrders wo
    WHERE wo.workOrderStatus NOT IN ('DELIVERED', 'CANCELLED')
      AND NOT (
        wo.workOrderStatus = 'READY'
        AND (
          EXISTS (
            SELECT 1 FROM deliveryConsignments dc_wo
            WHERE dc_wo.workOrderId = wo.id
              AND dc_wo.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
          )
          OR (
            wo.invoiceId IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM deliveryConsignments dc_inv
              WHERE dc_inv.invoiceId = wo.invoiceId
                AND dc_inv.consignmentStatus NOT IN ('CANCELLED', 'RETURNED')
            )
          )
        )
      )
      AND wo.dueDate IS NOT NULL
      AND wo.dueDate < UTC_DATE()
      ${branchFilterWo}
  `);
  const woData = (woRows as any)[0] ?? woRows;
  const overdueWorkOrders = Number(
    (Array.isArray(woData) ? woData[0]?.c : 0) ?? 0
  );

  const overdueTasks = 0;

  // نبض المبيعات: مبيعات أمس (صافي = total − returnedTotal، غير الملغاة) مقابل معدّل آخر ٧ أيام
  // مكتملة (D-7..D-1، بلا اليوم الجاري غير المكتمل). العزل عبر الفرع. avg = مجموع النافذة ÷ ٧
  // (أيام بلا مبيعات تُخفّض المعدّل — تعريف «معدّل ٧ أيام» الحرفيّ). فشل الاستعلام لا يُسقط اللوحة.
  // نبض المبيعات رقمُ إيرادٍ ⇒ محجوب عن reports=NONE. الأصفار الافتراضية تُبقي البطاقة مُخفاة على
  // الواجهة (hasBaseline=false حين avg7d=0) — مطابقةً لسلوك «لا مبيعات سابقة» القائم.
  let salesPulse: DashboardMetricsResult["salesPulse"] = {
    yesterday: toDbMoney(money(0)), avg7d: toDbMoney(money(0)), direction: "flat", changePct: 0,
  };
  if (includeFinancials) try {
    const spRows = await db.execute(sql`
      SELECT
        CAST(COALESCE(SUM(CASE WHEN ae.entryDate = DATE_SUB(UTC_DATE(), INTERVAL 1 DAY) THEN ae.revenue ELSE 0 END), 0) AS CHAR) AS yday,
        CAST(COALESCE(SUM(ae.revenue), 0) AS CHAR) AS last7
      FROM accountingEntries ae
      WHERE ae.entryType IN ('SALE', 'RETURN')
        AND (ae.entryType <> 'RETURN' OR ae.supplierId IS NULL)
        AND ae.entryDate >= DATE_SUB(UTC_DATE(), INTERVAL 7 DAY)
        AND ae.entryDate < UTC_DATE()
        ${branchFilterAe}
    `);
    const spData = (spRows as any)[0] ?? spRows;
    const spRow = Array.isArray(spData) ? spData[0] : null;
    const yday = money(spRow?.yday ?? 0);
    const avg = money(spRow?.last7 ?? 0).div(7);
    let direction: "up" | "down" | "flat" = "flat";
    let changePct = 0;
    if (avg.gt(0)) {
      changePct = Math.round(yday.sub(avg).div(avg).times(100).toNumber());
      direction = changePct > 3 ? "up" : changePct < -3 ? "down" : "flat";
    }
    salesPulse = { yesterday: toDbMoney(yday), avg7d: toDbMoney(avg), direction, changePct };
  } catch {
    sourceErrors.push("salesPulse");
    // فشل استعلام نبض المبيعات لا يجب أن يُسقط لوحة التحكم — نُبقي الأصفار الافتراضية.
  }

  return {
    health: { status: sourceErrors.length ? "degraded" : "ok", sourceErrors },
    lowStockCount,
    todaySales,
    overdueAR: {
      count: Number(arRow?.c ?? 0),
      total: toDbMoney(money(arRow?.t ?? 0)),
    },
    salesPulse,
    morningBrief: { arRemindersDue, promisedToday, overdueWorkOrders, overdueTasks },
  };
}
