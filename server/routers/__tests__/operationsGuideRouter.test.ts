import { describe, expect, it, vi } from "vitest";

vi.mock("../../db", () => ({
  getDb: vi.fn().mockResolvedValue(null),
}));

vi.mock("../../services/auditService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/auditService")>();
  return {
    ...actual,
    logAudit: vi.fn().mockResolvedValue(undefined),
  };
});

import { operationsGuideRouter } from "../operationsGuideRouter";

function makeCaller(user: {
  id: number;
  role: string;
  isOwner?: boolean;
  branchId?: number | null;
}) {
  return operationsGuideRouter.createCaller({
    user: {
      id: user.id,
      openId: `u-${user.id}`,
      name: `User ${user.id}`,
      role: user.role,
      isOwner: user.isOwner ?? false,
      branchId: user.branchId ?? 1,
      isActive: true,
    } as never,
    req: { headers: {} } as never,
    res: {} as never,
    nativeClientId: null,
  } as never);
}

describe("operationsGuideRouter RBAC & zero-leakage isolation", () => {
  it("hides hb7-owner-confidential from non-owner staff and blocks direct get/acknowledge", async () => {
    const courierCaller = makeCaller({ id: 22, role: "courier", isOwner: false });
    const catalog = await courierCaller.catalog();

    expect(catalog.items.some((g) => g.id === "hb7-owner-confidential")).toBe(false);
    expect(catalog.items.some((g) => g.id === "hb5-print-delivery")).toBe(true);
    expect(catalog.items.some((g) => g.id === "hb2-purchases")).toBe(false);

    await expect(
      courierCaller.get({ guideId: "hb7-owner-confidential" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      courierCaller.get({ guideId: "hb2-purchases" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      courierCaller.acknowledge({ guideId: "hb7-owner-confidential" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("never exposes executiveAnswerKeys on operational handbooks", async () => {
    const warehouseCaller = makeCaller({ id: 15, role: "warehouse", isOwner: false });
    const detail = await warehouseCaller.get({ guideId: "hb1-inventory" });

    expect(detail.confidential).toBe(false);
    expect(detail.executiveAnswerKeys).toBeUndefined();
    expect(detail.lifecycleNodes.length).toBeGreaterThanOrEqual(5);
    expect(detail.screenBlueprint.pins.length).toBe(5);
    expect(detail.practiceQuiz.length).toBeGreaterThanOrEqual(4);
  });

  it("allows owner/admin to access hb7-owner-confidential with answer keys and isolated diagrams", async () => {
    const ownerCaller = makeCaller({ id: 1, role: "admin", isOwner: true });
    const catalog = await ownerCaller.catalog();
    expect(catalog.items.length).toBe(7);
    expect(catalog.items.some((g) => g.id === "hb7-owner-confidential")).toBe(true);

    const secret = await ownerCaller.get({ guideId: "hb7-owner-confidential" });
    expect(secret.confidential).toBe(true);
    expect(secret.executiveAnswerKeys?.length).toBe(6);
    const totalAnswers = (secret.executiveAnswerKeys ?? []).reduce(
      (sum, grp) => sum + grp.items.length,
      0,
    );
    expect(totalAnswers).toBe(30);
    expect(secret.diagrams.every((d) => d.src.startsWith("data:image/jpeg;base64,"))).toBe(true);
  });

  it("records audited acknowledgment for an authorized guide", async () => {
    const cashierCaller = makeCaller({ id: 18, role: "cashier", isOwner: false });
    const res = await cashierCaller.acknowledge({
      guideId: "hb4-sales-crm",
      practiceScore: 100,
      exploredNodesCount: 5,
      exploredPinsCount: 5,
    });
    expect(res.ok).toBe(true);
    expect(res.guideId).toBe("hb4-sales-crm");
    expect(res.version).toBe("v2.0");
  });
});
