import {
  CASHIER_BRANCH_LIFECYCLE_SCOPE_PATHS,
  OPERATION_PERMISSIONS,
  STUDIO_EMPLOYEE_CAPTURE_OPERATIONS,
  WORK_ORDER_STATION_BRANCH_SCOPE_PATHS,
  getOperationPermission,
  legacyOperationPolicy,
  type OperationPolicy,
} from "./operationPermissions";
import {
  SYSTEM_PRESET_ROLES,
  levelSatisfies,
  ROLE_TEMPLATES,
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
    "invoicePrinting.requestPrint", "invoicePrinting.requestReprint",
    "printPricing.settings", "printPricing.estimate",
    "shifts.close",
  ],
  retail_cashier: [
    "expenses.openDrawers", "expenses.create", "expenses.executeFromOwnDrawer", "expenses.list",
    "shifts.current", "shifts.open", "catalog.posList", "production.recipes.customizableLineOptions", "sales.create", "sales.cancel",
    "salesControl.list", "salesControl.withdraw",
    "returns.create", "returns.withdrawRequest", "returns.executeSalesReturnCart", "returns.getOpenRefundDrawers",
    "returns.getInvoice", "returns.inspectInvoiceForReturn", "returns.lookupItemForReturn",
    "returns.universalScan", "returns.forensicTrace",
    "returns.request", "returns.requests", "refundRails.preflight",
    "invoicePrinting.requestPrint", "invoicePrinting.requestReprint",
    "printPricing.settings", "printPricing.estimate",
    "shifts.close",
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
    "invoicePrinting.requestPrint", "invoicePrinting.requestReprint",
    "printPricing.settings", "printPricing.estimate",
    "shifts.close",
  ],
  reception_clerk: [
    "expenses.openDrawers", "expenses.create", "expenses.executeFromOwnDrawer", "expenses.list",
    "shifts.current", "shifts.open", "catalog.posList", "catalog.variantUnits", "production.recipes.customizableLineOptions",
    "workOrders.searchMaterials", "workOrders.lookupMaterialByBarcode",
    "workOrders.list", "workOrders.counts",
    "workOrders.get", "workOrders.getByNumber", "workOrders.assignableStaff", "workOrders.assign",
    "workOrders.receptionCheckout", "workOrders.claim", "workOrders.release",
    "workOrders.start", "workOrders.markReady", "workOrders.setKanbanState", "workOrders.deliver",
    "workOrders.setDeliveryMethod", "workOrders.setDesign",
    "workOrders.setMaterials", "workOrders.timeline", "workOrders.eventTimeline",
    "workOrders.controlPreflight", "workOrders.requestControl", "workOrders.withdrawControl",
    "workOrders.cancellationRefundStatus",
    "reception.draftList", "reception.draftGet", "reception.draftSync", "reception.draftCommit",
    "reception.collectDeposit", "reception.collectOnInvoice", "reception.refundDeposit",
    "reception.initiateExternalPayment", "reception.confirmExternalPayment",
    "sales.get", "sales.lookupForCorrection", "catalog.byUnitIds",
    "workOrders.cancel", "workOrders.refundDepositPartial",
    "customers.list", "customers.get", "customers.search", "customers.smartSearch",
    "customers.findSimilar", "customers.create", "customers.update",
    "customers.receptionResolveById", "customers.receptionResolveByPhone",
    "reservations.list", "reservations.get", "reservations.activeAllocations",
    "reservations.create", "reservations.extend", "reservations.cancel",
    "reservations.previewConversion", "reservations.convert",
    "storeAdmin.orders.list", "storeAdmin.orders.counts", "storeAdmin.orders.detail",
    "storeAdmin.orders.myOrders", "storeAdmin.orders.parties", "storeAdmin.orders.claim",
    "storeAdmin.orders.update", "storeAdmin.orders.updateContact", "storeAdmin.orders.setStatus",
    "storeAdmin.orders.markPrepared", "storeAdmin.orders.dispatch", "storeAdmin.orders.reactivateAndConfirm",
    "storeAdmin.orders.pendingNotificationPrint", "storeAdmin.orders.claimNotificationPrint",
    "storeAdmin.orders.releaseNotificationPrint",
    "storeAdmin.quoteRequests.list", "storeAdmin.quoteRequests.setStatus",
    "storeAdmin.quoteRequests.prepareOfficialQuotation",
    "delivery.listParties", "delivery.getParty", "delivery.openConsignments", "delivery.obligations",
    "delivery.consignments", "delivery.inTransit", "delivery.consignmentTimeline",
    "delivery.dispatch", "delivery.dispatchInvoice", "delivery.dispatchByBarcode",
    "delivery.documents.list", "delivery.documents.prepareShipmentPrintBundle",
    "delivery.documents.requestPrint", "delivery.documents.completePrint",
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
    "sales.cancel", "sales.cancelUnpaidCod", "sales.reissue",
    "salesControl.list", "salesControl.requestExchange", "salesControl.withdraw",
    "returns.create", "returns.withdrawRequest", "returns.executeSalesReturnCart", "returns.getOpenRefundDrawers",
    "returns.getInvoice", "returns.inspectInvoiceForReturn", "returns.lookupItemForReturn",
    "returns.universalScan", "returns.forensicTrace",
    "returns.request", "returns.requests", "refundRails.preflight",
    "invoicePrinting.requestPrint",
    "invoicePrinting.requestReprint",
    "printPricing.settings", "printPricing.estimate",
    "shifts.report", "shifts.handoverRecipients", "shifts.close",
  ],
  sales_rep: [
    "customers.list", "customers.create", "customers.update",
    "customerNotes.dueToday", "customerNotes.dueTodayPage",
    "production.recipes.customizableLineOptions", "quotations.list", "quotations.create",
    "quotations.update", "quotations.convert", "quotations.setStatus",
    "storeAdmin.quoteRequests.prepareOfficialQuotation",
  ],
  purchasing: [
    "catalog.forPurchase",
    "purchases.list", "purchases.createOrder", "purchases.updateOrder", "purchases.confirmOrder", "purchases.revisePaymentSource",
    "supplierPayments.cashSources",
    "purchaseReturnGovernance.requestReturn", "purchaseReturns.list",
  ],
  warehouse: [
    "catalog.forPurchase",
    "gifts.createOutbound",
    "inventory.movements", "inventory.transferBatch", "inventory.transferReceive", "stocktakes.create",
    "stocktakes.addWorker", "stocktakes.removeWorker",
    "stocktakes.countSheets", "stocktakes.firstSign",
  ],
  print_operator: [
    "production.recipes.customizableLineOptions", "workOrders.searchMaterials", "workOrders.lookupMaterialByBarcode",
    "workOrders.list", "workOrders.counts", "workOrders.get", "workOrders.getByNumber",
    "workOrders.claim", "workOrders.release", "workOrders.start", "workOrders.setDesign", "workOrders.setMaterials",
    "workOrders.setKanbanState", "workOrders.markReady", "workOrders.timeline",
    "workOrders.eventTimeline", "workOrders.controlPreflight", "workOrders.requestControl",
    "workOrders.withdrawControl", "workOrders.cancel", "workOrders.refundPreflight", "workOrders.cancellationRefundStatus",
    "printPricing.settings", "printPricing.estimate",
    "refundRails.preflight",
  ],
  courier: [
    "courier.myDeliveries", "courier.acknowledgeConsignmentClaim",
    "courier.parcelTransition", "courier.confirmDelivery",
    "courier.confirmConsignmentDelivery", "courier.failDelivery",
  ],
  accountant: [
    "vouchers.list", "vouchers.create", "expenses.list", "expenses.openDrawers", "expenses.create", "expenses.executeManaged",
    "delivery.settlementPreview", "delivery.recordRemittance", "delivery.recordCompanyStatement",
    "delivery.payPartyFees", "delivery.settle", "delivery.settleDaily",
    "supplierInvoiceApproval.pendingApprovals", "supplierInvoiceApproval.runThreeWayMatch", "supplierInvoiceApproval.decideApproval",
    "reports.monthCloseReadiness", "reports.monthlyClosePack",
  ],
  hr_specialist: [
    "employees.list", "employees.get", "employees.create", "employees.update",
    "attendance.list", "attendance.record",
    "leaves.list", "leaves.create", "leaves.decide",
    "recruitment.list", "recruitment.create", "recruitment.vacancyList", "recruitment.vacancyCreate",
    "promotions.listPromotions", "promotions.listTerminations",
    "payroll.preflightReadiness", "payroll.biometricReadiness", "payroll.commissionReadiness",
    "payroll.advancesList", "payroll.advanceBalance",
  ],
  product_photographer: [
    ...STUDIO_EMPLOYEE_CAPTURE_OPERATIONS,
    "productStudio.productImages",
    "catalog.categories",
  ],
  catalog_media_supervisor: [
    ...STUDIO_EMPLOYEE_CAPTURE_OPERATIONS,
    "productStudio.productImages", "productStudio.managerImages",
    "productStudio.approve", "productStudio.reject",
    "productStudio.bulkApproveStudioTasks", "productStudio.bulkRejectStudioTasks",
    "productStudio.deleteImage", "productStudio.reorderImages", "productStudio.setImagePrimary",
    "productStudio.authorizeExport", "productStudio.storageHygieneStatus",
    "productStudio.listTemporaryStudioPhotographers",
    "productStudio.createTemporaryStudioPhotographer",
    "productStudio.revokeTemporaryStudioPhotographer",
    "productStudio.listPermanentPhotographers",
    "catalog.categories", "catalog.adminList", "catalog.getForVariantEdit", "catalog.updateProductVariants",
    "catalog.byBarcode", "catalog.byProductIds", "catalog.byUnitIds", "catalog.variantUnits",
    "catalog.checkBarcodes", "catalog.assignBarcode",
    "catalog.listUnitBarcodes", "catalog.listUnitBarcodesMany",
    "catalog.addUnitBarcodeAlias", "catalog.removeUnitBarcodeAlias",
    "catalog.listPendingContentDrafts", "catalog.listContentDrafts",
    "catalog.generateContentDraft", "catalog.saveContentDraft",
    "catalog.validateContentDraft", "catalog.applyContentDraft", "catalog.decideContentDraft",
    "catalog.extractFactsFromImage",
  ],
  collections_officer: [
    "customers.list", "customers.get", "customers.search", "customers.smartSearch",
    "customers.findSimilar", "customers.dossier360", "customers.operations",
    "customers.receptionResolveById", "customers.receptionResolveByPhone",
    "customers.autoSettle", "customers.autoSettleAll",
    "customerNotes.list", "customerNotes.dueToday", "customerNotes.dueTodayPage",
    "customerNotes.create", "customerNotes.update", "customerNotes.resolve",
    "arReminders.queue", "arReminders.history", "arReminders.logSent", "arReminders.logSkipped", "arReminders.sendViaApi",
    "creditApproval.list", "creditApproval.listForCustomer", "creditApproval.customerOptions",
    "sales.list", "sales.listPage", "sales.listSummary", "sales.get",
    "shifts.list", "shifts.current", "shifts.open", "shifts.close", "shifts.report", "shifts.handoverRecipients", "shifts.cashDrop",
    "vouchers.list", "vouchers.get", "vouchers.create", "vouchers.recentForParty",
    "vouchers.checkDuplicateReference", "vouchers.aggregate",
    "cashTransfers.list", "cashTransfers.send",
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
const COST_HIDDEN_PRESET_KEYS = new Set([
  "cashier",
  "retail_cashier",
  "print_cashier",
  "reception_clerk",
  "hr_specialist",
  "product_photographer",
  "catalog_media_supervisor",
  "collections_officer",
]);
const DAILY_PROFILE_MODULE: Readonly<Record<string, string>> = {
  cashier: "sales",
  retail_cashier: "sales",
  print_cashier: "pos",
  reception_clerk: "workorders",
  product_photographer: "productStudio",
  catalog_media_supervisor: "productStudio",
  collections_officer: "collections",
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
    SYSTEM_PRESET_ROLES.find((role) => role.key === roleKey)?.permissions ??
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
    const stationCompanions: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["employees.posSalesReps", ["sales.create", "printPos.createSale", "workOrders.receptionCheckout", "reception.draftCommit"]],
      ["catalog.activePromotions", ["sales.create", "printPos.createSale", "workOrders.receptionCheckout"]],
      ["offline.lookupPreflightSaleOutcome", ["sales.create", "printPos.createSale", "workOrders.receptionCheckout", "reception.draftCommit", "returns.create"]],
      ["offline.dismissOutboxItem", ["sales.create", "printPos.createSale", "workOrders.receptionCheckout", "reception.draftCommit", "returns.create"]],
    ];
    for (const [companionPath, nativePaths] of stationCompanions) {
      const companion = getOperationPermission(companionPath);
      if (companion?.delegable && nativePaths.some((native) => grants[`operation.${native}`] === true)) {
        grants[companion.key] = true;
      }
    }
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
  if (roleKey === "print_operator") {
    for (const operation of OPERATION_PERMISSIONS) {
      if (
        operation.delegable &&
        operation.supportsRecordScope === true &&
        WORK_ORDER_STATION_BRANCH_SCOPE_PATHS.has(operation.path)
      ) {
        recordScopes[operation.key] = "BRANCH";
      }
    }
  }
  if (roleKey === "product_photographer") {
    const allowedPhotographerPaths = new Set(dailyOperationPaths(roleKey, baseRole));
    const studioEnabled = levelSatisfies(modules.productStudio, "READ");
    for (const operation of OPERATION_PERMISSIONS) {
      if (!operation.delegable) continue;
      grants[operation.key] = studioEnabled && allowedPhotographerPaths.has(operation.path);
    }
  }
  if (roleKey === "catalog_media_supervisor") {
    const allowedSupervisorPaths = new Set(dailyOperationPaths(roleKey, baseRole));
    for (const operation of OPERATION_PERMISSIONS) {
      if (!operation.delegable) continue;
      const opModules = operation.module?.split("|") ?? [];
      const modEnabled =
        opModules.length === 0 ||
        opModules.some((m) => levelSatisfies(modules[m], "READ"));
      if (allowedSupervisorPaths.has(operation.path) && modEnabled) {
        grants[operation.key] = true;
      } else if (
        operation.path.startsWith("catalog.delete") ||
        operation.path === "catalog.setProductActive" ||
        operation.path === "catalog.createProduct" ||
        operation.path === "catalog.splitBaseUnit" ||
        operation.path === "catalog.supersedeSubUnit" ||
        operation.path === "catalog.restoreProductVersion" ||
        operation.path.startsWith("priceWaves.") ||
        operation.path.startsWith("bundles.set") ||
        operation.path === "productStudio.purgeLegacyOriginals" ||
        operation.path === "productStudio.autoPublishOwnCapture"
      ) {
        grants[operation.key] = false;
      }
    }
  }
  if (roleKey === "collections_officer") {
    const allowedCollectionPaths = new Set(dailyOperationPaths(roleKey, baseRole));
    for (const operation of OPERATION_PERMISSIONS) {
      if (!operation.delegable) continue;
      if (
        operation.path.startsWith("treasury.") ||
        operation.path.startsWith("vouchers.") ||
        operation.path.startsWith("shifts.") ||
        operation.path.startsWith("cashTransfers.") ||
        operation.path.startsWith("expenses.") ||
        operation.path.startsWith("exchange.") ||
        operation.path.startsWith("accounts.") ||
        operation.path.startsWith("statutoryAccounting.") ||
        operation.path.startsWith("closing.") ||
        operation.path.startsWith("purchases.") ||
        operation.path.startsWith("suppliers.") ||
        operation.path.startsWith("supplierPayments.") ||
        operation.path.startsWith("reports.") ||
        operation.path.startsWith("quotations.") ||
        operation.path.startsWith("salesPipeline.") ||
        operation.path.startsWith("customers.delete") ||
        operation.path.startsWith("customers.deactivate") ||
        operation.path.startsWith("customers.contractPrice") ||
        operation.path.startsWith("customers.issueInstantGift") ||
        operation.path.startsWith("creditApproval.create") ||
        operation.path.startsWith("creditApproval.cancel")
      ) {
        grants[operation.key] = allowedCollectionPaths.has(operation.path);
      }
      if (
        operation.supportsRecordScope === true &&
        grants[operation.key] === true
      ) {
        recordScopes[operation.key] =
          operation.path === "shifts.list" ? "OWN" : "BRANCH";
      }
    }
  }
  if (roleKey === "hr_specialist") {
    const HR_SPECIALIST_ALLOWED_DOMAINS = new Set([
      "employees",
      "hr",
      "hrDevices",
      "payroll",
      "leaves",
      "promotions",
      "recruitment",
      "commissions",
      "announcements",
      "decisions",
      "globalSearch",
      "branches",
      "system",
    ]);
    for (const operation of OPERATION_PERMISSIONS) {
      if (!operation.delegable) continue;
      const isSharedRead =
        operation.authority === "none" && operation.kind === "query";
      if (!HR_SPECIALIST_ALLOWED_DOMAINS.has(operation.domain) && !isSharedRead) {
        grants[operation.key] = false;
      }
      if (
        operation.domain === "system" &&
        !isSharedRead
      ) {
        grants[operation.key] = false;
      }
    }
  }
  if (
    (roleKey === "hr_specialist" || roleKey === "collections_officer") &&
    !levelSatisfies(modules.productStudio, "READ")
  ) {
    for (const path of STUDIO_EMPLOYEE_CAPTURE_OPERATIONS) {
      const op = getOperationPermission(path);
      if (op?.delegable) grants[op.key] = false;
    }
  }
  return {
    ...policy,
    grants,
    recordScopes,
    dataVisibility: COST_HIDDEN_PRESET_KEYS.has(roleKey)
      ? { purchaseCost: false, profitMargin: false }
      : policy.dataVisibility,
  };
}

export function hasRoleOperationPreset(roleKey: string): boolean {
  return Object.prototype.hasOwnProperty.call(ROLE_DAILY_OPERATION_PATHS, roleKey);
}
