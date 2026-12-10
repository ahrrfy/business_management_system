import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { assertValidExpenseDate, cancelExpense, createExpense } from "../expenseService";
import { closeShift, openShift } from "../shiftService";

const actor = { userId: 1, branchId: 1 };

const TABLES = [
  "accountingEntries",
  "receipts",
  "expenses",
  "inventoryMovements",
  "invoiceItems",
  "invoices",
  "shifts",
  "customers",
  "suppliers",
  "branches",
  "users",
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
    {
      id: 1,
      openId: "local_test",
      name: "admin",
      role: "admin",
      loginMethod: "local",
    },
    {
      id: 99,
      openId: "shift_custody_manager",
      name: "مدير استلام العهدة",
      role: "manager",
      loginMethod: "local",
      branchId: 1,
      isActive: true,
    },
  ]);
  // رصيد خزينة حقيقي يمول عهد الورديات والمصروفات الإدارية في اختبارات النجاح.
  await d.insert(s.receipts).values({
    branchId: 1,
    direction: "IN",
    amount: "20000000.00",
    paymentMethod: "CASH",
    cashBucket: "TREASURY",
    status: "COMPLETED",
    referenceNumber: "TEST-TREASURY-FUND",
    createdBy: 1,
  });
}

async function entries(type: string) {
  return db()
    .select()
    .from(s.accountingEntries)
    .where(eq(s.accountingEntries.entryType, type as any));
}

beforeEach(async () => {
  await reset();
  await seedBase();
});

describe("المصروفات اليومية", () => {
  it("createExpense: يولّد expense + receipt OUT + قيد PAYMENT_OUT", async () => {
    // shift-gate: المصاريف النقدية تستلزم وردية مفتوحة (تُملأ تلقائياً إن لم تُمرَّر).
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "150000" },
      actor,
    );
    const r = await createExpense(
      {
        branchId: 1,
        category: "RENT",
        amount: "150000",
        paymentMethod: "CASH",
        description: "إيجار شهر يونيو",
      },
      actor,
    );
    expect(r.expenseId).toBeGreaterThan(0);
    expect(r.receiptId).toBeGreaterThan(0);

    const exp = (
      await db().select().from(s.expenses).where(eq(s.expenses.id, r.expenseId))
    )[0];
    expect(exp.status).toBe("ACTIVE");
    expect(exp.amount).toBe("150000.00");
    expect(exp.category).toBe("RENT");
    expect(exp.paymentMethod).toBe("CASH");
    expect(Number(exp.receiptId)).toBe(r.receiptId);
    // الوردية تُملأ تلقائياً (لم نُمرّرها صراحةً).
    expect(Number(exp.shiftId)).toBe(shiftId);

    const rc = (
      await db().select().from(s.receipts).where(eq(s.receipts.id, r.receiptId))
    )[0];
    expect(rc.direction).toBe("OUT");
    expect(rc.amount).toBe("150000.00");
    expect(rc.status).toBe("COMPLETED");
    expect(Number(rc.shiftId)).toBe(shiftId);

    const out = await entries("PAYMENT_OUT");
    expect(out).toHaveLength(1);
    expect(out[0].amount).toBe("150000.00");
    expect(Number(out[0].receiptId)).toBe(r.receiptId);
  });

  it("createExpense على وردية مفتوحة: يربط الـshiftId ويخفّض النقد المتوقّع", async () => {
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "200000" },
      actor,
    );
    await createExpense(
      {
        branchId: 1,
        shiftId,
        category: "TRANSPORT",
        amount: "30000",
        paymentMethod: "CASH",
        description: "أجور توصيل",
      },
      actor,
    );
    // إغلاق الوردية: المتوقع = افتتاحي(200k) − صرف(30k) = 170k
    const closed = await closeShift({ shiftId, countedCash: "170000" }, actor);
    expect(closed.expectedCash).toBe("170000.00");
    expect(closed.variance).toBe("0.00");
  });

  it("مبلغ <= 0 يُرفض", async () => {
    await expect(
      createExpense(
        {
          branchId: 1,
          category: "OTHER",
          amount: "0",
          paymentMethod: "CASH",
          description: "x",
        },
        actor,
      ),
    ).rejects.toThrow();
    await expect(
      createExpense(
        {
          branchId: 1,
          category: "OTHER",
          amount: "-50",
          paymentMethod: "CASH",
          description: "x",
        },
        actor,
      ),
    ).rejects.toThrow();
  });

  it("فئة OTHER بلا وصف تُرفض", async () => {
    await expect(
      createExpense(
        {
          branchId: 1,
          category: "OTHER",
          amount: "100",
          paymentMethod: "CASH",
        },
        actor,
      ),
    ).rejects.toThrow();
  });

  it("رصيد درج غير كافٍ ⇒ rollback كامل بلا مصروف أو إيصال OUT أو قيد", async () => {
    await openShift({ branchId: 1, openingBalance: "0" }, actor);
    await expect(
      createExpense(
        {
          branchId: 1,
          category: "SUPPLIES",
          amount: "10",
          paymentMethod: "CASH",
          description: "اختبار عدم السالب",
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await db().select().from(s.expenses)).toHaveLength(0);
    const outs = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.direction, "OUT"));
    expect(outs).toHaveLength(0);
    expect(await entries("PAYMENT_OUT")).toHaveLength(0);
  });

  it("وردية مغلقة تُرفض", async () => {
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "0" },
      actor,
    );
    await closeShift({ shiftId, countedCash: "0" }, actor);
    await expect(
      createExpense(
        {
          branchId: 1,
          shiftId,
          category: "SUPPLIES",
          amount: "10",
          paymentMethod: "CASH",
        },
        actor,
      ),
    ).rejects.toThrow();
  });

  it("وردية فرع آخر تُرفض", async () => {
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "0" },
      actor,
    );
    await expect(
      createExpense(
        {
          branchId: 2,
          shiftId,
          category: "UTILITIES",
          amount: "10",
          paymentMethod: "CASH",
        },
        actor,
      ),
    ).rejects.toThrow();
  });

  it("cancelExpense: يُحوّل expense إلى CANCELLED + يعكس النقد + قيد PAYMENT_IN معاكس", async () => {
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "80000" },
      actor,
    );
    const r = await createExpense(
      {
        branchId: 1,
        shiftId,
        category: "MARKETING",
        amount: "80000",
        paymentMethod: "CASH",
      },
      actor,
    );

    await cancelExpense(r.expenseId, actor);

    const exp = (
      await db().select().from(s.expenses).where(eq(s.expenses.id, r.expenseId))
    )[0];
    expect(exp.status).toBe("CANCELLED");

    const origRc = (
      await db().select().from(s.receipts).where(eq(s.receipts.id, r.receiptId))
    )[0];
    expect(origRc.status).toBe("REVERSED");

    // قبض تعويضي IN يُلغي الأثر الصافي على الصندوق
    const inn = await db()
      .select()
      .from(s.receipts)
      .where(
        and(eq(s.receipts.direction, "IN"), eq(s.receipts.shiftId, shiftId)),
      );
    expect(inn).toHaveLength(1);
    expect(inn[0].amount).toBe("80000.00");
    expect(inn[0].paymentMethod).toBe("CASH");
    expect(Number(inn[0].shiftId)).toBe(shiftId);

    // G5 (١٩/٦/٢٦): قيد إلغاء = PAYMENT_IN موجب (متّسق مع cancelVoucher + يُحفظ تطابقه في cashReconcile).
    const cancelEntry = await entries("PAYMENT_IN");
    expect(cancelEntry).toHaveLength(1);
    expect(cancelEntry[0].amount).toBe("80000.00");
    // لا قيد ADJUST في cancelExpense بعد G5
    const adj = await entries("ADJUST");
    expect(adj).toHaveLength(0);

    // إغلاق الوردية: عهدة 80k بقيت كاملة لأن الصرف ألغي بالتعويض.
    const closed = await closeShift({ shiftId, countedCash: "80000" }, actor);
    expect(closed.expectedCash).toBe("80000.00");
    expect(closed.variance).toBe("0.00");
  });

  it("cancelExpense بعد إغلاق الوردية يعكس المصروف عبر خزينة الفرع (TREASURY) دون مساس بالوردية المغلقة", async () => {
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "100" },
      actor,
    );
    const r = await createExpense(
      {
        branchId: 1,
        shiftId,
        category: "RENT",
        amount: "100",
        paymentMethod: "CASH",
        description: "x",
      },
      actor,
    );
    await closeShift({ shiftId, countedCash: "0" }, actor);
    const cancelled = await cancelExpense(r.expenseId, actor);
    expect(cancelled.status).toBe("CANCELLED");
  });

  it("cancelExpense على مصروف ملغى يُرفض", async () => {
    await openShift({ branchId: 1, openingBalance: "50" }, actor); // shift-gate
    const r = await createExpense(
      {
        branchId: 1,
        category: "OTHER",
        amount: "50",
        paymentMethod: "CASH",
        description: "تجربة",
      },
      actor,
    );
    await cancelExpense(r.expenseId, actor);
    await expect(cancelExpense(r.expenseId, actor)).rejects.toThrow();
  });

  it("طلب مصروف غير نقدي (تحويل) لا يؤثر على نقد الصندوق قبل الاعتماد", async () => {
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "100000" },
      actor,
    );
    const created = await createExpense(
      {
        branchId: 1,
        shiftId,
        category: "UTILITIES",
        amount: "25000",
        paymentMethod: "TRANSFER",
        description: "كهرباء",
      },
      actor,
    );
    expect(created).toMatchObject({
      status: "PENDING_APPROVAL",
      requiresApproval: true,
    });
    expect(
      await db()
        .select()
        .from(s.accountingEntries)
        .where(eq(s.accountingEntries.receiptId, Number(created.receiptId))),
    ).toHaveLength(0);
    const closed = await closeShift({ shiftId, countedCash: "100000" }, actor);
    expect(closed.expectedCash).toBe("100000.00"); // لم يتأثر النقد
    expect(closed.variance).toBe("0.00");
  });
});

/**
 * shift-gate-cash slice: المصاريف النقدية تَمسّ صندوق الوردية ⇒ لا تُحفَظ بـshiftId=null
 * وإلّا تختفي من Z-report (computeExpectedCash يفلتر بـeq(receipts.shiftId, shiftId)).
 * المصاريف غير النقدية (TRANSFER/CARD/WALLET/CHECK) لا تَمسّ الصندوق لكنها تبقى
 * طلبات اعتماد بلا أثر مالي حتى ينفذها المالك بالطريقة المختارة.
 */
describe("إنفاذ وردية المُنشئ للنثرية النقدية", () => {
  it("الموظف المخوّل بلا وردية ممولة يُرفض بلا أثر مالي", async () => {
    await db()
      .update(s.users)
      .set({ role: "cashier", branchId: 1 })
      .where(eq(s.users.id, actor.userId));
    await expect(
      createExpense(
        {
          branchId: 1,
          category: "TRANSPORT",
          amount: "20000",
          paymentMethod: "CASH",
          description: "أجور نقل",
        },
        { ...actor, role: "cashier" },
      ),
    ).rejects.toThrow(/درج وردية المُنشئ فقط/);

    // لا expense ولا receipt ولا قيد دفتري كُتب.
    const exps = await db().select().from(s.expenses);
    expect(exps).toHaveLength(0);
    const recs = await db()
      .select()
      .from(s.receipts)
      .where(eq(s.receipts.direction, "OUT"));
    expect(recs).toHaveLength(0);
    const entries = await db().select().from(s.accountingEntries);
    expect(entries).toHaveLength(0);
  });

  it("مصروف نقدي مع وردية مفتوحة ⇒ يُملأ shiftId تلقائياً ويُخصم من Z-report", async () => {
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "500000" },
      actor,
    );
    const r = await createExpense(
      {
        branchId: 1,
        category: "SUPPLIES",
        amount: "75000",
        paymentMethod: "CASH",
        description: "حبر",
      },
      actor,
    );
    const exp = (
      await db().select().from(s.expenses).where(eq(s.expenses.id, r.expenseId))
    )[0];
    expect(Number(exp.shiftId)).toBe(shiftId);
    const rc = (
      await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.id, r.receiptId!))
    )[0];
    expect(Number(rc.shiftId)).toBe(shiftId);

    const closed = await closeShift({ shiftId, countedCash: "425000" }, actor);
    expect(closed.expectedCash).toBe("425000.00"); // 500k − 75k
    expect(closed.variance).toBe("0.00");
  });

  it("مصروف غير نقدي كبير (CHECK) بلا وردية ⇒ طلب اعتماد بلا قيد", async () => {
    const r = await createExpense(
      {
        branchId: 1,
        category: "RENT",
        amount: "1200000",
        paymentMethod: "CHECK",
        description: "إيجار سنوي بصكّ",
      },
      actor,
    );
    const exp = (
      await db().select().from(s.expenses).where(eq(s.expenses.id, r.expenseId))
    )[0];
    expect(exp.shiftId).toBeNull();
    expect(exp.paymentMethod).toBe("CHECK");
    expect(exp.status).toBe("PENDING_APPROVAL");
    const out = await entries("PAYMENT_OUT");
    expect(out).toHaveLength(0);
  });

  it("مصاريف نقدية متعدّدة كلها تَنعكس في Z-report (لا أحدها يَختفي)", async () => {
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "1000000" },
      actor,
    );
    await createExpense(
      {
        branchId: 1,
        category: "TRANSPORT",
        amount: "50000",
        paymentMethod: "CASH",
        description: "نقل",
      },
      actor,
    );
    await createExpense(
      {
        branchId: 1,
        category: "UTILITIES",
        amount: "30000",
        paymentMethod: "CASH",
        description: "كهرباء",
      },
      actor,
    );
    await createExpense(
      {
        branchId: 1,
        category: "MARKETING",
        amount: "20000",
        paymentMethod: "CASH",
        description: "إعلان",
      },
      actor,
    );
    // مصروف بنكي وسطها — لا يَخصم من النقد.
    await createExpense(
      {
        branchId: 1,
        category: "RENT",
        amount: "999999",
        paymentMethod: "TRANSFER",
        description: "إيجار",
      },
      actor,
    );

    const closed = await closeShift({ shiftId, countedCash: "900000" }, actor);
    expect(closed.expectedCash).toBe("900000.00"); // 1,000,000 − (50k+30k+20k)
    expect(closed.variance).toBe("0.00");
  });
});

/**
 * دورة الاعتماد الجديدة: لا سقوط إداري مباشر إلى الخزينة. طلب الخزينة يبقى
 * PENDING بلا أثر، والنثرية الصغيرة الفورية تتطلب درج المنشئ نفسه.
 */
describe("طلبات الخزينة وفصلها عن الدرج", () => {
  it("المصروف الكبير بلا وردية ⇒ طلب بلا bucket أو قيد", async () => {
    const r = await createExpense(
      {
        branchId: 1,
        category: "RENT",
        amount: "1000000",
        paymentMethod: "CASH",
        description: "إيجار طارئ",
      },
      { userId: 1, branchId: 1, role: "admin" },
    );
    const exp = (
      await db().select().from(s.expenses).where(eq(s.expenses.id, r.expenseId))
    )[0];
    expect(exp.shiftId).toBeNull();
    expect(exp.cashBucket).toBeNull();
    expect(exp.status).toBe("PENDING_APPROVAL");
    const rc = (
      await db()
        .select()
        .from(s.receipts)
        .where(eq(s.receipts.id, r.receiptId!))
    )[0];
    expect(rc.shiftId).toBeNull();
    expect(rc.cashBucket).toBeNull();
    expect(rc.status).toBe("PENDING");
    const out = await entries("PAYMENT_OUT");
    expect(out).toHaveLength(0);
  });

  it("manager بلا وردية لا يملك fallback للخزينة", async () => {
    await db().insert(s.users).values({
      id: 2,
      openId: "mgr",
      name: "مدير",
      role: "manager",
      loginMethod: "local",
      branchId: 1,
    });
    await expect(
      createExpense(
        {
          branchId: 1,
          category: "MAINTENANCE",
          amount: "75000",
          paymentMethod: "CASH",
          description: "إصلاح مضخّة",
        },
        { userId: 2, branchId: 1, role: "manager" },
      ),
    ).rejects.toThrow(/درج وردية المُنشئ فقط/);
  });

  it("manager مع وردية مفتوحة (يُغطّي كاشيراً) + CASH ⇒ shiftId=وردية، cashBucket=DRAWER", async () => {
    await db().insert(s.users).values({
      id: 2,
      openId: "mgr",
      name: "مدير",
      role: "manager",
      loginMethod: "local",
      branchId: 1,
    });
    const mgr = { userId: 2, branchId: 1, role: "manager" };
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "500000" },
      mgr,
    );
    const r = await createExpense(
      {
        branchId: 1,
        category: "SUPPLIES",
        amount: "50000",
        paymentMethod: "CASH",
        description: "حبر",
      },
      mgr,
    );
    const exp = (
      await db().select().from(s.expenses).where(eq(s.expenses.id, r.expenseId))
    )[0];
    expect(Number(exp.shiftId)).toBe(shiftId);
    expect(exp.cashBucket).toBe("DRAWER");
  });

  it("admin TREASURY لا يَدخل expectedCash لأي وردية كاشير (عزل كامل)", async () => {
    // كاشير يَفتح وردية بـ500k
    await db().insert(s.users).values({
      id: 2,
      openId: "csh",
      name: "كاشير",
      role: "cashier",
      loginMethod: "local",
      branchId: 1,
    });
    const cashier = { userId: 2, branchId: 1, role: "cashier" };
    const { shiftId } = await openShift(
      { branchId: 1, openingBalance: "500000" },
      cashier,
    );
    // admin يرفع طلب خزينة 100k؛ الطلب المعلّق لا يَدخل الدرج.
    const pending = await createExpense(
      {
        branchId: 1,
        category: "RENT",
        amount: "100000",
        paymentMethod: "CASH",
        cashSource: "TREASURY",
        description: "إيجار من خزينة الإدارة",
      },
      { userId: 1, branchId: 1, role: "admin" },
    );
    const exp = (
      await db()
        .select()
        .from(s.expenses)
        .where(eq(s.expenses.id, pending.expenseId))
    )[0];
    expect(exp.status).toBe("PENDING_APPROVAL");
    // الكاشير يُقفل: المتوقع = 500k (لم يَخصم منه الـ100k الإداري).
    const closed = await closeShift(
      { shiftId, countedCash: "500000" },
      cashier,
    );
    expect(closed.expectedCash).toBe("500000.00");
    expect(closed.variance).toBe("0.00");
  });

  describe("التحقق من صحة تاريخ المصروف (assertValidExpenseDate)", () => {
    it("يقبل تاريخاً صالحاً بصيغة YYYY-MM-DD", () => {
      expect(assertValidExpenseDate("2026-10-12")).toBe("2026-10-12");
    });

    it("يُعيد تاريخ اليوم عند غياب التاريخ أو تمريره فارغاً", () => {
      const today = new Date().toISOString().slice(0, 10);
      expect(assertValidExpenseDate(null)).toBe(today);
      expect(assertValidExpenseDate("")).toBe(today);
      expect(assertValidExpenseDate("   ")).toBe(today);
    });

    it("يرفض التواريخ غير المطابقة للصيغة (malformed) برمز BAD_REQUEST", () => {
      expect(() => assertValidExpenseDate("not-a-date")).toThrowError(/صيغة تاريخ المصروف غير صالحة/);
      expect(() => assertValidExpenseDate("12-10-2026")).toThrowError(/صيغة تاريخ المصروف غير صالحة/);
      expect(() => assertValidExpenseDate("2026/10/12")).toThrowError(/صيغة تاريخ المصروف غير صالحة/);
    });

    it("يرفض التواريخ المستحيلة تقويمياً برمز BAD_REQUEST", () => {
      expect(() => assertValidExpenseDate("2026-02-31")).toThrowError(/غير صالح تقويمياً/);
      expect(() => assertValidExpenseDate("2026-04-31")).toThrowError(/غير صالح تقويمياً/);
    });

    it("createExpense يرفض التاريخ المشوّه بـ BAD_REQUEST قبل الدخول في المعاملة أو فحص قفل الفترة", async () => {
      await expect(
        createExpense(
          {
            branchId: 1,
            category: "RENT",
            amount: "50000",
            paymentMethod: "CASH",
            expenseDate: "invalid-date-string",
          },
          actor,
        ),
      ).rejects.toThrowError(/صيغة تاريخ المصروف غير صالحة/);
    });
  });
});

