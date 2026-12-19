import fs from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { getOperationPermission } from "@shared/operationPermissions";
import {
  resolveRecipeSubstitutions,
  upsertBundleMaterialSubstitution,
} from "@shared/recipeSubstitutionTypes";
import { ENTRY_TYPE_PROFILES, PROFILE_POLICIES } from "../accounting/postingEngine";
import { resolveCancellationSupplierKindFromOriginalPosting } from "../voucher/approval";
import { voucherPostingPlan } from "../voucher/posting";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
}

describe("PR #6 — Delivery, Settlement, Consignment & Production Remediation", () => {
  it("routes CONSIGNOR payment vouchers to CONSIGNMENT_PAYABLE (2632) instead of AP while keeping standard SUPPLIER on AP", () => {
    expect(ENTRY_TYPE_PROFILES.PAYMENT_OUT).toContain("PAYMENT_OUT_CONSIGNOR");
    expect(ENTRY_TYPE_PROFILES.PAYMENT_IN).toContain("PAYMENT_IN_CONSIGNOR_REFUND");
    expect(PROFILE_POLICIES.PAYMENT_OUT_CONSIGNOR).toBeDefined();
    expect(PROFILE_POLICIES.PAYMENT_IN_CONSIGNOR_REFUND).toBeDefined();

    const consignorOut = voucherPostingPlan({
      entryType: "PAYMENT_OUT",
      partyType: "SUPPLIER",
      cashBucket: "TREASURY",
      paymentMethod: "CASH",
      amount: new Decimal("125000.00"),
      supplierKind: "CONSIGNOR",
    });
    expect(consignorOut?.intent.profile).toBe("PAYMENT_OUT_CONSIGNOR");
    expect(
      Decimal.isDecimal(consignorOut?.sourceComponents.roleDebits?.CONSIGNMENT_PAYABLE)
        ? consignorOut?.sourceComponents.roleDebits?.CONSIGNMENT_PAYABLE.toFixed(2)
        : String(consignorOut?.sourceComponents.roleDebits?.CONSIGNMENT_PAYABLE),
    ).toBe("125000.00");
    expect(
      Decimal.isDecimal(consignorOut?.sourceComponents.roleCredits?.TREASURY_CASH)
        ? consignorOut?.sourceComponents.roleCredits?.TREASURY_CASH.toFixed(2)
        : String(consignorOut?.sourceComponents.roleCredits?.TREASURY_CASH),
    ).toBe("125000.00");

    const consignorRefundIn = voucherPostingPlan({
      entryType: "PAYMENT_IN",
      partyType: "SUPPLIER",
      cashBucket: "DRAWER",
      paymentMethod: "CASH",
      amount: new Decimal("25000.00"),
      supplierKind: "CONSIGNOR",
    });
    expect(consignorRefundIn?.intent.profile).toBe("PAYMENT_IN_CONSIGNOR_REFUND");
    expect(
      Decimal.isDecimal(consignorRefundIn?.sourceComponents.roleDebits?.CASH)
        ? consignorRefundIn?.sourceComponents.roleDebits?.CASH.toFixed(2)
        : String(consignorRefundIn?.sourceComponents.roleDebits?.CASH),
    ).toBe("25000.00");
    expect(
      Decimal.isDecimal(consignorRefundIn?.sourceComponents.roleCredits?.CONSIGNMENT_PAYABLE)
        ? consignorRefundIn?.sourceComponents.roleCredits?.CONSIGNMENT_PAYABLE.toFixed(2)
        : String(consignorRefundIn?.sourceComponents.roleCredits?.CONSIGNMENT_PAYABLE),
    ).toBe("25000.00");

    const regularSupplierOut = voucherPostingPlan({
      entryType: "PAYMENT_OUT",
      partyType: "SUPPLIER",
      cashBucket: "TREASURY",
      paymentMethod: "CASH",
      amount: new Decimal("125000.00"),
      supplierKind: "REGULAR",
    });
    expect(regularSupplierOut?.intent.profile).toBe("PAYMENT_OUT_SUPPLIER");
    expect(
      Decimal.isDecimal(regularSupplierOut?.sourceComponents.roleDebits?.AP)
        ? regularSupplierOut?.sourceComponents.roleDebits?.AP.toFixed(2)
        : String(regularSupplierOut?.sourceComponents.roleDebits?.AP),
    ).toBe("125000.00");

    // Reversing a historical CONSIGNOR voucher originally posted to AP must reverse AP, not CONSIGNMENT_PAYABLE
    expect(
      resolveCancellationSupplierKindFromOriginalPosting({
        postingProfiles: ["PAYMENT_OUT_SUPPLIER"],
        journalRoles: ["AP", "TREASURY_CASH"],
        fallbackSupplierKind: "CONSIGNOR",
      }),
    ).toBe("REGULAR");
    expect(
      resolveCancellationSupplierKindFromOriginalPosting({
        postingProfiles: [null],
        journalRoles: ["ACCOUNTS_PAYABLE", "CASH"],
        fallbackSupplierKind: "CONSIGNOR",
      }),
    ).toBe("REGULAR");
    expect(
      resolveCancellationSupplierKindFromOriginalPosting({
        postingProfiles: ["PAYMENT_OUT_CONSIGNOR"],
        journalRoles: ["CONSIGNMENT_PAYABLE", "TREASURY_CASH"],
        fallbackSupplierKind: "CONSIGNOR",
      }),
    ).toBe("CONSIGNOR");
    expect(
      resolveCancellationSupplierKindFromOriginalPosting({
        postingProfiles: [],
        journalRoles: [],
        fallbackSupplierKind: "CONSIGNOR",
      }),
    ).toBe("CONSIGNOR");
  });

  it("registers governed consignments.voidNote in the canonical operation catalog with unambiguous Arabic label", () => {
    const voidNoteOp = getOperationPermission("consignments.voidNote");
    expect(voidNoteOp).toBeDefined();
    expect(voidNoteOp?.label).toContain("إلغاء سند الأمانة");

    const noteServiceSrc = readRepoFile("server/services/consignment/noteService.ts");
    expect(noteServiceSrc).toContain("export async function voidConsignmentNote");
    expect(noteServiceSrc).toContain("[ملغى:");
  });

  it("detaches returned online orders from old courier, renews 24h stock reservation, and persists returnReason across 1-step & 2-step returns", () => {
    const returnsSrc = readRepoFile("server/services/delivery/returns.ts");
    expect(returnsSrc).toContain('status: "PROCESSING" as const');
    expect(returnsSrc).toContain("deliveryPartyId: null");
    expect(returnsSrc).toContain("DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 24 HOUR)");
    expect(returnsSrc).toContain("resolvedReturnReason");
    expect(returnsSrc).toContain("returnReason: resolvedReturnReason");

    const workflowReturnsSrc = readRepoFile("server/services/delivery/workflow/returns.ts");
    expect(workflowReturnsSrc).toContain("returnReason: input.evidence.trim()");
  });

  it("shows unambiguous parcel collection labels + parcelStatus badge and auto-prefills governorate fee & single active party on invoice dispatch", () => {
    const tableSrc = readRepoFile("client/src/components/delivery/DeliveryConsignmentsTable.tsx");
    expect(tableSrc).toContain('"مقبوض بالكامل" : "لم يُقبض"');
    expect(tableSrc).not.toMatch(/:\s*"لم\s+يحصل"/);
    expect(tableSrc).toContain("PARCEL_STATUS[c.parcelStatus]");

    const dispatchDlgSrc = readRepoFile("client/src/components/delivery/InvoiceDispatchDialog.tsx");
    expect(dispatchDlgSrc).toContain("const initGovQuote = initGov ? deliveryFeeFor(initGov) : 0;");
    expect(dispatchDlgSrc).toContain("parties.length === 1");
  });

  it("delivers 2-column sticky settlement layout, non-destructive statement number editing, cashLegTarget matching, 1-click exact match, and 250 IQD rounding", () => {
    const settleTabSrc = readRepoFile("client/src/components/delivery/DeliverySettleTab.tsx");
    expect(settleTabSrc).toContain("onStatementNumberChange={setStatementNumber}");
    expect(settleTabSrc).toMatch(/partyRow\?\.partyType === "COMPANY" && \(\s*<>\s*<CompanyStatementBox/);
    expect(settleTabSrc).toContain("xl:grid-cols-[minmax(0,1fr)_400px]");
    expect(settleTabSrc).toContain("xl:sticky xl:top-3");
    expect(settleTabSrc).toContain("حساب البطاقة المصرفية");
    expect(settleTabSrc).toContain("تقسيم: درج الوردية + البطاقة");
    expect(settleTabSrc).toContain("cashLegTarget={cashLegTarget}");
    expect(settleTabSrc).toContain("onMatchExactNet=");
    const tenderSyncEffect = settleTabSrc.slice(
      settleTabSrc.indexOf("const countedBreakdownRef"),
      settleTabSrc.indexOf("const submit ="),
    );
    expect(tenderSyncEffect).toContain("Object.keys(prev).length === 0 ? prev : {}");
    expect(tenderSyncEffect).not.toMatch(/setCountedBreakdown\(\s*\{\s*\}\s*\)/);
    expect(tenderSyncEffect).not.toMatch(/\[\s*[\s\S]*?\bcountedBreakdown\s*,/);

    const summarySrc = readRepoFile("client/src/components/delivery/DeliverySettleSummaryCard.tsx");
    expect(summarySrc).toContain("النقد مطابق للصافي");
    expect(summarySrc).toContain("Math.abs(cashDiff) <= 250.001");
    expect(summarySrc).toContain("{showCashCounter && <CashCounter");

    const partialDlgSrc = readRepoFile("client/src/components/delivery/PartialDeliverySettlementDialog.tsx");
    expect(partialDlgSrc).toContain('{shift.userName ? ` (${shift.userName})` : ""}');

    const centerSrc = readRepoFile("client/src/pages/DeliveryCenter.tsx");
    expect(centerSrc).toContain('value: "parties-hub"');
    expect(centerSrc).toContain('value: "pricing-zones"');

    const collectMutSrc = readRepoFile("client/src/components/reception/collect/useCollectMutations.ts");
    expect(collectMutSrc).toContain("لم يدخل الدرج نقد الآن");
  });

  it("applies bundle-wide material substitution qtyPerOutputBase and unit-factor conversion math", () => {
    const bundleSrc = readRepoFile("server/services/production/bundleProduction.ts");
    expect(bundleSrc).not.toMatch(/sub\.recipeId\s*!=\s*null\s*&&\s*sub\.qtyPerOutputBase/);
    expect(bundleSrc).toContain('sub.qtyPerOutputBase != null && String(sub.qtyPerOutputBase).trim() !== ""');

    const subDlgSrc = readRepoFile("client/src/components/production/MaterialSubstitutionDialog.tsx");
    expect(subDlgSrc).toContain("allowBundleWide");
    expect(subDlgSrc).toContain("const handleUnitChange =");

    const scopedFirst = upsertBundleMaterialSubstitution(
      [],
      {
        recipeId: 10,
        originalVariantId: 5,
        substituteVariantId: 50,
        substituteProductUnitId: null,
        qtyPerOutputBase: "2",
      },
      [10, 20],
    );
    const promotedBundleWide = upsertBundleMaterialSubstitution(
      scopedFirst,
      {
        recipeId: undefined,
        originalVariantId: 5,
        substituteVariantId: 55,
        substituteProductUnitId: null,
        qtyPerOutputBase: "3",
      },
      [10, 20],
    );
    expect(promotedBundleWide).toEqual([
      {
        recipeId: undefined,
        originalVariantId: 5,
        substituteVariantId: 55,
        substituteProductUnitId: null,
        qtyPerOutputBase: "3",
      },
    ]);

    const overriddenForRecipe10 = upsertBundleMaterialSubstitution(
      promotedBundleWide,
      {
        recipeId: 10,
        originalVariantId: 5,
        substituteVariantId: 60,
        substituteProductUnitId: null,
        qtyPerOutputBase: "1.5",
      },
      [10, 20],
    );
    expect(overriddenForRecipe10).toEqual([
      {
        recipeId: 20,
        originalVariantId: 5,
        substituteVariantId: 55,
        substituteProductUnitId: null,
        qtyPerOutputBase: "3",
      },
      {
        recipeId: 10,
        originalVariantId: 5,
        substituteVariantId: 60,
        substituteProductUnitId: null,
        qtyPerOutputBase: "1.5",
      },
    ]);

    const resolvedMixed = resolveRecipeSubstitutions(
      [
        {
          recipeId: undefined,
          originalVariantId: 5,
          substituteVariantId: 55,
          substituteProductUnitId: null,
          qtyPerOutputBase: "3",
        },
        {
          recipeId: 10,
          originalVariantId: 5,
          substituteVariantId: 60,
          substituteProductUnitId: null,
          qtyPerOutputBase: "1.5",
        },
      ],
      10,
      new Set([5]),
    );
    expect(resolvedMixed).toHaveLength(1);
    expect(resolvedMixed[0]?.substituteVariantId).toBe(60);
    expect(resolvedMixed[0]?.recipeId).toBe(10);
  });
});
