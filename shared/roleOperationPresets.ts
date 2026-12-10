import {
  CASHIER_BRANCH_LIFECYCLE_SCOPE_PATHS,
  OPERATION_PERMISSIONS,
  getOperationPermission,
  legacyOperationPolicy,
  type OperationPolicy,
} from "./operationPermissions";
import {
  levelSatisfies,
  ROLE_TEMPLATES,
  SECTION_CASHIER_ROLES,
  type AccessLevel,
  type PermissionMap,
  type RoleKey,
} from "./permissions";

export const ROLE_DAILY_OPERATION_PATHS: Readonly<Record<string, readonly string[]>> = {
  cashier: [
    "expenses.openDrawers", "expenses.create", "expenses.executeFromOwnDrawer", "expenses.list",
    "shifts.current", "shifts.open", "catalog.posList", "production.recipes.customizableLineOptions", "sales.create", "sales.cancel", "sales.cancelUnpaidCod", "printPos.cancelHeldSale",
    "salesControl.list", "salesControl.withdraw",
    "returns.create", "returns.withdrawRequest", "returns.executeSalesReturnCart", "returns.getOpenRefundDrawers",
    "returns.getInvoice", "returns.inspectInvoiceForReturn", "returns.lookupItemForReturn",
    "returns.universalScan", "returns.forensicTrace",
    "returns.request", "returns.requests", "refundRails.preflight",
    "invoicePrinting.requestPrint", "invoicePrinting.requestReprint", "shifts.close",
  ],
  retail_cashier: [
    "expenses.openDrawers", "expenses.create", "expenses.executeFromOwnDrawer", "expenses.list",
    "shifts.current", "shifts.open", "catalog.posList", "production.recipes.customizableLineOptions", "sales.create", "sales.cancel",
    "salesControl.list", "salesControl.withdraw",
    "returns.create", "returns.withdrawRequest", "returns.executeSalesReturnCart", "returns.getOpenRefundDrawers",
    "returns.getInvoice", "returns.inspectInvoiceForReturn", "returns.lookupItemForReturn",
    "returns.universalScan", "returns.forensicTrace",
    "returns.request", "returns.requests", "refundRails.preflight",
    "invoicePrinting.requestPrint", "invoicePrinting.requestReprint", "shifts.close",
  ],
  print_cashier: [
    "expenses.openDrawers", "expenses.create", "expenses.executeFromOwnDrawer", "expenses.list",
    "shifts.current", "shifts.open", "printPos.services", "production.recipes.customizableLineOptions", "printPos.createSale", "printPos.cancelHeldSale", "sales.cancel",
    "salesControl.list", "salesControl.withdraw",
    "returns.create", "returns.withdrawRequest",
    "returns.executeSalesReturnCart", "returns.getOpenRefundDrawers", "returns.getInvoice",
    "returns.inspectInvoiceForReturn", "returns.lookupItemForReturn",
    "returns.universalScan", "returns.forensicTrace",
    "returns.request", "returns.requests", "refundRails.preflight",
    "invoicePrinting.requestPrint", "invoicePrinting.requestReprint", "shifts.close",
  ],
  reception_clerk: [
    "expenses.openDrawers", "expenses.create", "expenses.executeFromOwnDrawer", "expenses.list",
    "shifts.current", "shifts.open", "catalog.posList", "catalog.variantUnits", "production.recipes.customizableLineOptions",
    "workOrders.searchMaterials", "workOrders.lookupMaterialByBarcode",
    "workOrders.list", "workOrders.counts",
    "workOrders.get", "workOrders.getByNumber", "workOrders.assignableStaff", "workOrders.assign",
    "workOrders.receptionCheckout", "workOrders.claim", "workOrders.release",
    "workOrders.start", "workOrders.markReady", "workOrders.setKanbanState", "workOrders.deliver",
    "workOrders.autoClearReady", "workOrders.setDeliveryMethod", "workOrders.setDesign",
    "workOrders.setMaterials", "workOrders.timeline", "workOrders.eventTimeline",
    "workOrders.controlPreflight", "workOrders.requestControl", "workOrders.withdrawControl",
    "workOrders.cancellationRefundStatus",
    "reception.draftList", "reception.draftGet", "reception.draftSync", "reception.draftCommit",
    "reception.collectDeposit", "reception.collectOnInvoice", "reception.refundDeposit",
    "delivery.listParties", "delivery.getParty", "delivery.openConsignments", "delivery.obligations",
    "delivery.consignments", "delivery.inTransit", "delivery.consignmentTimeline",
    "delivery.dispatch", "delivery.dispatchInvoice",
    "delivery.reassignConsignment", "delivery.cancelAssignment", "delivery.declareReturn",
    "delivery.staffHandover", "delivery.staffConfirm", "delivery.staffMarkFailed",
    "delivery.returnConsignment", "delivery.returnByBarcode", "delivery.settlementPreview",
    "delivery.recordRemittance", "delivery.recordCompanyStatement",
    "delivery.settle", "delivery.settleDaily",
    "delivery.workflow.preview", "delivery.workflow.previewBySource", "delivery.workflow.previewBatch",
    "delivery.workflow.previewPartialOutcome",
    "delivery.workflow.dispatchBatch", "delivery.workflow.confirmDelivery",
    "delivery.workflow.receiveReturn", "delivery.workflow.assignment",
    "delivery.fulfillment.aftercare.get", "delivery.fulfillment.aftercare.create",
    "delivery.fulfillment.aftercare.dispatch", "delivery.fulfillment.aftercare.cancelExecution",
    "delivery.fulfillment.aftercare.declareReturn", "delivery.fulfillment.aftercare.confirm",
    "sales.cancel", "sales.cancelUnpaidCod", "sales.correct", "sales.reissue",
    "salesControl.list", "salesControl.requestExchange", "salesControl.withdraw",
    "returns.create", "returns.withdrawRequest", "returns.executeSalesReturnCart", "returns.getOpenRefundDrawers",
    "returns.getInvoice", "returns.inspectInvoiceForReturn", "returns.lookupItemForReturn",
    "returns.universalScan", "returns.forensicTrace",
    "returns.request", "returns.requests", "refundRails.preflight",
    "invoicePrinting.requestPrint",
    "invoicePrinting.requestReprint", "shifts.report", "shifts.handoverRecipients", "shifts.close",
  ],
  sales_rep: [
    "customers.list", "customers.create", "production.recipes.customizableLineOptions", "quotations.list", "quotations.create",
    "quotations.update", "quotations.convert", "quotations.setStatus",
  ],
  purchasing: [
    "purchases.list", "purchases.createOrder", "purchases.updateOrder", "purchases.confirmOrder", "purchases.revisePaymentSource",
    "purchaseReturnGovernance.requestReturn", "purchaseReturns.list",
  ],
  warehouse: [
    "inventory.movements", "inventory.transferBatch", "inventory.transferReceive", "stocktakes.create",
    "stocktakes.countSheets", "stocktakes.firstSign",
  ],
  print_operator: [
    "production.recipes.customizableLineOptions", "workOrders.searchMaterials", "workOrders.lookupMaterialByBarcode",
    "workOrders.list", "workOrders.counts", "workOrders.get", "workOrders.getByNumber",
    "workOrders.claim", "workOrders.release", "workOrders.start", "workOrders.setMaterials",
    "workOrders.setKanbanState", "workOrders.markReady", "workOrders.timeline",
    "workOrders.eventTimeline", "workOrders.controlPreflight", "workOrders.requestControl",
    "workOrders.withdrawControl", "workOrders.cancel", "workOrders.refundPreflight", "workOrders.cancellationRefundStatus",
    "refundRails.preflight",
  ],
  courier: [
    "delivery.consignments", "delivery.staffHandover", "delivery.staffConfirm",
    "delivery.staffMarkFailed", "delivery.declareReturn",
  ],
  accountant: [
    "vouchers.list", "vouchers.create", "expenses.list", "expenses.openDrawers", "expenses.create",
    "reports.monthCloseReadiness", "reports.monthlyClosePack",
  ],
  manager: [
    "salesControl.list", "salesControl.approve", "workOrders.assign", "stocktakes.approve",
    "delivery.settle", "delivery.settleDaily",
  ],
  auditor: [
    "reports.salesReport", "reports.inventoryValuation", "audit.list", "audit.facets",
  ],
  admin: [],
  user: [],
};

const CASHIER_PROFILE_KEYS = new Set(["cashier", "retail_cashier", "print_cashier", "reception_clerk"]);
const DAILY_PROFILE_MODULE: Readonly<Record<string, string>> = {
  cashier: "sales",
  retail_cashier: "sales",
  print_cashier: "pos",
  reception_clerk: "workorders",
};

const ACCESS_LEVEL_RANK: Readonly<Record<AccessLevel, number>> = {
  NONE: 0,
  READ: 1,
  FULL: 2,
};

function existingDelegablePaths(paths: readonly string[]): string[] {
  return paths.filter((path) => getOperationPermission(path)?.delegable === true);
}

export function dailyOperationPaths(roleKey: string, baseRole?: string): readonly string[] {
  return existingDelegablePaths(
    ROLE_DAILY_OPERATION_PATHS[roleKey] ?? ROLE_DAILY_OPERATION_PATHS[baseRole ?? "user"] ?? [],
  );
}

/** قالب كامل؛ المهام اليومية منح صريح، والمشتريات والمالية العامة محجوبة عن الكاشيرات. */
export function buildDefaultRoleOperationPolicy(
  roleKey: string,
  baseRole: RoleKey,
  modules: PermissionMap,
): OperationPolicy {
  // Let the compatibility bridge derive only the real diff from the base-role
  // template. Passing the full resolved map as an explicit override turns every
  // template module into an intentional grant and can bypass an operation's
  // role allowlist (for example cashier -> salesControl.approve).
  const policy = legacyOperationPolicy(baseRole, modules);
  const grants = { ...policy.grants };
  const recordScopes = { ...(policy.recordScopes ?? {}) };
  const profileModule = DAILY_PROFILE_MODULE[roleKey];
  const profileDefaults =
    SECTION_CASHIER_ROLES.find((role) => role.key === roleKey)?.permissions ??
    ROLE_TEMPLATES[baseRole];
  for (const path of dailyOperationPaths(roleKey, baseRole)) {
    const operation = getOperationPermission(path);
    const operationModules = operation?.module?.split("|") ?? [];
    const requiredLevel = operation?.level === "READ" ? "READ" : "FULL";
    const moduleAllowed = operationModules.some((moduleKey) =>
      levelSatisfies(modules[moduleKey], requiredLevel),
    );
    const profileAllowed = profileModule
      ? levelSatisfies(modules[profileModule], "FULL")
      : moduleAllowed;
    // Some station presets intentionally bridge a daily operation through the
    // station module (for example print POS cancellation while retail sales is
    // hidden). Preserve that reviewed default, but never restore a module that
    // an administrator lowered from this profile's own baseline.
    const unchangedProfileBridge =
      operationModules.length > 0 &&
      operationModules.every((moduleKey) =>
        levelSatisfies(modules[moduleKey], requiredLevel) ||
        ACCESS_LEVEL_RANK[modules[moduleKey] ?? "NONE"] >=
          ACCESS_LEVEL_RANK[profileDefaults[moduleKey] ?? "NONE"],
      );
    if (
      operation?.delegable &&
      profileAllowed &&
      (moduleAllowed || unchangedProfileBridge)
    ) {
      grants[operation.key] = true;
    }
  }
  if (CASHIER_PROFILE_KEYS.has(roleKey)) {
    for (const operation of OPERATION_PERMISSIONS) {
      if (!operation.delegable) continue;
      if (
        operation.supportsRecordScope === true &&
        CASHIER_BRANCH_LIFECYCLE_SCOPE_PATHS.has(operation.path)
      ) {
        recordScopes[operation.key] = "BRANCH";
      }
      if (
        operation.path.startsWith("purchases.") ||
        operation.path.startsWith("purchaseReturns.") ||
        operation.path.startsWith("supplierPayments.") ||
        operation.path.startsWith("accounts.") ||
        operation.path.startsWith("closing.") ||
        operation.path.startsWith("statutoryAccounting.")
      ) grants[operation.key] = false;
    }
  }
  return {
    ...policy,
    grants,
    recordScopes,
    dataVisibility: CASHIER_PROFILE_KEYS.has(roleKey)
      ? { purchaseCost: false, profitMargin: false }
      : policy.dataVisibility,
  };
}

export function hasRoleOperationPreset(roleKey: string): boolean {
  return Object.prototype.hasOwnProperty.call(ROLE_DAILY_OPERATION_PATHS, roleKey);
}
