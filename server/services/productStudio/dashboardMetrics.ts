import { assertStudioOperationBinding, hasStudioManagementOperationsTx } from "../authorization/studioOperationAuthority";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, like, lt, lte, notInArray, or, sql } from "drizzle-orm";
import { appNotifications, auditLogs, productImageJobs, productImages, productStudioCampaignAssignees, productStudioCampaigns, productUnits, productVariants, products, users } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import type { PermissionMap } from "@shared/permissions";
import { hasModuleAccess } from "@shared/permissions";
import { normalizeSearchText } from "@shared/searchNormalize";
import { escLike } from "../../lib/sqlLike";
import { requireDb, withTx } from "../tx";
import { isImageStoreOperational } from "../../lib/imageStore";
import { inventoryProductImageUrl } from "../../imageRoute";
import { logger } from "../../logger";
import { canCrossBranches } from "../../lib/branchAuthority";
import { utcDayStart, utcNextDayStart } from "../businessDay";
import { createAppNotification } from "../appNotificationService";
import { CYCLE_SAMPLE_LIMIT, CYCLE_WINDOW_DAYS, DUE_REMINDER_SCAN_LIMIT, type ProductStudioActor, type StudioPriority, type StudioStatus } from "./types";
import {
  campaignScopeCondition,
  countMissingStudioProducts,
  isManager,
  isRoutineStudioRecipient,
  loadCampaign,
  studioAssignedEventKey,
  studioRejectedEventKey,
} from "./shared";

export async function getStudioCampaignBoard(actor: ProductStudioActor, campaignId: number) {
  assertStudioOperationBinding(actor, "productStudio.campaignBoard");
  const campaign = await loadCampaign(actor, campaignId);
  const db = requireDb();
  const scope = eq(productImageJobs.campaignId, campaignId);
  const [counts] = await db
    .select({
      queued: sql<number>`sum(case when ${productImageJobs.status} = 'ASSIGNED' and ${productImageJobs.assignedTo} is null then 1 else 0 end)`,
      inProgress: sql<number>`sum(case when ${productImageJobs.status} in ('ASSIGNED','IN_PROGRESS') and ${productImageJobs.assignedTo} is not null then 1 else 0 end)`,
      awaitingReview: sql<number>`sum(case when ${productImageJobs.status} = 'PENDING_REVIEW' then 1 else 0 end)`,
      needsFix: sql<number>`sum(case when ${productImageJobs.status} = 'REJECTED' then 1 else 0 end)`,
      done: sql<number>`sum(case when ${productImageJobs.status} = 'APPROVED' then 1 else 0 end)`,
      cancelled: sql<number>`sum(case when ${productImageJobs.status} = 'CANCELLED' then 1 else 0 end)`,
    })
    .from(productImageJobs)
    .where(scope);
  // ما لم تُولَّد له مهمّةٌ بعد داخل نطاق الحملة — جزءٌ من «المتبقّي» وإن لم يظهر في الجدول.
  const notGenerated = await countMissingStudioProducts(db, campaign);
  const perPhotographer = await db
    .select({
      userId: users.id,
      name: users.name,
      done: sql<number>`sum(case when ${productImageJobs.status} = 'APPROVED' then 1 else 0 end)`,
      active: sql<number>`sum(case when ${productImageJobs.status} in ('ASSIGNED','IN_PROGRESS','PENDING_REVIEW','REJECTED') then 1 else 0 end)`,
    })
    .from(productStudioCampaignAssignees)
    .innerJoin(users, eq(users.id, productStudioCampaignAssignees.userId))
    .leftJoin(productImageJobs, and(eq(productImageJobs.campaignId, campaignId), eq(productImageJobs.assignedTo, users.id)))
    .where(eq(productStudioCampaignAssignees.campaignId, campaignId))
    .groupBy(users.id, users.name);
  // الوحدة **منتجات** في الرقمين معاً. كان `done` يعُدّ مهامّ معتمَدة و`remaining` يخلط
  // مهامّاً بمنتجاتٍ لم تُولَّد ⇒ في حملةٍ تطلب ثلاث صور لمنتجٍ واحد تقرأ اللوحة
  // «أُنجز ١ · متبقٍّ ١» بعد أوّل صورة، وكلاهما عن الشيء نفسه.
  const required = Math.max(1, Number(campaign.requiredImages ?? 1));
  const [scopeTotals] = await db
    .select({
      total: sql<number>`count(*)`,
      complete: sql<number>`sum(case when (select count(*) from ${productImages} where ${productImages.productId} = ${products.id} and ${productImages.reviewStatus} = 'APPROVED') >= ${required} then 1 else 0 end)`,
    })
    .from(products)
    .where(and(eq(products.isActive, true), eq(products.isService, false), campaignScopeCondition(campaign)));
  const totalProducts = Number(scopeTotals?.total ?? 0);
  const done = Number(scopeTotals?.complete ?? 0);
  const remaining = Math.max(0, totalProducts - done);
  return {
    campaignId,
    name: campaign.name,
    status: campaign.status,
    scopeKind: campaign.scopeKind,
    requiredImages: Number(campaign.requiredImages ?? 1),
    /** منتجاتٌ بلغت عدد الصور المطلوب. */
    done,
    /** منتجاتٌ لم تبلغه بعد — نفس وحدة `done`. */
    remaining,
    totalProducts,
    /** توزيعُ **المهام** الجارية (وحدةٌ أخرى: مهمّة لا منتج) — يُسمّى كذلك في الشاشة. */
    breakdown: {
      notGenerated,
      queued: Number(counts?.queued ?? 0),
      inProgress: Number(counts?.inProgress ?? 0),
      awaitingReview: Number(counts?.awaitingReview ?? 0),
      needsFix: Number(counts?.needsFix ?? 0),
      cancelled: Number(counts?.cancelled ?? 0),
    },
    photographers: perPhotographer.map((row) => ({ userId: Number(row.userId), name: row.name, done: Number(row.done ?? 0), active: Number(row.active ?? 0) })),
  };
}

export async function getStudioCampaignAnalytics(actor: ProductStudioActor, campaignId: number) {
  assertStudioOperationBinding(actor, "productStudio.campaignAnalytics");
  const campaign = await loadCampaign(actor, campaignId);
  const jobs = await requireDb()
    .select({
      id: productImageJobs.id,
      status: productImageJobs.status,
      assignedTo: productImageJobs.assignedTo,
      rejectionReason: productImageJobs.rejectionReason,
      createdAt: productImageJobs.createdAt,
      reviewedAt: productImageJobs.reviewedAt,
    })
    .from(productImageJobs)
    .where(and(eq(productImageJobs.campaignId, campaignId), eq(productImageJobs.branchId, Number(campaign.branchId))));
  const ids = jobs.map((job) => String(job.id));
  const reviewAudits =
    ids.length === 0
      ? []
      : await requireDb()
          .select({
            id: auditLogs.id,
            entityId: auditLogs.entityId,
            action: auditLogs.action,
            newValue: auditLogs.newValue,
            createdAt: auditLogs.createdAt,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.entityType, "productImageJob"),
              inArray(auditLogs.action, ["productStudio.approve", "productStudio.reject"]),
              inArray(auditLogs.entityId, ids),
            ),
          )
          .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));
  const rejects = reviewAudits.filter((row) => row.action === "productStudio.reject");
  const rejectedIds = new Set(
    rejects
      .map((row) => row.entityId)
      .filter((entityId): entityId is string => entityId != null),
  );
  const reasonCounts = new Map<string, number>();
  for (const row of rejects) {
    const reason = (row.newValue as { reason?: unknown } | null)?.reason;
    if (typeof reason === "string" && reason.trim()) {
      const clean = reason.trim();
      reasonCounts.set(clean, (reasonCounts.get(clean) ?? 0) + 1);
    }
  }
  for (const job of jobs) {
    const reason = job.rejectionReason?.trim();
    if (reason && !rejectedIds.has(String(job.id))) {
      reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
    }
  }
  const approvedJobs = jobs.filter((job) => job.status === "APPROVED");
  // REVERTED is terminal only after revertStudioApproval restores an APPROVED source image
  // in the same transaction, so it is completed without being a currently approved candidate.
  const completedJobs = jobs.filter((job) => job.status === "APPROVED" || job.status === "REVERTED");
  const firstReviewOutcomeByJob = new Map<string, "APPROVED" | "REJECTED">();
  const firstApprovalAtByJob = new Map<string, Date>();
  for (const row of reviewAudits) {
    if (!row.entityId) continue;
    if (!firstReviewOutcomeByJob.has(row.entityId)) {
      firstReviewOutcomeByJob.set(
        row.entityId,
        row.action === "productStudio.approve" ? "APPROVED" : "REJECTED",
      );
    }
    if (row.action === "productStudio.approve" && !firstApprovalAtByJob.has(row.entityId)) {
      firstApprovalAtByJob.set(row.entityId, row.createdAt);
    }
  }
  const cycleMinutes = completedJobs
    .flatMap((job) => {
      const approvedAt = firstApprovalAtByJob.get(String(job.id));
      return approvedAt
        ? [Math.max(0, Math.round((approvedAt.getTime() - job.createdAt.getTime()) / 60_000))]
        : [];
    })
    .sort((a, b) => a - b);
  const middle = Math.floor(cycleMinutes.length / 2);
  const medianCycleMinutes = cycleMinutes.length === 0 ? null : cycleMinutes.length % 2 === 1 ? cycleMinutes[middle] : Math.round(((cycleMinutes[middle - 1] ?? 0) + (cycleMinutes[middle] ?? 0)) / 2);
  const firstReviewOutcomes = firstReviewOutcomeByJob.size;
  const firstPassApproved = Array.from(firstReviewOutcomeByJob.values()).filter(
    (outcome) => outcome === "APPROVED",
  ).length;
  return {
    campaignId,
    total: jobs.length,
    approved: approvedJobs.length,
    completed: completedJobs.length,
    rejected: jobs.filter((job) => job.status === "REJECTED").length,
    pendingReview: jobs.filter((job) => job.status === "PENDING_REVIEW").length,
    unassigned: jobs.filter((job) => job.assignedTo == null).length,
    completionPercent: jobs.length === 0 ? 0 : Math.round((completedJobs.length / jobs.length) * 100),
    firstPassApprovalRate: firstReviewOutcomes === 0 ? null : Math.round((firstPassApproved / firstReviewOutcomes) * 100),
    medianCycleMinutes,
    rejectionReasons: Array.from(reasonCounts, ([reason, count]) => ({
      reason,
      count,
    })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason, "ar")),
  };
}

export async function sendStudioDueNotifications(actor: ProductStudioActor, now = new Date(), horizonHours = 24) {
  assertStudioOperationBinding(actor, "productStudio.sendDueNotifications");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "هذه العملية الإشرافية في الاستوديو تتطلب صلاحية مدير", doThis: "راجع مدير الفرع لتنفيذ الإجراء" }) });
  const horizon = new Date(now.getTime() + Math.max(1, Math.min(horizonHours, 168)) * 60 * 60_000);
  const branchScope = canCrossBranches(actor) ? undefined : eq(productImageJobs.branchId, Number(actor.branchId));
  // تذكيرٌ فرديّ للمهام المسنَدة فقط والتي لم يفت موعدها بعد.
  // كان المسح يشمل المهام غير المسنَدة أيضاً (طابور الحملة كلّه) بلا سقف.
  const jobs = await requireDb()
    .select({
      id: productImageJobs.id,
      branchId: productImageJobs.branchId,
      assignedTo: productImageJobs.assignedTo,
      dueAt: productImageJobs.dueAt,
      assigneeRole: users.role,
    })
    .from(productImageJobs)
    .innerJoin(users, eq(users.id, productImageJobs.assignedTo))
    .where(and(branchScope, inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]), gte(productImageJobs.dueAt, now), lte(productImageJobs.dueAt, horizon)))
    .orderBy(asc(productImageJobs.dueAt))
    .limit(DUE_REMINDER_SCAN_LIMIT);
  // المتأخّرات تُبلَّغ للمدير **مُجمَّعةً مرّةً في اليوم**، لا إشعاراً لكل مهمة.
  // الحملةُ تَسِم آلاف المهام بموعدٍ واحد، فكان كل نبضٍ (٥ د) يحاول إدراج
  // (عدد المتأخرات × عدد المديرين) إشعاراً تفشل كلّها على المفتاح الفريد — أبداً.
  const overdueByBranch = await requireDb()
    .select({ branchId: productImageJobs.branchId, count: sql<number>`count(*)` })
    .from(productImageJobs)
    .where(and(branchScope, inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]), lt(productImageJobs.dueAt, now)))
    .groupBy(productImageJobs.branchId);
  const managerRows = await requireDb()
    .select({
      id: users.id,
      branchId: users.branchId,
      role: users.role,
      permissionsOverride: users.permissionsOverride,
    })
    .from(users)
    .where(eq(users.isActive, true));
  const managersByBranch = new Map<number, number[]>();
  for (const user of managerRows) {
    if (user.branchId == null || (user.role !== "manager" && user.role !== "admin")) continue;
    if (!hasModuleAccess(user.role, user.permissionsOverride as PermissionMap | null, "productStudio", "FULL")) continue;
    const branchId = Number(user.branchId);
    managersByBranch.set(branchId, [...(managersByBranch.get(branchId) ?? []), Number(user.id)]);
  }
  let createdCount = 0;
  const overdueDayKey = now.toISOString().slice(0, 10);
  for (const row of overdueByBranch) {
    if (row.branchId == null) continue;
    const overdueCount = Number(row.count);
    if (overdueCount === 0) continue;
    // شريحةُ العدّ (band) تدخل مفتاحَ الحدث ⇒ قفزةٌ عدديّةٌ ماديّة (٥ ⇒ ٤٠) تُنتج
    // مفتاحاً مختلفاً فيبلغ المديرَ إشعارٌ جديد بالرقم الصحيح. قبله كان المفتاح يحوي
    // اليوم فقط ⇒ أوّلُ إشعارٍ يوميٍّ يقتنص التاريخ، وبقيّة اليوم يقرأ المدير رقماً
    // قديماً بينما الحقيقةُ تضاعفت (الجذر: تدقيق ٢٤/٨ / بنك الوكلاء الرابع).
    const countBand = overdueCount < 10 ? "0-9" : overdueCount < 25 ? "10-24" : overdueCount < 50 ? "25-49" : overdueCount < 100 ? "50-99" : overdueCount < 200 ? "100-199" : "200+";
    for (const managerId of managersByBranch.get(Number(row.branchId)) ?? []) {
      const result = await createAppNotification({
        userId: managerId,
        kind: "APPROVAL_REQUIRED",
        title: "استثناء: مهام استوديو متأخرة",
        body: `لديك ${overdueCount} مهمة استوديو تجاوزت موعدها.`,
        route: "/catalog/image-studio?view=overdue",
        eventKey: `product-studio:overdue-digest:${overdueDayKey}:band:${countBand}:branch:${Number(row.branchId)}:manager:${managerId}`,
        entityType: "productStudioOverdueDigest",
        entityId: Number(row.branchId),
        requiresAction: true,
      });
      if (result.created) createdCount++;
    }
  }
  for (const job of jobs) {
    if (!job.dueAt) continue;
    const dueKey = job.dueAt.toISOString();
    if (job.assignedTo != null && job.assigneeRole !== "manager" && job.assigneeRole !== "admin") {
      const result = await createAppNotification({
        userId: Number(job.assignedTo),
        kind: "TASK_ASSIGNED",
        title: "موعد مهمة الاستوديو قريب",
        body: `اقترب موعد مهمة الاستوديو رقم ${job.id}.`,
        route: `/catalog/image-studio?task=${job.id}`,
        eventKey: `product-studio:${job.id}:due:${dueKey}:user:${job.assignedTo}`,
        entityType: "productImageJob",
        entityId: Number(job.id),
        requiresAction: true,
      });
      if (result.created) createdCount++;
    }
  }
  return { createdCount };
}

/** سقفُ **العمل** لا سقفُ الرؤية: الاستعلام يُرجع الناقص وحده، فالحدّ يقصّ ما يُنشأ في النبضة. */
const ASSIGNMENT_RECONCILE_CREATE_LIMIT = 200;

/**
 * مهلةُ سماحٍ قبل اعتبار الإشعار مفقوداً — تمنع سباق المصالحة مع المُرسِل المباشر.
 * بدونها قد تُدرج النبضةُ إشعاراً ثانياً لإسنادٍ وقع قبل ثوانٍ ولمّا يكتمل إرسالُه.
 */
const ASSIGNMENT_RECONCILE_GRACE_MS = 10 * 60_000;

/**
 * **مصالحةُ إشعار الإسناد**: تُنشئ ما فُقد منه، بلا جدولٍ جديد ولا عاملٍ جديد.
 *
 * **العطب:** `notifyStudioAssignment` تُستدعى **بعد** إغلاق المعاملة وتبتلع أيّ فشلٍ
 * بتحذير. فانقطاعٌ لحظيّ ⇒ مهمّةٌ مُسنَدةٌ وموظّفٌ لا يعلم بها أبداً، بلا أثرٍ وبلا إعادة
 * محاولة. وخطورتُه تضاعفت بعد #683: بطاقةُ الإشعار صارت مدخلَ المصوّر إلى مهمّته.
 *
 * ثلاثةُ قيودٍ هنا **كلٌّ منها أمسكته مراجعةُ Codex على النسخة الأولى**، وبدونها تُنتج
 * الميزةُ عكسَ غرضها — إشعاراتٌ زائفةٌ تُدرّب الموظّف على تجاهل الإشعارات كلّها:
 *
 * **١) الوجودُ يُقاس بالكيان لا بمفتاح الحدث.** المفتاح يحمل `revision`، و`saveStudioDraft`
 * و`updateStudioTaskSchedule` **يرفعان `revision`** بلا إسنادٍ جديد ⇒ كل حفظِ مسودةٍ كان
 * يُولّد مفتاحاً جديداً لا يُوجَد، فتُنشئ المصالحة إشعار «مهمة جديدة» **بعد كل تعديل**.
 * الآن السؤال: «هل لهذا الموظّف إشعارٌ عن هذه المهمّة أصلاً؟» — سؤالٌ لا يتأثّر بالتنقيح
 * ولا بتغيّر صيغة المفاتيح لاحقاً.
 *
 * **٢) المسحُ الذاتيّ ليس إسناداً.** `claimStudioProductByBarcode` يضع
 * `assignedBy = assignedTo` **ولا يُشعر عمداً** — الماسح يعلم بما مسح. وبما أنّ المسح هو
 * مسار العمل الأساسيّ في الحملات، كانت المصالحة ستُشعر كلّ مصوّرٍ بمنتجٍ مسحه بيده للتوّ،
 * وتعُدّ ذلك «إصلاح فشل» في السجلّ. الشرط `assignedBy <> assignedTo` يفصلهما.
 *
 * **٣) لا تجويعَ للأقدم.** جلبُ أحدث ٥٠٠ ثمّ الترشيح يعني أنّ حملةً بآلاف المهام تُبقي
 * النبضةَ تفحص الصفوف الحديثة نفسها أبداً، فلا يُصلَح القديمُ قطّ — وهو نقضٌ للوعد
 * بالتصحيح الرجعيّ. الاستعلام الآن **يُرجع الناقص وحده** (`NOT EXISTS`)، فالسقف يقصّ
 * العمل لا الرؤية، والنبضة التالية تلتقط ما تبقّى.
 *
 * **نطاقُها إشعارُ الإسناد وحده** — لا الرفض: مفتاح الرفض يحمل `revision` بدوره، ومهمّةٌ
 * مرفوضةٌ يحفظ صاحبُها مسودّتها ترفعه، فمصالحتُه بنفس المنطق تُعيد إنتاج العطب ١. والمهمّة
 * المرفوضة تظهر لصاحبها في طابوره على كلّ حال.
 */
export async function reconcileStudioAssignmentNotifications(
  actor: ProductStudioActor,
  now = new Date(),
  limit = ASSIGNMENT_RECONCILE_CREATE_LIMIT,
): Promise<{ createdCount: number; missing: number }> {
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "هذه العملية الإشرافية في الاستوديو تتطلب صلاحية مدير", doThis: "راجع مدير الفرع لتنفيذ الإجراء" }) });
  const branchScope = canCrossBranches(actor) ? undefined : eq(productImageJobs.branchId, Number(actor.branchId));
  const cutoff = new Date(now.getTime() - ASSIGNMENT_RECONCILE_GRACE_MS);
  const missing = await requireDb()
    .select({
      id: productImageJobs.id,
      status: productImageJobs.status,
      assignedTo: productImageJobs.assignedTo,
      revision: productImageJobs.revision,
      reviewedAt: productImageJobs.reviewedAt,
      assignedAt: productImageJobs.assignedAt,
      assigneeRole: users.role,
    })
    .from(productImageJobs)
    .innerJoin(users, eq(users.id, productImageJobs.assignedTo))
    .where(
      and(
        branchScope,
        eq(users.isActive, true),
        // الحالات التي ينتظر فيها الموظّفُ فعلاً. المعتمَدة والمُلغاة لا تنتظر أحداً،
        // وPENDING_REVIEW بيد المدير لا المصوّر.
        inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "REJECTED"]),
        // إسنادٌ من غيره — لا مسحٌ ذاتيّ (القيد ٢ أعلاه).
        isNotNull(productImageJobs.assignedBy),
        sql`${productImageJobs.assignedBy} <> ${productImageJobs.assignedTo}`,
        // مهلةُ سماحٍ: لا نسابق المُرسِل المباشر.
        isNotNull(productImageJobs.assignedAt),
        lte(productImageJobs.assignedAt, cutoff),
        // الغياب يُقاس بمعيارَين متمايزَين بحسب الحالة، مقصودَين معاً:
        //   • ASSIGNED/IN_PROGRESS ⇒ أيّ إشعارٍ سابقٍ للمهمّة يكفي (منعُ إغراقٍ عند رفع
        //     `revision` من حفظ مسودة أو تعديل موعد — يحرسه اختبار ⭐).
        //   • REJECTED             ⇒ يلزم إشعارُ رفضٍ لهذا التنقيح بالضبط، لأنّ إشعار
        //     إسنادٍ سابقٍ لا يُبلّغ عن الرفض. الجذر: مراجعة Codex P2 على PR #776 (٢٥/٨).
        // الفرق حاسم: توسيعُ المعيار الثاني على الإسناد يُنشئ إشعاراً بعد كل حفظ مسودة،
        // وتضييقُه على الرفض وحده يُبقي الرفضَ المفقود صامتاً.
        sql`not exists (
          select 1 from ${appNotifications} n
          where n.userId = ${productImageJobs.assignedTo}
          and (
            (${productImageJobs.status} = 'REJECTED'
              and n.eventKey = concat('product-studio:', ${productImageJobs.id}, ':rejected:r', ${productImageJobs.revision}))
            or
            (${productImageJobs.status} in ('ASSIGNED', 'IN_PROGRESS')
              and n.entityType = 'productImageJob' and n.entityId = ${productImageJobs.id})
          )
        )`,
      ),
    )
    .orderBy(desc(productImageJobs.id))
    .limit(Math.max(1, Math.min(limit, ASSIGNMENT_RECONCILE_CREATE_LIMIT)));

  let createdCount = 0;
  for (const job of missing) {
    if (!isRoutineStudioRecipient(job.assigneeRole)) continue;
    // المصالحةُ تُميّز بين الرفض المفقود والإسناد المفقود بحسب حالة المهمّة — قبل هذا
    // كانت كلّها تُرسَل بعنوان «مهمة جديدة» فيقرأ المصوّر «جديدة» بينما هي مرفوضة
    // بانتظار تصحيحه. الجذر: تدقيق ٢٤/٨ (بنك الوكلاء الرابع).
    const isRejected = job.status === "REJECTED";
    const result = await createAppNotification({
      userId: Number(job.assignedTo),
      kind: "TASK_ASSIGNED",
      title: isRejected ? "مهمة استوديو تحتاج تعديلاً" : "مهمة جديدة في استوديو المنتجات",
      body: isRejected ? `أُعيدت مهمة الاستوديو رقم ${job.id} للتعديل.` : `أُسندت إليك مهمة الاستوديو رقم ${job.id}.`,
      route: `/catalog/image-studio?task=${job.id}`,
      eventKey: isRejected
        ? studioRejectedEventKey(Number(job.id), Number(job.revision))
        : studioAssignedEventKey(Number(job.id), Number(job.assignedTo), Number(job.revision)),
      entityType: "productImageJob",
      entityId: Number(job.id),
      requiresAction: true,
    });
    if (result.created) createdCount++;
  }
  if (createdCount > 0) {
    // تحذيرٌ عمداً: تكرارُه يعني أنّ المُرسِل المباشر يفشل بانتظام، والمصالحة تستر العطب
    // بدل أن تكشفه. وبعد القيدين ١ و٢ صار السجلّ يدلّ على فشلٍ حقيقيّ لا على عملٍ عاديّ.
    logger.warn({ createdCount, missing: missing.length }, "productStudio.notifications.reconciled_missing");
  }
  return { createdCount, missing: missing.length };
}

export async function getStudioDashboard(actor: ProductStudioActor, now = new Date()) {
  assertStudioOperationBinding(actor, "productStudio.dashboard");
  // نطاق المنفّذ مهامُه هو، ونطاق المدير/المدقّق فرعُه. الفارق جوهريّ للقارئ: الأرقام
  // نفسها تحت العناوين نفسها تعني شيئين مختلفين، فتُعاد `scopeKind` كي تُسمّيها الشاشة
  // بما هي («مهامي» لا «المهام النشطة») — منفّذٌ له مهمتان كان يقرأ «المهام النشطة ٢»
  // بينما زميله غارقٌ في ثلاثمئة، فيستنتج أنّ الفرع خاملٌ.
  const personalScope = !isManager(actor) && actor.role !== "auditor";
  const scope = canCrossBranches(actor) ? undefined : personalScope ? and(eq(productImageJobs.branchId, Number(actor.branchId)), eq(productImageJobs.assignedTo, actor.userId)) : eq(productImageJobs.branchId, Number(actor.branchId));
  // المهمة «مملوكة» حين لها منفّذ فعليّ. الحالة ASSIGNED وحدها لا تدلّ على ذلك:
  // مهام الحملة تُولَد ASSIGNED بـassignedTo=null، فعدُّها «قيد العمل» يجعل اللوحة تكذب.
  const ownedExpr = sql<number>`case when ${productImageJobs.assignedTo} is null then 0 else 1 end`;
  const rows = await requireDb()
    .select({ status: productImageJobs.status, owned: ownedExpr, count: sql<number>`count(*)` })
    .from(productImageJobs)
    .where(scope)
    .groupBy(productImageJobs.status, ownedExpr);
  const counts: Record<StudioStatus, number> = {
    ASSIGNED: 0,
    IN_PROGRESS: 0,
    PENDING_REVIEW: 0,
    APPROVED: 0,
    REJECTED: 0,
    FAILED: 0,
    REVERTED: 0,
    CANCELLED: 0,
  };
  const ownedCounts: Record<StudioStatus, number> = { ...counts };
  for (const row of rows) {
    counts[row.status] += Number(row.count);
    if (Number(row.owned) === 1) ownedCounts[row.status] += Number(row.count);
  }
  const activeStatuses: StudioStatus[] = ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"];
  const day = now.toISOString().slice(0, 10);
  const todayStart = utcDayStart(day);
  const tomorrowStart = utcNextDayStart(day);
  const metricScope = scope;
  const [exceptionMetrics] = await requireDb()
    .select({
      unassigned: sql<number>`sum(case when ${productImageJobs.status} in (${sql.join(
        activeStatuses.map((status) => sql`${status}`),
        sql`, `,
      )}) and ${productImageJobs.assignedTo} is null then 1 else 0 end)`,
      overdue: sql<number>`sum(case when ${productImageJobs.status} in (${sql.join(
        activeStatuses.map((status) => sql`${status}`),
        sql`, `,
      )}) and ${productImageJobs.dueAt} is not null and ${productImageJobs.dueAt} < ${now} then 1 else 0 end)`,
      // المتأخّر بلا منفّذ يُعَدّ في الخانتين؛ تُعاد صراحةً كي لا تعرض الشاشة المشكلة الواحدة مشكلتين.
      overdueUnassigned: sql<number>`sum(case when ${productImageJobs.status} in (${sql.join(
        activeStatuses.map((status) => sql`${status}`),
        sql`, `,
      )}) and ${productImageJobs.assignedTo} is null and ${productImageJobs.dueAt} is not null and ${productImageJobs.dueAt} < ${now} then 1 else 0 end)`,
      completedToday: sql<number>`sum(case when ${productImageJobs.status} = 'APPROVED' and ${productImageJobs.reviewedAt} >= ${todayStart} and ${productImageJobs.reviewedAt} < ${tomorrowStart} then 1 else 0 end)`,
    })
    .from(productImageJobs)
    .where(metricScope);
  // نافذة متدحرجة + سقف صريح: بلا حدٍّ كانت تُحمَّل كل المهام المعتمدة منذ نشأة النظام
  // إلى ذاكرة Node عند كل إبطالٍ للوحة (بعد كل اعتماد/رفض) — نموّ لا يتوقّف لقيمةٍ عدديّة واحدة.
  const cycleWindowStart = new Date(now.getTime() - CYCLE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const cycleRows = await requireDb()
    .select({
      createdAt: productImageJobs.createdAt,
      assignedAt: productImageJobs.assignedAt,
      reviewedAt: productImageJobs.reviewedAt,
    })
    .from(productImageJobs)
    .where(
      and(
        metricScope,
        eq(productImageJobs.status, "APPROVED"),
        sql`${productImageJobs.reviewedAt} is not null`,
        gte(productImageJobs.reviewedAt, cycleWindowStart),
      ),
    )
    .orderBy(desc(productImageJobs.reviewedAt))
    .limit(CYCLE_SAMPLE_LIMIT);
  const cycleMinutes = cycleRows
    .filter((row) => row.reviewedAt != null)
    // من لحظة الإسناد لا الإنشاء: مهام الحملة تُولَد بالآلاف دفعةً ثمّ تنتظر، فالقياس من
    // الإنشاء يُبلّغ عمرَ الطابور لا زمنَ العمل. الصفوف السابقة للعمود ترجع إلى createdAt.
    .map((row) => Math.max(0, Math.round((row.reviewedAt!.getTime() - (row.assignedAt ?? row.createdAt).getTime()) / 60_000)))
    .sort((a, b) => a - b);
  const middle = Math.floor(cycleMinutes.length / 2);
  const medianCycleMinutes = cycleMinutes.length === 0 ? null : cycleMinutes.length % 2 === 1 ? cycleMinutes[middle] : Math.round(((cycleMinutes[middle - 1] ?? 0) + (cycleMinutes[middle] ?? 0)) / 2);
  return {
    counts,
    ownedCounts,
    active: counts.ASSIGNED + counts.IN_PROGRESS + counts.PENDING_REVIEW + counts.REJECTED,
    /** العمل الجاري فعلاً: مسنَدٌ لمنفّذ. لا يشمل طابور الحملة العاطل. */
    inProgress: ownedCounts.ASSIGNED + ownedCounts.IN_PROGRESS,
    rejected: counts.REJECTED,
    /** ‏"PERSONAL" = الأرقام مهامُ هذا المنفّذ وحده؛ "BRANCH" = فرعه؛ "ALL" = كل الفروع. */
    scopeKind: canCrossBranches(actor) ? ("ALL" as const) : personalScope ? ("PERSONAL" as const) : ("BRANCH" as const),
    // في النطاق الشخصيّ يستحيل أن يكون للمنفّذ مهمةٌ غير مسنَدة (الشرطان يتناقضان)،
    // فالصفر هنا ليس «لا طابور» بل «لا ينطبق» — تُعاد null كي لا تعرض الشاشة صفراً كاذباً.
    unassigned: personalScope ? null : Number(exceptionMetrics?.unassigned ?? 0),
    overdue: Number(exceptionMetrics?.overdue ?? 0),
    overdueUnassigned: personalScope ? null : Number(exceptionMetrics?.overdueUnassigned ?? 0),
    completedToday: Number(exceptionMetrics?.completedToday ?? 0),
    medianCycleMinutes,
    medianCycleWindowDays: CYCLE_WINDOW_DAYS,
    canManage: await withTx((tx) => hasStudioManagementOperationsTx(tx, actor), { gate: "NONE" }),
    canAudit: actor.role === "auditor",
    storageReady: isImageStoreOperational(),
  };
}

type StudioTaskScope = "QUEUE" | "MINE" | "REVIEW" | "HISTORY";

type StudioTaskCursor = {
  scope: StudioTaskScope;
  taskId: number | null;
  statuses: StudioStatus[];
  priorities: StudioPriority[];
  overdue: boolean | null;
  assigneeId: number | null;
  productId: number | null;
  campaignId: number | null;
  unassigned: boolean;
  search: string;
  updatedAt: string;
  id: number;
};

function encodeStudioTaskCursor(cursor: StudioTaskCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeStudioTaskCursor(value: string, expected: Omit<StudioTaskCursor, "updatedAt" | "id">): StudioTaskCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as StudioTaskCursor;
    if ((parsed.taskId ?? null) !== expected.taskId) throw new Error("invalid cursor");
    if (parsed.scope !== expected.scope || JSON.stringify(parsed.statuses) !== JSON.stringify(expected.statuses) || JSON.stringify(parsed.priorities) !== JSON.stringify(expected.priorities) || parsed.overdue !== expected.overdue || parsed.assigneeId !== expected.assigneeId || parsed.productId !== expected.productId || parsed.campaignId !== expected.campaignId || parsed.unassigned !== expected.unassigned || parsed.search !== expected.search || typeof parsed.updatedAt !== "string" || Number.isNaN(Date.parse(parsed.updatedAt)) || !Number.isSafeInteger(parsed.id) || parsed.id < 1) throw new Error("invalid cursor");
    return parsed;
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر عرض الصفحة التالية من المهامّ",
        why: "مؤشّر الصفحة لم يعد مطابقاً للمرشّحات الحالية — تغيّر التبويب أو الحالة أو البحث بعد إنشائه",
        doThis: "أعد ضبط المرشّحات ثمّ تنقّل بين الصفحات من جديد",
      }),
    });
  }
}

export async function listStudioTasks(
  actor: ProductStudioActor,
  input: {
    scope: StudioTaskScope;
    taskId?: number;
    limit?: number;
    cursor?: string | null;
    statuses?: StudioStatus[];
    priority?: StudioPriority[];
    overdue?: boolean;
    assigneeId?: number;
    productId?: number;
    campaignId?: number;
    unassigned?: boolean;
    search?: string;
    now?: Date;
    /**
     * ٢٩/٨ (بلاغ مالك: مهام الحملات الملغاة تُشوّش القائمة): يُخفي المهامَّ التي حملتُها
     * في حالةٍ نهائيّة (COMPLETED/CANCELLED). PAUSED تبقى ظاهرةً لأنّها لحظيةٌ لا نهائيّة —
     * المصوّر ينهي عمله المسنَد ثمّ يُنتظَر استئنافٌ إداريّ. `campaignId IS NULL` (المهام
     * المستقلّة بلا حملة، أو مهام PS بيدويّ) لا تُلمس.
     */
    hideClosedCampaigns?: boolean;
  },
) {
  assertStudioOperationBinding(actor, "productStudio.tasks");
  const conds = [];
  const limit = Math.min(input.limit ?? 50, 100);
  const search = normalizeSearchText(input.search ?? "").slice(0, 80);
  const priorities = Array.from(new Set(input.priority ?? [])).sort();
  const statuses = Array.from(new Set(input.statuses ?? [])).sort();
  const assigneeId = input.assigneeId ?? null;
  const productId = input.productId ?? null;
  const campaignId = input.campaignId ?? null;
  const cursorScope = {
    scope: input.scope,
    taskId: input.taskId ?? null,
    statuses,
    priorities,
    overdue: input.overdue ?? null,
    assigneeId,
    productId,
    campaignId,
    unassigned: input.unassigned === true,
    search,
  };
  const cursor = input.cursor ? decodeStudioTaskCursor(input.cursor, cursorScope) : null;
  const now = input.now ?? new Date();
  if (!canCrossBranches(actor)) conds.push(eq(productImageJobs.branchId, Number(actor.branchId)));
  const branchAuditHistory = actor.role === "auditor" && input.scope === "HISTORY";
  if (!isManager(actor) && !branchAuditHistory) {
    if (input.scope === "MINE") {
      conds.push(eq(productImageJobs.assignedTo, actor.userId));
    } else {
      const memberCampaign = sql`exists (select 1 from ${productStudioCampaignAssignees} where ${productStudioCampaignAssignees.campaignId} = ${productImageJobs.campaignId} and ${productStudioCampaignAssignees.userId} = ${actor.userId})`;
      conds.push(
        or(
          eq(productImageJobs.assignedTo, actor.userId),
          and(isNull(productImageJobs.assignedTo), memberCampaign),
        )!,
      );
    }
  } else if (input.scope === "MINE") {
    conds.push(eq(productImageJobs.assignedTo, actor.userId));
  }
  // عرض الاستثناءات (متأخّر/بلا منفّذ) يشمل ما ينتظر المراجعة أيضاً، وإلّا خالف العدّادَ
  // في اللوحة: بطاقةٌ تقول ١٢ وقائمةٌ تعرض ٩، والثلاثة الغائبة هي المتأخّرة قيد المراجعة.
  const exceptionView = input.overdue === true || input.unassigned === true;
  if (input.scope === "QUEUE") conds.push(inArray(productImageJobs.status, exceptionView ? ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"] : ["ASSIGNED", "IN_PROGRESS", "REJECTED"]));
  if (input.scope === "REVIEW") conds.push(eq(productImageJobs.status, "PENDING_REVIEW"));
  if (input.scope === "HISTORY") conds.push(inArray(productImageJobs.status, ["APPROVED", "FAILED", "REVERTED", "CANCELLED"]));
  if (statuses.length) conds.push(inArray(productImageJobs.status, statuses));
  if (priorities.length) conds.push(inArray(productImageJobs.priority, priorities));
  if (assigneeId != null) {
    if (!isManager(actor) && assigneeId !== actor.userId) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر عرض مهام مصوّر آخر", why: "صلاحيتك تتيح عرض مهامك المسندة إليك فقط", doThis: "اعرض مهامك الشخصية أو اطلب مراجعة المدير" }) });
    conds.push(eq(productImageJobs.assignedTo, assigneeId));
  }
  if (productId != null) conds.push(eq(productImageJobs.productId, productId));
  // فتح المهمة الممسوحة لا يعتمد على موضعها في صفحات القائمة؛ يبقى عزل الفرع والمالك أعلاه سارياً.
  if (input.taskId != null) conds.push(eq(productImageJobs.id, input.taskId));
  if (campaignId != null) conds.push(eq(productImageJobs.campaignId, campaignId));
  if (input.unassigned === true) conds.push(isNull(productImageJobs.assignedTo));
  // إخفاءُ مهام الحملات النهائيّة (٢٩/٨): يُنفَّذ في WHERE عبر subquery correlated كي لا
  // نُغيّر جدول الأصل ولا نضيف JOIN إضافياً للفلترة. `NOT IN` مع `IS NULL` (مهامّ بلا حملة).
  if (input.hideClosedCampaigns === true) {
    conds.push(
      sql`(${productImageJobs.campaignId} is null or ${productImageJobs.campaignId} not in (
        select id from ${productStudioCampaigns} where status in ('COMPLETED', 'CANCELLED')
      ))`,
    );
  }
  // بحثٌ باسم المنتج/الرمز داخل الطابور. بدونه كان الوصول إلى مهمةٍ بعينها بين آلاف الصفوف
  // يعني الضغط على «تحميل المزيد» عشرات المرّات ثمّ المسح البصريّ.
  if (search) {
    conds.push(like(sql<string>`coalesce(${products.searchNorm}, lower(${products.name}))`, `%${escLike(search)}%`));
  }
  if (input.overdue === true) {
    conds.push(lt(productImageJobs.dueAt, now));
    conds.push(inArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]));
  } else if (input.overdue === false) {
    conds.push(or(isNull(productImageJobs.dueAt), gte(productImageJobs.dueAt, now), notInArray(productImageJobs.status, ["ASSIGNED", "IN_PROGRESS", "PENDING_REVIEW", "REJECTED"]))!);
  }
  if (cursor) {
    const updatedAt = new Date(cursor.updatedAt);
    conds.push(or(lt(productImageJobs.updatedAt, updatedAt), and(eq(productImageJobs.updatedAt, updatedAt), lt(productImageJobs.id, cursor.id)))!);
  }
  const rows = await requireDb()
    .select({
      id: productImageJobs.id,
      productId: productImageJobs.productId,
      campaignId: productImageJobs.campaignId,
      branchId: productImageJobs.branchId,
      productName: products.name,
      // بديل المهمّة (`variantId`+`variantName`) يُعاد كي تُميّز الشاشة بطاقتَي بديلَين
      // من المنتج نفسه. بلا هذا كانتا ظاهرتَين باسمٍ متطابق فيرفع المصوّرُ صورةً للبديل
      // الخطأ (الجذر: مراجعة Codex P1 على PR #807).
      variantId: productImageJobs.variantId,
      variantName: productVariants.variantName,
      variantKind: productVariants.variantKind,
      variantSku: productVariants.sku,
      variantColor: productVariants.color,
      variantSize: productVariants.size,
      currentDescription: products.description,
      status: productImageJobs.status,
      mode: productImageJobs.mode,
      assignedTo: productImageJobs.assignedTo,
      assigneeName: users.name,
      proposedName: productImageJobs.proposedName,
      proposedDescription: productImageJobs.proposedDescription,
      proposedMarketingCopy: productImageJobs.proposedMarketingCopy,
      rejectionReason: productImageJobs.rejectionReason,
      cancellationReason: productImageJobs.cancellationReason,
      sourceImageId: productImageJobs.sourceImageId,
      hasOriginal: sql<boolean>`${productImageJobs.originalObjectKey} is not null`,
      hasCandidate: sql<boolean>`${productImageJobs.processedObjectKey} is not null`,
      previewThumbUrl:
        input.scope === "REVIEW" || input.scope === "MINE"
          ? isManager(actor)
            ? productImageJobs.processedUrl
            : sql<string | null>`CASE WHEN ${productImageJobs.assignedTo} = ${actor.userId} OR ${productImageJobs.submittedBy} = ${actor.userId} THEN ${productImageJobs.processedUrl} ELSE NULL END`
          : sql<string | null>`null`,
      createdAt: productImageJobs.createdAt,
      updatedAt: productImageJobs.updatedAt,
      submittedAt: productImageJobs.submittedAt,
      submittedBy: productImageJobs.submittedBy,
      reviewedAt: productImageJobs.reviewedAt,
      priority: productImageJobs.priority,
      dueAt: productImageJobs.dueAt,
      revision: productImageJobs.revision,
      activeSlot: productImageJobs.activeSlot,
      overdue: sql<boolean>`${productImageJobs.dueAt} is not null and ${productImageJobs.dueAt} < ${now} and ${productImageJobs.status} in ('ASSIGNED', 'IN_PROGRESS', 'PENDING_REVIEW', 'REJECTED')`,
      // حالةُ حملة المهمّة تصعد إلى الواجهة (٢٩/٨) لتُبرزَ الشاشةُ شارة تحذير على المهام
      // التي تتبع حملةً مغلقة/موقوفة. `null` للمهام المستقلّة بلا حملة.
      campaignStatus: productStudioCampaigns.status,
    })
    .from(productImageJobs)
    .innerJoin(products, eq(products.id, productImageJobs.productId))
    .leftJoin(productVariants, eq(productVariants.id, productImageJobs.variantId))
    .leftJoin(users, eq(users.id, productImageJobs.assignedTo))
    .leftJoin(productStudioCampaigns, eq(productStudioCampaigns.id, productImageJobs.campaignId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(productImageJobs.updatedAt), desc(productImageJobs.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const pageProductIds = Array.from(
    new Set(
      pageRows
        .map((r) => r.productId)
        .filter((id): id is number => id != null && Number(id) > 0),
    ),
  );
  const unitByVariant = new Map<number, { barcode: string | null; sku: string | null }>();
  const unitByProduct = new Map<number, { barcode: string | null; sku: string | null }>();
  const imagesByProduct = new Map<
    number,
    { count: number; thumbs: Array<{ id: number; src: string; isPrimary: boolean }> }
  >();
  if (pageProductIds.length > 0) {
    const db = requireDb();
    const [unitRows, imageRows] = await Promise.all([
      db
        .select({
          productId: productVariants.productId,
          variantId: productUnits.variantId,
          barcode: productUnits.barcode,
          sku: productVariants.sku,
        })
        .from(productUnits)
        .innerJoin(productVariants, eq(productVariants.id, productUnits.variantId))
        .where(
          and(
            inArray(productVariants.productId, pageProductIds),
            eq(productUnits.isActive, true),
            eq(productVariants.isActive, true),
          ),
        )
        .orderBy(asc(productUnits.conversionFactor), asc(productUnits.id)),
      db
        .select({
          id: productImages.id,
          productId: productImages.productId,
          variantId: productImages.variantId,
          url: sql<string>`CASE WHEN ${productImages.objectKey} IS NOT NULL AND ${productImages.contentHash} IS NOT NULL THEN '' ELSE ${productImages.url} END`,
          objectKey: productImages.objectKey,
          contentHash: productImages.contentHash,
          thumbDataUrl: sql<string | null>`CASE WHEN ${productImages.objectKey} IS NOT NULL AND ${productImages.contentHash} IS NOT NULL THEN NULL ELSE ${productImages.thumbDataUrl} END`,
          isPrimary: productImages.isPrimary,
        })
        .from(productImages)
        .where(
          and(
            inArray(productImages.productId, pageProductIds),
            eq(productImages.reviewStatus, "APPROVED"),
          ),
        )
        .orderBy(desc(productImages.isPrimary), asc(productImages.sortOrder), asc(productImages.id)),
    ]);
    for (const u of unitRows) {
      const vid = Number(u.variantId);
      const pid = Number(u.productId);
      const bc = u.barcode?.trim() || null;
      const existingV = unitByVariant.get(vid);
      if (!existingV || (!existingV.barcode && bc)) {
        unitByVariant.set(vid, { barcode: bc, sku: u.sku ?? null });
      }
      const existingP = unitByProduct.get(pid);
      if (!existingP || (!existingP.barcode && bc)) {
        unitByProduct.set(pid, { barcode: bc, sku: u.sku ?? null });
      }
    }
    for (const img of imageRows) {
      const pid = Number(img.productId);
      let entry = imagesByProduct.get(pid);
      if (!entry) {
        entry = { count: 0, thumbs: [] };
        imagesByProduct.set(pid, entry);
      }
      entry.count += 1;
      if (entry.thumbs.length < 3) {
        const src =
          inventoryProductImageUrl(Number(img.id), {
            url: img.url,
            objectKey: img.objectKey,
            contentHash: img.contentHash,
          }) ||
          img.thumbDataUrl ||
          (!/^\/api\/img\/product\//i.test(img.url) ? img.url : null);
        if (src) {
          entry.thumbs.push({
            id: Number(img.id),
            src,
            isPrimary: Boolean(img.isPrimary),
          });
        }
      }
    }
  }
  const items = pageRows.map((row) => {
    const unitMeta =
      row.variantId != null
        ? unitByVariant.get(Number(row.variantId))
        : (row.productId != null ? unitByProduct.get(Number(row.productId)) : undefined);
    const imgMeta = row.productId != null ? imagesByProduct.get(Number(row.productId)) : undefined;
    const variantDetails = [row.variantName, row.variantColor, row.variantSize]
      .map((v) => (typeof v === "string" ? v.trim() : ""))
      .filter(Boolean);
    const dedupedVariantLabel = Array.from(new Set(variantDetails)).join(" · ") || null;
    return {
      ...row,
      barcode: unitMeta?.barcode ?? null,
      sku: row.variantSku ?? unitMeta?.sku ?? null,
      variantKind: row.variantKind ?? null,
      variantLabel: dedupedVariantLabel,
      existingImageCount: imgMeta?.count ?? 0,
      existingImageThumbs: imgMeta?.thumbs ?? [],
      previewThumbUrl:
        (input.scope === "REVIEW" || input.scope === "MINE") &&
        (isManager(actor) ||
          Number(row.assignedTo) === actor.userId ||
          Number(row.submittedBy) === actor.userId)
          ? row.previewThumbUrl
          : null,
      hasOriginal: Boolean(row.hasOriginal),
      hasCandidate: Boolean(row.hasCandidate),
      overdue: Boolean(row.overdue),
    };
  });
  const last = items[items.length - 1];
  return {
    items,
    nextCursor:
      hasMore && last
        ? encodeStudioTaskCursor({
            ...cursorScope,
            updatedAt: last.updatedAt.toISOString(),
            id: Number(last.id),
          })
        : null,
  };
}

/**
 * صور المنتج المعتمَدة، لاختيار مصدرٍ عند الإسناد.
 *
 * الفاعل إلزاميّ: كان هذا الإجراء الوحيد في راوترَي الاستوديو الذي لا يستقبله إطلاقاً،
 * فكسَر قاعدة الطبقات (الخدمة تستقبل Actor لا ctx) وأتاح لأيّ حاملِ صلاحية قراءةٍ أن
 * يتنقّل بين معرّفات المنتجات فيُعدّد جرد الصور المعتمدة للكتالوج كلّه — بياناتٌ وصفية
 * لا بايتات، لكنّ التعداد نفسه لا مبرّر له.
 */
export async function listStudioProductImages(actor: ProductStudioActor, productId: number) {
  assertStudioOperationBinding(actor, "productStudio.productImages");
  if (!isManager(actor) && actor.role !== "auditor") throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "تعذّر عرض سجل صور المادة", why: "استعراض لوحة الصور الإدارية متاح للمدير والمدقق فقط", doThis: "راجع مدير الفرع لعرض السجل الكامل" }) });
  const product = (
    await requireDb()
      .select({ id: products.id })
      .from(products)
      .where(eq(products.id, productId))
      .limit(1)
  )[0];
  if (!product) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({ what: "تعذّر عرض صور المنتج", why: "لا منتج بهذا الرقم — حُذف بعد فتحك الشاشة", doThis: "حدّث الشاشة واختر منتجاً صحيحاً من القائمة" }) });
  const rows = await requireDb()
    .select({
      id: productImages.id,
      productId: productImages.productId,
      variantId: productImages.variantId,
      variantName: productVariants.variantName,
      url: productImages.url,
      isPrimary: productImages.isPrimary,
      sortOrder: productImages.sortOrder,
      objectKey: productImages.objectKey,
      contentHash: productImages.contentHash,
      mime: productImages.mime,
      width: productImages.width,
      height: productImages.height,
      bytes: productImages.bytes,
      thumbDataUrl: productImages.thumbDataUrl,
      origin: productImages.origin,
      createdAt: productImages.createdAt,
    })
    .from(productImages)
    .leftJoin(productVariants, eq(productVariants.id, productImages.variantId))
    .where(and(eq(productImages.productId, productId), eq(productImages.reviewStatus, "APPROVED")))
    .orderBy(desc(productImages.isPrimary), asc(productImages.sortOrder), asc(productImages.id));
  return rows.map((r) => {
    const id = Number(r.id);
    const displayUrl =
      inventoryProductImageUrl(id, {
        url: r.url,
        objectKey: r.objectKey,
        contentHash: r.contentHash,
      }) ??
      r.thumbDataUrl ??
      r.url;
    return {
      id,
      productId: Number(r.productId),
      variantId: r.variantId == null ? null : Number(r.variantId),
      variantName: r.variantName,
      url: r.url,
      displayUrl,
      contentHash: r.contentHash,
      isPrimary: Boolean(r.isPrimary),
      sortOrder: Number(r.sortOrder ?? 0),
      objectKey: r.objectKey,
      mime: r.mime,
      width: r.width,
      height: r.height,
      bytes: r.bytes,
      thumbDataUrl: r.thumbDataUrl,
      origin: r.origin,
      createdAt: r.createdAt,
    };
  });
}
