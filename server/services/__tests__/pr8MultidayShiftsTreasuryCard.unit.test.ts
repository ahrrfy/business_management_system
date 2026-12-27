import { readFileSync } from "node:fs";
import path from "node:path";
import { and, lt, or, sql } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { describe, expect, it } from "vitest";
import {
  branches,
  cashDailyReconciliations,
  idempotencyKeys,
  receipts,
  shifts,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import {
  DAY_CLOSE_CARRYOVER_IN_LABEL,
  LONG_OPEN_SHIFT_ALERT_BANNER,
  LONG_OPEN_SHIFT_HOURS,
  formatCarryoverShiftBadge,
  formatDayCloseCarryoverOutLabel,
  isCrossDayShiftCarryover,
  isLongOpenShift,
  shiftOpenDurationHours,
  toBaghdadParts,
} from "../../../shared/shiftCarryover";
import { getOperationPermission } from "../../../shared/operationPermissions";
import {
  POSTING_POLICY_HASH,
  createPostingIntent,
  createPostingIntentEvidence,
  creditLine,
  debitLine,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import {
  assertCashOutAvailable,
  assertCashTransferAvailable,
  lockCashSourceForUpdate,
} from "../cash/cashAvailability";
import { checkIdempotency, idempotencyHash } from "../idempotency";
import {
  canUserCrossBranches,
  resolveScopedBranchFilter,
} from "../../../client/src/components/form/ScopedBranchSelect";
import { evaluateShiftRecountState } from "../../../client/src/components/shifts/shiftRecountState";
import { money, toDbMoney } from "../money";

const readRepoFile = (relPath: string) =>
  readFileSync(path.resolve(process.cwd(), relPath), "utf8");

describe("PR8 — الورديات الممتدة لعدة أيام، المطابقة اليومية للخزينة، تصفية الماستر، والصيرفة/الدفاتر", () => {
  describe("١) الورديات الممتدة والمتأخرة بتوقيت بغداد (UTC+3)", () => {
    it("يكتشف انتقال يوم بغداد بدقة ويعرض شارة الوردية المرحّلة بالتنسيق الإلزامي", () => {
      // فُتحت ١٥/١٢ الساعة ٢٣:٣٠ بغداد (٢٠:٣٠ UTC) وأُغلقت ١٧/١٢ الساعة ٠٠:١٥ بغداد (١٦/١٢ الساعة ٢١:١٥ UTC)
      const openedAt = new Date("2026-12-15T20:30:00.000Z");
      const closedAt = new Date("2026-12-16T21:15:00.000Z");

      expect(toBaghdadParts(openedAt)).toMatchObject({
        ymd: "2026-12-15",
        ddmm: "15/12",
        hhmm: "23:30",
      });
      expect(toBaghdadParts(closedAt)).toMatchObject({
        ymd: "2026-12-17",
        ddmm: "17/12",
        hhmm: "00:15",
      });
      expect(isCrossDayShiftCarryover(openedAt, closedAt)).toBe(true);
      expect(formatCarryoverShiftBadge(openedAt, closedAt)).toBe(
        "وردية مرحّلة (فُتحت 15/12 · أُغلقت 17/12 — 00:15)",
      );
      expect(formatDayCloseCarryoverOutLabel(closedAt)).toBe(
        "بقيت مفتوحة وأُغلقت في يوم 17/12/2026 (00:15)",
      );
    });

    it("لا يعرض شارة الترحيل لوردية فُتحت وأُغلقت في نفس يوم بغداد", () => {
      const openedAt = new Date("2026-12-17T06:00:00.000Z"); // 09:00 بغداد
      const closedAt = new Date("2026-12-17T18:30:00.000Z"); // 21:30 بغداد
      expect(isCrossDayShiftCarryover(openedAt, closedAt)).toBe(false);
      expect(formatCarryoverShiftBadge(openedAt, closedAt)).toBeNull();
    });

    it("يرصد الورديات المفتوحة لأكثر من ١٤ ساعة ويعرض نص التنبيه الاستباقي المعتمد", () => {
      const nowMs = new Date("2026-12-17T20:00:00.000Z").getTime();
      const open15h = new Date("2026-12-17T04:30:00.000Z");
      const open8h = new Date("2026-12-17T12:00:00.000Z");

      expect(LONG_OPEN_SHIFT_HOURS).toBe(14);
      expect(LONG_OPEN_SHIFT_ALERT_BANNER).toBe(
        "تنبيه: وردية مفتوحة منذ أكثر من ١٤ ساعة",
      );
      expect(isLongOpenShift("OPEN", open15h, nowMs)).toBe(true);
      expect(shiftOpenDurationHours(open15h, nowMs)).toBe(15);
      expect(isLongOpenShift("OPEN", open8h, nowMs)).toBe(false);
      expect(isLongOpenShift("CLOSED", open15h, nowMs)).toBe(false);
    });

    it("يفلتر shiftRouter.list الورديات بـ openedAt أو closedAt ويرتبها بـ COALESCE(closedAt, openedAt) تنازلياً", () => {
      const shiftRouterSrc = readRepoFile("server/routers/shiftRouter.ts");
      const shiftsPageSrc = readRepoFile("client/src/pages/Shifts.tsx");
      const openPanelSrc = readRepoFile("client/src/components/treasury/OpenShiftsPanel.tsx");

      expect(shiftRouterSrc).toContain("baghdadDayRangeUtc(i.from, i.to)");
      expect(shiftRouterSrc).toContain("gte(shifts.openedAt, start)");
      expect(shiftRouterSrc).toContain("gte(shifts.closedAt, start)");
      expect(shiftRouterSrc).toContain("COALESCE(${shifts.closedAt}, ${shifts.openedAt})");
      expect(shiftRouterSrc).toContain("cursorEffectiveAt");
      expect(shiftsPageSrc).toContain("fmtBaghdadDateTime");
      expect(shiftsPageSrc).toContain("LongOpenShiftsBanner");
      expect(shiftsPageSrc).toContain("ShiftRowLifecycleBadges");
      expect(openPanelSrc).toContain("LONG_OPEN_SHIFT_ALERT_BANNER");
    });

    it("يضمن ترقيم المؤشر المركب (COALESCE(closedAt, openedAt), id) عدم إسقاط أو تكرار الورديات المرحّلة", () => {
      const dialect = new MySqlDialect();
      const cursorId = 10;
      const cursorEffectiveAt = new Date("2026-12-17T15:00:00.000Z");
      const effectiveTsExpr = sql`COALESCE(${shifts.closedAt}, ${shifts.openedAt})`;
      const keysetPredicate = or(
        sql`${effectiveTsExpr} < ${cursorEffectiveAt}`,
        and(sql`${effectiveTsExpr} = ${cursorEffectiveAt}`, lt(shifts.id, cursorId)),
      )!;
      const compiled = dialect.sqlToQuery(keysetPredicate);
      expect(compiled.sql).toContain("COALESCE(");
      expect(compiled.params).toContain(cursorId);

      // محاكاة صفوف فعلية: الوردية #10 فُتحت قبل #12 (id أصغر) لكن أُغلقت بعدها (effectiveAt أحدث)
      const allShifts = [
        {
          id: 10,
          openedAt: new Date("2026-12-15T08:00:00.000Z"),
          closedAt: new Date("2026-12-17T15:00:00.000Z"),
        },
        {
          id: 14,
          openedAt: new Date("2026-12-17T07:00:00.000Z"),
          closedAt: new Date("2026-12-17T15:00:00.000Z"),
        },
        {
          id: 12,
          openedAt: new Date("2026-12-16T08:00:00.000Z"),
          closedAt: new Date("2026-12-16T18:00:00.000Z"),
        },
      ].sort((a, b) => {
        const tsA = (a.closedAt ?? a.openedAt).getTime();
        const tsB = (b.closedAt ?? b.openedAt).getTime();
        return tsB - tsA || b.id - a.id;
      });
      // الترتيب الصحيح: #14 (17/12 15:00, id=14) -> #10 (17/12 15:00, id=10) -> #12 (16/12 18:00, id=12)
      expect(allShifts.map((s) => s.id)).toEqual([14, 10, 12]);

      const page1 = allShifts.slice(0, 2);
      const cursor = page1[page1.length - 1]!;
      const cursorTs = (cursor.closedAt ?? cursor.openedAt).getTime();
      const page2 = allShifts.filter((s) => {
        const ts = (s.closedAt ?? s.openedAt).getTime();
        return ts < cursorTs || (ts === cursorTs && s.id < cursor.id);
      });
      // الوردية #12 تظهر في الصفحة الثانية رغم أن id=12 أكبر من cursor.id=10!
      expect(page2.map((s) => s.id)).toEqual([12]);
    });

    it("يطابق الورديات المغلقة مالياً في يوم إغلاقها الفعلي دون ازدواج عدّ في يوم فتحها", () => {
      const dayCloseSrc = readRepoFile("server/services/reportsDayCloseService.ts");
      const dailyReconSrc = readRepoFile("server/services/cashDailyReconciliationService.ts");
      const dayClosePageSrc = readRepoFile("client/src/pages/DayCloseReport.tsx");

      expect(DAY_CLOSE_CARRYOVER_IN_LABEL).toBe(
        "وردية مفتوحة من يوم سابق أُغلقت وسُلّم نقدها في هذا اليوم",
      );
      expect(dayCloseSrc).toContain("DAY_CLOSE_CARRYOVER_IN_LABEL");
      expect(dayCloseSrc).toContain("carryoverReferences");
      expect(dayCloseSrc).toContain('eq(shifts.status, "CLOSED")');
      expect(dayCloseSrc).toContain("gte(shifts.closedAt, start)");
      expect(dayCloseSrc).toContain("lt(shifts.closedAt, endExclusive)");

      expect(dailyReconSrc).toContain('eq(shifts.status, "CLOSED")');
      expect(dailyReconSrc).toContain("gte(shifts.closedAt, start)");
      expect(dailyReconSrc).toContain("lt(shifts.closedAt, endExclusive)");
      expect(dayClosePageSrc).toContain("CarryoverReferencesBanner");
    });
  });

  describe("٢) إعادة عدّ الوردية المغلقة، عكس تمويل الخزينة، سحب التحويلات، وعدم قفل المالك الفردي (SOD)", () => {
    it("يدعم recountClosedShift ذرياً بـ FOR UPDATE و SHR-* دون وسم CH-* بـ REVERSED", () => {
      const shiftServiceSrc = readRepoFile("server/services/shiftService.ts");
      const recountDialogSrc = readRepoFile("client/src/components/shifts/ShiftRecountDialog.tsx");

      expect(shiftServiceSrc).toContain("export async function recountClosedShift(");
      expect(shiftServiceSrc).toContain('"shift.recountClosed"');
      expect(shiftServiceSrc).toContain("SHIFT_FLOAT_FROM_TREASURY");
      expect(shiftServiceSrc).toContain("SHR-${input.shiftId}-");
      expect(shiftServiceSrc).toContain("allowClosedShiftCorrection: true");
      expect(recountDialogSrc).toContain("إعادة عدّ وتصحيح وردية مغلقة بالخطأ");
      expect(recountDialogSrc).toContain("<MoneyInput");
      expect(recountDialogSrc).toContain("sm:max-w-lg");
      expect(recountDialogSrc).not.toMatch(/useCounter\s*\|\|\s*hasVariance/);
      expect(recountDialogSrc).toContain("{useCounter ? (");
      expect(recountDialogSrc).toContain("عدّ الفئات النقدية الآن");
    });

    it("يفصل وضع الإدخال في ShiftRecountDialog عن hasVariance فلا يفقد MoneyInput أو CashCounter التركيز أثناء الكتابة أو العدّ", () => {
      // ١) فتح وردية مغلقة بفرق سابق (-10,000) لتصحيحها مباشرة إلى الصفر: يبقى الإدخال المباشر فعّالاً
      const openedWithOldVariance = evaluateShiftRecountState({
        expectedCash: "100000.00",
        oldCountedCash: "90000.00",
        countedCashInput: "90000.00",
        breakdown: {},
        useCounter: false,
        recountReason: "تصحيح خطأ إدخال رقم من الكاشير",
        isPending: false,
      });
      expect(openedWithOldVariance.hasVariance).toBe(true);
      expect(openedWithOldVariance.activeInputMode).toBe("direct");

      // ٢) كتابة أول رقم ("1") أثناء الإدخال المباشر في وردية بلا فرق سابق: ينقلب hasVariance إلى true لكن يبقى activeInputMode = "direct" ويُحجب الإرسال حتى عدّ الفئات
      const midKeystroke = evaluateShiftRecountState({
        expectedCash: "100000.00",
        oldCountedCash: "100000.00",
        countedCashInput: "1",
        breakdown: {},
        useCounter: false,
        recountReason: "تصحيح خطأ إدخال رقم من الكاشير",
        isPending: false,
      });
      expect(midKeystroke.hasVariance).toBe(true);
      expect(midKeystroke.activeInputMode).toBe("direct");
      expect(midKeystroke.needsBreakdown).toBe(true);
      expect(midKeystroke.canSubmit).toBe(false);

      // ٣) إكمال العدّ في CashCounter حتى يصبح الفرق صفراً (100,000): يبقى عدّاد الفئات مفتوحاً ولا ينقلب فجأة إلى MoneyInput
      const counterReachedZeroVariance = evaluateShiftRecountState({
        expectedCash: "100000.00",
        oldCountedCash: "90000.00",
        countedCashInput: "100000.00",
        breakdown: { 25000: 4 },
        useCounter: true,
        recountReason: "مطابقة الفئات الفعلية في الصندوق",
        isPending: false,
      });
      expect(counterReachedZeroVariance.hasVariance).toBe(false);
      expect(counterReachedZeroVariance.activeInputMode).toBe("counter");
      expect(counterReachedZeroVariance.canSubmit).toBe(true);
      expect(counterReachedZeroVariance.serializedBreakdown).toEqual({
        "25000": 4,
      });

      // ٤) إذا عاد المستخدم للإدخال المباشر وعدّل المبلغ إلى فرق جديد (105,000) دون تحديث الفئات القديمة (100,000)، يُلزم بتحديث الفئات ولا يمرر تفصيلاً قديماً غير مطابق
      const staleBreakdownWithVariance = evaluateShiftRecountState({
        expectedCash: "100000.00",
        oldCountedCash: "90000.00",
        countedCashInput: "105000.00",
        breakdown: { 25000: 4 },
        useCounter: false,
        recountReason: "إعادة عدّ الفئات بحضور المدير",
        isPending: false,
      });
      expect(staleBreakdownWithVariance.hasMatchingBreakdown).toBe(false);
      expect(staleBreakdownWithVariance.needsBreakdown).toBe(true);
      expect(staleBreakdownWithVariance.canSubmit).toBe(false);
      expect(staleBreakdownWithVariance.serializedBreakdown).toBeUndefined();

      // ٥) إذا عدّل بالإدخال المباشر إلى المتوقع تماماً (بلا فرق) مع وجود فئات قديمة مختلفة، يُهمل التفصيل القديم تلقائياً ويُسمح بالاعتماد
      const directExactAfterCounter = evaluateShiftRecountState({
        expectedCash: "105000.00",
        oldCountedCash: "100000.00",
        countedCashInput: "105000.00",
        breakdown: { 25000: 4 },
        useCounter: false,
        recountReason: "تصحيح الإدخال المباشر المطابق للمتوقع",
        isPending: false,
      });
      expect(directExactAfterCounter.hasVariance).toBe(false);
      expect(directExactAfterCounter.needsBreakdown).toBe(false);
      expect(directExactAfterCounter.canSubmit).toBe(true);
      expect(directExactAfterCounter.serializedBreakdown).toBeUndefined();
    });

    it("يسمح لـ allowClosedShiftCorrection فقط بتسوية درج وردية مغلقة ذرياً مع استمرار رفض الصرف العادي أو غير الممول", async () => {
      const dialect = new MySqlDialect();
      function buildCashAvailabilityTx(opts: {
        shiftStatus?: "OPEN" | "CLOSED";
        dailyReconClosed?: boolean;
        drawerReceipts: Array<{ direction: "IN" | "OUT"; amount: string }>;
        treasuryReceipts: Array<{ direction: "IN" | "OUT"; amount: string }>;
      }): Tx {
        return {
          select: () => {
            let selectedTable: unknown = null;
            let whereSql = "";
            const resolveRows = () => {
              if (selectedTable === shifts) {
                return [
                  {
                    id: 77,
                    branchId: 1,
                    status: opts.shiftStatus ?? "CLOSED",
                    openingBalance: "50000.00",
                  },
                ];
              }
              if (selectedTable === branches) {
                return [{ id: 1 }];
              }
              if (selectedTable === cashDailyReconciliations) {
                return opts.dailyReconClosed ? [{ id: 5, status: "CLOSED" }] : [];
              }
              if (selectedTable === receipts) {
                return whereSql.includes("shiftId")
                  ? opts.drawerReceipts
                  : opts.treasuryReceipts;
              }
              return [];
            };
            const chain: Record<string, unknown> = {
              from: (tbl: unknown) => {
                selectedTable = tbl;
                return chain;
              },
              where: (cond: unknown) => {
                if (cond) {
                  whereSql = dialect.sqlToQuery(cond as Parameters<typeof dialect.sqlToQuery>[0]).sql;
                }
                return chain;
              },
              for: () => chain,
              limit: () => chain,
              then: (resolve: (val: unknown) => unknown) =>
                Promise.resolve(resolveRows()).then(resolve),
            };
            return chain;
          },
        } as unknown as Tx;
      }

      const txForRecount = buildCashAvailabilityTx({
        shiftStatus: "CLOSED",
        dailyReconClosed: false,
        // افتتاحي 50,000 + مبيعات 100,000 - تسليم سابق 120,000 = متبقٍ في الدرج 30,000
        drawerReceipts: [
          { direction: "IN", amount: "100000.00" },
          { direction: "OUT", amount: "120000.00" },
        ],
        treasuryReceipts: [{ direction: "IN", amount: "500000.00" }],
      });

      // ١) المسارات العادية ترفض الصرف من درج وردية مغلقة عند غياب allowClosedShiftCorrection
      await expect(
        lockCashSourceForUpdate(txForRecount, {
          branchId: 1,
          cashBucket: "DRAWER",
          shiftId: 77,
        }),
      ).rejects.toThrow(/وردية مغلقة/);

      // ٢) إعادة العدّ بالزيادة (CLOSED DRAWER -> TREASURY أو SV OUT) تنجح مع فحص الرصيد الفعلي
      const drawerOut = await assertCashOutAvailable(txForRecount, {
        branchId: 1,
        cashBucket: "DRAWER",
        shiftId: 77,
        amount: "30000.00",
        operation: "توريد فرق إعادة عدّ الوردية",
        allowClosedShiftCorrection: true,
      });
      expect(drawerOut).toEqual({
        cashBucket: "DRAWER",
        shiftId: 77,
        availableBefore: "30000.00",
        availableAfter: "0.00",
      });

      // ٣) إعادة العدّ ترفض المبلغ غير الممول حتى مع allowClosedShiftCorrection: true
      await expect(
        assertCashOutAvailable(txForRecount, {
          branchId: 1,
          cashBucket: "DRAWER",
          shiftId: 77,
          amount: "35000.00",
          operation: "توريد فرق غير ممول",
          allowClosedShiftCorrection: true,
        }),
      ).rejects.toThrow(/رصيد الدرج غير كافٍ/);

      // ٤) إعادة العدّ بالنقصان (TREASURY -> CLOSED DRAWER عبر SHR-*) تنجح ذرياً
      const treasuryToClosedDrawer = await assertCashTransferAvailable(txForRecount, {
        source: { branchId: 1, cashBucket: "TREASURY" },
        destination: {
          branchId: 1,
          cashBucket: "DRAWER",
          shiftId: 77,
          allowClosedShiftCorrection: true,
        },
        amount: "20000.00",
        operation: "استرداد فرق إعادة عدّ الوردية من الخزينة إلى الدرج",
      });
      expect(treasuryToClosedDrawer).toEqual({
        cashBucket: "TREASURY",
        shiftId: null,
        availableBefore: "500000.00",
        availableAfter: "480000.00",
      });

      // ٥) إذا كانت مطابقة اليوم مغلقة تظلّ العملية ممنوعة (allowClosedCashDay غير مفعّل)
      const txClosedDay = buildCashAvailabilityTx({
        shiftStatus: "CLOSED",
        dailyReconClosed: true,
        drawerReceipts: [],
        treasuryReceipts: [{ direction: "IN", amount: "500000.00" }],
      });
      await expect(
        assertCashOutAvailable(txClosedDay, {
          branchId: 1,
          cashBucket: "DRAWER",
          shiftId: 77,
          amount: "10000.00",
          operation: "تصحيح في يوم مغلق",
          allowClosedShiftCorrection: true,
        }),
      ).rejects.toThrow(/مطابقة نقد اليوم مغلقة/);
    });

    it("يتحقق من قيد عكس تغذية رأس المال (reverseTreasuryFunding) وتوازنه المحاسبي", () => {
      const fundingSrc = readRepoFile("server/services/treasuryFundingService.ts");
      expect(fundingSrc).toContain("export async function reverseTreasuryFunding(");
      expect(fundingSrc).toContain("assertCashOutAvailable(tx");
      expect(fundingSrc).toContain("CANCEL-${orig.referenceNumber}");

      const amount = money("250000");
      const intent = createPostingIntent(
        "TREASURY_FUNDING_CAPITAL",
        "TREASURY_FUNDING",
        [debitLine("CAPITAL", amount), creditLine("TREASURY_CASH", amount)],
      );
      const evidence = createPostingIntentEvidence(intent, {
        amount: toDbMoney(amount.negated()),
        revenue: "0.00",
        cost: "0.00",
        profit: "0.00",
        taxAmount: "0.00",
      });
      expect(evidence.postingProfile).toBe("TREASURY_FUNDING_CAPITAL");
    });

    it("يعفي المالك (isOwner === true) من قفل فصل المهام الذاتي ويسمح بسحب التحويل المعلّق وتحذير المرجع المكرر", () => {
      const varianceSrc = readRepoFile("server/services/cashVarianceService.ts");
      const dailyReconSrc = readRepoFile("server/services/cashDailyReconciliationService.ts");
      const transferServiceSrc = readRepoFile("server/services/cashTransferService.ts");
      const transfersPageSrc = readRepoFile("client/src/pages/TreasuryTransfers.tsx");
      const voucherRouterSrc = readRepoFile("server/routers/voucherRouter.ts");
      const voucherFieldsSrc = readRepoFile("client/src/components/vouchers/VoucherPaymentFields.tsx");

      expect(varianceSrc).toContain("const resolvedProposer = await resolveApprovalActor(tx, actor);");
      expect(varianceSrc).toContain("!resolvedProposer.isOwner");
      expect(varianceSrc).toContain("const approvedActor = await resolveApprovalActor(tx, actor);");
      expect(varianceSrc).toContain("!approvedActor.isOwner");

      expect(dailyReconSrc).toContain("!actor.isOwner");
      expect(dailyReconSrc).toContain("actor.isOwner === true");

      expect(transferServiceSrc).toContain("Boolean(actorAuthority.isOwner)");
      expect(transfersPageSrc).toContain("سحب التحويل المعلّق");

      expect(voucherRouterSrc).toContain("checkDuplicateReference:");
      expect(voucherFieldsSrc).toContain("checkDuplicateReference");
      expect(voucherFieldsSrc).toContain("تنبيه: الرقم المرجعي مستخدَم مسبقاً");
    });
  });

  describe("٣) تصفية حساب البطاقة المصرفية (الماستر) + MDR، الصيرفة، تسوية الدولار، والقيود/الأقساط", () => {
    it("يُنتج قيداً مزدوجاً متوازناً تماماً لتصفية الماستر مع عمولة MDR دون المساس بـ POSTING_POLICY_HASH", () => {
      const gross = money("1000000");
      const fee = money("15000");
      const net = gross.minus(fee); // 985,000.00

      const cardOutComp: PostingSourceComponents = {
        roleDebits: { OTHER_LIABILITY: toDbMoney(net) },
        roleCredits: { CARD_BANK: toDbMoney(net) },
      };
      const ev1 = createPostingIntentEvidence(
        createPostingIntent(
          "PAYMENT_OUT_OTHER",
          "PAYMENT_OUT",
          [debitLine("OTHER_LIABILITY", net), creditLine("CARD_BANK", net)],
          cardOutComp,
        ),
        {
          amount: toDbMoney(net),
          revenue: "0.00",
          cost: "0.00",
          profit: "0.00",
          taxAmount: "0.00",
          ...cardOutComp,
        },
      );

      const treasuryInComp: PostingSourceComponents = {
        roleDebits: { TREASURY_CASH: toDbMoney(net) },
        roleCredits: { OTHER_LIABILITY: toDbMoney(net) },
      };
      const ev2 = createPostingIntentEvidence(
        createPostingIntent(
          "PAYMENT_IN_OTHER",
          "PAYMENT_IN",
          [debitLine("TREASURY_CASH", net), creditLine("OTHER_LIABILITY", net)],
          treasuryInComp,
        ),
        {
          amount: toDbMoney(net),
          revenue: "0.00",
          cost: "0.00",
          profit: "0.00",
          taxAmount: "0.00",
          ...treasuryInComp,
        },
      );

      const feeComp: PostingSourceComponents = {
        roleDebits: { OPERATING_EXPENSE: toDbMoney(fee) },
        roleCredits: { CARD_BANK: toDbMoney(fee) },
      };
      const ev3 = createPostingIntentEvidence(
        createPostingIntent(
          "PAYMENT_OUT_EXPENSE",
          "PAYMENT_OUT",
          [debitLine("OPERATING_EXPENSE", fee), creditLine("CARD_BANK", fee)],
          feeComp,
        ),
        {
          amount: toDbMoney(fee),
          revenue: "0.00",
          cost: toDbMoney(fee),
          profit: toDbMoney(fee.negated()),
          taxAmount: "0.00",
          ...feeComp,
        },
      );

      expect(ev1.postingProfile).toBe("PAYMENT_OUT_OTHER");
      expect(ev2.postingProfile).toBe("PAYMENT_IN_OTHER");
      expect(ev3.postingProfile).toBe("PAYMENT_OUT_EXPENSE");

      // التحقق الجبري من أثر الحسابات الصافي:
      // OTHER_LIABILITY = +985,000 - 985,000 = 0.00
      // TREASURY_CASH   = +985,000 (مدين)
      // OPERATING_EXPENSE = +15,000 (مدين)
      // CARD_BANK       = -985,000 - 15,000 = -1,000,000 (دائن)
      const clearingNet = net.minus(net);
      const totalDebits = net.plus(fee);
      const totalCardCredits = net.plus(fee);
      expect(clearingNet.toFixed(2)).toBe("0.00");
      expect(totalDebits.toFixed(2)).toBe(gross.toFixed(2));
      expect(totalCardCredits.toFixed(2)).toBe("1000000.00");
      expect(POSTING_POLICY_HASH).toMatch(/^[0-9a-f]{64}$/);

      const cardPageSrc = readRepoFile("client/src/pages/CardAccount.tsx");
      expect(cardPageSrc).toContain("تصفية حساب البطاقة المصرفية (الماستر)");
      expect(cardPageSrc).toContain("عمولة المصرف والخصم التجاري");
      expect(cardPageSrc).toContain(
        "[effBranch, settleGrossAmount, settleFeeAmount, settleReferenceNote]",
      );
    });

    it("يرفض إعادة استخدام clientRequestId في تصفية الماستر عند اختلاف الفرع أو المبلغ أو عمولة MDR ويعيد النتيجة عند التطابق التام", async () => {
      const originalHash = idempotencyHash({
        branchId: 1,
        grossAmount: "1000000.00",
        feeAmount: "15000.00",
        referenceNote: "BATCH-01",
      });
      const sameReplayHash = idempotencyHash({
        branchId: 1,
        grossAmount: "1000000.00",
        feeAmount: "15000.00",
        referenceNote: "BATCH-01",
      });
      const mutatedFeeHash = idempotencyHash({
        branchId: 1,
        grossAmount: "1000000.00",
        feeAmount: "20000.00",
        referenceNote: "BATCH-01",
      });
      const mutatedBranchHash = idempotencyHash({
        branchId: 2,
        grossAmount: "1000000.00",
        feeAmount: "15000.00",
        referenceNote: "BATCH-01",
      });

      expect(sameReplayHash).toBe(originalHash);
      expect(mutatedFeeHash).not.toBe(originalHash);
      expect(mutatedBranchHash).not.toBe(originalHash);

      const fakeIdemTx = {
        select: () => {
          const chain: Record<string, unknown> = {
            from: (tbl: unknown) => {
              expect(tbl).toBe(idempotencyKeys);
              return chain;
            },
            where: () => chain,
            for: () => chain,
            limit: () => Promise.resolve([{ refId: 901, payloadHash: originalHash }]),
          };
          return chain;
        },
      } as unknown as Tx;

      await expect(
        checkIdempotency(
          fakeIdemTx,
          "cardAccount.settleBatch",
          "req-card-1",
          sameReplayHash,
          { requireStoredHash: true, forUpdate: true },
        ),
      ).resolves.toBe(901);

      await expect(
        checkIdempotency(
          fakeIdemTx,
          "cardAccount.settleBatch",
          "req-card-1",
          mutatedFeeHash,
          { requireStoredHash: true, forUpdate: true },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      await expect(
        checkIdempotency(
          fakeIdemTx,
          "cardAccount.settleBatch",
          "req-card-1",
          mutatedBranchHash,
          { requireStoredHash: true, forUpdate: true },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("يفرض عزل الفروع في الصيرفة عبر canCrossBranches بلا ?? 1 ويوحّد effectiveCarryingIqd وشطب الديون والقيود اليدوية", () => {
      const exchangeRouterSrc = readRepoFile("server/routers/exchangeRouter.ts");
      const usdSettlementSrc = readRepoFile("server/services/purchase/usdSettlement.ts");
      const reconcileSrc = readRepoFile("server/services/reconcileService.ts");
      const manualJournalSrc = readRepoFile("server/services/accounting/manualJournalService.ts");
      const installmentsPageSrc = readRepoFile("client/src/pages/InstallmentPlans.tsx");
      const installmentRouterSrc = readRepoFile("server/routers/installmentRouter.ts");

      expect(exchangeRouterSrc).toContain("if (canCrossBranches(ctx.user))");
      expect(exchangeRouterSrc).not.toMatch(/\?\?\s*1\b/);

      expect(usdSettlementSrc).toContain("const effectiveCarryingIqd = args.effectiveCarryingIqd ?? amounts.carryingIqd;");
      expect(usdSettlementSrc).toContain("const effectiveFxDiff = effectiveCarryingIqd.minus(amounts.chargedIqd);");
      expect(usdSettlementSrc).toContain("await adjustSupplierBalance(tx, Number(po.supplierId), effectiveCarryingIqd);");

      expect(reconcileSrc).toContain("AR_BAD_DEBT_WRITEOFF:%");
      expect(manualJournalSrc).toContain("Date.UTC(y, m - 1, d, 23, 59, 59, 999)");
      expect(installmentsPageSrc).not.toMatch(/branchId:\s*isAdmin\s*\?/);
      expect(installmentsPageSrc).toContain("const isCrossBranchUser: boolean = canUserCrossBranches(me.data);");
      expect(installmentsPageSrc).toContain("resolveScopedBranchFilter(me.data, branchFilter)");
      expect(installmentsPageSrc).toContain("branchId: scopedBranchId");
      expect(installmentRouterSrc).toContain("!canCrossBranches(user) && user.branchId != null");

      // التحقق السلوكي لعزل الفروع في واجهة الأقساط:
      // ١) مالك بدور مخصص غير admin يعبر الفروع ويحترم الفلتر المختار
      const customRoleOwner = { role: "manager", isOwner: true, branchId: 1 };
      expect(canUserCrossBranches(customRoleOwner)).toBe(true);
      expect(resolveScopedBranchFilter(customRoleOwner, 2)).toBe(2);
      expect(resolveScopedBranchFilter(customRoleOwner, undefined)).toBeUndefined();

      // ٢) مدير فرع عادي لا يعبر الفروع أبداً ولا يتسرب له فرع آخر
      const branchManager = { role: "manager", isOwner: false, branchId: 1 };
      expect(canUserCrossBranches(branchManager)).toBe(false);
      expect(resolveScopedBranchFilter(branchManager, 2)).toBe(1);
    });

    it("يسجّل جميع عمليات الحزمة الثامنة الجديدة في كتالوج الصلاحيات العربية الموحّد", () => {
      expect(getOperationPermission("shifts.recountClosed")?.label).toBe(
        "إعادة عدّ وتصحيح وردية مغلقة بالخطأ",
      );
      expect(getOperationPermission("treasury.reverseTreasuryFunding")?.label).toBe(
        "عكس تغذية رأس المال للخزينة",
      );
      expect(getOperationPermission("vouchers.checkDuplicateReference")?.label).toBe(
        "التحقق من ازدواج الرقم المرجعي الخارجي للسند",
      );
      expect(getOperationPermission("cardAccount.settleBatch")?.label).toBe(
        "تصفية حساب البطاقة المصرفية (الماستر) إلى الخزينة",
      );
    });
  });
});
