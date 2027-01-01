/**
 * محرّك استبيان رضا العميل التلقائي بعد الاستلام (الرقم 2: FEEDBACK_FINANCE).
 *
 * المزايا الهندسية والتشغيلية المدمجة:
 *   - يغطّي كل قنوات الاستلام: التوصيل عبر المندوب/الشركة (COURIER)، الاستلام المباشر من المكتبة
 *     (DIRECT_PICKUP)، وكاشير الاستقبال والتجزئة للعملاء المسجّلين فقط مع استثناء النقدي تماماً (POS_DIRECT).
 *   - احترام نافذة الهدوء الليلي بتوقيت بغداد UTC+3 (22:00–09:00 ⇒ يُؤجَّل إلى 09:30 صباحاً).
 *   - قاعدة تهدئة الاستبيانات (Cooldown — افتراضياً 14 يوماً لكل عميل) لحماية الميزانية وجودة الرقم.
 *   - حارس الإلغاء والمرتجع (في outboxService): لو أُلغي الطلب أو أُرجعت الفاتورة قبل الموعد يُلغى بـ $0.00.
 *   - استثمار نافذة الـ 24 ساعة المجانية ($0.00) بعد ضغط العميل على زر التقييم (ردّ شكر مخصص للعميل
 *     السعيد + جمع ملاحظات سرعة الخدمة وأسلوب الموظفين مجاناً + تحليل Gemini AI).
 *   - إنذار إداري فوري (Service Recovery Alert) عند أي تقييم سلبي أو شكوى حادة.
 *
 * القاعدة الذهبية: لا يرمي أبداً ولا يُفشِل أي عملية تسليم أو بيع أو استقبال webhook.
 */
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import {
  customerFeedback,
  customers,
  invoices,
  onlineOrders,
  users,
  waFeedbackFollowups,
  workOrders,
} from "../../../drizzle/schema";
import { isDupEntry } from "@shared/errorMap.ar";
import { extractInsertId } from "../../lib/insertId";
import { logger } from "../../logger";
import { createAppNotification } from "../appNotificationService";
import { analyzeFeedbackSentimentAndGuidance } from "../customerFeedbackService";
import { requireDb, withTx } from "../tx";
import { getWaHubSettings } from "./flowNotify";
import {
  enqueueAndDispatch,
  enqueueOutbox,
  getActiveWaIntegration,
} from "./outboxService";
import {
  normalizeInboundWhatsAppId,
  normalizeIraqiWhatsAppPhone,
} from "./phoneNormalize";
import { getUsableTemplate } from "./templateService";

export type FeedbackSourceType = "ONLINE_ORDER" | "WORK_ORDER" | "SALE_INVOICE";
export type FeedbackDeliveryMode = "COURIER" | "DIRECT_PICKUP" | "POS_DIRECT";

const BAGHDAD_OFFSET_MS = 3 * 3600 * 1000;
const QUIET_START_HOUR = 22;
const QUIET_END_HOUR = 9;

const DELIVERY_MODE_AR: Record<FeedbackDeliveryMode, string> = {
  COURIER: "عبر التوصيل",
  DIRECT_PICKUP: "مباشرة من المكتبة",
  POS_DIRECT: "من الكاشير بالمكتبة",
};

/**
 * يحسب موعد إرسال الاستبيان بدقة مع احترام نافذة الهدوء الليلي بتوقيت بغداد (UTC+3).
 * دالة نقية قابلة للاختبار الحتمي بدون قاعدة بيانات.
 */
export function computeSurveyScheduleTime(
  deliveredAt: Date,
  delayHours: number,
  quietHoursEnabled: boolean,
): Date {
  const safeHours = Number.isFinite(delayHours) && delayHours >= 1 ? Math.min(168, delayHours) : 24;
  const targetMs = deliveredAt.getTime() + safeHours * 3600 * 1000;
  if (!quietHoursEnabled) return new Date(targetMs);

  const baghdadDate = new Date(targetMs + BAGHDAD_OFFSET_MS);
  const hour = baghdadDate.getUTCHours();

  if (hour >= QUIET_START_HOUR) {
    // بعد 10:00 مساءً بغداد ⇒ 09:30 صباح اليوم التالي بغداد (06:30 UTC)
    const nextDayBaghdad = new Date(
      Date.UTC(
        baghdadDate.getUTCFullYear(),
        baghdadDate.getUTCMonth(),
        baghdadDate.getUTCDate() + 1,
        9,
        30,
        0,
        0,
      ),
    );
    return new Date(nextDayBaghdad.getTime() - BAGHDAD_OFFSET_MS);
  }
  if (hour < QUIET_END_HOUR) {
    // قبل 09:00 صباحاً بغداد ⇒ 09:30 صباح نفس اليوم بغداد (06:30 UTC)
    const sameDayBaghdad = new Date(
      Date.UTC(
        baghdadDate.getUTCFullYear(),
        baghdadDate.getUTCMonth(),
        baghdadDate.getUTCDate(),
        9,
        30,
        0,
        0,
      ),
    );
    return new Date(sameDayBaghdad.getTime() - BAGHDAD_OFFSET_MS);
  }
  return new Date(targetMs);
}

const STOREFRONT_UTM_FEEDBACK_URL =
  "https://alarabiya.online/store?utm_source=whatsapp&utm_medium=feedback&utm_campaign=post_delivery";

/**
 * يبني رسالة الشكر المجانية ($0.00) للعميل السعيد (تقييم 4–5) مع إرفاق رابط تقييم Google Maps
 * المباشر (1-Click) ورابط المتجر بوسم تتبّع الزيارات UTM عند تفعيلهما دون تكرار.
 */
export function buildHappyCustomerThankYouMessage(params: {
  customerName: string;
  customReply?: string | null;
  googleReviewUrl?: string | null;
  includeStoreLink?: boolean;
}): { text: string; hasGoogleReviewInvite: boolean } {
  const base =
    params.customReply?.trim() ||
    `شكراً جزيلاً لتقييمك الرائع يا ${params.customerName}! يسعدنا دائماً سماع أي ملاحظة حول سرعة الخدمة أو تعامل فريقنا.`;

  const parts: string[] = [base];
  const cleanGoogleUrl = params.googleReviewUrl?.trim() || "";
  const isSafeGoogleUrl = /^https:\/\/[^\s]+$/i.test(cleanGoogleUrl);
  const alreadyHasGoogleLink =
    /g\.page|google\.com\/maps|maps\.app\.goo\.gl/i.test(base) ||
    (isSafeGoogleUrl && base.includes(cleanGoogleUrl));

  if (isSafeGoogleUrl && !alreadyHasGoogleLink) {
    parts.push(
      `يسعدنا دعمك بتقييم مكتبة العربية على خرائط Google بضغطة واحدة:\n${cleanGoogleUrl}`,
    );
  }

  if (
    params.includeStoreLink !== false &&
    !/alarabiya\.online/i.test(base)
  ) {
    parts.push(
      `تصفّح أحدث العروض والمنتجات في متجرنا:\n${STOREFRONT_UTM_FEEDBACK_URL}`,
    );
  }

  return {
    text: parts.join("\n\n"),
    hasGoogleReviewInvite: isSafeGoogleUrl || alreadyHasGoogleLink,
  };
}

/**
 * يفكّ ردّ العميل على أزرار أو أرقام استبيان الرضا (عربي/إنجليزي/أرقام عربية).
 * يعيد التقييم من 1 إلى 5 أو null إذا لم يكن الردّ تقييماً.
 */
export function parseFeedbackRatingReply(
  rawBody: string | null | undefined,
  buttonId?: string | null,
): { rating: number; label: string } | null {
  const id = (buttonId ?? "").trim().toLowerCase();
  if (id === "fb_5" || id === "rating_5") return { rating: 5, label: "ممتاز" };
  if (id === "fb_4" || id === "rating_4") return { rating: 4, label: "جيد جداً" };
  if (id === "fb_3" || id === "rating_3") return { rating: 3, label: "جيد" };
  if (id === "fb_2" || id === "rating_2") return { rating: 2, label: "مقبول" };
  if (id === "fb_1" || id === "rating_1") return { rating: 1, label: "يحتاج تحسين" };

  const text = (rawBody ?? "")
    .trim()
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)))
    .replace(/[\u064B-\u065F]/g, "") // إزالة التشكيل
    .toLowerCase();
  if (!text) return null;

  if (/^[1-5]$/.test(text)) {
    const r = Number(text);
    const labels: Record<number, string> = {
      5: "ممتاز",
      4: "جيد جداً",
      3: "جيد",
      2: "مقبول",
      1: "يحتاج تحسين",
    };
    return { rating: r, label: labels[r] };
  }

  if (text.includes("غير راض") || text.includes("يحتاج تحسين") || text.includes("سيئ") || text.includes("سيء") || text.includes("ضعيف")) {
    return { rating: 1, label: "يحتاج تحسين" };
  }
  if (text.includes("ممتاز") || text.includes("راض جدا") || text.includes("راضي جدا") || text.includes("رائع")) {
    return { rating: 5, label: "ممتاز" };
  }
  if (text.includes("جيد جدا")) {
    return { rating: 4, label: "جيد جداً" };
  }
  if (text === "جيد" || text.includes("جيد")) {
    return { rating: 3, label: "جيد" };
  }
  return null;
}

export interface SchedulePostDeliveryFeedbackInput {
  branchId: number;
  customerId: number | null;
  customerName?: string | null;
  phoneRaw: string | null | undefined;
  sourceType: FeedbackSourceType;
  sourceId: number;
  sourceReference: string;
  deliveryMode: FeedbackDeliveryMode;
  deliveredAt?: Date;
}

export type ScheduleFeedbackResult =
  | { scheduled: true; followupId: number; outboxId: number; scheduledAt: Date }
  | { skipped: string };

/**
 * يجدول استبيان رضا العميل بعد الاستلام بـ 24 ساعة (أو المدة المضبوطة) عبر الرقم 2 (`FEEDBACK_FINANCE`).
 * لا يرمي أبداً؛ يحترم: killSwitch، مفتاح الاستبيان، شمول POS للعملاء المسجّلين فقط، Opt-Out،
 * Cooldown (14 يوم افتراضياً)، ساعات الهدوء الليلي، وتوفر القالب المعتمد `post_delivery_feedback`.
 */
export async function schedulePostDeliveryFeedback(
  input: SchedulePostDeliveryFeedbackInput,
): Promise<ScheduleFeedbackResult> {
  try {
    const settings = await getWaHubSettings();
    if (settings.killSwitch) return { skipped: "kill_switch" };
    if (!settings.flowPostDeliveryFeedback) return { skipped: "disabled" };

    // كاشير الاستقبال والتجزئة: يشمل العملاء المسجّلين فقط ويستثني العميل النقدي تماماً.
    if (input.deliveryMode === "POS_DIRECT") {
      if (!settings.feedbackIncludeDirectPosSales) return { skipped: "pos_disabled" };
      if (input.customerId == null) return { skipped: "walk_in_cash_excluded" };
    }

    const phoneE164 = normalizeIraqiWhatsAppPhone(input.phoneRaw);
    if (!phoneE164) return { skipped: "invalid_phone" };

    const integration = await getActiveWaIntegration(
      input.branchId,
      "FEEDBACK_FINANCE",
    );
    if (!integration) return { skipped: "no_integration" };

    const db = requireDb();

    if (input.customerId != null) {
      const cust = (
        await db
          .select({ waConsent: customers.waConsent, name: customers.name })
          .from(customers)
          .where(eq(customers.id, input.customerId))
          .limit(1)
      )[0];
      if (cust?.waConsent === "OPTED_OUT") return { skipped: "opted_out" };
      if (!input.customerName && cust?.name) {
        input.customerName = cust.name;
      }
    }

    // التحقق من اعتماد قالب post_delivery_feedback (3 متغيرات: اسم العميل، المرجع، طريقة الاستلام)
    const template = await getUsableTemplate("post_delivery_feedback", "ar");
    if (!template) return { skipped: "template_unavailable" };
    if (template.variableCount !== 3) return { skipped: "template_contract_mismatch" };

    // قاعدة تهدئة الاستبيانات (Survey Cooldown — افتراضياً 14 يوماً) لتوفير الميزانية ومنع إزعاج المتكررين
    const cooldownDays = Number(settings.feedbackCooldownDays ?? 14);
    if (cooldownDays > 0) {
      const cutoff = new Date(Date.now() - cooldownDays * 24 * 3600 * 1000);
      const recent = (
        await db
          .select({ id: waFeedbackFollowups.id })
          .from(waFeedbackFollowups)
          .where(
            and(
              inArray(waFeedbackFollowups.status, ["SCHEDULED", "SENT", "RATED", "COMPLETED"]),
              gt(waFeedbackFollowups.createdAt, cutoff),
              input.customerId != null
                ? or(
                    eq(waFeedbackFollowups.customerId, input.customerId),
                    eq(waFeedbackFollowups.toPhoneE164, phoneE164),
                  )
                : eq(waFeedbackFollowups.toPhoneE164, phoneE164),
            ),
          )
          .limit(1)
      )[0];
      if (recent) return { skipped: "cooldown_active" };
    }

    const scheduledAt = computeSurveyScheduleTime(
      input.deliveredAt ?? new Date(),
      Number(settings.feedbackDelayHours ?? 24),
      Boolean(settings.feedbackQuietHoursEnabled ?? true),
    );
    const customerName = (input.customerName || "عميلنا العزيز").trim().slice(0, 60);

    // إدراج صف التتبّع وصف waOutbox ذرّياً في معاملة واحدة (منع أي صف يتيم عند فشل enqueueOutbox).
    let atomicResult: { followupId: number; outboxId: number } | null = null;
    try {
      atomicResult = await withTx(async (tx) => {
        const ins = await tx.insert(waFeedbackFollowups).values({
          branchId: input.branchId,
          integrationId: integration.integrationId,
          customerId: input.customerId,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          sourceReference: input.sourceReference.slice(0, 64),
          deliveryMode: input.deliveryMode,
          toPhoneE164: phoneE164,
          status: "SCHEDULED",
          scheduledAt,
        });
        const followupId = extractInsertId(ins);

        const outboxRes = await enqueueOutbox(
          {
            dedupeKey: `FB24:${input.sourceType}:${input.sourceId}`,
            branchId: input.branchId,
            integrationId: integration.integrationId,
            toPhoneE164: phoneE164,
            customerId: input.customerId,
            kind: "TEMPLATE",
            templateName: "post_delivery_feedback",
            templateLang: "ar",
            scheduledAt,
            payloadJson: {
              bodyParams: [
                customerName,
                input.sourceReference,
                DELIVERY_MODE_AR[input.deliveryMode],
              ],
              deliveryGuard: {
                type: "POST_DELIVERY_FEEDBACK",
                sourceType: input.sourceType,
                sourceId: input.sourceId,
                followupId,
              },
            },
          },
          tx,
        );

        await tx
          .update(waFeedbackFollowups)
          .set({ outboxId: outboxRes.id })
          .where(eq(waFeedbackFollowups.id, followupId));

        return { followupId, outboxId: outboxRes.id };
      });
    } catch (e) {
      if (isDupEntry(e)) return { skipped: "already_scheduled" };
      throw e;
    }

    return {
      scheduled: true,
      followupId: atomicResult.followupId,
      outboxId: atomicResult.outboxId,
      scheduledAt,
    };
  } catch (e) {
    logger.warn(
      {
        err: e instanceof Error ? e.message : String(e),
        sourceType: input.sourceType,
        sourceId: input.sourceId,
      },
      "whatsapp-feedback: تعذّرت جدولة استبيان ما بعد التسليم — تُجوهل",
    );
    return { skipped: "error" };
  }
}

/** إنذار إداري فوري (Service Recovery Alert) لمديري الفرع والإدارة عند أي تقييم سلبي أو شكوى. */
async function triggerNegativeFeedbackAlert(params: {
  followupId: number;
  branchId: number;
  sourceReference: string;
  deliveryMode: FeedbackDeliveryMode;
  customerName: string;
  phoneE164: string;
  rating: number;
  comment?: string | null;
}): Promise<void> {
  try {
    const db = requireDb();
    const managers = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.isActive, true),
          inArray(users.role, ["admin", "manager"]),
          or(eq(users.branchId, params.branchId), eq(users.role, "admin")),
        ),
      )
      .limit(10);

    const modeAr = DELIVERY_MODE_AR[params.deliveryMode];
    const notePreview = params.comment?.trim()
      ? ` — الملاحظة: «${params.comment.trim().slice(0, 120)}»`
      : "";
    const title = `تنبيه رضا عميل (${params.rating}/5) — ${params.sourceReference}`;
    const body = `قيّم العميل ${params.customerName} (${params.phoneE164}) تجربة الاستلام ${modeAr} بدرجة ${params.rating}/5${notePreview}. يرجى المتابعة الفورية.`;

    for (const mgr of managers) {
      await createAppNotification({
        userId: Number(mgr.id),
        kind: "TASK_ASSIGNED",
        family: "OPERATIONS",
        title,
        body,
        route: "/crm",
        eventKey: `wa_feedback_neg:${params.followupId}:u:${mgr.id}`,
        entityType: "waFeedbackFollowup",
        entityId: params.followupId,
        requiresAction: true,
        push: true,
      });
    }
    await db
      .update(waFeedbackFollowups)
      .set({ alertSent: true })
      .where(eq(waFeedbackFollowups.id, params.followupId));
  } catch (e) {
    logger.warn(
      { err: e instanceof Error ? e.message : String(e), followupId: params.followupId },
      "whatsapp-feedback: تعذّر إرسال تنبيه الإدارة للتقييم السلبي — تُجوهل",
    );
  }
}

/**
 * يعالج الردود الواردة على استبيان الـ 24 ساعة في مرحلتين داخل النافذة المجانية ($0.00):
 *   - المرحلة 1 (SENT -> RATED): التقاط التقييم (زر سريع أو رقم 1-5) + حفظ customerFeedback
 *     + ردّ مجاني مناسب (شكر مخصص للعميل السعيد أو سؤال متابعة عن سرعة الخدمة والموظفين)
 *     + إنذار إداري فوري عند التقييم السلبي (<= 2).
 *   - المرحلة 2 (RATED -> COMPLETED): التقاط الملاحظة النصية الحرة + تحليل Gemini AI للمشاعر
 *     والإرشاد الذكي + شكر ختامي مجاني.
 */
function affectedRowsOf(res: unknown): number {
  const raw =
    (res as [{ affectedRows?: number }])?.[0]?.affectedRows ??
    (res as { affectedRows?: number })?.affectedRows;
  return typeof raw === "number" ? raw : 0;
}

export async function handlePostDeliveryFeedbackInbound(params: {
  conversationId: number;
  branchId: number;
  receivingIntegrationId?: number | null;
  fromPhoneRaw: string;
  customerId: number | null;
  messageBody: string;
  buttonId?: string | null;
}): Promise<boolean> {
  try {
    const phoneE164 = normalizeInboundWhatsAppId(params.fromPhoneRaw);
    if (!phoneE164) return false;

    const db = requireDb();
    const recentCutoff = new Date(Date.now() - 48 * 3600 * 1000);
    const lookupConds = [
      eq(waFeedbackFollowups.branchId, params.branchId),
      eq(waFeedbackFollowups.toPhoneE164, phoneE164),
      inArray(waFeedbackFollowups.status, ["SENT", "RATED"]),
      gt(waFeedbackFollowups.updatedAt, recentCutoff),
    ];
    if (params.receivingIntegrationId != null) {
      lookupConds.push(
        or(
          isNull(waFeedbackFollowups.integrationId),
          eq(waFeedbackFollowups.integrationId, params.receivingIntegrationId),
        )!,
      );
    }
    const followup = (
      await db
        .select()
        .from(waFeedbackFollowups)
        .where(and(...lookupConds))
        .orderBy(desc(waFeedbackFollowups.updatedAt))
        .limit(1)
    )[0];
    if (!followup) return false;

    const settings = await getWaHubSettings();
    const replyIntegrationId =
      params.receivingIntegrationId ??
      (followup.integrationId != null ? Number(followup.integrationId) : null) ??
      (await getActiveWaIntegration(Number(followup.branchId), "FEEDBACK_FINANCE"))
        ?.integrationId ??
      null;

    const effectiveCustomerId = followup.customerId ?? params.customerId;
    const customerRow =
      effectiveCustomerId != null
        ? (
            await db
              .select({ name: customers.name })
              .from(customers)
              .where(eq(customers.id, Number(effectiveCustomerId)))
              .limit(1)
          )[0]
        : null;
    const customerName = customerRow?.name?.trim() || "عميلنا العزيز";

    // المرحلة 1: حجز ذرّي مشروط SENT -> RATED أولاً لمنع ازدواج التقييم عند نقرتين متزامنتين
    if (followup.status === "SENT") {
      const parsed = parseFeedbackRatingReply(params.messageBody, params.buttonId);
      if (!parsed) return false;

      const claimRes = await db
        .update(waFeedbackFollowups)
        .set({
          status: "RATED",
          rating: parsed.rating,
          conversationId: params.conversationId,
          ratedAt: new Date(),
        })
        .where(
          and(
            eq(waFeedbackFollowups.id, Number(followup.id)),
            eq(waFeedbackFollowups.status, "SENT"),
          ),
        );
      if (affectedRowsOf(claimRes) === 0) return false;

      const happyPayload =
        parsed.rating >= 4
          ? buildHappyCustomerThankYouMessage({
              customerName,
              customReply: settings.feedbackHappyThankYouReply,
              googleReviewUrl: settings.googleReviewUrl,
              includeStoreLink: settings.feedbackIncludeStoreLink ?? true,
            })
          : null;

      if (effectiveCustomerId != null) {
        const [actorUser] = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.isActive, true))
          .orderBy(asc(users.id))
          .limit(1);
        if (actorUser) {
          const analysis = await analyzeFeedbackSentimentAndGuidance({
            rating: parsed.rating,
            category: followup.deliveryMode === "COURIER" ? "DELIVERY" : "SERVICE_QUALITY",
            comment: `تقييم استبيان واتساب (${parsed.label}) للمرجع ${followup.sourceReference}`,
            customerName,
          });
          const ins = await db.insert(customerFeedback).values({
            customerId: Number(effectiveCustomerId),
            branchId: Number(followup.branchId),
            workOrderId: followup.sourceType === "WORK_ORDER" ? Number(followup.sourceId) : null,
            invoiceId: followup.sourceType === "SALE_INVOICE" ? Number(followup.sourceId) : null,
            onlineOrderId: followup.sourceType === "ONLINE_ORDER" ? Number(followup.sourceId) : null,
            sourceChannel: "WHATSAPP_SURVEY",
            deliveryMode: followup.deliveryMode as FeedbackDeliveryMode,
            rating: parsed.rating,
            category: followup.deliveryMode === "COURIER" ? "DELIVERY" : "SERVICE_QUALITY",
            sentiment: analysis.sentiment,
            smartGuidance: analysis.smartGuidance,
            googleReviewInviteSent: happyPayload?.hasGoogleReviewInvite ?? false,
            comment: `تقييم استبيان واتساب (${parsed.label} — ${parsed.rating}/5) للمرجع ${followup.sourceReference}`,
            issueStatus: parsed.rating <= 2 ? "NEW" : parsed.rating === 3 ? "IN_PROGRESS" : "RESOLVED",
            createdBy: Number(actorUser.id),
          });
          const feedbackId = extractInsertId(ins);
          await db
            .update(waFeedbackFollowups)
            .set({ feedbackId })
            .where(eq(waFeedbackFollowups.id, Number(followup.id)));
        }
      }

      if (parsed.rating <= 2 && !followup.alertSent) {
        await triggerNegativeFeedbackAlert({
          followupId: Number(followup.id),
          branchId: Number(followup.branchId),
          sourceReference: followup.sourceReference,
          deliveryMode: followup.deliveryMode as FeedbackDeliveryMode,
          customerName,
          phoneE164,
          rating: parsed.rating,
        });
      }

      // ردّ متابعة مجاني 100% ($0.00) داخل نافذة الـ 24 ساعة التي فتحها العميل بضغطة الزر
      if (!settings.killSwitch && replyIntegrationId != null) {
        const replyText =
          happyPayload != null
            ? happyPayload.text
            : `شكراً لصراحتك يا ${customerName} — رأيك يهمّنا جداً للتحسين. هل يمكنك كتابة ملاحظة سريعة حول سرعة الخدمة أو أسلوب الموظفين أو جودة الطلب؟`;

        await enqueueAndDispatch({
          dedupeKey: `FB24_ASK:${followup.id}`,
          branchId: Number(followup.branchId),
          integrationId: replyIntegrationId,
          conversationId: params.conversationId,
          toPhoneE164: phoneE164,
          customerId: effectiveCustomerId != null ? Number(effectiveCustomerId) : null,
          kind: "SESSION_TEXT",
          payloadJson: { text: replyText },
        });
      }
      return true;
    }

    // المرحلة 2: حجز ذرّي مشروط RATED -> COMPLETED أولاً ثم التقاط الملاحظة النصية الحرة وتحليلها بـ Gemini AI
    if (followup.status === "RATED") {
      const note = params.messageBody.trim();
      if (!note || note.length < 2) return false;

      const claimNoteRes = await db
        .update(waFeedbackFollowups)
        .set({ status: "COMPLETED" })
        .where(
          and(
            eq(waFeedbackFollowups.id, Number(followup.id)),
            eq(waFeedbackFollowups.status, "RATED"),
          ),
        );
      if (affectedRowsOf(claimNoteRes) === 0) return false;

      const rating = Number(followup.rating ?? 3);
      const analysis = await analyzeFeedbackSentimentAndGuidance({
        rating,
        category: followup.deliveryMode === "COURIER" ? "DELIVERY" : "SERVICE_QUALITY",
        comment: note,
        customerName,
      });

      const currentFollowup = (
        await db
          .select({ feedbackId: waFeedbackFollowups.feedbackId, alertSent: waFeedbackFollowups.alertSent })
          .from(waFeedbackFollowups)
          .where(eq(waFeedbackFollowups.id, Number(followup.id)))
          .limit(1)
      )[0];
      const feedbackId = currentFollowup?.feedbackId ?? followup.feedbackId;

      if (feedbackId != null) {
        await db
          .update(customerFeedback)
          .set({
            comment: note.slice(0, 2000),
            sentiment: analysis.sentiment,
            smartGuidance: analysis.smartGuidance,
            issueStatus:
              analysis.sentiment === "NEGATIVE" || rating <= 2
                ? "NEW"
                : rating === 3
                  ? "IN_PROGRESS"
                  : "RESOLVED",
          })
          .where(eq(customerFeedback.id, Number(feedbackId)));
      }

      if (analysis.sentiment === "NEGATIVE" && !(currentFollowup?.alertSent ?? followup.alertSent)) {
        await triggerNegativeFeedbackAlert({
          followupId: Number(followup.id),
          branchId: Number(followup.branchId),
          sourceReference: followup.sourceReference,
          deliveryMode: followup.deliveryMode as FeedbackDeliveryMode,
          customerName,
          phoneE164,
          rating,
          comment: note,
        });
      }

      if (!settings.killSwitch && replyIntegrationId != null) {
        await enqueueAndDispatch({
          dedupeKey: `FB24_DONE:${followup.id}`,
          branchId: Number(followup.branchId),
          integrationId: replyIntegrationId,
          conversationId: params.conversationId,
          toPhoneE164: phoneE164,
          customerId: effectiveCustomerId != null ? Number(effectiveCustomerId) : null,
          kind: "SESSION_TEXT",
          payloadJson: {
            text: "تم استلام ملاحظتك بنجاح وستتم مراجعتها باهتمام من إدارة مكتبة العربية. شكراً لوقتك وثقتك بنا!",
          },
        });
      }
      return true;
    }

    return false;
  } catch (e) {
    logger.warn(
      { err: e instanceof Error ? e.message : String(e), conversationId: params.conversationId },
      "whatsapp-feedback: تعذّرت معالجة ردّ الاستبيان الوارد — تُجوهل",
    );
    return false;
  }
}

// ── محوّلات مساعدة خفيفة لنقاط التسليم الـ 4 في النظام ────────────────────────────────────

export async function schedulePostDeliveryFeedbackForOnlineOrder(
  orderId: number,
  explicitMode?: FeedbackDeliveryMode,
): Promise<void> {
  try {
    const db = requireDb();
    const ord = (
      await db
        .select({
          id: onlineOrders.id,
          branchId: onlineOrders.branchId,
          customerId: onlineOrders.customerId,
          orderNumber: onlineOrders.orderNumber,
          deliveryPartyId: onlineOrders.deliveryPartyId,
        })
        .from(onlineOrders)
        .where(eq(onlineOrders.id, orderId))
        .limit(1)
    )[0];
    if (!ord || ord.customerId == null) return;
    const cust = (
      await db
        .select({
          name: customers.name,
          phone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
        })
        .from(customers)
        .where(eq(customers.id, Number(ord.customerId)))
        .limit(1)
    )[0];
    if (!cust?.phone) return;
    const mode: FeedbackDeliveryMode =
      explicitMode ?? (ord.deliveryPartyId != null ? "COURIER" : "DIRECT_PICKUP");
    await schedulePostDeliveryFeedback({
      branchId: Number(ord.branchId),
      customerId: Number(ord.customerId),
      customerName: cust.name,
      phoneRaw: cust.phone,
      sourceType: "ONLINE_ORDER",
      sourceId: Number(ord.id),
      sourceReference: ord.orderNumber,
      deliveryMode: mode,
    });
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e), orderId }, "whatsapp-feedback: online order schedule failed");
  }
}

export async function schedulePostDeliveryFeedbackForWorkOrder(
  workOrderId: number,
): Promise<void> {
  try {
    const db = requireDb();
    const wo = (
      await db
        .select({
          id: workOrders.id,
          branchId: workOrders.branchId,
          customerId: workOrders.customerId,
          orderNumber: workOrders.orderNumber,
        })
        .from(workOrders)
        .where(eq(workOrders.id, workOrderId))
        .limit(1)
    )[0];
    if (!wo || wo.customerId == null) return;
    const cust = (
      await db
        .select({
          name: customers.name,
          phone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
        })
        .from(customers)
        .where(eq(customers.id, Number(wo.customerId)))
        .limit(1)
    )[0];
    if (!cust?.phone) return;
    await schedulePostDeliveryFeedback({
      branchId: Number(wo.branchId),
      customerId: Number(wo.customerId),
      customerName: cust.name,
      phoneRaw: cust.phone,
      sourceType: "WORK_ORDER",
      sourceId: Number(wo.id),
      sourceReference: wo.orderNumber,
      deliveryMode: "DIRECT_PICKUP",
    });
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e), workOrderId }, "whatsapp-feedback: work order schedule failed");
  }
}

export async function schedulePostDeliveryFeedbackForInvoice(params: {
  invoiceId: number;
  branchId: number;
  customerId: number | null;
  invoiceNumber: string;
  deliveryMode: FeedbackDeliveryMode;
}): Promise<void> {
  try {
    // في كاشير الاستقبال والتجزئة: نستثني العميل النقدي (customerId === null) تماماً.
    if (params.customerId == null) return;
    const db = requireDb();
    const cust = (
      await db
        .select({
          name: customers.name,
          phone: sql<string | null>`COALESCE(NULLIF(${customers.whatsapp}, ''), NULLIF(${customers.phone}, ''), NULLIF(${customers.phone2}, ''), NULLIF(${customers.phone3}, ''))`,
        })
        .from(customers)
        .where(eq(customers.id, Number(params.customerId)))
        .limit(1)
    )[0];
    if (!cust?.phone) return;
    await schedulePostDeliveryFeedback({
      branchId: params.branchId,
      customerId: Number(params.customerId),
      customerName: cust.name,
      phoneRaw: cust.phone,
      sourceType: "SALE_INVOICE",
      sourceId: params.invoiceId,
      sourceReference: params.invoiceNumber,
      deliveryMode: params.deliveryMode,
    });
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e), invoiceId: params.invoiceId }, "whatsapp-feedback: invoice schedule failed");
  }
}

export async function schedulePostDeliveryFeedbackForCourierInvoice(
  invoiceId: number,
  branchId: number,
): Promise<void> {
  try {
    const db = requireDb();
    const linkedOrder = (
      await db
        .select({ id: onlineOrders.id })
        .from(onlineOrders)
        .where(eq(onlineOrders.invoiceId, invoiceId))
        .limit(1)
    )[0];
    if (linkedOrder) {
      await schedulePostDeliveryFeedbackForOnlineOrder(Number(linkedOrder.id), "COURIER");
      return;
    }
    const inv = (
      await db
        .select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          customerId: invoices.customerId,
          deliveryPhone: invoices.deliveryPhone,
        })
        .from(invoices)
        .where(eq(invoices.id, invoiceId))
        .limit(1)
    )[0];
    if (!inv) return;
    if (inv.customerId != null) {
      await schedulePostDeliveryFeedbackForInvoice({
        invoiceId: Number(inv.id),
        branchId,
        customerId: Number(inv.customerId),
        invoiceNumber: inv.invoiceNumber,
        deliveryMode: "COURIER",
      });
    } else if (inv.deliveryPhone) {
      await schedulePostDeliveryFeedback({
        branchId,
        customerId: null,
        phoneRaw: inv.deliveryPhone,
        sourceType: "SALE_INVOICE",
        sourceId: Number(inv.id),
        sourceReference: inv.invoiceNumber,
        deliveryMode: "COURIER",
      });
    }
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e), invoiceId }, "whatsapp-feedback: courier invoice schedule failed");
  }
}
