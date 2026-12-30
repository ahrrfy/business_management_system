import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { countIfOffset } from "../lib/paginateKeyset";
import { escLike } from "../lib/sqlLike";
import { z } from "zod";
import { appErrorMessage } from "@shared/errors";
import { branches, roles, shifts, users } from "../../drizzle/schema";
import { getDb } from "../db";
import { logger } from "../logger";
import { logAudit } from "../services/auditService";
import { issueOfflineShiftCaptureGrant } from "../lib/offlineCaptureGrant";
import { baghdadDayRangeUtc } from "../services/businessDay";
import {
  formatCarryoverShiftBadge,
  isCrossDayShiftCarryover,
  isLongOpenShift,
} from "@shared/shiftCarryover";
import { SHIFT_VARIANCE_CODES } from "@shared/shiftCashGovernance";
import { managerApprovalSchema } from "@shared/managerApproval";
import { canViewDrawerCash } from "@shared/workOrderControlAuthority";
import { verifyManagerApproval } from "./saleRouter";
import {
  closeShift,
  enrichShiftListProvenance,
  getOpenShift,
  getShiftReport,
  openShift,
  previewShiftCloseVariance,
  recountClosedShift,
} from "../services/shiftService";
import { remediateAndCloseLegacyNegativeShifts } from "../services/legacyNegativeShiftService";
import { cancelPendingCashDrop, createCashDrop } from "../services/cashDropService";
import {
  cancelShiftFundingRequest,
  listMyPendingShiftFunding,
  listEligibleShiftFundingSources,
  listPendingShiftFundingForOwners,
  requestAdditionalShiftFunding,
  respondToShiftFundingRequest,
} from "../services/shiftFundingService";
import {
  ownerProcedure,
  router,
  selfServiceProcedure,
  treasuryCashierProcedure,
  treasuryHandoverRecipientsProcedure,
  treasuryManagerProcedure,
  treasuryReadProcedure,
} from "../trpc";
import { retryOnDup } from "../lib/retryDup";
import { storedOperationUser } from "../services/authorization/operationAuthority";
import { cashHandoverRecipientAllowed } from "../services/authorization/operationRecipientEligibility";

// تاريخ فلترة YYYY-MM-DD (فلتر الفترة الخادمي على openedAt).
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح (YYYY-MM-DD)");

export const shiftRouter = router({
  // سجلّ الورديات: نطاق الموظف يقيّد المالك، ونطاق المشرف يقيّد الفرع.
  // تُغذّي شاشة /shifts وإعادة طباعة Z-report.
  list: treasuryReadProcedure
    .input(
      z
        .object({
          branchId: z.number().int().positive().optional(),
          status: z.enum(["OPEN", "CLOSED"]).optional(),
          shiftType: z.enum(["RETAIL", "RECEPTION", "PRINT_SERVICES", "COLLECTION"]).optional(),
          varianceState: z.enum(["WITH_VARIANCE", "MATCHED", "UNRECONCILED"]).optional(),
          q: z.string().trim().max(100).optional(),
          from: ymd.optional(),
          to: ymd.optional(),
          limit: z.number().int().positive().max(200).default(50),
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
      const effectiveBranchId = ctx.scopedBranchId ?? i.branchId;
      if (effectiveBranchId != null) conds.push(eq(shifts.branchId, effectiveBranchId));
      if (ctx.scopedOwnerId != null) conds.push(eq(shifts.userId, ctx.scopedOwnerId));
      if (i.status) conds.push(eq(shifts.status, i.status));
      if (i.shiftType) conds.push(eq(shifts.shiftType, i.shiftType));
      if (i.varianceState === "WITH_VARIANCE") {
        conds.push(sql`${shifts.variance} is not null and abs(${shifts.variance}) > 0.005`);
      } else if (i.varianceState === "MATCHED") {
        conds.push(sql`${shifts.variance} is not null and abs(${shifts.variance}) <= 0.005`);
      } else if (i.varianceState === "UNRECONCILED") {
        conds.push(isNull(shifts.variance));
      }
      if (i.q) {
        const raw = i.q.trim();
        const like = `%${escLike(raw)}%`;
        const numeric = raw.match(/^#?(\d+)$/);
        const shiftId = numeric ? Number(numeric[1]) : null;
        const searchCond = shiftId != null && Number.isSafeInteger(shiftId) && shiftId > 0
          ? or(
              eq(shifts.id, shiftId),
              sql`coalesce(${users.name}, '') LIKE ${like} ESCAPE '!'`,
            )
          : sql`coalesce(${users.name}, '') LIKE ${like} ESCAPE '!'`;
        if (searchCond) conds.push(searchCond);
      }
      // فلتر الفترة بتوقيت بغداد (+03:00): يشمل أي وردية فُتحت أو أُغلقت داخل النطاق [from, to]،
      // مع الترتيب التنازلي بـ COALESCE(closedAt, openedAt) حتى تظهر الوردية المغلقة للتوّ في أعلى القائمة.
      if (i.from && i.to) {
        const { start, endExclusive } = baghdadDayRangeUtc(i.from, i.to);
        conds.push(
          or(
            and(gte(shifts.openedAt, start), lt(shifts.openedAt, endExclusive)),
            and(
              sql`${shifts.closedAt} IS NOT NULL`,
              gte(shifts.closedAt, start),
              lt(shifts.closedAt, endExclusive),
            ),
          )!,
        );
      } else if (i.from) {
        const { start } = baghdadDayRangeUtc(i.from, i.from);
        conds.push(
          or(
            gte(shifts.openedAt, start),
            and(sql`${shifts.closedAt} IS NOT NULL`, gte(shifts.closedAt, start)),
          )!,
        );
      } else if (i.to) {
        const { endExclusive } = baghdadDayRangeUtc(i.to, i.to);
        conds.push(
          or(
            lt(shifts.openedAt, endExclusive),
            and(sql`${shifts.closedAt} IS NOT NULL`, lt(shifts.closedAt, endExclusive)),
          )!,
        );
      }
      const effectiveTsExpr = sql`COALESCE(${shifts.closedAt}, ${shifts.openedAt})`;
      const usingCursor = i.cursor != null;
      const effLimit = i.limit ?? 50;
      const queryConds = [...conds];
      if (usingCursor) {
        const cursorEffectiveAt = sql`(SELECT COALESCE(s_cur.closedAt, s_cur.openedAt) FROM shifts s_cur WHERE s_cur.id = ${i.cursor!})`;
        queryConds.push(
          or(
            sql`${effectiveTsExpr} < ${cursorEffectiveAt}`,
            and(sql`${effectiveTsExpr} = ${cursorEffectiveAt}`, lt(shifts.id, i.cursor!)),
          )!,
        );
      }
      const queryWhere = queryConds.length ? and(...queryConds) : undefined;
      const fetchLimit = usingCursor ? effLimit + 1 : effLimit;
      const fetchOffset = usingCursor ? 0 : (i.offset ?? 0);
      const rawRows = await db
        .select({
          id: shifts.id,
          branchId: shifts.branchId,
          branchName: branches.name,
          userId: shifts.userId,
          userName: users.name,
          openingBalance: shifts.openingBalance,
          expectedCash: shifts.expectedCash,
          countedCash: shifts.countedCash,
          variance: shifts.variance,
          status: shifts.status,
          shiftType: shifts.shiftType,
          countedBreakdown: shifts.countedBreakdown,
          openedAt: shifts.openedAt,
          closedAt: shifts.closedAt,
        })
        .from(shifts)
        .leftJoin(users, eq(shifts.userId, users.id))
        .leftJoin(branches, eq(shifts.branchId, branches.id))
        .where(queryWhere)
        .orderBy(sql`${effectiveTsExpr} DESC`, desc(shifts.id))
        .limit(fetchLimit)
        .offset(fetchOffset);
      const hasMore = usingCursor ? rawRows.length > effLimit : rawRows.length === effLimit;
      const rows = usingCursor && hasMore ? rawRows.slice(0, effLimit) : rawRows;
      const nextCursor = hasMore && rows.length ? Number(rows[rows.length - 1]!.id) : null;
      const total = await countIfOffset(
        usingCursor,
        async () => {
          const baseWhere = conds.length ? and(...conds) : undefined;
          const totalRow = (
            await db
              .select({ n: sql<number>`COUNT(*)` })
              .from(shifts)
              .leftJoin(users, eq(shifts.userId, users.id))
              .where(baseWhere)
          )[0];
          return Number(totalRow?.n ?? 0);
        },
        { rowsLength: rows.length, limit: i.limit ?? 50, offset: i.offset },
      );
      const nowMs = Date.now();
      const enrichedRows = (
        await enrichShiftListProvenance(rows, {
          actor: {
            userId: ctx.user.id,
            role: ctx.user.role,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
          },
          hideOpenShiftCash: !canViewDrawerCash(ctx.user),
        })
      ).map((row) => ({
        ...row,
        isCrossDayCarryover: isCrossDayShiftCarryover(row.openedAt, row.closedAt),
        carryoverBadge: formatCarryoverShiftBadge(row.openedAt, row.closedAt),
        isLongOpen: isLongOpenShift(row.status, row.openedAt, nowMs),
      }));
      return { rows: enrichedRows, total, hasMore, nextCursor };
    }),

  /** عهد التمويل الإضافي المسندة لصاحب الوردية الحالي فقط، بصرف النظر عن مسمى دوره. */
  fundingRequests: selfServiceProcedure.query(({ ctx }) =>
    listMyPendingShiftFunding({
      userId: ctx.user.id,
      branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : -1,
      role: ctx.user.role,
      isOwner: ctx.user.isOwner,
    }),
  ),

  /** رصيد الخزينة وسحوبات الأدراج النشطة المقبولة المتاحة للتمويل. */
  fundingSources: ownerProcedure
    .input(z.object({
      targetShiftId: z.number().int().positive(),
      cursorReceiptId: z.number().int().positive().nullish(),
    }))
    .query(({ input, ctx }) =>
      listEligibleShiftFundingSources(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : -1,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
      }),
    ),

  /** الطلبات الصادرة المعلقة كي يستطيع المالك تحرير مصدرها إن لم يتم التسليم. */
  fundingOutgoing: ownerProcedure.query(({ ctx }) =>
    listPendingShiftFundingForOwners({
      userId: ctx.user.id,
      branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : -1,
      role: ctx.user.role,
      isOwner: ctx.user.isOwner,
    }),
  ),

  cancelFunding: ownerProcedure
    .input(
      z.object({
        requestReceiptId: z.number().int().positive(),
        cancellationReason: z.string().trim().min(5).max(500),
      }),
    )
    .mutation(({ input, ctx }) =>
      cancelShiftFundingRequest(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null && Number(ctx.user.branchId) > 0 ? Number(ctx.user.branchId) : 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        ipAddress: ctx.req.ip ?? null,
      }),
    ),

  /** المالك ينشئ عقد التسليم فقط؛ لا تتحرك الخزنة قبل قبول صاحب الوردية. */
  requestFunding: ownerProcedure
    .input(
      z.object({
        shiftId: z.number().int().positive(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "مبلغ التمويل غير صالح"),
        evidenceNote: z.string().trim().min(10).max(500),
        sourceKind: z.enum(["TREASURY", "CASH_DROP"]).optional(),
        sourceTreasuryReceiptId: z.number().int().positive().nullish(),
        clientRequestId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(({ input, ctx }) =>
      retryOnDup(() =>
        requestAdditionalShiftFunding(input, {
          userId: ctx.user.id,
          branchId: ctx.user.branchId != null && Number(ctx.user.branchId) > 0 ? Number(ctx.user.branchId) : 0,
          role: ctx.user.role,
          isOwner: ctx.user.isOwner,
          ipAddress: ctx.req.ip ?? null,
        }),
      ),
    ),

  /** صاحب الوردية وحده يؤكد أن النقد وصل فعلياً أو يرفض العهدة بلا أثر مالي. */
  respondFunding: selfServiceProcedure
    .input(
      z
        .object({
          requestReceiptId: z.number().int().positive(),
          decision: z.enum(["ACCEPT", "REJECT"]),
          rejectionReason: z.string().trim().max(500).nullish(),
        })
        .superRefine((value, ctx) => {
          if (
            value.decision === "REJECT" &&
            (value.rejectionReason?.trim().length ?? 0) < 5
          ) {
            ctx.addIssue({
              code: "custom",
              path: ["rejectionReason"],
              message: "سبب الرفض مطلوب (5 محارف على الأقل)",
            });
          }
        }),
    )
    .mutation(({ input, ctx }) =>
      respondToShiftFundingRequest(input, {
        userId: ctx.user.id,
        branchId: ctx.user.branchId != null && Number(ctx.user.branchId) > 0 ? Number(ctx.user.branchId) : 0,
        role: ctx.user.role,
        isOwner: ctx.user.isOwner,
        ipAddress: ctx.req.ip ?? null,
      }),
    ),

  open: treasuryCashierProcedure
    .input(
      z.object({
        branchId: z.number().int().positive(),
        // SHIFT-VALIDATE (تدقيق ٢/٧): الرصيد الافتتاحي مالٌ غير سالب (كان z.string() يقبل السالب).
        openingBalance: z.string().regex(/^\d+(\.\d{1,2})?$/, "الرصيد الافتتاحي مبلغ غير سالب").default("0"),
        // نوع الوردية: RETAIL (كاشير التجزئة) / RECEPTION (خدمة الزبائن، يُفتَح من شاشة الاستقبال) /
        // PRINT_SERVICES (كاشير خدمات الطباعة، يُفتَح من شاشة الطباعة — درج مستقلّ بقرار المالك ٢٣/٧/٢٦).
        shiftType: z.enum(["RETAIL", "RECEPTION", "PRINT_SERVICES", "COLLECTION"]).default("RETAIL"),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // G4 (تدقيق ١٤/٦/٢٦): قبل: `?? input.branchId` يسمح لكاشير بـbranchId=null بفتح وردية
      // على أي فرع. الآن: غير-elevated يُجبَر على فرعه (FORBIDDEN لو null)؛ admin/manager
      // يحترمان input.branchId (لافتتاح ورديات نيابةً عند الحاجة).
      const elevated = ctx.user.role === "admin"; // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران
      let actorBranchId = input.branchId;
      if (!elevated) {
        if (ctx.user.branchId == null) {
          throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
        }
        actorBranchId = Number(ctx.user.branchId);
      }
      const res = await openShift(
        { ...input, branchId: actorBranchId },
        { userId: ctx.user.id, branchId: actorBranchId },
      );
      // سجلّ فتح الوردية: الرصيد الافتتاحيّ (عهدة الوردية المستقلّة) + الفرع/النوع.
      // إصلاح entityId: openShift يُرجِع shiftId لا id (كان undefined فيَعمى السجلّ عن الوردية).
      await logAudit(ctx, {
        action: "shift.open",
        entityType: "shift",
        entityId: res.shiftId,
        newValue: {
          openingBalance: input.openingBalance,
          branchId: actorBranchId,
          shiftType: input.shiftType,
          treasuryBalanceAfter: res.treasuryBalanceAfter,
        },
      });
      const offlineCaptureGrant = issueOfflineShiftCaptureGrant({
        userId: ctx.user.id,
        branchId: actorBranchId,
        shiftId: Number(res.shiftId),
      });
      return elevated
        ? { ...res, offlineCaptureGrant }
        : { ...res, treasuryBalanceAfter: null, offlineCaptureGrant };
    }),

  close: treasuryCashierProcedure
    .input(
      z.object({
        shiftId: z.number().int().positive(),
        // SHIFT-VALIDATE (تدقيق ٢/٧): النقد المعدود مالٌ غير سالب.
        countedCash: z.string().regex(/^\d+(\.\d{1,2})?$/, "النقد المعدود مبلغ غير سالب"),
        // treasury-stage2: snapshot عدّاد الفئات (اختياري).
        countedBreakdown: z.record(z.string(), z.number().int().min(0).max(10000)).nullish(),
        varianceReasonCode: z.enum(SHIFT_VARIANCE_CODES).nullish(),
        varianceReason: z.string().trim().max(500).nullish(),
        managerApproval: managerApprovalSchema.nullish(),
        managerApprovedByUserId: z.number().int().positive().nullish(),
        // C3: تجاوز طارئ موثّق فقط عند تعذّر قراءة مخزن الأوفلاين (IndexedDB)
        // بمصادقة مدير أو مالك، مع تسجيله في سجل التدقيق وطباعته على Z.
        outboxReadErrorOverride: z
          .object({
            reason: z.string().trim().min(5, "اكتب سبب التجاوز الطارئ (5 أحرف على الأقل)").max(500),
            errorMessage: z.string().trim().max(300).optional(),
            unreadableCount: z.number().int().min(0).optional(),
          })
          .optional(),
        // مسار مالك استثنائي لورديات سالبة سبقت تفعيل الحارس. لا يَقبل مبلغ تمويل من العميل؛
        // الخدمة تعيد حساب العجز وتضيف خزينة←درج بالقيمة الدقيقة ثم تغلق بصفر.
        legacyNegativeRemediation: z
          .object({
            expectedCash: z.string().regex(/^-\d+(\.\d{1,2})?$/, "لقطة الرصيد السالب غير صالحة"),
            sourceTreasuryReceiptId: z.number().int().positive().nullish(),
            evidenceNote: z.string().trim().min(20).max(1000),
            confirmDrawerCountedZero: z.literal(true),
            clientRequestId: z.string().trim().min(1).max(64),
          })
          .optional(),
        /** وضع معاينة فرق الوردية العمياء بعد مصادقة المدير وقبل تنفيذ الإغلاق الفعلي. */
        previewOnly: z.boolean().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (input.legacyNegativeRemediation) {
        if (input.countedCash !== "0" && input.countedCash !== "0.00") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "معالجة الوردية السالبة تشترط أن يكون النقد المعدود فعلياً صفراً",
          });
        }
        const batch = await remediateAndCloseLegacyNegativeShifts(
          [
            {
              shiftId: input.shiftId,
              expectedCash: input.legacyNegativeRemediation.expectedCash,
              sourceTreasuryReceiptId:
                input.legacyNegativeRemediation.sourceTreasuryReceiptId ?? null,
              evidenceNote: input.legacyNegativeRemediation.evidenceNote,
              confirmDrawerCountedZero:
                input.legacyNegativeRemediation.confirmDrawerCountedZero,
              clientRequestId: input.legacyNegativeRemediation.clientRequestId,
            },
          ],
          {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null && Number(ctx.user.branchId) > 0 ? Number(ctx.user.branchId) : 0,
            role: ctx.user.role,
            isOwner: ctx.user.isOwner,
            ipAddress: ctx.req.ip ?? null,
          },
        );
        const corrected = batch.items[0];
        if (!corrected) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "لم تكتمل معالجة الوردية" });
        }
        return {
          ...corrected,
          requiresManagerReview: false,
          varianceReasonCode: null,
          varianceReason: null,
          treasuryReturn: null,
          legacyNegativeRemediation: {
            totalFunding: batch.totalFunding,
            treasury: batch.treasury,
            cutoff: batch.cutoff,
          },
        };
      }
      if (input.previewOnly === true) {
        const db = getDb();
        if (!db) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
        }
        const shRow = (
          await db
            .select({ branchId: shifts.branchId })
            .from(shifts)
            .where(eq(shifts.id, input.shiftId))
            .limit(1)
        )[0];
        if (!shRow) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: appErrorMessage({
              what: "تعذّر كشف فرق الوردية",
              why: "الوردية المطلوبة غير موجودة",
              doThis: "حدّث قائمة الورديات ثم أعد المحاولة",
            }),
          });
        }
        let approvedByUserId: number;
        if (input.managerApproval) {
          approvedByUserId = await verifyManagerApproval(
            input.managerApproval,
            ctx,
            Number(shRow.branchId),
          );
        } else if (ctx.user.role === "admin" || ctx.user.role === "manager" || ctx.user.isOwner === true) {
          approvedByUserId = ctx.user.id;
        } else {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: appErrorMessage({
              what: "تعذّر كشف فرق الوردية",
              why: "معاينة فرق الإغلاق الأعمى تتطلب مصادقة مدير الفرع أو الإدارة العامة",
              doThis: "اطلب من المدير المصادقة برمز PIN أو الشارة أو كلمة المرور ثم أعد المحاولة",
            }),
          });
        }
        const preview = await previewShiftCloseVariance(
          {
            shiftId: input.shiftId,
            countedCash: input.countedCash,
            managerApprovedByUserId: approvedByUserId,
          },
          {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : -1,
            role: ctx.user.role,
            isOwner: Boolean(ctx.user.isOwner),
          },
        );
        await logAudit(ctx, {
          action: "shift.previewCloseVariance",
          entityType: "shift",
          entityId: input.shiftId,
          newValue: {
            countedCash: preview.countedCash,
            expectedCash: preview.expectedCash,
            variance: preview.variance,
            approverId: preview.approverId,
          },
        });
        return { previewOnly: true as const, ...preview };
      }
      // سياسة #14: نمرّر دور الفاعل + فرعه ليفرض closeShift فحص الملكية/الفرع.
      // G4: استبدال `?? -1` الذي كان يُمرَّر للخدمة فيرفع رسالة مضلّلة (لا تطابُق فرع)
      // بدل سبب الحقيقي (لا فرع مُسنَد). FORBIDDEN صريح للأدوار غير المرتفعة.
      const elevated = ctx.user.role === "admin"; // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }

      let verifiedManagerId: number | null = null;
      if (input.managerApproval) {
        const dbForBranch = getDb();
        const targetShiftRow = dbForBranch
          ? (
              await dbForBranch
                .select({ branchId: shifts.branchId })
                .from(shifts)
                .where(eq(shifts.id, input.shiftId))
                .limit(1)
            )[0]
          : undefined;
        const targetBranchId =
          targetShiftRow?.branchId != null
            ? Number(targetShiftRow.branchId)
            : ctx.user.branchId != null
              ? Number(ctx.user.branchId)
              : undefined;
        verifiedManagerId = await verifyManagerApproval(
          input.managerApproval,
          ctx,
          targetBranchId,
        );
      } else if (ctx.user.role === "admin" || ctx.user.role === "manager" || ctx.user.isOwner === true) {
        verifiedManagerId = ctx.user.id;
      } else if (input.managerApprovedByUserId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر اعتماد إغلاق الوردية بفرق نقدي",
            why: "لا يُقبل اعتماد فرق الوردية بمجرد اختيار اسم المدير دون تحقق أمني من رمز PIN أو شارة المدير",
            doThis: "اطلب من المدير المصادقة برمز PIN أو الشارة أو كلمة المرور عبر نافذة الاعتماد",
          }),
        });
      }

      if (input.outboxReadErrorOverride && verifiedManagerId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "تعذّر تجاوز فشل قراءة مخزن الأوفلاين لإغلاق الوردية",
            why: "التجاوز الطارئ عند تعذّر التحقق من طابور الأوفلاين محصور بمدير الفرع أو المالك مع مصادقة صريحة",
            doThis: "اطلب من المدير المصادقة برمز PIN أو الشارة أو كلمة المرور لتنفيذ الإغلاق الطارئ",
          }),
        });
      }
      if (input.outboxReadErrorOverride) {
        logger.warn(
          {
            shiftId: input.shiftId,
            actorId: ctx.user.id,
            approvedByUserId: verifiedManagerId,
            reason: input.outboxReadErrorOverride.reason,
            errorMessage: input.outboxReadErrorOverride.errorMessage,
            unreadableCount: input.outboxReadErrorOverride.unreadableCount ?? 0,
          },
          "shift.close.outbox_read_error_override",
        );
      }

      // NUMBERING-RACE (تدقيق ٢/٧): ترقيم سند التسليم (CH) يحرّر GET_LOCK قبل الالتزام ⇒ إغلاقان
      // متزامنان لنفس الفرع/اليوم قد يحسبان نفس الرقم؛ القيد الفريد يرفض الثاني. نعيد المحاولة على
      // التصادم (closeShift ذرّية داخل withTx فتتراجع المحاولة الفاشلة كاملةً).
      const res = await retryOnDup(() =>
        closeShift({
          shiftId: input.shiftId,
          countedCash: input.countedCash,
          countedBreakdown: input.countedBreakdown,
          varianceReasonCode: input.varianceReasonCode,
          varianceReason: input.varianceReason,
          managerApprovedByUserId: verifiedManagerId,
          enforceCashGovernance: !verifiedManagerId,
        }, {
          userId: ctx.user.id,
          branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : -1,
          role: ctx.user.role,
          isOwner: Boolean(ctx.user.isOwner),
        }),
      );
      // M (تدقيق ٢٣/٦/٢٦): سجلّ إغلاق الوردية كان «countedCash» فقط — بلا expectedCash ولا
      // variance ولا handover. تحقيق الفروقات اللاحق لا يَعرف من قَبَض ولا كَم سُلِّم. الآن نَلتقط
      // الناتج الكامل من closeShift ⇒ سجلٌّ كاشف لحظة الإقفال (Z-report snapshot في audit).
      await logAudit(ctx, {
        action: "shift.close",
        entityType: "shift",
        entityId: input.shiftId,
        newValue: {
          countedCash: input.countedCash,
          expectedCash: res.expectedCash,
          variance: res.variance,
          openingBalance: res.openingBalance,
          reconciliationStatus: res.reconciliationStatus,
          varianceReasonCode: res.varianceReasonCode,
          varianceReason: res.varianceReason,
          requiresManagerReview: res.requiresManagerReview,
          outboxReadErrorOverride: input.outboxReadErrorOverride
            ? {
                reason: input.outboxReadErrorOverride.reason,
                errorMessage: input.outboxReadErrorOverride.errorMessage ?? null,
                unreadableCount: input.outboxReadErrorOverride.unreadableCount ?? 0,
                approvedByUserId: verifiedManagerId,
              }
            : null,
          // النقد خرج من الدرج ودخل الخزينة تلقائياً داخل معاملة الإغلاق نفسها.
          treasuryReturn: res.treasuryReturn
            ? {
                handoverNumber: res.treasuryReturn.handoverNumber,
                amount: res.countedCash,
                destination: "TREASURY",
              }
            : null,
        },
      });
      return res;
    }),

  /** إعادة عدّ وتصحيح وردية مغلقة بالخطأ في نفس يوم إغلاقها (للمالك/المدير قبل إقفال اليوم). */
  recountClosed: treasuryManagerProcedure
    .input(
      z.object({
        shiftId: z.number().int().positive(),
        countedCash: z.string().regex(/^\d+(\.\d{1,2})?$/, "النقد المعدود مبلغ غير سالب"),
        countedBreakdown: z.record(z.string(), z.number().int().min(0).max(10000)).nullish(),
        varianceReasonCode: z.enum(SHIFT_VARIANCE_CODES).nullish(),
        varianceReason: z.string().trim().max(500).nullish(),
        recountReason: z.string().trim().min(5, "اكتب سبب إعادة العدّ (5 أحرف على الأقل)").max(500),
        clientRequestId: z.string().trim().min(1).max(64),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin" || Boolean(ctx.user.isOwner);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا فرع مُسنَد لهذا المستخدم",
            why: "إعادة عدّ الوردية المغلقة تتطلب ارتباط الحساب بفرع محدد أو صلاحية عابرة للفروع",
            doThis: "اطلب من المالك إسناد فرع لحسابك أو تنفيذ إعادة العدّ مباشرة",
          }),
        });
      }
      return retryOnDup(() =>
        recountClosedShift(
          {
            shiftId: input.shiftId,
            countedCash: input.countedCash,
            countedBreakdown: input.countedBreakdown,
            varianceReasonCode: input.varianceReasonCode,
            varianceReason: input.varianceReason,
            recountReason: input.recountReason,
            clientRequestId: input.clientRequestId,
          },
          {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : -1,
            role: ctx.user.role,
            isOwner: Boolean(ctx.user.isOwner),
          },
        ),
      );
    }),

  // إغلاق الوردية لا يفتح عقد حيازة جديداً ولا يحتاج اسم مستلم.
  // كامل النقد المطابق ينتقل إلى الخزينة داخل معاملة الإغلاق نفسها،
  // بينما يبقى السحب أثناء الوردية أدناه مساراً تشغيلياً مستقلاً
  // ذا مستلم مسمّى وقبول لاحق حتى لا تُخفَّف حوكمته مصادفةً.

  // السحب النقديّ أثناء الوردية (cash drop) — نقلٌ مِن الدرج إلى الخزينة في منتصف الوردية لتقليل
  // مخاطرة تكدّس النقد. مرآةٌ لحوكمة close (نفس treasuryCashierProcedure + فحص الملكية داخل الخدمة).
  // retryOnDup: ترقيم CD يحرّر GET_LOCK قبل الالتزام ⇒ سحبان متزامنان قد يحسبان نفس الرقم، القيد
  // الفريد يرفض الثاني فنعيد المحاولة (createCashDrop ذرّيّ داخل withTx فتتراجع المحاولة الفاشلة).
  cashDrop: treasuryCashierProcedure
    .input(
      z.object({
        shiftId: z.number().int().positive(),
        amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "مبلغ غير صالح"),
        // مفتاح idempotency من العميل ⇒ فقدُ ردٍّ/نقرٌ مزدوج لا يُكرّر حركة النقد (نمط createSale).
        clientRequestId: z.string().min(1).max(64),
        // سلسلة حيازة ثنائية: المستلم إلزامي، والخدمة تتحقق أنه مدير نشط
        // مختلف عن المُسلّم ومن فرع الوردية نفسه.
        dropTo: z.number().int().positive(),
        notes: z.string().max(500).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin" || Boolean(ctx.user.isOwner); // عزل مدير الفرع (قرار المالك ١٢/٨): المالك/الأدمن فقط يعبُران
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({ code: "FORBIDDEN", message: "لا فرع مُسنَد لهذا المستخدم" });
      }
      const exposeCash = canViewDrawerCash(ctx.user);
      const res = await retryOnDup(() =>
        createCashDrop(
          {
            shiftId: input.shiftId,
            amount: input.amount,
            clientRequestId: input.clientRequestId,
            dropTo: input.dropTo,
            notes: input.notes ?? null,
            redactAvailableInError: !exposeCash,
          },
          {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : -1,
            role: ctx.user.role,
          },
        ),
      );
      await logAudit(ctx, {
        action: "shift.cashDrop",
        entityType: "shift",
        entityId: input.shiftId,
        newValue: {
          dropNumber: res.dropNumber,
          amount: input.amount,
          dropTo: input.dropTo,
          drawerBefore: res.drawerBefore,
          drawerAfter: res.drawerAfter,
        },
      });
      return exposeCash
        ? res
        : {
            ...res,
            drawerBefore: null as string | null,
            drawerAfter: null as string | null,
          };
    }),

  /** T2 (PR #5): إلغاء سحب نقدي معلّق (CD-*) قبل قبوله أو عدّه وإعادته لدرج الوردية المفتوحة. */
  cancelPendingCashDrop: selfServiceProcedure
    .input(
      z.object({
        inReceiptId: z.number().int().positive(),
        reason: z.string().trim().min(5).max(500),
        clientRequestId: z.string().trim().min(1).max(64).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const elevated = ctx.user.role === "admin" || Boolean(ctx.user.isOwner);
      if (!elevated && ctx.user.branchId == null) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "لا فرع مُسنَد لهذا المستخدم",
            why: "إلغاء السحب النقدي يتطلب انتماء المستخدم لفرع محدد أو صلاحية مدير عام.",
            doThis: "اطلب من المدير ربط حسابك بفرعك ثم أعد المحاولة.",
          }),
        });
      }
      return retryOnDup(() =>
        cancelPendingCashDrop(
          {
            inReceiptId: input.inReceiptId,
            reason: input.reason,
            clientRequestId: input.clientRequestId ?? null,
          },
          {
            userId: ctx.user.id,
            branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : -1,
            role: ctx.user.role,
            isOwner: Boolean((ctx.user as { isOwner?: boolean }).isOwner),
          },
        ),
      );
    }),

  // مستلمو السحب النقدي أثناء الوردية وإعادة إسناد العهد التشغيلية المعلّقة.
  // المستلِم نشط ومفوّض بالقبول، أو admin/manager في السياسة القديمة؛ أمّا القارئ فيشمل الكاشير والمدير والمحاسب
  // والمنح الصريح. غير admin يرى مستلمي فرعه فقط؛ admin يعبر الفروع لمعالجة
  // الوردية في الفرع المختار.
  handoverRecipients: treasuryHandoverRecipientsProcedure.query(async ({ ctx }) => {
    const db = getDb();
    if (!db) return [] as { id: number; name: string; branchId: number | null; isPrivileged: boolean }[];
    const branchScope = ctx.user.role === "admin" || ctx.user.isOwner ? null : Number(ctx.user.branchId);
    const rows = await db
      .select({
        user: {
          id: users.id, name: users.name, role: users.role, branchId: users.branchId,
          isActive: users.isActive, isOwner: users.isOwner, customRoleId: users.customRoleId,
          permissionsOverride: users.permissionsOverride, operationPolicy: users.operationPolicy,
          accessExpiresAt: users.accessExpiresAt,
        },
        customRole: {
          id: roles.id, baseRole: roles.baseRole, isActive: roles.isActive,
          permissions: roles.permissions, operationPolicy: roles.operationPolicy, atomicPermissions: roles.atomicPermissions,
        },
      })
      .from(users)
      .leftJoin(roles, eq(users.customRoleId, roles.id))
      .where(
        and(
          eq(users.isActive, true),
          branchScope == null
            ? undefined
            : or(
                eq(users.branchId, branchScope),
                eq(users.role, "admin"),
                eq(users.isOwner, true),
              ),
        ),
      )
      .orderBy(users.name);
    return rows.filter(({ user, customRole }) => {
      try {
        return cashHandoverRecipientAllowed(storedOperationUser(user, customRole), user.role === "admin" || user.role === "manager");
      } catch {
        return false;
      }
    }).map(({ user }) => ({
      id: user.id,
      name: user.name ?? `#${user.id}`,
      branchId: user.branchId == null ? null : Number(user.branchId),
      isPrivileged: user.role === "admin" || Boolean(user.isOwner),
    }));
  }),

  // §٧ IDOR: كان كاشير من فرع A يستطيع `report` لوردية فرع B بمعرفة shiftId.
  // الآن نفرض ctx.scopedBranchId: إن كانت الوردية في فرع آخر ⇒ FORBIDDEN لغير المرتفعين.
  report: treasuryReadProcedure
    .input(z.object({ shiftId: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const report = await getShiftReport(input.shiftId, {
        actor: {
          userId: ctx.user.id,
          role: ctx.user.role,
          branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        },
        hideOpenShiftCash: !canViewDrawerCash(ctx.user),
      });
      if (!report) return null;
      // نطاق الفرع يُفرض حتى على المشرف؛ null محصور بالعابرين المفوّضين.
      // إصلاح تدقيق ٢٧/٧: فرعُ الوردية مُعشَّشٌ تحت report.shift لا في جذر report — كان القالب
      // `(report as { branchId? })` يقرأ undefined دائماً فيُبطِل الحارس صامتاً (IDOR ماليّ عابر
      // للفروع). المسار الصحيح مُنمَّطٌ الآن فيمتنع تكرار الخطأ (لا cast).
      const sBranchId = report.shift.branchId;
      if (ctx.scopedBranchId != null && Number(sBranchId) !== ctx.scopedBranchId) {
        throw new TRPCError({ code: "FORBIDDEN", message: "ليس لك صلاحية على ورديات هذا الفرع" });
      }
      if (ctx.scopedOwnerId != null && Number(report.shift.userId) !== ctx.scopedOwnerId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: appErrorMessage({
            what: "ليس لك صلاحية على وردية موظف آخر",
            why: "نطاق صلاحيتك يقتصر على وردياتك",
            doThis: "اختر ورديتك أو اطلب من الإدارة تفويض الاطلاع على ورديات الفرع",
          }),
        });
      }
      return report;
    }),

  // §٧: الكاشير يبقى في فرعه؛ المرتفعون يجوز لهم تمرير branchId لأي فرع. ctx.scopedBranchId
  // أقوى من ctx.user.branchId (يغلق ثغرة إن كان branchId الخام null).
  current: treasuryReadProcedure
    .input(
      z.object({
        // م٤ (الاستنتاج قبل السؤال): اختياريّ — الخادم يشتقّه من نطاق الفاعل حين يغيب؛
        // المرتفعون يمرّرونه لفرعٍ آخر بقصدٍ صريح، والشاشاتُ القائمة تمرّره كما كانت.
        branchId: z.number().int().positive().optional(),
        // كل شاشة تستعلم عن نوع ورديتها صراحةً (RECEPTION للاستقبال، PRINT_SERVICES للطباعة)؛
        // بدونه يُرجَع أيّ وردية مفتوحة.
        shiftType: z.enum(["RETAIL", "RECEPTION", "PRINT_SERVICES"]).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const assignedBranchId = ctx.user.branchId == null ? null : Number(ctx.user.branchId);
      const effective = ctx.scopedBranchId ?? input.branchId ?? assignedBranchId;
      if (effective == null) {
        // عابرُ الفروع بلا فرعٍ مُسنَد ولم يُرسل فرعاً: لا فرعَ افتراضيّ (حارس check:branch).
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: "تعذّر تحديد فرع الوردية",
            why: "حسابك بلا فرعٍ مُسنَد ولم تُرسل الشاشة فرعاً",
            doThis: "اختر الفرع من القائمة في الشاشة أو اطلب من المدير إسناد فرعٍ إلى حسابك",
          }),
        });
      }
      const shift = await getOpenShift(ctx.user.id, effective, input.shiftType);
      if (!shift) return null;
      const [enriched] = await enrichShiftListProvenance([shift], {
        actor: {
          userId: ctx.user.id,
          role: ctx.user.role,
          branchId: ctx.user.branchId != null ? Number(ctx.user.branchId) : null,
        },
        hideOpenShiftCash: !canViewDrawerCash(ctx.user),
      });
      const baseShift = enriched ?? shift;
      const offlineCaptureGrant =
        shift.status === "OPEN" && Number(shift.userId) === Number(ctx.user.id)
          ? issueOfflineShiftCaptureGrant({
              userId: ctx.user.id,
              branchId: Number(shift.branchId),
              shiftId: Number(shift.id),
            })
          : null;
      return { ...baseShift, offlineCaptureGrant };
    }),
});
