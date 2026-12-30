// جدولة إشعار «برنامج اليوم» الصباحي — cron يومي ينشئ إشعاراً دائماً لكل مدير/مالك فعّال.
//
// القرارات:
//   • التوقيت: افتراضياً `0 4 * * *` UTC = 07:00 بغداد (افتتاح المتجر). قابل للتخصيص بـMORNING_PUSH_CRON.
//   • الجمهور: admin + manager فقط (مطابق RBAC لوحة MorningBrief في Dashboard.tsx).
//   • النطاق: فرع الحساب؛ وللأدمن بلا فرع نستخدم أول فرع فعّال، مطابقاً لشاشة التنفيذ.
//   • idempotency: appNotifications.eventKey يومي لكل مستخدم ⇒ لا تكرار عند إعادة التشغيل/تعدد العمال.
//   • الحدّ الأدنى: إن كان total=0 لهذا المستخدم ⇒ نتخطّى (لا نُشتّت بلا سبب — يطابق سلوك MorningBrief).
//   • القنوات: صندوق التطبيق + Web Push المتين + FCM الأصلي؛ عدم وجود VAPID لا يلغي الصندوق الداخلي.
import cron, { type ScheduledTask } from "node-cron";
import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { branches, payrollObligations, pushDailyClaim, users } from "../../drizzle/schema";
import { getDb } from "../db";
import { logger } from "../logger";
import { isBackgroundOperationActive, runBackgroundJob } from "../lib/backgroundJobRunner";
import { getDashboardMetrics } from "./reports/dashboard";
import { createAppNotification } from "./appNotificationService";
import { baghdadToday } from "./businessDay";
import { applyDueEmployeeTransfersTx } from "./employeeTransferService";
import { getExpiringDocumentsAlerts } from "./employeeDocumentService";
import { getProbationAlerts } from "./employeeContractService";
import { withTx } from "./tx";
import { notifyAnnualZakatDue } from "./zakatSadaqah/zakatReminder";

export async function notifyExpiringHrDocumentsAndProbation(
  now = new Date(),
): Promise<{ created: number; skippedAlreadySent: number }> {
  const db = getDb();
  if (!db) return { created: 0, skippedAlreadySent: 0 };
  const today = baghdadToday(now);
  const [docs, probations] = await Promise.all([
    getExpiringDocumentsAlerts(365, null),
    getProbationAlerts(15, null),
  ]);
  const activeDocs = docs.filter(
    (d) => d.daysRemaining <= Number(d.alertDaysBefore ?? 30),
  );
  if (activeDocs.length === 0 && probations.length === 0) {
    return { created: 0, skippedAlreadySent: 0 };
  }

  const recipients = await db
    .select({
      id: users.id,
      role: users.role,
      branchId: users.branchId,
      isOwner: users.isOwner,
    })
    .from(users)
    .where(
      and(
        eq(users.isActive, true),
        or(
          inArray(users.role, ["admin", "manager"]),
          eq(users.isOwner, true),
        ),
      ),
    );

  let created = 0;
  let skippedAlreadySent = 0;
  for (const recipient of recipients) {
    const isCompanyScope = recipient.isOwner || recipient.role === "admin";
    const scopedBranch = isCompanyScope
      ? null
      : recipient.branchId != null
        ? Number(recipient.branchId)
        : null;
    if (!isCompanyScope && scopedBranch == null) continue;
    const recipientDocs =
      scopedBranch == null
        ? activeDocs
        : activeDocs.filter((d) => Number(d.branchId) === scopedBranch);
    const recipientProbations =
      scopedBranch == null
        ? probations
        : probations.filter((p) => Number(p.branchId) === scopedBranch);
    if (recipientDocs.length === 0 && recipientProbations.length === 0) {
      continue;
    }
    const parts: string[] = [];
    if (recipientDocs.length > 0) {
      parts.push(`${recipientDocs.length} مستند رسمي منتهٍ أو قارب الانتهاء`);
    }
    if (recipientProbations.length > 0) {
      parts.push(`${recipientProbations.length} عقد ضمن نهاية فترة التجربة`);
    }
    const outcome = await createAppNotification({
      userId: recipient.id,
      kind: "SYSTEM",
      family: "ADMIN",
      title: "تنبيهات صلاحية وثائق وعقود الموظفين",
      body: isCompanyScope
        ? `${parts.join(" · ")} — راجع ملفات الموظفين لاتخاذ الإجراء.`
        : `${parts.join(" · ")} في فرعك — راجع ملفات الموظفين لاتخاذ الإجراء.`,
      route: "/hr?tab=employees",
      eventKey: `hr-expiry-probation:${today}:${recipient.id}`,
      entityType: "employeeDocument",
      requiresAction: true,
      lockScreenSafe: true,
    });
    if (outcome.created) created++;
    else skippedAlreadySent++;
  }
  return { created, skippedAlreadySent };
}

export async function notifyUpcomingPayrollDue(
  now = new Date(),
): Promise<{ created: number; skippedAlreadySent: number }> {
  const db = getDb();
  if (!db) return { created: 0, skippedAlreadySent: 0 };
  const tomorrow = baghdadToday(new Date(now.getTime() + 24 * 60 * 60 * 1_000));
  const dueRows = await db
    .select({
      branchId: payrollObligations.branchIdSnapshot,
      count: sql<number>`COUNT(*)`,
    })
    .from(payrollObligations)
    .where(and(
      eq(payrollObligations.kind, "SALARY_NET"),
      inArray(payrollObligations.status, ["OPEN", "PARTIAL"]),
      eq(payrollObligations.dueDate, tomorrow),
      sql`${payrollObligations.remainingAmount} > 0`,
    ))
    .groupBy(payrollObligations.branchIdSnapshot);

  let totalDueCount = 0;
  const dueByBranch = new Map<number, number>();
  for (const row of dueRows) {
    const cnt = Number(row.count ?? 0);
    totalDueCount += cnt;
    if (row.branchId != null) {
      dueByBranch.set(Number(row.branchId), cnt);
    }
  }
  if (totalDueCount === 0) return { created: 0, skippedAlreadySent: 0 };

  const recipients = await db
    .select({
      id: users.id,
      role: users.role,
      branchId: users.branchId,
      isOwner: users.isOwner,
    })
    .from(users)
    .where(and(
      eq(users.isActive, true),
      or(inArray(users.role, ["admin", "manager"]), eq(users.isOwner, true)),
    ));

  const eligibleRecipients = recipients
    .map((recipient) => {
      const isCompanyScope =
        recipient.isOwner || recipient.role === "admin";
      const dueCount = isCompanyScope
        ? totalDueCount
        : recipient.branchId != null
          ? (dueByBranch.get(Number(recipient.branchId)) ?? 0)
          : 0;
      return {
        ...recipient,
        isCompanyScope,
        dueCount,
      };
    })
    .filter((r) => r.dueCount > 0);

  const outcomes = await Promise.all(eligibleRecipients.map((recipient) =>
    createAppNotification({
      userId: recipient.id,
      kind: "SYSTEM",
      family: "ADMIN",
      title: "رواتب مستحقة غداً",
      body: recipient.isCompanyScope
        ? `${recipient.dueCount} التزام رواتب مفتوح يستحق غداً ويحتاج التجهيز.`
        : `${recipient.dueCount} التزام رواتب مفتوح لفرعك يستحق غداً ويحتاج المتابعة.`,
      route: recipient.isCompanyScope ? "/hr/payroll" : "/hr?tab=employees",
      eventKey: `payroll-due-tomorrow:${tomorrow}:${recipient.id}`,
      entityType: "payrollObligation",
      requiresAction: true,
      // عدد الالتزامات فقط؛ لا مبالغ ولا أسماء موظفين خارج التطبيق.
      lockScreenSafe: true,
    }),
  ));
  return outcomes.reduce(
    (sum, outcome) => ({
      created: sum.created + (outcome.created ? 1 : 0),
      skippedAlreadySent: sum.skippedAlreadySent + (outcome.created ? 0 : 1),
    }),
    { created: 0, skippedAlreadySent: 0 },
  );
}

type MorningBriefCounts = {
  arRemindersDue: number;
  promisedToday: number;
  overdueWorkOrders: number;
};

/** الصياغة العربية للجسم — أعداد فقط (يظهر في شريط إشعارات النظام، بلا أسماء عملاء). */
function buildBody(counts: MorningBriefCounts, total: number): string {
  const parts: string[] = [];
  if (counts.arRemindersDue > 0) {
    const promiseNote = counts.promisedToday > 0 ? ` (منها ${counts.promisedToday} موعود اليوم)` : "";
    parts.push(`${counts.arRemindersDue} تذكير${promiseNote}`);
  } else if (counts.promisedToday > 0) {
    parts.push(`${counts.promisedToday} موعود اليوم`);
  }
  if (counts.overdueWorkOrders > 0) parts.push(`${counts.overdueWorkOrders} أمر شغل متأخّر`);
  return `${total} بند للمتابعة${parts.length > 0 ? ": " + parts.join("، ") : ""}`;
}

/** الرابط الأنسب للإشعار حسب ما هو مُستحقّ فعلاً (gap-audit ٥/٧ item 10) — كان مُثبَّتاً على
 *  /dashboard دائماً رغم أنّ محتوى الإشعار غالباً تذكير ذمم أو أمر شغل متأخّر تحديداً؛ الآن يوجّه
 *  المستخدم مباشرةً لشاشة العمل ذات الصلة بدل تحويلة إضافية عبر لوحة التحكم.
 *  الأولوية: تذكيرات AR/وعد اليوم (الأكثر إلحاحاً مالياً) > أوامر شغل متأخّرة > /dashboard. */
function pickMorningBriefUrl(counts: MorningBriefCounts, branchId: number): string {
  if (counts.arRemindersDue > 0 || counts.promisedToday > 0) return "/reports/ar-reminders";
  if (counts.overdueWorkOrders > 0) return `/work-orders?branch=${branchId}`;
  return "/";
}

/** نتيجة تشغيل واحدة — للاستعمال في السجلّ والاختبار. */
export interface MorningPushRunResult {
  candidates: number;
  sent: number;
  skippedAlreadySent: number;
  skippedEmpty: number;
  goneRevoked: number;
  failed: number;
}

/**
 * دورة إرسال واحدة — تُستعمل من cron ومن الاختبار (يمكن استدعاؤها يدوياً).
 * تُرجع تفصيلاً كافياً للتشخيص. أخطاء الإرسال الفردية لا تُوقف الدورة.
 */
export async function runMorningBriefPush(): Promise<MorningPushRunResult> {
  if (!isBackgroundOperationActive("morning_push")) {
    const runs = await runBackgroundJob("morning_push", runMorningBriefPush);
    return runs.reduce<MorningPushRunResult>(
      (sum, run) => ({
        candidates: sum.candidates + run.candidates,
        sent: sum.sent + run.sent,
        skippedAlreadySent: sum.skippedAlreadySent + run.skippedAlreadySent,
        skippedEmpty: sum.skippedEmpty + run.skippedEmpty,
        goneRevoked: sum.goneRevoked + run.goneRevoked,
        failed: sum.failed + run.failed,
      }),
      { candidates: 0, sent: 0, skippedAlreadySent: 0, skippedEmpty: 0, goneRevoked: 0, failed: 0 },
    );
  }
  const result: MorningPushRunResult = {
    candidates: 0, sent: 0, skippedAlreadySent: 0, skippedEmpty: 0, goneRevoked: 0, failed: 0,
  };
  const db = getDb();
  if (!db) return result;

  // كل مدير/مالك فعّال مرشّح، حتى إن لم يسجّل Web Push: الإشعار الدائم يظهر داخل النظام،
  // ويدفعه صندوق Android الأصلي إن كان الجهاز مسجّلاً. قصر الجمهور على المشتركين كان يجعل
  // التنبيه الإداري يختفي تماماً من صندوق المدير نفسه.
  const candidates = await db
    .select({
      userId: users.id,
      role: users.role,
      branchId: users.branchId,
      isOwner: users.isOwner,
    })
    .from(users)
    .where(
      and(
        or(inArray(users.role, ["admin", "manager"]), eq(users.isOwner, true)),
        eq(users.isActive, true),
      ),
    );
  result.candidates = candidates.length;

  const needsAllBranches = candidates.some((candidate) =>
    (candidate.role === "admin" || candidate.isOwner) && candidate.branchId == null,
  );
  const activeBranches = needsAllBranches
    ? await db
        .select({ id: branches.id })
        .from(branches)
        .where(eq(branches.isActive, true))
        .orderBy(asc(branches.id))
    : [];

  // العدّادات مشتركة بين مستخدمي الفرع نفسه؛ التخزين حسب الفرع يمنع N+1 ويحافظ على نطاق التنفيذ.
  const metricsCache = new Map<number, Awaited<ReturnType<typeof getDashboardMetrics>>>();
  async function metricsFor(branchId: number) {
    let m = metricsCache.get(branchId);
    if (!m) {
      m = await getDashboardMetrics({ branchId });
      metricsCache.set(branchId, m);
    }
    return m;
  }

  const claimDay = baghdadToday();
  for (const { userId, role, branchId, isOwner } of candidates) {
    try {
      let counts: MorningBriefCounts;
      let actionBranchId: number | undefined;
      if (branchId != null) {
        actionBranchId = branchId;
        const m = await metricsFor(branchId);
        counts = { ...m.morningBrief };
      } else if (role === "admin" || isOwner) {
        if (activeBranches.length === 0) {
          result.skippedEmpty++;
          continue;
        }
        counts = { arRemindersDue: 0, promisedToday: 0, overdueWorkOrders: 0 };
        for (const b of activeBranches) {
          const m = await metricsFor(Number(b.id));
          counts.arRemindersDue += m.morningBrief.arRemindersDue;
          counts.promisedToday += m.morningBrief.promisedToday;
          counts.overdueWorkOrders += m.morningBrief.overdueWorkOrders;
          if (
            actionBranchId == null &&
            (m.morningBrief.arRemindersDue > 0 ||
              m.morningBrief.promisedToday > 0 ||
              m.morningBrief.overdueWorkOrders > 0)
          ) {
            actionBranchId = Number(b.id);
          }
        }
        actionBranchId = actionBranchId ?? Number(activeBranches[0]!.id);
      } else {
        result.skippedEmpty++;
        continue;
      }
      const hasAnything =
        counts.arRemindersDue > 0 ||
        counts.promisedToday > 0 ||
        counts.overdueWorkOrders > 0;
      if (!hasAnything) {
        result.skippedEmpty++;
        continue;
      }
      const total =
        (counts.arRemindersDue > 0 ? counts.arRemindersDue : counts.promisedToday) +
        counts.overdueWorkOrders;
      const notification = await createAppNotification({
        userId,
        kind: "SYSTEM",
        family: "ADMIN",
        title: "برنامج اليوم — الرؤية العربية",
        body: buildBody(counts, total),
        route: pickMorningBriefUrl(counts, actionBranchId),
        eventKey: `morning-brief:${claimDay}:${userId}`,
        entityType: "morningBrief",
        requiresAction: true,
        // الحمولة أعداد تشغيلية فقط، بلا أسماء أو مبالغ؛ وافقنا على إظهارها كاملة خارج التطبيق.
        lockScreenSafe: true,
      });
      if (notification.created) result.sent++;
      else result.skippedAlreadySent++;
    } catch (err) {
      // فشل مستخدم واحد لا يوقف البقيّة (idempotency log يمنع الازدواج الغد).
      logger.warn({ err, userId }, "morningPush: فشل إرسال إشعار برنامج اليوم لمستخدم");
      result.failed++;
    }
  }
  try {
    const payroll = await notifyUpcomingPayrollDue();
    result.sent += payroll.created;
    result.skippedAlreadySent += payroll.skippedAlreadySent;
  } catch (err) {
    logger.warn({ err }, "morningPush: فشل إشعار استحقاق الرواتب");
    result.failed++;
  }
  try {
    const zakatReminder = await notifyAnnualZakatDue();
    result.sent += zakatReminder.created;
    result.skippedAlreadySent += zakatReminder.skippedAlreadySent;
  } catch (err) {
    logger.warn({ err }, "morningPush: فشل إشعار تذكير الزكاة");
    result.failed++;
  }
  try {
    const hrAlerts = await notifyExpiringHrDocumentsAndProbation();
    result.sent += hrAlerts.created;
    result.skippedAlreadySent += hrAlerts.skippedAlreadySent;
  } catch (err) {
    logger.warn({ err }, "morningPush: فشل إشعار تنبيهات وثائق وعقود الموظفين");
    result.failed++;
  }
  try {
    const pruneCutoff = baghdadToday(new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000));
    await db.delete(pushDailyClaim).where(lt(pushDailyClaim.claimDay, pruneCutoff));
  } catch (err) {
    logger.warn({ err }, "morningPush: تعذّر تقليم سجل pushDailyClaim التاريخي");
  }
  try {
    await withTx((tx) => applyDueEmployeeTransfersTx(tx));
  } catch (err) {
    logger.warn({ err }, "morningPush: تعذّر تطبيق تنقلات الموظفين المستحقة");
  }
  return result;
}

let cronTask: ScheduledTask | null = null;
let cronInFlight = false;

/** تشغيل الجدولة عند إقلاع الخادم. آمنة الاستدعاء مرّتين (تُوقف السابقة أولاً). */
export function startMorningPushCron(): void {
  // لا cron في بيئة الاختبار (يُسبّب تسريب مؤقّتات ⇒ vitest يعلق).
  if (process.env.NODE_ENV === "test") return;
  const cronExpr = process.env.MORNING_PUSH_CRON || "0 4 * * *"; // 04:00 UTC = 07:00 بغداد
  if (!cron.validate(cronExpr)) {
    logger.error({ cronExpr }, "[push] MORNING_PUSH_CRON غير صالح");
    return;
  }
  if (cronTask) cronTask.stop();
  cronTask = cron.schedule(
    cronExpr,
    async () => {
      if (cronInFlight) {
        logger.warn("[push] morning brief cron skipped because previous run is still active");
        return;
      }
      cronInFlight = true;
      try {
        const r = await runMorningBriefPush();
        logger.info(
          {
            candidates: r.candidates,
            sent: r.sent,
            skippedAlreadySent: r.skippedAlreadySent,
            skippedEmpty: r.skippedEmpty,
            goneRevoked: r.goneRevoked,
            failed: r.failed,
          },
          "[push] morning brief completed",
        );
      } catch (e) {
        logger.error({ err: e }, "[push] morning brief cron threw");
      } finally {
        cronInFlight = false;
      }
    },
    { timezone: "UTC" },
  );
  logger.info({ cronExpr }, "[push] scheduler started (UTC)");
}

/** للاختبار فقط — يوقف الجدولة النشطة (نظافة). */
export function stopMorningPushCron(): void {
  if (cronTask) {
    cronTask.stop();
    cronTask = null;
  }
}
