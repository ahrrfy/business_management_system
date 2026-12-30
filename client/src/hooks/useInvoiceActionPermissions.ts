import { lifecycleActionAllowed } from "@/lib/lifecycleActionPermission";
import {
  hasModuleAccess,
  moduleAccessAllowed,
  type PermissionMap,
  type RoleKey,
} from "@shared/permissions";
import {
  hasOperationPolicy,
  type OperationUser,
} from "@shared/operationPermissions";
import {
  canSeeCostClient,
  type CostVisibilityClientUser,
} from "@shared/workOrderInvoiceContract";

function canSeeDigitalCost(user: OperationUser | null | undefined): boolean {
  if (!user) return false;
  if (user.isOwner === true) return true;
  if (!hasOperationPolicy(user)) {
    const customHolder = user as {
      customRoleId?: number | null;
      customRoleKey?: string | null;
    };
    if (
      (typeof customHolder.customRoleId === "number" &&
        customHolder.customRoleId > 0) ||
      Boolean(customHolder.customRoleKey)
    ) {
      return false;
    }
  }
  return canSeeCostClient(user as CostVisibilityClientUser);
}

/** Permission decisions only; invoice status and custody checks stay in the page. */
export function useInvoiceActionPermissions(
  user: OperationUser | null | undefined,
) {
  const role = user?.role as RoleKey;
  const override = (user?.permissionsOverride ?? null) as PermissionMap | null;
  const legacy = (module: string, level: "READ" | "FULL", roles: RoleKey[]) =>
    !!user?.role && moduleAccessAllowed(role, override, module, level, roles);
  const cashier = legacy("sales", "FULL", ["cashier", "manager"]);
  const stationReturnOrCancel =
    cashier ||
    legacy("workorders", "FULL", ["cashier", "manager", "print_operator"]) ||
    legacy("pos", "FULL", ["cashier", "manager", "print_operator"]);
  const manager = legacy("sales", "FULL", ["manager"]);
  const delivery = legacy("store", "FULL", ["manager", "cashier"]);
  const digitalRead =
    legacy("digital_cards", "READ", [
      "admin",
      "manager",
      "accountant",
      "auditor",
      "cashier",
      "print_operator",
    ]) ||
    (!!user?.role && hasModuleAccess(role, override, "digital_cards", "READ"));
  const costVisible = canSeeDigitalCost(user);
  const allowed = (path: string, before: boolean) =>
    lifecycleActionAllowed(user, path, before);
  return {
    canFirstPrint: allowed("invoicePrinting.requestPrint", !!user),
    canReprint: allowed("invoicePrinting.requestReprint", !!user),
    canOpenStatement: allowed(
      "reports.customerStatement",
      legacy("reports", "READ", ["admin", "manager", "accountant", "auditor"]),
    ),
    canOpenVouchers: allowed(
      "vouchers.get",
      legacy("treasury", "READ", ["admin", "manager", "accountant"]),
    ),
    canCorrectInvoice: allowed("sales.correct", manager),
    canReadCorrectionHistory: allowed("sales.correctionHistory", manager),
    canLookupFullCorrection: allowed("sales.lookupForCorrection", cashier),
    canFullReissue:
      allowed("sales.reissue", cashier) ||
      allowed("salesControl.requestExchange", cashier),
    canRecordPayment: allowed("sales.pay", cashier),
    canInitiatePayment: allowed("sales.initiateExternalPayment", cashier),
    canConfirmPayment: allowed("sales.confirmExternalPayment", cashier),
    canReadDigital: allowed("digitalCards.sales.printDetails", digitalRead),
    canReadDigitalSaleDetails:
      costVisible &&
      allowed(
        "digitalCards.sales.saleDetails",
        legacy("digital_cards", "READ", [
          "admin",
          "manager",
          "accountant",
          "auditor",
        ]),
      ),
    canCancelInvoice: allowed("sales.cancel", stationReturnOrCancel),
    canCancelUnpaidCodInvoice: allowed("sales.cancelUnpaidCod", stationReturnOrCancel),
    canDispatch: allowed("delivery.dispatchInvoice", delivery),
    canCancelAssignment: allowed("delivery.cancelAssignment", delivery),
    canReverseWorkOrder: allowed(
      "workOrders.requestControl",
      legacy("workorders", "FULL", ["cashier", "manager"]),
    ),
    canRequestDueDateChange: allowed(
      "salesControl.requestDueDateChange",
      manager,
    ),
    canReturnInvoice:
      allowed("returns.create", stationReturnOrCancel) ||
      allowed("returns.executeSalesReturnCart", stationReturnOrCancel),

    canDownloadPdf: allowed("documentDelivery.downloadPdf", !!user),
  };
}
