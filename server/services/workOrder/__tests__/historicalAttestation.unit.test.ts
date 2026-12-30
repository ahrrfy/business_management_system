import { describe, expect, it, vi, beforeEach } from "vitest";
import { computePrintEstimate } from "../../printPricing/compute";
import {
  createPostingIntent,
  createPostingIntentEvidence,
  creditLine,
  debitLine,
} from "../../accounting/postingEngine";
import { parseAttestationsCsv } from "../../../../scripts/reconcile-workorder-invoice-history";

const hoisted = vi.hoisted(() => ({
  applyMovementMock: vi.fn(),
  postEntryMock: vi.fn(),
  syncSadaqahMock: vi.fn(),
  assertMaterialsMock: vi.fn(),
  lockScopeMock: vi.fn(),
  lockGateMock: vi.fn(),
  getActiveLockMock: vi.fn(),
  recordEventMock: vi.fn(),
  logAuditMock: vi.fn(),
}));

vi.mock("../../inventoryService", () => ({
  applyMovement: hoisted.applyMovementMock,
}));
vi.mock("../../ledgerService", () => ({
  postEntry: hoisted.postEntryMock,
}));
vi.mock("../../zakatSadaqah/invoiceHook", () => ({
  syncInvoiceSadaqahInTx: hoisted.syncSadaqahMock,
}));
vi.mock("../../inventory/materialEligibility", () => ({
  assertStockedOwnedMaterials: hoisted.assertMaterialsMock,
}));
vi.mock("../../inventory/economicOwnership", () => ({
  lockEconomicInventoryScope: hoisted.lockScopeMock,
}));
vi.mock("../../reports/monthCloseGate", () => ({
  lockFinancialPostingGate: hoisted.lockGateMock,
}));
vi.mock("../../periodLockService", () => ({
  getActiveLock: hoisted.getActiveLockMock,
}));
vi.mock("../../workOrderEvents", () => ({
  recordWorkOrderEvent: hoisted.recordEventMock,
}));
vi.mock("../../auditService", () => ({
  logAuditTx: hoisted.logAuditMock,
}));

import {
  aggregateMaterialsForInvoiceSnapshot,
  attestHistoricalWorkOrderMaterialsInTx,
  classifyHistoricalWorkOrderCohort,
  computeEffectiveOpenPeriodDate,
  resolveEffectiveWorkOrderInvoiceBaseQuantity,
} from "../historicalAttestation";

describe("printPricing compute — derivedMaterials (0439)", () => {
  const settings = {
    pricingMode: "MARGIN" as const,
    defaultMarginPercent: "20",
    setupFee: "0",
  };

  it("derives 4-decimal m² flex roll + finishing quantities and aggregates duplicate variantIds", () => {
    const res = computePrintEstimate(
      {
        category: "WIDE",
        mediaId: 1,
        width: "3",
        height: "2",
        quantity: 2,
        finishingIds: [10, 11],
      },
      {
        settings,
        media: {
          name: "فلكس كوري",
          pricePerSqm: "5000",
          materialVariantId: 101,
          consumptionBasis: "PER_SQM",
          consumptionFactor: "1.05",
        },
        finishings: [
          {
            name: "حلقات معدنية",
            unit: "PER_COPY",
            price: "1000",
            materialVariantId: 202,
            consumptionBasis: "PER_UNIT",
            consumptionFactor: "4",
          },
          {
            name: "هامش تقوية فلكس",
            unit: "PER_JOB",
            price: "2000",
            materialVariantId: 101,
            consumptionBasis: "PER_JOB",
            consumptionFactor: "0.4",
          },
        ],
      },
    );

    // Area = 3 * 2 * 2 = 12 m²; flex = 12 * 1.05 + 0.4 = 12.6 + 0.4 = 13 m²; grommets = 2 * 4 = 8
    expect(res.areaSqm).toBe("12");
    expect(res.units).toBe(2);
    expect(res.derivedMaterials).toEqual([
      {
        variantId: 101,
        baseQuantity: 13,
        labelSnapshot: "فلكس كوري",
        source: "PRINT_CALCULATOR",
      },
      {
        variantId: 202,
        baseQuantity: 8,
        labelSnapshot: "حلقات معدنية",
        source: "PRINT_CALCULATOR",
      },
    ]);
  });

  it("derives sheet/face paper upcharge materials for SMALL format and returns [] when unlinked", () => {
    const unlinked = computePrintEstimate(
      {
        category: "SMALL",
        paperSize: "A4",
        colorMode: "COLOR",
        sides: 2,
        copies: 25,
        pagesPerCopy: 2,
      },
      { settings, facePrice: "100", finishings: [] },
    );
    expect(unlinked.derivedMaterials).toEqual([]);

    const linked = computePrintEstimate(
      {
        category: "SMALL",
        paperSize: "A4",
        colorMode: "COLOR",
        sides: 2,
        copies: 25,
        pagesPerCopy: 2,
        paperUpchargeId: 5,
      },
      {
        settings,
        facePrice: "100",
        paperUpcharge: {
          name: "ورق كوشيه 300غ",
          unit: "PER_SHEET",
          upcharge: "50",
          materialVariantId: 303,
          consumptionBasis: "PER_SHEET",
          consumptionFactor: "1",
        },
        finishings: [],
      },
    );
    // sheets = 25 * ceil(2 / 2) = 25
    expect(linked.derivedMaterials).toEqual([
      {
        variantId: 303,
        baseQuantity: 25,
        labelSnapshot: "ورق كوشيه 300غ",
        source: "PRINT_CALCULATOR",
      },
    ]);
  });
});

describe("historicalAttestation pure helpers & TRAP invariants", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("TRAP-01: resolves integer baseQuantity >= 1 for commercial invoiceItems", () => {
    expect(
      resolveEffectiveWorkOrderInvoiceBaseQuantity({
        woQuantity: 3,
        baseBaseQuantity: null,
      }),
    ).toBe(3);
    expect(
      resolveEffectiveWorkOrderInvoiceBaseQuantity({
        woQuantity: 2,
        baseBaseQuantity: 24,
      }),
    ).toBe(24);
  });

  it("TRAP-02: aggregates multi-row workOrderMaterials per variantId and skips services/bundles", () => {
    const res = aggregateMaterialsForInvoiceSnapshot([
      { variantId: 50, baseQuantity: 4.5, unitCost: "2000.00", lineCost: "9000.00" },
      { variantId: 50, baseQuantity: 1.5, unitCost: "2400.00", lineCost: "3600.00" },
      { variantId: 77, baseQuantity: 10, unitCost: "100.00", lineCost: "1000.00", isService: true },
      { variantId: 88, baseQuantity: 2, unitCost: "500.00", lineCost: "1000.00", isBundle: true },
    ]);

    expect(res.totalMaterialsCost.toFixed(2)).toBe("12600.00");
    expect(res.aggregated).toEqual([
      {
        materialVariantId: 50,
        baseQuantity: 6,
        unitCost: "2100.00", // 12600 / 6
        lineCost: "12600.00",
      },
    ]);
  });

  it("TRAP-08: advances entryDate to open period when original invoice month is locked", () => {
    const orig = new Date("2026-09-15T10:00:00.000Z");
    const now = new Date("2026-12-03T12:00:00.000Z");

    expect(
      computeEffectiveOpenPeriodDate({
        originalInvoiceDate: orig,
        cutoffDate: "2026-10-31",
        now,
      }),
    ).toBe(now);

    expect(
      computeEffectiveOpenPeriodDate({
        originalInvoiceDate: orig,
        cutoffDate: "2026-08-31",
        now,
      }),
    ).toBe(orig);
  });

  it("classifies Cohort A, B1, B2 (#117921), and C accurately", () => {
    // Live catastrophe #117921: PAID, 0 materials, 0 invoiceItems, no BOM -> Cohort B2
    expect(
      classifyHistoricalWorkOrderCohort({
        invoiceStatus: "PAID",
        hasRecordedMaterials: false,
        recordedMaterialsCost: "0.00",
        hasExistingInvoiceItem: false,
        existingServiceMaterialsCount: 0,
        hasDeterministicServiceBom: false,
      }),
    ).toBe("COHORT_B2_CUSTOM_UNATTESTED_ZERO_COST");

    // Direct-delivered WO with materials where deliver.ts left invoiceItems.lineCost = 0.00 -> Cohort A
    expect(
      classifyHistoricalWorkOrderCohort({
        invoiceStatus: "PAID",
        hasRecordedMaterials: true,
        recordedMaterialsCost: "18000.00",
        hasExistingInvoiceItem: true,
        existingInvoiceItemLineCost: "0.00",
        existingServiceMaterialsCount: 0,
        serviceMaterialsSnapshotted: false,
        hasDeterministicServiceBom: false,
      }),
    ).toBe("COHORT_A_RECORDED_MATERIALS");

    // Service WO with deterministic BOM -> Cohort B1
    expect(
      classifyHistoricalWorkOrderCohort({
        invoiceStatus: "PAID",
        hasRecordedMaterials: false,
        recordedMaterialsCost: "0.00",
        hasExistingInvoiceItem: false,
        existingServiceMaterialsCount: 0,
        hasDeterministicServiceBom: true,
      }),
    ).toBe("COHORT_B1_DETERMINISTIC_BOM_CANDIDATE");

    // Cancelled/Returned invoice missing presentation item -> Cohort C
    expect(
      classifyHistoricalWorkOrderCohort({
        invoiceStatus: "RETURNED",
        hasRecordedMaterials: false,
        recordedMaterialsCost: "0.00",
        hasExistingInvoiceItem: false,
        existingServiceMaterialsCount: 0,
        hasDeterministicServiceBom: false,
      }),
    ).toBe("COHORT_C_REVERSED_OR_VOIDED");
  });

  it("enforces owner/admin authority and parses --attest-csv rows cleanly", async () => {
    await expect(
      attestHistoricalWorkOrderMaterialsInTx(
        {} as never,
        { userId: 9, branchId: 1, role: "cashier", isOwner: false },
        {
          workOrderId: 117921,
          mode: "COST_ONLY",
          materials: [{ variantId: 10, baseQuantity: "6" }],
          reason: "اختبار صلاحية",
        },
      ),
    ).rejects.toThrow(/محصورة بالمالك/);

    const parsed = parseAttestationsCsv(
      [
        "workOrderId,mode,variantId,baseQuantity,unitCostOverride,reason",
        "117921,COST_ONLY,101,6.5,2500.00,بوستر فلكس ٣×٢م امتصه الجرد",
        "117921,COST_ONLY,202,8,150.00,بوستر فلكس ٣×٢م امتصه الجرد",
      ].join("\n"),
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.workOrderId).toBe(117921);
    expect(parsed[0]!.mode).toBe("COST_ONLY");
    expect(parsed[0]!.materials).toHaveLength(2);
    expect(parsed[0]!.materials[0]).toEqual({
      variantId: 101,
      baseQuantity: "6.5",
      unitCostOverride: "2500.00",
    });
  });

  it("validates ADJUST_WO_RETRO_COGS canonical postingIntent across STOCK_AND_COST, COST_ONLY, and WIP Cohort A", () => {
    for (const counterRole of ["INVENTORY", "LOSSES", "WORK_IN_PROGRESS"] as const) {
      const source = {
        roleDebits: { COGS: "18500.00" },
        roleCredits: { [counterRole]: "18500.00" },
      };
      const intent = createPostingIntent(
        "ADJUST_WO_RETRO_COGS",
        "ADJUST",
        [debitLine("COGS", "18500.00"), creditLine(counterRole, "18500.00")],
        source,
      );
      const evidence = createPostingIntentEvidence(intent, {
        amount: "18500.00",
        revenue: "0.00",
        cost: "18500.00",
        profit: "-18500.00",
        taxAmount: "0.00",
        ...source,
      });
      expect(evidence.postingProfile).toBe("ADJUST_WO_RETRO_COGS");
    }
  });
});
