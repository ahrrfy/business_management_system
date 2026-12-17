import { assertStudioOperationBinding, assertStudioOperationTx } from "../authorization/studioOperationAuthority";
import { TRPCError } from "@trpc/server";
import { randomBytes, randomInt } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, like, lte } from "drizzle-orm";
import { productPhotographyLocks, productStudioCampaignAssignees, userSessions, users } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import type { PermissionMap } from "@shared/permissions";
import { resolvePermissions } from "@shared/permissions";
import { requireDb, withTx } from "../tx";
import { hashPassword } from "../../auth/password";
import { mysqlCodeFrom } from "@shared/errorMap.ar";
import { canCrossBranches } from "../../lib/branchAuthority";
import { invalidateAuthSessionCache } from "../../auth/sessionCacheHooks";
import { evictUserRealtimeStreams } from "../../realtime";
import type { ProductStudioActor } from "./types";
import { isManager, loadCampaign, withStudioTx, writeStudioAuditTx } from "./shared";

/** سقفٌ افتراضيّ لعمر الحساب المؤقّت حين تكون الحملة بلا موعد — لا حسابَ بلا نهاية. */
const TEMP_ACCOUNT_FALLBACK_DAYS = 30;

/**
 * خريطة صلاحيات: **كل شيء مغلق عدا استوديو المنتجات**.
 * تُبنى بحلّ قالب الدور ثمّ إغلاق كل مفاتيحه — لا بقائمةٍ يدوية تشيخ كلّما أُضيفت وحدة.
 */
function studioOnlyPermissions(): PermissionMap {
  const resolved = resolvePermissions("print_operator", null);
  const locked: PermissionMap = {};
  for (const key of Object.keys(resolved)) locked[key] = "NONE";
  locked.productStudio = "FULL";
  return locked;
}

/** طول رمز الدخول المؤقّت — قويٌّ لا PIN. عشرون محرفاً من أبجديةٍ بلا أحرفٍ ملتبسة. */
const TEMP_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const TEMP_CODE_LENGTH = 20;

function generateTemporaryCode(): string {
  const bytes = randomBytes(TEMP_CODE_LENGTH);
  let code = "";
  for (let i = 0; i < TEMP_CODE_LENGTH; i++) code += TEMP_CODE_ALPHABET[bytes[i]! % TEMP_CODE_ALPHABET.length];
  // مجموعاتٌ من خمسة للقراءة الصوتيّة عند التسليم.
  return (code.match(/.{1,5}/g) ?? [code]).join("-");
}

/**
 * حسابُ مصوّرٍ مؤقّت لحملةٍ بعينها — بديلُ «PIN مؤقّت» الذي طلبه المالك.
 *
 * **لماذا لا PIN:** رمزٌ قصير ليس باباً إلى الاستوديو بل إلى النظام كلّه (نقد، رواتب،
 * ذمم موردّين) — ومن دخل به يصل إلى ما تصله صلاحيته. البديل يعطي الفائدة نفسها بلا
 * الثغرة: حسابٌ حقيقيّ يمرّ بمسار المصادقة المُحصَّن نفسه، برمزٍ **مولَّدٍ قويّ** يُعرَض
 * مرّةً واحدة، وبصلاحيةٍ زمنيّة تنتهي وحدها.
 *
 * ثلاثة قيود تجعله آمناً:
 * ١) `permissionsOverride` يُغلق **كل** الوحدات ويفتح `productStudio` وحدها — قالب
 *    `print_operator` وحده يفتح CRM وأوامر الشغل وغيرها، وهو أوسع بكثير من مصوّرٍ مؤقّت.
 * ٢) `accessExpiresAt` يُفرَض مركزياً في الجلسة ⇒ ينغلق الوصول وحده ولو بقيت الجلسة مفتوحة.
 * ٣) الرمز لا يُخزَّن ولا يُسترجَع — يُعرَض مرّةً للمدير ليسلّمه، وبعدها لا سبيل إليه إلّا التوليد من جديد.
 */
export async function createTemporaryCampaignPhotographer(actor: ProductStudioActor, input: { campaignId: number; name: string }) {
  assertStudioOperationBinding(actor, "productStudio.createTemporaryPhotographer");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حسابات المصوّرين المؤقتين تتطلب صلاحية إشرافية", doThis: "اطلب من مدير الفرع إنشاء أو إيقاف حساب المصوّر المؤقت" }) });
  const name = input.name.trim();
  if (name.length < 3 || name.length > 80) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إنشاء حساب المصوّر المؤقّت", why: "الاسم خارج المدى المسموح — المطلوب من 3 إلى 80 حرفاً", doThis: "اكتب اسم المصوّر بين 3 و80 حرفاً ثمّ أنشئ الحساب" }) });
  }
  const campaign = await loadCampaign(actor, input.campaignId);
  if (campaign.status !== "ACTIVE" && campaign.status !== "DRAFT") {
    throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({ what: "تعذّر إنشاء حساب المصوّر المؤقّت", why: "الحملة مكتملة أو ملغاة، والحساب المؤقّت ينتهي بموعدها فلا عمل له فيها", doThis: "أنشئ الحساب على حملةٍ نشطةٍ أو مسوّدة، أو أنشئ حملةً جديدةً أوّلاً" }) });
  }
  // الانتهاء يتبع موعد الحملة، وبسقفٍ افتراضيّ إن كانت بلا موعد — لا حسابَ بلا نهاية.
  const expiresAt = campaign.dueAt ?? new Date(Date.now() + TEMP_ACCOUNT_FALLBACK_DAYS * 24 * 60 * 60_000);
  if (expiresAt.getTime() <= Date.now()) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر إنشاء حساب المصوّر المؤقّت", why: "موعد الحملة مضى، وصلاحية الحساب المؤقّت تنتهي بموعدها — فيُغلَق ساعة إنشائه", doThis: "مدّد موعد الحملة إلى تاريخٍ قادم من زرّ تعديل الحملة، ثمّ أنشئ الحساب" }) });
  }
  const code = generateTemporaryCode();
  const passwordHash = await hashPassword(code);
  const username = `cam-${input.campaignId}-${randomBytes(4).toString("hex")}`;
  const result = await withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.createTemporaryPhotographer");
    const [created] = await tx
      .insert(users)
      .values({
        openId: `studio-temp:${username}`,
        name,
        username,
        passwordHash,
        role: "print_operator",
        branchId: Number(campaign.branchId),
        isActive: true,
        accessExpiresAt: expiresAt,
        // كل الوحدات مغلقة عدا الاستوديو — القالب وحده أوسع من الحاجة بكثير.
        permissionsOverride: studioOnlyPermissions(),
      })
      .$returningId();
    const userId = Number(created.id);
    await tx.insert(productStudioCampaignAssignees).values({ campaignId: input.campaignId, userId, createdBy: actor.userId });
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: Number(campaign.branchId),
      action: "productStudio.campaign.temporaryPhotographer",
      entityType: "productStudioCampaign",
      entityId: String(input.campaignId),
      newValue: { temporaryUserId: userId, name, username, expiresAt: expiresAt.toISOString() },
    });
    return { userId, username };
  });
  // الرمز يُعاد مرّةً واحدة فقط — لا يُخزَّن نصّاً ولا يُسترجَع لاحقاً.
  return { ...result, name, code, expiresAt };
}

/**
 * إغلاق وصول مصوّري الحملة المؤقّتين فوراً. يُستدعى عند إلغاء الحملة أو إكمالها،
 * وبطلبٍ صريح من المدير. لا يحذف الحساب — الأثر التدقيقيّ يبقى منسوباً لصاحبه.
 */
export async function revokeTemporaryCampaignPhotographers(actor: ProductStudioActor, campaignId: number) {
  assertStudioOperationBinding(actor, "productStudio.revokeTemporaryPhotographers");
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حسابات المصوّرين المؤقتين تتطلب صلاحية إشرافية", doThis: "اطلب من مدير الفرع إنشاء أو إيقاف حساب المصوّر المؤقت" }) });
  const campaign = await loadCampaign(actor, campaignId);
  return withStudioTx(async (tx) => {
    await assertStudioOperationTx(tx, actor, "productStudio.revokeTemporaryPhotographers");
    const rows = await tx
      .select({ userId: users.id })
      .from(productStudioCampaignAssignees)
      .innerJoin(users, eq(users.id, productStudioCampaignAssignees.userId))
      .where(and(eq(productStudioCampaignAssignees.campaignId, campaignId), like(users.openId, "studio-temp:%"), eq(users.isActive, true)));
    if (rows.length === 0) return { revoked: 0 };
    const ids = rows.map((row) => Number(row.userId));
    const now = new Date();
    // الانتهاء يُضبط في **الماضي** لا على «الآن»: عمود TIMESTAMP يقرّب ما دون الثانية لأعلى،
    // فضبطه على اللحظة نفسها قد يُخزَّن جزءاً من ثانيةٍ في المستقبل — أي «مُبطَلٌ» يقرؤه
    // حارس الجلسة صالحاً. ثانيةٌ إلى الوراء تُغلق النافذة يقيناً.
    const revokedAt = new Date(now.getTime() - 1000);
    // ثلاثيّ الإبطال: `accessExpiresAt` يمنع دخولاً جديداً، `isActive` يُسقط الحساب،
    // و`sessionsValidFrom` يُبطل كل توكنٍ قائم — لا يُعوَّل على واحدٍ منها وحده.
    await tx.update(users).set({ accessExpiresAt: revokedAt, isActive: false, sessionsValidFrom: now }).where(inArray(users.id, ids));
    await writeStudioAuditTx(tx, {
      userId: actor.userId,
      branchId: Number(campaign.branchId),
      action: "productStudio.campaign.revokeTemporary",
      entityType: "productStudioCampaign",
      entityId: String(campaignId),
      newValue: { revoked: ids },
    });
    return { revoked: ids.length };
  });
}

/**
 * تنظيف وحذف الحسابات المؤقتة المنتهية صلاحيتها (24 ساعة) تلقائياً:
 * إن لم يكن لها أثر تدقيقي/صور مرتبطة يُحذف السجل نهائياً، وإلا يُعطّل وتُغلق جلساته فوراً.
 */
export async function cleanupExpiredTemporaryStudioPhotographers(now = new Date()): Promise<number> {
  const db = requireDb();
  const expired = await db
    .select({ id: users.id })
    .from(users)
    .where(and(like(users.openId, "studio-temp:studio-%"), eq(users.isActive, true), lte(users.accessExpiresAt, now)));
  if (expired.length === 0) return 0;
  let cleaned = 0;
  const past = new Date(now.getTime() - 1000);
  for (const row of expired) {
    const uid = Number(row.id);
    try {
      await withTx(
        async (tx) => {
          await tx.delete(productPhotographyLocks).where(eq(productPhotographyLocks.userId, uid));
          await tx.delete(users).where(eq(users.id, uid));
        },
        { gate: "NONE" },
      );
      invalidateAuthSessionCache(uid);
      evictUserRealtimeStreams(uid);
      cleaned += 1;
    } catch {
      // عند وجود سجل صور أو تدقيق منسوب لهذا المستخدم المؤقت، نُغلق وصوله نهائياً دون كسر FK
      await withTx(
        async (tx) => {
          await tx
            .update(users)
            .set({ isActive: false, accessExpiresAt: past, sessionsValidFrom: now })
            .where(eq(users.id, uid));
          await tx
            .update(userSessions)
            .set({ revokedAt: now })
            .where(and(eq(userSessions.userId, uid), isNull(userSessions.revokedAt)));
        },
        { gate: "NONE" },
      );
      invalidateAuthSessionCache(uid);
      evictUserRealtimeStreams(uid);
      cleaned += 1;
    }
  }
  return cleaned;
}

const SIMPLE_TEMP_CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

function generateSimpleTemporaryCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i++) {
    raw += SIMPLE_TEMP_CODE_ALPHABET[bytes[i]! % SIMPLE_TEMP_CODE_ALPHABET.length];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

async function generateSimpleStudioUsername(attemptOffset = 0): Promise<string> {
  const db = requireDb();
  const min = attemptOffset >= 6 ? 10000 : 1000;
  const max = attemptOffset >= 6 ? 100000 : 10000;
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = `studio-${randomInt(min, max)}`;
    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, candidate))
      .limit(1);
    if (existing.length === 0) return candidate;
  }
  return `studio-${randomInt(100000, 1000000)}`;
}

/**
 * إصدار حساب مصور مؤقت من داخل الاستوديو لمدة 24 ساعة (يُحذف تلقائياً بعد الانتهاء).
 * متاح للإدارة فقط، ويفتح الاستوديو وحده دون باقي وحدات النظام.
 */
export async function createTemporaryStudioPhotographer(
  actor: ProductStudioActor,
  input: { name: string; hoursValid?: number },
) {
  if (!isManager(actor)) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({ what: "الإجراء محصور بمدير الاستوديو", why: "إدارة حسابات المصوّرين المؤقتين تتطلب صلاحية إشرافية", doThis: "اطلب من مدير الفرع إنشاء أو إيقاف حساب المصوّر المؤقت" }) });
  const name = input.name.trim();
  if (name.length < 3 || name.length > 80) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إنشاء الحساب المؤقت",
        why: "الاسم يجب أن يكون بين 3 و 80 حرفاً",
        doThis: "اكتب اسم الموظف المؤقت بشكل واضح ثم أعد المحاولة",
      }),
    });
  }
  await cleanupExpiredTemporaryStudioPhotographers();
  const hours = Math.max(1, Math.min(24, Math.floor(input.hoursValid ?? 24)));
  const expiresAt = new Date(Date.now() + hours * 60 * 60_000);
  assertStudioOperationBinding(actor, "productStudio.createTemporaryStudioPhotographer");
  if (!canCrossBranches(actor) && actor.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر اصدار حساب مصور مؤقت",
        why: "حسابك غير مرتبط بفرع مسند لعزل المصورين المؤقتين",
        doThis: "اطلب من مسؤول النظام اسناد فرع لحسابك ثم اعد المحاولة",
      }),
    });
  }
  const code = generateSimpleTemporaryCode();
  const passwordHash = await hashPassword(code);
  const branchId = Number(actor.branchId ?? 1);

  for (let insertAttempt = 0; insertAttempt < 8; insertAttempt++) {
    const username = await generateSimpleStudioUsername(insertAttempt);
    try {
      const result = await withStudioTx(async (tx) => {
        const [created] = await tx
          .insert(users)
          .values({
            openId: `studio-temp:${username}`,
            name,
            username,
            passwordHash,
            role: "print_operator",
            branchId,
            isActive: true,
            accessExpiresAt: expiresAt,
            permissionsOverride: studioOnlyPermissions(),
          })
          .$returningId();
        const userId = Number(created.id);
        await writeStudioAuditTx(tx, {
          userId: actor.userId,
          branchId,
          action: "productStudio.temporaryPhotographer.create",
          entityType: "user",
          entityId: String(userId),
          newValue: { temporaryUserId: userId, name, username, hours, expiresAt: expiresAt.toISOString() },
        });
        return { userId, username };
      });
      return { ...result, name, code, expiresAt, hours };
    } catch (error) {
      if (mysqlCodeFrom(error) === "ER_DUP_ENTRY" && insertAttempt < 7) {
        continue;
      }
      throw error;
    }
  }
  throw new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "تعذّر إصدار اسم مستخدم فريد للحساب المؤقت",
      why: "تكرّرت محاولات توليد اسم مستخدم غير مستخدم أثناء الضغط المتزامن",
      doThis: "أعد الضغط على زر إصدار الحساب المؤقت لتوليد اسم جديد",
    }),
  });
}

export async function listTemporaryStudioPhotographers(actor: ProductStudioActor) {
  assertStudioOperationBinding(actor, "productStudio.listTemporaryStudioPhotographers");
  if (!isManager(actor)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر عرض المصورين المؤقتين",
        why: "ليست لديك صلاحية ادارة حسابات المصورين المؤقتين",
        doThis: "اطلب من مسؤول النظام منحك صلاحية ادارة استوديو المنتجات",
      }),
    });
  }
  if (!canCrossBranches(actor) && actor.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر عرض المصورين المؤقتين",
        why: "لا يوجد فرع مسند لحسابك لعزل حسابات المصورين المؤقتين",
        doThis: "اطلب من مسؤول النظام اسناد فرع لحسابك ثم اعد المحاولة",
      }),
    });
  }
  const now = new Date();
  await cleanupExpiredTemporaryStudioPhotographers(now);
  const rows = await requireDb()
    .select({
      id: users.id,
      name: users.name,
      username: users.username,
      accessExpiresAt: users.accessExpiresAt,
      createdAt: users.createdAt,
    })
    .from(users)
    .where(
      and(
        like(users.openId, "studio-temp:studio-%"),
        eq(users.isActive, true),
        gt(users.accessExpiresAt, now),
        canCrossBranches(actor) ? undefined : eq(users.branchId, Number(actor.branchId)),
      ),
    )
    .orderBy(desc(users.id));
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.name ?? "مصور مؤقت",
    username: r.username ?? "",
    expiresAt: r.accessExpiresAt,
    createdAt: r.createdAt,
  }));
}

export async function revokeTemporaryStudioPhotographer(actor: ProductStudioActor, userId: number) {
  assertStudioOperationBinding(actor, "productStudio.revokeTemporaryStudioPhotographer");
  if (!isManager(actor)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر الغاء الحساب المؤقت",
        why: "ليست لديك صلاحية الغاء حسابات المصورين المؤقتين",
        doThis: "اطلب من مسؤول النظام تنفيذ الالغاء او منحك الصلاحية",
      }),
    });
  }
  const [target] = await requireDb()
    .select({
      id: users.id,
      username: users.username,
      branchId: users.branchId,
    })
    .from(users)
    .where(and(eq(users.id, userId), like(users.openId, "studio-temp:studio-%")))
    .limit(1);
  if (!target) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذر الغاء الحساب المؤقت",
        why: "الحساب المؤقت المطلوب غير موجود او انتهت صلاحيته مسبقا",
        doThis: "حدث قائمة المصورين المؤقتين وتحقق من الحالة الحالية",
      }),
    });
  }
  if (
    !canCrossBranches(actor) &&
    (actor.branchId == null || target.branchId == null || Number(target.branchId) !== Number(actor.branchId))
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر الغاء الحساب المؤقت",
        why: "هذا الحساب المؤقت يتبع فرعا اخر خارج نطاق صلاحيتك",
        doThis: "يمكنك الغاء حسابات المصورين المؤقتين التابعين لفرعك فقط",
      }),
    });
  }
  const auditBranchId = target.branchId != null ? Number(target.branchId) : (actor.branchId ?? null);
  const now = new Date();
  const past = new Date(now.getTime() - 1000);
  try {
    await withTx(
      async (tx) => {
        await tx.delete(productPhotographyLocks).where(eq(productPhotographyLocks.userId, userId));
        await tx.delete(users).where(and(eq(users.id, userId), like(users.openId, "studio-temp:studio-%")));
        await writeStudioAuditTx(tx, {
          userId: actor.userId,
          branchId: auditBranchId,
          action: "productStudio.temporaryPhotographer.revoke",
          entityType: "user",
          entityId: String(userId),
          newValue: {
            temporaryUserId: userId,
            username: target.username,
            deleted: true,
          },
        });
      },
      { gate: "NONE" },
    );
    invalidateAuthSessionCache(userId);
    evictUserRealtimeStreams(userId);
    return { revoked: true, deleted: true };
  } catch {
    await withTx(
      async (tx) => {
        await tx
          .update(users)
          .set({ isActive: false, accessExpiresAt: past, sessionsValidFrom: now })
          .where(and(eq(users.id, userId), like(users.openId, "studio-temp:studio-%")));
        await tx
          .update(userSessions)
          .set({ revokedAt: now })
          .where(and(eq(userSessions.userId, userId), isNull(userSessions.revokedAt)));
        await writeStudioAuditTx(tx, {
          userId: actor.userId,
          branchId: auditBranchId,
          action: "productStudio.temporaryPhotographer.revoke",
          entityType: "user",
          entityId: String(userId),
          newValue: {
            temporaryUserId: userId,
            username: target.username,
            deleted: false,
          },
        });
      },
      { gate: "NONE" },
    );
    invalidateAuthSessionCache(userId);
    evictUserRealtimeStreams(userId);
    return { revoked: true, deleted: false };
  }
}
