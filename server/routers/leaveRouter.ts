/* ============================================================================
 * موجّه tRPC للإجازات — وحدة الموارد البشرية (server/routers/leaveRouter.ts)
 * القراءة بصلاحية hr/READ والكتابة بـ hr/FULL (requireModule). كل كتابة تُدقَّق.
 * يُركَّب من قائد التكامل تحت المسار trpc.leaves.
 * ========================================================================== */
import { z } from "zod";
import {
  baghdadCurrentMonth,
  baghdadCurrentYear,
  LEAVE_TYPES,
  leaveStatusLabel,
  type HrWorkSchedule,
} from "@shared/hr";
import { logAudit } from "../services/auditService";
import * as svc from "../services/leaveService";
import * as leaveAccrualSvc from "../services/hr/leaveAccrual";
import { branchScopedProcedure, ownerProcedure, requireModule, router } from "../trpc";

/*
 * عزل الفرع (قرار المالك ١٢/٨) — `branchScopedProcedure` يحقن `ctx.scopedBranchId`:
 * null للأدمن/المالك، وفرعُه المُسنَد لمن دونهما. كانت الوحدة بلا أيّ حاجز فرع كأختها
 * الحضور (تدقيق ١٧/٨)، والإجازة **كتابةٌ ماليّة**: المدفوعة يومُ دوامٍ كامل وغيرُ المدفوعة
 * خصمٌ، وكلتاهما تدخلان `computeAttendancePay` ⇒ تغييرُ أجرٍ في مسيّر فرعٍ لا يملكه الفاعل.
 * والإجراء وحده لا يكفي: كلُّ نقطةٍ تُمرّر `scopedBranchId` إلى خدمتها، والخدمة تُنفّذ.
 */
const hrRead = branchScopedProcedure.use(requireModule("hr", "READ"));
const hrWrite = branchScopedProcedure.use(requireModule("hr", "FULL"));
const ownerHrWrite = ownerProcedure.use(requireModule("hr", "FULL"));

const LEAVE_TYPE_KEYS = LEAVE_TYPES.map((t) => t.key) as [string, ...string[]];
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح");

/** عدد أيام العمل (شاملاً الطرفين) بين تاريخين "YYYY-MM-DD" باستثناء الجمعة والسبت (المادة 70). */
function daysInclusive(
  from: string,
  to: string,
  schedule?: HrWorkSchedule | null,
): number {
  return svc.workingDaysInclusive(from, to, schedule);
}

function daysInMonth(
  leaveFrom: string,
  leaveTo: string,
  monthPrefix: string,
  schedule?: HrWorkSchedule | null,
): number {
  const [my, mm] = monthPrefix.split("-").map(Number);
  const monthStart = `${monthPrefix}-01`;
  const monthEnd = new Date(Date.UTC(my, mm, 0)).toISOString().slice(0, 10);
  const clipFrom = leaveFrom > monthStart ? leaveFrom : monthStart;
  const clipTo = leaveTo < monthEnd ? leaveTo : monthEnd;
  return clipFrom > clipTo ? 0 : daysInclusive(clipFrom, clipTo, schedule);
}

export const leaveRouter = router({
  /**
   * ترقيم + مدى تاريخ فوق `leaveService.listLeaves` — الخدمة (خارج ملكية هذه الشريحة) لا تدعمهما
   * بعد، فيُطبَّقان هنا على النتيجة الكاملة المفلترة بـemployeeId/status/type (حجم الجدول لا
   * يبرّر بعد ترقيماً على مستوى SQL). `from`/`to`: تداخلٌ مع مدّة الطلب [fromDate,toDate] — نفس
   * منطق فحص التداخل في `createLeave`، لا حصرٌ صارم بالطرفين. المؤشّرات الثلاثة (pending/approved/
   * أيام الشهر) تُحسَب على المجموعة المفلترة **قبل** التقطيع بالصفحة — فتبقى صحيحة عبر كل الصفحات.
   */
  list: hrRead
    .input(
      z
        .object({
          employeeId: z.number().int().positive().optional(),
          status: z.enum(["pending", "approved", "rejected"]).optional(),
          type: z.enum(LEAVE_TYPE_KEYS).optional(),
          from: dateStr.optional(),
          to: dateStr.optional(),
          q: z.string().trim().max(200).optional(),
          limit: z.number().int().min(1).max(200).optional(),
          offset: z.number().int().min(0).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const all = await svc.listLeaves({
        employeeId: input?.employeeId,
        status: input?.status,
        type: input?.type,
        scopedBranchId: ctx.scopedBranchId,
      });
      const from = input?.from;
      const to = input?.to;
      const dateFiltered =
        from || to ? all.filter((l) => (!from || l.toDate >= from) && (!to || l.fromDate <= to)) : all;
      const needle = input?.q?.trim().toLocaleLowerCase("ar") ?? "";
      const filtered = needle
        ? dateFiltered.filter((l) =>
            [
              l.employeeName,
              l.leaveType,
              l.reason,
              leaveStatusLabel(l.status),
              l.paid ? "مدفوعة" : "غير مدفوعة",
              l.department,
            ].some((v) => String(v ?? "").toLocaleLowerCase("ar").includes(needle)),
          )
        : dateFiltered;

      const monthPrefix = baghdadCurrentMonth();
      const counts = {
        pending: filtered.filter((l) => l.status === "pending").length,
        approved: filtered.filter((l) => l.status === "approved").length,
        // مقصوصة بحدود الشهر — إجازة عابرة لشهرين تُحتسب بأيامها المتقاطعة فقط لا بطولها كاملاً.
        monthDays: filtered
          .filter((l) => l.status === "approved")
          .reduce(
            (s, l) =>
              s +
              daysInMonth(
                l.fromDate,
                l.toDate,
                monthPrefix,
                (l.workSchedule as HrWorkSchedule | null | undefined) ?? null,
              ),
            0,
          ),
      };

      const limit = input?.limit ?? 25;
      const offset = input?.offset ?? 0;
      return {
        rows: filtered.slice(offset, offset + limit),
        total: filtered.length,
        hasMore: offset + limit < filtered.length,
        counts,
      };
    }),

  balances: hrRead.query(({ ctx }) => svc.balances(ctx.scopedBranchId)),

  /**
   * تقرير أرصدة الإجازات — لكل موظف نشط: المستخدَم والمعلّق ضمن سنةٍ محدَّدة (افتراضياً السنة
   * الحالية كاملةً — لا «اليوم» ولا نطاقاً ضيّقاً) + الرصيد المتبقي الحالي (سنوية/مرضية).
   * مصدره `leaveService.balances/listLeaves` مباشرةً لا `reportsHrService.getLeaveBalances`
   * (خارج ملكية هذه الشريحة، وسطرها الخام مجموعٌ عبر كل الزمن بلا مدى ولا رصيدٍ متبقٍّ) — بقصّ
   * أيام كل طلب بحدود السنة (نفس نمط `daysInMonth` أعلاه، بمدى سنة بدل شهر).
   */
  balanceReport: hrRead
    .input(z.object({ year: z.number().int().min(2000).max(2100).optional() }).optional())
    .query(async ({ input, ctx }) => {
      const year = input?.year ?? baghdadCurrentYear();
      const yearFrom = `${year}-01-01`;
      const yearTo = `${year}-12-31`;
      // الطرفان مُقيَّدان بالفرع معاً — تقييد أحدهما وحده يُنتج صفوفاً بأرصدةٍ بلا أيامها.
      const [emps, leaves] = await Promise.all([
        svc.balances(ctx.scopedBranchId),
        svc.listLeaves({ scopedBranchId: ctx.scopedBranchId }),
      ]);

      const byEmp = new Map<
        number,
        {
          annualUsedDays: number;
          sickUsedDays: number;
          unpaidUsedDays: number;
          otherPaidUsedDays: number;
          pendingDays: number;
        }
      >();
      for (const l of leaves) {
        if (l.status === "rejected") continue;
        const clipFrom = l.fromDate > yearFrom ? l.fromDate : yearFrom;
        const clipTo = l.toDate < yearTo ? l.toDate : yearTo;
        if (clipFrom > clipTo) continue;
        const days = daysInclusive(
          clipFrom,
          clipTo,
          (l.workSchedule as HrWorkSchedule | null | undefined) ?? null,
        );
        const acc = byEmp.get(l.employeeId) ?? {
          annualUsedDays: 0,
          sickUsedDays: 0,
          unpaidUsedDays: 0,
          otherPaidUsedDays: 0,
          pendingDays: 0,
        };
        if (l.status === "approved") {
          if (l.leaveType === "سنوية") acc.annualUsedDays += days;
          else if (l.leaveType === "مرضية") acc.sickUsedDays += days;
          else if (!l.paid) acc.unpaidUsedDays += days;
          else acc.otherPaidUsedDays += days;
        } else {
          acc.pendingDays += days;
        }
        byEmp.set(l.employeeId, acc);
      }

      const rows = emps
        .map((e) => {
          const agg = byEmp.get(e.id) ?? {
            annualUsedDays: 0,
            sickUsedDays: 0,
            unpaidUsedDays: 0,
            otherPaidUsedDays: 0,
            pendingDays: 0,
          };
          const paidBalanceUsedDays = agg.annualUsedDays + agg.sickUsedDays;
          return {
            employeeId: e.id,
            employeeName: e.name,
            department: e.department,
            annualUsedDays: agg.annualUsedDays,
            sickUsedDays: agg.sickUsedDays,
            unpaidUsedDays: agg.unpaidUsedDays,
            otherPaidUsedDays: agg.otherPaidUsedDays,
            usedDays: paidBalanceUsedDays,
            pendingDays: agg.pendingDays,
            annualLeaveBalance: e.annualLeaveBalance,
            sickLeaveBalance: e.sickLeaveBalance,
          };
        })
        .sort((a, b) => b.usedDays - a.usedDays || a.employeeId - b.employeeId);

      return { rows, year };
    }),

  create: hrWrite
    .input(
      z.object({
        employeeId: z.number().int().positive(),
        leaveType: z.enum(LEAVE_TYPE_KEYS),
        fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح"),
        toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح"),
        // يُقبل للتوافق مع العملاء القدامى، لكن لا يُستخدم مصدرًا للحقيقة؛ الخادم يحسب المدى شاملًا للطرفين.
        days: z.number().int().positive("عدد الأيام يجب أن يكون أكبر من صفر").optional(),
        reason: z.string().trim().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const lv = await svc.createLeave(
        { ...input, scopedBranchId: ctx.scopedBranchId } as svc.LeaveInput,
        { userId: ctx.user.id, branchId: Number(ctx.user.branchId ?? 0), role: ctx.user.role, isOwner: ctx.user.isOwner },
      );
      await logAudit(ctx, {
        action: "leave.create",
        entityType: "leaveRequest",
        entityId: lv?.id,
        newValue: { employeeId: lv?.employeeId ?? input.employeeId, leaveType: lv?.leaveType ?? input.leaveType, from: lv?.fromDate ?? input.fromDate, to: lv?.toDate ?? input.toDate, days: lv?.days ?? null },
      });
      return lv;
    }),

  decide: hrWrite
    .input(
      z.object({
        id: z.number().int().positive(),
        decision: z.enum(["approved", "rejected"]),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // البتّ + إشعارُ الموظّف مسارٌ خدميّ واحد يشاركه صندوق القرارات (Codex على #1004).
      const lv = await svc.decideLeaveAndNotify(input.id, input.decision, {
        userId: ctx.user.id,
        scopedBranchId: ctx.scopedBranchId,
        isOwner: ctx.user.isOwner,
        name: ctx.user.name,
      });
      await logAudit(ctx, {
        action: "leave.decide",
        entityType: "leaveRequest",
        entityId: input.id,
        newValue: { decision: input.decision },
      });
      return lv;
    }),

  cancel: hrWrite
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const lv = await svc.cancelOrWithdrawLeave(input.id, {
        userId: ctx.user.id,
        scopedBranchId: ctx.scopedBranchId,
        isOwner: ctx.user.isOwner,
      });
      await logAudit(ctx, {
        action: "leave.cancel",
        entityType: "leaveRequest",
        entityId: input.id,
        newValue: { status: "rejected", restored: true },
      });
      return lv;
    }),

  shorten: hrWrite
    .input(
      z.object({
        id: z.number().int().positive(),
        newToDate: dateStr,
        reason: z.string().trim().max(255).nullish(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const lv = await svc.shortenLeave(input, {
        userId: ctx.user.id,
        scopedBranchId: ctx.scopedBranchId,
        isOwner: ctx.user.isOwner,
      });
      await logAudit(ctx, {
        action: "leave.shorten",
        entityType: "leaveRequest",
        entityId: input.id,
        newValue: {
          newToDate: input.newToDate,
          days: lv?.days ?? null,
          reason: input.reason ?? null,
        },
      });
      return lv;
    }),

  accrueMonth: ownerHrWrite
    .input(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }))
    .mutation(async ({ input, ctx }) => {
      const actor = {
        userId: ctx.user.id,
        role: ctx.user.role,
        branchId: ctx.user.branchId ?? null,
      };
      return leaveAccrualSvc.accrueMonthlyLeave(actor, input);
    }),

  returnEncashmentCash: hrWrite
    .input(
      z.object({
        id: z.number().int().positive(),
        paymentMethod: z.enum(["CASH", "CARD", "TRANSFER", "WALLET"]).optional(),
        cashBucket: z.enum(["TREASURY", "DRAWER"]).nullish(),
        shiftId: z.number().int().positive().nullish(),
        referenceNumber: z.string().trim().max(120).nullish(),
        cardLastFour: z
          .string()
          .trim()
          .regex(/^\d{4}$/, "أدخل آخر 4 أرقام للبطاقة")
          .nullish(),
        reason: z.string().trim().min(3).max(240),
        clientRequestId: z.string().trim().min(8).max(80).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await svc.returnLeaveEncashmentCash(
        {
          userId: ctx.user.id,
          role: ctx.user.role,
          branchId: ctx.user.branchId ?? null,
          isOwner: ctx.user.isOwner === true,
        },
        input,
      );
      if (!res.idempotentReplay) {
        await logAudit(ctx, {
          action: "leave.encashment.returnCash",
          entityType: "leaveEncashment",
          entityId: res.id,
          newValue: {
            restoredDays: res.restoredDays,
            returnReceiptId: res.returnReceiptId,
            reason: input.reason,
          },
        });
      }
      return res;
    }),
});
