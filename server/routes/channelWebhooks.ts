import crypto from "node:crypto";
import { and, eq, not } from "drizzle-orm";
import express, { type Request, type Response, type Router } from "express";
import pino from "pino";
import { channelIntegrations } from "../../drizzle/schema";
import { getDb } from "../db";
import { decryptSecret } from "../services/cryptoService";
import { logAudit } from "../services/auditService";
import { addMessage, upsertConversation } from "../services/conversationService";
import { findIntegrationByVerifyToken } from "../services/integrationService";
import { persistWaEvent, processWaEvent } from "../services/whatsapp/webhookProcessor";

/**
 * Webhook routes لِلقَنوات الخارِجية — شَريحة #5، مُحَدَّثة لِشَريحة #6.
 *
 * مَصدر الـsecrets: DB (مُشَفَّر بـAES-256-GCM) بَدل `.env`. الإدارة عبر:
 *   /settings/integrations (شاشة في النِظام، adminProcedure).
 *
 * الـenv vars القَديمة (WHATSAPP_VERIFY_TOKEN، WHATSAPP_APP_SECRET، ...) لم تَعد مَطلوبة.
 * المُتَطَلَّب الوَحيد في .env: `INTEGRATIONS_ENCRYPTION_KEY` لِفَكّ الـsecrets.
 *
 * تَدفّق webhook:
 *   1. Meta يَضرب GET ?hub.verify_token=... ⇒ نَبحث في DB عَن مُطابِق + نَردّ challenge.
 *   2. Meta يَضرب POST مع X-Hub-Signature-256 ⇒ نَجلب appSecret مِن DB حَسب
 *      branchId الذي طابَق verify_token (مُمَيَّز في URL أو نَجرّب كل الفُروع).
 *   3. HMAC verify timing-safe ⇒ نُضيف رِسالة IN.
 *
 * الأَمان كَما كان: HMAC إلزامي قَبل أَي كَتابة، dedup بـexternalId UNIQUE.
 */

const log = pino({ name: "channel-webhooks" });

/** HMAC verify عام لِـwebhooks مِن Meta (WhatsApp/Instagram). */
function verifyMetaSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || !signatureHeader) return false;
  const sig = signatureHeader.startsWith("sha256=") ? signatureHeader.slice(7) : signatureHeader;
  const expectedBuf = Buffer.from(
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex"),
    "utf8",
  );
  const actualBuf = Buffer.from(sig, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/** decrypt آمن (لا يَرمي عَلى ciphertext مُتَلاعَب به). */
function safeDecrypt(s: string | null): string | null {
  if (!s) return null;
  try { return decryptSecret(s); } catch { return null; }
}

/** يَجلب appSecret لكل تَكامل في قَناة مُحَدَّدة (نَشِط فَقط)، مُفَكّاً، مَع branchId.
 *  مَشترَك بَين Meta (sha256=) و Store (hex خام) — الفَرق في كَيفية التَوقيع. */
interface DecryptedChannelCandidate {
  id: number;
  branchId: number;
  phoneNumberId: string | null;
  wabaId: string | null;
  status: string;
  appSecret: string;
}

async function decryptedAppSecretsFor(
  channel: "WHATSAPP" | "INSTAGRAM" | "STORE",
): Promise<DecryptedChannelCandidate[]> {
  const db = getDb();
  if (!db) return [];
  const rows = await db
    .select({
      id: channelIntegrations.id,
      branchId: channelIntegrations.branchId,
      phoneNumberId: channelIntegrations.phoneNumberId,
      wabaId: channelIntegrations.wabaId,
      status: channelIntegrations.status,
      enc: channelIntegrations.encryptedAppSecret,
    })
    .from(channelIntegrations)
    .where(and(
      eq(channelIntegrations.channel, channel),
      not(eq(channelIntegrations.status, "DISABLED")),
    ));
  const out: DecryptedChannelCandidate[] = [];
  for (const r of rows) {
    const dec = safeDecrypt(r.enc);
    if (dec) {
      out.push({
        id: Number(r.id),
        branchId: Number(r.branchId),
        phoneNumberId: r.phoneNumberId?.trim() || null,
        wabaId: r.wabaId?.trim() || null,
        status: String(r.status),
        appSecret: dec,
      });
    }
  }
  return out;
}

async function findMatchingIntegrationsByHmac(
  channel: "WHATSAPP" | "INSTAGRAM" | "STORE",
  rawBody: Buffer,
  signatureHeader: string | undefined,
  verifierFn: (rawBody: Buffer, sig: string, secret: string) => boolean,
): Promise<DecryptedChannelCandidate[]> {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || !signatureHeader) return [];
  const secrets = await decryptedAppSecretsFor(channel);
  return secrets.filter((s) => verifierFn(rawBody, signatureHeader, s.appSecret));
}

/** يجد الفرع الذي وقع HMAC على الـrawBody لقناة المتجر احادية التكامل. */
async function findBranchByHmac(
  channel: "WHATSAPP" | "INSTAGRAM" | "STORE",
  rawBody: Buffer,
  signatureHeader: string | undefined,
  verifierFn: (rawBody: Buffer, sig: string, secret: string) => boolean,
): Promise<{ branchId: number } | null> {
  const matches = await findMatchingIntegrationsByHmac(channel, rawBody, signatureHeader, verifierFn);
  return matches.length > 0 ? { branchId: matches[0].branchId } : null;
}

function resolveWhatsAppWebhookCandidate(
  matches: DecryptedChannelCandidate[],
  payload: unknown,
): DecryptedChannelCandidate | null {
  const entries = Array.isArray((payload as { entry?: unknown[] } | null)?.entry)
    ? ((payload as { entry: Array<Record<string, unknown>> }).entry ?? [])
    : [];
  const phoneIds = new Set<string>();
  const entryIds = new Set<string>();
  for (const entry of entries) {
    const eid = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (eid) entryIds.add(eid);
    const changes = Array.isArray(entry?.changes) ? (entry.changes as Array<Record<string, unknown>>) : [];
    for (const ch of changes) {
      const meta = (ch?.value as { metadata?: { phone_number_id?: unknown } } | undefined)?.metadata;
      const pid = typeof meta?.phone_number_id === "string" ? meta.phone_number_id.trim() : "";
      if (pid) phoneIds.add(pid);
    }
  }
  const activeMatches = matches.filter((m) => m.status === "ACTIVE");
  if (phoneIds.size > 0) {
    const byPhone = activeMatches.filter((m) => m.phoneNumberId != null && phoneIds.has(m.phoneNumberId));
    return byPhone.length === 1 ? byPhone[0] : null;
  }
  if (entryIds.size > 0) {
    const byEntry = activeMatches.filter((m) => m.wabaId != null && entryIds.has(m.wabaId));
    if (byEntry.length === 1) return byEntry[0];
  }
  if (matches.length === 1 && !matches[0].phoneNumberId) {
    return matches[0];
  }
  return null;
}

function resolveInstagramWebhookCandidate(
  matches: DecryptedChannelCandidate[],
  entryId: string,
  recipientId: string,
): DecryptedChannelCandidate | null {
  const ids = new Set([recipientId, entryId].filter(Boolean));
  const activeMatches = matches.filter((m) => m.status === "ACTIVE");
  const pool = activeMatches.length > 0 ? activeMatches : matches;
  if (ids.size > 0) {
    const explicit = pool.filter(
      (m) =>
        (m.phoneNumberId != null && ids.has(m.phoneNumberId)) ||
        (m.wabaId != null && ids.has(m.wabaId)),
    );
    if (explicit.length === 1) return explicit[0];
    if (explicit.length > 1) return null;
  }
  if (matches.length === 1 && !matches[0].phoneNumberId && !matches[0].wabaId) {
    return matches[0];
  }
  return null;
}

/** HMAC verifier لِـStore (hex خام بَلا sha256= prefix). */
function verifyStoreSignature(rawBody: Buffer, sig: string, secret: string): boolean {
  if (!Buffer.isBuffer(rawBody) || rawBody.length === 0 || !sig) return false;
  const expectedBuf = Buffer.from(
    crypto.createHmac("sha256", secret).update(rawBody).digest("hex"),
    "utf8",
  );
  const actualBuf = Buffer.from(sig, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/** يَجلب مُعرّف تَكامل واتساب لِفَرعٍ مُعطى (بَعد نَجاح HMAC) — لِتَسجيله في waWebhookEvents.integrationId
 *  (سِجلّ خام، تَشخيص/إعادة مُعالَجة — راجِع webhookProcessor.ts). خاصّ بِمَسار whatsapp POST فَقط.
 *  لا فِلتر status: uq_int_branch_channel يَضمن صفّاً واحِداً لِـ(branchId, WHATSAPP). */
async function resolveHmacIntegrationId(branchId: number): Promise<number | null> {
  const db = getDb();
  if (!db) return null;
  const row = (
    await db
      .select({ id: channelIntegrations.id })
      .from(channelIntegrations)
      .where(and(eq(channelIntegrations.branchId, branchId), eq(channelIntegrations.channel, "WHATSAPP")))
      .limit(1)
  )[0];
  return row ? Number(row.id) : null;
}

/**
 * ⛔ حارِس تَعدّد الشركات: `channelWebhooksRouter()` يُستَعمَل بِطَريقَتين — مَسار مُطلَق
 * `/api/webhooks/*` (بَلا سِياق شَركة إطلاقاً؛ لا كوكي جَلسة يَصِل مِن مُزوّد خارِجي) وَمَسار
 * مُقيَّد بِرَمز شَركة `/api/webhooks/company/:code/*` (سِياق الشَركة مَضبوط سَلَفاً عبر
 * `companyCodeTenancyMiddleware` قَبل الوُصول هُنا). في وَضع تَعدّد الشركات، أَي مُعالِج
 * أَدناه يَستَدعي `getDb()` بَلا سِياق شَركة سَيَرمي (تَصميم `db.ts` المُتَعمَّد) داخِل دالّة
 * async — رَفض غَير مُلتَقَط هُناك يُصبِح `unhandledRejection` يُسقِط العَملية كامِلةً
 * (Express 4 لا يَلتَقِط رَفض مُعالِج async تِلقائياً). نَرفُض هُنا بِوُضوح **قَبل** الوُصول
 * لِأَي مُعالِج، فَلا يَتَحقَّق ذلِك السَيناريو إطلاقاً: بِحُلول وَقت أَي مُعالِج، إمّا نَشر
 * أُحادي (`getDb` لا يَرمي لِغِياب السِياق) أَو تَعدّد شركات بِسِياق شَركة مَضبوط فِعلاً.
 * مُصَدَّرة (لا داخِلية) كَي تُختَبَر مُباشَرةً بِلا الحاجة لِتَشغيل خادِم Express كامِل.
 */
export function channelWebhooksRouter(): Router {
  const r = express.Router();
  const rawJson = express.raw({ type: "application/json", limit: "1mb" });

  /**
   * WhatsApp Business Cloud API — verify (GET) + receive (POST).
   * verify_token يُطابِق integration مَوجود في DB ⇒ نَردّ challenge.
   * بَلا integration ⇒ 503.
   */
  r.get("/whatsapp", async (req: Request, res: Response) => {
    const mode = req.query["hub.mode"];
    const token = String(req.query["hub.verify_token"] ?? "");
    const challenge = req.query["hub.challenge"];
    if (mode !== "subscribe" || !token) {
      return res.status(403).send("forbidden");
    }
    let match;
    try {
      match = await findIntegrationByVerifyToken("WHATSAPP", token);
    } catch (err) {
      log.error({ err }, "WhatsApp webhook GET: verify_token lookup failed");
      return res.status(503).send("unavailable");
    }
    if (!match) {
      log.warn({ ip: req.ip }, "WhatsApp webhook GET: verify_token لا يُطابِق");
      return res.status(403).send("forbidden");
    }
    log.info({ branchId: match.branchId }, "WhatsApp webhook: verified");
    return res.status(200).type("text/plain").send(String(challenge ?? "").slice(0, 256));
  });

  /**
   * الجسم يصل هنا كـBuffer خام (rawJson أعلاه) — **بشرط** ألّا يستهلكه محلِّل json عام مُسجَّل قبل
   * تركيب هذا الراوتر (كان `express.json()` العام في server/index.ts يفعل ذلك بالضبط، فيَستحيل
   * تحقّق HMAC من الأصل — راجع server/middleware/bodyParsers.ts والاختبار الانحداري
   * `waWebhookComposed.test.ts` الذي يُثبت هذا حيّاً بترتيب التركيب الحقيقي).
   *
   * التسلسل: HMAC كالسابق (فشل ⇒ 401 دون أي كتابة) ⇒ نجاح ⇒ حفظ الحدث الخام (persistWaEvent)
   * ثم معالجة متزامنة (processWaEvent) داخل try — فشل المعالجة **لا يغيّر الردّ**: الحدث يُعلَّم
   * FAILED داخلياً (processWaEvent نفسها لا ترمي) والكنّاس (outboxSweeper) يعيد محاولته لاحقاً.
   * 200 دائماً بعد نجاح HMAC — المعالجة خفيفة حتماً (الثقيل مؤجَّل لصندوق MEDIA_FETCH) فالردّ يبقى
   * سريعاً وحتمياً؛ لا setImmediate هنا (بخلاف outboxService.enqueueAndDispatch).
   */
  r.post("/whatsapp", rawJson, async (req: Request, res: Response) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).type("text/plain").send("invalid body");
    }
    const raw = req.body;
    const sig = req.headers["x-hub-signature-256"] as string | undefined;
    let matches: DecryptedChannelCandidate[] = [];
    try {
      matches = await findMatchingIntegrationsByHmac("WHATSAPP", raw, sig, verifyMetaSignature);
    } catch (e: any) {
      log.error({ err: e?.message }, "WhatsApp webhook POST: تعذر التحقق من التوقيع");
      return res.status(503).type("text/plain").send("temporary failure");
    }
    if (matches.length === 0) {
      log.warn({ ip: req.ip }, "WhatsApp webhook POST: HMAC غير صحيح او لا تكامل");
      return res.status(401).type("text/plain").send("invalid signature");
    }
    let resolvedBranchId: number | null = matches.length === 1 ? matches[0].branchId : null;
    try {
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch (e: any) {
        log.warn({ err: e?.message, branchId: resolvedBranchId }, "WhatsApp webhook POST: JSON غير صالح");
        await logAudit(
          { user: null, req },
          {
            action: "external.whatsapp.webhook.receive",
            entityType: "waWebhookEvent",
            branchId: resolvedBranchId,
            actor: { source: "external", label: "WhatsApp" },
            outcome: "FAILURE",
          },
        );
        return res.status(200).send("ok");
      }
      const matchedCandidate = resolveWhatsAppWebhookCandidate(matches, payload);
      resolvedBranchId = matchedCandidate?.branchId ?? null;
      let eventId: number;
      try {
        const integrationId = matchedCandidate
          ? (await resolveHmacIntegrationId(matchedCandidate.branchId)) ?? matchedCandidate.id
          : null;
        if (!matchedCandidate) {
          log.warn(
            { candidateBranches: matches.map((m) => m.branchId) },
            "WhatsApp webhook POST: حدث غير مربوط بمعرف رقم هاتف نشط — عزل الحدث دون اسناده لفرع عشوائي",
          );
        }
        ({ id: eventId } = await persistWaEvent(payload, integrationId));
      } catch (persistErr: any) {
        log.error(
          { err: persistErr?.message, branchId: resolvedBranchId },
          "WhatsApp webhook: فشل الحفظ الدائم للحدث — إرجاع 503 لإعادة المحاولة",
        );
        return res.status(503).send("temporary failure");
      }
      try {
        await processWaEvent(eventId);
        try {
          await logAudit(
            { user: null, req },
            {
              action: "external.whatsapp.webhook.receive",
              entityType: "waWebhookEvent",
              entityId: eventId,
              branchId: resolvedBranchId,
              actor: { source: "external", label: "WhatsApp" },
              ...(matchedCandidate ? {} : { outcome: "FAILURE" as const }),
            },
          );
        } catch (auditErr: any) {
          log.warn({ err: auditErr?.message, eventId, branchId: resolvedBranchId }, "WhatsApp webhook: تعذّر كتابة سجل التدقيق بعد الحفظ");
        }
      } catch (processErr: any) {
        try {
          await logAudit(
            { user: null, req },
            {
              action: "external.whatsapp.webhook.receive",
              entityType: "waWebhookEvent",
              entityId: eventId,
              branchId: resolvedBranchId,
              actor: { source: "external", label: "WhatsApp" },
              outcome: "FAILURE",
            },
          );
        } catch (auditErr: any) {
          log.warn({ err: auditErr?.message, eventId, branchId: resolvedBranchId }, "WhatsApp webhook: تعذّر كتابة سجل فشل المعالجة");
        }
        log.error({ err: processErr?.message, eventId, branchId: resolvedBranchId }, "WhatsApp webhook: فشل معالجة الحدث بعد حفظه");
      }
    } catch (e: any) {
      log.error({ err: e?.message, branchId: resolvedBranchId }, "WhatsApp webhook: فشل غير متوقع قبل تثبيت الحدث");
      return res.status(503).send("temporary failure");
    }
    return res.status(200).send("ok");
  });

  /**
   * Instagram Graph webhook — نَفس النَمط، payload = entry[].messaging[].
   */
  r.get("/instagram", async (req: Request, res: Response) => {
    const token = String(req.query["hub.verify_token"] ?? "");
    if (req.query["hub.mode"] !== "subscribe" || !token) return res.status(403).send("forbidden");
    let match;
    try {
      match = await findIntegrationByVerifyToken("INSTAGRAM", token);
    } catch (err) {
      log.error({ err }, "Instagram webhook GET: verify_token lookup failed");
      return res.status(503).send("unavailable");
    }
    if (!match) return res.status(403).type("text/plain").send("forbidden");
    return res.status(200).type("text/plain").send(String(req.query["hub.challenge"] ?? "").slice(0, 256));
  });

  r.post("/instagram", rawJson, async (req: Request, res: Response) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).type("text/plain").send("invalid body");
    }
    const raw = req.body;
    const sig = req.headers["x-hub-signature-256"] as string | undefined;
    let matches: DecryptedChannelCandidate[] = [];
    try {
      matches = await findMatchingIntegrationsByHmac("INSTAGRAM", raw, sig, verifyMetaSignature);
    } catch (e: any) {
      log.error({ err: e?.message }, "Instagram webhook POST: تعذر التحقق من التوقيع");
      return res.status(503).type("text/plain").send("temporary failure");
    }
    if (matches.length === 0) return res.status(401).type("text/plain").send("invalid signature");
    let lastResolvedBranchId: number | null = matches.length === 1 ? matches[0].branchId : null;
    try {
      const payload = JSON.parse(raw.toString("utf8"));
      for (const entry of payload?.entry ?? []) {
        const entryId = String(entry?.id ?? "").trim();
        for (const m of entry?.messaging ?? []) {
          const senderId = String(m?.sender?.id ?? "");
          const recipientId = String(m?.recipient?.id ?? "").trim();
          const externalId = String(m?.message?.mid ?? "");
          const body = m?.message?.text ?? null;
          if (!senderId || !externalId) continue;
          const target = resolveInstagramWebhookCandidate(matches, entryId, recipientId);
          if (!target) {
            log.warn(
              { entryId, recipientId, candidateBranches: matches.map((c) => c.branchId) },
              "Instagram webhook POST: تعذر ربط حساب انستغرام بفرع وحيد — تجاهل امن دون كتابة لفرع خاطئ",
            );
            await logAudit(
              { user: null, req },
              {
                action: "external.instagram.message.receive",
                entityType: "conversationMessage",
                branchId: null,
                actor: { source: "external", label: "Instagram" },
                outcome: "FAILURE",
              },
            );
            continue;
          }
          lastResolvedBranchId = target.branchId;
          const conv = await upsertConversation({
            branchId: target.branchId, channel: "INSTAGRAM", channelHandle: senderId,
          });
          const received = await addMessage({ conversationId: conv.id, direction: "IN", body, externalId });
          await logAudit(
            { user: null, req },
            {
              action: "external.instagram.message.receive",
              entityType: "conversationMessage",
              entityId: received.messageId,
              branchId: target.branchId,
              actor: { source: "external", label: "Instagram" },
              newValue: { deduped: received.deduped },
            },
          );
        }
      }
      return res.status(200).send("ok");
    } catch (e: any) {
      await logAudit(
        { user: null, req },
        {
          action: "external.instagram.message.receive",
          entityType: "conversationMessage",
          branchId: lastResolvedBranchId,
          actor: { source: "external", label: "Instagram" },
          outcome: "FAILURE",
        },
      );
      // لا نُقرّ بالنجاح عند فشل الحفظ: 503 يطلب إعادة الإرسال، وexternalId يمنع التكرار عند وصوله لاحقاً.
      log.error({ err: e?.message, branchId: lastResolvedBranchId }, "Instagram webhook: فشل");
      return res.status(503).send("temporary failure");
    }
  });

  /**
   * Store webhook — Salla/Zid/WooCommerce/Shopify.
   * يَجَرّب كل الفُروع لِيَجد الـsecret المُطابِق (مَشابِه لِـMeta).
   */
  r.post("/store", rawJson, async (req: Request, res: Response) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).type("text/plain").send("invalid body");
    }
    const raw = req.body;
    const sig = (req.headers["x-webhook-signature"] ?? req.headers["x-store-signature"]) as string | undefined;
    let match: { branchId: number } | null = null;
    try {
      match = await findBranchByHmac("STORE", raw, sig, verifyStoreSignature);
    } catch (e: any) {
      log.error({ err: e?.message }, "Store webhook POST: تعذر التحقق من التوقيع");
      return res.status(503).type("text/plain").send("temporary failure");
    }
    if (!match) return res.status(401).type("text/plain").send("invalid signature");
    const matchedBranchId = match.branchId;
    try {
      const payload = JSON.parse(raw.toString("utf8"));
      const customerHandle = String(payload?.customer?.id ?? payload?.customer?.email ?? payload?.customer_id ?? "");
      const externalId = String(payload?.id ?? payload?.event_id ?? "");
      const body = payload?.note ?? payload?.message ?? `طَلب جَديد #${payload?.order_number ?? payload?.id}`;
      if (!customerHandle || !externalId) {
        await logAudit(
          { user: null, req },
          {
            action: "external.store.message.receive",
            entityType: "conversationMessage",
            branchId: matchedBranchId,
            actor: { source: "external", label: "متجر متكامل" },
            outcome: "FAILURE",
          },
        );
        return res.status(400).send("missing fields");
      }
      const conv = await upsertConversation({
        branchId: matchedBranchId,
        channel: "STORE",
        channelHandle: customerHandle,
        displayName: payload?.customer?.name ?? null,
      });
      const received = await addMessage({ conversationId: conv.id, direction: "IN", body, externalId });
      await logAudit(
        { user: null, req },
        {
          action: "external.store.message.receive",
          entityType: "conversationMessage",
          entityId: received.messageId,
          branchId: matchedBranchId,
          actor: { source: "external", label: "متجر متكامل" },
          newValue: { deduped: received.deduped },
        },
      );
      return res.status(200).send("ok");
    } catch (e: any) {
      await logAudit(
        { user: null, req },
        {
          action: "external.store.message.receive",
          entityType: "conversationMessage",
          branchId: matchedBranchId,
          actor: { source: "external", label: "متجر متكامل" },
          outcome: "FAILURE",
        },
      );
      // لا نُقرّ بالنجاح عند فشل الحفظ: 503 يطلب إعادة الإرسال، وexternalId يمنع التكرار عند وصوله لاحقاً.
      log.error({ err: e?.message, branchId: matchedBranchId }, "Store webhook: فَشل");
      return res.status(503).send("temporary failure");
    }
  });

  r.use((_req, res) => {
    res.status(404).json({ ok: false, error: "webhook_not_found" });
  });

  return r;
}
