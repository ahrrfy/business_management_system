/**
 * اختبارات صرف سلف الموظفين والحوكمة النقدية والمحاسبية الذرية (GAP-02):
 *  1) الصرف مع وردية مفتوحة: ينشئ إيصال صرف نقدي OUT مع ربط shiftId و DRAWER، وينشئ سلفة ACTIVE مع receiptId، ويسجل قيد PAYMENT_OUT.
 *  2) الصرف بدون وردية مفتوحة: يُرفض بلا أي رجوع تلقائي إلى الخزينة.
 *  3) سجل السلفة في employeeAdvances يحمل receiptId وحالة ACTIVE والمتبقي يطابق مبلغ السلفة.
 *  4) تسجيل قيد محاسبي PAYMENT_OUT مع receiptId والمبلغ والفرع ورمز عدم التكرار dedupeKey.
 *  5) التراجع الذري الكامل (Atomic Rollback): عند حدوث أي خطأ أثناء الصرف يتراجع كل شيء (لا إيصال، لا سلفة، لا قيد، وبقاء الطلب APPROVED).
 *  6) حظر إعادة صرف سلفة مصروفة مسبقاً (DISBURSED).
 *  7) حظر صرف سلفة غير معتمدة (PENDING / REJECTED / CANCELLED).
 *  8) معالجة عدم وجود طلب السلفة (NOT_FOUND).
 */
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import type { Actor } from "../tx";
import {
  disburseEmployeeLoan,
  disburseLoan,
  requestEmployeeLoan,
  reviewEmployeeLoanRequest,
} from "../employeeLoanService";
import * as ledgerSvc from "../ledgerService";
import { baghdadToday } from "../businessDay";
import { cancelVoucher } from "../voucher/cancel";

const TABLES = [
  "journalLines",
  "journalEntries",
  "accountingEntries",
  "idempotencyKeys",
  "receipts",
  "employeeAdvances",
  "employeeLoanRequests",
  "shifts",
  "employees",
  "branches",
  "users",
];

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}

async function resetDb() {
  const d = db();
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of TABLES) {
    await d.execute(sql.raw(`DELETE FROM \`${t}\``));
  }
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

const adminActor: Actor = { userId: 1, branchId: 1, role: "admin" };
const cashierActor: Actor = { userId: 2, branchId: 1, role: "cashier" };
const requesterActor: Actor = { userId: 3, branchId: 1, role: "sales_rep" };

function monthlyRequestIdentity(key: string) {
  return {
    payrollPeriod: baghdadToday().slice(0, 7),
    clientRequestId: `employee-loan-test-${key}`,
  };
}

async function seedBaseData() {
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES" },
  ]);

  await d.insert(s.users).values([
    {
      id: 1,
      openId: "test-loan-admin",
      name: "أحمد الإداري",
      role: "admin",
      branchId: 1,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.payroll.advanceGrant": true,
          "operation.hrEnterprise.loans.request": true,
          "operation.hrEnterprise.loans.review": true,
          "operation.hrEnterprise.loans.cancel": true,
          "operation.hrEnterprise.loans.disburse": true,
        },
      },
    },
    {
      id: 2,
      openId: "test-loan-cashier",
      name: "محمد الكاشير",
      role: "cashier",
      branchId: 1,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.payroll.advanceGrant": true,
          "operation.hrEnterprise.loans.review": true,
          "operation.hrEnterprise.loans.disburse": true,
        },
      },
    },
    {
      id: 3,
      openId: "test-loan-requester",
      name: "علي الساعدي",
      role: "sales_rep",
      branchId: 1,
      operationPolicy: {
        version: 1,
        grants: {
          "operation.payroll.advanceGrant": true,
          "operation.hrEnterprise.loans.request": true,
        },
      },
    },
    {
      id: 99,
      openId: "test-loan-other-branch",
      name: "مستخدم فرع آخر",
      role: "cashier",
      branchId: 2,
      operationPolicy: {
        version: 1,
        grants: { "operation.payroll.advanceGrant": true },
      },
    },
  ]);

  await d.insert(s.employees).values([
    {
      id: 10,
      userId: 3,
      branchId: 1,
      firstName: "علي",
      fatherName: "حسين",
      grandfatherName: "محمد",
      lastName: "الساعدي",
      salary: "15000000.00",
      payType: "monthly",
      employmentStatus: "active",
    },
    {
      id: 11,
      branchId: 1,
      firstName: "زينب",
      fatherName: "كاظم",
      grandfatherName: "جواد",
      lastName: "الشمري",
      salary: "12000000.00",
      payType: "monthly",
      employmentStatus: "active",
    },
  ]);

  // وردية مفتوحة للكاشير (userId: 2) في الفرع 1
  await d.insert(s.shifts).values({
    id: 101,
    branchId: 1,
    userId: 2,
    openingBalance: "1000000.00",
    status: "OPEN",
    shiftType: "RETAIL",
    openGuard: "1:2:RETAIL",
  });

  // إيداع مبدئي في الخزينة لتغطية المصروفات والصرف المالي
  await d.insert(s.receipts).values({
    branchId: 1,
    direction: "IN",
    cashBucket: "TREASURY",
    amount: "5000000.00",
    paymentMethod: "CASH",
    status: "COMPLETED",
    approvalStatus: "APPROVED",
    counterpartyName: "رصيد افتتاحي للخزينة",
    createdBy: 1,
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await resetDb();
  await seedBaseData();
});

describe("GAP-02: صرف سلف الموظفين والحوكمة النقدية والمحاسبية الذرية", () => {
  it("الصرف مع وردية مفتوحة: ينشئ إيصال OUT في DRAWER ويربط shiftId والسلفة الفعالة والقيد المحاسبي", async () => {
    const d = db();

    // 1. إنشاء طلب سلفة معتمد
    const [loanReq] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 10,
      branchId: 1,
      amount: "300000.00",
      installmentsCount: 6,
      monthlyDeduction: "50000.00",
      reason: "سلفة طارئة للعملية",
      status: "APPROVED",
      createdById: 1,
      reviewedById: 1,
      ...monthlyRequestIdentity("success"),
    });
    const loanId = loanReq.insertId;

    // 2. صرف السلفة بواسطة الكاشير (صاحب الوردية المفتوحة 101)
    const res = await disburseEmployeeLoan(cashierActor, loanId);

    expect(res).toEqual({
      id: loanId,
      advanceId: expect.any(Number),
      receiptId: expect.any(Number),
      status: "DISBURSED",
    });

    // 3. التحقق من إيصال الصرف النقدي
    const [receipt] = await d.select().from(s.receipts).where(eq(s.receipts.id, res.receiptId));
    expect(receipt).toBeDefined();
    expect(receipt.branchId).toBe(1);
    expect(receipt.shiftId).toBe(101);
    expect(receipt.cashBucket).toBe("DRAWER");
    expect(receipt.direction).toBe("OUT");
    expect(receipt.amount).toBe("300000.00");
    expect(receipt.paymentMethod).toBe("CASH");
    expect(receipt.referenceNumber).toMatch(/^EMP-ADV-10-[a-f0-9]{16}$/);
    expect(receipt.status).toBe("COMPLETED");
    expect(receipt.approvalStatus).toBe("APPROVED");
    expect(receipt.createdBy).toBe(1);
    expect(receipt.approvedBy).toBe(1);
    expect(receipt.executedBy).toBe(2);
    expect(receipt.voucherNumber).toMatch(/^PV-1-/);
    expect(receipt.partyType).toBe("OTHER");
    expect(receipt.counterpartyName).toBe("علي حسين محمد الساعدي");
    expect(receipt.description).toContain(`صرف سلفة موظف #${loanId}`);

    // 4. التحقق من القيد المحاسبي
    const [entry] = await d
      .select()
      .from(s.accountingEntries)
      .where(eq(s.accountingEntries.receiptId, res.receiptId));
    expect(entry).toBeDefined();
    expect(entry.entryType).toBe("PAYMENT_OUT");
    expect(entry.branchId).toBe(1);
    expect(entry.amount).toBe("300000.00");
    expect(entry.dedupeKey).toBe(`EMPLOYEE_LOAN_DISBURSEMENT:${loanId}`);
    expect(entry.notes).toContain(`صرف سلفة موظف #${loanId}`);

    // 5. التحقق من سجل السلفة الفعالة في employeeAdvances
    const [advance] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, res.advanceId!));
    expect(advance).toBeDefined();
    expect(advance.employeeId).toBe(10);
    expect(advance.branchId).toBe(1);
    expect(advance.amount).toBe("300000.00");
    expect(advance.remaining).toBe("300000.00");
    expect(advance.monthlyDeduction).toBe("300000.00");
    expect(advance.sourceType).toBe("SALARY_ADVANCE");
    expect(advance.payrollPeriod).toBe(baghdadToday().slice(0, 7));
    expect(advance.status).toBe("ACTIVE");
    expect(advance.receiptId).toBe(res.receiptId);

    // 6. التحقق من تحديث طلب السلفة
    const [updatedReq] = await d
      .select()
      .from(s.employeeLoanRequests)
      .where(eq(s.employeeLoanRequests.id, loanId));
    expect(updatedReq.status).toBe("DISBURSED");
    expect(updatedReq.advanceId).toBe(res.advanceId);
    expect(updatedReq.receiptId).toBe(res.receiptId);
    expect(updatedReq.disbursedById).toBe(2);
  });

  it("الصرف بدون وردية مفتوحة: يُرفض ولا ينشئ إيصالاً أو قيداً أو سلفة", async () => {
    const d = db();

    // إنشاء طلب سلفة معتمد للموظفة زينب
    const [loanReq] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 11,
      branchId: 1,
      amount: "200000.00",
      installmentsCount: 4,
      monthlyDeduction: "50000.00",
      reason: "سلفة من الإدارة العامة",
      status: "APPROVED",
      createdById: 1,
      reviewedById: 1,
      ...monthlyRequestIdentity("no-open-shift"),
    });
    const loanId = loanReq.insertId;

    // الصرف بواسطة adminActor (لا يملك أي وردية مفتوحة) يجب أن يفشل مغلقاً.
    await expect(disburseEmployeeLoan(adminActor, loanId)).rejects.toThrow(
      /وردية مفتوحة.*درج/i,
    );

    const receipts = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.direction, "OUT"));
    expect(receipts).toHaveLength(0);
    const advances = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, 11));
    expect(advances).toHaveLength(0);
    const [request] = await d
      .select()
      .from(s.employeeLoanRequests)
      .where(eq(s.employeeLoanRequests.id, loanId));
    expect(request.status).toBe("APPROVED");
    expect(request.advanceId).toBeNull();
  });

  it("الاسم المستعار disburseLoan يعمل بشكل مطابق لـ disburseEmployeeLoan", async () => {
    const d = db();

    const [loanReq] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 10,
      branchId: 1,
      amount: "100000.00",
      installmentsCount: 2,
      monthlyDeduction: "50000.00",
      status: "APPROVED",
      createdById: 1,
      ...monthlyRequestIdentity("alias"),
    });
    const loanId = loanReq.insertId;

    const res = await disburseLoan(cashierActor, loanId);
    expect(res.status).toBe("DISBURSED");
    expect(res.advanceId).toBeGreaterThan(0);
    expect(res.receiptId).toBeGreaterThan(0);
  });

  it("التراجع الذري (Atomic Rollback): فشل القيد المحاسبي يلغي الإيصال والسلفة ويبقي الطلب معتمداً", async () => {
    const d = db();

    const [loanReq] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 10,
      branchId: 1,
      amount: "450000.00",
      installmentsCount: 9,
      monthlyDeduction: "50000.00",
      status: "APPROVED",
      createdById: 1,
      ...monthlyRequestIdentity("rollback"),
    });
    const loanId = loanReq.insertId;

    // محاكاة عطل فادح أثناء تسجيل القيد المحاسبي
    vi.spyOn(ledgerSvc, "postEntry").mockRejectedValueOnce(
      new Error("خطأ اتصال مفاجئ في دفتر اليومية المزدوج"),
    );

    // التحقق من رمي الخطأ
    await expect(disburseEmployeeLoan(cashierActor, loanId)).rejects.toThrow(
      "خطأ اتصال مفاجئ في دفتر اليومية المزدوج",
    );

    // التحقق من التراجع التام (Atomic Rollback):
    // 1. لا إيصال مالي تم إنشاؤه
    const receiptsList = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.direction, "OUT"));
    expect(receiptsList).toHaveLength(0);

    // 2. لا قيد محاسبي تم تسجيله
    const entriesList = await d
      .select()
      .from(s.accountingEntries)
      .where(eq(s.accountingEntries.dedupeKey, `EMPLOYEE_LOAN_DISBURSEMENT:${loanId}`));
    expect(entriesList).toHaveLength(0);

    // 3. لا سلفة فعالة تم إدراجها للموظف عن هذا الطلب
    const advancesList = await d
      .select()
      .from(s.employeeAdvances)
      .where(and(eq(s.employeeAdvances.employeeId, 10), eq(s.employeeAdvances.amount, "450000.00")));
    expect(advancesList).toHaveLength(0);

    // 4. بقاء طلب السلفة بحالة APPROVED مع advanceId فارغ (لم يتشوه)
    const [loanAfter] = await d
      .select()
      .from(s.employeeLoanRequests)
      .where(eq(s.employeeLoanRequests.id, loanId));
    expect(loanAfter.status).toBe("APPROVED");
    expect(loanAfter.advanceId).toBeNull();
  });

  it("إعادة صرف الطلب نفسه تعيد النتيجة ذاتها بلا إيصال أو قيد أو سلفة ثانية", async () => {
    const d = db();

    const [loanReq] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 10,
      branchId: 1,
      amount: "150000.00",
      installmentsCount: 3,
      monthlyDeduction: "50000.00",
      status: "APPROVED",
      createdById: 1,
      ...monthlyRequestIdentity("replay"),
    });
    const loanId = loanReq.insertId;

    // الصرف الأول ينجح
    const firstRes = await disburseEmployeeLoan(cashierActor, loanId);
    expect(firstRes.status).toBe("DISBURSED");

    // إعادة الإرسال بعد فقدان الرد idempotent: نفس المعرّفات وأثر مالي واحد.
    const replay = await disburseEmployeeLoan(cashierActor, loanId);
    expect(replay).toEqual({ ...firstRes, replayed: true });
    const receipts = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, firstRes.receiptId));
    expect(receipts).toHaveLength(1);
    const advances = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.employeeId, 10));
    expect(advances).toHaveLength(1);
  });

  it("حظر صرف سلفة غير معتمدة: رفض حالات PENDING و REJECTED و CANCELLED", async () => {
    const d = db();

    // 1. حالة PENDING
    const [pendingReq] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 10,
      branchId: 1,
      amount: "100000.00",
      monthlyDeduction: "50000.00",
      status: "PENDING",
      createdById: 1,
      ...monthlyRequestIdentity("pending"),
    });
    await expect(disburseEmployeeLoan(cashierActor, pendingReq.insertId)).rejects.toThrow(
      /حالة السلفة الحالية هي \(PENDING\) ولم تعتمدها الإدارة بعد/,
    );

    // 2. حالة REJECTED
    const [rejectedReq] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 10,
      branchId: 1,
      amount: "100000.00",
      monthlyDeduction: "50000.00",
      status: "REJECTED",
      createdById: 1,
      ...monthlyRequestIdentity("rejected"),
    });
    await expect(disburseEmployeeLoan(cashierActor, rejectedReq.insertId)).rejects.toThrow(
      /حالة السلفة الحالية هي \(REJECTED\) ولم تعتمدها الإدارة بعد/,
    );

    // 3. حالة CANCELLED
    const [cancelledReq] = await d.insert(s.employeeLoanRequests).values({
      employeeId: 10,
      branchId: 1,
      amount: "100000.00",
      monthlyDeduction: "50000.00",
      status: "CANCELLED",
      createdById: 1,
      ...monthlyRequestIdentity("cancelled"),
    });
    await expect(disburseEmployeeLoan(cashierActor, cancelledReq.insertId)).rejects.toThrow(
      /حالة السلفة الحالية هي \(CANCELLED\) ولم تعتمدها الإدارة بعد/,
    );
  });

  it("رفض صرف طلب سلفة غير موجود بالمعرّف المحدد", async () => {
    await expect(disburseEmployeeLoan(cashierActor, 999999)).rejects.toThrow(
      /طلب السلفة المطلوب غير موجود في النظام/,
    );
  });

  it("يثبّت عدم التكرار وفصل المهام وعزل الفرع قبل أي أثر مالي", async () => {
    const input = {
      employeeId: 10,
      amount: "100000.00",
      reason: "طلب حوكمة",
      clientRequestId: "loan-governance-idempotency-1",
    };
    const first = await requestEmployeeLoan(cashierActor, input);
    const replay = await requestEmployeeLoan(cashierActor, input);
    expect(replay).toMatchObject({
      id: first.id,
      status: "PENDING",
      replayed: true,
    });
    await expect(
      reviewEmployeeLoanRequest(cashierActor, {
        id: first.id,
        action: "APPROVE",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      requestEmployeeLoan(
        { userId: 99, branchId: 2, role: "cashier" },
        { ...input, clientRequestId: "loan-governance-wrong-branch-1" },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const [requests, outReceipts, entries, advances] = await Promise.all([
      db().select().from(s.employeeLoanRequests),
      db().select().from(s.receipts).where(eq(s.receipts.direction, "OUT")),
      db().select().from(s.accountingEntries),
      db().select().from(s.employeeAdvances),
    ]);
    expect(requests).toHaveLength(1);
    expect(outReceipts).toHaveLength(0);
    expect(entries).toHaveLength(0);
    expect(advances).toHaveLength(0);
  });

  it("دورة الحياة المتكاملة: من تقديم الطلب إلى الاعتماد ثم الصرف النقدي", async () => {
    const d = db();

    // 1. تقديم الطلب بواسطة الموظف
    const requestRes = await requestEmployeeLoan(requesterActor, {
      employeeId: 10,
      amount: "240000.00",
      installmentsCount: 1,
      monthlyDeduction: "240000.00",
      reason: "شراء قرطاسية ومستلزمات دراسية",
      clientRequestId: "employee-loan-lifecycle-1",
    });
    expect(requestRes.status).toBe("PENDING");

    // 2. اعتماد الطلب من قبل الإدارة
    const reviewRes = await reviewEmployeeLoanRequest(adminActor, {
      id: requestRes.id,
      action: "APPROVE",
    });
    expect(reviewRes.status).toBe("APPROVED");

    // 3. الصرف النقدي عبر الكاشير بالوردية
    const disburseRes = await disburseEmployeeLoan(cashierActor, requestRes.id);
    expect(disburseRes.status).toBe("DISBURSED");

    // 4. التأكد من انعكاس السلفة في employeeAdvances بالكامل
    const [adv] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, disburseRes.advanceId!));
    expect(adv.amount).toBe("240000.00");
    expect(adv.remaining).toBe("240000.00");
    expect(adv.monthlyDeduction).toBe("240000.00");
    expect(adv.sourceType).toBe("SALARY_ADVANCE");
    expect(adv.payrollPeriod).toBe(baghdadToday().slice(0, 7));
    expect(adv.status).toBe("ACTIVE");
    expect(adv.receiptId).toBe(disburseRes.receiptId);
  });

  it("يعكس سلفة ذاتية مصروفة حتى بعد نقل الموظف وإنهاء خدمته دون حبس النقد", async () => {
    const d = db();
    const request = await requestEmployeeLoan(requesterActor, {
      employeeId: 10,
      amount: "180000.00",
      reason: "سلفة ذاتية قابلة للعكس",
      clientRequestId: "employee-loan-self-reversal-1",
    });
    await reviewEmployeeLoanRequest(adminActor, {
      id: request.id,
      action: "APPROVE",
    });
    const disbursed = await disburseEmployeeLoan(cashierActor, request.id);

    await d
      .update(s.users)
      .set({ isOwner: true })
      .where(eq(s.users.id, adminActor.userId));
    await d
      .update(s.employees)
      .set({ branchId: 2, isActive: false, employmentStatus: "terminated" })
      .where(eq(s.employees.id, 10));

    const reversed = await cancelVoucher(disbursed.receiptId, adminActor);
    expect(reversed.status).toBe("REVERSED");

    const [original] = await d
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.id, disbursed.receiptId));
    const [advance] = await d
      .select()
      .from(s.employeeAdvances)
      .where(eq(s.employeeAdvances.id, disbursed.advanceId!));
    const compensating = await d
      .select()
      .from(s.receipts)
      .where(
        eq(s.receipts.referenceNumber, `CANCEL-VCH-${disbursed.receiptId}`),
      );

    expect(original.status).toBe("REVERSED");
    expect(advance.status).toBe("CANCELLED");
    expect(advance.remaining).toBe("0.00");
    expect(compensating).toHaveLength(1);
    expect(compensating[0]).toMatchObject({
      direction: "IN",
      amount: "180000.00",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      shiftId: 101,
      cashBucket: "DRAWER",
    });
  });
});
