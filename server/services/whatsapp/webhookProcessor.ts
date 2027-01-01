/**
 * معالجة أحداث WhatsApp Cloud API webhook — قلب شريحة #١ (نواة Cloud API). يعمل فوق صندوق الأحداث
 * الخام `waWebhookEvents` (سِجلّ خام تسلسلي — تشخيص/إعادة معالجة عند الفشل):
 *
 *   1. `persistWaEvent`: يُدرج الحمولة الخام PENDING فور نجاح HMAC (channelWebhooks.ts) — الحفظ
 *      مستقلٌّ عن نجاح المعالجة، فرسالة وصلت فعلياً لا تُفقَد حتى لو رمت المعالجة استثناءً غير متوقّع.
 *   2. `processWaEvent`: idempotent (PROCESSED ⇒ خروج فوري) — يوجّه كل `value` لفرعه الحاكم عبر
 *      `phone_number_id`، يُدرج الرسائل الواردة (مع ربط تلقائي بالعميل + جدولة جلب وسائط مؤجَّل)،
 *      يُسجّل صدى تطبيق الهاتف (تعايش)، ويُحدّث حالات التسليم برتابة صارمة. أي استثناء ⇒ الحدث
 *      كاملاً FAILED (attempts+1) ليُعاد عبر `retryFailedWaEvents` — لا نصف معالجة صامتة.
 *   3. `retryFailedWaEvents`: يلتقط FAILED بـ`attempts<5` الأقدم فالأقدم ويعيد المحاولة — يُستدعى
 *      من نبضة `outboxSweeper` بعد معالجة الصندوق الصادر (نفس الدقيقة، لا جدولة مستقلّة).
 *
 * **لماذا لا معاملة واحدة كبرى لكل حدث:** الخطوات الفرعية (upsertConversation/addMessage/
 * enqueueOutbox) كلٌّ منها يفتح معاملته الذرّية الخاصة (تصميم موروث من conversationService/
 * outboxService — راجع تعليق outboxService.ts §finalizeSendSuccess لنفس القيد). التركيب متسلسلٌ
 * لا ذرّيٌّ عبر كامل الحدث، لكن **كل خطوة idempotent بذاتها** (dedup بـexternalId/dedupeKey) ⇒
 * إعادة معالجة حدثٍ فشل جزئياً تُكمل بأمان بلا ازدواج (الخطوات المكتملة سلفاً تصير no-op).
 */
import { and, asc, desc, eq, inArray, isNull, like, lt, ne, or, sql } from "drizzle-orm";
import { isDupEntry } from "@shared/errorMap.ar";
import {
  channelIntegrations,
  conversationMessages,
  conversations,
  customerFeedback,
  customers,
  users,
  waHubSettings,
  waKeywordRules,
  waOutbox,
  waWebhookEvents,
} from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import { phoneMatchSuffix } from "../../lib/similarMatch";
import { logger } from "../../logger";
import { addMessage, upsertConversation } from "../conversationService";
import { requireDb, withTx } from "../tx";
import { syncBroadcastRecipientFromOutbox } from "./broadcastDispatch";
import { resolveWaSender } from "./contactResolver";
import { baghdadYmdCompact, checkAutomationGate, getWaHubSettings, isOutsideBusinessHours } from "./flowNotify";
import { enqueueAndDispatch, enqueueOutbox } from "./outboxService";
import { handlePostDeliveryFeedbackInbound } from "./postDeliveryFeedbackService";

// ── أشكال حمولة Cloud API (تفكيك متسامح — أي حقل غائب لا يرمي) ──────────────────────────────

interface WaMediaRef {
  id?: string;
  mime_type?: string;
  caption?: string;
}

interface WaInboundMessage {
  from?: string;
  to?: string;
  id?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  image?: WaMediaRef;
  document?: WaMediaRef;
  audio?: WaMediaRef;
  video?: WaMediaRef;
  sticker?: WaMediaRef;
  button?: { text?: string };
  interactive?: { button_reply?: { id?: string; title?: string }; list_reply?: { id?: string; title?: string } };
}

interface WaStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  errors?: Array<{ code?: number | string; title?: string }>;
}

interface WaWebhookValue {
  metadata?: { phone_number_id?: string; display_phone_number?: string };
  contacts?: Array<{ profile?: { name?: string } }>;
  messages?: WaInboundMessage[];
  statuses?: WaStatus[];
  /** حمولات تعايش تطبيق الهاتف — رسائل أُرسلت مباشرةً من واتساب للأعمال على الجوال (بيتا Meta). */
  message_echoes?: WaInboundMessage[];
}

interface WaWebhookPayload {
  entry?: Array<{ changes?: Array<{ value?: WaWebhookValue }> }>;
}

// ── وصف نوع الرسالة (نصّ للعرض + مرجع وسائط إن وُجد) ─────────────────────────────────────────

interface DescribedMessage {
  body: string;
  mediaType: string | null;
  mediaId: string | null;
  mimeTypeHint: string | null;
}

const MEDIA_LABEL_AR: Record<string, string> = {
  image: "[صورة]",
  document: "[مستند]",
  audio: "[رسالة صوتية]",
  video: "[فيديو]",
  sticker: "[ملصق]",
};

/** يبني نصّاً عربياً موجزاً + مرجع وسائط (إن وُجد) من رسالة Cloud API — بلا رمي لأي نوعٍ غير متوقّع. */
function describeInboundMessage(msg: WaInboundMessage): DescribedMessage {
  const type = msg.type ?? "";
  if (type === "text") {
    return { body: msg.text?.body?.trim() || "(رسالة فارغة)", mediaType: null, mediaId: null, mimeTypeHint: null };
  }
  const mediaRef =
    type === "image" ? msg.image
    : type === "document" ? msg.document
    : type === "audio" ? msg.audio
    : type === "video" ? msg.video
    : type === "sticker" ? msg.sticker
    : undefined;
  if (mediaRef) {
    const label = MEDIA_LABEL_AR[type] ?? "[وسائط]";
    const caption = typeof mediaRef.caption === "string" && mediaRef.caption.trim() ? `: ${mediaRef.caption.trim()}` : "";
    return {
      body: `${label}${caption}`,
      mediaType: mediaRef.mime_type ?? null,
      mediaId: mediaRef.id ?? null,
      mimeTypeHint: mediaRef.mime_type ?? null,
    };
  }
  if (type === "location") return { body: "[موقع]", mediaType: null, mediaId: null, mimeTypeHint: null };
  if (type === "contacts") return { body: "[جهة اتصال]", mediaType: null, mediaId: null, mimeTypeHint: null };
  if (type === "button") {
    return { body: msg.button?.text?.trim() || "[زرّ ردّ]", mediaType: null, mediaId: null, mimeTypeHint: null };
  }
  if (type === "interactive") {
    const title = msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title;
    return { body: title?.trim() || "[رسالة تفاعلية]", mediaType: null, mediaId: null, mimeTypeHint: null };
  }
  // بند ٥ في المواصفة: نوع غير معروف ⇒ تجاهل مسجَّل، لا فشل. نُدرج وصفاً عاماً كي لا تختفي
  // الرسالة من صندوق الوارد (العميل راسل فعلياً — إسقاطها صامتاً أسوأ من وصفٍ غامض).
  logger.info({ type }, "wa-webhook: نوع رسالة غير مدعوم — أُدرج بوصف عام");
  return { body: `[نوع رسالة غير مدعوم: ${type || "?"}]`, mediaType: null, mediaId: null, mimeTypeHint: null };
}

// ── التوجيه: أي فرعٍ يحكم هذا الـvalue؟ ──────────────────────────────────────────────────────

/** phone_number_id يحسم الفرع ومعرّف التكامل المستقبِل حصراً؛ لا يسقط الى fallbackIntegrationId عند تعارض الرقم او اشتراك اكثر من فرع. */
async function resolveGoverningBranchAndIntegration(
  value: WaWebhookValue,
  fallbackIntegrationId: number | null,
): Promise<{ branchId: number; integrationId: number } | null> {
  const db = requireDb();
  const phoneNumberId = value.metadata?.phone_number_id?.trim();
  if (phoneNumberId) {
    const rows = await db
      .select({ id: channelIntegrations.id, branchId: channelIntegrations.branchId })
      .from(channelIntegrations)
      .where(
        and(
          eq(channelIntegrations.phoneNumberId, phoneNumberId),
          eq(channelIntegrations.channel, "WHATSAPP"),
          eq(channelIntegrations.status, "ACTIVE"),
        ),
      )
      .limit(2);
    return rows.length === 1
      ? { branchId: Number(rows[0].branchId), integrationId: Number(rows[0].id) }
      : null;
  }
  if (fallbackIntegrationId != null) {
    const nonDisabled = await db
      .select({
        id: channelIntegrations.id,
        branchId: channelIntegrations.branchId,
        phoneNumberId: channelIntegrations.phoneNumberId,
        status: channelIntegrations.status,
      })
      .from(channelIntegrations)
      .where(
        and(
          eq(channelIntegrations.channel, "WHATSAPP"),
          sql`${channelIntegrations.status} <> 'DISABLED'`,
        ),
      )
      .limit(2);
    if (
      nonDisabled.length === 1 &&
      Number(nonDisabled[0].id) === fallbackIntegrationId &&
      nonDisabled[0].status === "ACTIVE" &&
      !nonDisabled[0].phoneNumberId?.trim()
    ) {
      return {
        branchId: Number(nonDisabled[0].branchId),
        integrationId: Number(nonDisabled[0].id),
      };
    }
  }
  return null;
}

// ── ربط تلقائي بالعميل (فقط لو المحادثة بلا customerId بعد) ─────────────────────────────────

async function maybeLinkCustomer(conv: { id: number; isNew: boolean }, from: string): Promise<void> {
  const db = requireDb();
  let shouldTry = conv.isNew;
  if (!shouldTry) {
    const row = (await db.select({ customerId: conversations.customerId }).from(conversations).where(eq(conversations.id, conv.id)).limit(1))[0];
    shouldTry = row != null && row.customerId == null;
  }
  if (!shouldTry) return;
  const resolved = await resolveWaSender(from);
  if (resolved.kind !== "single") return; // multiple/none ⇒ لا ربط (قاعدة صلبة — الخطر ٤).
  // حارس customerId IS NULL في WHERE: لا يستبدل ربطاً وقع بين الفحص أعلاه وهذا التحديث (سباق نادر).
  await db
    .update(conversations)
    .set({ customerId: resolved.customerId })
    .where(and(eq(conversations.id, conv.id), isNull(conversations.customerId)));
}

// ── إلغاء الاشتراك التلقائي من الوارد (بنك جهات الاتصال، S3) ─────────────────────────────────

/** افتراضي حين waHubSettings.optOutKeywords فارغ/غير مضبوط — كلمات إلغاء اشتراك عربية/إنجليزية شائعة. */
const DEFAULT_OPT_OUT_KEYWORDS = ["ايقاف", "إيقاف", "الغاء", "إلغاء", "stop", "unsubscribe"];

/** يقرأ optOutKeywords (نصّ مفصول بفواصل/أسطر) ويُعيد قائمة كلمات مُطبَّعة (lowercase، بلا فراغات). */
function parseOptOutKeywords(raw: string | null | undefined): string[] {
  const t = (raw ?? "").trim();
  if (!t) return DEFAULT_OPT_OUT_KEYWORDS;
  const parsed = t
    .split(/[,\n]+/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
  return parsed.length ? parsed : DEFAULT_OPT_OUT_KEYWORDS;
}

/**
 * يفحص نصّ رسالة IN مقابل كلمات إلغاء الاشتراك المفتاحية (مطابقة «يحوي» بسيطة حتمية — نفس نهج
 * waKeywordRules في autoCreate.ts) ويُحدّث waConsent='OPTED_OUT' على العميل المربوط إن تطابقت.
 * محميّة بذاتها (try/catch داخلي) — فشلها **لا يجب** أن يُفشل استقبال رسالة واتساب فعلية؛ ولا ردّ
 * آلي هنا (قالب التأكيد يأتي لاحقاً في S4) — فقط تسجيل الحالة. بلا customerId ⇒ لا شيء (لا نعرف
 * صاحب الموافقة).
 */
async function maybeCaptureOptOut(customerId: number | null, messageBody: string): Promise<void> {
  if (!customerId) return;
  try {
    const db = requireDb();
    const normalizedBody = (messageBody ?? "")
      .trim()
      .replace(/^[\s.,!?;:،؛؟"'()\[\]{}\-_]+|[\s.,!?;:،؛؟"'()\[\]{}\-_]+$/g, "")
      .trim()
      .toLowerCase();
    if (!normalizedBody) return;

    const settings = (
      await db.select({ optOutKeywords: waHubSettings.optOutKeywords }).from(waHubSettings).where(eq(waHubSettings.id, 1)).limit(1)
    )[0];
    const keywords = parseOptOutKeywords(settings?.optOutKeywords);
    const matched = keywords.some((k) => {
      const kw = (k ?? "")
        .trim()
        .replace(/^[\s.,!?;:،؛؟"'()\[\]{}\-_]+|[\s.,!?;:،؛؟"'()\[\]{}\-_]+$/g, "")
        .trim()
        .toLowerCase();
      return Boolean(kw) && normalizedBody === kw;
    });
    if (!matched) return;

    const cust = (await db.select({ waConsent: customers.waConsent }).from(customers).where(eq(customers.id, customerId)).limit(1))[0];
    if (!cust || cust.waConsent === "OPTED_OUT") return;

    await db
      .update(customers)
      .set({ waConsent: "OPTED_OUT", waConsentAt: sql`NOW()`, waConsentSource: "AUTO_KEYWORD" })
      .where(eq(customers.id, customerId));
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e) }, "wa-webhook: تعذّر التقاط إلغاء الاشتراك من الوارد — تُجوهل");
  }
}

async function isCustomerOptedOut(customerId: number): Promise<boolean> {
  const db = requireDb();
  const row = (await db.select({ waConsent: customers.waConsent }).from(customers).where(eq(customers.id, customerId)).limit(1))[0];
  return row?.waConsent === "OPTED_OUT";
}

// ── الردّ الآلي (T4.2 §ج) ─────────────────────────────────────────────────────────────────────

/**
 * الردّ الآلي بعد ساعات الدوام — خلف مفتاح `autoReplyAfterHours` (افتراضياً OFF). النافذة الحرّة
 * مفتوحة يقيناً هنا (العميل راسلنا للتو) ⇒ نصّ جلسة حرّ (SESSION_TEXT) لا قالب — أوفر وأسرع.
 * throttle مرّة واحدة/محادثة/يوم (توقيت بغداد) عبر dedupeKey `AH:{convId}:{yyyymmdd}`. محميّة
 * بذاتها (try/catch داخلي) — فشلها لا يجب أن يُفشل استقبال رسالة واتساب فعلية.
 */
async function maybeSendAfterHoursReply(params: {
  conversationId: number;
  branchId: number;
  receivingIntegrationId: number | null;
  toPhoneE164: string;
  customerId: number | null;
}): Promise<void> {
  try {
    const gate = await checkAutomationGate("autoReplyAfterHours", params.branchId);
    if (!gate.ok) return;
    if (!gate.settings.afterHoursReply?.trim()) return;
    if (!isOutsideBusinessHours(gate.settings.businessHoursJson)) return;
    if (params.customerId != null && (await isCustomerOptedOut(params.customerId))) return;

    await enqueueAndDispatch({
      dedupeKey: `AH:${params.conversationId}:${baghdadYmdCompact()}`,
      branchId: params.branchId,
      integrationId: params.receivingIntegrationId ?? gate.integration.integrationId,
      conversationId: params.conversationId,
      toPhoneE164: params.toPhoneE164,
      kind: "SESSION_TEXT",
      payloadJson: { text: gate.settings.afterHoursReply },
    });
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e) }, "wa-webhook: تعذّر إرسال الردّ الآلي خارج الدوام — تُجوهل");
  }
}

/**
 * ردّ الترحيب — أوّل رسالة من محادثة **جديدة تماماً** (أُنشئت الآن)، خلف مفتاح `autoReplyWelcome`
 * (افتراضياً OFF). نصّ جلسة حرّ، dedupeKey `WELCOME:{convId}` ⇒ مرّة واحدة للأبد لكل محادثة. محميّة
 * بذاتها — فشلها لا يجب أن يُفشل استقبال رسالة واتساب فعلية.
 */
async function maybeSendWelcomeReply(params: {
  conversationId: number;
  isNew: boolean;
  branchId: number;
  receivingIntegrationId: number | null;
  toPhoneE164: string;
  customerId: number | null;
}): Promise<void> {
  if (!params.isNew) return;
  try {
    const gate = await checkAutomationGate("autoReplyWelcome", params.branchId);
    if (!gate.ok) return;
    if (!gate.settings.welcomeReply?.trim()) return;
    if (params.customerId != null && (await isCustomerOptedOut(params.customerId))) return;

    await enqueueAndDispatch({
      dedupeKey: `WELCOME:${params.conversationId}`,
      branchId: params.branchId,
      integrationId: params.receivingIntegrationId ?? gate.integration.integrationId,
      conversationId: params.conversationId,
      toPhoneE164: params.toPhoneE164,
      kind: "SESSION_TEXT",
      payloadJson: { text: gate.settings.welcomeReply },
    });
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e) }, "wa-webhook: تعذّر إرسال ردّ الترحيب — تُجوهل");
  }
}

// ── CSAT — التقاط ردّ الزرّ التفاعلي والفرز الآلي ───────────────────────────────────────────────────

async function maybeApplyInboundTriage(params: {
  conversationId: number;
  branchId: number;
  messageBody: string;
}): Promise<void> {
  try {
    const settings = await getWaHubSettings();
    if (settings.killSwitch || !settings.autoTaskEnabled || settings.triageMode === "MANUAL") return;
    const db = requireDb();
    const [conv] = await db
      .select({ assignedTo: conversations.assignedTo })
      .from(conversations)
      .where(eq(conversations.id, params.conversationId))
      .limit(1);
    if (!conv || conv.assignedTo != null) return;

    const normalized = (params.messageBody ?? "").trim().toLowerCase();
    const rules = await db
      .select({
        pattern: waKeywordRules.pattern,
        matchKind: waKeywordRules.matchKind,
      })
      .from(waKeywordRules)
      .where(
        and(
          eq(waKeywordRules.isActive, true),
          or(isNull(waKeywordRules.branchId), eq(waKeywordRules.branchId, params.branchId)),
        ),
      )
      .orderBy(desc(waKeywordRules.priority));

    const matchedRule = rules.find((r) => {
      const pat = (r.pattern ?? "").trim().toLowerCase();
      return Boolean(pat) && normalized.includes(pat);
    });
    if (settings.triageMode === "KEYWORD_ONLY" && !matchedRule) return;

    const [agent] = await db
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.isActive, true),
          eq(users.branchId, params.branchId),
          inArray(users.role, ["cashier", "sales_rep", "manager"]),
        ),
      )
      .orderBy(asc(users.id))
      .limit(1);
    if (!agent) return;

    await db
      .update(conversations)
      .set({ assignedTo: Number(agent.id) })
      .where(and(eq(conversations.id, params.conversationId), isNull(conversations.assignedTo)));
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e) }, "wa-webhook: تعذر تطبيق الفرز الالي للمحادثة");
  }
}

async function maybeCaptureCsatReply(params: {
  conversationId: number;
  branchId: number;
  customerId: number | null;
  messageBody: string;
}): Promise<void> {
  if (!params.customerId) return;
  try {
    const trimmed = (params.messageBody ?? "").trim();
    if (!/^[1-5]$/.test(trimmed)) return;
    const rating = Number(trimmed);
    const db = requireDb();
    const customerId = params.customerId;
    const runTx =
      typeof (db as { transaction?: unknown }).transaction === "function"
        ? <T>(fn: (tx: typeof db) => Promise<T>) => db.transaction(fn as never)
        : <T>(fn: (tx: typeof db) => Promise<T>) => fn(db);

    await runTx(async (tx) => {
      const promptQuery = tx
        .select({ id: waOutbox.id, createdAt: waOutbox.createdAt })
        .from(waOutbox)
        .where(
          and(
            eq(waOutbox.conversationId, params.conversationId),
            like(waOutbox.dedupeKey, "CSAT:%"),
          ),
        )
        .orderBy(desc(waOutbox.id))
        .limit(1);
      const [prompt] = await (typeof promptQuery.for === "function"
        ? promptQuery.for("update")
        : promptQuery);
      if (!prompt) return;

      const surveyMarker = `[WA_CSAT:${prompt.id}]`;
      const existingQuery = tx
        .select({ id: customerFeedback.id })
        .from(customerFeedback)
        .where(
          and(
            eq(customerFeedback.customerId, customerId),
            eq(customerFeedback.category, "GENERAL"),
            like(customerFeedback.comment, `%${surveyMarker}%`),
          ),
        )
        .limit(1);
      const [existing] = await (typeof existingQuery.for === "function"
        ? existingQuery.for("update")
        : existingQuery);
      if (existing) return;

      const [actorUser] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.isActive, true))
        .orderBy(asc(users.id))
        .limit(1);
      if (!actorUser) return;

      await tx.insert(customerFeedback).values({
        customerId,
        branchId: params.branchId,
        rating,
        category: "GENERAL",
        sentiment: rating >= 4 ? "POSITIVE" : rating === 3 ? "NEUTRAL" : "NEGATIVE",
        comment: `رد استبيان CSAT عبر واتساب (${rating}/5) ${surveyMarker}`,
        issueStatus: rating <= 2 ? "NEW" : rating === 3 ? "IN_PROGRESS" : "RESOLVED",
        createdBy: Number(actorUser.id),
      });
    });
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e) }, "wa-webhook: تعذر تسجيل رد استبيان CSAT");
  }
}



// ── الرسائل الواردة (messages[]) ──────────────────────────────────────────────────────────────

async function processInboundMessages(
  value: WaWebhookValue,
  branchId: number,
  receivingIntegrationId: number | null,
): Promise<void> {
  const db = requireDb();
  const businessSuffix = phoneMatchSuffix(value.metadata?.display_phone_number ?? null);
  const displayName = value.contacts?.[0]?.profile?.name ?? null;

  for (const msg of value.messages ?? []) {
    const from = String(msg.from ?? "").trim();
    const externalId = String(msg.id ?? "").trim();
    if (!from || !externalId) continue; // تسامح — حقول أساسية ناقصة تُهمَل بصمت.

    // صدى تعايش داخل messages[] نفسها: from == رقم العمل ⇒ OUT لا IN (بند ٣ في المواصفة).
    if (businessSuffix && phoneMatchSuffix(from) === businessSuffix) {
      await recordEcho(branchId, msg);
      continue;
    }

    const conv = await upsertConversation({ branchId, channel: "WHATSAPP", channelHandle: from, displayName });
    await maybeLinkCustomer(conv, from);

    const desc = describeInboundMessage(msg);
    const { messageId, deduped } = await addMessage({
      conversationId: conv.id,
      direction: "IN",
      body: desc.body,
      mediaType: desc.mediaType,
      externalId,
    });

    // lastInboundAt فقط لأوّل استلام حقيقي — إعادة webhook (retry مطابق بexternalId) لا تُنعش
    // نافذة الردّ الحرّ ٢٤ ساعة زوراً. لكن جدولة الوسائط أدناه **لا** تُشرَط بـ!deduped: enqueueOutbox
    // idempotent بذاتها (dedupeKey فريد) ⇒ استدعاؤها مجدَّداً آمن دائماً، وشرطها بعدم التكرار كان
    // يُفلت ثغرة صامتة: لو فشل الحدث **بعد** إدراج الرسالة (مثلاً بسبب حدثٍ لاحق في نفس الدفعة)
    // فإن retryFailedWaEvents كان سيُعيد معالجة رسالةٍ مُكرَّرة (deduped=true) فيتخطّى جدولة الوسائط
    // للأبد — لا فرصة ثانية لجلبها.
    if (!deduped) {
      await db
        .update(conversations)
        .set({
          lastInboundAt: sql`NOW()`,
          ...(receivingIntegrationId != null
            ? { lastInboundIntegrationId: receivingIntegrationId }
            : {}),
        })
        .where(eq(conversations.id, conv.id));

      // نظام المهام (S2، ٢٣/٧/٢٦): كل رسالة IN أولى (غير مُكرَّرة) قد تُنشئ مهمة تلقائياً حسب وضع
      // فرز waHubSettings. نقطة الاستدعاء هنا لا في addMessage (الأقلّ تدخلاً — addMessage عامّة
      // تُستعمَل أيضاً لصدى OUT ولقنوات أخرى بلا سياق فرع/قناة كافٍ لبناء مهمة). معاملة مستقلّة
      // (maybeCreateTaskForInbound تفتح withTx خاصة بها لأن addMessage أعلاه أغلقت معاملتها
      // بالفعل) محميّة بـtry: فشل الفرز التلقائي **لا يجب** أن يُفشل استقبال رسالة واتساب فعلية
      // (وإلا الحدث كاملاً FAILED فيُعاد لاحقاً عبر retryFailedWaEvents رغم نجاح استلام الرسالة).
      const convNow = (
        await db.select({ customerId: conversations.customerId }).from(conversations).where(eq(conversations.id, conv.id)).limit(1)
      )[0];
      const linkedCustomerId = convNow?.customerId != null ? Number(convNow.customerId) : null;

      // بنك جهات الاتصال (S3، ٢٣/٧/٢٦): كلمة إلغاء اشتراك في الوارد ⇒ waConsent='OPTED_OUT' على
      // العميل المربوط. الدالة محميّة بذاتها (try/catch داخلي) — لا حاجة لغلافٍ هنا.
      await maybeCaptureOptOut(linkedCustomerId, desc.body);
      const feedbackHandled = await handlePostDeliveryFeedbackInbound({
        conversationId: conv.id,
        branchId,
        receivingIntegrationId,
        fromPhoneRaw: from,
        customerId: linkedCustomerId,
        messageBody: desc.body,
        buttonId: msg.interactive?.button_reply?.id ?? msg.interactive?.list_reply?.id ?? null,
      });
      if (!feedbackHandled) {
        await maybeCaptureCsatReply({ conversationId: conv.id, branchId, customerId: linkedCustomerId, messageBody: desc.body });
      }
      await maybeApplyInboundTriage({ conversationId: conv.id, branchId, messageBody: desc.body });

      // الأتمتة الخلفية (T4.2): الردّ الآلي (ترحيب/خارج الدوام) + التقاط تقييم CSAT — كلّها خلف
      // مفاتيح OFF افتراضياً ومحميّة بذاتها (try/catch داخلي في كل دالة) — لا تُفشِل الاستقبال أبداً.
      await maybeSendWelcomeReply({
        conversationId: conv.id,
        isNew: conv.isNew,
        branchId,
        receivingIntegrationId,
        toPhoneE164: from,
        customerId: linkedCustomerId,
      });
      await maybeSendAfterHoursReply({
        conversationId: conv.id,
        branchId,
        receivingIntegrationId,
        toPhoneE164: from,
        customerId: linkedCustomerId,
      });
    }

    if (desc.mediaId) {
      // جلب مؤجَّل فقط — روابط Graph تنتهي بسرعة، الخفّة هنا مقصودة (mediaService.fetchInboundMedia
      // يتولّى الجلب الفعلي عبر الصندوق الصادر). dedupeKey يمنع ازدواج جدولة عند إعادة webhook/retry.
      await enqueueOutbox({
        dedupeKey: `MF:${externalId}`,
        branchId,
        integrationId: receivingIntegrationId,
        kind: "MEDIA_FETCH",
        payloadJson: { mediaId: desc.mediaId, messageId, mimeTypeHint: desc.mimeTypeHint },
      });
    }
  }
}

/** يسجّل رسالة صدى (تعايش تطبيق الهاتف) كـOUT — تسامح كامل: أي شكل غير مفهوم لا يرمي (بند ٣). */
async function recordEcho(branchId: number, msg: WaInboundMessage): Promise<void> {
  try {
    const to = String(msg.to ?? "").trim();
    const externalId = String(msg.id ?? "").trim();
    if (!to || !externalId) return; // شكل غير مفهوم (لا مستلم مُعرَّف) ⇒ تجاهل صامت.
    const conv = await upsertConversation({ branchId, channel: "WHATSAPP", channelHandle: to });
    const desc = describeInboundMessage(msg);
    const db = requireDb();
    try {
      await db.insert(conversationMessages).values({
        conversationId: conv.id,
        direction: "OUT",
        body: desc.body,
        mediaType: desc.mediaType,
        externalId,
        origin: "PHONE_APP",
      });
    } catch (e) {
      if (!isDupEntry(e)) throw e; // uq_msg_external: صدى مُعاد (retry) ⇒ نجاح صامت.
    }
  } catch (e) {
    logger.warn({ err: e instanceof Error ? e.message : String(e) }, "wa-webhook: صدى تعايش بشكلٍ غير متوقّع — تُجوهل");
  }
}

async function processEchoArray(branchId: number, echoes: WaInboundMessage[]): Promise<void> {
  for (const msg of echoes) await recordEcho(branchId, msg);
}

// ── حالات التسليم (statuses[]) — رتابة صارمة ─────────────────────────────────────────────────

const STATUS_RANK: Record<string, number> = { PENDING: 0, SENT: 1, DELIVERED: 2, READ: 3 };

function parseWaTimestamp(raw: string | undefined): Date | null {
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000);
}

async function processStatuses(statuses: WaStatus[]): Promise<void> {
  const db = requireDb();
  for (const st of statuses) {
    const wamid = String(st?.id ?? "").trim();
    const rawStatus = String(st?.status ?? "").trim().toLowerCase();
    if (!wamid || !rawStatus) continue; // تسامح — بلا id/status لا شيء نطابقه.

    const row = (
      await db
        .select({ id: conversationMessages.id, deliveryStatus: conversationMessages.deliveryStatus })
        .from(conversationMessages)
        .where(eq(conversationMessages.externalId, wamid))
        .limit(1)
    )[0];
    // البث التسويقي (S5، T5.2): رسائل الحملات (waOutbox.campaignId مضبوط) لا صفّ conversationMessages
    // لها إطلاقاً — لا محادثة فردية لبثٍّ جماعي (broadcastDispatch لا يمرّر conversationId عند
    // enqueueOutbox). غياب row أعلاه إذن لا يعني بالضرورة سباق ترتيب؛ نبحث أيضاً في waOutbox
    // بالwamid لنعرف: صفّ waOutbox موجود (بحملة أو بدونها) ⇒ الرسالة وصلت فعلاً ولا تنتظر شيئاً.
    const outboxRow = (
      await db.select({ id: waOutbox.id, campaignId: waOutbox.campaignId }).from(waOutbox).where(eq(waOutbox.wamid, wamid)).limit(1)
    )[0];

    if (!row && !outboxRow) {
      // سباق الترتيب (بند ٤): الحالة سبقت صفّ الرسالة/waOutbox.wamid (finalizeSendSuccess لم يكتب
      // بعد، أو حدثا webhook متزامنان). نرمي خطأً مميّزاً يُعلِّم الحدث **كاملاً** FAILED ليُعاد عبر
      // retryFailedWaEvents بعد وصول الرسالة — لا نُسقط تحديث الحالة صامتاً.
      throw new Error(`wa-status-race: wamid ${wamid} لا يطابق أيّ رسالة صادرة بعد.`);
    }

    const waTimestamp = parseWaTimestamp(st.timestamp);
    const isCampaignRow = outboxRow?.campaignId != null;

    if (rawStatus === "failed") {
      const errorCode = st.errors?.[0]?.code != null ? String(st.errors[0].code).slice(0, 20) : null;
      const lastError = (st.errors?.[0]?.title ?? "فشل تسليم الرسالة عبر واتساب.").slice(0, 500);
      // ذرّي: تحديث حالة الرسالة + إعلام waOutbox (+ ربط مستلم الحملة إن وُجد) معاً — عملية عمل
      // واحدة (بند §٥ الذرّية).
      await withTx(async (tx) => {
        if (row) {
          await tx
            .update(conversationMessages)
            .set({
              deliveryStatus: "FAILED",
              errorCode,
              statusUpdatedAt: sql`NOW()`,
              ...(waTimestamp ? { waTimestamp } : {}),
            })
            .where(eq(conversationMessages.id, row.id));
        }
        await tx.update(waOutbox).set({ status: "FAILED", lastError }).where(eq(waOutbox.wamid, wamid));
        if (isCampaignRow) {
          await syncBroadcastRecipientFromOutbox(tx, { outboxId: outboxRow!.id, wamid, status: "FAILED", errorCode });
        }
      });
      continue;
    }

    const normalized = rawStatus.toUpperCase();
    const newRank = STATUS_RANK[normalized];
    if (newRank == null) {
      logger.info({ status: rawStatus, wamid }, "wa-webhook: حالة غير معروفة — تُجوهل (بند ٥)");
      continue;
    }

    await withTx(async (tx) => {
      if (row) {
        const [lockedMsg] = await tx
          .select({ deliveryStatus: conversationMessages.deliveryStatus })
          .from(conversationMessages)
          .where(eq(conversationMessages.id, row.id))
          .for("update")
          .limit(1);
        const currentStatus = lockedMsg?.deliveryStatus ?? "PENDING";
        const currentRank =
          currentStatus === "FAILED" ? -1 : (STATUS_RANK[currentStatus] ?? 0);
        if (newRank > currentRank) {
          await tx
            .update(conversationMessages)
            .set({
              deliveryStatus: normalized as "SENT" | "DELIVERED" | "READ",
              statusUpdatedAt: sql`NOW()`,
              ...(waTimestamp ? { waTimestamp } : {}),
            })
            .where(eq(conversationMessages.id, row.id));
        }
      }
      if (
        isCampaignRow &&
        (normalized === "SENT" ||
          normalized === "DELIVERED" ||
          normalized === "READ")
      ) {
        await syncBroadcastRecipientFromOutbox(tx, {
          outboxId: outboxRow!.id,
          wamid,
          status: normalized,
          errorCode: null,
        });
      }
    });
  }
}

// ── صندوق الأحداث الخام: حفظ + معالجة + إعادة محاولة ─────────────────────────────────────────

/** يُدرج الحمولة الخام PENDING فور نجاح HMAC — الحفظ سابق للمعالجة ومستقلّ عنها (لا فقد رسالة). */
export async function persistWaEvent(payload: unknown, integrationId: number | null): Promise<{ id: number }> {
  const db = requireDb();
  const res = await db.insert(waWebhookEvents).values({
    channel: "WHATSAPP",
    integrationId: integrationId ?? null,
    payloadJson: (payload ?? {}) as Record<string, unknown>,
    status: "PENDING",
  });
  return { id: extractInsertId(res) };
}

function extractAffectedRows(result: unknown): number | undefined {
  const raw =
    (result as [{ affectedRows?: number }])?.[0]?.affectedRows ??
    (result as { affectedRows?: number })?.affectedRows;
  return typeof raw === "number" ? raw : undefined;
}

async function claimAndProcessWaEvent(eventId: number): Promise<boolean> {
  const db = requireDb();
  const event = (await db.select().from(waWebhookEvents).where(eq(waWebhookEvents.id, eventId)).limit(1))[0];
  if (!event) return false; // غير موجود — لا يُفترض حدوثه في الاستعمال الطبيعي؛ لا شيء لفعله.
  if (event.status === "PROCESSED") return false;

  // حجز ذرّي مشروط يمنع معالجة الحدث ذاته بالتوازي بين عاملين أو بين استلام HTTP ونبضة الإعادة.
  // أثناء التنفيذ يُختم processedAt=NOW() مع بقاء status='PENDING'، ويُصفَّر processedAt عند الفشل.
  const claimResult = await db
    .update(waWebhookEvents)
    .set({ status: "PENDING", processedAt: sql`NOW()` })
    .where(
      and(
        eq(waWebhookEvents.id, eventId),
        ne(waWebhookEvents.status, "PROCESSED"),
        or(
          eq(waWebhookEvents.status, "FAILED"),
          isNull(waWebhookEvents.processedAt),
          sql`${waWebhookEvents.processedAt} < DATE_SUB(NOW(), INTERVAL 5 MINUTE)`,
        ),
      ),
    );
  if (extractAffectedRows(claimResult) === 0) return false;

  try {
    const payload = event.payloadJson as WaWebhookPayload;
    const fallbackIntegrationId = event.integrationId != null ? Number(event.integrationId) : null;

    for (const entry of payload?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        const value = change?.value;
        if (!value) continue;

        const hasInbound = (value.messages?.length ?? 0) > 0 || (value.message_echoes?.length ?? 0) > 0;
        let branchId: number | null = null;
        let receivingIntegrationId: number | null = null;
        if (hasInbound) {
          const resolved = await resolveGoverningBranchAndIntegration(value, fallbackIntegrationId);
          if (!resolved) {
            throw new Error(
              "wa-webhook: تعذّر تحديد الفرع الحاكم لهذا الحدث (phone_number_id لا يطابق تكاملاً نشطاً، ولا تكامل احتياطي مرّر HMAC).",
            );
          }
          branchId = resolved.branchId;
          receivingIntegrationId = resolved.integrationId;
        }

        if (value.messages?.length) await processInboundMessages(value, branchId!, receivingIntegrationId);
        if (value.message_echoes?.length) await processEchoArray(branchId!, value.message_echoes);
        if (value.statuses?.length) await processStatuses(value.statuses);
      }
    }

    await db.update(waWebhookEvents).set({ status: "PROCESSED", processedAt: sql`NOW()` }).where(eq(waWebhookEvents.id, eventId));
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    await db
      .update(waWebhookEvents)
      .set({
        status: "FAILED",
        attempts: sql`${waWebhookEvents.attempts} + 1`,
        lastError: message,
        processedAt: null,
      })
      .where(eq(waWebhookEvents.id, eventId));
    logger.warn({ err: message, eventId }, "wa-webhook: processWaEvent فشلت — الحدث FAILED للإعادة");
  }
  return true;
}

/** يعالج حدثاً واحداً — idempotent (PROCESSED ⇒ خروج فوري). أي استثناء ⇒ الحدث كاملاً FAILED. */
export async function processWaEvent(eventId: number): Promise<void> {
  await claimAndProcessWaEvent(eventId);
}

/** يعيد محاولة الأحداث الفاشلة (attempts<5) الأقدم فالأقدم — تُستدعى من نبضة outboxSweeper. */
export async function retryFailedWaEvents(limit = 10): Promise<{ retried: number }> {
  const db = requireDb();
  const rows = await db
    .select({ id: waWebhookEvents.id })
    .from(waWebhookEvents)
    .where(
      and(
        lt(waWebhookEvents.attempts, 5),
        or(
          eq(waWebhookEvents.status, "FAILED"),
          and(
            eq(waWebhookEvents.status, "PENDING"),
            sql`${waWebhookEvents.receivedAt} < DATE_SUB(NOW(), INTERVAL 5 MINUTE)`,
            or(
              isNull(waWebhookEvents.processedAt),
              sql`${waWebhookEvents.processedAt} < DATE_SUB(NOW(), INTERVAL 5 MINUTE)`,
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(waWebhookEvents.receivedAt))
    .limit(limit);
  let retried = 0;
  for (const r of rows) {
    if (await claimAndProcessWaEvent(Number(r.id))) retried++;
  }
  return { retried };
}
