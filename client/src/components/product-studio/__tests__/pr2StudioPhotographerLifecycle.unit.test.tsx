// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SYSTEM_PRESET_ROLES } from "@shared/permissions";
import { buildDefaultRoleOperationPolicy } from "@shared/roleOperationPresets";
import { resolveOperationPolicy } from "@shared/operationPermissions";
import {
  clearAllCaptureDraftQueues,
  loadCaptureDraftQueue,
  saveCaptureDraftQueue,
} from "@/lib/productStudio/studioCaptureDraftStore";
import { StudioMissingImagesQueue } from "../StudioMissingImagesQueue";
import { StudioMySubmissionsTab } from "../StudioMySubmissionsTab";
import {
  StudioVariantColorStrip,
  findNextUnphotographedVariantId,
} from "../StudioVariantColorStrip";
import { StudioProductCardStatus } from "../StudioProductCardStatus";

vi.mock("@/lib/trpc", () => ({
  trpc: {
    productStudio: {
      missingImagesQueue: {
        useQuery: () => ({
          data: undefined,
          isLoading: false,
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
      tasks: {
        useQuery: () => ({
          data: undefined,
          isLoading: false,
          isFetching: false,
          refetch: vi.fn(),
        }),
      },
      variantMatrix: {
        useQuery: () => ({
          data: undefined,
          isLoading: false,
        }),
      },
    },
  },
}));

describe("Package 2: Permanent Photographer Lifecycle & Focused Studio UX", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    await clearAllCaptureDraftQueues();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    container?.remove();
    container = null;
    root = null;
    await clearAllCaptureDraftQueues();
  });

  it("enforces strict capture-only RBAC for product_photographer (no barcode attach, no review queue, no sales/cost)", () => {
    const preset = SYSTEM_PRESET_ROLES.find((r) => r.key === "product_photographer");
    expect(preset).toBeDefined();
    expect(preset?.canSeeCost).toBe(false);

    const rolePolicy = buildDefaultRoleOperationPolicy(
      "product_photographer",
      preset!.baseRole,
      preset!.permissions,
    );
    const resolved = resolveOperationPolicy(
      preset!.baseRole,
      preset!.permissions,
      rolePolicy,
      null,
    );

    expect(resolved.grants["operation.productStudio.missingImagesQueue"]).toBe(true);
    expect(resolved.grants["operation.productStudio.quickSaveBarcodeProductImage"]).toBe(true);
    expect(resolved.grants["operation.catalog.categories"]).toBe(true);

    // Option B: strict prohibition on barcode assignment/editing and review queue
    expect(resolved.grants["operation.catalog.assignBarcode"]).toBe(false);
    expect(resolved.grants["operation.catalog.addUnitBarcodeAlias"]).toBe(false);
    expect(resolved.grants["operation.productStudio.approve"]).toBe(false);
    expect(resolved.grants["operation.productStudio.reject"]).toBe(false);
    expect(resolved.grants["operation.productStudio.autoPublishOwnCapture"]).toBe(false);
    expect(resolved.grants["operation.sales.create"]).toBe(false);

    // Per-photographer trusted auto-publish override unlocks ONLY own-capture auto-publish, never review queue
    const trustedResolved = resolveOperationPolicy(
      preset!.baseRole,
      preset!.permissions,
      rolePolicy,
      {
        version: 1,
        grants: { "operation.productStudio.autoPublishOwnCapture": true },
      },
    );
    expect(trustedResolved.grants["operation.productStudio.autoPublishOwnCapture"]).toBe(true);
    expect(trustedResolved.grants["operation.productStudio.approve"]).toBe(false);
    expect(trustedResolved.grants["operation.productStudio.bulkApproveStudioTasks"]).toBe(false);

    const supervisorPreset = SYSTEM_PRESET_ROLES.find((r) => r.key === "catalog_media_supervisor");
    expect(supervisorPreset).toBeDefined();
    const supervisorPolicy = buildDefaultRoleOperationPolicy(
      supervisorPreset!.key,
      supervisorPreset!.baseRole,
      supervisorPreset!.permissions,
    );
    expect(supervisorPolicy.grants["operation.productStudio.autoPublishOwnCapture"]).toBe(false);
  });

  it("hides pending barcode link banner completely when canAttachBarcode is false (Option B)", async () => {
    await act(async () => {
      root!.render(
        <StudioProductCardStatus
          product={{
            id: 101,
            name: "دفتر جامعي 100 ورقة",
            barcode: null,
            unitId: 55,
          }}
          pendingBarcodeToLink="6260001112223"
          canAttachBarcode={false}
        />,
      );
    });

    expect(
      container!.querySelector('[data-testid="studio-pending-barcode-link-banner"]'),
    ).toBeNull();
    expect(
      container!.querySelector('[data-testid="btn-attach-scanned-barcode"]'),
    ).toBeNull();
  });

  it("renders missing images queue with bundle badge and dispatches exact variant color chip on tap", async () => {
    const onSelectTarget = vi.fn();
    await act(async () => {
      root!.render(
        <StudioMissingImagesQueue
          onSelectTarget={onSelectTarget}
          mockItems={[
            {
              productId: 501,
              productName: "قلم جاف سيلو",
              categoryId: 3,
              categoryName: "أقلام",
              isBundle: false,
              primaryBarcode: "890111001",
              totalVariantsCount: 2,
              hasParentImage: false,
              missingVariants: [
                {
                  variantId: 901,
                  label: "أزرق",
                  colorHex: "#1d4ed8",
                  barcode: "890111001",
                },
                {
                  variantId: 902,
                  label: "أحمر",
                  colorHex: "#dc2626",
                  barcode: "890111002",
                },
              ],
            },
            {
              productId: 600,
              productName: "بكج السادس العلمي",
              categoryId: 5,
              categoryName: "ملازم",
              isBundle: true,
              primaryBarcode: "2008508027534",
              totalVariantsCount: 1,
              hasParentImage: false,
              missingVariants: [],
            },
          ]}
        />,
      );
    });

    expect(container!.textContent).toContain("بكج");
    const redChip = container!.querySelector(
      '[data-testid="btn-shoot-variant-902"]',
    ) as HTMLButtonElement;
    expect(redChip).not.toBeNull();

    await act(async () => {
      redChip.click();
    });

    expect(onSelectTarget).toHaveBeenCalledWith({
      productId: 501,
      variantId: 902,
      barcode: "890111002",
    });
  });

  it("displays rejected photographer shots with supervisor reason and 1-tap retake", async () => {
    const onRetakeTarget = vi.fn();
    await act(async () => {
      root!.render(
        <StudioMySubmissionsTab
          onRetakeTarget={onRetakeTarget}
          mockTasks={[
            {
              id: 77,
              productId: 501,
              productName: "قلم جاف سيلو",
              variantId: 902,
              variantColor: "أحمر",
              status: "REJECTED",
              rejectionReason: "اللون المصوّر لا يطابق البديل المختار",
            },
          ]}
        />,
      );
    });

    expect(container!.textContent).toContain("اللون المصوّر لا يطابق البديل المختار");
    const retakeBtn = container!.querySelector(
      '[data-testid="btn-retake-rejected-77"]',
    ) as HTMLButtonElement;
    expect(retakeBtn).not.toBeNull();

    await act(async () => {
      retakeBtn.click();
    });

    expect(onRetakeTarget).toHaveBeenCalledWith({
      productId: 501,
      variantId: 902,
    });
  });

  it("shows active color badge in StudioVariantColorStrip and finds next unphotographed variant", async () => {
    const variants = [
      {
        variantId: 901,
        variantName: "أزرق",
        color: "أزرق",
        colorHex: "#1d4ed8",
        size: null,
        primaryBarcode: "8901",
        status: "COVERED" as const,
      },
      {
        variantId: 902,
        variantName: "أحمر",
        color: "أحمر",
        colorHex: "#dc2626",
        size: null,
        primaryBarcode: "8902",
        status: "MISSING" as const,
      },
      {
        variantId: 903,
        variantName: "أسود",
        color: "أسود",
        colorHex: "#111827",
        size: null,
        primaryBarcode: "8903",
        status: "MISSING" as const,
      },
    ];

    expect(findNextUnphotographedVariantId(variants, 902)).toBe(903);

    const onSelectVariant = vi.fn();
    await act(async () => {
      root!.render(
        <StudioVariantColorStrip
          productId={501}
          activeVariantId={902}
          mockVariants={variants}
          onSelectVariant={onSelectVariant}
        />,
      );
    });

    const activeBadge = container!.querySelector('[data-testid="studio-active-variant-badge"]');
    expect(activeBadge?.textContent).toContain("أحمر");
  });

  it("isolates capture draft queues per userId and wipes all queues on logout/401", async () => {
    await saveCaptureDraftQueue(41, {
      productId: 501,
      productName: "قلم جاف",
      variantId: 901,
      barcode: "8901",
      selectedAction: "ADD",
      replaceTargetImageId: null,
      activeQueueIndex: 0,
      items: [
        {
          id: "c1",
          processedDataUrl: "data:image/webp;base64,AAAA",
          originalDataUrl: "data:image/webp;base64,AAAA",
          sizeKB: 42,
          aiEnhancedDataUrl: null,
          aiEnhancedSizeKB: null,
          removebgDataUrl: null,
          removebgSizeKB: null,
          fallbackApplied: false,
          previewMode: "ORIGINAL",
        },
      ],
    });

    expect(await loadCaptureDraftQueue(42)).toBeNull();
    const loaded41 = await loadCaptureDraftQueue(41);
    expect(loaded41?.productName).toBe("قلم جاف");
    expect(loaded41?.items[0]?.previewMode).toBe("ORIGINAL");

    await clearAllCaptureDraftQueues();
    expect(await loadCaptureDraftQueue(41)).toBeNull();
  });
});
