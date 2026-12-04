/**
 * اختبارات تكامل (DB) لخدمة الرواتب — وحدة الموارد البشرية (وحدة مالية حسّاسة).
 * تغطّي:
 *  - generate: ينشئ مسيّر مسودة بصافٍ صحيح لموظف شهري (أساسي + مخصّصات).
 *  - pay: يقيّد accountingEntries بمفتاح dedupe المتوقّع PAYROLL:<runId>:<employeeId>.
 *  - generate مرّتين لنفس الشهر ⇒ رفض (CONFLICT).
 */
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { baghdadToday } from "../businessDay";
import { createEmployee } from "../employeeService";
import { effectivePayrollItemGross } from "../payroll/helpers";
import { approveRun, cancelRun, generatePayroll, getRun, payRun, returnSalaryPayment } from "../payrollService";
import { appRouter } from "../../routers";

const ACTOR = { userId: 1, branchId: 1 };
// طلب الدفع يُنفّذه مالك نشط مختلف عن المُولِّد.
const APPROVER = { userId: 2, branchId: 1 };
const NON_OWNER = { userId: 3, branchId: 1 };
const RETURN_APPROVER = { userId: 4, branchId: 1 };

const TABLES = [
  "accountingEntries",
  "receipts",
  "payrollItems",
  "payrollRuns",
  "attendance",
  "leaveRequests",
  "employees",
  "auditLogs",
  "branches",
  "users",
  "shifts",
  "employeeSpotBonuses",
];

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set for tests");
  return d;
}
async function reset() {
  const d = db();
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of TABLES) await d.execute(sql.raw(`TRUNCATE TABLE \`${t}\``));
  await d.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}
async function seedBase() {
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES" },
  ]);
  await d.insert(s.users).values([
    { id: 1, openId: "test-admin", name: "مدير", role: "admin", branchId: 1, isOwner: false },
    { id: 2, openId: "test-approver", name: "مالك مدقّق", role: "manager", branchId: 1, isOwner: true },
    { id: 3, openId: "test-non-owner", name: "مدقّق غير مالك", role: "manager", branchId: 1, isOwner: false },
    { id: 4, openId: "test-return-approver", name: "مالك مستقل للإعادة", role: "manager", branchId: 1, isOwner: true },
  ]);
  await d.insert(s.receipts).values([
    {
      branchId: 1, direction: "IN", amount: "100000000", paymentMethod: "CASH",
      cashBucket: "TREASURY", status: "COMPLETED", approvalStatus: "APPROVED",
      referenceNumber: "TEST-TREASURY-FUND-B1", createdBy: 1,
    },
    {
      branchId: 2, direction: "IN", amount: "100000000", paymentMethod: "CASH",
      cashBucket: "TREASURY", status: "COMPLETED", approvalStatus: "APPROVED",
      referenceNumber: "TEST-TREASURY-FUND-B2", createdBy: 1,
    },
  ]);
}
beforeEach(async () => {
  await reset();
  await seedBase();
});

describe("payrollService — generate", () => {
  it("ينشئ المالك النشط مسودة مسيّر للمراجعة قبل اعتماده بنفسه", async () => {
    await createEmployee({ firstName: "مالك", lastName: "النظام", payType: "monthly", salary: "750000", allowances: "0" });

    const ownerActor = { ...APPROVER, role: "manager", isOwner: true };
    const run = await generatePayroll("2026-09", ownerActor);

    expect(run!.status).toBe("draft");
    expect(run!.approvedBy).toBeNull();

    const approved = await approveRun(Number(run!.id), ownerActor);
    expect(approved!.status).toBe("approved");
    expect(Number(approved!.approvedBy)).toBe(APPROVER.userId);
  });

  it("ينشئ مسيّر مسودة بصافٍ صحيح لموظف شهري (أساسي + مخصّصات)", async () => {
    await createEmployee({ firstName: "علي", lastName: "العبيدي", payType: "monthly", salary: "1000000", allowances: "150000" });
    await createEmployee({ firstName: "زينب", lastName: "الموسوي", payType: "monthly", salary: "800000", allowances: "50000" });

    const run = await generatePayroll("2026-06", ACTOR);
    expect(run).toBeTruthy();
    expect(run!.status).toBe("draft");
    expect(run!.period).toBe("2026-06");
    expect(run!.employeeCount).toBe(2);
    expect(run!.items.length).toBe(2);

    const ali = run!.items.find((i) => i.employeeName.includes("علي"))!;
    expect(ali.payType).toBe("monthly");
    // gross = 1,000,000 + 150,000 = 1,150,000 ؛ overtime/deductions = 0 ؛ net = gross
    expect(Number(ali.gross)).toBe(1150000);
    expect(Number(ali.allowances)).toBe(150000);
    expect(Number(ali.overtime)).toBe(0);
    expect(Number(ali.deductions)).toBe(0);
    expect(Number(ali.net)).toBe(1150000);

    // مجاميع المسيّر = مجموع البنود (1,150,000 + 850,000 = 2,000,000)
    expect(Number(run!.totalGross)).toBe(2000000);
    expect(Number(run!.totalNet)).toBe(2000000);
    expect(Number(run!.totalOvertime)).toBe(0);
    expect(Number(run!.totalDeductions)).toBe(0);
  });

  it("خصم إجازة بلا راتب للموظف الشهريّ = الراتب÷٣٠ × الأيام، مع ملاحظة توضيحيّة (تدقيق ١٧/٧)", async () => {
    const emp = await createEmployee({ firstName: "سعد", lastName: "الجبوري", payType: "monthly", salary: "900000", allowances: "0" });
    // إجازة بلا راتب معتمدة ٣ أيام داخل الشهر (٢٠٢٦-٠٦).
    await db().insert(s.leaveRequests).values({
      employeeId: emp!.id, leaveType: "بدون راتب", paid: false,
      fromDate: "2026-06-10", toDate: "2026-06-12", days: 3, status: "approved",
    });
    const run = await generatePayroll("2026-06", ACTOR);
    const item = run!.items[0];
    // الراتب÷٣٠ = 30,000/يوم × ٣ = 90,000 خصم ⇒ net = 900,000 − 90,000 = 810,000
    expect(Number(item.deductions)).toBe(90000);
    expect(Number(item.net)).toBe(810000);
    expect(item.note ?? "").toContain("إجازة بلا راتب");
    expect(item.note ?? "").toContain("3");
  });

  it("إجازة بلا راتب عابرة للشهور تُخصَم أيامها داخل الشهر فقط (تداخل مقصوص)", async () => {
    const emp = await createEmployee({ firstName: "نور", lastName: "الحسن", payType: "monthly", salary: "900000", allowances: "0" });
    // ٢٨ مايو ← ٣ يونيو: يخصّ يونيو منها ٣ أيام فقط (١،٢،٣) رغم أنّ days=7.
    await db().insert(s.leaveRequests).values({
      employeeId: emp!.id, leaveType: "بدون راتب", paid: false,
      fromDate: "2026-05-28", toDate: "2026-06-03", days: 7, status: "approved",
    });
    const run = await generatePayroll("2026-06", ACTOR);
    const item = run!.items[0];
    expect(Number(item.deductions)).toBe(90000); // ٣ أيام × 30,000 لا ٧
    expect(Number(item.net)).toBe(810000);
  });

  it("الإجازة المدفوعة أو غير المعتمدة لا تُخصَم", async () => {
    const emp = await createEmployee({ firstName: "هدى", lastName: "الكناني", payType: "monthly", salary: "900000", allowances: "0" });
    await db().insert(s.leaveRequests).values([
      { employeeId: emp!.id, leaveType: "سنوية", paid: true, fromDate: "2026-06-05", toDate: "2026-06-07", days: 3, status: "approved" },
      { employeeId: emp!.id, leaveType: "بدون راتب", paid: false, fromDate: "2026-06-15", toDate: "2026-06-17", days: 3, status: "pending" },
    ]);
    const run = await generatePayroll("2026-06", ACTOR);
    const item = run!.items[0];
    expect(Number(item.deductions)).toBe(0);
    expect(Number(item.net)).toBe(900000);
    expect(item.note ?? "").not.toContain("إجازة");
  });

  it("الموظف الساعيّ لا يُطبَّق عليه خصم الإجازة (يُخصَم بغياب الحضور تلقائياً)", async () => {
    const emp = await createEmployee({ firstName: "كرار", lastName: "الساعدي", payType: "hourly", dayRates: { "الاثنين": 5000 } });
    await db().insert(s.attendance).values({
      employeeId: emp!.id, attendanceDate: "2026-06-01", status: "PRESENT", hours: "8.00", hourlyRate: "5000.00", amount: "40000.00", source: "manual",
    });
    await db().insert(s.leaveRequests).values({
      employeeId: emp!.id, leaveType: "بدون راتب", paid: false, fromDate: "2026-06-10", toDate: "2026-06-12", days: 3, status: "approved",
    });
    const run = await generatePayroll("2026-06", ACTOR);
    const item = run!.items[0];
    expect(Number(item.deductions)).toBe(0); // لا خصم إجازة على الساعيّ
    expect(Number(item.net)).toBe(40000);
  });

  it("يحسب أجر موظف الساعة من مجموع حضور ذلك الشهر", async () => {
    const emp = await createEmployee({ firstName: "حيدر", lastName: "الزيدي", payType: "hourly", dayRates: { "الأحد": 5000 } });
    // سجلّان للحضور في 2026-06 + سجل خارج الشهر يجب ألّا يُحتسب.
    await db().insert(s.attendance).values([
      { employeeId: emp!.id, attendanceDate: "2026-06-01", status: "PRESENT", hours: "8.00", hourlyRate: "5000.00", amount: "40000.00", source: "fingerprint" },
      { employeeId: emp!.id, attendanceDate: "2026-06-02", status: "PRESENT", hours: "6.00", hourlyRate: "5000.00", amount: "30000.00", source: "fingerprint" },
      { employeeId: emp!.id, attendanceDate: "2026-05-31", status: "PRESENT", hours: "8.00", hourlyRate: "5000.00", amount: "40000.00", source: "fingerprint" },
    ]);

    const run = await generatePayroll("2026-06", ACTOR);
    const it = run!.items[0];
    expect(it.payType).toBe("hourly");
    expect(Number(it.gross)).toBe(70000); // 40,000 + 30,000 (مايو مستبعَد)
    expect(Number(it.hours)).toBe(14);
    expect(Number(it.net)).toBe(70000);
  });

  it("توليد مرّتين لنفس الشهر يُرفض", async () => {
    await createEmployee({ firstName: "نور", lastName: "الساعدي", payType: "monthly", salary: "900000", allowances: "0" });
    await generatePayroll("2026-06", ACTOR);
    await expect(generatePayroll("2026-06", ACTOR)).rejects.toThrow();
  });

  it("HR-PAY-01: توليد متزامن لنفس الشهر (فرعان) ⇒ مسيّر واحد فقط (لا دفع مزدوج)", async () => {
    await createEmployee({ firstName: "كاظم", lastName: "الجبوري", payType: "monthly", salary: "500000", allowances: "0" });
    // نموذج «مسيّر واحد شهريّاً لكل الشركة»: فرعان يولّدان نفس الشهر بالتزامن، وUNIQUE(period)
    // يَضمن نجاح واحدٍ فقط ⇒ يَستحيل وجود مسيّرَين يدفعان لكل موظّف (سدّ سباق الدفع المزدوج).
    const results = await Promise.allSettled([
      generatePayroll("2026-03", { userId: 1, branchId: 1 }),
      generatePayroll("2026-03", { userId: 1, branchId: 2 }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBe(1); // الآخر يَفشل (ER_DUP_ENTRY/CONFLICT)
    const runs = await db().select().from(s.payrollRuns).where(eq(s.payrollRuns.period, "2026-03"));
    expect(runs.length).toBe(1);
  });
});

describe("payrollService — pay posts ledger entries", () => {
  it("الدفع يقيّد accountingEntries بمفتاح dedupe PAYROLL:<runId>:<employeeId>", async () => {
    const emp = await createEmployee({ firstName: "كرار", lastName: "البديري", payType: "monthly", salary: "1200000", allowances: "100000" });
    const run = await generatePayroll("2026-07", ACTOR);
    await approveRun(run!.id, APPROVER);
    const paid = await payRun(run!.id, APPROVER);
    expect(paid!.status).toBe("paid");
    expect(paid!.paidAt).toBeTruthy();

    const entries = await db()
      .select()
      .from(s.accountingEntries)
      .where(and(eq(s.accountingEntries.entryType, "PAYMENT_OUT"), eq(s.accountingEntries.dedupeKey, `PAYROLL:${run!.id}:${emp!.id}`)));
    expect(entries.length).toBe(1);
    const entry = entries[0];
    expect(Number(entry.amount)).toBe(1300000); // 1,200,000 + 100,000
    expect(Number(entry.revenue)).toBe(0);
    expect(Number(entry.branchId)).toBe(1);
    expect(entry.entryType).toBe("PAYMENT_OUT");
  });

  it("لا يُدفع مسيّر غير معتمد", async () => {
    await createEmployee({ firstName: "سارة", lastName: "الحسني", payType: "monthly", salary: "700000", allowances: "0" });
    const run = await generatePayroll("2026-01", ACTOR);
    await expect(payRun(run!.id, ACTOR)).rejects.toThrow();
  });

  it("نقص خزينة الرواتب يبقي المسيّر approved ولا يكتب إيصالاً أو قيداً جزئياً", async () => {
    await db().delete(s.receipts);
    await createEmployee({ firstName: "نور", lastName: "التميمي", payType: "monthly", salary: "700000", allowances: "0" });
    const run = await generatePayroll("2026-07", ACTOR);
    await approveRun(run!.id, APPROVER);
    await expect(
      payRun(run!.id, APPROVER, { paymentMethod: "CASH", paymentDate: baghdadToday() }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const stored = await getRun(run!.id);
    expect(stored?.status).toBe("approved");
    expect(stored?.paidAt).toBeNull();
    expect(await db().select().from(s.receipts)).toHaveLength(0);
    expect(
      await db()
        .select()
        .from(s.accountingEntries)
        .where(eq(s.accountingEntries.entryType, "PAYMENT_OUT")),
    ).toHaveLength(0);
  });

  it("يُرحّل قيد كل موظف بفرعه هو لا بفرع المُولِّد (إسناد فرعي دقيق)", async () => {
    // المُولِّد بفرع 1، لكن لكل موظف فرعه: ع→1، ب→2 ⇒ يجب أن يُنسَب قيد كلٍّ لفرعه.
    const e1 = await createEmployee({ firstName: "عقيل", lastName: "ت", payType: "monthly", salary: "500000", allowances: "0", branchId: 1 });
    const e2 = await createEmployee({ firstName: "براء", lastName: "ث", payType: "monthly", salary: "600000", allowances: "0", branchId: 2 });
    const run = await generatePayroll("2026-02", ACTOR); // ACTOR.branchId = 1
    await approveRun(run!.id, APPROVER);
    await payRun(run!.id, APPROVER);

    const [ent1] = await db()
      .select()
      .from(s.accountingEntries)
      .where(and(eq(s.accountingEntries.entryType, "PAYMENT_OUT"), eq(s.accountingEntries.dedupeKey, `PAYROLL:${run!.id}:${e1!.id}`)));
    const [ent2] = await db()
      .select()
      .from(s.accountingEntries)
      .where(and(eq(s.accountingEntries.entryType, "PAYMENT_OUT"), eq(s.accountingEntries.dedupeKey, `PAYROLL:${run!.id}:${e2!.id}`)));
    expect(Number(ent1.branchId)).toBe(1);
    expect(Number(ent2.branchId)).toBe(2); // فرع الموظف لا فرع المُولِّد
  });

  it("إعادة دفعة راتب فعلية ثمّ إعادة دفعها تكتب حركة مستقلة بلا اصطدام بالمفتاح الفريد", async () => {
    await createEmployee({ firstName: "مصطفى", lastName: "الكناني", payType: "monthly", salary: "1000000", allowances: "0" });
    const run = await generatePayroll("2026-03", ACTOR);
    await approveRun(run!.id, APPROVER);
    await payRun(run!.id, APPROVER); // الدفع الأول: PAYROLL:<run>:<emp>

    const [salaryPayment] = await db()
      .select({ id: s.payrollAccountingEvents.id })
      .from(s.payrollAccountingEvents)
      .where(
        and(
          eq(s.payrollAccountingEvents.runId, run!.id),
          eq(s.payrollAccountingEvents.eventKind, "SALARY_PAYMENT"),
        ),
      );
    expect(salaryPayment).toBeTruthy();
    await returnSalaryPayment(
      {
        accountingEventId: Number(salaryPayment.id),
        returnedAt: baghdadToday(),
        reason: "إعادة راتب مثبتة للاختبار",
      },
      RETURN_APPROVER,
    );
    expect((await getRun(run!.id))?.status).toBe("approved");

    const repaid = await payRun(run!.id, APPROVER, {
      paymentMethod: "CASH",
      paymentDate: baghdadToday(),
    });
    expect(repaid!.status).toBe("paid");

    const outgoing = await db()
      .select()
      .from(s.accountingEntries)
      .where(eq(s.accountingEntries.entryType, "PAYMENT_OUT"));
    const incoming = await db()
      .select()
      .from(s.accountingEntries)
      .where(eq(s.accountingEntries.entryType, "PAYMENT_IN"));
    expect(outgoing).toHaveLength(2);
    expect(incoming).toHaveLength(1);
    const netCashOut =
      outgoing.reduce((acc, entry) => acc + Number(entry.amount), 0) -
      incoming.reduce((acc, entry) => acc + Number(entry.amount), 0);
    expect(netCashOut).toBe(1000000);
  });
});

describe("payrollService — فصل المهام (SOD-01/02)", () => {
  it("لا يجوز اعتماد مسيّر أنشأته بنفسك (مُعتمِد ≠ مُولِّد)", async () => {
    await createEmployee({ firstName: "حسن", lastName: "العامري", payType: "monthly", salary: "500000", allowances: "0" });
    const run = await generatePayroll("2026-04", ACTOR); // أنشأه ACTOR (id 1)
    await expect(approveRun(run!.id, ACTOR)).rejects.toThrow(); // اعتماد ذاتي مرفوض
    const approved = await approveRun(run!.id, APPROVER); // مُعتمِد آخر ينجح
    expect(approved!.status).toBe("approved");
    expect(Number(approved!.approvedBy)).toBe(2);
  });

  it("لا يجوز صرف مسيّر أنشأته بنفسك (دافع ≠ مُولِّد)", async () => {
    await createEmployee({ firstName: "عمّار", lastName: "الطائي", payType: "monthly", salary: "500000", allowances: "0" });
    const run = await generatePayroll("2026-05", ACTOR);
    await approveRun(run!.id, APPROVER);
    await expect(payRun(run!.id, ACTOR)).rejects.toThrow(); // صرف ذاتي مرفوض
    await expect(payRun(run!.id, NON_OWNER)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const paid = await payRun(run!.id, APPROVER);
    expect(paid!.status).toBe("paid");
    expect(Number(paid!.paidBy)).toBe(2);
  });
});

describe("payrollRouter: GAP-24 myPayslip self-service", () => {
  it("rejects DRAFT payslips and allows logged in user to fetch their own APPROVED payslip", async () => {
    const emp = await createEmployee({
      firstName: "أحمد",
      lastName: "الزبيدي",
      payType: "monthly",
      salary: "800000",
      allowances: "100000",
    });
    await db().update(s.employees).set({ userId: 3 }).where(eq(s.employees.id, emp!.id));
    const run = await generatePayroll("2026-06", ACTOR);

    const caller = appRouter.createCaller({
      user: { id: 3, role: "cashier" } as any,
      req: {} as any,
      res: {} as any,
    });

    await expect(caller.payroll.myPayslip({ runId: Number(run!.id) })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    await approveRun(Number(run!.id), APPROVER);
    const res = await caller.payroll.myPayslip({ runId: Number(run!.id) });
    expect(res.employee.firstName).toBe("أحمد");
    expect(res.item.runId).toBe(run!.id);
    expect(Number(res.item.net)).toBe(900000);
  });
});

describe("payrollService: GAP-04 Drawer vs Treasury settlement", () => {
  it("pays payroll run using drawer cash when shift is OPEN", async () => {
    const emp = await createEmployee({
      firstName: "حيدر",
      lastName: "اللامي",
      payType: "monthly",
      salary: "600000",
      allowances: "0",
    });
    await db().update(s.employees).set({ branchId: 1 }).where(eq(s.employees.id, emp!.id));

    await db().insert(s.shifts).values({
      id: 501,
      branchId: 1,
      userId: 2,
      status: "OPEN",
      startedAt: new Date(),
    }).onDuplicateKeyUpdate({ set: { status: "OPEN" } });

    await db().insert(s.receipts).values({
      id: 5011,
      branchId: 1,
      shiftId: 501,
      cashBucket: "DRAWER",
      direction: "IN",
      amount: "2000000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: 2,
      approvedAt: new Date(),
      createdBy: 2,
    }).onDuplicateKeyUpdate({ set: { amount: "2000000.00" } });

    const run = await generatePayroll("2026-07", ACTOR);
    await approveRun(run!.id, APPROVER);

    const paid = await payRun(run!.id, APPROVER, {
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      shiftId: 501,
    });
    expect(paid!.status).toBe("paid");

    const [receipt] = await db()
      .select()
      .from(s.receipts)
      .where(and(eq(s.receipts.shiftId, 501), eq(s.receipts.direction, "OUT")));
    expect(receipt).toBeDefined();
    expect(receipt.cashBucket).toBe("DRAWER");
    expect(receipt.shiftId).toBe(501);

    const [entry] = await db()
      .select()
      .from(s.accountingEntries)
      .where(and(eq(s.accountingEntries.entryType, "PAYMENT_OUT"), eq(s.accountingEntries.receiptId, receipt.id)));
    expect(entry).toBeDefined();
    expect(Number(entry.amount)).toBe(600000);
  });

  it("rejects drawer payout when shiftId is missing", async () => {
    const emp = await createEmployee({
      firstName: "كرار",
      lastName: "الساعدي",
      payType: "monthly",
      salary: "400000",
      allowances: "0",
    });
    await db().update(s.employees).set({ branchId: 1 }).where(eq(s.employees.id, emp!.id));
    const run = await generatePayroll("2026-08", ACTOR);
    await approveRun(run!.id, APPROVER);

    await expect(
      payRun(run!.id, APPROVER, {
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("rejects drawer payout when shift is CLOSED", async () => {
    const emp = await createEmployee({
      firstName: "ياسر",
      lastName: "الشمري",
      payType: "monthly",
      salary: "400000",
      allowances: "0",
    });
    await db().update(s.employees).set({ branchId: 1 }).where(eq(s.employees.id, emp!.id));

    await db().insert(s.shifts).values({
      id: 502,
      branchId: 1,
      userId: 2,
      status: "CLOSED",
      startedAt: new Date(),
      closedAt: new Date(),
    }).onDuplicateKeyUpdate({ set: { status: "CLOSED" } });

    const run = await generatePayroll("2026-09", ACTOR);
    await approveRun(run!.id, APPROVER);

    await expect(
      payRun(run!.id, APPROVER, {
        paymentMethod: "CASH",
        cashBucket: "DRAWER",
        shiftId: 502,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("payrollService: GAP-03 Spot bonuses inclusion in payroll run", () => {
  it("includes approved spot bonus with PAYROLL_ADDITION into payroll run gross pay and marks PAID on settlement", async () => {
    const emp = await createEmployee({
      firstName: "حسين",
      lastName: "المالكي",
      payType: "monthly",
      salary: "1000000",
      allowances: "0",
    });
    await db().update(s.employees).set({ branchId: 1 }).where(eq(s.employees.id, emp!.id));

    const [ins] = await db().insert(s.employeeSpotBonuses).values({
      employeeId: emp!.id,
      branchId: 1,
      amount: "200000.00",
      reason: "مكافأة تميز فني",
      disbursementType: "PAYROLL_ADDITION",
      status: "APPROVED",
      createdById: 2,
      approvedById: 1,
      approvedAt: new Date("2026-08-15T12:00:00.000Z"),
    });
    const bonusId = Number(ins.insertId);

    const run = await generatePayroll("2026-08", ACTOR);
    expect(run).toBeDefined();

    const [bonusInDb] = await db().select().from(s.employeeSpotBonuses).where(eq(s.employeeSpotBonuses.id, bonusId));
    expect(bonusInDb.payrollRunId).toBe(run!.id);

    const [item] = await db().select().from(s.payrollItems).where(eq(s.payrollItems.employeeId, emp!.id));
    expect(Number(item.gross)).toBe(1000000);
    expect(Number(item.spotBonus)).toBe(200000);
    expect(Number(effectivePayrollItemGross(item))).toBe(1200000);
    expect(Number(item.net)).toBe(1200000);
    expect(item.note).toContain("مكافأة فورية");

    await approveRun(run!.id, APPROVER);

    await db().insert(s.receipts).values({
      id: 5031,
      branchId: 1,
      cashBucket: "TREASURY",
      direction: "IN",
      amount: "5000000.00",
      paymentMethod: "CASH",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      approvedBy: 2,
      approvedAt: new Date(),
      createdBy: 2,
    }).onDuplicateKeyUpdate({ set: { amount: "5000000.00" } });

    await payRun(run!.id, APPROVER, { paymentMethod: "CASH", cashBucket: "TREASURY" });

    const [settledBonus] = await db().select().from(s.employeeSpotBonuses).where(eq(s.employeeSpotBonuses.id, bonusId));
    expect(settledBonus.status).toBe("PAID");
    expect(settledBonus.paidAt).toBeDefined();
  });
});

