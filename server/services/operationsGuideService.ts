import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { auditLogs, branches, users } from "../../drizzle/schema";
import { appErrorMessage } from "../../shared/errors";
import {
  OPERATIONS_GUIDE_VERSION,
  type GuideId,
} from "../../shared/operationsGuideTypes";
import { getDb } from "../db";
import { isOwnerOrAdminExecutive, type GuideAccessUser } from "../data/operationsGuideCatalog";

export const GUIDE_ACK_ACTION = "operations_guide.acknowledge";
export const GUIDE_ACK_ENTITY_TYPE = "operations_guide";

export type ParsedGuideAck = {
  guideId: GuideId;
  version: string;
  practiceScore: number | null;
  acknowledgedAt: string;
};

export type TeamAcknowledgmentRow = {
  userId: number;
  userName: string;
  userRole: string;
  branchName: string;
  guideId: GuideId;
  guideTitle: string;
  version: string;
  practiceScore: number | null;
  acknowledgedAt: string;
};

function parseAckPayload(raw: unknown, createdAt: Date | string): ParsedGuideAck | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const guideId = typeof rec.guideId === "string" ? (rec.guideId as GuideId) : null;
  const version = typeof rec.version === "string" ? rec.version : OPERATIONS_GUIDE_VERSION;
  if (!guideId) return null;
  const score =
    typeof rec.practiceScore === "number" && Number.isFinite(rec.practiceScore)
      ? Math.max(0, Math.min(100, Math.round(rec.practiceScore)))
      : null;
  const ts = createdAt instanceof Date ? createdAt.toISOString() : String(createdAt);
  return { guideId, version, practiceScore: score, acknowledgedAt: ts };
}

/**
 * Selects the latest audit row per (userId, entityId) inside SQL before loading payloads,
 * so repeated acknowledgments never evict earlier guides from a row cap.
 */
export async function fetchUserGuideAcknowledgments(
  userId: number,
): Promise<Map<GuideId, ParsedGuideAck>> {
  const map = new Map<GuideId, ParsedGuideAck>();
  const db = await getDb();
  if (!db) return map;

  const latestIds = await db
    .select({ maxId: sql<number>`MAX(${auditLogs.id})` })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.userId, userId),
        eq(auditLogs.action, GUIDE_ACK_ACTION),
        eq(auditLogs.entityType, GUIDE_ACK_ENTITY_TYPE),
      ),
    )
    .groupBy(auditLogs.entityId);

  const ids = latestIds
    .map((r) => Number(r.maxId))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (ids.length === 0) return map;

  const rows = await db
    .select({
      newValue: auditLogs.newValue,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .where(inArray(auditLogs.id, ids))
    .orderBy(desc(auditLogs.id));

  for (const row of rows) {
    const parsed = parseAckPayload(row.newValue, row.createdAt);
    if (parsed && !map.has(parsed.guideId)) {
      map.set(parsed.guideId, parsed);
    }
  }
  return map;
}

export async function fetchTeamGuideAcknowledgments(
  viewer: GuideAccessUser,
  allowCrossBranch: boolean,
): Promise<TeamAcknowledgmentRow[]> {
  const userBranchId = viewer.branchId ?? null;
  if (!allowCrossBranch && userBranchId == null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: appErrorMessage({
        what: "تعذر عرض سجل إقرارات الكادر",
        why: "حسابك غير مرتبط بفرع محدد ولا يملك صلاحية العرض العابر للفروع",
        doThis: "راجع مدير النظام لربط حسابك بالفرع المختص قبل فتح لوحة الإقرارات",
      }),
    });
  }

  const db = await getDb();
  if (!db) return [];

  const whereClause =
    !allowCrossBranch && userBranchId != null
      ? and(
          eq(auditLogs.action, GUIDE_ACK_ACTION),
          eq(auditLogs.entityType, GUIDE_ACK_ENTITY_TYPE),
          eq(users.branchId, userBranchId),
        )
      : and(
          eq(auditLogs.action, GUIDE_ACK_ACTION),
          eq(auditLogs.entityType, GUIDE_ACK_ENTITY_TYPE),
        );

  // Deduplicate per (userId, entityId) in SQL first so repeated updates never evict other staff.
  const latestRows = await db
    .select({ maxId: sql<number>`MAX(${auditLogs.id})` })
    .from(auditLogs)
    .innerJoin(users, eq(users.id, auditLogs.userId))
    .where(whereClause)
    .groupBy(auditLogs.userId, auditLogs.entityId)
    .orderBy(desc(sql<number>`MAX(${auditLogs.id})`))
    .limit(500);

  const ids = latestRows
    .map((r) => Number(r.maxId))
    .filter((id) => Number.isFinite(id) && id > 0);
  if (ids.length === 0) return [];

  const rawRows = await db
    .select({
      userId: auditLogs.userId,
      userName: users.name,
      userRole: users.role,
      branchName: branches.name,
      newValue: auditLogs.newValue,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .innerJoin(users, eq(users.id, auditLogs.userId))
    .leftJoin(branches, eq(branches.id, users.branchId))
    .where(inArray(auditLogs.id, ids))
    .orderBy(desc(auditLogs.id));

  const results: TeamAcknowledgmentRow[] = [];
  for (const row of rawRows) {
    const parsed = parseAckPayload(row.newValue, row.createdAt);
    if (!parsed || row.userId == null) continue;
    if (parsed.guideId === "hb7-owner-confidential" && !isOwnerOrAdminExecutive(viewer)) {
      continue;
    }
    const rec = (row.newValue ?? {}) as Record<string, unknown>;
    results.push({
      userId: row.userId,
      userName: row.userName ?? "موظف",
      userRole: row.userRole ?? "staff",
      branchName: row.branchName ?? "الفرع الرئيسي",
      guideId: parsed.guideId,
      guideTitle: typeof rec.guideTitle === "string" ? rec.guideTitle : parsed.guideId,
      version: parsed.version,
      practiceScore: parsed.practiceScore,
      acknowledgedAt: parsed.acknowledgedAt,
    });
  }

  return results;
}
