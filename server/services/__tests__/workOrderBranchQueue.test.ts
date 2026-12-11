/**
 * طابور الفرع (قرار المالك ١٩/٨) — الشاشات التشغيلية تعرض أوامر الفرع كلّها.
 *
 * موظّفةُ استقبالٍ لا ترى طلبات زميلتها كانت تعجز عن الردّ على زبونٍ يسأل عن طلبٍ استقبلته
 * الوردية السابقة. والعلمُ يُسقط **عزل الموظّف وحده**.
 *
 * الثوابت المحروسة — وأخطرُها الثاني:
 *  ① بلا العلم: الموظّف يرى ما أنشأه أو أُسنِد إليه فقط (السلوك القديم لم ينكسر).
 *  ② بالعلم: يرى أوامر زملائه **في فرعه** — و**لا يرى فرعاً آخر أبداً** (عزلُ الفرع حاكمٌ
 *     فوق العلم؛ لو أسقطه لصار العلمُ ثقبَ IDOR لا تيسيراً).
 *  ③ العلم يلزمه `workorders:FULL` — لا يكفي أن يطلبه العميل.
 *  ④ العدّادات تتبع نفس النطاق، وإلّا كذب الرقمُ فوق جدولٍ يعرض غيره.
 */
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import type { TrpcContext } from "../../context";
import { appRouter } from "../../routers";
import { getDb } from "../../db";
import { truncateTables } from "./__testUtils__";
import { ROLE_TEMPLATES } from "@shared/permissions";

const TABLES = [
  "idempotencyKeys", "accountingEntries", "receipts", "inventoryMovements",
  "workOrderMaterials", "workOrderImages", "workOrders",
  "invoiceItems", "invoices", "shifts", "customers", "branches", "users", "auditLogs",
];

function db() {
  const d = getDb();
  if (!d) throw new Error("DATABASE_URL not set");
  return d;
}

/** قالب موظّف الاستقبال الحاكم — `workorders:FULL` (من shared/permissions). */
const RECEPTION_PERMS = { ...ROLE_TEMPLATES.cashier, sales: "READ", pos: "NONE" };
/** كاشير تجزئة بلا صلاحية أوامر شغل — لإثبات أنّ العلم لا يُفتح لمن لا يملكها. */
const RETAIL_PERMS = { ...ROLE_TEMPLATES.cashier, workorders: "READ" };

function ctxFor(id: number, perms: unknown, branchId = 1): TrpcContext {
  return {
    req: { headers: {} } as unknown as TrpcContext["req"],
    res: {} as unknown as TrpcContext["res"],
    user: {
      id, role: "cashier", branchId, name: `u${id}`, email: `u${id}@t.test`,
      isActive: true, permissionsOverride: perms,
    } as unknown as TrpcContext["user"],
  };
}
const caller = (id: number, perms: unknown, branchId = 1) =>
  appRouter.createCaller(ctxFor(id, perms, branchId));

async function workOrder(orderNumber: string, branchId: number, createdBy: number) {
  await db().insert(s.workOrders).values({
    orderNumber, branchId, customerId: 1, title: orderNumber,
    quantity: 1, salePrice: "1000.00", status: "RECEIVED", createdBy,
  } as never);
}

beforeEach(async () => {
  await truncateTables(TABLES);
  const d = db();
  await d.insert(s.branches).values([
    { id: 1, name: "الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES" },
  ]);
  await d.insert(s.users).values([
    { id: 10, openId: "sara", name: "سارة", email: "sara@t.test", role: "cashier", loginMethod: "local", branchId: 1 },
    { id: 11, openId: "hind", name: "هند", email: "hind@t.test", role: "cashier", loginMethod: "local", branchId: 1 },
    { id: 12, openId: "other", name: "موظف فرع آخر", email: "o@t.test", role: "cashier", loginMethod: "local", branchId: 2 },
  ]);
  await d.insert(s.customers).values([{ id: 1, name: "عميل", currentBalance: "0.00" }]);

  await workOrder("WO-SARA", 1, 10);   // أنشأتْه سارة
  await workOrder("WO-HIND", 1, 11);   // أنشأتْه زميلتُها في نفس الفرع
  await workOrder("WO-OTHER", 2, 12);  // فرعٌ آخر — لا يجوز أن يظهر أبداً
});

const numbers = (rows: unknown) =>
  (rows as { orderNumber: string }[]).map((r) => r.orderNumber).sort();

describe("طابور الفرع", () => {
  it("canonical OWN remains enforced for branch and unassigned queue flags and matching counts", async () => {
    await db().update(s.workOrders).set({ assignedTo: 11 }).where(eq(s.workOrders.orderNumber, "WO-HIND"));
    const ctx = ctxFor(10, RECEPTION_PERMS);
    ctx.user!.operationPolicyEnabled = true;
    ctx.user!.resolvedOperationPolicy = { version: 1, grants: { "operation.workOrders.list": true, "operation.workOrders.counts": true },
      recordScopes: { "operation.workOrders.list": "OWN", "operation.workOrders.counts": "OWN" } };
    const own = appRouter.createCaller(ctx);
    expect(numbers(await own.workOrders.list({ branchQueue: true }))).toEqual(["WO-SARA"]);
    expect(numbers(await own.workOrders.list({ unassignedOnly: true }))).toEqual(["WO-SARA"]);
    expect((await own.workOrders.counts({ branchQueue: true })).received).toBe(1);
    ctx.user!.resolvedOperationPolicy.recordScopes = { "operation.workOrders.list": "BRANCH", "operation.workOrders.counts": "BRANCH" };
    const branch = appRouter.createCaller(ctx);
    expect(numbers(await branch.workOrders.list({ branchQueue: true }))).toEqual(["WO-HIND", "WO-SARA"]);
    expect((await branch.workOrders.counts({ branchQueue: true })).received).toBe(2);
  });
  it("⭐ ① بلا العلم: سارة ترى ما أنشأته وحده", async () => {
    const rows = await caller(10, RECEPTION_PERMS).workOrders.list({} as never);
    expect(numbers(rows)).toEqual(["WO-SARA"]);
  });

  it("⭐ ② بالعلم: ترى طلب زميلتها — ولا ترى الفرع الآخر أبداً", async () => {
    const rows = await caller(10, RECEPTION_PERMS).workOrders.list({ branchQueue: true } as never);
    expect(numbers(rows)).toEqual(["WO-HIND", "WO-SARA"]);
    // عزلُ الفرع حاكمٌ فوق العلم — لو سقط لصار العلمُ ثقبَ IDOR.
    expect(numbers(rows)).not.toContain("WO-OTHER");
  });

  it("⭐ ② (مرآة): موظّف الفرع الآخر لا يرى الفرع الأوّل ولو طلب العلم", async () => {
    const rows = await caller(12, RECEPTION_PERMS, 2).workOrders.list({ branchQueue: true } as never);
    expect(numbers(rows)).toEqual(["WO-OTHER"]);
  });

  it("⭐ ③ العلم يلزمه workorders:FULL — لا يكفي طلبُ العميل", async () => {
    // كاشير تجزئة بـ`workorders:READ` يقرأ الوحدة لكنّه ليس مشغّل المحطّة.
    const rows = await caller(10, RETAIL_PERMS).workOrders.list({ branchQueue: true } as never);
    expect(numbers(rows)).toEqual(["WO-SARA"]);
  });

  it("⭐ ④ العدّادات تتبع نفس النطاق — لا رقمٌ فوق جدولٍ يعرض غيره", async () => {
    const own = await caller(10, RECEPTION_PERMS).workOrders.counts({} as never);
    const branch = await caller(10, RECEPTION_PERMS).workOrders.counts({ branchQueue: true } as never);
    expect(own.received).toBe(1);
    expect(branch.received).toBe(2);
    // والمرآة: عدّادُ الطابور = طول قائمته بالضبط.
    const rows = await caller(10, RECEPTION_PERMS).workOrders.list({ branchQueue: true } as never);
    expect(branch.received).toBe((rows as unknown[]).length);
  });

  it("المشرف يرى الفرع كلّه بالعلم وبدونه (نطاقُه أصلاً كذلك)", async () => {
    const mgrCtx = {
      req: { headers: {} } as unknown as TrpcContext["req"],
      res: {} as unknown as TrpcContext["res"],
      user: { id: 13, role: "manager", branchId: 1, name: "م", email: "m@t.test", isActive: true } as unknown as TrpcContext["user"],
    };
    const mgr = appRouter.createCaller(mgrCtx);
    expect(numbers(await mgr.workOrders.list({} as never))).toEqual(["WO-HIND", "WO-SARA"]);
    expect(numbers(await mgr.workOrders.list({ branchQueue: true } as never))).toEqual(["WO-HIND", "WO-SARA"]);
  });

  it("صفر تسريبٍ عبر العدّادات: مجموع الفرع لا يشمل صفوف فرعٍ آخر", async () => {
    const total = (await db().select({ n: sql<number>`COUNT(*)` }).from(s.workOrders))[0];
    expect(Number(total.n)).toBe(3); // الثلاثة موجودةٌ في القاعدة…
    const branch = await caller(10, RECEPTION_PERMS).workOrders.counts({ branchQueue: true } as never);
    const all = branch.received + branch.inProgress + branch.ready + branch.delivered + branch.cancelled;
    expect(all).toBe(2); // …ولا يُحصى منها إلا فرعُها
  });

  it("فني المطبعة والمنفذ في مصفوفة الصلاحيات الموحدة يرى الطابور ويسحب وينفذ وينقل للمراحل ويجهز للتسليم", async () => {
    await db().insert(s.users).values([
      {
        id: 20,
        openId: "tech1",
        name: "فني المطبعة",
        email: "tech1@t.test",
        role: "print_operator",
        loginMethod: "local",
        branchId: 1,
      },
    ]);
    const { resolveOperationPolicy } = await import("@shared/operationPermissions");
    const resolvedPolicy = resolveOperationPolicy(
      "print_operator",
      ROLE_TEMPLATES.print_operator,
      {
        version: 1,
        grants: {
          "operation.workOrders.start": true,
          "operation.workOrders.markReady": true,
        },
        recordScopes: {
          "operation.workOrders.list": "OWN",
          "operation.workOrders.counts": "OWN",
        },
      },
    );
    const techCtx: TrpcContext = {
      req: { headers: {} } as unknown as TrpcContext["req"],
      res: {} as unknown as TrpcContext["res"],
      user: {
        id: 20,
        role: "print_operator",
        branchId: 1,
        name: "فني المطبعة",
        email: "tech1@t.test",
        isActive: true,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: resolvedPolicy,
      } as unknown as TrpcContext["user"],
    };
    const tech = appRouter.createCaller(techCtx);

    // 1. يرى كل طلبات الفرع في لوحة أوامر الشغل وعبر الطابور المشترك في محطة فني المطبعة
    expect(numbers(await tech.workOrders.list({ branchQueue: true }))).toEqual(["WO-HIND", "WO-SARA"]);
    expect(numbers(await tech.workOrders.list({ unassignedOnly: true }))).toEqual(["WO-HIND", "WO-SARA"]);
    expect((await tech.workOrders.counts({ branchQueue: true })).received).toBe(2);

    // 2. تبويب «طلباتي» فارغ قبل السحب لأنه لم ينشئ ولم يُسند إليه شيء بعد
    expect(numbers(await tech.workOrders.list({}))).toEqual([]);

    // 3. يسحب الطلب WO-SARA من الطابور المشترك
    const saraRow = (await tech.workOrders.list({ unassignedOnly: true })).find((r) => r.orderNumber === "WO-SARA")!;
    await tech.workOrders.claim({ workOrderId: saraRow.id });

    // 4. بعد السحب يظهر في «طلباتي» ويختفي من «غير المسند»
    expect(numbers(await tech.workOrders.list({}))).toEqual(["WO-SARA"]);
    expect(numbers(await tech.workOrders.list({ unassignedOnly: true }))).toEqual(["WO-HIND"]);

    // 5. يبدأ التنفيذ، يغير إشارة المرحلة (الكانبان)، ويجهز الطلب للتسليم
    await tech.workOrders.start({ workOrderId: saraRow.id, confirmZeroMaterials: true });
    await tech.workOrders.setKanbanState({ workOrderId: saraRow.id, kanbanState: "READY" });
    await tech.workOrders.markReady({ workOrderId: saraRow.id });

    const updated = await tech.workOrders.get({ workOrderId: saraRow.id });
    expect(updated.status).toBe("READY");
    expect(updated.assignedTo).toBe(20);

    // 6. سحب صلاحية السحب/الإعادة في القاعدة بعد إنشاء الجلسة يُرفض داخل المعاملة (assertOperationAuthorityTx)
    const hindRow = (await tech.workOrders.list({ unassignedOnly: true })).find((r) => r.orderNumber === "WO-HIND")!;
    await db()
      .update(s.users)
      .set({
        operationPolicy: {
          version: 1,
          grants: {
            "operation.workOrders.claim": false,
            "operation.workOrders.release": false,
          },
        },
      })
      .where(eq(s.users.id, 20));
    await expect(tech.workOrders.claim({ workOrderId: hindRow.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("حسابات مدير النظام غير المالك والمحاسبة ومشغّل المحطة تفتح تفاصيل وتسلسل أوامر الشغل في لوحتها بينما يظل القارئ المقيّد بـ OWN معزولاً", async () => {
    const { resolveOperationPolicy } = await import("@shared/operationPermissions");
    const { buildDefaultRoleOperationPolicy } = await import("@shared/roleOperationPresets");
    const allRows = await db().select({ id: s.workOrders.id, orderNumber: s.workOrders.orderNumber }).from(s.workOrders);
    const hindWo = allRows.find((r) => r.orderNumber === "WO-HIND")!;
    const otherBranchWo = allRows.find((r) => r.orderNumber === "WO-OTHER")!;

    // 1. مدير النظام غير المالك (مثل حساب «مروة خليل»): يرى اللوحة ويفتح تفاصيل وتسلسل أي أمر شغل
    const adminDefault = buildDefaultRoleOperationPolicy("admin", "admin", ROLE_TEMPLATES.admin);
    const marwaPolicy = resolveOperationPolicy("admin", ROLE_TEMPLATES.admin, adminDefault, null, null);
    const marwaCaller = appRouter.createCaller({
      req: { headers: {} } as unknown as TrpcContext["req"],
      res: {} as unknown as TrpcContext["res"],
      sessionId: null,
      nativeClientId: null,
      user: {
        id: 31,
        role: "admin",
        isOwner: false,
        branchId: 1,
        name: "مروة خليل",
        email: "marwa@t.test",
        isActive: true,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: marwaPolicy,
      } as unknown as TrpcContext["user"],
    });
    const marwaDetail = await marwaCaller.workOrders.get({ workOrderId: hindWo.id });
    expect(marwaDetail?.orderNumber).toBe("WO-HIND");
    await expect(marwaCaller.workOrders.timeline({ workOrderId: hindWo.id })).resolves.toEqual([]);
    await expect(marwaCaller.workOrders.eventTimeline({ workOrderId: hindWo.id })).resolves.toEqual([]);

    // 2. حساب محاسبة بسياسة محفوظة مسبقاً (مثل حساب «تغريد» مع workOrders.list=BRANCH قبل إضافة نطاق get)
    const accountantDefault = buildDefaultRoleOperationPolicy("accountant", "accountant", ROLE_TEMPLATES.accountant);
    const taghreedPolicy = resolveOperationPolicy(
      "accountant",
      ROLE_TEMPLATES.accountant,
      accountantDefault,
      {
        version: 1,
        grants: {
          "operation.workOrders.list": true,
          "operation.workOrders.counts": true,
          "operation.workOrders.get": true,
          "operation.workOrders.timeline": true,
          "operation.workOrders.eventTimeline": true,
        },
        recordScopes: {
          "operation.workOrders.list": "BRANCH",
          "operation.workOrders.counts": "BRANCH",
        },
      },
      null,
    );
    const taghreedCaller = appRouter.createCaller({
      req: { headers: {} } as unknown as TrpcContext["req"],
      res: {} as unknown as TrpcContext["res"],
      sessionId: null,
      nativeClientId: null,
      user: {
        id: 32,
        role: "accountant",
        isOwner: false,
        branchId: 1,
        name: "تغريد",
        email: "taghreed@t.test",
        isActive: true,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: taghreedPolicy,
      } as unknown as TrpcContext["user"],
    });
    const taghreedDetail = await taghreedCaller.workOrders.get({ workOrderId: hindWo.id });
    expect(taghreedDetail?.orderNumber).toBe("WO-HIND");
    await expect(taghreedCaller.workOrders.timeline({ workOrderId: hindWo.id })).resolves.toEqual([]);
    await expect(taghreedCaller.workOrders.eventTimeline({ workOrderId: hindWo.id })).resolves.toEqual([]);
    // عزل الفرع يبقى حاكماً على غير الأدمن: أمر الفرع الآخر يُرجع null ولا يتسرّب
    expect(await taghreedCaller.workOrders.get({ workOrderId: otherBranchWo.id })).toBeNull();

    // 3. القارئ المقيّد بـ OWN فقط بلا صلاحية تشغيل المحطة (workorders:READ + OWN) يُحجب بـ FORBIDDEN
    const restrictedReader = appRouter.createCaller({
      req: { headers: {} } as unknown as TrpcContext["req"],
      res: {} as unknown as TrpcContext["res"],
      sessionId: null,
      nativeClientId: null,
      user: {
        id: 10,
        role: "cashier",
        isOwner: false,
        branchId: 1,
        name: "سارة",
        email: "sara@t.test",
        isActive: true,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: {
          version: 1,
          grants: {
            "operation.workOrders.list": true,
            "operation.workOrders.get": true,
            "operation.workOrders.timeline": true,
            "operation.workOrders.eventTimeline": true,
          },
          recordScopes: {
            "operation.workOrders.list": "OWN",
            "operation.workOrders.get": "OWN",
            "operation.workOrders.timeline": "OWN",
            "operation.workOrders.eventTimeline": "OWN",
          },
        },
      } as unknown as TrpcContext["user"],
    });
    await expect(restrictedReader.workOrders.get({ workOrderId: hindWo.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(restrictedReader.workOrders.timeline({ workOrderId: hindWo.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(restrictedReader.workOrders.eventTimeline({ workOrderId: hindWo.id })).rejects.toMatchObject({ code: "FORBIDDEN" });

    // 4. تخصيص OWN صريح على workOrders.get يُحترم حتى لو كانت workOrders.list بنطاق BRANCH
    const explicitGetOwnPolicy = resolveOperationPolicy(
      "accountant",
      ROLE_TEMPLATES.accountant,
      accountantDefault,
      {
        version: 1,
        grants: {
          "operation.workOrders.list": true,
          "operation.workOrders.get": true,
          "operation.workOrders.timeline": true,
        },
        recordScopes: {
          "operation.workOrders.list": "BRANCH",
          "operation.workOrders.get": "OWN",
        },
      },
      null,
    );
    const explicitGetOwnCaller = appRouter.createCaller({
      req: { headers: {} } as unknown as TrpcContext["req"],
      res: {} as unknown as TrpcContext["res"],
      sessionId: null,
      nativeClientId: null,
      user: {
        id: 33,
        role: "accountant",
        isOwner: false,
        branchId: 1,
        name: "مقيد بالتفاصيل",
        email: "own-detail@t.test",
        isActive: true,
        operationPolicyEnabled: true,
        resolvedOperationPolicy: explicitGetOwnPolicy,
      } as unknown as TrpcContext["user"],
    });
    expect(numbers(await explicitGetOwnCaller.workOrders.list({ branchQueue: true }))).toEqual(["WO-HIND", "WO-SARA"]);
    await expect(explicitGetOwnCaller.workOrders.get({ workOrderId: hindWo.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(explicitGetOwnCaller.workOrders.timeline({ workOrderId: hindWo.id })).resolves.toEqual([]);
  });
});
