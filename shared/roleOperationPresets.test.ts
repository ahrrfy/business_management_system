import { describe, expect, it } from "vitest";
import { HR_SPECIALIST_ROLE, ROLE_TEMPLATES, SECTION_CASHIER_ROLES, diffFromTemplate, resolvePermissions } from "./permissions";
import {
  applyLegacyIndividualOperationOverrides,
  getOperationPermission,
  operationDecision,
  resolveOperationPolicy,
  summarizeOperationModules,
} from "./operationPermissions";
import { buildDefaultRoleOperationPolicy, dailyOperationPaths, ROLE_DAILY_OPERATION_PATHS } from "./roleOperationPresets";

const REQUIRED_CASHIER_RETURN_OPERATIONS = [
  "returns.create",
  "returns.executeSalesReturnCart",
  "returns.getOpenRefundDrawers",
  "returns.getInvoice",
  "returns.inspectInvoiceForReturn",
  "returns.lookupItemForReturn",
  "returns.universalScan",
  "returns.forensicTrace",
  "refundRails.preflight",
] as const;

const RECEPTION_RETURN_REQUEST_OPERATIONS = [
  "returns.request",
  "returns.requests",
] as const;

describe("role operation presets", () => {
  it("keeps a fixed snapshot for every role daily-task template", () => {
    expect(ROLE_DAILY_OPERATION_PATHS).toMatchSnapshot();
  });

  it("keeps every declared daily task in the generated delegable catalog", () => {
    for (const [role, paths] of Object.entries(ROLE_DAILY_OPERATION_PATHS))
      for (const path of paths)
        expect(getOperationPermission(path)?.delegable, `${role}:${path}`).toBe(true);
  });

  it("grants reception work, delivery, collection, refund and printing tasks", () => {
    const role = SECTION_CASHIER_ROLES.find((item) => item.key === "reception_clerk")!;
    const policy = buildDefaultRoleOperationPolicy(role.key, role.baseRole, role.permissions);
    for (const path of [
      "workOrders.assign", "delivery.dispatchInvoice", "delivery.recordRemittance",
      "delivery.recordCompanyStatement", "delivery.workflow.confirmDelivery", "delivery.settleDaily",
      "reception.collectDeposit", "reception.refundDeposit", "sales.cancel",
      "returns.executeSalesReturnCart", "invoicePrinting.requestPrint",
    ]) expect(policy.grants[`operation.${path}`], path).toBe(true);
  });

  it("grants sales return operations to retail cashier, print cashier, and reception cashier presets and legacy module overrides", () => {
    const cashier = buildDefaultRoleOperationPolicy("cashier", "cashier", ROLE_TEMPLATES.cashier);
    for (const path of [...REQUIRED_CASHIER_RETURN_OPERATIONS, ...RECEPTION_RETURN_REQUEST_OPERATIONS]) {
      expect(cashier.grants[`operation.${path}`], `cashier:${path}`).toBe(true);
    }

    for (const role of SECTION_CASHIER_ROLES) {
      const policy = buildDefaultRoleOperationPolicy(role.key, role.baseRole, role.permissions);
      for (const path of REQUIRED_CASHIER_RETURN_OPERATIONS) {
        expect(policy.grants[`operation.${path}`], `${role.key}:${path}`).toBe(true);
      }
      for (const path of RECEPTION_RETURN_REQUEST_OPERATIONS) {
        expect(policy.grants[`operation.${path}`], `${role.key}:${path}`).toBe(true);
      }
      expect(policy.grants["operation.returns.executePurchaseReturnCart"]).toBe(false);
    }

    // Legacy Print Cashier (pos: FULL, sales: NONE, workorders: NONE) on print_operator or cashier baseRole
    for (const baseRole of ["print_operator", "cashier"] as const) {
      const inherited = buildDefaultRoleOperationPolicy(
        baseRole,
        baseRole,
        ROLE_TEMPLATES[baseRole],
      );
      const bridged = applyLegacyIndividualOperationOverrides(
        inherited,
        baseRole,
        ROLE_TEMPLATES[baseRole],
        {
          ...ROLE_TEMPLATES[baseRole],
          pos: "FULL",
          sales: "NONE",
          workorders: "NONE",
        },
        null,
      );
      for (const path of REQUIRED_CASHIER_RETURN_OPERATIONS) {
        expect(bridged.grants[`operation.${path}`], `legacy-print(${baseRole}):${path}`).toBe(true);
      }
      for (const path of RECEPTION_RETURN_REQUEST_OPERATIONS) {
        expect(bridged.grants[`operation.${path}`], `legacy-print(${baseRole}):${path}`).toBe(false);
      }
    }

    // Legacy Reception Cashier (workorders: FULL, pos: READ, sales: NONE) on print_operator or cashier baseRole
    for (const baseRole of ["print_operator", "cashier"] as const) {
      const inherited = buildDefaultRoleOperationPolicy(
        baseRole,
        baseRole,
        ROLE_TEMPLATES[baseRole],
      );
      const bridged = applyLegacyIndividualOperationOverrides(
        inherited,
        baseRole,
        ROLE_TEMPLATES[baseRole],
        {
          ...ROLE_TEMPLATES[baseRole],
          workorders: "FULL",
          pos: "READ",
          sales: "NONE",
        },
        null,
      );
      for (const path of [...REQUIRED_CASHIER_RETURN_OPERATIONS, ...RECEPTION_RETURN_REQUEST_OPERATIONS]) {
        expect(bridged.grants[`operation.${path}`], `legacy-reception(${baseRole}):${path}`).toBe(true);
      }
    }
  });

  it("does not expose purchases, supplier payments, cost or profit to cashier profiles", () => {
    for (const role of SECTION_CASHIER_ROLES) {
      const policy = buildDefaultRoleOperationPolicy(role.key, role.baseRole, role.permissions);
      expect(policy.dataVisibility).toEqual({ purchaseCost: false, profitMargin: false });
      for (const [key, allowed] of Object.entries(policy.grants))
        if (/operation\.(purchases|purchaseReturns|supplierPayments|accounts|closing)\./.test(key))
          expect(allowed, `${role.key}:${key}`).toBe(false);
    }
  });

  it("preserves operation role allowlists and keeps print cashiers out of retail sales", () => {
    const cashier = buildDefaultRoleOperationPolicy("cashier", "cashier", ROLE_TEMPLATES.cashier);
    expect(cashier.grants["operation.salesControl.approve"]).toBe(false);
    expect(cashier.grants["operation.sales.correct"]).toBe(false);

    const printRole = SECTION_CASHIER_ROLES.find((item) => item.key === "print_cashier")!;
    const printPolicy = buildDefaultRoleOperationPolicy(printRole.key, printRole.baseRole, rolePermissions(printRole));
    expect(printPolicy.grants["operation.printPos.createSale"]).toBe(true);
    expect(printPolicy.grants["operation.sales.cancel"]).toBe(true);
    expect(printPolicy.grants["operation.returns.getInvoice"]).toBe(true);
    expect(printPolicy.grants["operation.returns.inspectInvoiceForReturn"]).toBe(true);
    expect(printPolicy.grants["operation.sales.create"]).toBe(false);
  });

  it("keeps routine cash expense and own-drawer supplier source dependencies available", () => {
    const cashier = buildDefaultRoleOperationPolicy("cashier", "cashier", ROLE_TEMPLATES.cashier);
    expect(cashier.grants["operation.expenses.create"]).toBe(true);

    const purchasing = buildDefaultRoleOperationPolicy(
      "purchasing",
      "purchasing",
      ROLE_TEMPLATES.purchasing,
    );
    expect(purchasing.grants["operation.supplierPayments.cashSources"]).toBe(true);
    expect(purchasing.grants["operation.supplierPayments.decidePayment"]).toBe(false);
  });

  it("does not restore daily operations after their module is explicitly revoked", () => {
    const retail = SECTION_CASHIER_ROLES.find((item) => item.key === "retail_cashier")!;
    const modules = { ...retail.permissions, sales: "NONE" as const };
    const policy = buildDefaultRoleOperationPolicy(
      "retail_cashier",
      "cashier",
      modules,
    );
    expect(policy.grants["operation.sales.create"]).toBe(false);
    expect(policy.grants["operation.sales.cancel"]).toBe(false);
    expect(policy.grants["operation.returns.executeSalesReturnCart"]).toBe(false);

    const reception = SECTION_CASHIER_ROLES.find((item) => item.key === "reception_clerk")!;
    const receptionPolicy = buildDefaultRoleOperationPolicy(
      reception.key,
      reception.baseRole,
      { ...reception.permissions, store: "NONE" },
    );
    expect(receptionPolicy.grants["operation.workOrders.assign"]).toBe(true);
    expect(receptionPolicy.grants["operation.delivery.dispatchInvoice"]).toBe(false);
    expect(receptionPolicy.grants["operation.delivery.cancelAssignment"]).toBe(false);
    expect(receptionPolicy.grants["operation.delivery.settleDaily"]).toBe(false);
  });

  it("keeps a station daily-operation bridge when its related module is broadened", () => {
    const printRole = SECTION_CASHIER_ROLES.find((item) => item.key === "print_cashier")!;
    const policy = buildDefaultRoleOperationPolicy(
      printRole.key,
      printRole.baseRole,
      { ...printRole.permissions, sales: "READ" },
    );

    expect(policy.grants["operation.sales.cancel"]).toBe(true);
    expect(policy.grants["operation.returns.executeSalesReturnCart"]).toBe(true);
  });

  it("grants full work-order station visibility, claiming, execution, stage movement, and ready-marking to print_operator", () => {
    const policy = buildDefaultRoleOperationPolicy(
      "print_operator",
      "print_operator",
      ROLE_TEMPLATES.print_operator,
    );
    for (const path of [
      "workOrders.list",
      "workOrders.counts",
      "workOrders.get",
      "workOrders.getByNumber",
      "workOrders.claim",
      "workOrders.release",
      "workOrders.start",
      "workOrders.setMaterials",
      "workOrders.setKanbanState",
      "workOrders.markReady",
      "workOrders.timeline",
      "workOrders.eventTimeline",
      "workOrders.controlPreflight",
      "workOrders.requestControl",
      "workOrders.cancel",
      "workOrders.refundPreflight",
      "workOrders.cancellationRefundStatus",
    ]) {
      expect(policy.grants[`operation.${path}`], `print_operator:${path}`).toBe(true);
    }
  });

  it("bridges already-saved print_operator policies that only stored start and markReady into full station companion operations", () => {
    const staleRolePolicy = {
      version: 1 as const,
      grants: {
        "operation.workOrders.start": true,
        "operation.workOrders.markReady": true,
        "operation.inventory.list": true,
        "operation.products.list": true,
      },
    };
    const resolved = resolveOperationPolicy(
      "print_operator",
      ROLE_TEMPLATES.print_operator,
      staleRolePolicy,
    );
    for (const path of [
      "workOrders.list",
      "workOrders.counts",
      "workOrders.get",
      "workOrders.getByNumber",
      "workOrders.claim",
      "workOrders.release",
      "workOrders.setKanbanState",
      "workOrders.timeline",
      "workOrders.eventTimeline",
    ]) {
      expect(resolved.grants[`operation.${path}`], `bridged:${path}`).toBe(true);
    }

    const withExplicitUserRevoke = resolveOperationPolicy(
      "print_operator",
      ROLE_TEMPLATES.print_operator,
      staleRolePolicy,
      {
        version: 1 as const,
        grants: {
          "operation.workOrders.claim": false,
        },
      },
    );
    expect(withExplicitUserRevoke.grants["operation.workOrders.claim"]).toBe(false);
    expect(withExplicitUserRevoke.grants["operation.workOrders.release"]).toBe(true);

    const withUserRevokeOverLegacy = resolveOperationPolicy(
      "print_operator",
      ROLE_TEMPLATES.print_operator,
      null,
      {
        version: 1 as const,
        grants: {
          "operation.workOrders.claim": false,
        },
      },
    );
    expect(withUserRevokeOverLegacy.grants["operation.workOrders.claim"]).toBe(false);
    expect(withUserRevokeOverLegacy.grants["operation.workOrders.release"]).toBe(true);
  });

  it("bridges already-saved cashier custom role policies into POS preflight reconciliation and outbox recovery companions", () => {
    const staleRetailCashierRolePolicy = {
      version: 1 as const,
      grants: {
        "operation.sales.create": true,
        "operation.offline.replaySale": true,
      },
    };
    const resolvedRetail = resolveOperationPolicy(
      "cashier",
      ROLE_TEMPLATES.cashier,
      staleRetailCashierRolePolicy,
    );
    expect(resolvedRetail.grants["operation.offline.lookupPreflightSaleOutcome"]).toBe(true);
    expect(resolvedRetail.grants["operation.offline.reissueOutboxSale"]).toBe(true);
    expect(resolvedRetail.grants["operation.offline.dismissOutboxItem"]).toBe(true);
    expect(resolvedRetail.grants["operation.catalog.activePromotions"]).toBe(true);
    expect(resolvedRetail.grants["operation.employees.posSalesReps"]).toBe(true);

    const staleReceptionRolePolicy = {
      version: 1 as const,
      grants: {
        "operation.workOrders.receptionCheckout": true,
        "operation.offline.replayReception": true,
      },
    };
    const resolvedReception = resolveOperationPolicy(
      "cashier",
      ROLE_TEMPLATES.cashier,
      staleReceptionRolePolicy,
    );
    expect(resolvedReception.grants["operation.offline.lookupPreflightSaleOutcome"]).toBe(true);
    expect(resolvedReception.grants["operation.offline.dismissOutboxItem"]).toBe(true);
    expect(resolvedReception.grants["operation.offline.reissueOutboxSale"]).toBe(false);

    const withExplicitUserRevoke = resolveOperationPolicy(
      "cashier",
      ROLE_TEMPLATES.cashier,
      staleRetailCashierRolePolicy,
      {
        version: 1 as const,
        grants: {
          "operation.offline.lookupPreflightSaleOutcome": false,
        },
      },
    );
    expect(
      withExplicitUserRevoke.grants["operation.offline.lookupPreflightSaleOutcome"],
    ).toBe(false);
  });

  it("preserves CRM/customers access for section cashiers without leaking retail POS to print_cashier", () => {
    for (const station of SECTION_CASHIER_ROLES) {
      const policy = buildDefaultRoleOperationPolicy(station.key, station.baseRole, station.permissions);
      const resolved = resolveOperationPolicy("cashier", station.permissions, policy);
      const override = diffFromTemplate("cashier", summarizeOperationModules(resolved));
      const effectiveModules = resolvePermissions("cashier", override);
      expect(effectiveModules.crm, `${station.key}:crm`).toBe("FULL");
      expect(effectiveModules.customers, `${station.key}:customers`).toBe("FULL");
      if (station.key === "print_cashier") {
        expect(effectiveModules.sales).not.toBe("FULL");
        expect(resolved.grants["operation.employees.posSalesReps"]).toBe(true);
      }
    }
  });

  it("enables complete daily job workflows across courier, print_operator, warehouse, purchasing, sales_rep, accountant, auditor, and hr_specialist", () => {
    const courierPolicy = buildDefaultRoleOperationPolicy("courier", "courier", ROLE_TEMPLATES.courier);
    for (const path of [
      "courier.myDeliveries",
      "courier.acknowledgeConsignmentClaim",
      "courier.parcelTransition",
      "courier.confirmDelivery",
      "courier.confirmConsignmentDelivery",
      "courier.failDelivery",
    ]) {
      expect(courierPolicy.grants[`operation.${path}`], `courier:${path}`).toBe(true);
    }

    const printOpPolicy = buildDefaultRoleOperationPolicy("print_operator", "print_operator", ROLE_TEMPLATES.print_operator);
    const printOpActor = { role: "print_operator", operationPolicyEnabled: true, resolvedOperationPolicy: printOpPolicy };
    expect(operationDecision(printOpActor, "printPricing.settings").allowed).toBe(true);
    expect(operationDecision(printOpActor, "printPricing.estimate").allowed).toBe(true);
    expect(operationDecision(printOpActor, "workOrders.setDesign").allowed).toBe(true);
    expect(printOpPolicy.recordScopes?.["operation.workOrders.list"]).toBe("OWN");
    expect(printOpPolicy.recordScopes?.["operation.workOrders.start"]).toBe("OWN");
    expect(printOpPolicy.recordScopes?.["operation.workOrders.get"]).toBe("BRANCH");

    const warehousePolicy = buildDefaultRoleOperationPolicy("warehouse", "warehouse", ROLE_TEMPLATES.warehouse);
    const warehouseActor = { role: "warehouse", operationPolicyEnabled: true, resolvedOperationPolicy: warehousePolicy };
    expect(operationDecision(warehouseActor, "catalog.forPurchase").allowed).toBe(true);
    expect(operationDecision(warehouseActor, "stocktakes.addWorker").allowed).toBe(true);
    expect(operationDecision(warehouseActor, "stocktakes.removeWorker").allowed).toBe(true);

    const purchasingPolicy = buildDefaultRoleOperationPolicy("purchasing", "purchasing", ROLE_TEMPLATES.purchasing);
    const purchasingActor = { role: "purchasing", operationPolicyEnabled: true, resolvedOperationPolicy: purchasingPolicy };
    expect(operationDecision(purchasingActor, "catalog.forPurchase").allowed).toBe(true);

    const salesRepPolicy = buildDefaultRoleOperationPolicy("sales_rep", "sales_rep", ROLE_TEMPLATES.sales_rep);
    for (const path of [
      "quotations.create",
      "quotations.update",
      "quotations.setStatus",
      "quotations.convert",
      "customers.update",
      "customerNotes.dueToday",
      "storeAdmin.quoteRequests.prepareOfficialQuotation",
    ]) {
      expect(salesRepPolicy.grants[`operation.${path}`], `sales_rep:${path}`).toBe(true);
    }

    const accountantPolicy = buildDefaultRoleOperationPolicy("accountant", "accountant", ROLE_TEMPLATES.accountant);
    for (const path of [
      "expenses.executeManaged",
      "delivery.recordRemittance",
      "delivery.recordCompanyStatement",
      "delivery.payPartyFees",
      "delivery.settle",
      "delivery.settleDaily",
      "supplierInvoiceApproval.pendingApprovals",
      "supplierInvoiceApproval.runThreeWayMatch",
      "supplierInvoiceApproval.decideApproval",
    ]) {
      expect(accountantPolicy.grants[`operation.${path}`], `accountant:${path}`).toBe(true);
    }

    const auditorPolicy = buildDefaultRoleOperationPolicy("auditor", "auditor", ROLE_TEMPLATES.auditor);
    const auditorActor = { role: "auditor", operationPolicyEnabled: true, resolvedOperationPolicy: auditorPolicy };
    expect(operationDecision(auditorActor, "audit.list").allowed).toBe(true);
    expect(operationDecision(auditorActor, "audit.facets").allowed).toBe(true);

    const hrPolicy = buildDefaultRoleOperationPolicy(HR_SPECIALIST_ROLE.key, HR_SPECIALIST_ROLE.baseRole, HR_SPECIALIST_ROLE.permissions);
    expect(hrPolicy.grants["operation.employees.list"]).toBe(true);
    expect(hrPolicy.grants["operation.leaves.create"]).toBe(true);
    expect(hrPolicy.grants["operation.sales.create"]).toBe(false);
    expect(hrPolicy.dataVisibility).toEqual({ purchaseCost: false, profitMargin: false });
  });
});

function rolePermissions(role: (typeof SECTION_CASHIER_ROLES)[number]) {
  return role.permissions;
}
