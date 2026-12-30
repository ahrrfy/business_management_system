import { describe, expect, it } from "vitest";
import {
  HR_SPECIALIST_ROLE,
  ROLE_TEMPLATES,
  SECTION_CASHIER_ROLES,
  diffFromTemplate,
  type RoleKey,
} from "../../../shared/permissions";
import {
  operationDecision,
  operationRecordScope,
  summarizeOperationModules,
} from "../../../shared/operationPermissions";
import { buildDefaultRoleOperationPolicy } from "../../../shared/roleOperationPresets";
import { invoiceViewScopeForUser } from "../../trpc";
import { resolveSuperAppAuthority } from "../superAppAuthority";
import {
  ADMIN_SETTINGS_HUB_GATE,
  canSeeGate,
} from "../../../client/src/lib/navVisibility";

function policyUser(roleKey: string, baseRole: RoleKey, modules = ROLE_TEMPLATES[baseRole]) {
  const policy = buildDefaultRoleOperationPolicy(roleKey, baseRole, modules);
  return {
    role: baseRole,
    customRoleKey: roleKey !== baseRole ? roleKey : null,
    operationPolicyEnabled: true,
    resolvedOperationPolicy: policy,
    permissionsOverride: diffFromTemplate(baseRole, summarizeOperationModules(policy)),
  };
}

describe("Package 1 — 13-Role RBAC, Print Studio 403, Escalation & Station Isolation", () => {
  it("C1: grants system.getCompanyProfile and system.getPrintDesign to all 13 daily job roles", () => {
    const builtinDaily: RoleKey[] = [
      "cashier",
      "print_operator",
      "warehouse",
      "purchasing",
      "sales_rep",
      "accountant",
      "manager",
      "auditor",
      "courier",
    ];
    for (const r of builtinDaily) {
      const u = policyUser(r, r);
      expect(operationDecision(u, "system.getCompanyProfile").allowed, `${r}:profile`).toBe(true);
      expect(operationDecision(u, "system.getPrintDesign").allowed, `${r}:printDesign`).toBe(true);
    }
    for (const s of SECTION_CASHIER_ROLES) {
      const u = policyUser(s.key, s.baseRole, s.permissions);
      expect(operationDecision(u, "system.getCompanyProfile").allowed, `${s.key}:profile`).toBe(true);
      expect(operationDecision(u, "system.getPrintDesign").allowed, `${s.key}:printDesign`).toBe(true);
    }
    const hr = policyUser(HR_SPECIALIST_ROLE.key, HR_SPECIALIST_ROLE.baseRole, HR_SPECIALIST_ROLE.permissions);
    expect(operationDecision(hr, "system.getCompanyProfile").allowed).toBe(true);
    expect(operationDecision(hr, "system.getPrintDesign").allowed).toBe(true);
    const savedLegacyRoleUser = {
      role: "cashier",
      isOwner: false,
      operationPolicyEnabled: true,
      roleOperationPolicy: {
        version: 1 as const,
        grants: {
          "operation.sales.create": true,
          "operation.system.getCompanyProfile": false,
          "operation.system.getPrintDesign": false,
        },
      },
      resolvedOperationPolicy: {
        version: 1 as const,
        grants: {
          "operation.sales.create": true,
          "operation.system.getCompanyProfile": false,
          "operation.system.getPrintDesign": false,
        },
      },
    };
    expect(operationDecision(savedLegacyRoleUser, "system.getCompanyProfile").allowed).toBe(true);
    expect(operationDecision(savedLegacyRoleUser, "system.getPrintDesign").allowed).toBe(true);
  });

  it("C4: grants BRANCH recordScope to accountant and auditor on branch-level ledger/invoice/shift reads", () => {
    for (const r of ["accountant", "auditor"] as const) {
      const u = policyUser(r, r);
      expect(operationRecordScope(u, "sales.list"), `${r}:sales.list`).toBe("BRANCH");
      expect(operationRecordScope(u, "shifts.list"), `${r}:shifts.list`).toBe("BRANCH");
      expect(operationRecordScope(u, "expenses.list"), `${r}:expenses.list`).toBe("BRANCH");
      expect(operationRecordScope(u, "treasury.getRecentMovements"), `${r}:treasury`).toBe("BRANCH");
    }
  });

  it("C5: blocks hr_specialist from non-HR raw-role mutations and Executive Command Center", () => {
    const hr = policyUser(HR_SPECIALIST_ROLE.key, HR_SPECIALIST_ROLE.baseRole, HR_SPECIALIST_ROLE.permissions);
    for (const forbidden of [
      "treasury.fundTreasury",
      "customers.delete",
      "suppliers.delete",
      "imports.products",
      "printPricing.updateSettings",
      "stocktakes.create",
    ]) {
      expect(operationDecision(hr, forbidden).allowed, `hr:${forbidden}`).toBe(false);
    }
    const auth = resolveSuperAppAuthority({
      role: HR_SPECIALIST_ROLE.baseRole,
      branchId: 1,
      permissionsOverride: hr.permissionsOverride,
    });
    expect(auth.capabilities.isExecutive).toBe(false);
  });

  it("C6: blocks external payment initiation/confirmation for read-only and non-collecting roles", () => {
    for (const r of ["auditor", "warehouse", "purchasing", "print_operator", "user"] as const) {
      const u = policyUser(r, r);
      expect(operationDecision(u, "sales.initiateExternalPayment").allowed, `${r}:init`).toBe(false);
      expect(operationDecision(u, "sales.confirmExternalPayment").allowed, `${r}:confirm`).toBe(false);
    }
  });

  it("C7: blocks read-only auditor from cardAccount.createReconciliation while keeping manager and accountant", () => {
    expect(operationDecision(policyUser("auditor", "auditor"), "cardAccount.createReconciliation").allowed).toBe(false);
    expect(operationDecision(policyUser("manager", "manager"), "cardAccount.createReconciliation").allowed).toBe(true);
    expect(operationDecision(policyUser("accountant", "accountant"), "cardAccount.createReconciliation").allowed).toBe(true);
  });

  it("H1: preserves print and reception station invoice isolation for print_cashier and reception_clerk", () => {
    const printSpec = SECTION_CASHIER_ROLES.find((s) => s.key === "print_cashier")!;
    const recSpec = SECTION_CASHIER_ROLES.find((s) => s.key === "reception_clerk")!;
    const retailSpec = SECTION_CASHIER_ROLES.find((s) => s.key === "retail_cashier")!;
    const pc = policyUser(printSpec.key, printSpec.baseRole, printSpec.permissions);
    const rc = policyUser(recSpec.key, recSpec.baseRole, recSpec.permissions);
    const ret = policyUser(retailSpec.key, retailSpec.baseRole, retailSpec.permissions);
    // When sales.get is scoped to OWN (station-isolated), each station stays isolated to its channel.
    const ownScope = (u: ReturnType<typeof policyUser>) => ({
      ...u,
      resolvedOperationPolicy: {
        ...u.resolvedOperationPolicy,
        recordScopes: {
          ...u.resolvedOperationPolicy.recordScopes,
          "operation.sales.get": "OWN" as const,
        },
      },
    });
    expect(invoiceViewScopeForUser(ownScope(pc), "sales.get")).toBe("print");
    expect(invoiceViewScopeForUser(ownScope(rc), "sales.get")).toBe("reception");
    expect(invoiceViewScopeForUser(ownScope(ret), "sales.get")).toBe("sales");
    // Explicit BRANCH scope on sales.get opens branch-wide view matching returnInvoiceScopeForUser.
    expect(invoiceViewScopeForUser(pc, "sales.get")).toBe("sales");
    expect(invoiceViewScopeForUser(rc, "sales.get")).toBe("sales");
  });

  it("H2 & H3: eliminates cross-module nav leaks and restores /settings for operational manager (not hr_specialist)", () => {
    for (const r of ["purchasing", "warehouse", "sales_rep", "accountant", "auditor"] as const) {
      const u = policyUser(r, r);
      expect(canSeeGate({ module: "pos" }, r, u.permissionsOverride, u.resolvedOperationPolicy), `${r}:pos`).toBe(false);
    }
    const mgr = policyUser("manager", "manager");
    const hr = policyUser(HR_SPECIALIST_ROLE.key, HR_SPECIALIST_ROLE.baseRole, HR_SPECIALIST_ROLE.permissions);
    expect(canSeeGate(ADMIN_SETTINGS_HUB_GATE, "manager", mgr.permissionsOverride, mgr.resolvedOperationPolicy)).toBe(true);
    expect(canSeeGate(ADMIN_SETTINGS_HUB_GATE, "manager", hr.permissionsOverride, hr.resolvedOperationPolicy)).toBe(false);
  });
});
