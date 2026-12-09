import { and, desc, eq, gte, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  auditLogs,
  branches,
  deliveryConsignments,
  fulfillmentRequests,
  invoices,
  purchaseOrders,
  receipts,
  users,
  workOrders,
} from "../../drizzle/schema";
import { getDb } from "../db";
import { paginateKeyset, countIfOffset } from "../lib/paginateKeyset";
import { protectedProcedure, router } from "../trpc";
import { canonicalOperationAllowed } from "../operationAuthorization";
import { hasOperationPolicy, type OperationUser } from "@shared/operationPermissions";
import { canCrossBranches } from "../lib/branchAuthority";
import { appErrorMessage } from "@shared/errors";
import {
  findMatchingActionCodesForArabicQuery,
  findMatchingEntityTypesForArabicQuery,
  resolveAuditEntityAr,
} from "@shared/auditPresentation";
import { AUDIT_STATIC_SCREENS } from "@shared/auditScreenData";
import { resolveAuditReferences } from "../services/auditReferenceResolver";

const auditReadProcedure = protectedProcedure.use(({ ctx, path, next }) => {
  if (!canonicalOperationAllowed(ctx.user, path) && ctx.user.role !== "admin" && ctx.user.role !== "auditor") {
    throw new TRPCError({ code: "FORBIDDEN", message: "سجل التدقيق متاح للأدمن والمدقق المستقل فقط" });
  }
  auditBranch(ctx.user);
  return next({ ctx });
});

/** Legacy auditor access stays intact; delegated access is bound to the assigned branch. */
function auditBranch(user: OperationUser & { branchId?: number | null }): number | null {
  if (!hasOperationPolicy(user) || canCrossBranches(user)) return null;
  if (!user.branchId) throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({
    what: "تعذر فتح سجل التدقيق",
    why: "الحساب المفوض لا يرتبط بفرع",
    doThis: "اطلب من مسؤول المستخدمين إسناد فرع للحساب ثم افتح السجل",
  }) });
  return Number(user.branchId);
}

const escLike = (s: string) => s.replace(/[!%_]/g, "!$&");

type FacetsPayload = {
  entityTypes: string[];
  actions: string[];
  users: Array<{ id: number; name: string }>;
};

const FACETS_CACHE_TTL_MS = 30_000;
const facetsCache = new Map<string, { expiresAt: number; data: FacetsPayload }>();

async function resolveDocumentCodeToEntityIds(
  db: NonNullable<ReturnType<typeof getDb>>,
  rawQuery: string,
  scopedBranchId: number | null,
): Promise<string[]> {
  const q = rawQuery.trim();
  if (q.length < 3 || q.length > 50) return [];
  const pat = `${escLike(q)}%`;
  const ids = new Set<string>();
  const withBranch = <T extends { branchId: any }>(tbl: T, cond: SQL) =>
    scopedBranchId == null ? cond : and(cond, eq(tbl.branchId, scopedBranchId));
  const safeCollect = async (fn: () => Promise<Array<{ id: number }>>) => {
    try {
      const found = await fn();
      for (const r of found) ids.add(String(r.id));
    } catch {
      // تجاهل آمن في بيئات الاختبار المصغّرة
    }
  };
  await Promise.all([
    safeCollect(() =>
      db.select({ id: invoices.id }).from(invoices).where(withBranch(invoices, sql`${invoices.invoiceNumber} LIKE ${pat} ESCAPE '!'`)).limit(20),
    ),
    safeCollect(() =>
      db.select({ id: deliveryConsignments.id }).from(deliveryConsignments).where(withBranch(deliveryConsignments, sql`${deliveryConsignments.consignmentNumber} LIKE ${pat} ESCAPE '!'`)).limit(20),
    ),
    safeCollect(() =>
      db.select({ id: fulfillmentRequests.id }).from(fulfillmentRequests).where(withBranch(fulfillmentRequests, sql`${fulfillmentRequests.requestNumber} LIKE ${pat} ESCAPE '!'`)).limit(20),
    ),
    safeCollect(() =>
      db.select({ id: workOrders.id }).from(workOrders).where(withBranch(workOrders, sql`${workOrders.orderNumber} LIKE ${pat} ESCAPE '!'`)).limit(20),
    ),
    safeCollect(() =>
      db.select({ id: purchaseOrders.id }).from(purchaseOrders).where(withBranch(purchaseOrders, sql`${purchaseOrders.poNumber} LIKE ${pat} ESCAPE '!'`)).limit(20),
    ),
    safeCollect(() =>
      db.select({ id: receipts.id }).from(receipts).where(withBranch(receipts, sql`${receipts.voucherNumber} LIKE ${pat} ESCAPE '!'`)).limit(20),
    ),
  ]);
  return Array.from(ids);
}

/** سجلّ التدقيق — عرض فقط للأدمن أو المدقق المستقل (من فعل ماذا، متى، من أين). */
export const auditRouter = router({
  list: auditReadProcedure
    .input(
      z
        .object({
          userId: z.number().int().positive().optional(),
          entityType: z.string().optional(),
          entityId: z.string().trim().min(1).max(50).optional(),
          action: z.string().optional(),
          screenPath: z.string().trim().max(255).optional(),
          branchId: z.number().int().positive().optional(),
          scope: z.enum(["all", "operational", "automation"]).optional(),
          outcome: z.enum(["SUCCESS", "FAILURE", "UNKNOWN"]).optional(),
          q: z.string().trim().max(120).optional(),
          from: z.string().optional(), // YYYY-MM-DD
          to: z.string().optional(),
          limit: z.number().int().positive().max(500).default(50),
          offset: z.number().int().min(0).default(0),
          // S3 (٣٠/٦): cursor (id) لـkeyset — يَتجاوز COUNT الكامل عند تَمريره.
          cursor: z.number().int().positive().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = getDb();
      if (!db) return { rows: [], total: 0, hasMore: false, nextCursor: null as number | null };
      const i = input ?? ({} as NonNullable<typeof input>);

      const conds: SQL[] = [];
      const branchId = auditBranch(ctx.user);
      if (branchId != null && i.branchId != null && i.branchId !== branchId) {
        throw new TRPCError({ code: "FORBIDDEN", message: appErrorMessage({
          what: "تعذر عرض سجل الفرع المحدد",
          why: "تفويض الحساب محصور بفرعه المسند",
          doThis: "اختر فرع حسابك أو اطلب من الإدارة تفويض الوصول عبر الفروع",
        }) });
      }
      if (i.userId) conds.push(eq(auditLogs.userId, i.userId));
      if (i.entityType) conds.push(eq(auditLogs.entityType, i.entityType));
      if (i.entityId) conds.push(eq(auditLogs.entityId, i.entityId));
      if (i.screenPath) {
        const cleanScreen = i.screenPath.startsWith("/") ? i.screenPath : `/${i.screenPath}`;
        const cleanBase = cleanScreen.length > 1 ? cleanScreen.replace(/\/+$/, "") : cleanScreen;
        if (cleanBase === "/") {
          conds.push(eq(auditLogs.screenPath, i.screenPath));
        } else {
          const targetLabel = AUDIT_STATIC_SCREENS[cleanBase];
          const siblingBases = targetLabel
            ? Object.entries(AUDIT_STATIC_SCREENS)
                .filter(([, lbl]) => lbl === targetLabel)
                .map(([p]) => p)
            : [cleanBase];
          const pathBranches: SQL[] = [eq(auditLogs.screenPath, i.screenPath)];
          for (const base of siblingBases) {
            const subPat = `${escLike(base)}/%`;
            const queryPat = `${escLike(base)}?%`;
            pathBranches.push(
              eq(auditLogs.screenPath, base),
              sql`${auditLogs.screenPath} LIKE ${subPat} ESCAPE '!'`,
              sql`${auditLogs.screenPath} LIKE ${queryPat} ESCAPE '!'`,
            );
          }
          conds.push(or(...pathBranches)!);
        }
      }
      if (branchId ?? i.branchId) conds.push(eq(auditLogs.branchId, (branchId ?? i.branchId)!));
      if (i.action?.trim()) {
        const act = i.action.trim();
        // مطابقة دقيقة للفعل المختار من القائمة للاستفادة من idx_audit_action ومنع تداخل auth.login مع auth.login.failed
        if (act.includes(".") && !act.includes("%") && !act.includes(" ")) {
          conds.push(eq(auditLogs.action, act));
        } else {
          const pat = `${escLike(act)}%`;
          conds.push(sql`${auditLogs.action} LIKE ${pat} ESCAPE '!'`);
        }
      }

      // عزل ضجيج المهام الدورية الآلية عن سجلّ العمليات البشرية والإدارية (مع إبقاء أي فشل لمهمّة آلية ظاهراً فوراً!).
      if (i.scope === "operational") {
        conds.push(
          sql`NOT (${auditLogs.action} LIKE 'system.job.%' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.operation}, '$.outcome')), 'SUCCESS') <> 'FAILURE')`,
        );
        conds.push(
          sql`${auditLogs.action} NOT IN ('rpc.push.subscribe', 'rpc.workOrders.heartbeatLock')`,
        );
        conds.push(sql`${auditLogs.action} NOT LIKE 'rpc.storefront.track%'`);
      } else if (i.scope === "automation") {
        conds.push(
          sql`(${auditLogs.action} LIKE 'system.job.%' OR ${auditLogs.action} IN ('rpc.push.subscribe', 'push.subscribed', 'push.unsubscribed', 'rpc.workOrders.heartbeatLock') OR ${auditLogs.action} LIKE 'rpc.storefront.track%' OR JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.operation}, '$.actor.source')) = 'system')`,
        );
      }

      if (i.outcome === "FAILURE") {
        conds.push(
          sql`(JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.operation}, '$.outcome')) = 'FAILURE' OR ${auditLogs.action} LIKE '%.failed')`,
        );
      } else if (i.outcome === "SUCCESS") {
        conds.push(
          sql`(JSON_UNQUOTE(JSON_EXTRACT(${auditLogs.operation}, '$.outcome')) = 'SUCCESS' AND ${auditLogs.action} NOT LIKE '%.failed')`,
        );
      } else if (i.outcome === "UNKNOWN") {
        conds.push(
          sql`(${auditLogs.operation} IS NULL OR JSON_EXTRACT(${auditLogs.operation}, '$.outcome') IS NULL)`,
        );
      }

      if (i.q?.trim()) {
        const query = i.q.trim();
        const searchBranches: SQL[] = [];
        // 1. معرّف رقمي مباشر أو رقم سجل تدقيق
        if (/^\d+$/.test(query)) {
          searchBranches.push(eq(auditLogs.entityId, query));
          const asId = Number(query);
          if (Number.isSafeInteger(asId) && asId > 0 && asId <= 2_147_483_647) {
            searchBranches.push(eq(auditLogs.id, asId));
          }
        } else {
          searchBranches.push(eq(auditLogs.entityId, query));
        }

        // 2. عنوان IP (بادئة)
        if (/^[0-9a-fA-F:.]{3,45}$/.test(query) && (query.includes(".") || query.includes(":"))) {
          const ipPat = `${escLike(query)}%`;
          searchBranches.push(sql`${auditLogs.ipAddress} LIKE ${ipPat} ESCAPE '!'`);
        }

        // 3. مطابقة المسميات العربية والإنجليزية للأفعال والكيانات
        const matchedActions = findMatchingActionCodesForArabicQuery(query).slice(0, 250);
        if (matchedActions.length > 0) {
          searchBranches.push(inArray(auditLogs.action, matchedActions));
        }
        const matchedEntities = findMatchingEntityTypesForArabicQuery(query).slice(0, 80);
        if (matchedEntities.length > 0) {
          searchBranches.push(inArray(auditLogs.entityType, matchedEntities));
        }

        // 4. البحث باسم الموظف وأرقام المستندات الفعلية (INV- / CN- / WO- / PO- / REQ-)
        const userPat = `%${escLike(query)}%`;
        const [matchedUsers, matchedDocEntityIds] = await Promise.all([
          db.select({ id: users.id }).from(users).where(sql`${users.name} LIKE ${userPat} ESCAPE '!'`).limit(40).catch(() => []),
          /^[A-Za-z0-9][A-Za-z0-9_-]{2,}$/.test(query) ? resolveDocumentCodeToEntityIds(db, query, branchId) : Promise.resolve([]),
        ]);
        if (matchedUsers.length > 0) {
          searchBranches.push(inArray(auditLogs.userId, matchedUsers.map((u) => Number(u.id))));
        }
        if (matchedDocEntityIds.length > 0) {
          searchBranches.push(inArray(auditLogs.entityId, matchedDocEntityIds));
        }

        if (searchBranches.length > 0) {
          conds.push(or(...searchBranches)!);
        } else {
          conds.push(sql`1 = 0`);
        }
      }

      // تدقيق ١٧/٧: «Z» صريحة ⇒ UTC حتمياً (مطابق لتخزين createdAt وضبط الاتصال timezone:"Z").
      if (i.from) conds.push(gte(auditLogs.createdAt, new Date(i.from + "T00:00:00Z")));
      if (i.to) conds.push(lte(auditLogs.createdAt, new Date(i.to + "T23:59:59Z")));

      const { rows, hasMore, nextCursor, usingCursor } = await paginateKeyset({
        cursor: i.cursor,
        limit: i.limit,
        offset: i.offset,
        defaultLimit: 50,
        idCol: auditLogs.id,
        baseConds: conds,
        runQuery: async (where, lim, off) => {
          const ids = await db
            .select({ id: auditLogs.id })
            .from(auditLogs)
            .where(where)
            .orderBy(desc(auditLogs.id))
            .limit(lim)
            .offset(off);
          if (!ids.length) return [];
          const ordered = ids.map((r) => Number(r.id));

          const fetched = await db
            .select({
              id: auditLogs.id,
              userId: auditLogs.userId,
              userName: users.name,
              branchId: auditLogs.branchId,
              branchName: branches.name,
              action: auditLogs.action,
              entityType: auditLogs.entityType,
              entityId: auditLogs.entityId,
              oldValue: auditLogs.oldValue,
              newValue: auditLogs.newValue,
              operation: auditLogs.operation,
              screenPath: auditLogs.screenPath,
              ipAddress: auditLogs.ipAddress,
              createdAt: auditLogs.createdAt,
            })
            .from(auditLogs)
            .leftJoin(users, eq(auditLogs.userId, users.id))
            .leftJoin(branches, eq(auditLogs.branchId, branches.id))
            .where(inArray(auditLogs.id, ordered));

          const refsByRow = await resolveAuditReferences(
            db,
            fetched.map((r) => ({
              id: Number(r.id),
              action: r.action,
              entityType: r.entityType,
              entityId: r.entityId,
              oldValue: r.oldValue,
              newValue: r.newValue,
            })),
            branchId,
          );

          const byId = new Map(
            fetched.map((r) => {
              const numId = Number(r.id);
              const resolvedRefs = refsByRow.get(numId) ?? {};
              const resolvedTarget = resolveAuditEntityAr(
                r.entityType,
                r.entityId,
                r.action,
                resolvedRefs,
              );
              return [
                numId,
                {
                  ...r,
                  resolvedRefs,
                  resolvedTarget,
                },
              ];
            }),
          );
          return ordered.map((id) => byId.get(id)).filter((r): r is NonNullable<ReturnType<typeof byId.get>> => r != null);
        },
      });
      const total = await countIfOffset(
        usingCursor,
        async () => {
          const baseWhere = conds.length ? and(...conds) : undefined;
          const totalRow = (await db.select({ n: sql<number>`COUNT(*)` }).from(auditLogs).where(baseWhere))[0];
          return Number(totalRow?.n ?? 0);
        },
        { rowsLength: rows.length, limit: i.limit ?? 50, offset: i.offset },
      );
      return { rows, total, hasMore, nextCursor };
    }),

  /** قيم مميّزة للفلاتر (كل الأفعال الـ 679+ بدون بتر الـ 200 الأبجدي + أنواع الكيانات + المستخدمون). */
  facets: auditReadProcedure.query(async ({ ctx }) => {
    const db = getDb();
    if (!db) return { entityTypes: [], actions: [], users: [] };
    const branchId = auditBranch(ctx.user);
    const cacheKey = branchId == null ? "global" : `branch:${branchId}`;
    const cached = facetsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    const ACTION_FACET_LIMIT = 2000;
    const ENTITY_FACET_LIMIT = 600;
    const USER_FACET_LIMIT = 500;
    const where = branchId == null ? undefined : eq(auditLogs.branchId, branchId);

    const [ets, acts, distinctUserIds] = await Promise.all([
      db
        .selectDistinct({ v: auditLogs.entityType })
        .from(auditLogs)
        .where(where)
        .orderBy(auditLogs.entityType)
        .limit(ENTITY_FACET_LIMIT),
      db
        .selectDistinct({ v: auditLogs.action })
        .from(auditLogs)
        .where(where)
        .orderBy(auditLogs.action)
        .limit(ACTION_FACET_LIMIT),
      db
        .selectDistinct({ id: auditLogs.userId })
        .from(auditLogs)
        .where(where)
        .limit(USER_FACET_LIMIT),
    ]);

    const userIds = distinctUserIds
      .map((r) => (r.id == null ? null : Number(r.id)))
      .filter((id): id is number => id != null && id > 0);
    const namedUsers = userIds.length
      ? await db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds))
      : [];
    const nameById = new Map(namedUsers.map((u) => [Number(u.id), u.name]));

    const payload: FacetsPayload = {
      entityTypes: ets.map((r) => r.v).filter(Boolean).sort(),
      actions: acts.map((r) => r.v).filter(Boolean).sort(),
      users: userIds
        .map((id) => ({ id, name: nameById.get(id) ?? `#${id}` }))
        .sort((a, b) => a.name.localeCompare(b.name, "ar")),
    };
    facetsCache.set(cacheKey, { expiresAt: Date.now() + FACETS_CACHE_TTL_MS, data: payload });
    return payload;
  }),
});
