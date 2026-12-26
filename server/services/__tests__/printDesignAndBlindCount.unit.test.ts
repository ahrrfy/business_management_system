import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultPrintDesignConfig } from "@shared/printDesignConfig";

const execFileAsync = promisify(execFile);

const mockExecute = vi.fn();
vi.mock("../../db", () => ({
  getDb: () => ({ execute: mockExecute }),
}));

import {
  getPrintDesignConfig,
  getPrintDesignHistory,
  savePrintDesignConfig,
} from "../printDesignService";
import { getDashboard } from "../treasury/dashboard";
import { getKpiTrends } from "../treasury/kpiTrends";

describe("printDesignService & blind-count redaction", () => {
  const prevEnv = process.env.PRINT_DESIGN_CONFIG_PATH;
  let tmpDir: string | null = null;

  afterEach(() => {
    if (prevEnv === undefined) delete process.env.PRINT_DESIGN_CONFIG_PATH;
    else process.env.PRINT_DESIGN_CONFIG_PATH = prevEnv;
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    tmpDir = null;
    mockExecute.mockReset();
  });

  it("enforces monotonic server version, reloads on external disk mtime change, and blocks >950KB payloads", () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "print-design-test-"));
    const cfgPath = path.join(tmpDir, "print-design-config.json");
    process.env.PRINT_DESIGN_CONFIG_PATH = cfgPath;

    const base = defaultPrintDesignConfig();
    const saved = savePrintDesignConfig(
      { ...base, version: 999_999, activeTemplateName: "قالب الاختبار" },
      "مدير الاختبار",
    );
    expect(saved.version).toBe(2);
    expect(getPrintDesignHistory()[0]?.version).toBe(1);

    // محاكاة تعديل من عامل PM2 آخر على القرص مع تحديث mtime
    const external = { ...saved, version: 3, activeTemplateName: "تحديث عامل آخر" };
    fs.writeFileSync(cfgPath, JSON.stringify(external, null, 2), "utf8");
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(cfgPath, future, future);
    expect(getPrintDesignConfig().activeTemplateName).toBe("تحديث عامل آخر");

    // رفض الحمولة المتضخمة فوق 950 كيلوبايت
    const validPngPrefix = "data:image/png;base64,iVBORw0KGgo" + "A".repeat(250_000);
    const bloated = {
      ...base,
      thermal80: {
        ...base.thermal80,
        floatingElements: Array.from({ length: 5 }, (_, idx) => ({
          id: `f_${idx}`,
          type: "image" as const,
          label: `صورة ${idx}`,
          xPct: 10,
          yPx: 10,
          widthPx: 60,
          heightPx: 60,
          rotation: 0,
          opacity: 100,
          zIndex: 5,
          imageDataUrl: validPngPrefix,
        })),
      },
    };
    expect(() => savePrintDesignConfig(bloated, "مدير")).toThrow(/950/);
  });

  it("excludes OPEN-shift DRAWER cash movements via NOT EXISTS (preserving NULL shiftId expenses/receipts) when hideOpenShiftCash is true", async () => {
    const seenSql: string[] = [];
    mockExecute.mockImplementation(async (q: { queryChunks?: unknown[] }) => {
      const flat = JSON.stringify(q);
      seenSql.push(flat);
      return [[]];
    });

    await getDashboard(
      { branchId: 1 },
      { scopedBranchId: 1, role: "accountant", userId: 7, hideOpenShiftCash: true },
    );
    expect(seenSql.some((s) => s.includes("s_blind") && s.includes("EXISTS"))).toBe(true);
    expect(seenSql.some((s) => s.includes("expenses.shiftId IN"))).toBe(false);

    seenSql.length = 0;
    await getKpiTrends(
      { branchId: 1 },
      { scopedBranchId: 1, role: "accountant", userId: 7, hideOpenShiftCash: true },
    );
    expect(seenSql.some((s) => s.includes("s_blind") && s.includes("EXISTS"))).toBe(true);
    expect(seenSql.some((s) => s.includes("e.shiftId IN"))).toBe(false);
  });

  it("wires variantId direct lookup from Transfers.tsx through catalogRouter.warehouseList and listForWarehouse", () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const transfersSrc = fs.readFileSync(path.join(root, "client/src/pages/Transfers.tsx"), "utf8");
    const routerSrc = fs.readFileSync(path.join(root, "server/routers/catalogRouter.ts"), "utf8");
    const posSrc = fs.readFileSync(path.join(root, "server/services/catalog/pos.ts"), "utf8");

    expect(transfersSrc).toContain("variantId: prefillVariantId ?? undefined");
    expect(routerSrc).toContain("variantId: z.number().int().positive().optional()");
    expect(posSrc).toContain("eq(productVariants.id, opts.variantId)");
  });

  it("loads server-approved print design inside shared Protected boundary in App.tsx (covering standalone /pos without duplication in AppLayout)", () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const appSrc = fs.readFileSync(path.join(root, "client/src/App.tsx"), "utf8");
    const layoutSrc = fs.readFileSync(path.join(root, "client/src/components/AppLayout.tsx"), "utf8");

    expect(appSrc).toContain("trpc.system.getPrintDesign.useQuery");
    expect(appSrc).toContain("setActivePrintDesign(printDesignQuery.data");
    expect(layoutSrc).not.toContain("trpc.system.getPrintDesign.useQuery");
  });

  it("serializes concurrent saves across two OS worker processes without losing versions or history", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "print-design-mp-"));
    const cfgPath = path.join(tmpDir, "print-design-config.json");
    process.env.PRINT_DESIGN_CONFIG_PATH = cfgPath;

    const root = path.resolve(import.meta.dirname, "../../..");
    const tsxBin = path.join(root, "node_modules/.bin/tsx");
    const workerScript = `
      import { defaultPrintDesignConfig } from "./shared/printDesignConfig.ts";
      import { savePrintDesignConfig } from "./server/services/printDesignService.ts";
      const label = process.argv[2];
      const base = defaultPrintDesignConfig();
      const res = savePrintDesignConfig({ ...base, activeTemplateName: label }, label);
      process.stdout.write(JSON.stringify({ version: res.version, name: res.activeTemplateName }));
    `;

    const [w1, w2] = await Promise.all([
      execFileAsync(tsxBin, ["-e", workerScript, "عامل-1"], {
        cwd: root,
        env: { ...process.env, PRINT_DESIGN_CONFIG_PATH: cfgPath },
      }),
      execFileAsync(tsxBin, ["-e", workerScript, "عامل-2"], {
        cwd: root,
        env: { ...process.env, PRINT_DESIGN_CONFIG_PATH: cfgPath },
      }),
    ]);

    const r1 = JSON.parse(w1.stdout.trim()) as { version: number; name: string };
    const r2 = JSON.parse(w2.stdout.trim()) as { version: number; name: string };
    expect([r1.version, r2.version].sort((a, b) => a - b)).toEqual([2, 3]);

    const latest = getPrintDesignConfig();
    expect(latest.version).toBe(3);
    const history = getPrintDesignHistory();
    expect(history.map((h) => h.version)).toEqual([2, 1]);
    expect(fs.existsSync(path.join(tmpDir, "print-design-lock.json"))).toBe(false);
  }, 20_000);
});
