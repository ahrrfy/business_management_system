/**
 * جلب وسائط واتساب الواردة — شريحة #١ (نواة Cloud API).
 *
 * روابط Graph لتنزيل الوسائط (lookaside URLs) تنتهي صلاحيتها خلال ~٥ دقائق ⇒ الجلب كله (GET بيانات
 * الوصول + تنزيل البايتات) يتم في محاولة واحدة متتابعة — لا فصل بين الخطوتين عبر محاولات كنّاس
 * منفصلة (المحاولة الثانية ستصل لرابط منتهي الصلاحية).
 *
 * قرار تصميمي (موثَّق كما يطلب التكليف): `fetchInboundMedia` تستقبل `integration` جاهزاً بدل تحميله
 * من DB بنفسها — outboxService يُحمِّله مرّة واحدة في processClaimedRow (لفحص التكامل النشط أصلاً
 * قبل تفريع kind) ويُمرِّره، فتُوفَّر استعلامات DB مكرَّرة. المواصفة لم تُحدّد هذه النقطة صراحةً
 * (وصفت التوقيع بمعامل واحد فقط)؛ إضافة `integration` كمعامل ثانٍ قرار تنفيذي داخلي لا يغيّر السلوك
 * الملحوظ من الخارج (الدالة تبقى غير مصدَّرة إلا عبر البرميل، ولا مستهلك خارجي بعد في هذه المهمة).
 */
import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { eq } from "drizzle-orm";
import { isDupEntry } from "@shared/errorMap.ar";
import { conversationMessages, conversations, waMedia, type WaOutbox } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { withTx } from "../tx";
import { graphFetch, type GraphIntegration } from "./graph";
import { classifyGraphError } from "./sendService";

/** حدّ حجم الوسائط الوارد — يتّفق مع سقوف رفع الصور الأخرى في النظام (نمط productImages). */
const MAX_MEDIA_BYTES = 5 * 1024 * 1024;

/** مضيفات وسائط Meta الموثوقة (لاحقة) — قائمة بيضاء صارمة (EDGE-05). */
const TRUSTED_MEDIA_HOST_SUFFIXES = [
  ".fbcdn.net",
  ".fbsbx.com",
  ".whatsapp.net",
  ".facebook.com",
  ".cdninstagram.com",
];

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast / reserved
  return false;
}

/** يفحص عنوان IPv4 أو IPv6 (بما فيه IPv4-mapped IPv6 بصيغتي dotted وhex) لصدّ SSRF. */
export function isPrivateIpAddress(rawIp: string): boolean {
  const h = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%", 1)[0]!;
  if (!h) return true;
  if (net.isIPv4(h)) return isPrivateIpv4(h);
  if (net.isIPv6(h)) {
    // IPv4-mapped IPv6 بصيغة ::ffff:127.0.0.1
    const v4MappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(h);
    if (v4MappedDotted) return isPrivateIpv4(v4MappedDotted[1]!);
    // IPv4-mapped IPv6 بصيغة ::ffff:7f00:1 أو 0:0:0:0:0:ffff:7f00:1
    const v4MappedHex = /^(?:(?:0{1,4}:){5}|::)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(h);
    if (v4MappedHex) {
      const hi = Number.parseInt(v4MappedHex[1]!, 16);
      const lo = Number.parseInt(v4MappedHex[2]!, 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIpv4(dotted);
    }
    // :: / ::1 / 0:0:0:0:0:0:0:0 / 0:0:0:0:0:0:0:1
    if (/^(?:::|::1|(?:0{1,4}:){7}0{0,3}[01])$/.test(h)) return true;
    const firstHextet = h.split(":")[0] || "";
    const firstVal = Number.parseInt(firstHextet, 16);
    if (Number.isFinite(firstVal)) {
      if ((firstVal & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((firstVal & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((firstVal & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
    return false;
  }
  return false;
}

/** مضيف داخليّ/خاص (منع SSRF) — عناوين حرفية loopback/خاصة/link-local/IPv4-mapped IPv6. */
function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !h ||
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".internal") ||
    h.endsWith(".local")
  ) {
    return true;
  }
  if (net.isIP(h) !== 0) return isPrivateIpAddress(h);
  // IPv4 بصيغ غير قياسية (مثل أرقام عشرية/ثمانية خام) أو IPv6 محاط بنقطتين
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  return false;
}

/**
 * تدقيق ٣/٨ + EDGE-05 (SSRF + تسريب Bearer):
 *  (١) https حصراً، بلا بيانات اعتماد في الرابط، ومنفذ 443 فقط.
 *  (٢) رفض أي مضيف خاص/داخلي/IPv4-mapped IPv6.
 *  (٣) قائمة بيضاء مغلقة (Fail-Closed): السماح فقط بمضيفات Meta الموثوقة أو مضيف apiBaseUrl المُهيّأ
 *      (ومضيفاته الفرعية) لمنع توجيه الخادم إلى مضيفات خارجية عشوائية أو DNS rebinding.
 */
export interface GuardMediaUrlOptions {
  /** عند إعادة التوجيه (3xx): يُمنع أي مضيف فرعي فضفاض `*.apiHost` ويُجرّد التوكن عند تغيّر المضيف. */
  isRedirect?: boolean;
  /** مضيف الخطوة الأولى لمقارنة بقاء المضيف نفسه عند التحويل. */
  initialHost?: string;
}

function extractSafeApiHost(apiBaseUrl?: string | null): string {
  if (!apiBaseUrl) return "";
  try {
    const parsedApi = new URL(apiBaseUrl);
    if (parsedApi.protocol === "https:" && !isPrivateHost(parsedApi.hostname)) {
      return parsedApi.hostname.toLowerCase();
    }
  } catch {
    // ignore malformed apiBaseUrl
  }
  return "";
}

/**
 * يقرّر ما إذا كان مسموحاً إرسال `Authorization: Bearer` فعلياً على السلك في `fetchInboundMedia`:
 * - عند ضبط `apiBaseUrl` مخصّص: يُرسل التوكن حصراً للمضيف الدقيق `host === apiHost` (لا لأي `*.apiHost` ولا لمضيفات CDN).
 * - عند استخدام Meta الافتراضي (دون `apiBaseUrl`): يُرسل في الطلب الأوّل لمضيف Meta الموثوق، ولا يُمرَّر أبداً عبر تحويل إلى مضيف مختلف.
 */
export function shouldSendMediaBearerAuth(
  rawUrl: string,
  apiBaseUrl?: string | null,
  options?: GuardMediaUrlOptions,
): boolean {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (isPrivateHost(host)) return false;
  const apiHost = extractSafeApiHost(apiBaseUrl);
  if (options?.isRedirect && options.initialHost && host !== options.initialHost.toLowerCase()) {
    return false;
  }
  if (apiHost !== "") {
    return host === apiHost;
  }
  if (options?.isRedirect) {
    return false;
  }
  return TRUSTED_MEDIA_HOST_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s));
}

export function guardMediaUrl(
  rawUrl: string,
  apiBaseUrl?: string | null,
  options?: GuardMediaUrlOptions,
): { ok: true; sendAuth: boolean } | { ok: false; detail: string } {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, detail: "رابط تنزيل الوسائط غير صالح." };
  }
  if (u.protocol !== "https:") return { ok: false, detail: "رابط تنزيل الوسائط غير آمن (ليس https)." };
  if (u.username || u.password) return { ok: false, detail: "رابط تنزيل الوسائط غير صالح." };
  if (u.port && u.port !== "443") return { ok: false, detail: "منفذ تنزيل الوسائط غير مسموح." };
  const host = u.hostname.toLowerCase();
  if (isPrivateHost(host)) return { ok: false, detail: "مضيف تنزيل الوسائط غير مسموح." };
  const apiHost = extractSafeApiHost(apiBaseUrl);
  const isMetaTrusted = TRUSTED_MEDIA_HOST_SUFFIXES.some(
    (s) => host === s.slice(1) || host.endsWith(s),
  );
  const isApiTrusted =
    apiHost !== "" &&
    (host === apiHost || (!options?.isRedirect && host.endsWith(`.${apiHost}`)));
  if (!isMetaTrusted && !isApiTrusted) {
    return { ok: false, detail: "مضيف تنزيل الوسائط خارج القائمة الموثوقة." };
  }
  const sendAuth = options?.isRedirect
    ? shouldSendMediaBearerAuth(rawUrl, apiBaseUrl, options)
    : apiHost !== ""
      ? isApiTrusted
      : true;
  return { ok: true, sendAuth };
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

/** فحص DNS قبل الاتصال لصدّ هجمات DNS Rebinding وربط النطاقات بعناوين خاصة/حلقية (EDGE-05). */
export async function assertResolvedMediaHostSafe(
  rawUrl: string,
  lookupFn: DnsLookupFn = dnsLookup as unknown as DnsLookupFn,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return { ok: false, detail: "رابط تنزيل الوسائط غير صالح." };
  }
  if (isPrivateHost(host)) {
    return { ok: false, detail: "مضيف تنزيل الوسائط غير مسموح." };
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(host, { all: true });
  } catch {
    return { ok: false, detail: "تعذّر حلّ عنوان مضيف الوسائط." };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, detail: "تعذّر حلّ عنوان مضيف الوسائط." };
  }
  for (const record of records) {
    if (!record?.address || isPrivateIpAddress(record.address)) {
      return { ok: false, detail: "عنوان IP المحلول لمضيف الوسائط غير مسموح." };
    }
  }
  return { ok: true };
}

/** قراءة استجابة الوسائط بتدفّق محدود الحجم (EDGE-05) لمنع استنزاف الذاكرة قبل التحقق من السقف. */
export async function readBoundedResponseBuffer(
  res: Response,
  maxBytes: number,
): Promise<{ ok: true; buffer: Buffer } | { ok: false; detail: string }> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return { ok: false, detail: "الوسائط أكبر من الحد 5MB." };
  }
  if (!res.body) {
    const fallback = Buffer.from(await res.arrayBuffer());
    if (fallback.length > maxBytes) return { ok: false, detail: "الوسائط أكبر من الحد 5MB." };
    return { ok: true, buffer: fallback };
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, detail: "الوسائط أكبر من الحد 5MB." };
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, buffer: Buffer.concat(chunks, total) };
}

export type MediaFetchResult =
  | { ok: true }
  | { ok: false; permanent: boolean; detail: string };

interface MediaFetchPayload {
  mediaId?: string;
  messageId?: number;
  mimeTypeHint?: string;
}

interface GraphMediaMeta {
  url?: string;
  mime_type?: string;
  file_size?: number;
}

/**
 * يجلب وسائط رسالة واردة: بيانات الوصول (`GET /{mediaId}`) ثم تنزيل البايتات، فحفظها في waMedia
 * وتحديث `conversationMessages.mediaUrl`. idempotent: ازدواج `uq_wa_media_message` ⇒ نجاح صامت
 * (وسائط هذه الرسالة محفوظة مسبقاً — لا حاجة لإعادة الجلب).
 */
export async function fetchInboundMedia(
  outboxRow: Pick<WaOutbox, "payloadJson">,
  integration: GraphIntegration,
  fetchImpl: typeof fetch = globalThis.fetch,
  lookupImpl?: DnsLookupFn,
): Promise<MediaFetchResult> {
  const payload = (outboxRow.payloadJson ?? {}) as MediaFetchPayload;
  const { mediaId, messageId } = payload;
  if (!mediaId || !messageId) {
    return { ok: false, permanent: true, detail: "حمولة جلب الوسائط ناقصة (mediaId/messageId مفقودان)." };
  }

  // ١) بيانات الوصول — رابط مؤقّت + نوع/حجم.
  const metaRes = await graphFetch(integration, `/${mediaId}`, { method: "GET" }, fetchImpl);
  if (!metaRes.ok) {
    const cls = classifyGraphError(metaRes.status, metaRes.body);
    return { ok: false, permanent: cls.classification !== "retryable", detail: cls.detail };
  }
  const meta = metaRes.body as GraphMediaMeta;
  if (!meta.url) {
    return { ok: false, permanent: true, detail: "استجابة واتساب لا تحوي رابط تنزيل الوسائط." };
  }
  if (typeof meta.file_size === "number" && meta.file_size > MAX_MEDIA_BYTES) {
    return { ok: false, permanent: true, detail: "الوسائط أكبر من الحد 5MB." };
  }

  // ٢) تنزيل البايتات — مع تحقّق القائمة البيضاء + فحص DNS + تتبّع يدوي للتحويلات لمنع تسريب Bearer أو DNS Rebinding.
  const MAX_MEDIA_REDIRECTS = 3;
  let currentUrl = meta.url;
  let initialHost = "";
  try {
    initialHost = new URL(meta.url).hostname.toLowerCase();
  } catch {
    return { ok: false, permanent: true, detail: "رابط تنزيل الوسائط غير صالح." };
  }

  let downloadRes: Response | null = null;
  for (let hop = 0; hop <= MAX_MEDIA_REDIRECTS; hop++) {
    const isRedirect = hop > 0;
    const urlGuard = guardMediaUrl(currentUrl, integration.apiBaseUrl, {
      isRedirect,
      initialHost,
    });
    if (!urlGuard.ok) {
      return { ok: false, permanent: true, detail: urlGuard.detail };
    }
    if (fetchImpl === globalThis.fetch || lookupImpl) {
      const dnsGuard = await assertResolvedMediaHostSafe(currentUrl, lookupImpl);
      if (!dnsGuard.ok) {
        return { ok: false, permanent: true, detail: dnsGuard.detail };
      }
    }
    const attachBearer =
      urlGuard.sendAuth &&
      shouldSendMediaBearerAuth(currentUrl, integration.apiBaseUrl, {
        isRedirect,
        initialHost,
      });

    let res: Response;
    try {
      res = await fetchImpl(currentUrl, {
        ...(attachBearer
          ? { headers: { Authorization: `Bearer ${integration.accessToken}` } }
          : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e: any) {
      return { ok: false, permanent: false, detail: `تعذّر تنزيل الوسائط: ${e?.message ?? "خطأ شبكة"}` };
    }

    if (res.status >= 300 && res.status < 400) {
      const locationHeader = res.headers.get("location");
      await res.body?.cancel().catch(() => undefined);
      if (!locationHeader) {
        return { ok: false, permanent: true, detail: "استجابة تحويل الوسائط بلا وجهة Location." };
      }
      if (hop === MAX_MEDIA_REDIRECTS) {
        return { ok: false, permanent: true, detail: "تجاوز تنزيل الوسائط الحد الأقصى للتحويلات." };
      }
      try {
        currentUrl = new URL(locationHeader, currentUrl).toString();
      } catch {
        return { ok: false, permanent: true, detail: "رابط تحويل الوسائط غير صالح." };
      }
      continue;
    }

    downloadRes = res;
    break;
  }

  if (!downloadRes) {
    return { ok: false, permanent: true, detail: "تعذّر إتمام تنزيل الوسائط." };
  }
  if (!downloadRes.ok) {
    const retryable = downloadRes.status >= 500 || downloadRes.status === 429;
    return { ok: false, permanent: !retryable, detail: `فشل تنزيل الوسائط (رمز الحالة ${downloadRes.status}).` };
  }
  const bounded = await readBoundedResponseBuffer(downloadRes, MAX_MEDIA_BYTES);
  if (!bounded.ok) {
    return { ok: false, permanent: true, detail: bounded.detail };
  }
  const buf = bounded.buffer;
  if (buf.length === 0) {
    return { ok: false, permanent: true, detail: "الوسائط المُنزَّلة فارغة." };
  }
  const mimeType = (meta.mime_type ?? payload.mimeTypeHint ?? "application/octet-stream").slice(0, 80);
  const bytesBase64 = buf.toString("base64");

  await withTx(async (tx) => {
    try {
      await tx.insert(waMedia).values({ messageId, mimeType, bytesBase64, sizeBytes: buf.length });
    } catch (e) {
      if (!isDupEntry(e)) throw e; // uq_wa_media_message: وسائط هذه الرسالة محفوظة مسبقاً ⇒ نجاح صامت.
    }
    await tx.update(conversationMessages).set({ mediaUrl: `/api/wa/media/${messageId}` }).where(eq(conversationMessages.id, messageId));
  });

  return { ok: true };
}

/** يجلب وسائط رسالة محفوظة للتقديم عبر مسار REST (مسار `/api/wa/media/:id`). null لو غير موجودة.
 *  يُرجِع `branchId` المحادثة (عبر conversationMessages → conversations) كي يفرض المسار عزل الفرع
 *  (تدقيق ٣/٨: كان أي مستخدم مصادَق يعدّد messageId تسلسلياً فيسحب وسائط كل الفروع — IDOR أفقي). */
export async function getMediaForServing(
  messageId: number
): Promise<{ mimeType: string; bytesBase64: string; branchId: number | null } | null> {
  const db = getDb();
  if (!db) return null;
  const row = (
    await db
      .select({
        mimeType: waMedia.mimeType,
        bytesBase64: waMedia.bytesBase64,
        branchId: conversations.branchId,
      })
      .from(waMedia)
      .innerJoin(conversationMessages, eq(conversationMessages.id, waMedia.messageId))
      .innerJoin(conversations, eq(conversations.id, conversationMessages.conversationId))
      .where(eq(waMedia.messageId, messageId))
      .limit(1)
  )[0];
  return row
    ? { mimeType: row.mimeType, bytesBase64: row.bytesBase64, branchId: row.branchId == null ? null : Number(row.branchId) }
    : null;
}
