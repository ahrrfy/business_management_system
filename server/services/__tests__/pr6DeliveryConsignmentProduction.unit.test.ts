import fs from "node:fs";
import path from "node:path";
import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { getOperationPermission } from "@shared/operationPermissions";
import {
  effectiveSubstitutedLineQty,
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

  it("applies bundle-wide material substitution qtyPerOutputBase and unit-factor conversion math without clobbering multi-recipe base rates", () => {
    const bundleSrc = readRepoFile("server/services/production/bundleProduction.ts");
    expect(bundleSrc).toContain("effectiveSubstitutedLineQty");

    const subDlgSrc = readRepoFile("client/src/components/production/MaterialSubstitutionDialog.tsx");
    expect(subDlgSrc).toContain("allowBundleWide");
    expect(subDlgSrc).toContain("const handleUnitChange =");
    expect(subDlgSrc).toContain("substitutionRatio");

    // Exact reproduction of bundleProduction.test.ts two-recipe shared-material math:
    // Recipe 1 (batch 4, line 2.5000) + Recipe 2 (batch 2, line 1.0000) with bundle-wide sub { qtyPerOutputBase: "2.5000" }
    const sharedBundleSub = [
      {
        originalVariantId: 1,
        substituteVariantId: 7,
        qtyPerOutputBase: "2.5000",
      },
    ];
    const r1Winner = resolveRecipeSubstitutions(sharedBundleSub, 1, new Set([1]))[0]!;
    const r2Winner = resolveRecipeSubstitutions(sharedBundleSub, 2, new Set([1]))[0]!;
    expect(r1Winner.recipeId).toBeUndefined();
    expect(r2Winner.recipeId).toBeUndefined();
    const r1EffectiveQty = effectiveSubstitutedLineQty("2.5000", r1Winner);
    const r2EffectiveQty = effectiveSubstitutedLineQty("1.0000", r2Winner);
    expect(r1EffectiveQty).toBe("2.5000");
    expect(r2EffectiveQty).toBe("1.0000");
    const totalConsumed = new Decimal(r1EffectiveQty)
      .times(4)
      .plus(new Decimal(r2EffectiveQty).times(2));
    expect(totalConsumed.toNumber()).toBe(12);
    expect(new Decimal(50).minus(totalConsumed).toNumber()).toBe(38);

    // When unit conversion / substitutionRatio (e.g. 2x) IS explicitly set on a bundle-wide sub, each recipe scales proportionally
    const scaledBundleSub = [
      {
        originalVariantId: 1,
        substituteVariantId: 7,
        qtyPerOutputBase: "5.0000",
        substitutionRatio: "2",
      },
    ];
    const r1Scaled = effectiveSubstitutedLineQty(
      "2.5000",
      resolveRecipeSubstitutions(scaledBundleSub, 1, new Set([1]))[0]!,
    );
    const r2Scaled = effectiveSubstitutedLineQty(
      "1.0000",
      resolveRecipeSubstitutions(scaledBundleSub, 2, new Set([1]))[0]!,
    );
    expect(r1Scaled).toBe("5.0000");
    expect(r2Scaled).toBe("2.0000");

    // Scope switching & recipe override precedence without duplicate forwarding
    const scopedFirst = upsertBundleMaterialSubstitution([], {
      recipeId: 10,
      originalVariantId: 5,
      substituteVariantId: 50,
      substituteProductUnitId: null,
      qtyPerOutputBase: "2",
    });
    const promotedBundleWide = upsertBundleMaterialSubstitution(scopedFirst, {
      recipeId: undefined,
      originalVariantId: 5,
      substituteVariantId: 55,
      substituteProductUnitId: null,
      qtyPerOutputBase: "2.5",
    });
    expect(promotedBundleWide).toEqual([
      {
        recipeId: undefined,
        originalVariantId: 5,
        substituteVariantId: 55,
        substituteProductUnitId: null,
        qtyPerOutputBase: "2.5",
      },
    ]);

    const overriddenForRecipe10 = upsertBundleMaterialSubstitution(promotedBundleWide, {
      recipeId: 10,
      originalVariantId: 5,
      substituteVariantId: 60,
      substituteProductUnitId: null,
      qtyPerOutputBase: "1.5",
    });
    const resolvedFor10 = resolveRecipeSubstitutions(overriddenForRecipe10, 10, new Set([5]));
    const resolvedFor20 = resolveRecipeSubstitutions(overriddenForRecipe10, 20, new Set([5]));
    expect(resolvedFor10).toHaveLength(1);
    expect(resolvedFor10[0]?.substituteVariantId).toBe(60);
    expect(effectiveSubstitutedLineQty("2.5000", resolvedFor10[0]!)).toBe("1.5");
    expect(resolvedFor20).toHaveLength(1);
    expect(resolvedFor20[0]?.substituteVariantId).toBe(55);
    expect(resolvedFor20[0]?.recipeId).toBeUndefined();
    expect(effectiveSubstitutedLineQty("1.0000", resolvedFor20[0]!)).toBe("1.0000");
  });
});
