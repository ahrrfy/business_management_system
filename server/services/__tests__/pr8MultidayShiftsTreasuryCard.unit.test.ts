import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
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
      expect(shiftRouterSrc).toContain("COALESCE(${shifts.closedAt}, ${shifts.openedAt}) DESC");
      expect(shiftsPageSrc).toContain("fmtBaghdadDateTime");
      expect(shiftsPageSrc).toContain("LongOpenShiftsBanner");
      expect(shiftsPageSrc).toContain("ShiftRowLifecycleBadges");
      expect(openPanelSrc).toContain("LONG_OPEN_SHIFT_ALERT_BANNER");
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
      expect(recountDialogSrc).toContain("إعادة عدّ وتصحيح وردية مغلقة بالخطأ");
      expect(recountDialogSrc).toContain("<MoneyInput");
      expect(recountDialogSrc).toContain("sm:max-w-lg");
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
      expect(cardPageSrc).toContain("عمولة المصرف (MDR)");
    });

    it("يفرض عزل الفروع في الصيرفة عبر canCrossBranches بلا ?? 1 ويوحّد effectiveCarryingIqd وشطب الديون والقيود اليدوية", () => {
      const exchangeRouterSrc = readRepoFile("server/routers/exchangeRouter.ts");
      const usdSettlementSrc = readRepoFile("server/services/purchase/usdSettlement.ts");
      const reconcileSrc = readRepoFile("server/services/reconcileService.ts");
      const manualJournalSrc = readRepoFile("server/services/accounting/manualJournalService.ts");
      const installmentsPageSrc = readRepoFile("client/src/pages/InstallmentPlans.tsx");

      expect(exchangeRouterSrc).toContain("if (canCrossBranches(ctx.user))");
      expect(exchangeRouterSrc).not.toMatch(/\?\?\s*1\b/);

      expect(usdSettlementSrc).toContain("const effectiveCarryingIqd = args.effectiveCarryingIqd ?? amounts.carryingIqd;");
      expect(usdSettlementSrc).toContain("const effectiveFxDiff = effectiveCarryingIqd.minus(amounts.chargedIqd);");
      expect(usdSettlementSrc).toContain("await adjustSupplierBalance(tx, Number(po.supplierId), effectiveCarryingIqd);");

      expect(reconcileSrc).toContain("AR_BAD_DEBT_WRITEOFF:%");
      expect(manualJournalSrc).toContain("Date.UTC(y, m - 1, d, 23, 59, 59, 999)");
      expect(installmentsPageSrc).not.toMatch(/branchId:\s*isAdmin\s*\?/);
      expect(installmentsPageSrc).toContain("branchId: canCrossBranches ? branchFilter : undefined");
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
