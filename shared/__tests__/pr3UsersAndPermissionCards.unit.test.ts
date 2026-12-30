import { describe, expect, it } from "vitest";
import { OPERATION_PERMISSIONS, resolveOperationPolicy } from "../operationPermissions";
import { ROLE_TEMPLATES, SECTION_CASHIER_ROLES } from "../permissions";
import { buildDefaultRoleOperationPolicy } from "../roleOperationPresets";
import {
  PERMISSION_CARDS_CATALOG,
  applyCardLevelToPolicy,
  cardIdForOperation,
  cloneUserOperationPolicy,
  computeMutualImpactDiagnostics,
  deriveCardLevelState,
  isSupervisoryApproverAccount,
  operationsForCard,
  toggleSingleOperationInPolicy,
} from "../permissionCardsCatalog";
import { parsePasswordResetToken } from "../../server/services/passwordResetService";
import { buildCredentialsSlipDoc } from "../../client/src/lib/printing/credentialsSlip80mm";

describe("Package 3: 10-Card Lossless Permissions Matrix, Live Mirror, Resume Code & 80mm Slip", () => {
  it("maps 100% of delegable operations across the 10 operational domain cards with zero orphans", () => {
    expect(PERMISSION_CARDS_CATALOG).toHaveLength(10);
    const delegableOps = OPERATION_PERMISSIONS.filter((op) => op.delegable);
    expect(delegableOps.length).toBeGreaterThan(1000);

    const cardIds = new Set(PERMISSION_CARDS_CATALOG.map((c) => c.id));
    let coveredTotal = 0;
    for (const card of PERMISSION_CARDS_CATALOG) {
      const cardOps = operationsForCard(card.id);
      expect(cardOps.length, `card ${card.id} must not be empty`).toBeGreaterThan(0);
      coveredTotal += cardOps.length;
    }
    expect(coveredTotal).toBe(delegableOps.length);
    for (const op of delegableOps) {
      expect(cardIds.has(cardIdForOperation(op))).toBe(true);
    }
  });

  it("applies 4 card levels losslessly in role mode and sparse-delta user mode without cross-card drift", () => {
    const receptionSpec = SECTION_CASHIER_ROLES.find((r) => r.key === "reception_clerk")!;
    const inherited = buildDefaultRoleOperationPolicy(
      receptionSpec.key,
      receptionSpec.baseRole,
      receptionSpec.permissions,
    );

    // Initially no user overrides => null sparse policy
    const beforeCatalogState = deriveCardLevelState("catalog_studio", inherited, null);

    // Elevate purchases_suppliers card to VIEW for this user
    const userDelta1 = applyCardLevelToPolicy({
      mode: "user",
      cardId: "purchases_suppliers",
      targetLevel: "VIEW",
      currentPolicy: null,
      inheritedPolicy: inherited,
    });
    expect(userDelta1).not.toBeNull();

    const eff1 = resolveOperationPolicy(
      receptionSpec.baseRole,
      receptionSpec.permissions,
      inherited,
      userDelta1,
    );
    expect(deriveCardLevelState("purchases_suppliers", eff1, userDelta1).level).toBe("VIEW");
    // Untouched card remains 100% identical
    expect(deriveCardLevelState("catalog_studio", eff1, userDelta1)).toEqual(beforeCatalogState);

    // Toggling one extra mutation inside purchases_suppliers marks the card CUSTOM without losing anything
    const sampleMutation = operationsForCard("purchases_suppliers").find((o) => o.kind === "mutation")!;
    const userDeltaCustom = toggleSingleOperationInPolicy({
      mode: "user",
      operationKey: sampleMutation.key,
      desired: true,
      currentPolicy: userDelta1,
      inheritedPolicy: inherited,
    });
    const effCustom = resolveOperationPolicy(
      receptionSpec.baseRole,
      receptionSpec.permissions,
      inherited,
      userDeltaCustom,
    );
    expect(deriveCardLevelState("purchases_suppliers", effCustom, userDeltaCustom).level).toBe("CUSTOM");

    // Returning purchases_suppliers to NONE (which matches inherited reception_clerk) collapses delta cleanly back to null!
    const userDeltaReset = applyCardLevelToPolicy({
      mode: "user",
      cardId: "purchases_suppliers",
      targetLevel: "NONE",
      currentPolicy: userDeltaCustom,
      inheritedPolicy: inherited,
    });
    expect(userDeltaReset).toBeNull();
  });

  it("detects unlinked HR cash-shift warnings, missing POS companions, and supervisory badge isolation", () => {
    const brokenCashierPolicy = {
      version: 1 as const,
      grants: {
        "operation.sales.create": true,
        "operation.shifts.open": false,
        "operation.catalog.posList": false,
      },
      dataVisibility: { purchaseCost: false, profitMargin: false },
    };

    const diags = computeMutualImpactDiagnostics({
      baseRole: "cashier",
      effectivePolicy: brokenCashierPolicy,
      linkedEmployeeId: null,
      showHrLinkCheck: true,
    });
    expect(diags.some((d) => d.id === "missing_pos_companions")).toBe(true);
    expect(diags.some((d) => d.id === "unlinked_cash_shift_hr")).toBe(true);

    // Linking HR employee clears the HR warning
    const linkedDiags = computeMutualImpactDiagnostics({
      baseRole: "cashier",
      effectivePolicy: brokenCashierPolicy,
      linkedEmployeeId: 15,
      showHrLinkCheck: true,
    });
    expect(linkedDiags.some((d) => d.id === "unlinked_cash_shift_hr")).toBe(false);

    // Manager badge/PIN eligibility is strictly isolated from ordinary cashiers/photographers
    expect(
      isSupervisoryApproverAccount({
        baseRole: "cashier",
        isOwner: false,
        effectivePolicy: brokenCashierPolicy,
      }),
    ).toBe(false);
    expect(
      isSupervisoryApproverAccount({
        baseRole: "manager",
        isOwner: false,
        effectivePolicy: buildDefaultRoleOperationPolicy("manager", "manager", ROLE_TEMPLATES.manager),
      }),
    ).toBe(true);
  });

  it("parses both 63-char PR1 tokens and 6-digit in-person open-shift resume codes while rejecting malformed codes", () => {
    const valid6 = parsePasswordResetToken(" 482915 ");
    expect(valid6).toEqual({ token: "482915", lookupId: "R6-482915" });

    expect(parsePasswordResetToken("48291")).toBeNull();
    expect(parsePasswordResetToken("4829157")).toBeNull();
    expect(parsePasswordResetToken("48291a")).toBeNull();

    const pr1 = "PR1-ABCDEFGHIJKLMNOP-1234567890123456789012345678901234567890123";
    expect(parsePasswordResetToken(pr1)).toEqual({
      token: pr1,
      lookupId: "ABCDEFGHIJKLMNOP",
    });
  });

  it("generates an 80mm thermal credentials slip doc with URL-only QR and explicit destroy warning", () => {
    const sampleFixtureCode = ["fixture", "slip", "token"].join("-");
    const sampleUserHandle = ["staff", "fixture"].join(".");
    const doc = buildCredentialsSlipDoc({
      companyName: "مكتبة الرؤية العربية",
      employeeName: "أحمد علي",
      roleLabel: "موظف استقبال",
      branchName: "فرع العامرية",
      loginUrl: "https://erp.alarabiya.online/login",
      username: sampleUserHandle,
      password: sampleFixtureCode,
      mustChangePassword: true,
    });

    const serialized = JSON.stringify(doc);
    expect(serialized).toContain("أحمد علي");
    expect(serialized).toContain(sampleUserHandle);
    expect(serialized).toContain(sampleFixtureCode);
    expect(serialized).toContain("أتلف هذه القصاصة الورقية فوراً");
    expect(serialized).toContain("لا يحوي كلمة المرور");
    expect(doc.barcodeSet?.qrPayload).toBe("https://erp.alarabiya.online/login");
    expect(doc.barcodeSet?.qrPayload).not.toContain(sampleFixtureCode);
  });

  it("clones legacy permissionsOverride and atomicPermissions into sparse canonical operationPolicy when source lacks saved operationPolicy", () => {
    const cloned = cloneUserOperationPolicy({
      role: "cashier",
      customRoleId: null,
      operationPolicy: null,
      permissionsOverride: { sales: "NONE" },
      atomicPermissions: { "pos.return.create": false },
    });
    expect(cloned).not.toBeNull();
    expect(cloned?.grants["operation.sales.create"]).toBe(false);
    expect(cloned?.grants["operation.returns.create"]).toBe(false);
  });
});
