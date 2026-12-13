import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUserFromRequest: vi.fn(),
  normalizeOwnerAuthority: vi.fn(),
  resolveCustomRole: vi.fn(),
  createContext: vi.fn(),
  operationDecision: vi.fn(),
  hasOperationPolicy: vi.fn(),
  operationRecordScope: vi.fn(),
  routeOperationAuthority: vi.fn(),
  hasModuleAccess: vi.fn(),
  twoFactorEnrollmentRequired: vi.fn(),
  getStudioImageExportSummary: vi.fn(),
  streamStudioImageExport: vi.fn(),
}));

vi.mock("../../auth/session", () => ({
  getUserFromRequest: mocks.getUserFromRequest,
}));
vi.mock("../../context", () => ({
  createContext: mocks.createContext,
  normalizeOwnerAuthority: mocks.normalizeOwnerAuthority,
  resolveCustomRole: mocks.resolveCustomRole,
}));
vi.mock("@shared/operationPermissions", () => ({
  operationDecision: mocks.operationDecision,
  hasOperationPolicy: mocks.hasOperationPolicy,
  operationRecordScope: mocks.operationRecordScope,
}));
vi.mock("../../services/authorization/operationAuthority", () => ({
  routeOperationAuthority: mocks.routeOperationAuthority,
}));
vi.mock("../../../shared/permissions", () => ({
  hasModuleAccess: mocks.hasModuleAccess,
}));
vi.mock("../../trpc", () => ({
  twoFactorEnrollmentRequired: mocks.twoFactorEnrollmentRequired,
}));
vi.mock("../../logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("../../services/productStudioImageExport", () => ({
  getStudioImageExportSummary: mocks.getStudioImageExportSummary,
  streamStudioImageExport: mocks.streamStudioImageExport,
}));

import { studioExportRouter } from "../studioExportRouter";

async function withStudioExportServer(run: (baseUrl: string) => Promise<void>) {
  const app = express();
  app.use("/api/studio", studioExportRouter());
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

describe("studio image export route", () => {
  beforeEach(() => {
    mocks.getUserFromRequest.mockResolvedValue({
      id: 7,
      branchId: 1,
      role: "manager",
      isOwner: false,
      permissionsOverride: null,
    });
    mocks.resolveCustomRole.mockResolvedValue(undefined);
    mocks.hasOperationPolicy.mockReturnValue(false);
    mocks.operationDecision.mockReturnValue({ allowed: true });
    mocks.operationRecordScope.mockReturnValue("OWN");
    mocks.routeOperationAuthority.mockReturnValue(undefined);
    mocks.createContext.mockImplementation(async ({ req }) => {
      const user = await mocks.getUserFromRequest(req);
      if (user?.isOwner) mocks.normalizeOwnerAuthority(user);
      else if (user) await mocks.resolveCustomRole(user);
      return { user };
    });
    mocks.hasModuleAccess.mockReturnValue(true);
    mocks.twoFactorEnrollmentRequired.mockReturnValue(false);
    mocks.getStudioImageExportSummary.mockResolvedValue({
      totalImages: 5120,
      distinctProducts: 4050,
      effectiveRecordScope: "BRANCH",
    });
    mocks.streamStudioImageExport.mockImplementation(
      async (_actor, _scope, res) => {
        res.status(200).type("application/zip").end("zip");
      },
    );
  });

  afterEach(() => vi.clearAllMocks());

  it("يرفض الاستعلام المسبق بلا جلسة ولا يبدأ بناء الأرشيف", async () => {
    mocks.getUserFromRequest.mockResolvedValueOnce(null);
    await withStudioExportServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=ALL&preflight=1`,
      );
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({
        error: "مصادقةٌ مطلوبة",
      });
    });
    expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();
  });

  it("يعتمد الدور المخصّص المحلول ويرفض غير المدير", async () => {
    mocks.resolveCustomRole.mockImplementationOnce(async (user) => {
      user.role = "cashier";
    });
    await withStudioExportServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=ALL&preflight=1`,
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "التصدير للمدير فقط",
      });
    });
    expect(mocks.resolveCustomRole).toHaveBeenCalledOnce();
    expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();
  });

  it("يرفض المدير حين لا يملك صلاحية وحدة الاستوديو", async () => {
    mocks.hasModuleAccess.mockReturnValueOnce(false);
    await withStudioExportServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=ALL&preflight=1`,
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "لا صلاحيةَ للاستوديو",
      });
    });
    expect(mocks.hasModuleAccess).toHaveBeenCalledOnce();
    expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();
  });

  it("يرفض التصدير حين تفرض السياسة تفعيل المصادقة الثنائية", async () => {
    mocks.twoFactorEnrollmentRequired.mockReturnValueOnce(true);
    await withStudioExportServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=ALL&preflight=1`,
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error:
          "يلزم تفعيل المصادقة الثنائية (2FA) للمتابعة — سياسة إلزامية للمدير/المشرف.",
      });
    });
    expect(mocks.twoFactorEnrollmentRequired).toHaveBeenCalledOnce();
    expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();
  });

  it("يفحص الجلسة والنطاق بخفة ثم يترك التنزيل الحقيقي لمسار البث", async () => {
    await withStudioExportServer(async (baseUrl) => {
      const preflight = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=PRODUCTS&productIds=1,2&preflight=1`,
      );
      expect(preflight.status).toBe(200);
      await expect(preflight.json()).resolves.toEqual({ ok: true });
      expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();

      const download = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=PRODUCTS&productIds=1,2`,
      );
      expect(download.status).toBe(200);
      await expect(download.text()).resolves.toBe("zip");
    });
    expect(mocks.streamStudioImageExport).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7, branchId: 1, role: "manager" }),
      { kind: "PRODUCTS", productIds: [1, 2] },
      expect.anything(),
    );
  });

  it("يرفض نطاقاً غير صالح قبل بناء الأرشيف", async () => {
    await withStudioExportServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=PRODUCTS&productIds=`,
      );
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "productIds (CSV) مطلوبة لنطاق PRODUCTS",
      });
    });
    expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();
  });

  it("تستخدم الواجهة preflight مع الكوكي ثم تنزيل المتصفح الأصيل بلا Blob", async () => {
    const source = await readFile(
      "client/src/components/product-studio/StudioImageExportPanel.tsx",
      "utf8",
    );
    expect(source).toContain('fetch(preflightUrl, { credentials: "include" })');
    expect(source).toContain("window.location.assign(downloadUrl)");
    expect(source).not.toContain("await check.blob(");
    expect(source).not.toContain("new Blob(");
  });

  it("يسمح بالتصدير المفوض مستقلاً لموظف ويصل نطاق ملكيته إلى البث", async () => {
    mocks.getUserFromRequest.mockResolvedValue({ id: 14, role: "cashier", branchId: 2 });
    mocks.hasOperationPolicy.mockReturnValue(true);
    const proof = { userId: 14, path: "productStudio.authorizeExport" };
    mocks.routeOperationAuthority.mockReturnValue(proof);
    await withStudioExportServer(async baseUrl => {
      const response = await fetch(`${baseUrl}/api/studio/export.zip?scope=ALL`);
      expect(response.status).toBe(200);
    });
    expect(mocks.operationDecision).toHaveBeenCalledWith(expect.objectContaining({ id: 14 }), "productStudio.authorizeExport");
    expect(mocks.hasModuleAccess).not.toHaveBeenCalled();
    expect(mocks.streamStudioImageExport).toHaveBeenCalledWith(expect.objectContaining({
      userId: 14, role: "cashier", branchId: 2, scopedOwnerId: 14, operationAuthority: proof,
    }), { kind: "ALL" }, expect.anything());
  });

  it("يرفض المدير عند إيقاف تفويض التصدير الفعلي حتى لو بقيت الوحدة مفتوحة", async () => {
    mocks.hasOperationPolicy.mockReturnValue(true);
    mocks.operationDecision.mockReturnValue({ allowed: false });
    await withStudioExportServer(async baseUrl => {
      const response = await fetch(`${baseUrl}/api/studio/export.zip?scope=ALL&preflight=1`);
      expect(response.status).toBe(403);
    });
    expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();
  });

  it("يبقي الفرع إلزامياً للمستخدم المفوض ولا يبث بيانات من فرع مجهول", async () => {
    mocks.getUserFromRequest.mockResolvedValue({ id: 14, role: "cashier", branchId: null });
    mocks.hasOperationPolicy.mockReturnValue(true);
    await withStudioExportServer(async baseUrl => {
      const response = await fetch(`${baseUrl}/api/studio/export.zip?scope=ALL&preflight=1`);
      expect(response.status).toBe(403);
    });
    expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();
  });

  it("يعيد ملخص العدد الكامل للكتالوج ونطاق الصلاحية عند طلب preflight=1&summary=1 دون بدء البث", async () => {
    await withStudioExportServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=ALL&onlyPrimary=1&preflight=1&summary=1`,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        ok: true,
        summary: {
          totalImages: 5120,
          distinctProducts: 4050,
          effectiveRecordScope: "BRANCH",
        },
      });
    });
    expect(mocks.getStudioImageExportSummary).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7, branchId: 1, role: "manager" }),
      { kind: "ALL", onlyPrimary: true },
    );
    expect(mocks.streamStudioImageExport).not.toHaveBeenCalled();
  });

  it("يمرر خيار الصورة الرئيسية فقط لكل منتج (onlyPrimary=1) إلى بث الأرشيف الكامل", async () => {
    await withStudioExportServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/studio/export.zip?scope=ALL&onlyPrimary=1`,
      );
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("zip");
    });
    expect(mocks.streamStudioImageExport).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 7, branchId: 1, role: "manager" }),
      { kind: "ALL", onlyPrimary: true },
      expect.anything(),
    );
  });
});
