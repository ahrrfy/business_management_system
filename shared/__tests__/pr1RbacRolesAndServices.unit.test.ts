import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CATALOG_MEDIA_SUPERVISOR_ROLE,
  COLLECTIONS_OFFICER_ROLE,
  HR_SPECIALIST_ROLE,
  PRODUCT_PHOTOGRAPHER_ROLE,
  ROLES,
  ROLE_TEMPLATES,
  SECTION_CASHIER_ROLES,
  SYSTEM_PRESET_ROLES,
} from "../permissions";
import {
  PURCHASE_OR_REDACTED_ROLE_GATED_PATHS,
  STUDIO_EMPLOYEE_CAPTURE_OPERATIONS,
  operationDecision,
  resolveOperationPolicy,
} from "../operationPermissions";
import { buildDefaultRoleOperationPolicy } from "../roleOperationPresets";
import { visibleApplicationModules } from "../../client/src/lib/moduleRegistry";
import { canSeeGate, CONTENT_DRAFTS_GATE, ADMIN_SETTINGS_HUB_GATE } from "../../client/src/lib/navVisibility";
import {
  buildUpdateProductPayload,
  emptyProductFormModel,
  validateProductForm,
} from "../../client/src/components/form/product/productFormModel";

describe("الحزمة ١ — الأدوار القياسية الـ ١٨، إغلاق القوائم الكاذبة، وتخصيص الخدمات", () => {
  it("تحافظ على ٣ أدوار قسم كاشير وتصل إلى ١٨ دوراً قياسياً شاملاً الأدوار الثلاثة الجديدة", () => {
    expect(SECTION_CASHIER_ROLES).toHaveLength(3);
    expect(ROLES).toHaveLength(11);
    expect(SYSTEM_PRESET_ROLES).toHaveLength(7);
    expect(ROLES.length + SYSTEM_PRESET_ROLES.length).toBe(18);
  });

  it("تدمج مسؤوليات المتجر الإلكتروني والتوصيل والحجوزات بالكامل في دور موظف الاستقبال", () => {
    const receptionSpec = SECTION_CASHIER_ROLES.find((r) => r.key === "reception_clerk")!;
    const policy = buildDefaultRoleOperationPolicy(
      receptionSpec.key,
      receptionSpec.baseRole,
      receptionSpec.permissions,
    );
    const mustAllow = [
      "workOrders.receptionCheckout",
      "reception.draftCommit",
      "storeAdmin.orders.list",
      "storeAdmin.orders.claim",
      "storeAdmin.orders.markPrepared",
      "storeAdmin.orders.dispatch",
      "delivery.dispatch",
      "delivery.returnByBarcode",
      "delivery.settleDaily",
      "reservations.create",
      "reservations.convert",
      "customers.create",
      "customers.receptionResolveByPhone",
    ];
    for (const path of mustAllow) {
      expect(
        operationDecision(
          {
            role: receptionSpec.baseRole,
            operationPolicyEnabled: true,
            resolvedOperationPolicy: policy,
          },
          path,
        ).allowed,
        `reception_clerk:${path}`,
      ).toBe(true);
    }
    expect(policy.dataVisibility).toEqual({ purchaseCost: false, profitMargin: false });
  });

  it("تحصر مصوّر المنتجات في استوديو التصوير فقط دون ربط باركود أو قوائم أخرى", () => {
    const policy = buildDefaultRoleOperationPolicy(
      PRODUCT_PHOTOGRAPHER_ROLE.key,
      PRODUCT_PHOTOGRAPHER_ROLE.baseRole,
      PRODUCT_PHOTOGRAPHER_ROLE.permissions,
    );
    const visible = visibleApplicationModules(
      PRODUCT_PHOTOGRAPHER_ROLE.baseRole,
      PRODUCT_PHOTOGRAPHER_ROLE.permissions,
      policy,
    ).map((m) => m.href);
    expect(visible).toContain("/catalog/image-studio");
    expect(visible).not.toContain("/pos");
    expect(visible).not.toContain("/invoices");
    expect(visible).not.toContain("/inventory");
    expect(visible).not.toContain("/settings");
    expect(
      operationDecision(
        {
          role: PRODUCT_PHOTOGRAPHER_ROLE.baseRole,
          operationPolicyEnabled: true,
          resolvedOperationPolicy: policy,
        },
        "catalog.assignBarcode",
      ).allowed,
    ).toBe(false);
  });

  it("تمكّن مشرف الاستوديو والمحتوى من اعتماد الصور ومسودات المحتوى وتعديل الكتالوج مع حجب التكلفة", () => {
    expect(PURCHASE_OR_REDACTED_ROLE_GATED_PATHS.has("catalog.getForVariantEdit")).toBe(true);
    const policy = buildDefaultRoleOperationPolicy(
      CATALOG_MEDIA_SUPERVISOR_ROLE.key,
      CATALOG_MEDIA_SUPERVISOR_ROLE.baseRole,
      CATALOG_MEDIA_SUPERVISOR_ROLE.permissions,
    );
    expect(policy.dataVisibility).toEqual({ purchaseCost: false, profitMargin: false });
    for (const path of [
      "productStudio.approve",
      "productStudio.reject",
      "catalog.getForVariantEdit",
      "catalog.updateProductVariants",
      "catalog.listPendingContentDrafts",
      "catalog.applyContentDraft",
    ]) {
      expect(
        operationDecision(
          {
            role: CATALOG_MEDIA_SUPERVISOR_ROLE.baseRole,
            operationPolicyEnabled: true,
            resolvedOperationPolicy: policy,
          },
          path,
        ).allowed,
        `catalog_media_supervisor:${path}`,
      ).toBe(true);
    }
    expect(
      canSeeGate(
        CONTENT_DRAFTS_GATE,
        CATALOG_MEDIA_SUPERVISOR_ROLE.baseRole,
        CATALOG_MEDIA_SUPERVISOR_ROLE.permissions,
        policy,
      ),
    ).toBe(true);
  });

  it("تمكّن محصّل الذمم من متابعة الزبائن وسندات القبض ومحفظة التحصيل دون شاشات البيع أو التكلفة", () => {
    const policy = buildDefaultRoleOperationPolicy(
      COLLECTIONS_OFFICER_ROLE.key,
      COLLECTIONS_OFFICER_ROLE.baseRole,
      COLLECTIONS_OFFICER_ROLE.permissions,
    );
    expect(policy.dataVisibility).toEqual({ purchaseCost: false, profitMargin: false });
    for (const path of ["customers.list", "customerNotes.create", "arReminders.queue", "shifts.list", "shifts.open", "shifts.close", "vouchers.create"]) {
      expect(
        operationDecision(
          {
            role: COLLECTIONS_OFFICER_ROLE.baseRole,
            operationPolicyEnabled: true,
            resolvedOperationPolicy: policy,
          },
          path,
        ).allowed,
        `collections_officer:${path}`,
      ).toBe(true);
    }
    expect(policy.recordScopes?.["operation.shifts.list"]).toBe("OWN");
    for (const blocked of ["sales.create", "expenses.create", "accounts.tree", "statutoryAccounting.profiles"]) {
      expect(
        operationDecision(
          {
            role: COLLECTIONS_OFFICER_ROLE.baseRole,
            operationPolicyEnabled: true,
            resolvedOperationPolicy: policy,
          },
          blocked,
        ).allowed,
        `collections_officer blocked:${blocked}`,
      ).toBe(false);
    }
  });

  it("تغلق القوائم الكاذبة: إخفاء الإعدادات عن مسؤول الموارد البشرية، وإخفاء مسودات المحتوى عن غير المخوّلين، واحترام منع الاستوديو الصريح في الدور", () => {
    const hrPolicy = buildDefaultRoleOperationPolicy(
      HR_SPECIALIST_ROLE.key,
      HR_SPECIALIST_ROLE.baseRole,
      HR_SPECIALIST_ROLE.permissions,
    );
    const resolvedHr = resolveOperationPolicy(
      HR_SPECIALIST_ROLE.baseRole,
      HR_SPECIALIST_ROLE.permissions,
      hrPolicy,
      null,
    );
    expect(
      canSeeGate(ADMIN_SETTINGS_HUB_GATE, HR_SPECIALIST_ROLE.baseRole, HR_SPECIALIST_ROLE.permissions, resolvedHr),
    ).toBe(false);
    for (const studioPath of STUDIO_EMPLOYEE_CAPTURE_OPERATIONS) {
      expect(resolvedHr.grants[`operation.${studioPath}`]).toBe(false);
    }

    const warehousePolicy = buildDefaultRoleOperationPolicy("warehouse", "warehouse", ROLE_TEMPLATES.warehouse);
    expect(canSeeGate(CONTENT_DRAFTS_GATE, "warehouse", null, warehousePolicy)).toBe(false);
    expect(
      canSeeGate(
        { roles: ["manager"], module: "inventory", level: "FULL" },
        "warehouse",
        null,
        warehousePolicy,
      ),
    ).toBe(false);
  });

  it("تدعم تعديل المنتج لمشرف المحتوى دون كشف التكلفة، وتفعّل التخصيص للخدمات بلا قفل المفتاح (الخيار ٢)", () => {
    const model = {
      ...emptyProductFormModel(),
      productName: "ملزمة فيزياء",
      costPrice: "",
      variants: [
        {
          id: "db:10",
          variantKind: "VARIANT" as const,
          variantName: null,
          color: "",
          colorHex: null,
          size: "",
          sku: "PHY-01",
          unitBarcodes: { 1: "2001234567890" },
          stockByBranch: {},
          minStock: "0",
          reorderPoint: "0",
          priceOverride: false,
          costPrice: "",
          retail: "",
          isActive: true,
          image: null,
          imageDisplayUrl: null,
        },
      ],
    };
    model.units[0].retail = "10000";
    expect(validateProductForm(model, { actorCanSeeCost: false })).toEqual([]);
    const payload = buildUpdateProductPayload(model, 55);
    expect(payload.variants[0].costPrice).toBeUndefined();

    const fieldsSource = readFileSync(
      new URL("../../client/src/components/form/product/ProductFormFields.tsx", import.meta.url),
      "utf8",
    );
    expect(fieldsSource).not.toContain("disabled={model.isService}");
    expect(fieldsSource).toContain("isCustomizable: true");
  });
});
