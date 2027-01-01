import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { DECISION_REGISTRY } from "../../../shared/decisionRegistry";
import { getDb, getPool } from "../../db";
import { baghdadToday } from "../businessDay";
import { withTx } from "../tx";
import { cancelAdvance } from "../advances";
import { recomputeMonthRates, recordAttendance } from "../attendanceService";
import { listSelfApprovalRecords } from "../audit/selfApprovalReport";
import {
  assignPlan,
  createPlan,
  endAssignment,
  setPlanActive,
  updatePlan,
} from "../commissions/plans";
import { saveTargets } from "../commissions/targets";
import {
  approveEmployeeContract,
  createEmployeeContract,
  renewEmployeeContract,
  terminateEmployeeContract,
} from "../employeeContractService";
import {
  assignEmployeeCustody,
  returnEmployeeCustody,
} from "../employeeCustodyService";
import {
  cancelEmployeeLoanRequest,
  disburseEmployeeLoan,
  requestEmployeeLoan,
  reviewEmployeeLoanRequest,
} from "../employeeLoanService";
import {
  approveEmployeePenalty,
  cancelEmployeePenalty,
  createEmployeePenalty,
} from "../employeePenaltyService";
import { setEmploymentStatus, updateEmployee } from "../employeeService";
import { getEmployeeClearance } from "../hr/offboarding";
import { cancelLeave, createLeave, decideLeave } from "../leaveService";
import { postEntry } from "../ledgerService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { money } from "../money";
import {
  approvePromotion,
  completeTermination,
  createPromotion,
  createTermination,
  listTerminations,
} from "../promotionService";
import { rejectVoucher } from "../voucher/approval";
import { cancelVoucher } from "../voucher/cancel";
import { truncateTables } from "./__testUtils__";

function db() {
  const conn = getDb();
  if (!conn) throw new Error("DATABASE_URL not set for tests");
  return conn;
}

const OWNER = { userId: 1, branchId: 1, role: "admin", isOwner: true } as const;
const ADMIN_NON_OWNER = {
  userId: 2,
  branchId: 1,
  role: "admin",
  isOwner: false,
} as const;
const MANAGER_B1 = {
  userId: 3,
  branchId: 1,
  role: "manager",
  isOwner: false,
} as const;
const MANAGER_B1_PEER = {
  userId: 4,
  branchId: 1,
  role: "manager",
  isOwner: false,
} as const;
const STAFF_B1 = {
  userId: 5,
  branchId: 1,
  role: "sales_rep",
  isOwner: false,
} as const;
const STAFF_B2 = {
  userId: 6,
  branchId: 2,
  role: "sales_rep",
  isOwner: false,
} as const;

const CURRENT_PERIOD = baghdadToday().slice(0, 7);
const [TEST_YEAR, TEST_MONTH] = CURRENT_PERIOD.split("-").map(Number);
const TEST_MONTH_END = new Date(Date.UTC(TEST_YEAR, TEST_MONTH, 0, 12));

afterEach(() => {
  vi.useRealTimers();
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(TEST_MONTH_END);
  await truncateTables([
    "auditLogs",
    "idempotencyKeys",
    "journalLines",
    "journalEntries",
    "accountingEntries",
    "payrollPenaltyAllocations",
    "terminationAdvanceAllocations",
    "payrollObligationAllocations",
    "payrollAccountingEvents",
    "payrollObligations",
    "advanceSettlements",
    "employeeAdvanceRepaymentAllocations",
    "employeeAdvanceRepaymentRequests",
    "employeeLoanRequests",
    "employeeAdvances",
    "employeeCustody",
    "employeePenalties",
    "employeeContracts",
    "employeeSpotBonuses",
    "employeeTransfers",
    "employeePromotions",
    "employeeTerminations",
    "leaveRequests",
    "attendance",
    "payrollItems",
    "payrollRuns",
    "commissionRunLines",
    "commissionRuns",
    "commissionAssignments",
    "commissionPlanTiers",
    "commissionPlans",
    "salesTargets",
    "deliveryRemittanceLines",
    "deliveryRemittances",
    "deliveryConsignments",
    "deliveryPartyMembers",
    "deliveryParties",
    "invoices",
    "fixedAssets",
    "userSessions",
    "receipts",
    "shifts",
    "customers",
    "employees",
    "branches",
    "users",
  ]);

  await db().insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "فرع الكرخ", code: "KRKH", type: "SALES" },
  ]);

  await db().insert(s.users).values([
    {
      id: 1,
      openId: "owner-1",
      name: "المالك النشط",
      role: "admin",
      branchId: 1,
      isOwner: true,
      isActive: true,
    },
    {
      id: 2,
      openId: "admin-non-owner-2",
      name: "أدمن غير مالك",
      role: "admin",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 3,
      openId: "mgr-b1-3",
      name: "مدير فرع 1",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 4,
      openId: "mgr-b1-peer-4",
      name: "مدير ثانٍ فرع 1",
      role: "manager",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 5,
      openId: "staff-b1-5",
      name: "موظف مبيعات 1",
      role: "sales_rep",
      branchId: 1,
      isOwner: false,
      isActive: true,
    },
    {
      id: 6,
      openId: "staff-b2-6",
      name: "موظف فرع 2",
      role: "sales_rep",
      branchId: 2,
      isOwner: false,
      isActive: true,
    },
  ]);

  await db().insert(s.employees).values([
    {
      id: 101,
      userId: 1,
      branchId: 1,
      firstName: "مالك",
      lastName: "الشركة",
      payType: "monthly",
      salary: "3000000.00",
      allowances: "0.00",
      isActive: true,
      employmentStatus: "active",
      annualLeaveBalance: "21.00",
      sickLeaveBalance: "14.00",
    },
    {
      id: 102,
      userId: 2,
      branchId: 1,
      firstName: "سامر",
      lastName: "الإداري",
      payType: "monthly",
      salary: "2000000.00",
      allowances: "100000.00",
      isActive: true,
      employmentStatus: "active",
      annualLeaveBalance: "21.00",
      sickLeaveBalance: "14.00",
    },
    {
      id: 103,
      userId: 3,
      branchId: 1,
      firstName: "حيدر",
      lastName: "المدير",
      payType: "monthly",
      salary: "1500000.00",
      allowances: "50000.00",
      isActive: true,
      employmentStatus: "active",
      annualLeaveBalance: "21.00",
      sickLeaveBalance: "14.00",
    },
    {
      id: 105,
      userId: 5,
      branchId: 1,
      firstName: "علي",
      lastName: "الموظف",
      phone: "07701234567",
      payType: "monthly",
      salary: "1200000.00",
      allowances: "0.00",
      attendanceExempt: true,
      isActive: true,
      employmentStatus: "active",
      annualLeaveBalance: "21.00",
      sickLeaveBalance: "14.00",
    },
    {
      id: 106,
      userId: 6,
      branchId: 2,
      firstName: "مصطفى",
      lastName: "الكرخ",
      payType: "monthly",
      salary: "1000000.00",
      allowances: "0.00",
      isActive: true,
      employmentStatus: "active",
      annualLeaveBalance: "21.00",
      sickLeaveBalance: "14.00",
    },
  ]);

  // تمويل خزينة الفرع الرئيسي ودرج وردية مفتوحة للاختبارات النقدية
  await db().insert(s.receipts).values({
    branchId: 1,
    direction: "IN",
    amount: "10000000.00",
    paymentMethod: "CASH",
    cashBucket: "TREASURY",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    referenceNumber: "TEST-TREASURY-FUND",
    createdBy: 1,
  });
});

describe("Task 4 — Self-Dealing, Strict Owner Maker-Checker, Custody Waiver, Voucher Cleanup & Offboarding", () => {
  describe("C-07: advancesService.cancelAdvance self-dealing & custody-loss waiver authority", () => {
    it("يمنع غير المالك من إلغاء/إعفاء سلفة مسجّلة على نفسه، ويقصر إعفاء تعويض العهدة التالفة على المالك النشط وحده", async () => {
      // 1) سلفة تعويض عهدة مسجّلة على مدير الفرع نفسه (#103 / userId=3)
      const selfLoss = money("100000.00");
      const selfComponents = {
        roleDebits: { EMPLOYEE_ADVANCES: selfLoss },
        roleCredits: { OTHER_REVENUE: selfLoss },
      };
      const selfEntryId = await withTx((tx) =>
        postEntry(tx, {
          entryType: "ADJUST",
          branchId: 1,
          dedupeKey: "CUSTODY_LOSS:9000",
          amount: selfLoss,
          notes: "تعويض عهدة تالفة على المدير (#103)",
          createdBy: 1,
          postingIntent: createPostingIntent(
            "ADJUST_CUSTODY_RECOVERY",
            "ADJUST",
            [
              debitLine("EMPLOYEE_ADVANCES", selfLoss),
              creditLine("OTHER_REVENUE", selfLoss),
            ],
            selfComponents,
          ),
          postingSourceComponents: selfComponents,
        }),
      );
      const [selfAdvRes] = await db().insert(s.employeeAdvances).values({
        employeeId: 103,
        branchId: 1,
        amount: "100000.00",
        remaining: "100000.00",
        sourceType: "OTHER_DEDUCTION",
        sourceEntryId: selfEntryId,
        status: "ACTIVE",
        note: "استقطاع تعويض عهدة تالفة: جهاز المدير (#9000)",
        createdBy: 1,
      });
      const selfAdvId = Number(selfAdvRes.insertId);

      await expect(
        cancelAdvance(
          { advanceId: selfAdvId, reason: "محاولة إعفاء نفسي" },
          MANAGER_B1,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // حتى الأدمن غير المالك لا يعفي نفسه
      const adminEntryId = await withTx((tx) =>
        postEntry(tx, {
          entryType: "ADJUST",
          branchId: 1,
          dedupeKey: "CUSTODY_LOSS:9002",
          amount: selfLoss,
          notes: "تعويض عهدة تالفة على الأدمن (#102)",
          createdBy: 1,
          postingIntent: createPostingIntent(
            "ADJUST_CUSTODY_RECOVERY",
            "ADJUST",
            [
              debitLine("EMPLOYEE_ADVANCES", selfLoss),
              creditLine("OTHER_REVENUE", selfLoss),
            ],
            selfComponents,
          ),
          postingSourceComponents: selfComponents,
        }),
      );
      const [adminSelfAdvRes] = await db().insert(s.employeeAdvances).values({
        employeeId: 102,
        branchId: 1,
        amount: "100000.00",
        remaining: "100000.00",
        sourceType: "OTHER_DEDUCTION",
        sourceEntryId: adminEntryId,
        status: "ACTIVE",
        note: "استقطاع تعويض عهدة تالفة: جهاز الأدمن (#9002)",
        createdBy: 1,
      });
      await expect(
        cancelAdvance(
          { advanceId: Number(adminSelfAdvRes.insertId), reason: "إعفاء ذاتي" },
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // 2) ذمة عهدة تالفة (CUSTODY_LOSS) على موظف آخر (#105): لا يعفيها إلا المالك النشط
      const lossAmount = money("250000.00");
      const postingSourceComponents = {
        roleDebits: { EMPLOYEE_ADVANCES: lossAmount },
        roleCredits: { OTHER_REVENUE: lossAmount },
      };
      const entryId = await withTx((tx) =>
        postEntry(tx, {
          entryType: "ADJUST",
          branchId: 1,
          dedupeKey: "CUSTODY_LOSS:9001",
          amount: lossAmount,
          notes: "تعويض عهدة تالفة: حاسوب محمول (موظف #105)",
          createdBy: 1,
          postingIntent: createPostingIntent(
            "ADJUST_CUSTODY_RECOVERY",
            "ADJUST",
            [
              debitLine("EMPLOYEE_ADVANCES", lossAmount),
              creditLine("OTHER_REVENUE", lossAmount),
            ],
            postingSourceComponents,
          ),
          postingSourceComponents,
        }),
      );

      const [custodyAdvRes] = await db().insert(s.employeeAdvances).values({
        employeeId: 105,
        branchId: 1,
        amount: "250000.00",
        remaining: "250000.00",
        sourceType: "OTHER_DEDUCTION",
        sourceEntryId: entryId,
        status: "ACTIVE",
        note: "استقطاع تعويض عهدة تالفة: حاسوب محمول (#9001)",
        createdBy: 1,
      });
      const custodyAdvId = Number(custodyAdvRes.insertId);

      // مدير الفرع والأدمن غير المالك كلاهما يُرفضان عند محاولة إسقاط ذمة العهدة
      await expect(
        cancelAdvance(
          { advanceId: custodyAdvId, reason: "إعفاء بدون صلاحية مالك" },
          MANAGER_B1,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        cancelAdvance(
          { advanceId: custodyAdvId, reason: "إعفاء من أدمن غير مالك" },
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // المالك النشط يعفيها بنجاح مع سبب موثق
      const waived = await cancelAdvance(
        { advanceId: custodyAdvId, reason: "إعفاء بقرار المالك بعد الفحص الفني" },
        OWNER,
      );
      expect(Number((waived as any).id)).toBe(custodyAdvId);
    });
  });

  describe("C-08: employeePenaltyService self-dealing & strict Owner Maker-Checker", () => {
    it("يمنع إصدار أو اعتماد أو إلغاء عقوبة على الذات، ويمنع الأدمن غير المالك من تجاوز Maker-Checker", async () => {
      // منع إصدار عقوبة على الذات
      await expect(
        createEmployeePenalty(MANAGER_B1, {
          employeeId: 103,
          penaltyType: "WARNING",
          decisionNumber: "PEN-SELF-1",
          decisionDate: "2026-07-01",
          reason: "تجربة عقوبة ذاتية",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // عقوبة أنشأها الأدمن غير المالك على الموظف #105: لا يجوز له اعتمادها بنفسه (Maker-Checker)
      const createdByNonOwnerAdmin = await createEmployeePenalty(
        ADMIN_NON_OWNER,
        {
          employeeId: 105,
          penaltyType: "SALARY_DEDUCTION",
          decisionNumber: "PEN-MC-1",
          decisionDate: "2026-07-01",
          reason: "تأخير متكرر",
          deductionDays: 1,
          deductionAmount: "40000.00",
          autoApprove: false,
        },
      );
      await expect(
        approveEmployeePenalty(ADMIN_NON_OWNER, createdByNonOwnerAdmin.id),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // عقوبة صادرة ضد مدير الفرع #103 (أنشأها المالك واعتمدها المالك): لا يجوز لمدير الفرع إلغاؤها عن نفسه!
      const againstManager = await createEmployeePenalty(OWNER, {
        employeeId: 103,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-MGR-1",
        decisionDate: "2026-07-01",
        reason: "مخالفة إدارية",
        deductionDays: 1,
        deductionAmount: "50000.00",
        autoApprove: false,
      });
      const approvedByOwner = await approveEmployeePenalty(
        OWNER,
        againstManager.id,
      );
      expect(approvedByOwner.status).toBe("APPROVED");

      await expect(
        cancelEmployeePenalty(
          MANAGER_B1,
          againstManager.id,
          "إلغاء عقوبتي بنفسي",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("C-09: Contracts, Promotions & Employee Edit self-dealing & Maker-Checker", () => {
    it("يمنع غير المالك من إنشاء/اعتماد/تجديد/إنهاء عقده الشخصي ومن التجاوز الذاتي لـ Maker-Checker", async () => {
      await expect(
        createEmployeeContract(ADMIN_NON_OWNER, {
          employeeId: 102,
          contractType: "FIXED_TERM",
          startDate: "2026-07-01",
          basicSalary: "5000000.00",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // عقد أنشأه الأدمن غير المالك لموظف آخر (#105): لا يعتمده بنفسه
      const draftForStaff = await createEmployeeContract(ADMIN_NON_OWNER, {
        employeeId: 105,
        contractType: "FIXED_TERM",
        startDate: "2026-07-01",
        basicSalary: "1300000.00",
      });
      await expect(
        approveEmployeeContract(ADMIN_NON_OWNER, draftForStaff.id),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // عقد مسودة للأدمن غير المالك (#102) أنشأه المالك: لا يجوز للأدمن اعتماده لنفسه ولا تجديده ولا إنهاؤه
      const draftForAdmin = await createEmployeeContract(OWNER, {
        employeeId: 102,
        contractType: "FIXED_TERM",
        startDate: "2026-07-01",
        basicSalary: "2500000.00",
      });
      await expect(
        approveEmployeeContract(ADMIN_NON_OWNER, draftForAdmin.id),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await approveEmployeeContract(OWNER, draftForAdmin.id);

      await expect(
        renewEmployeeContract(ADMIN_NON_OWNER, {
          id: draftForAdmin.id,
          startDate: "2026-08-01",
          basicSalary: "3500000.00",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        terminateEmployeeContract(
          ADMIN_NON_OWNER,
          draftForAdmin.id,
          "إنهاء ذاتي",
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("يمنع غير المالك من إنشاء/اعتماد ترقيته أو إنهاء خدمته لنفسه، ويقصر تجاوز Maker-Checker في الترقيات على المالك", async () => {
      await expect(
        createPromotion(
          {
            employeeId: 102,
            effectiveDate: "2026-07-01",
            wage: { salary: "4000000.00" },
          },
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // ترقية أنشأها الأدمن غير المالك للموظف #105: لا يعتمدها بنفسه
      const promo = await createPromotion(
        {
          employeeId: 105,
          effectiveDate: "2026-07-01",
          wage: { salary: "1400000.00" },
        },
        ADMIN_NON_OWNER,
      );
      await expect(
        approvePromotion(Number((promo as any).id ?? promo), ADMIN_NON_OWNER),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // ترقية للأدمن #102 أنشأها المالك: لا يعتمدها الأدمن لنفسه
      const promoForAdmin = await createPromotion(
        {
          employeeId: 102,
          effectiveDate: "2026-07-01",
          wage: { salary: "2200000.00" },
        },
        OWNER,
      );
      await expect(
        approvePromotion(
          Number((promoForAdmin as any).id ?? promoForAdmin),
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // لا ينشئ غير المالك معاملة إنهاء خدمة لنفسه
      await expect(
        createTermination(
          {
            employeeId: 102,
            terminationType: "استقالة",
            lastDay: "2026-07-15",
            breakdown: { eosBenefit: "500000.00" },
            paymentMethod: "CASH",
            settlementEvidenceNote: "مراجعة إنهاء خدمة تجريبية",
            zeroAmountsAttested: true,
          },
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("يمنع غير المالك (حتى لو كان role=admin) من تعديل راتبه أو بدلاته أو إعفائه من البصمة أو جدول دوامه أو حالته الوظيفية", async () => {
      await expect(
        updateEmployee(
          102,
          {
            firstName: "سامر",
            lastName: "الإداري",
            payType: "monthly",
            salary: "9000000.00",
          },
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        updateEmployee(
          102,
          {
            firstName: "سامر",
            lastName: "الإداري",
            payType: "monthly",
            attendanceExempt: true,
          },
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        setEmploymentStatus(102, "leave", {
          actorUserId: ADMIN_NON_OWNER.userId,
          actorRole: ADMIN_NON_OWNER.role,
          actorIsOwner: false,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("H-06: Custody self-dealing, clientRequestId idempotency & LOST/DAMAGED waiver/damage gate + Loan self-dealing", () => {
    it("يمنع تسليم/استرجاع العهدة للنفس، ويدعم clientRequestId، ويرفض إغلاق العهدة التالفة/المفقودة بصفر صامت دون إعفاء المالك", async () => {
      // منع تسليم عهدة للنفس لغير المالك
      await expect(
        assignEmployeeCustody(MANAGER_B1, {
          employeeId: 103,
          itemType: "DEVICE",
          itemName: "هاتف عمل",
          handoverDate: "2026-07-01",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // Idempotency عبر clientRequestId
      const firstAssign = await assignEmployeeCustody(MANAGER_B1, {
        employeeId: 105,
        itemType: "DEVICE",
        itemName: "جهاز لوحي ميداني",
        serialNumber: "TAB-001",
        handoverDate: "2026-07-01",
        clientRequestId: "custody-assign-req-001",
      } as any);
      const replayAssign = await assignEmployeeCustody(MANAGER_B1, {
        employeeId: 105,
        itemType: "DEVICE",
        itemName: "جهاز لوحي ميداني",
        serialNumber: "TAB-001",
        handoverDate: "2026-07-01",
        clientRequestId: "custody-assign-req-001",
      } as any);
      expect(replayAssign.id).toBe(firstAssign.id);

      // اختلاف الحمولة مع نفس المفتاح ⇒ CONFLICT
      await expect(
        assignEmployeeCustody(MANAGER_B1, {
          employeeId: 105,
          itemType: "DEVICE",
          itemName: "جهاز مختلف تماماً",
          serialNumber: "TAB-999",
          handoverDate: "2026-07-01",
          clientRequestId: "custody-assign-req-001",
        } as any),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // منع إغلاق العهدة التالفة/المفقودة بصفر صامت بلا إعفاء مالك
      await expect(
        returnEmployeeCustody(MANAGER_B1, {
          id: firstAssign.id,
          actualReturnDate: "2026-07-10",
          status: "LOST",
          damageAmount: 0,
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });

      // منع الإعفاء الصريح من غير المالك
      await expect(
        returnEmployeeCustody(ADMIN_NON_OWNER, {
          id: firstAssign.id,
          actualReturnDate: "2026-07-10",
          status: "LOST",
          waiveDamage: true,
          waiverReason: "إعفاء بدون صلاحية المالك",
        } as any),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // نجاح الإعفاء الصريح من المالك النشط مع كتابة سجل تدقيق في auditLogs
      const waivedReturn = await returnEmployeeCustody(OWNER, {
        id: firstAssign.id,
        actualReturnDate: "2026-07-10",
        status: "LOST",
        waiveDamage: true,
        waiverReason: "سرقة قاهرة مثبتة بمحضر رسمي",
      } as any);
      expect(waivedReturn.status).toBe("LOST");
      expect(waivedReturn.advanceId).toBeNull();

      const logs = await db()
        .select()
        .from(s.auditLogs)
        .where(eq(s.auditLogs.entityType, "employeeCustody"));
      expect(logs.some((l) => l.action === "employeeCustody.damageWaiver")).toBe(
        true,
      );

      // وعند تحديد مبلغ التعويض > 0 يُربط employeeAdvances بـ sourceEntryId
      const secondAssign = await assignEmployeeCustody(MANAGER_B1, {
        employeeId: 105,
        itemType: "TOOL",
        itemName: "قارئ باركود",
        handoverDate: "2026-07-02",
      });
      const chargedReturn = await returnEmployeeCustody(MANAGER_B1, {
        id: secondAssign.id,
        actualReturnDate: "2026-07-11",
        status: "DAMAGED",
        damageAmount: "75000.00",
      });
      expect(chargedReturn.accountingEntryId).toBeTruthy();
      expect(chargedReturn.advanceId).toBeTruthy();
      const [createdAdv] = await db()
        .select()
        .from(s.employeeAdvances)
        .where(eq(s.employeeAdvances.id, Number(chargedReturn.advanceId)));
      expect(Number(createdAdv.sourceEntryId)).toBe(
        Number(chargedReturn.accountingEntryId),
      );
    });

    it("يمنع الصرف الذاتي أو الإلغاء الذاتي لطلب قرض معتمد، ويفرض Maker-Checker على صرف السلفة لغير المالك", async () => {
      // وردية مفتوحة لمدير الفرع الأول (#3)
      await db().insert(s.shifts).values({
        id: 501,
        branchId: 1,
        userId: 3,
        openingBalance: "2000000.00",
        status: "OPEN",
        shiftType: "RETAIL",
        openGuard: "1:3:RETAIL",
      });

      // طلب سلفة لمدير الفرع #103 (userId=3) اعتمده مدير زميل (#4)
      const mgrLoan = await requestEmployeeLoan(MANAGER_B1, {
        employeeId: 103,
        amount: "100000.00",
        installmentsCount: 1,
        clientRequestId: "loan-self-disburse-test-1",
      });
      await reviewEmployeeLoanRequest(MANAGER_B1_PEER, {
        id: mgrLoan.id,
        action: "APPROVE",
      });

      // لا يجوز لمدير الفرع (#3) صرف سلفته المعتمدة لنفسه من درجه المفتوح!
      await expect(
        disburseEmployeeLoan(MANAGER_B1, mgrLoan.id, {
          cashBucket: "DRAWER",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // طلب سلفة للموظف #105 أنشأه المدير الزميل (#4) واعتمده المدير الأول (#3):
      // لا يجوز لنفس المعتمد (#3) صرفه بنفسه (Maker-Checker بين المراجعة والصرف لغير المالك)
      const staffLoan = await requestEmployeeLoan(MANAGER_B1_PEER, {
        employeeId: 105,
        amount: "100000.00",
        installmentsCount: 1,
        clientRequestId: "loan-mc-disburse-test-2",
      });
      await reviewEmployeeLoanRequest(MANAGER_B1, {
        id: staffLoan.id,
        action: "APPROVE",
      });
      await expect(
        disburseEmployeeLoan(MANAGER_B1, staffLoan.id, {
          cashBucket: "DRAWER",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("H-10: Commissions global plan protection & personal target/assignment self-dealing ban", () => {
    it("يمنع مدير الفرع من إنشاء/تعديل/تعطيل خطط العمولات العامة للشركة، ويمنع غير المالك من إسناد خطة أو تعديل هدف مبيعات لنفسه", async () => {
      // مدير الفرع المقيد بفرع 1 لا يملك صلاحية التعديل على خطط العمولات العامة (الشركة كاملة)
      await expect(
        createPlan(
          {
            name: "خطة فرعية تحاول التعميم",
            tierMode: "AMOUNT_SLAB",
            tiers: [{ threshold: "0", ratePct: "2", fixedBonus: "0" }],
          },
          MANAGER_B1,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const { planId } = await createPlan(
        {
          name: "خطة الشركة الرسمية",
          tierMode: "AMOUNT_SLAB",
          tiers: [{ threshold: "0", ratePct: "3", fixedBonus: "0" }],
        },
        OWNER,
      );

      await expect(
        updatePlan(
          {
            planId,
            name: "تعديل غير مصرح",
            tierMode: "AMOUNT_SLAB",
            tiers: [{ threshold: "0", ratePct: "10", fixedBonus: "0" }],
          },
          MANAGER_B1,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        setPlanActive(planId, false, MANAGER_B1 as any),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // منع إسناد خطة عمولة للنفس لغير المالك (حتى الأدمن غير المالك)
      await expect(
        assignPlan(
          { employeeId: 102, planId, effectiveFrom: "2026-07" },
          ADMIN_NON_OWNER,
          null,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // إسناد من المالك للأدمن #102 ثم محاولة الأدمن إنهاء إسناده لنفسه
      const assigned = await assignPlan(
        { employeeId: 102, planId, effectiveFrom: "2026-07" },
        OWNER,
        null,
      );
      await expect(
        endAssignment(
          { assignmentId: assigned.assignmentId, effectiveTo: "2026-08" },
          null,
          ADMIN_NON_OWNER as any,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // منع حفظ/تعديل الهدف الشخصي لغير المالك
      await expect(
        saveTargets(
          {
            period: "2026-07",
            rows: [{ employeeId: 103, target: "1000.00" }],
          },
          MANAGER_B1,
          1,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        saveTargets(
          {
            period: "2026-07",
            rows: [{ employeeId: 102, target: "1000.00" }],
          },
          ADMIN_NON_OWNER,
          null,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });

  describe("H-11: Manual Attendance cross-branch & self-dealing + Leave strict Owner Maker-Checker", () => {
    it("يمنع غير المالك (حتى role=admin) من تسجيل حضوره لنفسه ومن حقن حضور يدوي لموظف خارج فرعه", async () => {
      // الأدمن غير المالك لا يسجل حضور نفسه
      await expect(
        recordAttendance({
          employeeId: 102,
          attendanceDate: "2026-07-05",
          hours: 8,
          status: "PRESENT",
          source: "manual",
          actor: { userId: ADMIN_NON_OWNER.userId, role: ADMIN_NON_OWNER.role },
        }),
      ).rejects.toThrow(/حضور نفسك/);

      // مدير فرع 1 لا يحقن حضوراً يدوياً لموظف فرع 2 (#106)
      await expect(
        recordAttendance({
          employeeId: 106,
          attendanceDate: "2026-07-05",
          hours: 8,
          status: "PRESENT",
          source: "manual",
          actor: { userId: MANAGER_B1.userId, role: MANAGER_B1.role },
          scopedBranchId: 1,
        }),
      ).rejects.toThrow(/فرع/);
    });

    it("يتحقق من ملكية المقرر من قاعدة البيانات في الإجازات ويمنع التضارب الذاتي وإلغاء الإجازة من نفس معتمدها لغير المالك", async () => {
      const lv = await createLeave(
        {
          employeeId: 103,
          leaveType: "سنوية",
          fromDate: "2026-07-06",
          toDate: "2026-07-07",
        },
        MANAGER_B1,
      );

      // حتى لو مُرّر isOwner: true زيفاً في الذاكرة لمدير غير مالك (#3)، يُرفض البتّ في إجازته!
      await expect(
        decideLeave(lv!.id, "approved", {
          userId: MANAGER_B1.userId,
          scopedBranchId: 1,
          isOwner: true,
        }),
      ).rejects.toThrow(/لا يجوز البتّ في إجازتك بنفسك/);

      // حتى بعد اعتماد الإجازة من مدير زميل (#4)، لا يلغيها صاحب الإجازة (#3) لنفسه ولو مرّر isOwner: true زيفاً!
      await decideLeave(lv!.id, "approved", {
        userId: MANAGER_B1_PEER.userId,
        scopedBranchId: 1,
        isOwner: false,
      });
      await expect(
        cancelLeave(lv!.id, {
          userId: MANAGER_B1.userId,
          scopedBranchId: 1,
          isOwner: true,
        }),
      ).rejects.toThrow(/إلغاء إجازتك بنفسك/);
    });
  });

  describe("IL-07: cancelVoucher cleans up dead employeeLoanRequests.receiptId & listTerminations exposes rejected voucher", () => {
    it("يفك ارتباط employeeLoanRequests.receiptId عند إلغاء سند سلفة معلّق حتى لا يبقى مشيراً لسند ملغى ميت", async () => {
      await db().insert(s.shifts).values({
        id: 502,
        branchId: 1,
        userId: 4,
        openingBalance: "5000000.00",
        status: "OPEN",
        shiftType: "RETAIL",
        openGuard: "1:4:RETAIL",
      });

      const req = await requestEmployeeLoan(MANAGER_B1, {
        employeeId: 105,
        amount: "100000.00",
        installmentsCount: 1,
        clientRequestId: "loan-cancel-voucher-sync-1",
      });
      await reviewEmployeeLoanRequest(OWNER, {
        id: req.id,
        action: "APPROVE",
      });

      // تصفير سقف السندات الفورية للمدير الزميل (#4) حتى ينشأ سند سلفة معلّق PENDING_APPROVAL
      await db()
        .update(s.users)
        .set({ operationalCaps: { maxPaymentVoucherAmountIqd: "0.00" } as any })
        .where(eq(s.users.id, 4));

      // المدير الزميل (#4) يصرف من الدرج بدون سقف صرف فينشأ سند PENDING_APPROVAL مربوط بـ lr.receiptId
      const disb = await disburseEmployeeLoan(MANAGER_B1_PEER, req.id, {
        cashBucket: "DRAWER",
      });
      expect(disb.status).toBe("PENDING_APPROVAL");
      expect(disb.receiptId).toBeTruthy();

      await cancelVoucher(Number(disb.receiptId), OWNER);

      const [reloadedReq] = await db()
        .select()
        .from(s.employeeLoanRequests)
        .where(eq(s.employeeLoanRequests.id, req.id));
      expect(reloadedReq.status).toBe("APPROVED");
      expect(reloadedReq.receiptId).toBeNull();
    });

    it("يكشف حالة رفض سند تسوية نهاية الخدمة في listTerminations بدل إيهام المستخدم بأنها بانتظار الصرف", async () => {
      const today = new Date().toISOString().slice(0, 10);
      const term = await createTermination(
        {
          employeeId: 105,
          terminationType: "استقالة",
          lastDay: today,
          breakdown: { eosBenefit: "300000.00" },
          paymentMethod: "TRANSFER",
          paymentReference: "TRX-TERM-77",
          settlementEvidenceNote: "تسوية نهاية خدمة موثقة بالكامل",
          zeroAmountsAttested: true,
        },
        MANAGER_B1,
      );
      const termId = Number((term as any).id ?? term);

      const completed = await completeTermination(termId, OWNER);
      const voucherReceiptId = Number(completed.settlementVoucher!.receiptId);
      expect(voucherReceiptId).toBeGreaterThan(0);

      // محاكاة سند تسوية معلّق لم يُصرف بعد ثم رُفض في طابور الاعتماد (أو سند تسوية مرفوض تاريخياً)
      await db()
        .update(s.receipts)
        .set({
          status: "FAILED",
          approvalStatus: "REJECTED",
          approvedBy: OWNER.userId,
          approvedAt: new Date(),
        })
        .where(eq(s.receipts.id, voucherReceiptId));
      await db().delete(s.payrollObligationAllocations);
      await db()
        .delete(s.payrollAccountingEvents)
        .where(eq(s.payrollAccountingEvents.receiptId, voucherReceiptId));

      const terms = await listTerminations(OWNER, 105);
      const row = terms.find((t) => Number(t.id) === Number(termId)) as any;
      expect(row).toBeTruthy();
      expect(row.latestSettlementVoucherApprovalStatus).toBe("REJECTED");
    });
  });

  describe("IL-06: Offboarding clearance hardening (deactivated courier COD/parcels, spot bonuses, pending loans, net penalty, customer AR & SETTLED_IN_TERMINATION)", () => {
    it("يكشف رصيد COD والطرود المفتوحة حتى بعد تعطيل عضوية التوصيل، والمكافآت المعتمدة والسلف المعلقة وذمة العميل بالهاتف وصافي العقوبة الحقيقي", async () => {
      // 1) جهة توصيل معطّلة + عضوية معطّلة لكن عليها رصيد COD > 0 وطرد مفتوح!
      await db().insert(s.invoices).values({
        id: 801,
        invoiceNumber: "INV-1-20260701-001",
        branchId: 1,
        subtotal: "90000.00",
        total: "90000.00",
        paidAmount: "0.00",
        createdBy: 1,
      } as any);
      await db().insert(s.deliveryParties).values({
        id: 701,
        partyType: "INDIVIDUAL",
        name: "مندوب علي المعطل",
        userId: 5,
        branchId: 1,
        currentBalance: "185000.00",
        isActive: false,
      });
      await db().insert(s.deliveryPartyMembers).values({
        partyId: 701,
        userId: 5,
        memberRole: "DRIVER",
        isActive: false,
      });
      await db().insert(s.deliveryConsignments).values({
        consignmentNumber: "CN-1-20260701-001",
        branchId: 1,
        partyId: 701,
        invoiceId: 801,
        sourceType: "INVOICE",
        sourceId: 801,
        assignedUserId: 5,
        codAmount: "90000.00",
        collectedAmount: "0.00",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "UNSETTLED",
        status: "DISPATCHED",
      });

      // 2) مكافأة فورية معتمدة غير مصروفة
      await db().insert(s.employeeSpotBonuses).values({
        employeeId: 105,
        branchId: 1,
        amount: "60000.00",
        reason: "مكافأة أداء",
        disbursementType: "PAYROLL_ADDITION",
        status: "APPROVED",
        createdById: 1,
        approvedById: 1,
        approvedAt: new Date(),
      });

      // 3) طلب سلفة قيد الاعتماد/الصرف
      await db().insert(s.employeeLoanRequests).values({
        employeeId: 105,
        branchId: 1,
        amount: "120000.00",
        installmentsCount: 1,
        monthlyDeduction: "120000.00",
        payrollPeriod: "2026-07",
        clientRequestId: "offboarding-pending-loan-1",
        status: "PENDING",
        createdById: 5,
      });

      // 4) عقوبة بمبلغ 100,000 استُقطع منها 35,000 وأُعفي منها 15,000 ⇒ الصافي المتبقي = 50,000 فقط!
      const [penRes] = await db().insert(s.employeePenalties).values({
        employeeId: 105,
        branchId: 1,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-NET-1",
        decisionDate: "2026-07-01",
        reason: "خصم جزئي سابق",
        deductionDays: "2.00",
        deductionAmount: "100000.00",
        waivedAmount: "15000.00",
        status: "APPROVED",
        createdById: 1,
        approvedById: 1,
        approvedAt: new Date(),
      });
      const penaltyId = Number(penRes.insertId);
      const [runRes] = await db().insert(s.payrollRuns).values({
        period: "2026-06",
        branchId: 1,
        status: "paid",
        revisionNo: 0,
        employeeCount: 1,
        totalGross: "1200000.00",
        totalDeductions: "35000.00",
        totalNet: "1165000.00",
        createdBy: 1,
      });
      const runId = Number(runRes.insertId);
      const [itemRes] = await db().insert(s.payrollItems).values({
        runId,
        revisionNo: 0,
        employeeId: 105,
        payType: "monthly",
        baseAmount: "1200000.00",
        overtime: "0.00",
        GrossValue: undefined as never,
        gross: "1200000.00",
        advanceDeduction: "0.00",
        otherDeductions: "35000.00",
        net: "1165000.00",
      } as any);
      await db().insert(s.payrollPenaltyAllocations).values({
        penaltyId,
        runId,
        itemId: Number(itemRes.insertId),
        direction: "APPLY",
        amount: "35000.00",
        decisionNumberSnapshot: "PEN-NET-1",
        decisionDateSnapshot: "2026-07-01",
      });

      // 5) حساب عميل آجل بنفس رقم هاتف الموظف بصيغة دولية +9647701234567
      await db().insert(s.customers).values({
        name: "علي الموظف - حساب مشتريات",
        phone: "+9647701234567",
        currentBalance: "80000.00",
        isActive: true,
      });

      // 6) سلفة نشطة قابلة للمقاصة في المخالصة
      await db().insert(s.employeeAdvances).values({
        employeeId: 105,
        branchId: 1,
        amount: "95000.00",
        remaining: "95000.00",
        sourceType: "SALARY_ADVANCE",
        payrollPeriod: "2026-07",
        status: "ACTIVE",
        createdBy: 1,
      });

      const clearance = (await getEmployeeClearance(105, { branchId: 1 })) as any;
      const byKey = new Map<string, any>(
        clearance.items.map((i: any) => [i.key, i]),
      );

      expect(byKey.get("DELIVERY_COD_BALANCE")).toMatchObject({
        amount: "185000.00",
        classification: "BLOCKER",
      });
      expect(byKey.get("OPEN_DELIVERY_PARCELS")).toMatchObject({
        count: 1,
        classification: "BLOCKER",
      });
      expect(byKey.get("APPROVED_SPOT_BONUS")).toMatchObject({
        amount: "60000.00",
        classification: "BLOCKER",
      });
      expect(byKey.get("PENDING_LOAN_REQUEST")).toMatchObject({
        amount: "120000.00",
        classification: "BLOCKER",
      });
      expect(byKey.get("CUSTOMER_AR_BALANCE")).toMatchObject({
        amount: "80000.00",
        classification: "BLOCKER",
      });
      expect(byKey.get("UNAPPLIED_PENALTY")).toMatchObject({
        amount: "50000.00",
        classification: "SETTLED_IN_TERMINATION",
      });
      expect(byKey.get("OUTSTANDING_ADVANCE")).toMatchObject({
        amount: "95000.00",
        classification: "SETTLED_IN_TERMINATION",
      });
      expect(clearance.clearedForTerminationSettlement).toBe(false);
    });

    it("يسمح بإكمال مخالصة نهاية الخدمة حين لا يتبقى سوى سلفة وعقوبة قابلة للمقاصة (SETTLED_IN_TERMINATION)", async () => {
      await db().insert(s.employeeAdvances).values({
        employeeId: 105,
        branchId: 1,
        amount: "100000.00",
        remaining: "100000.00",
        sourceType: "SALARY_ADVANCE",
        payrollPeriod: "2026-07",
        status: "ACTIVE",
        createdBy: 1,
      });
      await db().insert(s.employeePenalties).values({
        employeeId: 105,
        branchId: 1,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-SETTLE-1",
        decisionDate: "2026-07-01",
        reason: "تُسوّى في المخالصة",
        deductionDays: "1.00",
        deductionAmount: "40000.00",
        status: "APPROVED",
        createdById: 1,
        approvedById: 1,
        approvedAt: new Date(),
      });

      const clearance = (await getEmployeeClearance(105, { branchId: 1 })) as any;
      expect(clearance.clearedToExit).toBe(false); // تمنع الطرد الخام بلا مخالصة
      expect(clearance.clearedForTerminationSettlement).toBe(true); // لكن لا تمنع المخالصة الرسمية

      const today = new Date().toISOString().slice(0, 10);
      const term = await createTermination(
        {
          employeeId: 105,
          terminationType: "استقالة",
          lastDay: today,
          breakdown: {
            earnedGrossWages: "150000.00",
            eosBenefit: "200000.00",
            advanceRecovery: "100000.00",
          },
          paymentMethod: "CASH",
          settlementEvidenceNote: "مقاصة السلفة في المخالصة النهائية",
          zeroAmountsAttested: true,
        },
        MANAGER_B1,
      );
      const termId = Number((term as any).id ?? term);

      const completed = await completeTermination(termId, OWNER);
      expect(completed.terminationId).toBe(termId);
    });
  });

  describe("M-04: Governance registries (DECISION_REGISTRY & listSelfApprovalRecords)", () => {
    it("يسجّل قرارات اعتماد HR المؤسسية في DECISION_REGISTRY ويُدرج اعتمادات المالك الذاتية للموارد البشرية في تقرير الاعتماد الذاتي", async () => {
      const keys = new Set(
        Object.values(DECISION_REGISTRY).map(
          (d) => `${d.procedure.router}.${d.procedure.name}`,
        ),
      );
      expect(keys.has("hrEnterprise.penalties.approve")).toBe(true);
      expect(keys.has("hrEnterprise.contracts.approve")).toBe(true);
      expect(keys.has("hrEnterprise.spotBonuses.approve")).toBe(true);
      expect(keys.has("hrEnterprise.transfers.approve")).toBe(true);

      // المالك ينشئ ويعتمد لنفسه/بنفسه مكافأة فورية وترقية وعقداً وعقوبة وطلب سلفة
      const contract = await createEmployeeContract(OWNER, {
        employeeId: 105,
        contractType: "FIXED_TERM",
        startDate: "2026-07-01",
        basicSalary: "1600000.00",
      });
      await approveEmployeeContract(OWNER, contract.id);

      // createPromotion من المالك النشط تعتمد الترقية تلقائياً (createdBy = approvedBy = 1)
      await createPromotion(
        {
          employeeId: 105,
          effectiveDate: "2026-07-02",
          wage: { salary: "1750000.00" },
        },
        OWNER,
      );

      const pen = await createEmployeePenalty(OWNER, {
        employeeId: 105,
        penaltyType: "SALARY_DEDUCTION",
        decisionNumber: "PEN-SELF-AUDIT-1",
        decisionDate: "2026-07-03",
        reason: "اختبار تقرير الاعتماد الذاتي",
        deductionDays: 1,
        deductionAmount: "55000.00",
        autoApprove: false,
      });
      await approveEmployeePenalty(OWNER, pen.id);

      await db().insert(s.employeeSpotBonuses).values({
        employeeId: 105,
        branchId: 1,
        amount: "90000.00",
        reason: "مكافأة اعتمدها المالك نفسه",
        disbursementType: "PAYROLL_ADDITION",
        status: "APPROVED",
        createdById: 1,
        approvedById: 1,
        approvedAt: new Date(),
      });

      const loan = await requestEmployeeLoan(OWNER, {
        employeeId: 105,
        amount: "110000.00",
        installmentsCount: 1,
        clientRequestId: "self-approval-report-loan-1",
      });
      await reviewEmployeeLoanRequest(OWNER, {
        id: loan.id,
        action: "APPROVE",
      });

      const records = await listSelfApprovalRecords();
      const kinds = new Set(records.map((r) => r.kind));
      expect(kinds.has("hrContractApproval" as any)).toBe(true);
      expect(kinds.has("hrPromotionApproval" as any)).toBe(true);
      expect(kinds.has("hrPenaltyApproval" as any)).toBe(true);
      expect(kinds.has("hrSpotBonusApproval" as any)).toBe(true);
      expect(kinds.has("hrLoanApproval" as any)).toBe(true);
    });
  });

  describe("Fix Round 1: سد ثغرات جولة المراجعة الأولى وترتيب الأقفال الشامل", () => {
    async function captureRowLocksDuring<T>(fn: () => Promise<T>): Promise<{
      result: T;
      locks: string[];
    }> {
      const locks: string[] = [];
      const pool = getPool();
      const origGetConn = pool.getConnection.bind(pool);
      const recordSql = (sqlArg: unknown) => {
        const text =
          typeof sqlArg === "string"
            ? sqlArg
            : sqlArg &&
                typeof sqlArg === "object" &&
                "sql" in sqlArg &&
                typeof (sqlArg as { sql?: unknown }).sql === "string"
              ? ((sqlArg as { sql: string }).sql ?? "")
              : "";
        if (!text) return;
        const lockMatch = /\bfor\s+(update|share)\b/i.exec(text);
        const fromMatch = /\bfrom\s+`?([A-Za-z0-9_]+)`?/i.exec(text);
        if (lockMatch && fromMatch) {
          locks.push(`${fromMatch[1]}:FOR ${lockMatch[1].toUpperCase()}`);
        }
      };
      const spy = vi
        .spyOn(pool, "getConnection")
        .mockImplementation((async () => {
          const conn = await origGetConn();
          const origQuery = conn.query.bind(conn);
          const origExecute = conn.execute.bind(conn);
          conn.query = ((sqlArg: unknown, ...rest: unknown[]) => {
            recordSql(sqlArg);
            return (origQuery as (...args: unknown[]) => unknown)(
              sqlArg,
              ...rest,
            );
          }) as typeof conn.query;
          conn.execute = ((sqlArg: unknown, ...rest: unknown[]) => {
            recordSql(sqlArg);
            return (origExecute as (...args: unknown[]) => unknown)(
              sqlArg,
              ...rest,
            );
          }) as typeof conn.execute;
          const origRelease = conn.release.bind(conn);
          conn.release = () => {
            conn.query = origQuery;
            conn.execute = origExecute;
            conn.release = origRelease;
            return origRelease();
          };
          return conn;
        }) as typeof pool.getConnection);
      try {
        const result = await fn();
        return { result, locks };
      } finally {
        spy.mockRestore();
      }
    }

    it("[Critical 1] يمنع الأدمن غير المالك من إعادة احتساب أجر حضوره حتى عند تمرير skipRunLockCheck=true أو existingTx", async () => {
      await db().insert(s.attendance).values({
        employeeId: 102, // userId = 2 (ADMIN_NON_OWNER)
        branchId: 1,
        attendanceDate: "2026-07-10",
        hours: "8.00",
        hourlyRate: "5000.00",
        amount: "40000.00",
        status: "PRESENT",
        source: "manual",
      });

      await expect(
        recomputeMonthRates({
          period: "2026-07",
          skipRunLockCheck: true,
          actor: ADMIN_NON_OWNER,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        withTx((tx) =>
          recomputeMonthRates(
            {
              period: "2026-07",
              actor: ADMIN_NON_OWNER,
            },
            tx,
          ),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // المالك النشط مسموح له
      await db().insert(s.attendance).values({
        employeeId: 101, // userId = 1 (OWNER)
        branchId: 1,
        attendanceDate: "2026-07-10",
        hours: "8.00",
        hourlyRate: "5000.00",
        amount: "40000.00",
        status: "PRESENT",
        source: "manual",
      });
      const ownerRes = await recomputeMonthRates({
        period: "2026-07",
        employeeId: 101,
        skipRunLockCheck: true,
        actor: OWNER,
      });
      expect(ownerRes.scanned).toBe(1);
    });

    it("[Critical 2] يلتزم returnEmployeeCustody بترتيب الأقفال القانوني (employees FOR UPDATE قبل employeeCustody FOR UPDATE)", async () => {
      const assigned = await assignEmployeeCustody(OWNER, {
        employeeId: 105,
        itemType: "DEVICE",
        itemName: "هاتف ميداني",
        handoverDate: "2026-07-01",
      });

      const { result, locks } = await captureRowLocksDuring(() =>
        returnEmployeeCustody(MANAGER_B1, {
          id: assigned.id,
          actualReturnDate: "2026-07-05",
          status: "RETURNED",
          returnNotes: "أعيد بحالة سليمة",
        }),
      );
      expect(result.status).toBe("RETURNED");
      const empLockIdx = locks.indexOf("employees:FOR UPDATE");
      const custodyLockIdx = locks.indexOf("employeeCustody:FOR UPDATE");
      expect(empLockIdx).toBeGreaterThanOrEqual(0);
      expect(custodyLockIdx).toBeGreaterThan(empLockIdx);
    });

    it("[Important 1] يمنع الأدمن غير المالك من تضخيم رصيد إجازته السنوية أو المرضية أو تعديل بطاقته الوظيفية لنفسه عبر updateEmployee", async () => {
      await expect(
        updateEmployee(
          102,
          {
            firstName: "سامر",
            lastName: "الإداري",
            payType: "monthly",
            salary: "2000000.00",
            allowances: "100000.00",
            annualLeaveBalance: 90,
          },
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        updateEmployee(
          102,
          {
            firstName: "سامر",
            lastName: "الإداري",
            payType: "monthly",
            salary: "2000000.00",
            allowances: "100000.00",
            position: "المدير التنفيذي",
          },
          ADMIN_NON_OWNER,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("[Important 2] يمنع إلغاء طلب السلفة المعلّق (PENDING) ذاتياً ويحترم ترتيب الأقفال (users -> employees -> employeeLoanRequests -> receipts) في الإلغاء والصرف", async () => {
      // طلب معلّق أنشأه مدير لمصلحة مدير آخر (MANAGER_B1 / employeeId=103)
      const pendingSelfLoan = await requestEmployeeLoan(MANAGER_B1_PEER, {
        employeeId: 103, // userId = 3 (MANAGER_B1)
        amount: "100000.00",
        installmentsCount: 1,
        clientRequestId: "r1-pending-self-cancel-1",
      });

      // لا يجوز للمستفيد غير المالك إلغاء طلبه الإداري حتى وهو PENDING
      await expect(
        cancelEmployeeLoanRequest(MANAGER_B1, {
          id: pendingSelfLoan.id,
          reason: "محاولة إلغاء ذاتي لطلب معلّق",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      // فحص ترتيب الأقفال في disburseEmployeeLoan و cancelEmployeeLoanRequest مع سند مرتبط
      await db()
        .update(s.users)
        .set({
          operationalCaps: {
            maxPaymentVoucherAmountIqd: "0.00",
          } as any,
        })
        .where(eq(s.users.id, MANAGER_B1_PEER.userId));

      await db().insert(s.shifts).values({
        id: 77,
        branchId: 1,
        userId: MANAGER_B1_PEER.userId,
        openingBalance: "5000000.00",
        status: "OPEN",
        shiftType: "RETAIL",
        openGuard: "1:4:RETAIL",
      });

      const loanWithPendingVoucher = await requestEmployeeLoan(OWNER, {
        employeeId: 105,
        amount: "120000.00",
        installmentsCount: 1,
        clientRequestId: "r1-lock-order-loan-1",
      });
      await reviewEmployeeLoanRequest(OWNER, {
        id: loanWithPendingVoucher.id,
        action: "APPROVE",
      });

      // أول صرف فوق سقف المدير يُنشئ سنداً معلّقاً ويربطه بـ receiptId
      await disburseEmployeeLoan(MANAGER_B1_PEER, loanWithPendingVoucher.id, {
        cashBucket: "DRAWER",
      });

      // الصرف اللاحق على طلب مرتبط بـ receiptId يجب أن يقفل users قبل employees قبل employeeLoanRequests قبل receipts
      const { locks: disburseLocks } = await captureRowLocksDuring(() =>
        disburseEmployeeLoan(MANAGER_B1_PEER, loanWithPendingVoucher.id, {
          cashBucket: "DRAWER",
        }),
      );
      const dLastUserIdx = disburseLocks.lastIndexOf("users:FOR SHARE");
      const dFirstEmpIdx = disburseLocks.indexOf("employees:FOR UPDATE");
      const dLoanIdx = disburseLocks.indexOf("employeeLoanRequests:FOR UPDATE");
      const dReceiptIdx = disburseLocks.indexOf("receipts:FOR UPDATE");
      expect(dLastUserIdx).toBeGreaterThanOrEqual(0);
      expect(dFirstEmpIdx).toBeGreaterThan(dLastUserIdx);
      expect(dLoanIdx).toBeGreaterThan(dFirstEmpIdx);
      expect(dReceiptIdx).toBeGreaterThan(dLoanIdx);

      // وكذلك الإلغاء على طلب مرتبط بـ receiptId
      const { locks: cancelLocks } = await captureRowLocksDuring(() =>
        cancelEmployeeLoanRequest(MANAGER_B1_PEER, {
          id: loanWithPendingVoucher.id,
          reason: "فحص ترتيب أقفال الإلغاء",
        }),
      );
      const cLastUserIdx = cancelLocks.lastIndexOf("users:FOR SHARE");
      const cEmpIdx = cancelLocks.indexOf("employees:FOR UPDATE");
      const cLoanIdx = cancelLocks.indexOf("employeeLoanRequests:FOR UPDATE");
      const cReceiptIdx = cancelLocks.indexOf("receipts:FOR UPDATE");
      expect(cLastUserIdx).toBeGreaterThanOrEqual(0);
      expect(cEmpIdx).toBeGreaterThan(cLastUserIdx);
      expect(cLoanIdx).toBeGreaterThan(cEmpIdx);
      expect(cReceiptIdx).toBeGreaterThan(cLoanIdx);
    });

    it("[Important 3] لا يُحمّل الموظف الذي كان عضواً سابقاً في شركة توصيل متعددة السائقين (COMPANY) رصيد الشركة أو طرود سائق آخر، بينما يُحجَب على جهة INDIVIDUAL المعطّلة وعلى طروده المسندة لشخصه", async () => {
      // شركة توصيل COMPANY لها رصيد قائم وطرد مسند لسائق آخر (userId = 6)، وعضوية الموظف (userId = 5) فيها معطّلة
      await db().insert(s.deliveryParties).values({
        id: 21,
        partyType: "COMPANY",
        name: "شركة توصيل متعددة السائقين",
        isActive: true,
        currentBalance: "450000.00",
      });
      await db().insert(s.deliveryPartyMembers).values({
        partyId: 21,
        userId: 5, // STAFF_B1 -> employeeId = 105
        memberRole: "DRIVER",
        isActive: false,
      });
      await db().insert(s.invoices).values({
        id: 801,
        invoiceNumber: "INV-COMP-801",
        branchId: 1,
        subtotal: "95000.00",
        total: "95000.00",
        paidAmount: "0.00",
        createdBy: 1,
      } as any);
      await db().insert(s.deliveryConsignments).values({
        id: 901,
        consignmentNumber: "CN-COMP-OTHER-DRIVER",
        branchId: 1,
        sourceType: "INVOICE",
        sourceId: 801,
        invoiceId: 801,
        partyId: 21,
        assignedUserId: 6, // سائق آخر!
        dispatchedByUserId: 1,
        codAmount: "95000.00",
        collectedAmount: "0.00",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "UNSETTLED",
        status: "DISPATCHED",
      } as any);

      // لا يجب أن يُحجَب الموظف 105 بسبب رصيد شركة COMPANY أو طرد السائق الآخر
      const cleanFromCompany = await getEmployeeClearance(105, { branchId: 1 });
      expect(
        cleanFromCompany.items.find((i) => i.key === "DELIVERY_COD_BALANCE"),
      ).toBeUndefined();
      expect(
        cleanFromCompany.items.find((i) => i.key === "OPEN_DELIVERY_PARCELS"),
      ).toBeUndefined();

      // أمّا إذا أُسند طرد داخل شركة COMPANY مباشرةً إلى الموظف نفسه (assignedUserId = 5) فيجب أن يُحجَب
      await db().insert(s.invoices).values({
        id: 802,
        invoiceNumber: "INV-COMP-802",
        branchId: 1,
        subtotal: "60000.00",
        total: "60000.00",
        paidAmount: "0.00",
        createdBy: 1,
      } as any);
      await db().insert(s.deliveryConsignments).values({
        id: 902,
        consignmentNumber: "CN-COMP-OWN-ASSIGNED",
        branchId: 1,
        sourceType: "INVOICE",
        sourceId: 802,
        invoiceId: 802,
        partyId: 21,
        assignedUserId: 5, // مسند للموظف نفسه!
        dispatchedByUserId: 1,
        codAmount: "60000.00",
        collectedAmount: "0.00",
        parcelStatus: "OUT_FOR_DELIVERY",
        moneyStatus: "UNSETTLED",
        status: "DISPATCHED",
      } as any);

      const blockedByOwnAssigned = await getEmployeeClearance(105, {
        branchId: 1,
      });
      const ownParcelItem = blockedByOwnAssigned.items.find(
        (i) => i.key === "OPEN_DELIVERY_PARCELS",
      );
      expect(ownParcelItem).toBeDefined();
      expect(ownParcelItem?.count).toBe(1);
      expect(ownParcelItem?.amount).toBe("60000.00");

      // وكذلك إذا كان عضواً معطّلاً في جهة INDIVIDUAL تحمل رصيد COD قائم، يظل محجوباً
      await db().insert(s.deliveryParties).values({
        id: 22,
        partyType: "INDIVIDUAL",
        name: "مندوب فردي معطّل",
        isActive: false,
        currentBalance: "135000.00",
      });
      await db()
        .update(s.deliveryPartyMembers)
        .set({ partyId: 22, isActive: false })
        .where(eq(s.deliveryPartyMembers.userId, 5));

      const blockedByIndividual = await getEmployeeClearance(105, {
        branchId: 1,
      });
      const codItem = blockedByIndividual.items.find(
        (i) => i.key === "DELIVERY_COD_BALANCE",
      );
      expect(codItem).toBeDefined();
      expect(codItem?.amount).toBe("135000.00");
    });
  });
});
