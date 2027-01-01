/**
 * الحارس المشترك للأتمتة الخلفية (T4.2) — نقطة التطبيق الوحيدة لتدفّقات الإشعار الآلي القائمة على
 * قالب Meta (تذكيرات AR/AP عبر API، طلب جاهز، شكر الشراء، سحب بضاعة الأمانة) + بوّابة مشتركة يُعاد
 * استعمالها من الردّ الآلي (بعد الدوام/الترحيب) وCSAT.
 *
 * **القاعدة الذهبية (مُلزِمة، راجع CLAUDE.md §٦):** الأتمتة لا تُفشِل أي عملية أعمال أبداً.
 * `flowNotify` **لا يرمي مطلقاً** — كل خطأ يُبتلع ويُسجَّل pino warn، وكل مستدعٍ يبقى على مساره
 * الحالي (wa.me اليدوي/بلا إشعار) دون أي أثر عند إيقاف المفتاح أو غياب تكامل نشط أو فشل غير متوقّع.
 *
 * تسلسل بوّابات `flowNotify` (بالترتيب — أول رفض يُنهي فوراً):
 *   1. لا رقم هاتف صالح ⇒ توقّف (لا معنى للمتابعة).
 *   2. killSwitch عام (waHubSettings) ⇒ توقّف كل إرسال آلي.
 *   3. مفتاح التدفّق (flowKey) غير مفعّل ⇒ توقّف (كل المفاتيح OFF افتراضياً — صفر أثر رجعي).
 *   4. لا تكامل واتساب ACTIVE لهذا الفرع ⇒ توقّف (المستدعي يبقى على مساره الحالي دون تغيير).
 *   5. customerId مُمرَّر وwaConsent='OPTED_OUT' ⇒ توقّف دائماً — لا استثناء لهذه القاعدة.
 *   6. القالب غير APPROVED عند Meta بعد (لم يُعتمَد/لم يُزامَن) ⇒ توقّف بأمان (لا رمي — يُعتمَد لاحقاً).
 *   7. outbox بـkind=TEMPLATE + dedupeKey ⇒ idempotent (استدعاء مكرَّر بنفس dedupeKey يعيد نفس
 *      الصفّ بلا ازدواج). الحدث المفرد dispatch فوري؛ الدفعة يمكن أن تؤجله للكنّاس المقنّن.
 */
import { and, desc, eq, gt, sql } from "drizzle-orm";
import {
  conversations,
  customers,
  waHubSettings,
  type WaHubSettings,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { logger } from "../../logger";
import type { WaChannelSlot } from "../integrationService";
import { requireDb, withTx } from "../tx";
import {
  scheduleOutboxDispatch,
  enqueueAndDispatch,
  enqueueOutbox,
  getActiveWaIntegration,
  isActiveWaIntegrationId,
  type ActiveWaIntegration,
  type EnqueueOutboxInput,
} from "./outboxService";
import { normalizeIraqiWhatsAppPhone } from "./phoneNormalize";
import { getUsableTemplate } from "./templateService";

/** مفاتيح تدفّقات الإشعار بقالب (§ب في المواصفة) — كلٌّ عمود Boolean مستقلّ في waHubSettings. */
export type AutomationFlowKey =
  | "flowArReminder"
  | "flowOrderReady"
  | "flowPurchaseThanks"
  | "flowConsignmentWithdraw"
  | "RESERVATION_NEAR_EXPIRY"
  | "flowStoreOrderReceived"
  | "flowStoreOrderConfirmed"
  | "flowPostDeliveryFeedback";

/** كل مفاتيح الأتمتة القابلة للبوّابة المشتركة (تدفّقات القوالب + الردّ الآلي + CSAT). */
export type AutomationFlagKey =
  | "flowArReminder"
  | "flowOrderReady"
  | "flowPurchaseThanks"
  | "flowConsignmentWithdraw"
  | "flowReservationNearExpiry"
  | "csatOnResolve"
  | "flowStoreOrderReceived"
  | "flowStoreOrderConfirmed"
  | "flowPostDeliveryFeedback"
  | "autoReplyAfterHours"
  | "autoReplyWelcome";

/** المفتاح العام المطلوب للتدفّق قد يختلف عن اسم عمود الإعدادات؛ الحارس يقرأ العمود من هذا الربط فقط. */
const FLOW_FLAG_BY_KEY: Record<AutomationFlowKey, AutomationFlagKey> = {
  flowArReminder: "flowArReminder",
  flowOrderReady: "flowOrderReady",
  flowPurchaseThanks: "flowPurchaseThanks",
  flowConsignmentWithdraw: "flowConsignmentWithdraw",
  RESERVATION_NEAR_EXPIRY: "flowReservationNearExpiry",
  flowStoreOrderReceived: "flowStoreOrderReceived",
  flowStoreOrderConfirmed: "flowStoreOrderConfirmed",
  flowPostDeliveryFeedback: "flowPostDeliveryFeedback",
};

export interface FlowNotifyInput {
  flowKey: AutomationFlowKey;
  branchId: number;
  /** الدور المفضّل للرقم المرسِل (STORE_OPS / FEEDBACK_FINANCE / DEFAULT) مع تراجع تلقائي سلس. */
  channelSlot?: WaChannelSlot;
  toPhoneE164: string | null | undefined;
  /** مُمرَّر ⇒ يُحترَم OPTED_OUT دائماً (§المبدأ الحاكم). التدفّقات الخدمية (Utility) لا تحتاج opt-in صريح. */
  customerId?: number | null;
  templateName: string;
  /** افتراضياً "ar" — كل قوالبنا عربية. */
  templateLang?: string;
  bodyParams: string[];
  dedupeKey: string;
  /** نص اختياري يُرسل مجاناً ($0.00) كـ SESSION_TEXT إذا كانت نافذة الـ 24 ساعة مفتوحة مع العميل حالياً. */
  freeWindowText?: string | null;
  /** موعد إرسال مؤجّل اختياري (مثلاً بعد 24 ساعة للاستبيان). */
  scheduledAt?: Date | null;
  /** ذاكرة دورة اختيارية تحفظ بيانات التكامل المفكوكة والقالب؛ حالة التكامل تُعاد قراءتها بخفة لكل صف. */
  cycleCache?: FlowNotifyCycleCache;
  /** الدفعات الكبيرة تبقى QUEUED ليلتقطها الكنّاس المقنّن؛ الأحداث المفردة ترسل فورياً افتراضياً. */
  dispatchMode?: "IMMEDIATE" | "DEFERRED";
  /** حارس يُحفَظ مع الصف ويُعاد فحصه لحظة التسليم بعد أي انتظار في outbox. */
  deliveryGuard?:
    | {
        type: "RESERVATION_NEAR_EXPIRY";
        reservationId: number;
        expiresAt: string;
      }
    | {
        type: "POST_DELIVERY_FEEDBACK";
        sourceType: "ONLINE_ORDER" | "WORK_ORDER" | "SALE_INVOICE";
        sourceId: number;
        followupId: number;
      };
  /**
   * حارس نهائي اختياري يُنفَّذ داخل نفس المعاملة التي تدرج outbox. يستعمله مصدر أعمال متغيّر
   * (الحجز) لقفل صفه وإثبات بقاء الحدث صالحاً لحظة الجدولة، لا عند بداية فحوص الأتمتة فقط.
   */
  finalEligibilityCheck?: (tx: Tx) => Promise<boolean>;
}

export type FlowNotifySkipReason =
  | "kill_switch"
  | "disabled"
  | "no_integration"
  | "no_phone"
  | "opted_out"
  | "template_unavailable"
  | "template_contract_mismatch"
  | "stale"
  | "terminal_duplicate"
  | "error";

export type FlowNotifyResult = { queued: true; outboxId: number; isNew: boolean } | { skipped: FlowNotifySkipReason };

export interface FlowNotifyCycleCache {
  integrations: Map<string, ActiveWaIntegration | null>;
  /** عدد متغيرات BODY للقالب المعتمد، أو null إن لم يكن قابلاً للاستعمال في هذه الدورة. */
  usableTemplates: Map<string, number | null>;
}

export function createFlowNotifyCycleCache(): FlowNotifyCycleCache {
  return { integrations: new Map(), usableTemplates: new Map() };
}

// ── إعدادات مركز واتساب الأعمال (get-or-default) ──────────────────────────────────────────────

/** افتراضيات مطابقة لِـ`.default(...)` في `drizzle/schema.ts` حرفياً — نمط `WA_HUB_DEFAULTS` في
 *  integrationRouter.ts (خاصّ به، غير مُصدَّر). صفّ singleton id=1 يبذره seed.ts عادةً؛ غيابه (سباق
 *  نادر قبل أوّل seed، أو بيئة اختبار بلا seed) لا يعني السماح — كل مفاتيح الأتمتة تبقى OFF. */
const FLAG_DEFAULTS: Record<AutomationFlagKey, false> = {
  flowArReminder: false,
  flowOrderReady: false,
  flowPurchaseThanks: false,
  flowConsignmentWithdraw: false,
  flowReservationNearExpiry: false,
  csatOnResolve: false,
  flowStoreOrderReceived: false,
  flowStoreOrderConfirmed: false,
  flowPostDeliveryFeedback: false,
  autoReplyAfterHours: false,
  autoReplyWelcome: false,
};

function defaultWaHubSettings(): WaHubSettings {
  return {
    id: 1,
    triageMode: "AUTO_ALL",
    autoTaskEnabled: true,
    businessHoursJson: null,
    afterHoursReply: null,
    welcomeReply: null,
    throttlePerMinute: 10,
    optOutKeywords: null,
    campaignApprovalThreshold: 500,
    ...FLAG_DEFAULTS,
    feedbackIncludeDirectPosSales: false,
    feedbackDelayHours: 24,
    feedbackCooldownDays: 14,
    feedbackQuietHoursEnabled: true,
    feedbackHappyThankYouReply: null,
    googleReviewUrl: null,
    feedbackIncludeStoreLink: true,
    killSwitch: false,
    updatedBy: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as WaHubSettings;
}

/** get-or-default لصفّ waHubSettings(id=1) — لا كتابة أبداً (نمط openingModeService.getOpeningMode). */
export async function getWaHubSettings(): Promise<WaHubSettings> {
  const db = requireDb();
  const row = (await db.select().from(waHubSettings).where(eq(waHubSettings.id, 1)).limit(1))[0];
  return row ?? defaultWaHubSettings();
}

// ── البوّابة المشتركة (خطوات ٢-٤) ───────────────────────────────────────────────────────────────

export type AutomationGateResult =
  | { ok: true; integration: ActiveWaIntegration; settings: WaHubSettings }
  | { ok: false; skipped: "kill_switch" | "disabled" | "no_integration" };

/** بوّابة الأتمتة المشتركة: killSwitch + مفتاح التدفّق + تكامل واتساب ACTIVE على الفرع. مُعاد
 *  استعمالها من `flowNotify` (تدفّقات القوالب) والردّ الآلي (بعد الدوام/الترحيب) وCSAT — نفس معايير
 *  الإيقاف للجميع، بوّابة واحدة لا نسخ متكرّرة تنجرف مع الوقت. */
export async function checkAutomationGate(
  flagKey: AutomationFlagKey,
  branchId: number,
  cache?: FlowNotifyCycleCache,
  preferredSlot: WaChannelSlot = "DEFAULT",
): Promise<AutomationGateResult> {
  // لا تُخبَّأ إعدادات killSwitch: حارس الطوارئ يجب أن يُعاد لكل صف حتى يوقف دورة طويلة فوراً.
  const settings = await getWaHubSettings();
  if (settings.killSwitch) return { ok: false, skipped: "kill_switch" };
  if (!settings[flagKey]) return { ok: false, skipped: "disabled" };
  const cacheKey = `${branchId}:${preferredSlot}`;
  let integration = cache?.integrations.get(cacheKey);
  if (integration && !(await isActiveWaIntegrationId(branchId, integration.integrationId))) {
    integration = undefined;
    cache?.integrations.delete(cacheKey);
  }
  if (!cache?.integrations.has(cacheKey)) {
    integration = await getActiveWaIntegration(branchId, preferredSlot);
    cache?.integrations.set(cacheKey, integration);
  }
  if (!integration) return { ok: false, skipped: "no_integration" };
  return { ok: true, integration, settings };
}

/** يبحث عن محادثة واتساب مفتوحة حالياً (آخر رسالة واردة خلال 23.5 ساعة على نفس الرقم المحدّد) لاستثمار النافذة المجانية ($0.00). */
async function findActiveFreeWindowConversationId(
  branchId: number,
  normalizedPhoneE164: string,
  integrationId: number,
): Promise<number | null> {
  const db = requireDb();
  const waId = normalizedPhoneE164.replace(/^\+/, "");
  const cutoff = new Date(Date.now() - (23 * 60 + 30) * 60_000);
  const row = (
    await db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.branchId, branchId),
          eq(conversations.channel, "WHATSAPP"),
          eq(conversations.lastInboundIntegrationId, integrationId),
          sql`${conversations.channelHandle} IN (${waId}, ${normalizedPhoneE164})`,
          gt(conversations.lastInboundAt, cutoff),
        ),
      )
      .orderBy(desc(conversations.lastInboundAt))
      .limit(1)
  )[0];
  return row ? Number(row.id) : null;
}

async function isCustomerOptedOut(customerId: number): Promise<boolean> {
  const db = requireDb();
  const row = (
    await db.select({ waConsent: customers.waConsent }).from(customers).where(eq(customers.id, customerId)).limit(1)
  )[0];
  return row?.waConsent === "OPTED_OUT";
}

// ── flowNotify — نقطة التطبيق الوحيدة لتدفّقات القوالب (§ب) ────────────────────────────────────

/**
 * يحاول جدولة إشعار آلي بقالب Meta معتمَد — **لا يرمي أبداً**. كل رفض يُعاد كسبب `skipped` واضح
 * (المستدعي لا يحتاج التمييز عادةً؛ الاسترجاع للتشخيص/الاختبار فقط). نجاح ⇒ صفّ TEMPLATE في
 * `waOutbox` (idempotent بـdedupeKey) + محاولة إرسال فورية غير متزامنة افتراضياً؛ مصادر الدفعات
 * تستعمل `dispatchMode=DEFERRED` فيبقى الصف QUEUED للكنّاس المقنّن.
 */
export async function flowNotify(input: FlowNotifyInput): Promise<FlowNotifyResult> {
  try {
    const rawPhone = input.toPhoneE164?.trim();
    if (!rawPhone) return { skipped: "no_phone" };
    const normalizedPhone = normalizeIraqiWhatsAppPhone(rawPhone) ?? rawPhone;

    const gate = await checkAutomationGate(
      FLOW_FLAG_BY_KEY[input.flowKey],
      input.branchId,
      input.cycleCache,
      input.channelSlot ?? "DEFAULT",
    );
    if (!gate.ok) return { skipped: gate.skipped };

    if (input.customerId != null && (await isCustomerOptedOut(input.customerId))) {
      return { skipped: "opted_out" };
    }

    // استثمار ذكي لنافذة الـ 24 ساعة المجانية ($0.00): لو كان العميل راسلنا خلال آخر 23.5 ساعة
    // وتوفر freeWindowText لإشعار فوري، نُرسله كـ SESSION_TEXT مجاني تماماً بدون كلفة قالب!
    let freeWindowConvId: number | null = null;
    if (input.freeWindowText?.trim() && !input.scheduledAt) {
      freeWindowConvId = await findActiveFreeWindowConversationId(
        input.branchId,
        normalizedPhone,
        gate.integration.integrationId,
      );
    }

    const lang = input.templateLang ?? "ar";
    if (freeWindowConvId == null) {
      const templateKey = `${input.templateName}:${lang}`;
      let templateVariableCount = input.cycleCache?.usableTemplates.get(templateKey);
      if (templateVariableCount != null) {
        const template = await getUsableTemplate(input.templateName, lang);
        templateVariableCount = template?.variableCount ?? null;
        input.cycleCache?.usableTemplates.set(templateKey, templateVariableCount);
      }
      if (!input.cycleCache?.usableTemplates.has(templateKey)) {
        const template = await getUsableTemplate(input.templateName, lang);
        templateVariableCount = template?.variableCount ?? null;
        input.cycleCache?.usableTemplates.set(templateKey, templateVariableCount);
      }
      if (templateVariableCount == null) return { skipped: "template_unavailable" };
      if (templateVariableCount !== input.bodyParams.length) {
        return { skipped: "template_contract_mismatch" };
      }
    }

    const outboxInput: EnqueueOutboxInput =
      freeWindowConvId != null && input.freeWindowText?.trim()
        ? {
            dedupeKey: input.dedupeKey,
            branchId: input.branchId,
            integrationId: gate.integration.integrationId,
            conversationId: freeWindowConvId,
            toPhoneE164: normalizedPhone,
            customerId: input.customerId ?? null,
            kind: "SESSION_TEXT",
            payloadJson: {
              text: input.freeWindowText.trim(),
              ...(input.deliveryGuard ? { deliveryGuard: input.deliveryGuard } : {}),
            },
            reviveTerminalDuplicate: input.deliveryGuard?.type === "RESERVATION_NEAR_EXPIRY",
          }
        : {
            dedupeKey: input.dedupeKey,
            branchId: input.branchId,
            integrationId: gate.integration.integrationId,
            toPhoneE164: normalizedPhone,
            customerId: input.customerId ?? null,
            kind: "TEMPLATE",
            payloadJson: {
              bodyParams: input.bodyParams,
              ...(input.deliveryGuard ? { deliveryGuard: input.deliveryGuard } : {}),
            },
            templateName: input.templateName,
            templateLang: lang,
            scheduledAt: input.scheduledAt ?? null,
            reviveTerminalDuplicate: input.deliveryGuard?.type === "RESERVATION_NEAR_EXPIRY",
          };
    const dispatchImmediately = input.dispatchMode !== "DEFERRED" && !input.scheduledAt;
    const res = input.finalEligibilityCheck
      ? await withTx(async (tx) => {
        if (!(await input.finalEligibilityCheck!(tx))) return null;
        return enqueueOutbox(outboxInput, tx);
      })
      : dispatchImmediately
        ? await enqueueAndDispatch(outboxInput)
        : await enqueueOutbox(outboxInput);
    if (!res) return { skipped: "stale" };
    if (res.status === "FAILED" || res.status === "CANCELLED") {
      return { skipped: "terminal_duplicate" };
    }

    // المسار العادي يطلق الإرسال داخل enqueueAndDispatch. المسار الذرّي الفوري ينتظر commit أولاً.
    if (input.finalEligibilityCheck && dispatchImmediately) {
      scheduleOutboxDispatch(res.id, "flowNotify");
    }
    return { queued: true, outboxId: res.id, isNew: res.isNew };
  } catch (e) {
    logger.warn(
      { err: e instanceof Error ? e.message : String(e), flowKey: input.flowKey, dedupeKey: input.dedupeKey },
      "flowNotify: تعذّر إرسال إشعار آلي — تُجوهل (الأتمتة لا تُفشِل عملية الأعمال أبداً)",
    );
    return { skipped: "error" };
  }
}

// ── ساعات الدوام (§ج في المواصفة) ───────────────────────────────────────────────────────────────

/**
 * بنية `waHubSettings.businessHoursJson` المُتوقَّعة (JSON حرّ — بلا Zod schema على عمود JSON):
 *   `{ days: number[], from: "HH:MM", to: "HH:MM" }`
 * - `days`: أيام الدوام بترميز `Date.getUTCDay()` **بعد الإزاحة لتوقيت بغداد** (0=الأحد..6=السبت).
 * - `from`/`to`: بداية/نهاية الدوام اليومي، صيغة 24 ساعة "HH:MM"، توقيت بغداد (UTC+3 بلا DST —
 *   نفس الإزاحة الثابتة المُستعمَلة في `catalog/pos.ts`/`onlineOrderService.ts`).
 * - نطاق مقلوب/متساوٍ (`from >= to`) يُعامَل كإعداد غير صالح — تحفّظي: لا يُعتبَر خارج الدوام أبداً.
 */
export interface BusinessHoursConfig {
  days: number[];
  from: string;
  to: string;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** إزاحة بغداد الثابتة (UTC+3، بلا توقيت صيفي) — نمط `catalog/pos.ts`. */
const BAGHDAD_OFFSET_MS = 3 * 60 * 60 * 1000;

function parseBusinessHours(raw: unknown): BusinessHoursConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const days = Array.isArray(o.days)
    ? (o.days.filter((d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6) as number[])
    : null;
  const from = typeof o.from === "string" && HHMM_RE.test(o.from) ? o.from : null;
  const to = typeof o.to === "string" && HHMM_RE.test(o.to) ? o.to : null;
  if (!days || !days.length || !from || !to) return null;
  return { days, from, to };
}

function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/** خارج الدوام؟ بلا إعداد صالح ⇒ تحفّظياً «داخل الدوام» (لا نرسل ردّ «خارج الدوام» بلا سياسة مضبوطة). */
export function isOutsideBusinessHours(raw: unknown, now: Date = new Date()): boolean {
  const cfg = parseBusinessHours(raw);
  if (!cfg) return false;
  const baghdad = new Date(now.getTime() + BAGHDAD_OFFSET_MS);
  const weekday = baghdad.getUTCDay();
  const minutesOfDay = baghdad.getUTCHours() * 60 + baghdad.getUTCMinutes();
  if (!cfg.days.includes(weekday)) return true; // يوم عطلة ⇒ خارج الدوام.
  const from = toMinutes(cfg.from);
  const to = toMinutes(cfg.to);
  if (from >= to) return false; // إعداد غير صالح — تحفّظي.
  return minutesOfDay < from || minutesOfDay >= to;
}

/** حبيبة اليوم المحلي (بغداد) بصيغة YYYYMMDD — لـdedupeKey throttle مرّة/يوم (`AH:{convId}:{yyyymmdd}`). */
export function baghdadYmdCompact(now: Date = new Date()): string {
  const baghdad = new Date(now.getTime() + BAGHDAD_OFFSET_MS);
  const y = baghdad.getUTCFullYear();
  const m = String(baghdad.getUTCMonth() + 1).padStart(2, "0");
  const d = String(baghdad.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}
