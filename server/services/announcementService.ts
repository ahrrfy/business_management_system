import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, count, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { announcementReads, announcements, users } from "../../drizzle/schema";
import { logger } from "../logger";
import { createAppNotification } from "./appNotificationService";
import { requireDb } from "./tx";
import { publishRealtimeEvent } from "../realtime";
import { REALTIME_EVENT_TYPES, type AnnouncementPublishedPayload } from "@shared/realtimeEvents";

/**
 * خدمة إعلانات الموظفين الداخلية — الإدارة تنشئ وتستهدف، والموظفون المستهدَفون يقرؤون/يُقرّون.
 * الاستهداف: ALL كل الموظفين · BRANCH فرعٌ بعينه · ROLE دورٌ بعينه.
 *
 * المرحلة ١ (هذه): نموذج البيانات + API + صلاحيات + إقرار + استهداف. **بلا تعميم إشعار** —
 * التوصيل (مركز الإشعارات داخل التطبيق + دفع أصيل بتنقيح ومزامنة قراءة صحيحين) يُبنى في المرحلة ٢
 * مع الواجهة الأصيلة، تجنّباً لدفعٍ يُهمله العميل الحاليّ صامتاً ولنموذج قراءة مزدوج.
 */

export type AnnouncementAudienceType = "ALL" | "BRANCH" | "ROLE";
export type AnnouncementPriority = "NORMAL" | "IMPORTANT" | "CRITICAL";

export interface CreateAnnouncementInput {
  title: string;
  body: string;
  priority?: AnnouncementPriority;
  audienceType: AnnouncementAudienceType;
  audienceBranchId?: number | null;
  audienceRole?: string | null;
  requiresAck?: boolean;
  expiresAt?: Date | null;
}

/** نطاق العمليات الإدارية؛ غير العابر للفروع لا يدير إلا إعلانات جمهور فرعه. */
export interface AnnouncementManagementScope {
  branchId: number | null;
  canCrossBranches: boolean;
}

export function resolveAnnouncementManagementScope(
  user: { role: string; branchId?: number | null; isOwner?: boolean | null },
  mode: "READ" | "MANAGE" = "READ",
): AnnouncementManagementScope {
  const canCrossBranches =
    user.role === "admin" ||
    user.isOwner === true ||
    (mode === "READ" && user.role === "auditor");
  if (!canCrossBranches && user.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر فتح إدارة الإعلانات",
        why: "الإعلان يدار بنطاق فرع، وحسابك بلا فرع مسند فلا يعرف نطاقك",
        doThis: "اطلب من المدير إسناد فرع لحسابك من شاشة المستخدمين، ثم أعد المحاولة",
      }),
    });
  }
  return {
    branchId: user.branchId == null ? null : Number(user.branchId),
    canCrossBranches,
  };
}

export function assertCanCreateAnnouncement(
  user: { role: string; branchId?: number | null; isOwner?: boolean | null },
  input: { audienceType: AnnouncementAudienceType; audienceBranchId?: number | null },
): void {
  const crossBranch = user.role === "admin" || user.isOwner === true;
  if (crossBranch) return;
  if (user.branchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر نشر الإعلان",
        why: "غير المدير العام يبث إلى فرعه وحده، وحسابك بلا فرع مسند فلا يعرف من يصله",
        doThis: "اطلب من المدير إسناد فرع لحسابك، أو اطلب منه نشر الإعلان لكل الفروع",
      }),
    });
  }
  if (input.audienceType !== "BRANCH" || Number(input.audienceBranchId) !== Number(user.branchId)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر نشر الإعلان عبر الفروع",
        why: "مدير الفرع يبث إلى فرعه فقط ولا يملك صلاحية البث العام لكل الفروع",
        doThis: "اختر جمهور «الفرع» وحدد فرعك الحالي، أو اطلب من المدير العام نشر الإعلان",
      }),
    });
  }
}

function managementWhere(scope: AnnouncementManagementScope) {
  if (scope.canCrossBranches) return sql`1 = 1`;
  if (scope.branchId == null) return sql`1 = 0`;
  return and(
    eq(announcements.audienceType, "BRANCH"),
    eq(announcements.audienceBranchId, Number(scope.branchId)),
  );
}

/** هل يُطابق جمهور الإعلان مستخدماً بعينه؟ (حارس القراءة/الإقرار.) */
function audienceMatchesUser(
  a: { audienceType: string; audienceBranchId: number | null; audienceRole: string | null },
  u: { id?: number; role: string; branchId: number | null },
): boolean {
  if (a.audienceType === "ALL") return true;
  if (a.audienceType === "BRANCH") {
    return a.audienceBranchId != null && u.branchId != null && Number(u.branchId) === Number(a.audienceBranchId);
  }
  if (a.audienceType === "ROLE") {
    if (a.audienceRole?.startsWith("user:")) {
      return u.id != null && a.audienceRole === `user:${u.id}`;
    }
    return a.audienceRole != null && u.role === a.audienceRole;
  }
  return false;
}

/** شرط SQL: الإعلانات الفعّالة غير المنتهية التي تستهدف هذا المستخدم. */
function targetingWhere(user: { id?: number; role: string; branchId: number | null }) {
  const audienceClauses = [eq(announcements.audienceType, "ALL")];
  if (user.branchId != null) {
    audienceClauses.push(
      and(eq(announcements.audienceType, "BRANCH"), eq(announcements.audienceBranchId, Number(user.branchId)))!,
    );
  }
  audienceClauses.push(and(eq(announcements.audienceType, "ROLE"), eq(announcements.audienceRole, user.role))!);
  if (user.id != null) {
    audienceClauses.push(
      and(eq(announcements.audienceType, "ROLE"), eq(announcements.audienceRole, `user:${user.id}`))!,
    );
  }
  return and(
    eq(announcements.isActive, true),
    or(isNull(announcements.expiresAt), gt(announcements.expiresAt, new Date())),
    or(...audienceClauses),
  );
}

/** عدد الموظفين النشطين المستهدَفين (للعرض في الإدارة — لا تعميم فعليّ في المرحلة ١). */
async function countTargetedActiveUsers(
  audienceType: AnnouncementAudienceType,
  audienceBranchId: number | null,
  audienceRole: string | null,
): Promise<number> {
  const db = requireDb();
  const clauses = [eq(users.isActive, true)];
  if (audienceType === "BRANCH" && audienceBranchId != null) clauses.push(eq(users.branchId, audienceBranchId));
  if (audienceType === "ROLE" && audienceRole != null) {
    if (audienceRole.startsWith("user:")) {
      const targetUserId = Number(audienceRole.replace("user:", ""));
      clauses.push(eq(users.id, targetUserId));
    } else {
      clauses.push(sql`${users.role} = ${audienceRole}`);
    }
  }
  const [row] = await db.select({ n: count() }).from(users).where(and(...clauses));
  return Number(row?.n ?? 0);
}

/** مُعرِّفات الموظفين النشطين المستهدَفين (لتعميم الإشعار)، عدا مُعرّفٍ مُستثنى (الناشر). */
async function targetedActiveUserIds(
  audienceType: AnnouncementAudienceType,
  audienceBranchId: number | null,
  audienceRole: string | null,
  excludeUserId: number,
): Promise<number[]> {
  const db = requireDb();
  const clauses = [eq(users.isActive, true)];
  if (audienceType === "BRANCH" && audienceBranchId != null) clauses.push(eq(users.branchId, audienceBranchId));
  if (audienceType === "ROLE" && audienceRole != null) {
    if (audienceRole.startsWith("user:")) {
      const targetUserId = Number(audienceRole.replace("user:", ""));
      clauses.push(eq(users.id, targetUserId));
    } else {
      clauses.push(sql`${users.role} = ${audienceRole}`);
    }
  }
  const rows = await db.select({ id: users.id }).from(users).where(and(...clauses));
  return rows.map((r) => Number(r.id)).filter((id) => id !== excludeUserId);
}

/**
 * تعميم إشعار الإعلان (best-effort): لكل مستهدَفٍ نشط — عدا الناشر — إشعارٌ داخل التطبيق + دفعٌ
 * أصيل (kind=ANNOUNCEMENT، رابط عميق لتفصيله) بمفتاح إزالة ازدواج لكل مستخدم. **لا يرمي أبداً**:
 * الإعلان مُثبَّتٌ سلفاً، والتوصيل best-effort فلا يُفشِل النشر (والموظف يراه عبر التغذية).
 */
async function fanOutAnnouncementNotifications(
  announcementId: number,
  input: CreateAnnouncementInput,
  audienceBranchId: number | null,
  audienceRole: string | null,
  actorUserId: number,
): Promise<void> {
  try {
    const ids = await targetedActiveUserIds(input.audienceType, audienceBranchId, audienceRole, actorUserId);
    const title = input.title.trim().slice(0, 180);
    const body = input.body.trim().slice(0, 600);
    const isCritical = input.priority === "CRITICAL";
    for (const userId of ids) {
      try {
        await createAppNotification({
          userId,
          kind: "ANNOUNCEMENT",
          title,
          body,
          route: "/my-work?tab=updates#announcements",
          eventKey: `ANNOUNCEMENT:${announcementId}:${userId}`,
          entityType: "announcement",
          entityId: announcementId,
          requiresAction: (input.requiresAck ?? false) || isCritical,
          push: true,
        });
      } catch (err) {
        logger.warn(
          { err, announcementId, userId },
          "fanOutAnnouncementNotifications: failed to create notification for targeted user",
        );
      }
    }
  } catch (err) {
    logger.warn(
      { err, announcementId },
      "fanOutAnnouncementNotifications: failed to query targeted active users",
    );
  }
}

export async function createAnnouncement(input: CreateAnnouncementInput, actorUserId: number) {
  const db = requireDb();
  const audienceBranchId = input.audienceType === "BRANCH" ? Number(input.audienceBranchId) : null;
  const audienceRole = input.audienceType === "ROLE" ? String(input.audienceRole ?? "") : null;
  if (input.audienceType === "BRANCH" && !audienceBranchId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "يجب اختيار الفرع المستهدَف",
        why: "تم ضبط نوع جمهور الإعلان على فرع محدد دون تحديد الفرع",
        doThis: "اختر الفرع المستهدف من القائمة ثم أعد النشر",
      }),
    });
  }
  if (input.audienceType === "ROLE" && !audienceRole) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "يجب اختيار الدور المستهدَف",
        why: "تم ضبط نوع جمهور الإعلان على دور محدد دون اختيار الدور",
        doThis: "اختر الدور الوظيفي المستهدف ثم أعد النشر",
      }),
    });
  }
  if (input.expiresAt != null && input.expiresAt.getTime() <= Date.now()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تاريخ انتهاء الإعلان يجب أن يكون في المستقبل",
        why: "لا يمكن نشر إعلان بتاريخ انتهاء ماضٍ أو حالي",
        doThis: "حدّد تاريخ انتهاء مستقبلياً أو اتركه فارغاً",
      }),
    });
  }

  const [res] = await db.insert(announcements).values({
    title: input.title.trim(),
    body: input.body.trim(),
    priority: input.priority ?? "NORMAL",
    audienceType: input.audienceType,
    audienceBranchId,
    audienceRole,
    requiresAck: input.requiresAck ?? false,
    createdBy: actorUserId,
    expiresAt: input.expiresAt ?? null,
  });
  const announcementId = Number((res as { insertId: number }).insertId);
  const recipientCount = await countTargetedActiveUsers(input.audienceType, audienceBranchId, audienceRole);
  // تعميم best-effort بعد تثبيت الإعلان — لا يُفشِل النشرَ إن تعثّر.
  await fanOutAnnouncementNotifications(announcementId, input, audienceBranchId, audienceRole, actorUserId);
  try {
    const isDirectUser = audienceRole?.startsWith("user:");
    const targetUserId = isDirectUser ? Number(audienceRole!.replace("user:", "")) : undefined;
    const targetRole = isDirectUser ? undefined : (audienceRole ?? undefined);

    publishRealtimeEvent<AnnouncementPublishedPayload>(
      REALTIME_EVENT_TYPES.ANNOUNCEMENT_PUBLISHED,
      {
        id: announcementId,
        title: input.title.trim(),
        body: input.body.trim(),
        priority: input.priority ?? "NORMAL",
        audienceType: input.audienceType,
        audienceBranchId,
        audienceRole,
        requiresAck: input.requiresAck ?? false,
        createdBy: actorUserId,
      },
      {
        branchId: audienceBranchId ?? undefined,
        role: targetRole,
        userId: targetUserId,
      },
    );
  } catch (err) {
    logger.warn(
      { err, announcementId },
      "createAnnouncement: failed to publish realtime announcement event",
    );
  }
  return { id: announcementId, recipientCount };
}

/** قائمة الإدارة: الإعلانات (الأحدث أولاً) مع عدّادَي القراءة والإقرار. */
export async function listAnnouncements(
  scope: AnnouncementManagementScope,
  opts?: { includeInactive?: boolean; limit?: number },
) {
  const db = requireDb();
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
  const activeWhere = opts?.includeInactive ? sql`1 = 1` : eq(announcements.isActive, true);
  const rows = await db
    .select()
    .from(announcements)
    .where(and(managementWhere(scope), activeWhere))
    .orderBy(desc(announcements.createdAt))
    .limit(limit);
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const counts = await db
    .select({
      announcementId: announcementReads.announcementId,
      readCount: sql<number>`count(*)`,
      ackCount: sql<number>`sum(case when ${announcementReads.acknowledgedAt} is not null then 1 else 0 end)`,
    })
    .from(announcementReads)
    .where(inArray(announcementReads.announcementId, ids))
    .groupBy(announcementReads.announcementId);
  const byId = new Map(counts.map((c) => [Number(c.announcementId), c]));
  const activeUserSummary = await db
    .select({
      branchId: users.branchId,
      role: users.role,
      n: count(),
    })
    .from(users)
    .where(eq(users.isActive, true))
    .groupBy(users.branchId, users.role);
  const totalActiveUsers = activeUserSummary.reduce((sum, r) => sum + Number(r.n ?? 0), 0);
  const activeByBranch = new Map<number, number>();
  const activeByRole = new Map<string, number>();
  for (const u of activeUserSummary) {
    const n = Number(u.n ?? 0);
    if (u.branchId != null) {
      const bId = Number(u.branchId);
      activeByBranch.set(bId, (activeByBranch.get(bId) ?? 0) + n);
    }
    if (u.role) {
      activeByRole.set(u.role, (activeByRole.get(u.role) ?? 0) + n);
    }
  }
  const directUserIds = Array.from(
    new Set(
      rows
        .filter((r) => r.audienceType === "ROLE" && r.audienceRole?.startsWith("user:"))
        .map((r) => Number(r.audienceRole!.slice(5)))
        .filter((uid) => Number.isInteger(uid) && uid > 0),
    ),
  );
  const activeDirectUserSet = new Set<number>(
    directUserIds.length
      ? (
          await db
            .select({ id: users.id })
            .from(users)
            .where(and(eq(users.isActive, true), inArray(users.id, directUserIds)))
        ).map((u) => Number(u.id))
      : [],
  );
  const recipientCounts = rows.map((r) => {
    if (r.audienceType === "ALL") return totalActiveUsers;
    if (r.audienceType === "BRANCH" && r.audienceBranchId != null) {
      return activeByBranch.get(Number(r.audienceBranchId)) ?? 0;
    }
    if (r.audienceType === "ROLE" && r.audienceRole) {
      if (r.audienceRole.startsWith("user:")) {
        const uid = Number(r.audienceRole.slice(5));
        return activeDirectUserSet.has(uid) ? 1 : 0;
      }
      return activeByRole.get(r.audienceRole) ?? 0;
    }
    return 0;
  });
  return rows.map((r, idx) => ({
    ...r,
    readCount: Number(byId.get(r.id)?.readCount ?? 0),
    ackCount: Number(byId.get(r.id)?.ackCount ?? 0),
    recipientCount: recipientCounts[idx] ?? 0,
  }));
}

/** تفاصيل الإدارة: إعلانٌ واحد + قائمة قرّائه (من قرأ/أقرّ ومتى). null إن لم يوجد. */
export async function getAnnouncementWithReaders(id: number, scope: AnnouncementManagementScope) {
  const db = requireDb();
  const [row] = await db
    .select()
    .from(announcements)
    .where(and(eq(announcements.id, id), managementWhere(scope)))
    .limit(1);
  if (!row) return null;
  const readers = await db
    .select({
      userId: announcementReads.userId,
      userName: users.name,
      readAt: announcementReads.readAt,
      acknowledgedAt: announcementReads.acknowledgedAt,
    })
    .from(announcementReads)
    .innerJoin(users, eq(users.id, announcementReads.userId))
    .where(eq(announcementReads.announcementId, id))
    .orderBy(desc(announcementReads.readAt));
  const recipientCount = await countTargetedActiveUsers(
    row.audienceType as AnnouncementAudienceType,
    row.audienceBranchId,
    row.audienceRole,
  );
  return { announcement: { ...row, recipientCount }, readers };
}

/** تفعيل/تعطيل إعلان. يعيد false إن لم يوجد الصفّ (ليميّز الراوتر NOT_FOUND). */
export async function setAnnouncementActive(
  id: number,
  isActive: boolean,
  scope: AnnouncementManagementScope,
): Promise<boolean> {
  const db = requireDb();
  const [res] = await db
    .update(announcements)
    .set({ isActive })
    .where(and(eq(announcements.id, id), managementWhere(scope)));
  return Number((res as { affectedRows?: number }).affectedRows ?? 0) > 0;
}

/** إعلانات الموظف المستهدَفة (الأحدث أولاً) + عدّاد غير المقروء **الكامل** (غير مقيّد بالصفحة). */
export async function myAnnouncements(user: { id: number; role: string; branchId: number | null }, limit = 50) {
  const db = requireDb();
  const capped = Math.min(Math.max(limit, 1), 100);
  const rows = await db
    .select({
      id: announcements.id,
      title: announcements.title,
      body: announcements.body,
      priority: announcements.priority,
      requiresAck: announcements.requiresAck,
      createdAt: announcements.createdAt,
      expiresAt: announcements.expiresAt,
      readAt: announcementReads.readAt,
      acknowledgedAt: announcementReads.acknowledgedAt,
    })
    .from(announcements)
    .leftJoin(
      announcementReads,
      and(eq(announcementReads.announcementId, announcements.id), eq(announcementReads.userId, user.id)),
    )
    .where(targetingWhere({ id: user.id, role: user.role, branchId: user.branchId }))
    .orderBy(desc(announcements.createdAt))
    .limit(capped);
  // عدّاد غير المقروء الحقيقيّ (كل المستهدَف بلا صفّ قراءة، لا صفحة النتائج فقط).
  const [unread] = await db
    .select({ n: count() })
    .from(announcements)
    .leftJoin(
      announcementReads,
      and(eq(announcementReads.announcementId, announcements.id), eq(announcementReads.userId, user.id)),
    )
    .where(and(targetingWhere({ id: user.id, role: user.role, branchId: user.branchId }), isNull(announcementReads.readAt)));
  return { rows, unreadCount: Number(unread?.n ?? 0) };
}

/** يتحقّق أنّ الإعلان يستهدف المستخدم فعلاً (حارس IDOR)؛ يعيد صفّ الإعلان. */
async function assertTargeted(user: { id: number; role: string; branchId: number | null }, announcementId: number) {
  const db = requireDb();
  const [row] = await db.select().from(announcements).where(eq(announcements.id, announcementId)).limit(1);
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "الإعلان غير موجود",
        why: `لم يُعثر على إعلان بالمعرّف #${announcementId}`,
        doThis: "حدّث قائمة الإعلانات وتحقق من الإعلان المطلوب",
      }),
    });
  }
  if (!audienceMatchesUser(row, { id: user.id, role: user.role, branchId: user.branchId })) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "هذا الإعلان لا يخصّك",
        why: "الإعلان موجّه إلى فرع أو دور وظيفي مختلف عن حسابك",
        doThis: "اعرض الإعلانات المخصصة لك فقط من لوحة الإعلانات",
      }),
    });
  }
  return row;
}

export async function markAnnouncementRead(
  user: { id: number; role: string; branchId: number | null },
  announcementId: number,
) {
  const db = requireDb();
  await assertTargeted(user, announcementId);
  await db
    .insert(announcementReads)
    .values({ announcementId, userId: user.id })
    .onDuplicateKeyUpdate({ set: { announcementId } }); // no-op عند وجوده — يُبقي readAt الأصلي
}

export async function acknowledgeAnnouncement(
  user: { id: number; role: string; branchId: number | null },
  announcementId: number,
) {
  const db = requireDb();
  const row = await assertTargeted(user, announcementId);
  if (!row.requiresAck) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "هذا الإعلان لا يتطلّب إقراراً",
        why: "تم نشر الإعلان للعلم فقط دون إلزامية الإقرار",
        doThis: "يمكنك الاكتفاء بتمييز الإعلان كمقروء",
      }),
    });
  }
  if (!row.isActive) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "الإعلان غير فعّال",
        why: "تم إيقاف هذا الإعلان من الإدارة",
        doThis: "حدّث قائمة الإعلانات النشطة",
      }),
    });
  }
  if (row.expiresAt != null && row.expiresAt.getTime() <= Date.now()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "انتهت صلاحية الإعلان",
        why: "تجاوز الإعلان تاريخ انتهائه المحدد",
        doThis: "حدّث قائمة الإعلانات النشطة",
      }),
    });
  }
  const now = new Date();
  await db
    .insert(announcementReads)
    .values({ announcementId, userId: user.id, acknowledgedAt: now })
    .onDuplicateKeyUpdate({ set: { acknowledgedAt: now } });
}
