/**
 * كشف شركة التوصيل — مستند التسوية الموحّد (إطار المالك نسخة ٢، ١٩/٨).
 *
 * العقدة التي يفكّها، مُثبَتةً بالاختبار الأول: التوريد يشترط `parcelStatus = DELIVERED`،
 * وختمُ التسليم حصريٌّ ببوّابة المندوب (عضوية جهةٍ نشطة). وأغلب جهات التوصيل كيانُ بياناتٍ
 * **بلا حساب نظام** ⇒ لا سطر يُختَم مُسلَّماً ⇒ لا توريد ولا أجرة، والمال يعلق بلا مخرج.
 *
 * الثوابت المحروسة هنا:
 *  ① سطر الكشف يقود التسليم والتحصيل والتوريد معاً لجهةٍ **بلا حساب بوّابة**.
 *  ② رقم الكشف فريدٌ لكل جهة ⇒ إعادة إدخاله ترتدّ بدل مضاعفة القيود.
 *  ③ المسار الماليّ **واحد**: نتائج الكشف تطابق نتائج بوّابة المندوب حرفياً (ذمّة العميل
 *     تسقط، عهدة الجهة تُبرَّأ، النقد يدخل الدرج، الفاتورة تُسدَّد).
 *  ④ التحصيل الجزئيّ يُسجَّل كما وقع، والمتبقّي يبقى على العميل لا يُمحى.
 */
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { dispatchToDelivery } from "../delivery/dispatch";
import { dispatchInvoiceToDelivery } from "../delivery/dispatchInvoice";
import { dispatchInvoiceShipment } from "../delivery/shipments";
import { confirmConsignmentDelivery } from "../delivery/courier";
import { recordCompanyStatement, reverseCompanyStatementProof } from "../delivery/companyStatement";
import { updateConsignmentFee } from "../delivery/fees";
import { getDeliveryPartyStatement } from "../deliveryService";
import { recordDeliveryProof } from "./helpers/deliveryProofFixture";
import { recordDeliveryRemittance, reverseDeliveryRemittance } from "../delivery/remittance";
import { correctSale } from "../sale/correct";
import { postEntry } from "../ledgerService";
import { deliveryFeeAccrualIntent } from "../delivery/posting";
import { money, round2 } from "../money";
import { openShift } from "../shiftService";
import { checkoutReception } from "../receptionCheckoutService";

const TABLES = [
  "deliveryDocumentPrints", "deliveryDocumentSnapshots",
  "deliveryOutbox", "deliveryEvents", "deliveryLedgerEntries", "deliveryRemittanceLines",
  "deliveryCompanyStatementBatches", "deliveryCompanyStatements", "deliveryRemittances",
  "deliveryShipmentMembers", "deliveryConsignments", "fulfillmentRequestItems", "fulfillmentRequests", "deliveryPartyMembers", "deliveryParties",
  "orderPayments", "idempotencyKeys", "auditLogs", "accountingEntries", "receipts",
  "workOrderMaterials", "workOrders", "invoiceItems", "invoices",
  "inventoryMovements", "branchStock", "productPrices", "productUnits", "productVariants",
  "products", "shifts", "customers", "branches", "users",
];

const CASHIER = { userId: 2, branchId: 1, role: "cashier" };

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
async function seed() {
  const d = db();
  await d.insert(s.branches).values([{ id: 1, name: "الرئيسي", code: "MAIN", type: "MAIN" }]);
  await d.insert(s.users).values([
    { id: 1, openId: "mgr", name: "مدير", email: "m@t.test", role: "manager", loginMethod: "local", branchId: 1 },
    { id: 2, openId: "rc1", name: "موظف", email: "r1@t.test", role: "cashier", loginMethod: "local", branchId: 1 },
  ]);
  await d.insert(s.customers).values([
    { id: 1, name: "عميل", phone: "+9647701234567", currentBalance: "0.00", creditLimit: null },
  ]);
  // ⭐ شركة توصيل **بلا أيّ حساب بوّابة** — الحالة الواقعية الغالبة التي كانت بلا مخرج.
  await d.insert(s.deliveryParties).values([
    { id: 1, name: "شركة التوصيل السريع", partyType: "COMPANY", currentBalance: "0.00", isActive: true },
  ]);
  await d.insert(s.products).values([{ id: 1, name: "دفتر" }]);
  await d.insert(s.productVariants).values([{ id: 1, productId: 1, sku: "NB-1", costPrice: "500.00" }]);
  await d.insert(s.productUnits).values([{ id: 1, variantId: 1, unitName: "قطعة", conversionFactor: 1, isBaseUnit: true }]);
  await d.insert(s.productPrices).values([{ productUnitId: 1, priceTier: "RETAIL", price: "1000.00" }]);
  await d.insert(s.branchStock).values([{ variantId: 1, branchId: 1, quantity: 500 }]);
}

/** أمر توصيلٍ جاهز بقيمة salePrice، بلا عربون ⇒ كلّه COD على الشركة. */
async function dispatchedOrder(reqId: string, salePrice: string, existingShiftId?: number) {
  const shiftId =
    existingShiftId ??
    (
      await openShift(
        { branchId: 1, openingBalance: "0", shiftType: "RECEPTION" },
        { userId: 2, branchId: 1 },
      )
    ).shiftId;
  const r = await checkoutReception({
    branchId: 1, shiftId, customerId: 1,
    paidAmount: "0", clientRequestId: reqId,
    workOrders: [{
      title: "طلب توصيل", quantity: 1, salePrice, materials: [],
      hasDelivery: true, deliveryAddress: "بغداد", deliveryPhone: "+9647701234567",
    }],
  }, CASHIER);
  const woId = r.workOrders[0].workOrderId;
  await db().update(s.workOrders).set({ status: "READY" }).where(eq(s.workOrders.id, woId));
  const d = await dispatchToDelivery({
    workOrderId: woId,
    partyId: 1,
    clientRequestId: `d-${reqId}`,
    externalTrackingRef: `TRACK-${reqId}`,
  }, CASHIER);
  return { workOrderId: woId, shiftId, consignmentId: d.consignmentId, invoiceId: d.invoiceId };
}

const balanceOf = async (id: number) =>
  Number((await db().select().from(s.customers).where(eq(s.customers.id, id)))[0].currentBalance);
const partyBalance = async () =>
  Number((await db().select().from(s.deliveryParties).where(eq(s.deliveryParties.id, 1)))[0].currentBalance);
const invoiceOf = async (id: number) =>
  (await db().select().from(s.invoices).where(eq(s.invoices.id, id)))[0];

async function companyStatementStateSnapshot(consignmentId: number, invoiceId: number) {
  const accounting = await db().select().from(s.accountingEntries).orderBy(s.accountingEntries.id);
  return {
    consignment: (await db().select().from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, consignmentId)))[0],
    invoice: await invoiceOf(invoiceId),
    customerBalance: await balanceOf(1),
    partyBalance: await partyBalance(),
    remittances: await db().select().from(s.deliveryRemittances).orderBy(s.deliveryRemittances.id),
    remittanceLines: await db().select().from(s.deliveryRemittanceLines).orderBy(s.deliveryRemittanceLines.id),
    statementHeaders: await db().select().from(s.deliveryCompanyStatements).orderBy(s.deliveryCompanyStatements.id),
    statementBatches: await db().select().from(s.deliveryCompanyStatementBatches).orderBy(s.deliveryCompanyStatementBatches.id),
    receipts: await db().select().from(s.receipts).orderBy(s.receipts.id),
    ledger: await db().select().from(s.deliveryLedgerEntries).orderBy(s.deliveryLedgerEntries.id),
    events: await db().select().from(s.deliveryEvents).orderBy(s.deliveryEvents.id),
    idempotency: await db().select().from(s.idempotencyKeys).orderBy(s.idempotencyKeys.id),
    payments: accounting.filter((entry) => entry.entryType === "PAYMENT_IN"),
  };
}

beforeEach(async () => {
  await reset();
  await seed();
});

describe("كشف شركة التوصيل — الدليل البديل عن بوّابة المندوب", () => {
  it.each(["CUSTOMER", "DELIVERY_PARTY"] as const)(
    "keeps proven cash in custody and assigns only the unproven remainder to %s",
    async (responsibility) => {
      const a = await dispatchedOrder(`mixed-${responsibility}`, "100.00");
      await recordDeliveryProof({ branchId: 1, partyId: 1, statementNumber: `PROOF-${responsibility}`,
        lines: [{ consignmentId: a.consignmentId, collectedAmount: "70.00" }],
        clientRequestId: `proof-mixed-${responsibility}` }, CASHIER);
      const input = { branchId: 1, partyId: 1, statementNumber: `REMIT-${responsibility}`,
        lines: [{ consignmentId: a.consignmentId, collectedAmount: "40.00", expectedDue: "100.00",
          expectedProven: "70.00", shortfallResponsibility: responsibility,
          ...(responsibility === "DELIVERY_PARTY" ? { shortfallReason: "OTHER" } : {}) }],
        countedCash: "40.00", clientRequestId: `mixed-remit-${responsibility}` };
      const result = await recordCompanyStatement(input, CASHIER);
      expect(result.collectedTotal).toBe("40.00");
      expect((await invoiceOf(a.invoiceId)).paidAmount).toBe(responsibility === "CUSTOMER" ? "70.00" : "100.00");
      expect(await balanceOf(1)).toBe(responsibility === "CUSTOMER" ? 30 : 0);
      expect(await partyBalance()).toBe(responsibility === "CUSTOMER" ? 30 : 60);
      const ledger = await db().select().from(s.deliveryLedgerEntries).where(eq(s.deliveryLedgerEntries.consignmentId, a.consignmentId));
      expect(ledger.filter((row) => row.entryType === "COD_COLLECTED").map((row) => row.amount)).toEqual(["70.00"]);
      expect(ledger.filter((row) => row.entryType === "COD_REMITTED").map((row) => row.amount)).toEqual(["40.00"]);
      expect(ledger.filter((row) => row.entryType === "SHORTFALL_ASSIGNED").map((row) => row.amount))
        .toEqual(responsibility === "CUSTOMER" ? [] : ["30.00"]);
      const event = (await db().select().from(s.deliveryEvents).where(eq(s.deliveryEvents.consignmentId, a.consignmentId)))
        .find((row) => row.eventType === "STATEMENT_DIFFERENCE");
      expect(event?.payload).toMatchObject({ dueBefore: "100.00", provenBefore: "70.00", remitted: "40.00",
        custodyRemaining: "30.00", customerRemaining: responsibility === "CUSTOMER" ? "30.00" : "0.00",
        partyShortfall: responsibility === "DELIVERY_PARTY" ? "30.00" : "0.00", shortfallResponsibility: responsibility });
      const after = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);
      expect(await recordCompanyStatement(input, CASHIER)).toMatchObject({ remittanceId: result.remittanceId, idempotentReplay: true });
      await expect(recordCompanyStatement({ ...input, lines: [{ ...input.lines[0],
        shortfallResponsibility: responsibility === "CUSTOMER" ? "DELIVERY_PARTY" : "CUSTOMER",
        shortfallReason: responsibility === "CUSTOMER" ? "OTHER" : undefined }] }, CASHIER)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(after);
    },
  );

  it("rejects stale or incomplete preview snapshots without leaving a statement or financial effects", async () => {
    const a = await dispatchedOrder("stale-statement-snapshot", "100.00");
    await recordDeliveryProof({ branchId: 1, partyId: 1, statementNumber: "STALE-PROOF",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "70.00" }], clientRequestId: "stale-proof-01" }, CASHIER);
    const before = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);
    const base = { branchId: 1, partyId: 1, statementNumber: "STALE-STMT", countedCash: "40.00",
      clientRequestId: "stale-statement-01" };
    for (const snapshot of [{ expectedDue: "99.00", expectedProven: "70.00" },
      { expectedDue: "100.00", expectedProven: "69.00" }, { expectedDue: "100.00" }]) {
      await expect(recordCompanyStatement({ ...base, lines: [{ consignmentId: a.consignmentId, collectedAmount: "40.00",
        shortfallResponsibility: "CUSTOMER", ...snapshot }] }, CASHIER)).rejects.toThrow();
      expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(before);
    }
  });

  it("rejects a partial or zero line without an explicit responsibility and both preview values", async () => {
    const a = await dispatchedOrder("missing-statement-evidence", "100.00");
    const before = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);
    for (const line of [
      { collectedAmount: "40.00", expectedDue: "100.00", expectedProven: "0.00" },
      { collectedAmount: "40.00", shortfallResponsibility: "CUSTOMER" as const },
      { collectedAmount: "0.00", expectedDue: "100.00", expectedProven: "0.00", zeroDeliveryConfirmed: true },
      { collectedAmount: "0.00", shortfallResponsibility: "CUSTOMER" as const, zeroDeliveryConfirmed: true },
    ]) {
      await expect(recordCompanyStatement({ branchId: 1, partyId: 1, statementNumber: "MISSING-EVIDENCE",
        lines: [{ consignmentId: a.consignmentId, ...line }], countedCash: line.collectedAmount,
        clientRequestId: "missing-statement-evidence" }, CASHIER)).rejects.toThrow(/مسؤولية|لقطة/);
      expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(before);
    }
  });

  it("does not create new custody for a historical parcel when an unmatched opening may cover it", async () => {
    const a = await dispatchedOrder("unmatched-opening-statement", "100.00");
    await db().insert(s.deliveryLedgerEntries).values({
      eventKey: "BACKFILL:PARTY:1:CASH_CUSTODY", partyId: 1, branchId: 1, entryType: "COD_COLLECTED",
      amount: "100.00", createdAt: new Date(Date.now() + 60_000),
    });
    const before = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);
    await expect(recordCompanyStatement({ branchId: 1, partyId: 1, statementNumber: "OPENING-AMBIGUOUS",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "100.00" }], countedCash: "100.00",
      clientRequestId: "unmatched-opening-statement" }, CASHIER)).rejects.toThrow(/افتتاحية/);
    expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(before);
  });

  it("blocks supplementary collection against an unmatched opening even after a prior delivery collection", async () => {
    const a = await dispatchedOrder("unmatched-opening-delivered", "100.00");
    await recordDeliveryProof({ branchId: 1, partyId: 1, statementNumber: "OPENING-PROOF",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "70.00" }], clientRequestId: "opening-proof" }, CASHIER);
    await db().insert(s.deliveryLedgerEntries).values({ eventKey: "BACKFILL:PARTY:1:CASH_CUSTODY",
      partyId: 1, branchId: 1, entryType: "COD_COLLECTED", amount: "100.00", createdAt: new Date(Date.now() + 60_000) });
    const before = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);
    await expect(recordCompanyStatement({ branchId: 1, partyId: 1, statementNumber: "OPENING-SUPPLEMENT",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "100.00" }], countedCash: "100.00",
      clientRequestId: "opening-supplement" }, CASHIER)).rejects.toThrow(/افتتاحية/);
    expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(before);
  });

  it("does not reuse a proof request id for money, but permits completion under a new id", async () => {
    const a = await dispatchedOrder("proof-then-money", "100.00");
    const proof = { branchId: 1, partyId: 1, statementNumber: "PROOF-THEN-MONEY", countedCash: "0.00",
      statementDate: "2026-11-05", attachmentUrl: "/statement-proof.pdf", notes: "إثبات التسليم",
      shiftType: "RECEPTION" as const, targetShiftId: a.shiftId,
      clientRequestId: "same-proof-request", lines: [{ consignmentId: a.consignmentId, collectedAmount: "0.00",
        shortfallResponsibility: "CUSTOMER" as const, expectedDue: "100.00", expectedProven: "0.00", zeroDeliveryConfirmed: true }] };
    await recordCompanyStatement(proof, CASHIER);
    const before = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);
    expect(await recordCompanyStatement(proof, CASHIER)).toMatchObject({ idempotentReplay: true });
    expect(before.events.find((event) => event.eventType === "STATEMENT_DIFFERENCE")?.payload)
      .toMatchObject({ source: "COMPANY_STATEMENT", cashSourceUsed: false, statementDate: proof.statementDate,
        attachmentUrl: proof.attachmentUrl, notes: proof.notes, requestedTargetShiftId: a.shiftId });
    for (const changed of [{ notes: "تعديل الملاحظة" }, { statementDate: "2026-11-04" },
      { attachmentUrl: "/other.pdf" }, { shiftType: "RETAIL" as const }, { targetShiftId: a.shiftId + 1 },
      { appendToStatement: true }]) {
      await expect(recordCompanyStatement({ ...proof, ...changed }, CASHIER)).rejects.toThrow();
      expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(before);
    }
    const completion = { ...proof, lines: [{ consignmentId: a.consignmentId, collectedAmount: "100.00" }], countedCash: "100.00" };
    await expect(recordCompanyStatement(completion, CASHIER)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(before);
    await expect(recordCompanyStatement({ ...completion, clientRequestId: "new-money-request" }, CASHIER))
      .resolves.toMatchObject({ collectedTotal: "100.00" });
  });

  it("does not reuse a completed money request id for proof", async () => {
    const a = await dispatchedOrder("money-then-proof", "100.00");
    const input = { branchId: 1, partyId: 1, statementNumber: "MONEY-THEN-PROOF", countedCash: "100.00",
      clientRequestId: "same-money-request", lines: [{ consignmentId: a.consignmentId, collectedAmount: "100.00" }] };
    await recordCompanyStatement(input, CASHIER);
    const before = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);
    await expect(recordCompanyStatement({ ...input, countedCash: "0.00",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "0.00" }] }, CASHIER)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(before);
  });
  it("يرفض إغلاق مطالبة صفرية لا تطابق فاتورة ما زالت مستحقة حتى في كشف الإثبات", async () => {
    const a = await dispatchedOrder("stmt-zero-claim-mismatch", "20000.00");
    await db().update(s.deliveryConsignments).set({ codAmount: "0.00" })
      .where(eq(s.deliveryConsignments.id, a.consignmentId));
    const before = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);
    await expect(recordCompanyStatement({ branchId: 1, partyId: 1, statementNumber: "ZERO-MISMATCH",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "0.00", zeroDeliveryConfirmed: true }], countedCash: "0.00",
      clientRequestId: "stmt-zero-claim-mismatch" }, CASHIER)).rejects.toThrow(/الفاتورة|مطالبة/);
    expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(before);
  });

  it("⭐ شركةٌ بلا حساب بوّابة: الكشف يثبت التسليم ويحصّل ويورّد في عمليةٍ واحدة", async () => {
    const a = await dispatchedOrder("st-1", "20000.00");
    expect(await balanceOf(1)).toBe(20000); // الذمّة على العميل حتى إثبات التحصيل
    expect(await partyBalance()).toBe(0); // لا عهدة نقدية قبل التحصيل

    const res = await recordCompanyStatement({
      branchId: 1, partyId: 1,
      statementNumber: "STMT-2026-08-19-001",
      statementDate: "2026-08-19",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "20000.00" }],
      countedCash: "20000.00",
      clientRequestId: "stmt-req-1",
    }, CASHIER);

    expect(res.deliveriesConfirmed).toBe(1); // الكشف هو ما أثبت التسليم
    expect(res.collectedTotal).toBe("20000.00");

    // الأثر الماليّ كاملاً — مطابقٌ لما تفعله بوّابة المندوب حرفياً:
    const cn = (await db().select().from(s.deliveryConsignments).where(eq(s.deliveryConsignments.id, a.consignmentId)))[0];
    expect(cn.parcelStatus).toBe("DELIVERED");
    expect(cn.moneyStatus).toBe("SETTLED");
    expect(await balanceOf(1)).toBe(0); // ذمّة العميل سقطت
    expect(await partyBalance()).toBe(0); // العهدة ارتفعت ثمّ أُبرئت بالتوريد
    expect((await invoiceOf(a.invoiceId)).status).toBe("PAID");

    // المستند يحمل دليله: رقم الكشف وتاريخه على سند التوريد.
    const rm = (await db().select().from(s.deliveryRemittances))[0];
    expect(rm.companyStatementNumber).toBe("STMT-2026-08-19-001");
    expect(rm.netRemitted).toBe("20000.00");

    // وأثرُ السلطة مدوَّنٌ في حدث التسليم (يُراجَع عند أيّ خلاف).
    const ev = (await db().select().from(s.deliveryEvents)
      .where(eq(s.deliveryEvents.consignmentId, a.consignmentId)))
      .find((e) => e.eventType === "DELIVERED");
    expect(JSON.stringify(ev?.payload ?? {})).toContain("COMPANY_STATEMENT");
  });

  it("⭐ ذرّية الكشف كاملة: فشل مطابقة النقد في آخر المسار يعيد التسليم والتحصيل والقيود كلّها", async () => {
    const a = await dispatchedOrder("st-atomic", "7000.00");
    const beforeAccounting = (await db().select().from(s.accountingEntries)).length;
    const beforeLedger = (await db().select().from(s.deliveryLedgerEntries)).length;
    const beforeEvents = (await db().select().from(s.deliveryEvents)).length;

    // ختمُ التسليم وتحصيلُ الفاتورة يسبقان حارس النقد المعدود منطقياً. تعمّدُ عدم المطابقة
    // يُفشل التوريد في آخر السلسلة، ويجب أن يعيد المعاملةُ الواحدة كلَّ ما سبقه.
    await expect(recordCompanyStatement({
      branchId: 1,
      partyId: 1,
      statementNumber: "ATOMIC-ROLLBACK-001",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "7000.00" }],
      countedCash: "6999.00",
      clientRequestId: "stmt-atomic-rollback-1",
    }, CASHIER)).rejects.toThrow();

    const cn = (await db().select().from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, a.consignmentId)))[0];
    expect(cn.parcelStatus).toBe("OUT_FOR_DELIVERY");
    expect(cn.courierDeliveredAt).toBeNull();
    expect(cn.collectedAmount).toBe("0.00");
    expect(cn.moneyStatus).toBe("UNSETTLED");
    expect((await invoiceOf(a.invoiceId)).paidAmount).toBe("0.00");
    expect(await balanceOf(1)).toBe(7000);
    expect(await partyBalance()).toBe(0);
    expect(await db().select().from(s.deliveryRemittances)).toHaveLength(0);
    expect(await db().select().from(s.accountingEntries)).toHaveLength(beforeAccounting);
    expect(await db().select().from(s.deliveryLedgerEntries)).toHaveLength(beforeLedger);
    expect(await db().select().from(s.deliveryEvents)).toHaveLength(beforeEvents);
  });

  it("عقد idempotency: إعادة الطلب المطابق تعيد replay بلا أثر ماليّ مكرّر", async () => {
    const a = await dispatchedOrder("st-idem-replay", "9000.00");
    const input = {
      branchId: 1,
      partyId: 1,
      statementNumber: "IDEM-REPLAY-001",
      statementDate: "2026-09-17",
      notes: "كشف مطابق لإعادة الإرسال",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "9000.00" }],
      countedCash: "9000.00",
      clientRequestId: "stmt-idem-replay-1",
    };

    const first = await recordCompanyStatement(input, CASHIER);
    const beforeReplay = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);

    const replay = await recordCompanyStatement(input, CASHIER);

    expect(replay).toMatchObject({
      remittanceId: first.remittanceId,
      remittanceNumber: first.remittanceNumber,
      statementNumber: input.statementNumber,
      deliveriesConfirmed: 0,
      collectedTotal: first.collectedTotal,
      netRemitted: first.netRemitted,
      idempotentReplay: true,
    });
    expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(beforeReplay);
  });

  it("عقد idempotency: تغيير payload مع المفتاح نفسه يرفض CONFLICT بلا أثر", async () => {
    const a = await dispatchedOrder("st-idem-conflict", "11000.00");
    const input = {
      branchId: 1,
      partyId: 1,
      statementNumber: "IDEM-CONFLICT-001",
      statementDate: "2026-09-17",
      notes: "الحمولة الأصلية",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "11000.00" }],
      countedCash: "11000.00",
      clientRequestId: "stmt-idem-conflict-1",
    };

    await recordCompanyStatement(input, CASHIER);
    const beforeConflict = await companyStatementStateSnapshot(a.consignmentId, a.invoiceId);

    await expect(recordCompanyStatement({
      ...input,
      notes: "حمولة مختلفة بالمفتاح نفسه",
    }, CASHIER)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/بحمولةٍ مختلفة/),
    });

    expect(await companyStatementStateSnapshot(a.consignmentId, a.invoiceId)).toEqual(beforeConflict);
  });

  it("⭐ إعادة إدخال الكشف نفسه ترتدّ — لا قيود مضاعفة", async () => {
    const a = await dispatchedOrder("st-2", "15000.00");
    const line = [{ consignmentId: a.consignmentId, collectedAmount: "15000.00" }];

    await recordCompanyStatement({
      branchId: 1, partyId: 1, statementNumber: "DUP-001",
      lines: line, countedCash: "15000.00", clientRequestId: "stmt-req-2a",
    }, CASHIER);

    // مفتاحٌ تقنيّ مختلف عمداً (جهازٌ آخر/جلسةٌ أخرى) — يبقى رقم الكشف هو الحارس.
    await expect(recordCompanyStatement({
      branchId: 1, partyId: 1, statementNumber: "DUP-001",
      lines: line, countedCash: "15000.00", clientRequestId: "stmt-req-2b",
    }, CASHIER)).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await db().select().from(s.deliveryRemittances)).toHaveLength(1);
  });

  it("تحصيلٌ جزئيّ: كشفٌ ثانٍ بـ8,000 يُكمل 12,000 إلى 20,000 بأثرٍ ماليّ مترابط", async () => {
    const a = await dispatchedOrder("st-3", "20000.00");

    // Historical partial remittance fixture retained to verify supplementary collection compatibility.
    await recordDeliveryProof({
      branchId: 1, partyId: 1, statementNumber: "PART-001",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "12000.00" }],
      clientRequestId: "stmt-proof-3",
    }, CASHIER);
    await recordDeliveryRemittance({ branchId: 1, partyId: 1,
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "12000.00" }],
      countedCash: "12000.00", clientRequestId: "stmt-req-3",
      companyStatement: { statementNumber: "PART-001" },
    }, CASHIER);

    const cn = (await db().select().from(s.deliveryConsignments).where(eq(s.deliveryConsignments.id, a.consignmentId)))[0];
    expect(cn.collectedAmount).toBe("12000.00");
    expect(cn.moneyStatus).toBe("PARTIAL");
    const inv = await invoiceOf(a.invoiceId);
    expect(inv.paidAmount).toBe("12000.00");
    expect(await balanceOf(1)).toBe(8000); // المتبقّي لم يُمحَ — يبقى مطالَباً به

    const completion = await recordCompanyStatement({
      branchId: 1, partyId: 1, statementNumber: "PART-002",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "8000.00" }],
      countedCash: "8000.00", clientRequestId: "stmt-req-3-complete",
    }, CASHIER);

    expect(completion.deliveriesConfirmed).toBe(0); // التسليم مثبتٌ من الكشف الأول
    expect(completion.collectedTotal).toBe("8000.00"); // مبلغُ الكشف الثاني دلتا، لا إجماليٌّ تراكمي
    expect(completion.netRemitted).toBe("8000.00");

    const completedCn = (await db().select().from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, a.consignmentId)))[0];
    expect(completedCn.collectedAmount).toBe("20000.00");
    expect(completedCn.moneyStatus).toBe("SETTLED");
    expect(completedCn.status).toBe("DELIVERED");

    const completedInvoice = await invoiceOf(a.invoiceId);
    expect(completedInvoice.paidAmount).toBe("20000.00");
    expect(completedInvoice.status).toBe("PAID");
    expect(await balanceOf(1)).toBe(0);
    expect(await partyBalance()).toBe(0);

    const remittances = await db().select().from(s.deliveryRemittances);
    expect(remittances).toHaveLength(2);
    expect(remittances.map((r) => r.companyStatementNumber).sort()).toEqual(["PART-001", "PART-002"]);
    expect(round2(remittances.reduce((sum, r) => sum.plus(money(r.collectedTotal)), money(0))).toFixed(2)).toBe("20000.00");

    const cashReceipts = (await db().select().from(s.receipts))
      .filter((r) => r.direction === "IN" && (r.description ?? "").includes("توريد تحصيلات مندوب"));
    expect(cashReceipts).toHaveLength(2);
    expect(round2(cashReceipts.reduce((sum, r) => sum.plus(money(r.amount)), money(0))).toFixed(2)).toBe("20000.00");

    const ledger = await db().select().from(s.deliveryLedgerEntries);
    const collectedLedger = ledger.filter((e) => e.entryType === "COD_COLLECTED");
    const remittedLedger = ledger.filter((e) => e.entryType === "COD_REMITTED");
    expect(round2(collectedLedger.reduce((sum, e) => sum.plus(money(e.amount)), money(0))).toFixed(2)).toBe("20000.00");
    expect(round2(remittedLedger.reduce((sum, e) => sum.plus(money(e.amount)), money(0))).toFixed(2)).toBe("20000.00");

    const invoicePayments = (await db().select().from(s.accountingEntries))
      .filter((e) => e.invoiceId === a.invoiceId && e.entryType === "PAYMENT_IN");
    expect(round2(invoicePayments.reduce((sum, e) => sum.plus(money(e.amount)), money(0))).toFixed(2)).toBe("20000.00");
  });

  it("ذرّية التحصيل المتمِّم: فشل نقد الكشف الثاني يعيد كلّ أثرٍ إلى لقطة 12,000", async () => {
    const a = await dispatchedOrder("st-supp-atomic", "20000.00");

    await recordDeliveryProof({
      branchId: 1,
      partyId: 1,
      statementNumber: "SUPP-ATOMIC-001",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "12000.00" }],
      clientRequestId: "stmt-supp-proof-1",
    }, CASHIER);
    await recordDeliveryRemittance({ branchId: 1, partyId: 1,
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "12000.00" }],
      countedCash: "12000.00", clientRequestId: "stmt-supp-atomic-1",
      companyStatement: { statementNumber: "SUPP-ATOMIC-001" },
    }, CASHIER);

    const snapshotState = async () => ({
      consignment: (await db().select().from(s.deliveryConsignments)
        .where(eq(s.deliveryConsignments.id, a.consignmentId)))[0],
      invoice: await invoiceOf(a.invoiceId),
      customerBalance: await balanceOf(1),
      partyBalance: await partyBalance(),
      ledger: await db().select().from(s.deliveryLedgerEntries).orderBy(s.deliveryLedgerEntries.id),
      events: await db().select().from(s.deliveryEvents).orderBy(s.deliveryEvents.id),
      idempotency: await db().select().from(s.idempotencyKeys).orderBy(s.idempotencyKeys.id),
      remittances: await db().select().from(s.deliveryRemittances).orderBy(s.deliveryRemittances.id),
    });

    const beforeFailure = await snapshotState();
    expect(beforeFailure.consignment.collectedAmount).toBe("12000.00");
    expect(beforeFailure.consignment.moneyStatus).toBe("PARTIAL");
    expect(beforeFailure.invoice.paidAmount).toBe("12000.00");
    expect(beforeFailure.customerBalance).toBe(8000);
    expect(beforeFailure.partyBalance).toBe(0);

    await expect(recordCompanyStatement({
      branchId: 1,
      partyId: 1,
      statementNumber: "SUPP-ATOMIC-002",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "8000.00" }],
      countedCash: "7999.00",
      clientRequestId: "stmt-supp-atomic-2",
    }, CASHIER)).rejects.toThrow();

    expect(await snapshotState()).toEqual(beforeFailure);
  });

  it("يقبل الأجور والاستقطاعات الإضافية لشركة التوصيل مباشرةً من الكاشير بدون رمز مدير ويثبت مصروف التوصيل والصافي", async () => {
    const a = await dispatchedOrder("st-4", "10000.00");
    const res = await recordCompanyStatement({
      branchId: 1,
      partyId: 1,
      statementNumber: "DEDUCT-001",
      targetShiftId: a.shiftId,
      deductionsTotal: "1500.00",
      notes: "أجور توصيل إضافية مثبتة في كشف الشركة",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "10000.00" }],
      countedCash: "8500.00",
      clientRequestId: "stmt-req-4",
    }, CASHIER);
    expect(res.collectedTotal).toBe("10000.00");
    expect(res.deductionsTotal).toBe("1500.00");
    expect(res.netRemitted).toBe("8500.00");
    const stmt = await getDeliveryPartyStatement(1);
    expect(stmt?.openingBalance).toBe("0.00");
  });

  it("يدعم الكشف ذا الصافي السالب (الاستقطاع يتجاوز المُحصَّل) بقيد الرصيد لذمة الشركة أو صرفه فوراً من الدرج مع عكس كامل", async () => {
    const a = await dispatchedOrder("st-4b", "5000.00");
    // 1) قيد الرصيد المتبقي (1,000 د.ع) لذمة شركة التوصيل دون صرف نقد من الدرج الآن
    const resAccrued = await recordCompanyStatement({
      branchId: 1,
      partyId: 1,
      statementNumber: "DEDUCT-NETNEG-ACCRUE",
      targetShiftId: a.shiftId,
      deductionsTotal: "6000.00",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "5000.00" }],
      countedCash: "0.00",
      clientRequestId: "stmt-req-4b-accrue",
    }, CASHIER);
    expect(resAccrued.netRemitted).toBe("0.00");
    expect(resAccrued.unpaidFeesRemaining).toBe("1000.00");
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // عكس الكشف ذي الصافي السالب يعيد الرصيد والعهدة إلى الصفر دون انحراف shadowOpening
    await reverseDeliveryRemittance(
      { remittanceId: resAccrued.remittanceId!, reason: "اختبار عكس صافي سالب", clientRequestId: "rev-accrued-1" },
      { userId: 1, branchId: 1, role: "manager" },
    );
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // 2) صرف الفرق المتبقي (1,000 د.ع) فوراً من درج الوردية ثم عكسه بالكامل
    await db().insert(s.receipts).values({
      branchId: 1,
      shiftId: a.shiftId,
      direction: "IN",
      amount: "10000.00",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      partyType: "OTHER",
      referenceNumber: "SEED-NETNEG-DRAWER",
      description: "تغذية نقدية للدرج",
      createdBy: 2,
    });
    const resTopup = await recordCompanyStatement({
      branchId: 1,
      partyId: 1,
      statementNumber: "DEDUCT-NETNEG-TOPUP",
      targetShiftId: a.shiftId,
      deductionsTotal: "6000.00",
      payRemainingFeesFromShift: true,
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "5000.00" }],
      countedCash: "0.00",
      clientRequestId: "stmt-req-4b-topup",
    }, CASHIER);
    expect(resTopup.netRemitted).toBe("0.00");
    expect(resTopup.feeTopupPaid).toBe("1000.00");
    expect(resTopup.unpaidFeesRemaining).toBe("0.00");
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    await reverseDeliveryRemittance(
      { remittanceId: resTopup.remittanceId!, reason: "اختبار عكس REMIT_TOPUP", clientRequestId: "rev-topup-1" },
      { userId: 1, branchId: 1, role: "manager" },
    );
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");
  });

  it("سطرٌ لجهةٍ أخرى أو فرعٍ آخر ⇒ يُرفض قبل أيّ كتابة", async () => {
    const a = await dispatchedOrder("st-5", "5000.00");
    await db().insert(s.deliveryParties).values([
      { id: 2, name: "جهة أخرى", partyType: "COMPANY", currentBalance: "0.00", isActive: true },
    ]);

    await expect(recordCompanyStatement({
      branchId: 1, partyId: 2, statementNumber: "WRONG-PARTY",
      lines: [{ consignmentId: a.consignmentId, collectedAmount: "5000.00" }],
      countedCash: "5000.00", clientRequestId: "stmt-req-5",
    }, CASHIER)).rejects.toThrowError(/لا تخصّ هذه الجهة|لا تخص هذه الجهة/);

    expect(await db().select().from(s.deliveryRemittances)).toHaveLength(0);
  });

  it("يحسم أجرة التوصيل المجاني (COD=0) من كشف الشركة المختلط، ويعكس التوريد بالكامل، ويصرف كشف التوصيل المجاني الصفري من درج الوردية", async () => {
    await db()
      .update(s.deliveryParties)
      .set({ defaultFee: "5000.00" })
      .where(eq(s.deliveryParties.id, 1));
    const codParcel = await dispatchedOrder("st-mixed-cod", "25000.00");

    // فاتورة توصيل مجاني مدفوعة بالكامل (COD = 0) ومصنّفة تاريخياً خطأً COURIER + 0.00
    const [freeInvRes] = await db().insert(s.invoices).values({
      invoiceNumber: "INV-FREE-001",
      sourceType: "POS",
      branchId: 1,
      customerId: 1,
      subtotal: "15000.00",
      total: "15000.00",
      paidAmount: "15000.00",
      status: "PAID",
      deliveryFree: true,
      deliveryWaivedAmount: "5000.00",
      createdBy: 2,
    });
    const freeInvId = Number(freeInvRes.insertId);
    const [freeCnRes] = await db().insert(s.deliveryConsignments).values({
      consignmentNumber: "CN-FREE-001",
      partyId: 1,
      branchId: 1,
      invoiceId: freeInvId,
      sourceId: freeInvId,
      sourceType: "INVOICE",
      endCustomerId: 1,
      codAmount: "0.00",
      collectedAmount: "0.00",
      deliveryFee: "0.00",
      feeCollection: "COURIER",
      status: "DISPATCHED",
      parcelStatus: "OUT_FOR_DELIVERY",
      moneyStatus: "NOT_APPLICABLE",
      dispatchedBy: 2,
    });
    const freeCnId = Number(freeCnRes.insertId);

    const mixedRes = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-FREE-MIXED-001",
        targetShiftId: codParcel.shiftId,
        deductionsTotal: "5000.00",
        countedCash: "20000.00",
        lines: [
          { consignmentId: codParcel.consignmentId, collectedAmount: "25000.00" },
          { consignmentId: freeCnId, collectedAmount: "0.00", zeroDeliveryConfirmed: true },
        ],
        clientRequestId: "stmt-free-mixed-001",
      },
      CASHIER,
    );

    expect(mixedRes.collectedTotal).toBe("25000.00");
    expect(mixedRes.feesTotal).toBe("5000.00");
    expect(mixedRes.deductionsTotal).toBe("0.00");
    expect(mixedRes.netRemitted).toBe("20000.00");
    expect(mixedRes.unpaidFeesRemaining).toBe("0.00");

    const [healedFreeCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, freeCnId));
    expect(healedFreeCn.feeCollection).toBe("SHOP");
    expect(healedFreeCn.deliveryFee).toBe("5000.00");
    expect(healedFreeCn.feeSettledAt).not.toBeNull();

    // عكس التوريد بالكامل يعيد السيولة ويفتح مقاصة الأجرة لتسوية لاحقة
    const revRes = await reverseDeliveryRemittance(
      {
        remittanceId: mixedRes.remittanceId!,
        reason: "تصحيح كشف شركة التوصيل",
        clientRequestId: "rev-mixed-1",
      },
      { userId: 1, branchId: 1, role: "manager" },
    );
    expect(revRes.remittanceId).toBe(mixedRes.remittanceId);

    const [afterRevFreeCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, freeCnId));
    expect(afterRevFreeCn.feeSettledAt).toBeNull();

    // كشف توصيل مجاني صفري (proofOnly) مع صرف فوري لأجرة الشحنة من درج الوردية
    await db().insert(s.receipts).values({
      branchId: 1,
      shiftId: codParcel.shiftId,
      direction: "IN",
      amount: "10000.00",
      paymentMethod: "CASH",
      cashBucket: "DRAWER",
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      partyType: "OTHER",
      referenceNumber: "SEED-DRAWER-CASH",
      description: "تغذية نقدية لدرج الوردية",
      createdBy: 2,
    });
    const proofTopupRes = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-FREE-PROOF-TOPUP",
        targetShiftId: codParcel.shiftId,
        countedCash: "0.00",
        deductionsTotal: "5000.00",
        payRemainingFeesFromShift: true,
        lines: [{ consignmentId: freeCnId, collectedAmount: "0.00" }],
        clientRequestId: "stmt-free-proof-topup",
      },
      CASHIER,
    );
    expect(proofTopupRes.proofOnly).toBe(true);
    expect(proofTopupRes.feeTopupPaid).toBe("5000.00");
    expect(proofTopupRes.unpaidFeesRemaining).toBe("0.00");
    expect(proofTopupRes.feeTopupReceiptId).toBeGreaterThan(0);

    const [settledAgainFreeCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, freeCnId));
    expect(settledAgainFreeCn.feeSettledAt).not.toBeNull();
  });

  it("يعالج سيناريو (65,000 -> 60,000 SHIPPING_FEE_ON_SHOP) والفواتير المدفوعة مسبقاً (COD=0) والمسددة بالكاونتر وتعديل الأجرة بعد الإرسال (updateConsignmentFee) وعكس كشف الإثبات", async () => {
    await db()
      .update(s.deliveryParties)
      .set({ defaultFee: "5000.00" })
      .where(eq(s.deliveryParties.id, 1));

    // 1) سيناريو فاتورة 65,000 والتوصيل على المكتبة (سطر الكشف 60,000 مع SHIPPING_FEE_ON_SHOP)
    const inv65 = await dispatchedOrder("st-65-to-60", "65000.00");
    const res65 = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-65-TO-60",
        targetShiftId: inv65.shiftId,
        countedCash: "60000.00",
        lines: [
          {
            consignmentId: inv65.consignmentId,
            collectedAmount: "60000.00",
            expectedDue: "65000.00",
            expectedProven: "0.00",
            shortfallResponsibility: "SHIPPING_FEE_ON_SHOP",
          },
        ],
        clientRequestId: "stmt-65-to-60-req",
      },
      CASHIER,
    );
    expect(res65.collectedTotal).toBe("65000.00");
    expect(res65.feesTotal).toBe("5000.00");
    expect(res65.netRemitted).toBe("60000.00");
    const paidInv65 = await invoiceOf(inv65.invoiceId);
    expect(paidInv65.paidAmount).toBe("65000.00");
    expect(paidInv65.status).toBe("PAID");
    expect(await balanceOf(1)).toBe(0);
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // 2) فاتورة مدفوعة مسبقاً في الاستقبال (COD=0 مثل #2209) + إرسالية معالجة مجانية AFTERCARE_EXECUTION + طرد مسدّد بالكاونتر (codDue == 0)
    const [prepaidInvRes] = await db().insert(s.invoices).values({
      invoiceNumber: "INV-2209",
      sourceType: "POS",
      branchId: 1,
      customerId: 1,
      subtotal: "40000.00",
      total: "40000.00",
      paidAmount: "40000.00",
      status: "PAID",
      deliveryAddress: "بغداد العامرية",
      createdBy: 2,
    });
    const prepaidInvId = Number(prepaidInvRes.insertId);
    const prepaidDispatch = await dispatchInvoiceToDelivery(
      {
        invoiceId: prepaidInvId,
        partyId: 1,
        externalTrackingRef: "TRK-2209",
        clientRequestId: "disp-2209",
      },
      CASHIER,
    );
    const [prepaidCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, prepaidDispatch.consignmentId));
    expect(prepaidCn.feeCollection).toBe("SHOP");
    expect(prepaidCn.governorate).toBe("baghdad_amiriya");
    expect(Number(prepaidCn.deliveryFee)).toBe(5000);

    // تعديل الأجرة بعد الإرسال وقبل التسوية (updateConsignmentFee) من 5,000 إلى 6,000 ثم إعادتها إلى 5,000
    const updRes = await updateConsignmentFee(
      {
        consignmentId: prepaidDispatch.consignmentId,
        deliveryFee: "6000.00",
        feeCollection: "SHOP",
        reason: "تعديل تعرفة منطقة بعيدة",
        clientRequestId: "upd-fee-2209-1",
      },
      { userId: 2, branchId: 1, role: "cashier", canWaiveShipping: true },
    );
    expect(updRes.deliveryFee).toBe("6000.00");
    await updateConsignmentFee(
      {
        consignmentId: prepaidDispatch.consignmentId,
        deliveryFee: "5000.00",
        feeCollection: "SHOP",
        reason: "إعادة التعرفة القياسية",
        clientRequestId: "upd-fee-2209-2",
      },
      { userId: 2, branchId: 1, role: "cashier", canWaiveShipping: true },
    );

    // طرد مسدّد بالكاونتر بعد الإرسال (invoice.paidAmount == total => live codDue == 0)
    const counterParcel = await dispatchedOrder("st-counter-zero", "30000.00", inv65.shiftId);
    await db()
      .update(s.invoices)
      .set({ paidAmount: "30000.00", status: "PAID" })
      .where(eq(s.invoices.id, counterParcel.invoiceId));

    // تسجيل كشف صفري (proofOnly) للفاتورة المدفوعة مسبقاً + الطرد المسدّد بالكاونتر مع إثبات رأس الكشف وعكسه
    const proofStmt = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-PREPAID-COUNTER-01",
        targetShiftId: inv65.shiftId,
        countedCash: "0.00",
        lines: [
          { consignmentId: prepaidDispatch.consignmentId, collectedAmount: "0.00" },
          { consignmentId: counterParcel.consignmentId, collectedAmount: "0.00" },
        ],
        clientRequestId: "stmt-prepaid-counter-01",
      },
      CASHIER,
    );
    expect(proofStmt.proofOnly).toBe(true);
    expect(proofStmt.statementId).toBeGreaterThan(0);
    expect(proofStmt.earnedFeesTotal).toBe("5000.00");
    expect(proofStmt.unpaidFeesRemaining).toBe("5000.00");
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // عكس كشف الإثبات يحرر رقم الكشف دون انحراف في الرصيد
    const revProof = await reverseCompanyStatementProof(
      { statementId: proofStmt.statementId!, reason: "تصحيح كشف إثبات" },
      { userId: 1, branchId: 1, role: "manager" },
    );
    expect(revProof.reversed).toBe(true);
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // 3) حفظ خطة توصيل شركة في الاستقبال (SHOP / مجاني) بدون رقم بوليصة قبل التغليف ينشئ طلب تجهيز بدل الفشل
    const deferredRec = await checkoutReception(
      {
        branchId: 1,
        shiftId: inv65.shiftId,
        customerId: 1,
        paidAmount: "1000.00",
        paymentMethod: "CASH",
        clientRequestId: "rec-deferred-company-shop",
        regularSale: {
          lines: [{ variantId: 1, productUnitId: 1, quantity: "1", unitPriceOverride: "1000.00" }],
          amount: "1000.00",
        },
        delivery: {
          partyId: 1,
          feeCollection: "SHOP",
          fee: "5000.00",
          recipientName: "عميل بغداد",
          recipientPhone: "+9647701234567",
          address: "بغداد الكرادة",
          governorate: "baghdad",
        },
      },
      { ...CASHIER, canWaiveShipping: true },
    );
    const deferredInvoiceId = deferredRec.regularSale!.invoiceId;
    expect(deferredInvoiceId).toBeGreaterThan(0);
    const deferredInv = await invoiceOf(deferredInvoiceId);
    expect(deferredInv.hasDelivery).toBe(true);
    expect(deferredInv.deliveryGovernorate).toBe("baghdad");
    expect(deferredInv.deliveryFeeCollection).toBe("SHOP");
    const frRows = await db()
      .select()
      .from(s.fulfillmentRequests)
      .where(eq(s.fulfillmentRequests.clientRequestId, "rec-deferred-company-shop-fr"));
    expect(frRows).toHaveLength(1);
    expect(frRows[0]!.partyId).toBe(1);
    expect(frRows[0]!.feeCollection).toBe("SHOP");
  });

  it("يعالج الشحنات المجمعة (COD=0 + SHIPPING_FEE_ON_SHOP) وعكس أجور الكشف، ومقاصة AUTO_OFFSET على طرد مُسلّم، والطرد المسدد بالكاونتر على المكتبة، وتصحيح فاتورة SHOP", async () => {
    await db()
      .update(s.deliveryParties)
      .set({ defaultFee: "5000.00" })
      .where(eq(s.deliveryParties.id, 1));

    const shiftRes = await openShift(
      { branchId: 1, openingBalance: "0.00", shiftType: "RECEPTION" },
      CASHIER,
    );
    const shiftId = shiftRes.shiftId;

    // 1) شحنة مجمعة من فاتورتين: القائد مدفوع مسبقاً (COD=0) والعضو الثاني 65,000 مع SHIPPING_FEE_ON_SHOP (60,000) ثم عكس التوريد
    const [grpInv1] = await db().insert(s.invoices).values({
      invoiceNumber: "INV-GRP-ZERO",
      sourceType: "POS",
      branchId: 1,
      customerId: 1,
      subtotal: "25000.00",
      total: "25000.00",
      paidAmount: "25000.00",
      status: "PAID",
      deliveryAddress: "بغداد المنصور",
      createdBy: 2,
    });
    const [grpInv2] = await db().insert(s.invoices).values({
      invoiceNumber: "INV-GRP-65K",
      sourceType: "POS",
      branchId: 1,
      customerId: 1,
      subtotal: "65000.00",
      total: "65000.00",
      paidAmount: "0.00",
      status: "PENDING",
      paymentMode: "COD",
      deliveryAddress: "بغداد المنصور",
      createdBy: 2,
    });
    const grouped = await dispatchInvoiceShipment(
      {
        invoiceId: Number(grpInv1.insertId),
        invoiceIds: [Number(grpInv1.insertId), Number(grpInv2.insertId)],
        partyId: 1,
        externalTrackingRef: "TRK-GRP-01",
        clientRequestId: "disp-grp-01",
      },
      CASHIER,
    );
    expect(grouped.members).toHaveLength(2);
    const leaderCnId = grouped.leaderConsignmentId;
    const followerCnId = grouped.members.find((m) => Number(m.id) !== Number(leaderCnId))!.id;

    const grpStmt = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-GRP-65-TO-60",
        targetShiftId: shiftId,
        countedCash: "60000.00",
        lines: [
          { consignmentId: leaderCnId!, collectedAmount: "0.00" },
          {
            consignmentId: followerCnId!,
            collectedAmount: "60000.00",
            expectedDue: "65000.00",
            expectedProven: "0.00",
            shortfallResponsibility: "SHIPPING_FEE_ON_SHOP",
          },
        ],
        clientRequestId: "stmt-grp-65-to-60",
      },
      CASHIER,
    );
    // أجرة واحدة للشحنة الفيزيائية (5,000 لا 10,000) والفاتورة 65,000 مسددة بالكامل
    expect(grpStmt.collectedTotal).toBe("65000.00");
    expect(grpStmt.feesTotal).toBe("5000.00");
    expect(grpStmt.netRemitted).toBe("60000.00");
    expect((await invoiceOf(Number(grpInv2.insertId))).status).toBe("PAID");
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    await reverseDeliveryRemittance(
      { remittanceId: grpStmt.remittanceId!, reason: "اختبار عكس الشحنة المجمعة", clientRequestId: "rev-grp-1" },
      { userId: 1, branchId: 1, role: "manager" },
    );
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // 2) عكس توريد SHIPPING_FEE_ON_SHOP مفرد يعيد الإرسالية والفاتورة لحالة COURIER (0 أجرة على المكتبة) دون بقاء استحقاق معلق
    const solo65 = await dispatchedOrder("st-rev-shop-fee", "65000.00", shiftId);
    const soloStmt = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-SOLO-REV-FEE",
        targetShiftId: shiftId,
        countedCash: "60000.00",
        lines: [
          {
            consignmentId: solo65.consignmentId,
            collectedAmount: "60000.00",
            expectedDue: "65000.00",
            expectedProven: "0.00",
            shortfallResponsibility: "SHIPPING_FEE_ON_SHOP",
          },
        ],
        clientRequestId: "stmt-solo-rev-fee",
      },
      CASHIER,
    );
    expect(soloStmt.feesTotal).toBe("5000.00");
    await reverseDeliveryRemittance(
      { remittanceId: soloStmt.remittanceId!, reason: "إلغاء قرار الأجرة على المكتبة", clientRequestId: "rev-solo-1" },
      { userId: 1, branchId: 1, role: "manager" },
    );
    const [soloAfterRev] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, solo65.consignmentId));
    expect(soloAfterRev.feeCollection).toBe("COURIER");
    expect(soloAfterRev.deliveryFee).toBe("5000.00");
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // 3) updateConsignmentFee (SHOP -> COURIER) ينظف deliveryFree ولا يعود إلى SHOP عند التسليم، ويعالج AUTO_OFFSET على طرد مُسلّم
    const flipInv = await dispatchedOrder("st-flip-shop-courier", "20000.00", shiftId);
    await updateConsignmentFee(
      {
        consignmentId: flipInv.consignmentId,
        deliveryFee: "5000.00",
        feeCollection: "SHOP",
        clientRequestId: "flip-to-shop-1",
      },
      CASHIER,
    );
    expect((await invoiceOf(flipInv.invoiceId)).deliveryFree).toBe(true);
    await updateConsignmentFee(
      {
        consignmentId: flipInv.consignmentId,
        deliveryFee: "5000.00",
        feeCollection: "COURIER",
        clientRequestId: "flip-to-courier-2",
      },
      CASHIER,
    );
    expect((await invoiceOf(flipInv.invoiceId)).deliveryFree).toBe(false);
    await confirmConsignmentDelivery(
      {
        consignmentId: flipInv.consignmentId,
        clientRequestId: "confirm-flip-courier",
        statementWitness: {
          partyId: 1,
          statementNumber: "WIT-FLIP",
          collectedAmount: "20000.00",
        },
      },
      { userId: 2 },
    );
    const [flippedDelivered] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.id, flipInv.consignmentId));
    expect(flippedDelivered.feeCollection).toBe("COURIER");

    // طرد مُسلّم يحمل SHOP_FEE_AUTO_OFFSET تاريخي بقيمة 3,000 من أصل 5,000 ثم تعديل أجرته إلى 6,000 SHOP ثم COURIER
    const autoOffOrder = await dispatchedOrder("st-deliv-auto-offset", "30000.00", shiftId);
    await updateConsignmentFee(
      {
        consignmentId: autoOffOrder.consignmentId,
        deliveryFee: "5000.00",
        feeCollection: "SHOP",
        clientRequestId: "auto-off-init-shop",
      },
      CASHIER,
    );
    await db().insert(s.deliveryEvents).values({
      eventKey: `CN:${autoOffOrder.consignmentId}:SHOP_AUTO_OFFSET_TEST`,
      consignmentId: autoOffOrder.consignmentId,
      eventType: "SHOP_FEE_AUTO_OFFSET",
      actorUserId: 2,
      payload: {
        cycleKey: "cyc-test-01",
        partyId: 1,
        branchId: 1,
        invoiceId: autoOffOrder.invoiceId,
        offsetAmount: "3000.00",
        totalFee: "5000.00",
        remitAccountingAmount: "0.00",
        fromShortfall: "3000.00",
        fromPartyLedgerCash: "0.00",
        parcelAllocations: [],
      },
    });
    await db()
      .update(s.deliveryParties)
      .set({ currentBalance: sql`${s.deliveryParties.currentBalance} - 3000.00` })
      .where(eq(s.deliveryParties.id, 1));
    await postEntry(db() as never, {
      entryType: "DELIVERY_FEE",
      postingIntent: deliveryFeeAccrualIntent(money("3000.00")),
      dedupeKey: `DELIVERY_FEE_ACCRUAL:SHOP_TEST:${autoOffOrder.consignmentId}`,
      branchId: 1,
      invoiceId: autoOffOrder.invoiceId,
      deliveryPartyId: 1,
      amount: money("3000.00"),
      cost: money("3000.00"),
      profit: money("-3000.00"),
    });
    await confirmConsignmentDelivery(
      {
        consignmentId: autoOffOrder.consignmentId,
        clientRequestId: "confirm-auto-off",
        statementWitness: {
          partyId: 1,
          statementNumber: "WIT-AUTOOFF",
          collectedAmount: "30000.00",
        },
      },
      { userId: 2 },
    );
    await updateConsignmentFee(
      {
        consignmentId: autoOffOrder.consignmentId,
        deliveryFee: "6000.00",
        feeCollection: "SHOP",
        clientRequestId: "auto-off-upd-6k",
      },
      CASHIER,
    );
    const autoOffStmt = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-AUTOOFF-6K",
        targetShiftId: shiftId,
        countedCash: "24000.00",
        lines: [{ consignmentId: autoOffOrder.consignmentId, collectedAmount: "30000.00" }],
        clientRequestId: "stmt-autooff-6k",
      },
      CASHIER,
    );
    expect(autoOffStmt.feesTotal).toBe("6000.00");
    expect(autoOffStmt.netRemitted).toBe("24000.00");
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // 4) طرد SHOP مسدّد بالكاونتر بعد الإرسال (codDue==0 بينما codAmount=45,000) + طرد COD=0 مع إعفاء shippingFeeOnShop="0.00" في كشف مختلط
    const counterShop = await dispatchedOrder("st-counter-shop-mix", "45000.00", shiftId);
    await updateConsignmentFee(
      {
        consignmentId: counterShop.consignmentId,
        deliveryFee: "5000.00",
        feeCollection: "SHOP",
        clientRequestId: "counter-shop-5k",
      },
      CASHIER,
    );
    await db()
      .update(s.invoices)
      .set({ paidAmount: "45000.00", status: "PAID" })
      .where(eq(s.invoices.id, counterShop.invoiceId));

    const [waivedPrepaidRes] = await db().insert(s.invoices).values({
      invoiceNumber: "INV-WAIVED-ZERO",
      sourceType: "POS",
      branchId: 1,
      customerId: 1,
      subtotal: "15000.00",
      total: "15000.00",
      paidAmount: "15000.00",
      status: "PAID",
      deliveryAddress: "بغداد الكرادة",
      createdBy: 2,
    });
    const waivedPrepaidDisp = await dispatchInvoiceToDelivery(
      {
        invoiceId: Number(waivedPrepaidRes.insertId),
        partyId: 1,
        externalTrackingRef: "TRK-WAIVED-01",
        clientRequestId: "disp-waived-01",
      },
      CASHIER,
    );
    const cashCod40 = await dispatchedOrder("st-cash-cod-40k", "40000.00", shiftId);
    const mixedCounterRes = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-MIXED-COUNTER-SHOP",
        targetShiftId: shiftId,
        countedCash: "35000.00",
        lines: [
          { consignmentId: cashCod40.consignmentId, collectedAmount: "40000.00" },
          { consignmentId: counterShop.consignmentId, collectedAmount: "0.00" },
          {
            consignmentId: waivedPrepaidDisp.consignmentId,
            collectedAmount: "0.00",
            shippingFeeOnShop: "0.00",
          },
        ],
        clientRequestId: "stmt-mixed-counter-shop",
      },
      CASHIER,
    );
    expect(mixedCounterRes.collectedTotal).toBe("40000.00");
    expect(mixedCounterRes.feesTotal).toBe("5000.00");
    expect(mixedCounterRes.netRemitted).toBe("35000.00");
    expect((await getDeliveryPartyStatement(1))?.openingBalance).toBe("0.00");

    // 5) كشف بسطر واحد فاتورته 5,000 وصافي الكشف 0.00 مع SHIPPING_FEE_ON_SHOP (بلا expectedDue) يرقّي القفل بأمان
    const exactFeeParcel = await dispatchedOrder("st-5k-net-zero", "5000.00", shiftId);
    const exactFeeRes = await recordCompanyStatement(
      {
        branchId: 1,
        partyId: 1,
        statementNumber: "STMT-5K-NET-ZERO",
        targetShiftId: shiftId,
        countedCash: "0.00",
        lines: [
          {
            consignmentId: exactFeeParcel.consignmentId,
            collectedAmount: "0.00",
            shortfallResponsibility: "SHIPPING_FEE_ON_SHOP",
          },
        ],
        clientRequestId: "stmt-5k-net-zero",
      },
      CASHIER,
    );
    expect(exactFeeRes.collectedTotal).toBe("5000.00");
    expect(exactFeeRes.feesTotal).toBe("5000.00");
    expect(exactFeeRes.netRemitted).toBe("0.00");
    expect((await invoiceOf(exactFeeParcel.invoiceId)).status).toBe("PAID");

    // 6) تصحيح فاتورة ذات توصيل مجاني يدوي (SHOP) يحافظ على deliveryFree=true ويبقي الإرسالية SHOP
    const recShopForCorrect = await checkoutReception(
      {
        branchId: 1,
        shiftId,
        customerId: 1,
        paidAmount: "0.00",
        paymentMethod: "CASH",
        clientRequestId: "rec-shop-correct-1",
        regularSale: {
          lines: [{ variantId: 1, productUnitId: 1, quantity: "2", unitPriceOverride: "1000.00" }],
          amount: "2000.00",
        },
        delivery: {
          partyId: 1,
          feeCollection: "SHOP",
          fee: "5000.00",
          recipientName: "عميل التصحيح",
          recipientPhone: "+9647701112233",
          address: "بغداد الكرخ",
          governorate: "baghdad",
          externalTrackingRef: "TRK-CORR-SHOP-1",
        },
      },
      { ...CASHIER, canWaiveShipping: true },
    );
    const origShopInvId = recShopForCorrect.regularSale!.invoiceId;
    const corrected = await correctSale(
      {
        originalInvoiceId: origShopInvId,
        notes: "تعديل الكمية من 2 إلى 3 مع الحفاظ على التوصيل على المكتبة",
        lines: [{ variantId: 1, productUnitId: 1, quantity: "3", unitPriceOverride: "1000.00" }],
        clientRequestId: "corr-shop-keep-1",
      },
      CASHIER,
    );
    const correctedInv = await invoiceOf(corrected.correctedInvoiceId);
    expect(correctedInv.deliveryFree).toBe(true);
    expect(correctedInv.deliveryFeeCollection).toBe("SHOP");
    const [correctedCn] = await db()
      .select()
      .from(s.deliveryConsignments)
      .where(eq(s.deliveryConsignments.invoiceId, corrected.correctedInvoiceId));
    expect(correctedCn.feeCollection).toBe("SHOP");
  });
});
