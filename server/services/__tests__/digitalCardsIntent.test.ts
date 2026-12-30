import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import * as s from "../../../drizzle/schema";
import { getDb } from "../../db";
import { truncateTables } from "./__testUtils__";
import { createSupplier } from "../supplierService";
import { withTx } from "../tx";
import { intentService, offeringService, posCardsService, pricingService, providerService, walletService } from "../digitalCards";

/**
 * البطاقات الرقمية — ش٧: النيّة والتنفيذ الخارجيّ.
 * راجع docs/digital-cards-platform-subscriptions-implementation-plan-2026-07-29.md §٥.٩ + §٨.٥ + §٩.٢.
 */

const actor = { userId: 1, branchId: 1, role: "cashier" };
const manager = { userId: 2, branchId: 1, role: "manager" };
const DATE = "2026-07-29";

const TABLES = [
  "digitalSaleExecutionClaims", "digitalSaleIntentItems", "digitalWalletReservations", "digitalSaleIntents",
  "digitalPriceChangeReports", "digitalCurrentPrices", "digitalPriceVersions", "digitalPriceBatches",
  "digitalOfferingBranches", "digitalOfferings", "digitalWalletTransactions", "digitalWallets", "digitalProviders",
  "shifts", "productPrices", "productUnitBarcodes", "productUnits", "productVariants", "products",
  "auditLogs", "studentProfiles", "openingModeSettings", "customers", "suppliers", "categories", "users", "branches",
];

function db() { const d = getDb(); if (!d) throw new Error("DATABASE_URL not set for tests"); return d; }

async function seedBase() {
  await db().insert(s.branches).values([
    { id: 1, name: "الفرع الرئيسي", code: "MAIN", type: "MAIN" },
    { id: 2, name: "فرع المبيعات", code: "SALES", type: "SALES" },
  ]);
  await db().insert(s.users).values([
    { id: 1, openId: "u1", name: "كاشير", role: "cashier", branchId: 1, loginMethod: "local" },
    { id: 2, openId: "u2", name: "مدير", role: "manager", branchId: 1, loginMethod: "local" },
  ]);
  await db().insert(s.shifts).values({ id: 1, branchId: 1, userId: 1, status: "OPEN", openingBalance: "0" });
}

async function mkProvider(opts: { name?: string; settlementMode?: "PREPAID" | "POSTPAID"; referencePolicy?: "REQUIRED" | "OPTIONAL" | "NONE" } = {}) {
  const { supplierId } = await createSupplier({ name: opts.name ?? "آسياسيل" }, { userId: 1, branchId: 1 });
  const { providerId } = await withTx((tx) =>
    providerService.createProvider(tx, {
      supplierId, providerType: "TELECOM",
      settlementMode: opts.settlementMode ?? "PREPAID",
      recognitionMode: "PRINCIPAL_GROSS",
      referencePolicy: opts.referencePolicy ?? "OPTIONAL",
      settlementCycle: "ON_DEMAND",
    }, { userId: 1, branchId: 1 }),
  );
  return providerId;
}

async function mkWallet(providerId: number, balance: string, branchId = 1, code = "W1") {
  const { walletId } = await withTx((tx) =>
    walletService.createWallet(tx, { providerId, branchId, code, name: `محفظة ${code}` }, { userId: 1, branchId: 1 }),
  );
  await db().update(s.digitalWallets).set({ currentBalance: balance }).where(eq(s.digitalWallets.id, walletId));
  return walletId;
}

async function mkOffering(providerId: number, opts: { name?: string; walletId?: number | null; edu?: boolean; branchId?: number } = {}) {
  const r = await withTx((tx) => offeringService.createOffering(tx, {
    providerId,
    offeringType: opts.edu ? "EDUCATIONAL_SUBSCRIPTION" : "TELECOM_CARD",
    name: opts.name ?? "كارت ١٠ آلاف",
    requiresStudentData: !!opts.edu,
    subscriptionDurationDays: opts.edu ? 30 : null,
    pricingMode: "FIXED_MARGIN",
    fixedMargin: "500",
    roundingStep: "250",
    branches: [{ branchId: opts.branchId ?? 1, walletId: opts.walletId ?? null }],
  }, { userId: 1, branchId: 1 }));
  return r.offeringId;
}

async function publish(branchId: number, providerId: number, lines: { offeringId: number; providerShare: string }[]) {
  const { batchId } = await withTx((tx) =>
    pricingService.createOrGetDraft(tx, { branchId, providerId, businessDate: DATE }, { userId: 1, branchId: 1 }));
  await withTx((tx) => pricingService.saveDraft(tx, { batchId, lines }, { userId: 1, branchId: 1 }));
  await withTx((tx) => pricingService.publish(tx, { batchId }, { userId: 1, branchId: 1 }));
  const rows = await db().select({ offeringId: s.digitalCurrentPrices.offeringId, pv: s.digitalCurrentPrices.priceVersionId, price: s.digitalPriceVersions.sellPrice })
    .from(s.digitalCurrentPrices)
    .innerJoin(s.digitalPriceVersions, eq(s.digitalCurrentPrices.priceVersionId, s.digitalPriceVersions.id))
    .where(eq(s.digitalCurrentPrices.branchId, branchId));
  return new Map(rows.map((r) => [Number(r.offeringId), { pv: Number(r.pv), price: r.price }]));
}

function line(offeringId: number, priced: { pv: number; price: string }, over: Partial<intentService.PrepareLine> = {}): intentService.PrepareLine {
  const token = Math.random().toString(36).slice(2, 9);
  return {
    lineKey: `lk-${offeringId}-${token}`,
    offeringId,
    priceVersionId: priced.pv,
    expectedSellPrice: priced.price,
    providerReference: `REF-${offeringId}-${token}`,
    ...over,
  };
}

async function invoiceSourcePayload(
  offeringId: number,
  digitalLine: intentService.PrepareLine,
  clientRequestId: string,
  customerId?: number,
) {
  const [offering] = await db()
    .select({ variantId: s.digitalOfferings.variantId, productUnitId: s.digitalOfferings.productUnitId })
    .from(s.digitalOfferings)
    .where(eq(s.digitalOfferings.id, offeringId));
  if (!offering?.variantId || !offering.productUnitId) throw new Error("digital offering catalog binding missing");
  return {
    branchId: 1,
    shiftId: 1,
    customerId,
    priceTier: "RETAIL" as const,
    clientRequestId,
    lines: [{
      variantId: Number(offering.variantId),
      productUnitId: Number(offering.productUnitId),
      quantity: "1",
      unitPriceOverride: digitalLine.expectedSellPrice,
      internalLineToken: digitalLine.lineKey,
    }],
  };
}

async function wallet(walletId: number) {
  const [w] = await db().select().from(s.digitalWallets).where(eq(s.digitalWallets.id, walletId));
  return w;
}
async function intentRow(id: number) {
  const [i] = await db().select().from(s.digitalSaleIntents).where(eq(s.digitalSaleIntents.id, id));
  return i;
}
async function itemsOf(intentId: number) {
  return db().select().from(s.digitalSaleIntentItems).where(eq(s.digitalSaleIntentItems.intentId, intentId));
}

let executionClaimSeq = 0;
async function claimAndMark(
  tx: Parameters<typeof intentService.markExecution>[0],
  input: Omit<Parameters<typeof intentService.markExecution>[1], "claimToken">,
  actorArg: Parameters<typeof intentService.markExecution>[2] = actor,
) {
  const claimToken = `test-claim-${++executionClaimSeq}-${Date.now()}`;
  await intentService.claimExecution(tx, { intentId: input.intentId, intentItemId: input.intentItemId, claimToken }, actorArg);
  const [stored] = await tx.select({ providerReference: s.digitalSaleIntentItems.providerReference })
    .from(s.digitalSaleIntentItems)
    .where(eq(s.digitalSaleIntentItems.id, input.intentItemId));
  return intentService.markExecution(tx, { ...input, claimToken, providerReference: stored?.providerReference ?? null }, actorArg);
}

beforeEach(async () => {
  await truncateTables(TABLES);
  await seedBase();
});

describe("ش٧ — الإعداد (prepare)", () => {
  it("فحص ما قبل السلة يمنع رقم عملية محفوظاً ويسمح برقم جديد بلا اتصال بالمزوّد", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "100000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);
    await withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "ref-check-existing", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp-ref",
      lines: [line(offeringId, priced.get(offeringId)!, { providerReference: " CARD- 001 " })],
    }, actor));

    await expect(posCardsService.assertReferenceAvailable(db(), {
      branchId: 1, offeringId, providerReference: "CARD-001",
    })).rejects.toThrow(/محفوظ|سابقة/);
    await expect(posCardsService.assertReferenceAvailable(db(), {
      branchId: 1, offeringId, providerReference: "CARD-002",
    })).resolves.toEqual({ providerReference: "CARD-002" });
  });

  it("يحجز الرصيد ولا يخفضه ولا يُنشئ فاتورة", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "100000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);

    const r = await withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-0001-aaaa", branchId: 1, shiftId: 1, paymentMethod: "CASH",
      cartFingerprint: "fp1", lines: [line(offeringId, priced.get(offeringId)!)],
    }, actor));

    const w = await wallet(walletId);
    expect(w.currentBalance).toBe("100000.00");   // لم يُخفَض
    expect(w.reservedBalance).toBe("9500.00");    // حُجز فقط
    expect((await intentRow(r.intentId)).status).toBe("PREPARED");
    expect((await intentRow(r.intentId)).invoiceId).toBeNull();
    expect((await db().select().from(s.invoices)).length).toBe(0);
    expect(await intentService.activeReservedTotal(db(), walletId)).toBe("9500.00");
  });

  it("النقر المزدوج بنفس clientRequestId يعيد النيّة نفسها بلا حجزٍ ثانٍ", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "100000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);
    const payload = {
      clientRequestId: "req-dup-1234", branchId: 1, shiftId: 1, paymentMethod: "CASH",
      cartFingerprint: "fp1", lines: [line(offeringId, priced.get(offeringId)!)],
    };

    const a = await withTx((tx) => intentService.prepare(tx, payload, actor));
    const b = await withTx((tx) => intentService.prepare(tx, payload, actor));
    expect(b.replay).toBe(true);
    expect(b.intentId).toBe(a.intentId);
    expect((await wallet(walletId)).reservedBalance).toBe("9500.00"); // حجزٌ واحد لا اثنان
  });

  it("نفس المفتاح بسلّةٍ مختلفة يُرفَض (لا خلط فواتير)", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "100000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);
    const base = { clientRequestId: "req-fp-9999", branchId: 1, shiftId: 1, paymentMethod: "CASH", lines: [line(offeringId, priced.get(offeringId)!)] };

    await withTx((tx) => intentService.prepare(tx, { ...base, cartFingerprint: "fpA" }, actor));
    await expect(withTx((tx) => intentService.prepare(tx, { ...base, cartFingerprint: "fpB" }, actor)))
      .rejects.toThrow(/سلّةٍ مختلفة/);
  });

  it("رصيد المحفظة لا يكفي ⇒ رفض بلا أثر", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "5000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);

    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-low-0001", branchId: 1, shiftId: 1, paymentMethod: "CASH",
      cartFingerprint: "fp", lines: [line(offeringId, priced.get(offeringId)!)],
    }, actor))).rejects.toThrow(/لا يكفي/);

    expect((await wallet(walletId)).reservedBalance).toBe("0.00");
    expect((await db().select().from(s.digitalSaleIntents)).length).toBe(0);
  });

  it("الكفاية تُحسب على المتاح (الرصيد − المحجوز) لا الرصيد وحده", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "15000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);

    await withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-a-0001", branchId: 1, shiftId: 1, paymentMethod: "CASH",
      cartFingerprint: "fpA", lines: [line(offeringId, priced.get(offeringId)!)],
    }, actor));
    // الرصيد ١٥٠٠٠ لكن المتاح ٥٥٠٠ ⇒ نيّة ثانية بـ٩٥٠٠ تُرفَض.
    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-b-0002", branchId: 1, shiftId: 1, paymentMethod: "CASH",
      cartFingerprint: "fpB", lines: [line(offeringId, priced.get(offeringId)!)],
    }, actor))).rejects.toThrow(/لا يكفي/);
  });

  it("يرفض سعراً منحرفاً عن الخادم وإصداراً غير نافذ", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "100000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);

    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-price-01", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp",
      lines: [line(offeringId, priced.get(offeringId)!, { expectedSellPrice: "9000" })],
    }, actor))).rejects.toThrow(/لا يطابق سعر الخادم/);

    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-pv-01", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp",
      lines: [line(offeringId, priced.get(offeringId)!, { priceVersionId: 999999 })],
    }, actor))).rejects.toThrow(/تغيّر سعر/);
  });

  it("يرفض الآجل بلا عميل مسجّل، ويقبل الآجل لعميل مسجّل في نقطة البيع، ويرفض وردية مغلقة ومفاتيح أسطر مكرّرة", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "100000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);
    const l = line(offeringId, priced.get(offeringId)!);

    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-credit-1", branchId: 1, shiftId: 1, paymentMethod: "CREDIT", cartFingerprint: "fp", lines: [l],
    }, actor))).rejects.toThrow(/عميلاً مسجّلاً/);

    const missingCustomerRequestId = "req-credit-invoice-1";
    const missingCustomerPayload = await invoiceSourcePayload(offeringId, l, missingCustomerRequestId);
    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: missingCustomerRequestId, branchId: 1, shiftId: 1,
      paymentMethod: "CREDIT", cartFingerprint: "fp", sourceType: "INVOICE", priceTier: "RETAIL",
      sourcePayload: missingCustomerPayload, lines: [l],
    }, actor))).rejects.toThrow(/عميلاً مسجّلاً/);

    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-dupkey-1", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp",
      lines: [l, { ...l }],
    }, actor))).rejects.toThrow(/مفاتيح أسطر مكرّرة/);

    await db().update(s.shifts).set({ status: "CLOSED" }).where(eq(s.shifts.id, 1));
    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-shift-1", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp", lines: [l],
    }, actor))).rejects.toThrow(/لا وردية مفتوحة/);
  });

  it("يحترم إعفاء حد الائتمان أثناء نافذة وضع الافتتاح", async () => {
    await db().insert(s.customers).values({
      id: 1,
      name: "عميل افتتاح",
      defaultPriceTier: "RETAIL",
      creditLimit: "0",
      currentBalance: "0",
    });
    await db().insert(s.openingModeSettings).values({
      id: 1,
      enabled: true,
      endsAt: new Date(Date.now() + 86_400_000),
      maxNegativeQtyPerLine: 100,
    });
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "100000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);

    const openingRequestId = "req-credit-opening-1";
    const openingLine = line(offeringId, priced.get(offeringId)!);
    const openingPayload = await invoiceSourcePayload(offeringId, openingLine, openingRequestId, 1);
    const prepared = await withTx((tx) => intentService.prepare(tx, {
      clientRequestId: openingRequestId,
      branchId: 1,
      shiftId: 1,
      paymentMethod: "CREDIT",
      cartFingerprint: "fp-opening-credit",
      sourceType: "INVOICE",
      customerId: 1,
      priceTier: "RETAIL",
      sourcePayload: openingPayload,
      lines: [openingLine],
    }, actor));

    expect(prepared.intentId).toBeGreaterThan(0);
  });

  it("الاشتراك التعليميّ يتطلّب بيانات الطالب، وغير التعليميّ يرفضها", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "100000");
    const tel = await mkOffering(providerId, { name: "كارت", walletId });
    const edu = await mkOffering(providerId, { name: "اشتراك", walletId, edu: true });
    const priced = await publish(1, providerId, [
      { offeringId: tel, providerShare: "9500" }, { offeringId: edu, providerShare: "9500" },
    ]);

    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-edu-miss", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp",
      lines: [line(edu, priced.get(edu)!)],
    }, actor))).rejects.toThrow(/يتطلّب بيانات الطالب/);

    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-tel-stud", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp",
      lines: [line(tel, priced.get(tel)!, {
        student: { studentName: "ط", studentPhone: "07701234567", guardianPhone: "07709998888", address: "بغداد", mode: "UPDATE_PROFILE" },
      })],
    }, actor))).rejects.toThrow(/لا يقبل بيانات طالب/);

    const ok = await withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-edu-ok-1", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp",
      lines: [line(edu, priced.get(edu)!, {
        student: { studentName: "مريم", studentPhone: "07701234567", guardianPhone: "07709998888", address: "بغداد", mode: "UPDATE_PROFILE" },
      })],
    }, actor));
    const its = await itemsOf(ok.intentId);
    expect(its[0].studentNameSnapshot).toBe("مريم");
    expect(its[0].studentPhoneSnapshot).toBe("+9647701234567");
    // لا كتابة في ملفّات الطلاب عند الإعداد — التثبيت لاحقاً.
    expect((await db().select().from(s.studentProfiles)).length).toBe(0);
  });

  it("المزوّد الآجل (POSTPAID) لا يحتاج محفظة ولا يحجز", async () => {
    const providerId = await mkProvider({ name: "زين", settlementMode: "POSTPAID" });
    const offeringId = await mkOffering(providerId);
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);

    const r = await withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "req-post-001", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp",
      lines: [line(offeringId, priced.get(offeringId)!)],
    }, actor));
    expect((await db().select().from(s.digitalWalletReservations)).length).toBe(0);
    expect((await intentRow(r.intentId)).status).toBe("PREPARED");
  });
});

describe("ش٧ — تسجيل التنفيذ", () => {
  async function prepared(opts: { referencePolicy?: "REQUIRED" | "OPTIONAL" | "NONE"; count?: number } = {}) {
    const providerId = await mkProvider({ referencePolicy: opts.referencePolicy });
    const walletId = await mkWallet(providerId, "500000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);
    const lines = Array.from({ length: opts.count ?? 1 }, () => line(offeringId, priced.get(offeringId)!));
    const r = await withTx((tx) => intentService.prepare(tx, {
      clientRequestId: `req-${Math.random().toString(36).slice(2, 12)}`, branchId: 1, shiftId: 1,
      paymentMethod: "CASH", cartFingerprint: "fp", lines,
    }, actor));
    return { ...r, walletId, offeringId, items: await itemsOf(r.intentId) };
  }

  it("تسجيل النجاح يثبت الحالة والمرجع، وكل البنود ⇒ EXECUTED", async () => {
    const p = await prepared({ count: 2 });
    await withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[0].id), status: "SUCCESS", providerReference: "REF-1",
    }, actor));
    expect((await intentRow(p.intentId)).status).toBe("EXECUTING");

    const res = await withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[1].id), status: "SUCCESS", providerReference: "REF-2",
    }, actor));
    expect(res.allSettled).toBe(true);
    expect((await intentRow(p.intentId)).status).toBe("EXECUTED");
  });

  it("النقر المزدوج على «نجح» يمرّ مرّةً واحدة (idempotent)", async () => {
    const p = await prepared();
    const claimToken = "test-idempotent-claim";
    const payload = { intentId: p.intentId, intentItemId: Number(p.items[0].id), claimToken, status: "SUCCESS" as const, providerReference: p.items[0].providerReference };
    await withTx((tx) => intentService.claimExecution(tx, { intentId: p.intentId, intentItemId: Number(p.items[0].id), claimToken }, actor));
    const a = await withTx((tx) => intentService.markExecution(tx, payload, actor));
    const b = await withTx((tx) => intentService.markExecution(tx, payload, actor));
    expect(a.idempotent).toBe(false);
    expect(b.idempotent).toBe(true);
    expect((await itemsOf(p.intentId))[0].providerReference).toBe(p.items[0].providerReference);
  });

  it("يرفض تسجيل النتيجة بلا مطالبة تنفيذ", async () => {
    const p = await prepared();
    await expect(withTx((tx) => intentService.markExecution(tx, {
      intentId: p.intentId,
      intentItemId: Number(p.items[0].id),
      claimToken: "missing-claim-token",
      status: "SUCCESS",
      providerReference: p.items[0].providerReference,
    }, actor))).rejects.toThrow(/ابدأ إصدار البطاقة/);
  });

  it("سباق نافذتين يمنح مطالبة واحدة فقط حتى للمستخدم نفسه", async () => {
    const p = await prepared();
    const base = { intentId: p.intentId, intentItemId: Number(p.items[0].id) };
    const results = await Promise.allSettled([
      withTx((tx) => intentService.claimExecution(tx, { ...base, claimToken: "window-one-claim" }, actor)),
      withTx((tx) => intentService.claimExecution(tx, { ...base, claimToken: "window-two-claim" }, actor)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("إعادة المطالبة بالرمز نفسه idempotent", async () => {
    const p = await prepared();
    const input = { intentId: p.intentId, intentItemId: Number(p.items[0].id), claimToken: "same-window-claim" };
    const first = await withTx((tx) => intentService.claimExecution(tx, input, actor));
    const replay = await withTx((tx) => intentService.claimExecution(tx, input, actor));
    expect(first.replay).toBe(false);
    expect(replay.replay).toBe(true);
    expect(replay.providerIdempotencyKey).toBe(first.providerIdempotencyKey);
  });

  it("صاحب المطالبة يسجل بعد انتهاء المهلة ما لم تُسترد المطالبة", async () => {
    const p = await prepared();
    const intentItemId = Number(p.items[0].id);
    const claimToken = "expired-owner-claim";
    await withTx((tx) => intentService.claimExecution(tx, { intentId: p.intentId, intentItemId, claimToken }, actor));
    await db().execute(sql`
      UPDATE digitalSaleExecutionClaims SET expiresAt = DATE_SUB(NOW(), INTERVAL 1 MINUTE)
      WHERE intentItemId = ${intentItemId}
    `);
    const marked = await withTx((tx) => intentService.markExecution(tx, {
      intentId: p.intentId, intentItemId, claimToken, status: "SUCCESS", providerReference: p.items[0].providerReference,
    }, actor));
    expect(marked.status).toBe("SUCCESS");
  });

  it("لا يُعاد إسناد مطالبة منتهية بلا تكامل مزوّد يستهلك مفتاح idempotency فعلياً", async () => {
    const p = await prepared();
    const intentItemId = Number(p.items[0].id);
    await withTx((tx) => intentService.claimExecution(tx, {
      intentId: p.intentId, intentItemId, claimToken: "old-window-claim",
    }, actor));
    await db().execute(sql`
      UPDATE digitalSaleExecutionClaims SET expiresAt = DATE_SUB(NOW(), INTERVAL 1 MINUTE)
      WHERE intentItemId = ${intentItemId}
    `);
    await expect(withTx((tx) => intentService.claimExecution(tx, {
      intentId: p.intentId, intentItemId, claimToken: "new-window-claim",
    }, actor))).rejects.toThrow(/مراجعة|نافذة|قيد التنفيذ/);
    // انتهاء المهلة لا يبطل المالك الأصلي بذاته. عند غياب exactly-once حقيقي لدى
    // المزوّد، السماح لنافذة ثانية قد يكرر إصدار قيمة خارجية.
    await withTx((tx) => intentService.markExecution(tx, {
      intentId: p.intentId, intentItemId, claimToken: "old-window-claim", status: "SUCCESS", providerReference: p.items[0].providerReference,
    }, actor));
  });

  it("الإعداد يمنع تكرار المرجع لدى المزوّد نفسه قبل الإصدار", async () => {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "500000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);
    const same = "SAME-REF";
    await expect(withTx((tx) => intentService.prepare(tx, {
      clientRequestId: "duplicate-ref-before-issue", branchId: 1, shiftId: 1, paymentMethod: "CASH", cartFingerprint: "fp-dup",
      lines: [line(offeringId, priced.get(offeringId)!, { providerReference: same }), line(offeringId, priced.get(offeringId)!, { providerReference: same })],
    }, actor))).rejects.toThrow(/الرقم نفسه|محفوظ/);
  });

  it("الرقم الداخلي مطلوب لكل المزوّدين بغض النظر عن السياسة القديمة", async () => {
    const req = await prepared({ referencePolicy: "REQUIRED" });
    await withTx((tx) => claimAndMark(tx, {
      intentId: req.intentId, intentItemId: Number(req.items[0].id), status: "SUCCESS", providerReference: null,
    }, actor));

    const none = await prepared({ referencePolicy: "NONE" });
    await withTx((tx) => claimAndMark(tx, {
      intentId: none.intentId, intentItemId: Number(none.items[0].id), status: "SUCCESS", providerReference: "R",
    }, actor));
  });

  it("نجاح الكرت نهائي: لا الكاشير ولا المدير يستطيع تحويله إلى فشل", async () => {
    const p = await prepared();
    await withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[0].id), status: "SUCCESS", providerReference: "REF-Z",
    }, actor));
    await expect(withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[0].id), status: "FAILED", providerReference: null,
    }, actor))).rejects.toThrow(/immutable|نهائي|نجاح|بنجاح|مغلقة/i);

    await expect(withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[0].id), status: "FAILED", providerReference: null,
    }, manager))).rejects.toThrow(/immutable|نهائي|نجاح|بنجاح|مغلقة/i);
    expect((await itemsOf(p.intentId))[0].fulfillmentStatus).toBe("SUCCESS");
  });

  it("فشل/عدم تأكيد أيّ بند ⇒ النيّة NEEDS_REVIEW لا EXECUTED", async () => {
    const p = await prepared({ count: 2 });
    await withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[0].id), status: "SUCCESS", providerReference: "OK-1",
    }, actor));
    await withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[1].id), status: "UNKNOWN", providerReference: null,
    }, actor));
    expect((await intentRow(p.intentId)).status).toBe("NEEDS_REVIEW");
  });

  it("نيّة مستخدم آخر محجوبة عن الكاشير ومتاحة للمدير", async () => {
    const p = await prepared();
    const other = { userId: 99, branchId: 1, role: "cashier" } as const;
    await db().insert(s.users).values({ id: 99, openId: "u99", name: "كاشير آخر", role: "cashier", branchId: 1, loginMethod: "local" });
    await expect(withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[0].id), status: "SUCCESS", providerReference: "R-9",
    }, other))).rejects.toMatchObject({ code: "FORBIDDEN" });

    await withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[0].id), status: "SUCCESS", providerReference: "R-9",
    }, manager));
    expect((await itemsOf(p.intentId))[0].fulfillmentStatus).toBe("SUCCESS");
  });
});

describe("ش٧ — الإلغاء والانتهاء وطابور المراجعة", () => {
  async function prepared(count = 1) {
    const providerId = await mkProvider();
    const walletId = await mkWallet(providerId, "500000");
    const offeringId = await mkOffering(providerId, { walletId });
    const priced = await publish(1, providerId, [{ offeringId, providerShare: "9500" }]);
    const lines = Array.from({ length: count }, () => line(offeringId, priced.get(offeringId)!));
    const r = await withTx((tx) => intentService.prepare(tx, {
      clientRequestId: `req-${Math.random().toString(36).slice(2, 12)}`, branchId: 1, shiftId: 1,
      paymentMethod: "CASH", cartFingerprint: "fp", lines,
    }, actor));
    return { ...r, walletId, items: await itemsOf(r.intentId) };
  }

  it("إلغاء قبل أي تنفيذ يحرّر الحجز كاملاً", async () => {
    const p = await prepared();
    expect((await wallet(p.walletId)).reservedBalance).toBe("9500.00");
    const res = await withTx((tx) => intentService.cancelIntent(tx, { intentId: p.intentId }, actor));
    expect(res.outcome).toBe("CANCELLED");
    expect((await wallet(p.walletId)).reservedBalance).toBe("0.00");
    expect((await intentRow(p.intentId)).status).toBe("CANCELLED");
    expect((await itemsOf(p.intentId))[0].providerReference).toBeNull();
  });

  it("إغلاق نافذة بعد بدء الإصدار يبقي الحجز وينقل العملية للمراجعة", async () => {
    const p = await prepared();
    await withTx((tx) => intentService.claimExecution(tx, {
      intentId: p.intentId,
      intentItemId: Number(p.items[0].id),
      claimToken: "abandoned-provider-step",
    }, actor));
    const res = await withTx((tx) => intentService.cancelIntent(tx, { intentId: p.intentId }, actor));
    expect(res.outcome).toBe("NEEDS_REVIEW");
    expect((await intentRow(p.intentId)).status).toBe("NEEDS_REVIEW");
    expect((await wallet(p.walletId)).reservedBalance).toBe("9500.00");
  });

  it("معيار خروج ش٧: كرتٌ نُفِّذ لا يُلغى ولا يُحرَّر حجزه — ينتقل للمراجعة", async () => {
    const p = await prepared(2);
    await withTx((tx) => claimAndMark(tx, {
      intentId: p.intentId, intentItemId: Number(p.items[0].id), status: "SUCCESS", providerReference: "ISSUED-1",
    }, actor));

    const res = await withTx((tx) => intentService.cancelIntent(tx, { intentId: p.intentId, reason: "أغلق المتصفّح" }, actor));
    expect(res.outcome).toBe("NEEDS_REVIEW");
    expect((await intentRow(p.intentId)).status).toBe("NEEDS_REVIEW");
    // الحجز **باقٍ كاملاً** (كرتان × ٩٥٠٠): للكرت الصادر أثرٌ ماليّ مستحقّ لا يُمحى،
    // ولا يُفكّ الحجز جزئياً هنا — التسوية قرارٌ إداريّ في المراجعة.
    expect((await wallet(p.walletId)).reservedBalance).toBe("19000.00");
    // والكرت الصادر ما زال مسجَّلاً بمرجعه — قابلٌ للاسترداد الإداريّ.
    const items = await itemsOf(p.intentId);
    expect(items.find((i) => i.fulfillmentStatus === "SUCCESS")?.providerReference).toBe(p.items[0].providerReference);

    const queue = await intentService.listNeedsReview(db(), { branchId: 1 });
    expect(queue).toHaveLength(1);
    expect(Number(queue[0].successCount)).toBe(1);
    expect(Number(queue[0].itemCount)).toBe(2);
  });

  it("الكنّاس: نيّة مهجورة بلا تنفيذ ⇒ EXPIRED وتحرير، وبتنفيذٍ ⇒ NEEDS_REVIEW بلا تحرير", async () => {
    const clean = await prepared();
    const dirty = await prepared();
    await withTx((tx) => claimAndMark(tx, {
      intentId: dirty.intentId, intentItemId: Number(dirty.items[0].id), status: "SUCCESS", providerReference: "REF-D",
    }, actor));

    const past = new Date(Date.now() - 60_000);
    await db().update(s.digitalSaleIntents).set({ expiresAt: past });

    const res = await withTx((tx) => intentService.expireStaleIntents(tx, new Date()));
    expect(res.expired).toBe(1);
    expect(res.needsReview).toBe(1);
    expect((await intentRow(clean.intentId)).status).toBe("EXPIRED");
    expect((await intentRow(dirty.intentId)).status).toBe("NEEDS_REVIEW");
    // محفظة النيّة النظيفة تحرّرت، ومحفظة المنفَّذة بقيت محجوزة.
    expect(await intentService.activeReservedTotal(db(), clean.walletId)).toBe("0.00");
    expect(await intentService.activeReservedTotal(db(), dirty.walletId)).toBe("9500.00");
  });

  it("تحرير مزدوج لا يُنتج رصيداً محجوزاً سالباً", async () => {
    const p = await prepared();
    await withTx((tx) => intentService.cancelIntent(tx, { intentId: p.intentId }, actor));
    await withTx((tx) => intentService.cancelIntent(tx, { intentId: p.intentId }, actor));
    const w = await wallet(p.walletId);
    expect(w.reservedBalance).toBe("0.00");
    expect(Number(w.reservedBalance)).toBeGreaterThanOrEqual(0);
  });
});
