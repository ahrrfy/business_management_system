import { describe, expect, it } from "vitest";
import { workflowDispatchNativePaths } from "../../server/services/delivery/workflow/nativeAuthority";
import {
  operationDecision,
  resolveOperationPolicy,
  type OperationPolicy,
} from "../operationPermissions";
import { resolvePermissions } from "../permissions";
const key = (path: string) => `operation.${path}`;
const policy = (paths: Record<string, boolean>): OperationPolicy => ({
  version: 1,
  grants: Object.fromEntries(
    Object.entries(paths).map(([path, allowed]) => [key(path), allowed]),
  ),
});
const resolve = (
  role: Record<string, boolean>,
  user?: Record<string, boolean>,
) =>
  resolveOperationPolicy(
    "cashier",
    resolvePermissions("cashier", null),
    policy(role),
    user ? policy(user) : undefined,
  );
const allowed = (resolved: OperationPolicy, path: string) =>
  operationDecision(
    {
      role: "cashier",
      resolvedOperationPolicy: resolved,
      operationPolicyEnabled: true,
    },
    path,
  ).allowed;

describe("native companions for barcode and checkout stations", () => {
  it("does not turn AE or existing-invoice authority into work-order materialization authority", () => {
    expect(workflowDispatchNativePaths("aftercareExecution")).toEqual([
      "delivery.fulfillment.aftercare.dispatch",
    ]);
    expect(workflowDispatchNativePaths("invoice")).not.toContain(
      "delivery.fulfillment.aftercare.dispatch",
    );
    expect(workflowDispatchNativePaths("workOrder", false)).not.toContain(
      "delivery.dispatchInvoice",
    );
    expect(workflowDispatchNativePaths("workOrder", true)).toContain(
      "delivery.dispatchInvoice",
    );
    expect(workflowDispatchNativePaths("fulfillmentRequest")).toEqual([
      "delivery.fulfillment.requests.release",
    ]);
  });

  it("lets a sparse saved native barcode grant use its typed reader and command without request CRUD or aftercare authority", () => {
    const result = resolve({ "delivery.dispatchByBarcode": true });
    for (const path of [
      "delivery.workflow.preview",
      "delivery.workflow.previewBySource",
      "delivery.workflow.previewBatch",
      "delivery.workflow.dispatchBatch",
      "delivery.documents.list",
      "delivery.documents.prepareShipmentPrintBundle",
      "delivery.documents.requestPrint",
      "delivery.documents.completePrint",
    ])
      expect(allowed(result, path)).toBe(true);
    for (const path of [
      "delivery.fulfillment.requests.create",
      "delivery.fulfillment.requests.update",
      "delivery.fulfillment.requests.release",
      "delivery.fulfillment.aftercare.dispatch",
      "delivery.workflow.assignment",
      "delivery.workflow.receiveReturn",
      "delivery.workflow.confirmDelivery",
    ])
      expect(allowed(result, path)).toBe(false);
  });
  it("keeps AE-only dispatch authority separate from invoice and barcode native actions", () => {
    const result = resolve({ "delivery.fulfillment.aftercare.dispatch": true });
    expect(allowed(result, "delivery.workflow.dispatchBatch")).toBe(true);
    expect(allowed(result, "delivery.workflow.preview")).toBe(true);
    for (const path of [
      "delivery.dispatchByBarcode",
      "delivery.dispatchInvoice",
      "delivery.dispatch",
      "delivery.fulfillment.requests.release",
    ])
      expect(allowed(result, path)).toBe(false);
  });
  it("preserves explicit new-path denials and caps an explicit entry grant after primary revocation", () => {
    expect(
      allowed(
        resolve({
          "delivery.dispatchByBarcode": true,
          "delivery.workflow.dispatchBatch": false,
        }),
        "delivery.workflow.dispatchBatch",
      ),
    ).toBe(false);
    expect(
      allowed(
        resolve(
          { "delivery.dispatchByBarcode": true },
          { "delivery.workflow.preview": false },
        ),
        "delivery.workflow.preview",
      ),
    ).toBe(false);
    expect(
      allowed(
        resolve(
          { "delivery.dispatchByBarcode": true },
          {
            "delivery.dispatchByBarcode": false,
            "delivery.workflow.dispatchBatch": true,
          },
        ),
        "delivery.workflow.dispatchBatch",
      ),
    ).toBe(false);
    expect(
      allowed(
        resolve({ "delivery.workflow.dispatchBatch": true }),
        "delivery.workflow.dispatchBatch",
      ),
    ).toBe(false);
  });
  it("opens only the concrete assignment, receipt and confirmation companions needed by their native grants", () => {
    const cancel = resolve({ "delivery.cancelAssignment": true });
    expect(allowed(cancel, "delivery.workflow.assignment")).toBe(true);
    expect(allowed(cancel, "delivery.reassignConsignment")).toBe(false);
    expect(allowed(cancel, "delivery.declareReturn")).toBe(false);
    expect(allowed(cancel, "delivery.workflow.confirmDelivery")).toBe(false);
    expect(
      allowed(
        resolve({ "delivery.returnConsignment": true }),
        "delivery.workflow.receiveReturn",
      ),
    ).toBe(true);
    expect(
      allowed(
        resolve({ "delivery.returnByBarcode": true }),
        "delivery.workflow.receiveReturn",
      ),
    ).toBe(true);
    expect(
      allowed(
        resolve({ "delivery.staffConfirm": true }),
        "delivery.workflow.confirmDelivery",
      ),
    ).toBe(true);
    expect(
      allowed(
        resolve({ "delivery.recordRemittance": true }),
        "delivery.workflow.confirmDelivery",
      ),
    ).toBe(false);
  });
  it.each([
    ["sales.create", "sales"],
    ["printPos.createSale", "printPos"],
    ["workOrders.receptionCheckout", "reception"],
  ])(
    "inherits charge checkout only from its own %s native station",
    (native, station) => {
      const result = resolve({ [native]: true });
      expect(allowed(result, `${station}.checkoutCharges`)).toBe(true);
      expect(allowed(result, `${station}.checkoutChargeOptions`)).toBe(true);
      for (const other of ["sales", "printPos", "reception"].filter(
        (value) => value !== station,
      ))
        expect(allowed(result, `${other}.checkoutCharges`)).toBe(false);
      expect(
        allowed(
          resolve(
            { [native]: true },
            { [native]: false, [`${station}.checkoutCharges`]: true },
          ),
          `${station}.checkoutCharges`,
        ),
      ).toBe(false);
      expect(
        allowed(
          resolve(
            { [native]: true },
            { [`${station}.checkoutCharges`]: false },
          ),
          `${station}.checkoutCharges`,
        ),
      ).toBe(false);
    },
  );
  it("permits reception's proof pair for either real reception checkout route, without granting charge checkout to draft-only staff", () => {
    const result = resolve({}, { "reception.draftCommit": true });
    expect(allowed(result, "reception.initiateExternalPayment")).toBe(true);
    expect(allowed(result, "reception.confirmExternalPayment")).toBe(true);
    expect(allowed(result, "reception.checkoutCharges")).toBe(false);
    expect(allowed(result, "sales.initiateExternalPayment")).toBe(false);
  });
  it("never adds approvals, refunds, costs or changes a primary legacy revocation", () => {
    const result = resolve({
      "delivery.dispatchByBarcode": true,
      "sales.create": true,
      "workOrders.receptionCheckout": true,
    });
    for (const path of [
      "delivery.fulfillment.charges.approve",
      "delivery.fulfillment.aftercare.approve",
      "delivery.fulfillment.charges.refund",
      "delivery.payPartyFees",
    ])
      expect(allowed(result, path)).toBe(false);
    expect(result.dataVisibility).toEqual({
      purchaseCost: false,
      profitMargin: false,
    });
    const revoked = resolveOperationPolicy(
      "cashier",
      resolvePermissions("cashier", null),
      policy({ "sales.create": true }),
      null,
      null,
      {
        inheritedModules: resolvePermissions("cashier", null),
        atomicPermissions: { "pos.invoice.create": false },
      },
    );
    expect(allowed(revoked, "sales.create")).toBe(false);
    expect(allowed(revoked, "sales.checkoutCharges")).toBe(false);
  });

  it("bridges shipment print bundle companions for saved reception roles and 1,229-key materialized user snapshots while honoring explicit denials", () => {
    const documentPaths = [
      "delivery.documents.list",
      "delivery.documents.prepareShipmentPrintBundle",
      "delivery.documents.requestPrint",
      "delivery.documents.completePrint",
    ] as const;

    // 1. Saved reception custom role (1,142 keys predating delivery.documents.*)
    const savedReceptionRoleGrants: Record<string, boolean> = {
      "delivery.dispatch": true,
      "delivery.dispatchInvoice": true,
      "delivery.dispatchByBarcode": true,
      "workOrders.receptionCheckout": true,
    };
    for (let i = 0; i < 1138; i++) {
      savedReceptionRoleGrants[`legacy.role.op${i}`] = i % 3 === 0;
    }

    const fromSavedRoleOnly = resolve(savedReceptionRoleGrants);
    for (const path of documentPaths) {
      expect(allowed(fromSavedRoleOnly, path), `roleOnly:${path}`).toBe(true);
    }

    // 2. Mirror userId=22 (1,229 materialized user grants with workflow.dispatchBatch=true and delivery.documents.*=false)
    const materializedReceptionUserGrants: Record<string, boolean> = {
      ...savedReceptionRoleGrants,
      "delivery.workflow.dispatchBatch": true,
      "delivery.documents.list": false,
      "delivery.documents.prepareShipmentPrintBundle": false,
      "delivery.documents.requestPrint": false,
      "delivery.documents.completePrint": false,
    };
    for (let i = 0; i < 82; i++) {
      materializedReceptionUserGrants[`legacy.user.extra${i}`] = false;
    }
    expect(Object.keys(materializedReceptionUserGrants)).toHaveLength(1229);

    const bridgedReceptionCashier = resolve(
      savedReceptionRoleGrants,
      materializedReceptionUserGrants,
    );
    for (const path of documentPaths) {
      expect(
        allowed(bridgedReceptionCashier, path),
        `materialized1229:${path}`,
      ).toBe(true);
    }

    // 3. Retail cashier without deliveryStationSources never gains delivery.documents.*
    const retailRoleGrants: Record<string, boolean> = {
      "sales.create": true,
      "delivery.dispatch": false,
      "delivery.dispatchInvoice": false,
      "delivery.dispatchByBarcode": false,
    };
    for (let i = 0; i < 1217; i++) {
      retailRoleGrants[`legacy.retail.op${i}`] = false;
    }
    const retailUserGrants: Record<string, boolean> = {
      ...retailRoleGrants,
      "delivery.workflow.dispatchBatch": false,
      "delivery.documents.prepareShipmentPrintBundle": false,
    };
    const resolvedRetail = resolve(retailRoleGrants, retailUserGrants);
    for (const path of documentPaths) {
      expect(allowed(resolvedRetail, path), `retail:${path}`).toBe(false);
    }

    // 4. Sparse individual revocation and explicit current-role revocation still deny
    expect(
      allowed(
        resolve(savedReceptionRoleGrants, {
          "delivery.documents.prepareShipmentPrintBundle": false,
        }),
        "delivery.documents.prepareShipmentPrintBundle",
      ),
    ).toBe(false);
    expect(
      allowed(
        resolve(
          {
            ...savedReceptionRoleGrants,
            "delivery.documents.prepareShipmentPrintBundle": true,
          },
          materializedReceptionUserGrants,
        ),
        "delivery.documents.prepareShipmentPrintBundle",
      ),
    ).toBe(false);
  });

  it("bridges customizableLineOptions and workOrder material pickers for saved reception/retail/print cashier snapshots while honoring sparse denials", () => {
    // 1. Saved Reception Cashier custom role (1,142 keys predating customizableLineOptions & searchMaterials)
    const savedReceptionRole: Record<string, boolean> = {
      "workOrders.receptionCheckout": true,
      "workOrders.setMaterials": true,
      "reception.draftCommit": true,
    };
    for (let i = 0; i < 1139; i++) {
      savedReceptionRole[`legacy.reception.op${i}`] = i % 4 === 0;
    }
    const receptionFromRole = resolve(savedReceptionRole);
    expect(allowed(receptionFromRole, "production.recipes.customizableLineOptions")).toBe(true);
    expect(allowed(receptionFromRole, "workOrders.searchMaterials")).toBe(true);
    expect(allowed(receptionFromRole, "workOrders.lookupMaterialByBarcode")).toBe(true);

    // 1b. Reception checkout without setMaterials/requestControl gains searchMaterials but not lookupMaterialByBarcode
    expect(allowed(resolve({ "workOrders.receptionCheckout": true }), "workOrders.searchMaterials")).toBe(true);
    expect(allowed(resolve({ "workOrders.receptionCheckout": true }), "workOrders.lookupMaterialByBarcode")).toBe(false);
    expect(allowed(resolve({ "workOrders.requestControl": true }), "workOrders.searchMaterials")).toBe(true);
    expect(allowed(resolve({ "workOrders.requestControl": true }), "workOrders.lookupMaterialByBarcode")).toBe(true);

    // 2. Saved Reception Cashier with 1,229-key materialized user snapshot (mirrors live userId=22,25,38)
    const materializedReceptionUser: Record<string, boolean> = {
      ...savedReceptionRole,
      "production.recipes.customizableLineOptions": false,
      "workOrders.searchMaterials": false,
      "workOrders.lookupMaterialByBarcode": false,
    };
    for (let i = 0; i < 84; i++) {
      materializedReceptionUser[`legacy.reception.userExtra${i}`] = false;
    }
    expect(Object.keys(materializedReceptionUser)).toHaveLength(1229);
    const receptionMaterialized = resolve(savedReceptionRole, materializedReceptionUser);
    expect(allowed(receptionMaterialized, "production.recipes.customizableLineOptions")).toBe(true);
    expect(allowed(receptionMaterialized, "workOrders.searchMaterials")).toBe(true);
    expect(allowed(receptionMaterialized, "workOrders.lookupMaterialByBarcode")).toBe(true);

    // 3. Newly saved full-catalog RoleEdit explicit denial (1,228+ keys with key explicitly false) IS honored
    const newlyEditedRoleWithExplicitDenial: Record<string, boolean> = {
      ...savedReceptionRole,
      "production.recipes.customizableLineOptions": false,
    };
    expect(
      allowed(resolve(newlyEditedRoleWithExplicitDenial), "production.recipes.customizableLineOptions"),
    ).toBe(false);

    // 3. Saved Retail Cashier (1,143 keys) & Print Cashier (1,143 keys): gain customizableLineOptions without workOrder material pickers
    const savedRetailRole: Record<string, boolean> = { "sales.create": true };
    for (let i = 0; i < 1142; i++) savedRetailRole[`legacy.retail.op${i}`] = false;
    const retailResolved = resolve(savedRetailRole);
    expect(allowed(retailResolved, "production.recipes.customizableLineOptions")).toBe(true);
    expect(allowed(retailResolved, "workOrders.searchMaterials")).toBe(false);

    const savedPrintRole: Record<string, boolean> = { "printPos.createSale": true };
    for (let i = 0; i < 1142; i++) savedPrintRole[`legacy.print.op${i}`] = false;
    const printResolved = resolve(savedPrintRole);
    expect(allowed(printResolved, "production.recipes.customizableLineOptions")).toBe(true);

    // 4. Courier/read-only role without any ordering or workOrder creation grant stays denied
    expect(allowed(resolve({ "delivery.staffConfirm": true }), "production.recipes.customizableLineOptions")).toBe(false);

    // 5. Sparse explicit role denial and sparse individual user denial still deny
    expect(
      allowed(
        resolve({
          "workOrders.receptionCheckout": true,
          "production.recipes.customizableLineOptions": false,
        }),
        "production.recipes.customizableLineOptions",
      ),
    ).toBe(false);
    expect(
      allowed(
        resolve(savedReceptionRole, {
          "production.recipes.customizableLineOptions": false,
        }),
        "production.recipes.customizableLineOptions",
      ),
    ).toBe(false);
    expect(
      allowed(
        resolve(
          {
            ...savedReceptionRole,
            "production.recipes.customizableLineOptions": true,
          },
          materializedReceptionUser,
        ),
        "production.recipes.customizableLineOptions",
      ),
    ).toBe(false);
  });
});
