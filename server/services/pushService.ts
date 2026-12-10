// خدمة إشعارات Web Push (VAPID) — إشعار «برنامج اليوم» الصباحي للمدير/الأدمن.
//
// المبدأ:
//   • VAPID = مفتاح توقيع رسائل الدفع (الخصوصي في .env، العام يُخدَم للعميل ليشترك).
//   • كل جهاز/متصفّح للمستخدم يُنشئ endpoint فريدة عبر browser push service ⇒ نخزّنها.
//   • عند إرسال: نمرّ على كل الاشتراكات النشطة، ننادي web-push، ونشطب المنتهية (410/404).
//   • idempotency: log يومي لكل مستخدم × نوع ⇒ لا نُرسل مرّتين في نفس اليوم.
//
// أمان:
//   • المفتاح الخاص VAPID_PRIVATE_KEY لا يخرج من الخادم أبداً. غيابه ⇒ الخدمة معطَّلة صراحةً.
//   • محتوى الإشعار يحوي أعداداً فقط (aggregate) — لا أسماء/أرقام هواتف عملاء (يظهر في شريط الإشعارات).
//   • Subscription tokens نفسها من browser push service — endpoint وحده ليس هوية (يحتاج VAPID للتوقيع).
import { isIP } from "node:net";
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import webpush, {
  type PushSubscription as WebPushSubscription,
} from "web-push";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  pushDailyClaim,
  pushSubscriptions,
  pushNotificationLog,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { requireDb } from "./tx";

/** أنواع الإشعارات المدعومة لقناة الويب والسوبر تطبيق. */
export type PushKind =
  | "MORNING_BRIEF"
  | "ATTENDANCE_CHECK_IN"
  | "ATTENDANCE_CHECK_OUT"
  | "TASK_ASSIGNED"
  | "PAYROLL_READY"
  | "LEAVE_STATUS"
  | "APPROVAL_REQUIRED"
  | "ANNOUNCEMENT"
  | "SESSION_EVENT"
  | "SYSTEM";
type DailyPushKind = Extract<PushKind, "MORNING_BRIEF">;

/** جسم الإشعار المُرسَل — أعداد فقط (لا بيانات شخصية). يُوسَّع للأنواع القادمة. */
export interface MorningBriefPayload {
  kind: "MORNING_BRIEF";
  title: string;
  body: string;
  /** المسار الذي يُفتَح عند النقر على الإشعار — شرطي حسب محتوى `counts` (gap-audit ٥/٧ item 10):
   *  تذكيرات AR أو وعد اليوم ⇒ /reports/ar-reminders، وإلا أمر شغل متأخّر ⇒ مركز أوامر الشغل،
   *  وإلا (لا شيء مُستحقّ، حالة نادرة) ⇒ /dashboard. انظر `pickMorningBriefUrl` في
   *  morningPushScheduler.ts. */
  url: string;
  /** أعداد للسياق (للتحقّق في اختبار E2E المستقبلي). */
  counts: {
    arRemindersDue: number;
    promisedToday: number;
    overdueWorkOrders: number;
  };
}

export interface AttendancePushPayload {
  kind: "ATTENDANCE_CHECK_IN" | "ATTENDANCE_CHECK_OUT";
  title: string;
  body: string;
  url: "/hr?tab=attendance";
}

export interface OperationalPushPayload {
  kind:
    | "TASK_ASSIGNED"
    | "PAYROLL_READY"
    | "LEAVE_STATUS"
    | "APPROVAL_REQUIRED"
    // ن-٢-د (٢٥/٨) — تنبيهُ إدارةٍ عن دخول/خروج/إبطالٍ لجلسةِ موظّف. عناوينُ فقط، آمنة
    // لشاشة القفل. المستقبلون هم admin/isOwner/manager للفرع (يفلترهم sessionEventNotifier).
    | "SESSION_EVENT"
    | "ANNOUNCEMENT"
    | "SYSTEM";
  title: string;
  body: string;
  url: string;
}

export type AppPushPayload =
  | MorningBriefPayload
  | AttendancePushPayload
  | OperationalPushPayload;

/** تهيئة web-push من env. تُنادى مرّة عند إنشاء الخدمة (idempotent — web-push يسمح بإعادة الضبط). */
function ensureVapidConfigured(): {
  publicKey: string;
  privateKey: string;
  subject: string;
} {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@alroya.local";
  if (!publicKey || !privateKey) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "الإشعارات غير مُهيّأة (VAPID keys مفقودة في .env).",
    });
  }
  webpush.setVapidDetails(subject, publicKey, privateKey);
  return { publicKey, privateKey, subject };
}

/** هل الإشعارات مُفعَّلة أصلاً؟ (بدون رمي — للاستعمال في cron/فحوصات صحّة). */
export function isPushEnabled(): boolean {
  return !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

/** المفتاح العام VAPID — يُخدَم للعميل غير المُصادَق (VAPID public keys ليست سرّية). */
export function getVapidPublicKey(): string {
  const { publicKey } = ensureVapidConfigured();
  return publicKey;
}

/**
 * قراءة حالة اشتراكات المستخدم الحالية بلا أي أثر كتابي في القاعدة أو سجلّ التدقيق.
 * عند تمرير `endpoint` الاختياري (من متصفّح محطة مشتركة)، يتحقّق هل هذه النقطة مسجّلة
 * مسبقاً لحساب موظّف آخر كي تمتنع الواجهة عن إطلاق `push.subscribe` التلقائي بالخلفية.
 */
export async function getPushStatusForUser(
  userId: number,
  endpoint?: string | null,
): Promise<{ activeCount: number; endpointOwnedByAnotherUser: boolean }> {
  const db = getDb();
  if (!db) return { activeCount: 0, endpointOwnedByAnotherUser: false };
  const normalizedEndpoint = endpoint?.trim() || null;
  const [activeRows, endpointRows] = await Promise.all([
    db
      .select({ id: pushSubscriptions.id })
      .from(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.userId, userId),
          isNull(pushSubscriptions.revokedAt),
        ),
      ),
    normalizedEndpoint
      ? db
          .select({ userId: pushSubscriptions.userId })
          .from(pushSubscriptions)
          .where(eq(pushSubscriptions.endpoint, normalizedEndpoint))
          .limit(1)
      : Promise.resolve([]),
  ]);
  const saved = endpointRows[0];
  return {
    activeCount: activeRows.length,
    endpointOwnedByAnotherUser:
      saved != null && Number(saved.userId) !== Number(userId),
  };
}

export interface SubscribeInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
}

function invalidWebPushEndpointError(): TRPCError {
  return new TRPCError({
    code: "BAD_REQUEST",
    message: appErrorMessage({
      what: "عنوان نقطة اشعارات الويب غير مسموح",
      why: "يجب ان يكون رابط الاشتراك عبر HTTPS ومن مزود اشعارات متصفح رسمي معتمد بدون منافذ او بيانات مصادقة مضمنة",
      doThis: "اعد تفعيل الاشعارات من متصفح رسمي مدعوم وحاول مجددا",
    }),
  });
}

function hasValidSubdomain(host: string, baseDomain: string): boolean {
  if (!host.endsWith(`.${baseDomain}`)) return false;
  const prefix = host.slice(0, -(baseDomain.length + 1));
  return prefix.length > 0 && !prefix.startsWith(".") && !prefix.endsWith(".");
}

function isAllowedWebPushProviderHost(host: string): boolean {
  return (
    host === "fcm.googleapis.com" ||
    hasValidSubdomain(host, "fcm.googleapis.com") ||
    host === "android.googleapis.com" ||
    hasValidSubdomain(host, "push.services.mozilla.com") ||
    hasValidSubdomain(host, "push.apple.com") ||
    hasValidSubdomain(host, "notify.windows.com") ||
    hasValidSubdomain(host, "push.samsungosp.com")
  );
}

/**
 * يتحقّق من سلامة رابط WebPush لمنع SSRF الأعمى:
 * يقبل HTTPS فقط على المنفذ الافتراضي وبلا بيانات اعتماد، ويحصر النطاقات بمزوّدي WebPush القياسيين.
 */
export function assertSafeWebPushEndpoint(rawUrl: string): string {
  if (typeof rawUrl !== "string") throw invalidWebPushEndpointError();
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\r\n\t\0]/.test(trimmed)) {
    throw invalidWebPushEndpointError();
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw invalidWebPushEndpointError();
  }
  if (u.protocol !== "https:") throw invalidWebPushEndpointError();
  if (u.username !== "" || u.password !== "") throw invalidWebPushEndpointError();
  if (u.port !== "" && u.port !== "443") throw invalidWebPushEndpointError();

  const host = u.hostname.toLowerCase();
  if (
    !host ||
    host.endsWith(".") ||
    host.includes("..") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.includes("[") ||
    host.includes("]") ||
    host.includes(":") ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    /^\d+$/.test(host) ||
    isIP(host) !== 0 ||
    !isAllowedWebPushProviderHost(host)
  ) {
    throw invalidWebPushEndpointError();
  }

  return u.toString();
}

/** UPSERT اشتراك — بحماية hijack (تدقيق ٥/٧):
 *  - endpoint موجودة **لنفس المستخدم** ⇒ حدّث المفاتيح/UA وأعِد التفعيل إن كانت مُبطَلة.
 *  - endpoint موجودة **لمستخدم آخر** ⇒ CONFLICT (حظر خطف الاشتراك: المهاجم يستطيع
 *    تجميد إشعارات ضحيّته بادّعاء endpointها؛ endpoints ليست سرّية).
 *  - غير موجودة ⇒ INSERT جديد.
 *  ملاحظة: لا نصادق «ملكية» الجهاز الحقيقي — لكن حظر إعادة الإسناد يمنع الخطف الحقيقي: المتصفّح
 *  الحقيقي لصاحب endpoint لا يستطيع تسجيلها لغيره لأنّه هو المُصدِر. */
export async function subscribeUserToPush(
  input: SubscribeInput,
  userId: number,
): Promise<{ id: number }> {
  if (!input.endpoint || !input.p256dh || !input.auth) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "بيانات الاشتراك ناقصة",
        why: "عنوان نقطة الاستلام ومفاتيح التشفير مطلوبة لتسجيل اشعارات المتصفح",
        doThis: "اعد تفعيل الاشعارات من المتصفح وحاول مجددا",
      }),
    });
  }
  const safeEndpoint = assertSafeWebPushEndpoint(input.endpoint);
  const db = requireDb();
  const userAgent = input.userAgent ?? null;
  return db.transaction(async (tx) => {
    await tx.execute(sql`
      INSERT INTO pushSubscriptions (userId, endpoint, p256dh, auth, userAgent, revokedAt)
      VALUES (${userId}, ${safeEndpoint}, ${input.p256dh}, ${input.auth}, ${userAgent}, NULL)
      ON DUPLICATE KEY UPDATE
        p256dh = IF(userId = VALUES(userId), VALUES(p256dh), p256dh),
        auth = IF(userId = VALUES(userId), VALUES(auth), auth),
        userAgent = IF(userId = VALUES(userId), VALUES(userAgent), userAgent),
        revokedAt = IF(userId = VALUES(userId), NULL, revokedAt)
    `);
    const [saved] = await tx
      .select({ id: pushSubscriptions.id, userId: pushSubscriptions.userId })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, safeEndpoint))
      .for("update")
      .limit(1);
    if (!saved || saved.userId !== userId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "الاشتراك مربوط بحساب آخر",
          why: "نقطة اشعارات هذا المتصفح مسجلة لحساب مستخدم اخر في النظام",
          doThis: "الغي اشتراك الاشعارات من اعدادات المتصفح ثم اعد التفعيل بحسابك",
        }),
      });
    }
    return { id: Number(saved.id) };
  });
}

/** إبطال اشتراك — يُنادى من واجهة «إيقاف الإشعارات» أو تلقائياً عند 410. */
export async function unsubscribeByEndpoint(
  endpoint: string,
  userId?: number,
): Promise<void> {
  const db = requireDb();
  const conditions =
    userId != null
      ? and(
          eq(pushSubscriptions.endpoint, endpoint),
          eq(pushSubscriptions.userId, userId),
        )
      : eq(pushSubscriptions.endpoint, endpoint);
  await db
    .update(pushSubscriptions)
    .set({ revokedAt: new Date() })
    .where(conditions);
}

/**
 * حجز ذرّي لإرسال إشعار «برنامج اليوم» لمستخدم اليوم — يستخدم PK (userId,kind,claimDay) في
 * pushDailyClaim ⇒ عمليّتان تحاولان معاً (مثلاً نافذة PM2 reload) ⇒ واحدة تفوز، الأخرى تفشل بسلام.
 * يُعيد true إن فاز حاجزٌ جديد (تابع الإرسال) وfalse إن كان محجوزاً سلفاً (تخطَّ).
 */
export async function claimDailyPushSlot(
  userId: number,
  kind: DailyPushKind,
): Promise<boolean> {
  const db = requireDb();
  try {
    const [header] = await db.execute(sql`
      INSERT IGNORE INTO pushDailyClaim (userId, pushClaimKind, claimDay)
      VALUES (${userId}, ${kind}, UTC_DATE())
    `);
    const affected = Number(
      (header as unknown as { affectedRows?: number })?.affectedRows ?? 0,
    );
    return affected === 1;
  } catch {
    return false;
  }
}

/** هل أُرسل إشعار من هذا النوع للمستخدم اليوم؟ للاستعمال في اختبار/تشخيص فقط — الجدولة الفعلية
 *  تستعمل claimDailyPushSlot لضمان الذرّية. */
export async function wasPushSentToday(
  userId: number,
  kind: DailyPushKind,
): Promise<boolean> {
  const db = requireDb();
  // نطاق قابل للفهرسة (sargable) — يستعمل `idx_push_log_user_sent(userId,sentAt)` بدل الفحص الكامل.
  // «أرسل اليوم» = أيّ محاولة داخل نافذة اليوم UTC (بما فيها FAILED_OTHER — قرار: محاولة واحدة/يوم).
  const rows = await db
    .select({ c: sql<number>`COUNT(*)` })
    .from(pushNotificationLog)
    .where(
      and(
        eq(pushNotificationLog.userId, userId),
        eq(pushNotificationLog.kind, kind),
        sql`${pushNotificationLog.sentAt} >= UTC_DATE()`,
        sql`${pushNotificationLog.sentAt} < UTC_DATE() + INTERVAL 1 DAY`,
      ),
    );
  return Number(rows[0]?.c ?? 0) > 0;
}

interface SendResultRecord {
  status: "SENT" | "FAILED_GONE" | "FAILED_OTHER";
  statusCode: number | null;
  errorMessage: string | null;
}

/** إرسال payload لكل الاشتراكات النشطة للمستخدم. يشطب تلقائياً كل endpoint يُرجع 404/410.
 *  يُسجّل سطراً في `pushNotificationLog` **لكل محاولة اشتراك** (ليس اشتراكاً واحداً لكل مستخدم).
 *  يُرجع ملخّصاً للـcaller ليقرّر التسجيل التجميعي. */
export async function sendPushToUser(
  userId: number,
  payload: AppPushPayload,
  options?: { excludeSubscriptionIds?: ReadonlySet<number> },
): Promise<{
  sent: number;
  goneRevoked: number;
  failed: number;
  deliveredSubscriptionIds?: number[];
}> {
  ensureVapidConfigured();
  const db = requireDb();
  const allSubs = await db
    .select({
      id: pushSubscriptions.id,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
    })
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.userId, userId),
        isNull(pushSubscriptions.revokedAt),
      ),
    );
  const subs = options?.excludeSubscriptionIds?.size
    ? allSubs.filter((s) => !options.excludeSubscriptionIds!.has(Number(s.id)))
    : allSubs;

  if (subs.length === 0) {
    return { sent: 0, goneRevoked: 0, failed: 0, deliveredSubscriptionIds: [] };
  }

  const body = JSON.stringify(payload);

  // مُوازاة الاشتراكات (gap-audit ٥/٧ item 9): كانت الحلقة تسلسلية ⇒ N اشتراكاً لمستخدم واحد
  // قد يأخذ حتى N×١٠ث (مهلة الاشتراك الواحد). Promise.allSettled يُشغّل الكل معاً — فشل/مهلة
  // اشتراك واحد لا يُبطئ البقيّة، ونحسب نفس العدّادات الثلاثة من نتائج التسويات.
  const settled = await Promise.allSettled(
    subs.map(async (s) => {
      let safeEndpoint: string;
      try {
        safeEndpoint = assertSafeWebPushEndpoint(s.endpoint);
      } catch {
        // اشتراك قديم مخزّن برابط غير آمن: نُبطله فوراً دون إرسال خارجي ودون إسقاط الكنّاس.
        await unsubscribeByEndpoint(s.endpoint);
        await db.insert(pushNotificationLog).values({
          userId,
          kind: payload.kind,
          payload: body,
          status: "FAILED_GONE",
          statusCode: null,
          errorMessage: "UNSAFE_ENDPOINT_BLOCKED",
        });
        return { outcome: "FAILED_GONE" as const, subscriptionId: Number(s.id) };
      }
      const subscription: WebPushSubscription = {
        endpoint: safeEndpoint,
        keys: { p256dh: s.p256dh, auth: s.auth },
      };
      let record: SendResultRecord;
      let outcome: "SENT" | "FAILED_GONE" | "FAILED_OTHER";
      try {
        // مهلة ١٠ثوان لكل اشتراك ⇒ اشتراك بطيء لا يُعطّل بقيّة الاشتراكات والدورة الصباحية.
        const r = await webpush.sendNotification(subscription, body, {
          timeout: 10_000,
        });
        record = {
          status: "SENT",
          statusCode: r.statusCode,
          errorMessage: null,
        };
        outcome = "SENT";
      } catch (err: unknown) {
        const e = err as {
          statusCode?: number;
          body?: string;
          message?: string;
        };
        const code = e.statusCode ?? null;
        if (code === 410 || code === 404) {
          // Gone: المستخدم أبطل الاشتراك من المتصفّح أو حذف بيانات الموقع ⇒ لن يعمل ثانيةً.
          await unsubscribeByEndpoint(s.endpoint);
          record = {
            status: "FAILED_GONE",
            statusCode: code,
            errorMessage: null,
          };
          outcome = "FAILED_GONE";
        } else {
          // 4xx أخرى (نادرة) / 5xx / أخطاء شبكة ⇒ نُبقي الاشتراك، سنعيد المحاولة الغد.
          // نخزّن رسالة موجزة فقط — لا `e.body` (قد يحوي VAPID JWT الموقَّع + رؤوس ⇒ تسريب في سجلّ التطبيق).
          record = {
            status: "FAILED_OTHER",
            statusCode: code,
            errorMessage: `${code ?? "err"}:${(e.message ?? "unknown").slice(0, 200)}`,
          };
          outcome = "FAILED_OTHER";
        }
      }
      // log سطر لكل محاولة (يفيد لتشخيص لماذا لم يصل الإشعار لجهاز معيّن).
      await db.insert(pushNotificationLog).values({
        userId,
        kind: payload.kind,
        payload: body,
        status: record.status,
        statusCode: record.statusCode,
        errorMessage: record.errorMessage,
      });
      return { outcome, subscriptionId: Number(s.id) };
    }),
  );

  let sent = 0,
    goneRevoked = 0,
    failed = 0;
  const deliveredSubscriptionIds: number[] = [];
  for (const r of settled) {
    // كل عنصر داخل map مُعالَج (try/catch شامل) ⇒ لا يُفترَض "rejected" هنا إطلاقاً، لكن نُبقي
    // مساراً آمناً (يُحتسَب "failed") لو نجم خطأ غير متوقَّع خارج المنطقة المحروسة (مثل db.insert).
    if (r.status === "fulfilled") {
      if (r.value.outcome === "SENT") {
        sent++;
        deliveredSubscriptionIds.push(r.value.subscriptionId);
      } else if (r.value.outcome === "FAILED_GONE") {
        goneRevoked++;
      } else {
        failed++;
      }
    } else {
      failed++;
    }
  }
  return { sent, goneRevoked, failed, deliveredSubscriptionIds };
}
