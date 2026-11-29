import { and, desc, eq, or } from "drizzle-orm";
import { users, zakatAssessments } from "../../../drizzle/schema";
import {
  computeAnnualZakatCycleStatus,
  ZAKAT_ANNUAL_DUE_MONTH,
} from "../../../shared/zakatSadaqahTerms";
import { getDb } from "../../db";
import { createAppNotification } from "../appNotificationService";
import { baghdadToday } from "../businessDay";

export type ZakatReminderStage =
  | "PREP_SEPTEMBER"
  | "OCTOBER_OPEN"
  | "OCTOBER_CLOSING";

/**
 * منبه الحول السنوي للزكاة (شهر 10 الميلادي من كل سنة بدءاً من 2027-10):
 * يعمل ضمن النبضة الصباحية الموحدة بلا أي مؤقت إضافي ولا إجهاد للخادم،
 * ويُرسل إشعاراً غير مكرر (عبر eventKey) للمالك والأدمن عند:
 *  1. التذكير التحضيري (25 أيلول قبل حلول شهر 10 بأيام).
 *  2. بداية شهر الاستحقاق والصرف (1 تشرين الأول / شهر 10).
 *  3. التذكير الختامي والتأخر (25 تشرين الأول فصاعداً ما دامت شهادة الحول لم تُؤدَّ بالكامل).
 */
export async function notifyAnnualZakatDue(
  now = new Date(),
  overrideTodayStr?: string,
): Promise<{
  created: number;
  skippedAlreadySent: number;
  stage: ZakatReminderStage | null;
  cycleYear: number | null;
}> {
  const db = getDb();
  if (!db) {
    return { created: 0, skippedAlreadySent: 0, stage: null, cycleYear: null };
  }

  const todayStr = overrideTodayStr?.trim() || baghdadToday(now);
  // قراءة ملخصات جميع الشهادات (أعمدة خفيفة بلا JSON) لضمان عدم سقوط أي شهادة PAID تاريخية مهما تراكمت المسودات
  const existingRows = await db
    .select({
      id: zakatAssessments.id,
      assessmentNumber: zakatAssessments.assessmentNumber,
      asOfDate: zakatAssessments.asOfDate,
      status: zakatAssessments.status,
      zakatDueAmount: zakatAssessments.zakatDueAmount,
      paidAmount: zakatAssessments.paidAmount,
    })
    .from(zakatAssessments)
    .orderBy(desc(zakatAssessments.id));

  const cycle = computeAnnualZakatCycleStatus({
    todayDateStr: todayStr,
    assessments: existingRows.map((r) => ({
      id: Number(r.id),
      assessmentNumber: r.assessmentNumber,
      asOfDate: r.asOfDate,
      status: r.status,
      zakatDueAmount: String(r.zakatDueAmount),
      paidAmount: String(r.paidAmount),
    })),
  });

  if (cycle.cycleState === "SETTLED_FOR_YEAR" || cycle.cycleState === "UPCOMING") {
    return {
      created: 0,
      skippedAlreadySent: 0,
      stage: null,
      cycleYear: cycle.cycleYear,
    };
  }

  const dueMonthStr = String(ZAKAT_ANNUAL_DUE_MONTH).padStart(2, "0");
  const prepMonthStr = String(ZAKAT_ANNUAL_DUE_MONTH - 1).padStart(2, "0");
  const prepTriggerDate = `${cycle.cycleYear}-${prepMonthStr}-25`;
  const openTriggerDate = `${cycle.cycleYear}-${dueMonthStr}-01`;
  const closingTriggerDate = `${cycle.cycleYear}-${dueMonthStr}-25`;

  let stage: ZakatReminderStage | null = null;
  let title = "";
  let body = "";

  if (
    cycle.cycleState === "REMINDER_SOON" &&
    todayStr >= prepTriggerDate &&
    todayStr < openTriggerDate
  ) {
    stage = "PREP_SEPTEMBER";
    title = `اقتراب موعد الزكاة السنوية (شهر 10 / ${cycle.cycleYear})`;
    body = `يحل في تشرين الأول (${cycle.dueMonth}) الموعد السنوي لاحتساب وصرف زكاة رأس المال؛ يُستحسن مراجعة جرد المخزون والذمم تمهيداً لإصدار الشهادة.`;
  } else if (
    cycle.cycleState === "DUE_NOW" &&
    todayStr >= openTriggerDate &&
    todayStr < closingTriggerDate
  ) {
    stage = "OCTOBER_OPEN";
    title = `حلول موعد احتساب وصرف الزكاة السنوية (${cycle.dueMonth})`;
    body = `بدأ شهر استحقاق وصرف الزكاة السنوية (${cycle.dueMonth}) بنسبة الحول الميلادي الشرعية (2.5775%). افتح ورقة عمل الزكاة لاعتماد الشهادة وصرفها.`;
  } else if (
    (cycle.cycleState === "DUE_NOW" && todayStr >= closingTriggerDate) ||
    cycle.cycleState === "OVERDUE"
  ) {
    stage = "OCTOBER_CLOSING";
    title =
      cycle.cycleState === "OVERDUE"
        ? `تذكير زكاة سنوية مستحقة غير مؤداة (دورة ${cycle.dueMonth})`
        : `تذكير ختامي لإتمام صرف زكاة شهر 10 (${cycle.dueMonth})`;
    body = `لم يكتمل أداء شهادة الزكاة السنوية لدورة (${cycle.dueMonth}) بعد؛ بادر باعتماد وصرف الزكاة لمصارفها الشرعية لإبراء الذمة.`;
  }

  if (!stage) {
    return {
      created: 0,
      skippedAlreadySent: 0,
      stage: null,
      cycleYear: cycle.cycleYear,
    };
  }

  const recipients = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.isActive, true),
        or(eq(users.role, "admin"), eq(users.isOwner, true)),
      ),
    );

  if (recipients.length === 0) {
    return {
      created: 0,
      skippedAlreadySent: 0,
      stage,
      cycleYear: cycle.cycleYear,
    };
  }

  let created = 0;
  let skippedAlreadySent = 0;
  for (const recipient of recipients) {
    const out = await createAppNotification({
      userId: recipient.id,
      kind: "SYSTEM",
      family: "ADMIN",
      title,
      body,
      route: "/zakat-sadaqah?tab=zakat",
      eventKey: `zakat-annual:${cycle.cycleYear}:${stage}:${recipient.id}`,
      entityType: "zakatAssessment",
      entityId: cycle.cycleAssessmentId,
      requiresAction: true,
      // تذكير إداري عام بلا أي مبالغ مالية أو أسماء عملاء
      lockScreenSafe: true,
    });
    if (out.created) created += 1;
    else skippedAlreadySent += 1;
  }

  return {
    created,
    skippedAlreadySent,
    stage,
    cycleYear: cycle.cycleYear,
  };
}
