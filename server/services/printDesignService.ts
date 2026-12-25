import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { appErrorMessage } from "@shared/errors";
import {
  PRINT_BLOCK_KINDS,
  defaultPrintDesignConfig,
  enforcePrintDesignLocks,
  resolvePrintDesignConfig,
  type PrintDesignConfig,
  type PrintDesignVersionEntry,
} from "@shared/printDesignConfig";

const dividerZod = z.enum(["none", "solid", "dashed", "double"]);
const fontWeightZod = z.enum(["normal", "medium", "bold", "extrabold"]);
const bgTintZod = z.enum(["none", "subtle", "accent"]);
const conditionZod = z.object({
  type: z.enum(["always", "has_discount", "has_customer", "has_delivery", "is_credit", "total_gte"]),
  threshold: z.number().min(0).optional(),
});

const floatingElementZod = z.object({
  id: z.string().min(1).max(48),
  type: z.enum(["text", "image", "stamp", "qr", "barcode", "box", "line", "badge"]),
  label: z.string().min(1).max(60),
  xPct: z.number().min(0).max(95),
  yPx: z.number().min(0).max(1400),
  widthPx: z.number().min(24).max(600),
  heightPx: z.number().min(20).max(400),
  rotation: z.number().min(-180).max(180),
  opacity: z.number().min(5).max(100),
  zIndex: z.number().min(0).max(30),
  locked: z.boolean().optional(),
  text: z.string().max(300).optional(),
  imageDataUrl: z.string().max(280_000).optional(),
  qrValue: z.string().max(220).optional(),
  fontSize: z.number().min(8).max(42).optional(),
  fontWeight: fontWeightZod.optional(),
  color: z.string().max(24).optional(),
  bgColor: z.string().max(24).optional(),
  borderColor: z.string().max(24).optional(),
  borderWidth: z.number().min(0).max(4).optional(),
  borderRadius: z.number().min(0).max(99).optional(),
});

const blockZod = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(PRINT_BLOCK_KINDS),
  label: z.string().min(1).max(80),
  visible: z.boolean(),
  align: z.enum(["right", "center", "left"]),
  title: z.string().max(120).optional(),
  text: z.string().max(800).optional(),
  rows: z.array(z.object({ label: z.string().max(60), value: z.string().max(140) })).max(12).optional(),
  fontSize: z.number().min(8).max(34).optional(),
  fontWeight: fontWeightZod.optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  textColor: z.string().max(24).optional(),
  bgColor: z.string().max(24).optional(),
  borderColor: z.string().max(24).optional(),
  borderWidth: z.number().min(0).max(4).optional(),
  paddingTop: z.number().min(0).max(28).optional(),
  paddingBottom: z.number().min(0).max(28).optional(),
  paddingX: z.number().min(0).max(28).optional(),
  marginTop: z.number().min(0).max(28).optional(),
  marginBottom: z.number().min(0).max(28).optional(),
  dividerTop: dividerZod.optional(),
  dividerBottom: dividerZod.optional(),
  bgTint: bgTintZod.optional(),
  borderRadius: z.number().min(0).max(24).optional(),
  condition: conditionZod.optional(),
});

const metaLabelsZod = z.object({
  invoiceNo: z.string().max(30),
  date: z.string().max(30),
  cashier: z.string().max(30),
  shift: z.string().max(30),
  customer: z.string().max(30),
  phone: z.string().max(30),
  address: z.string().max(30),
}).optional();

const tableColLabelsZod = z.object({
  index: z.string().max(12),
  name: z.string().max(24),
  unit: z.string().max(20),
  qty: z.string().max(20),
  price: z.string().max(20),
  barcode: z.string().max(20),
  total: z.string().max(20),
}).optional();

const tableColWidthsZod = z.object({
  name: z.number().min(20).max(65),
  unit: z.number().min(8).max(25),
  qty: z.number().min(7).max(22),
  price: z.number().min(10).max(30),
  total: z.number().min(12).max(32),
}).optional();

const surfaceZod = z.object({
  paperWidthMm: z.number().min(58).max(210).default(80),
  fontFamily: z.enum(["cairo", "ibm", "system", "mono"]).optional(),
  marginTopMm: z.number().min(0).max(25).default(4),
  marginBottomMm: z.number().min(0).max(25).default(6),
  marginSideMm: z.number().min(0).max(25).default(3),
  lineHeight: z.number().min(1.15).max(1.85).default(1.38),
  borderStyle: dividerZod.default("solid"),
  borderWidthPx: z.number().min(0.5).max(3).optional(),
  showPageFrame: z.boolean().optional(),
  autoStatusWatermark: z.boolean().optional(),
  watermarkEnabled: z.boolean().optional(),
  watermarkText: z.string().max(80).optional(),
  watermarkOpacity: z.number().min(3).max(25).optional(),
  primaryTitle: z.string().trim().min(1).max(120),
  primaryTitleSize: z.number().min(16).max(36),
  showLegalCompany: z.boolean(),
  legalCompanyText: z.string().max(120).optional(),
  legalCompanySize: z.number().min(9).max(22),
  showSubtitle: z.boolean(),
  subtitleText: z.string().max(140).optional(),
  showLogo: z.boolean(),
  logoSize: z.number().min(28).max(120),
  logoPosition: z.enum(["right", "center", "top", "left"]),
  logoGapPx: z.number().min(2).max(28).optional(),
  showBarcode: z.boolean(),
  barcodeHeightPx: z.number().min(16).max(60).optional(),
  showBarcodeText: z.boolean().optional(),
  metaColumns: z.union([z.literal(1), z.literal(2)]).optional(),
  metaFontSize: z.number().min(8.5).max(15).optional(),
  showCashier: z.boolean(),
  showShift: z.boolean(),
  showCustomerPhone: z.boolean(),
  showCustomerAddress: z.boolean(),
  metaLabels: metaLabelsZod,
  showIndexCol: z.boolean().optional(),
  showUnitCol: z.boolean(),
  showPriceCol: z.boolean().optional(),
  showBarcodeCol: z.boolean(),
  showItemsSummaryRow: z.boolean().optional(),
  tableHeaderBg: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  tableHeaderText: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  tableZebra: z.boolean().optional(),
  tableHeaderFontSize: z.number().min(9).max(15).optional(),
  tableBodyFontSize: z.number().min(9).max(15).optional(),
  tableColLabels: tableColLabelsZod,
  tableColWidths: tableColWidthsZod,
  tableColOrder: z.array(z.enum(["index", "name", "barcode", "unit", "qty", "price", "total"])).max(7).optional(),
  showSubtotalRow: z.boolean().optional(),
  showDiscountRow: z.boolean().optional(),
  showPaymentMethodRow: z.boolean().optional(),
  showPaidRow: z.boolean().optional(),
  showTafqeet: z.boolean(),
  totalsGrandFontSize: z.number().min(13).max(26).optional(),
  totalsBoxStyle: z.enum(["filled", "outlined", "minimal"]).optional(),
  qrSizeMm: z.number().min(12).max(36).optional(),
  qrCaption: z.string().max(140).optional(),
  signatureLabels: z.array(z.string().max(40)).max(3).optional(),
  showStampSlot: z.boolean().optional(),
  showPhones: z.boolean(),
  customPhonesText: z.string().max(120).optional(),
  showAddress: z.boolean(),
  customAddressText: z.string().max(160).optional(),
  showSocialHandle: z.boolean(),
  socialHandle: z.string().max(120),
  footerNote: z.string().max(320),
  returnPolicyText: z.string().max(320),
  footerFontSize: z.number().min(8).max(14).optional(),
  density: z.enum(["compact", "normal", "relaxed"]),
  accentHex: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  customCss: z.string().max(4000).optional(),
  floatingElements: z.array(floatingElementZod).max(20).optional(),
  blocks: z.array(blockZod).min(3).max(24),
});

export const printDesignConfigZod = z.object({
  version: z.number().int().min(1).default(1),
  updatedAt: z.string().optional(),
  activeTemplateName: z.string().max(60).optional(),
  thermal80: surfaceZod,
  a4: surfaceZod,
  workOrder80: surfaceZod.optional(),
  purchaseA4: surfaceZod.optional(),
  barcodeLabel: surfaceZod.optional(),
  voucherA4: surfaceZod.optional(),
  statementA4: surfaceZod.optional(),
  shiftClose80: surfaceZod.optional(),
  savedTemplates: z.array(z.object({
    id: z.string().max(48),
    name: z.string().max(60),
    savedAt: z.string(),
    thermal80: surfaceZod,
    a4: surfaceZod,
    workOrder80: surfaceZod.optional(),
    purchaseA4: surfaceZod.optional(),
    barcodeLabel: surfaceZod.optional(),
    voucherA4: surfaceZod.optional(),
    statementA4: surfaceZod.optional(),
    shiftClose80: surfaceZod.optional(),
  })).max(12).optional(),
});

const MAX_PRINT_DESIGN_JSON_BYTES = 950_000;

function resolveConfigFilePath(): string {
  const explicit = process.env.PRINT_DESIGN_CONFIG_PATH?.trim();
  if (explicit) return explicit;
  return path.resolve(process.cwd(), "data", "print-design-config.json");
}

function resolveHistoryFilePath(): string {
  const fp = resolveConfigFilePath();
  return path.join(path.dirname(fp), "print-design-history.json");
}

function resolveLockFilePath(): string {
  const fp = resolveConfigFilePath();
  return path.join(path.dirname(fp), "print-design-lock.json");
}

const LOCK_WAIT_STEP_MS = 12;
const LOCK_MAX_WAIT_MS = 4_000;
const LOCK_STALE_MS = 10_000;
const lockSleepBuf = new Int32Array(new SharedArrayBuffer(4));
let localLockDepth = 0;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function tryBreakStaleLock(lockPath: string): void {
  try {
    const st = fs.statSync(lockPath);
    let holderAlive = true;
    try {
      const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: number };
      if (typeof raw?.pid === "number") {
        holderAlive = isProcessAlive(raw.pid);
      }
    } catch {
      // قد يكون الملف قيد الكتابة اللحظية؛ نعتمد عمر القفل في تلك الحالة
    }
    if (!holderAlive || Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    /* انتهى القفل أو حُذف من العامل الآخر */
  }
}

function withPrintDesignFileLock<T>(fn: () => T): T {
  if (localLockDepth > 0) {
    return fn();
  }
  const lockPath = resolveLockFilePath();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${crypto.randomUUID()}`;
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;
  let acquired = false;

  while (Date.now() <= deadline) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ token, pid: process.pid, ts: Date.now() }),
          "utf8",
        );
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
        throw err;
      }
      tryBreakStaleLock(lockPath);
      Atomics.wait(lockSleepBuf, 0, 0, LOCK_WAIT_STEP_MS);
    }
  }

  if (!acquired) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر حفظ تصميم الطباعة حالياً بسبب عملية حفظ متزامنة",
        why: "عامل خادم آخر يُحدّث سجل إصدارات التصميم في اللحظة نفسها",
        doThis: "أعد الضغط على حفظ بعد ثانية واحدة",
      }),
    });
  }

  localLockDepth += 1;
  // إبطال الكاش المحلي فور حيازة القفل لقراءة أحدث إصدار وسجل من القرص عبر عمّال PM2
  cachedConfig = null;
  cachedConfigStamp = "";
  cachedHistory = null;
  cachedHistoryStamp = "";
  try {
    return fn();
  } finally {
    localLockDepth -= 1;
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token?: string };
      if (cur?.token === token) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      /* ignore */
    }
  }
}

function statStamp(st: fs.Stats): string {
  return `${st.ino}:${st.size}:${st.mtimeMs}`;
}

function writeAtomicJson(fp: string, payload: unknown): string {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const content = JSON.stringify(payload, null, 2);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, "w", 0o640);
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, fp);
    return statStamp(fs.statSync(fp));
  } catch (err) {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

let cachedConfig: PrintDesignConfig | null = null;
let cachedConfigStamp = "";
let cachedHistory: PrintDesignVersionEntry[] | null = null;
let cachedHistoryStamp = "";

export function getPrintDesignConfig(): PrintDesignConfig {
  const fp = resolveConfigFilePath();
  try {
    if (fs.existsSync(fp)) {
      const stamp = statStamp(fs.statSync(fp));
      if (cachedConfig && cachedConfigStamp === stamp) return cachedConfig;
      const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
      cachedConfig = resolvePrintDesignConfig(raw);
      cachedConfigStamp = stamp;
      return cachedConfig;
    }
  } catch {
    // سقوط آمن للتصميم الافتراضي
  }
  if (cachedConfig && cachedConfigStamp === "DEFAULT") return cachedConfig;
  cachedConfig = defaultPrintDesignConfig();
  cachedConfigStamp = "DEFAULT";
  return cachedConfig;
}

export function getPrintDesignHistory(): PrintDesignVersionEntry[] {
  const hp = resolveHistoryFilePath();
  try {
    if (fs.existsSync(hp)) {
      const stamp = statStamp(fs.statSync(hp));
      if (cachedHistory && cachedHistoryStamp === stamp) return cachedHistory;
      const raw = JSON.parse(fs.readFileSync(hp, "utf8"));
      if (Array.isArray(raw)) {
        cachedHistory = raw
          .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
          .slice(0, 10)
          .map((e) => ({
            version: typeof e.version === "number" ? e.version : 1,
            savedAt: typeof e.savedAt === "string" ? e.savedAt : new Date().toISOString(),
            savedBy: typeof e.savedBy === "string" ? e.savedBy : "مدير النظام",
            templateName: typeof e.templateName === "string" ? e.templateName : "قياسي مكتبة العربية",
            snapshot: resolvePrintDesignConfig(e.snapshot),
          }));
        cachedHistoryStamp = stamp;
        return cachedHistory;
      }
    }
  } catch {
    // تجاهل تلف سجل الإصدارات
  }
  if (cachedHistory && cachedHistoryStamp === "EMPTY") return cachedHistory;
  cachedHistory = [];
  cachedHistoryStamp = "EMPTY";
  return cachedHistory;
}

function appendHistoryEntry(prev: PrintDesignConfig, savedBy: string): void {
  const current = getPrintDesignHistory();
  const entry: PrintDesignVersionEntry = {
    version: prev.version ?? 1,
    savedAt: prev.updatedAt ?? new Date().toISOString(),
    savedBy: savedBy.trim() || "مدير النظام",
    templateName: prev.activeTemplateName || "قياسي مكتبة العربية",
    snapshot: prev,
  };
  const nextHistory = [entry, ...current.filter((e) => e.version !== entry.version)].slice(0, 10);
  cachedHistoryStamp = writeAtomicJson(resolveHistoryFilePath(), nextHistory);
  cachedHistory = nextHistory;
}

export function savePrintDesignConfig(input: unknown, savedBy = "مدير النظام"): PrintDesignConfig {
  const parsed = printDesignConfigZod.parse(input);
  const sanitized = resolvePrintDesignConfig(parsed);
  return withPrintDesignFileLock(() => {
    const prev = getPrintDesignConfig();
    const next: PrintDesignConfig = enforcePrintDesignLocks({
      ...sanitized,
      version: (prev.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    });
    if (Buffer.byteLength(JSON.stringify(next), "utf8") > MAX_PRINT_DESIGN_JSON_BYTES) {
      throw new TRPCError({
        code: "PAYLOAD_TOO_LARGE",
        message: appErrorMessage({
          what: "حجم تصميم الطباعة يتجاوز الحد المسموح (950 كيلوبايت)",
          why: "مجموع الصور المضمّنة والقوالب المحفوظة في التصميم أكبر من السعة القصوى",
          doThis: "قلّل حجم صور الأختام أو احذف القوالب المحفوظة غير المستخدمة ثم أعد الحفظ",
        }),
      });
    }
    cachedConfigStamp = writeAtomicJson(resolveConfigFilePath(), next);
    cachedConfig = next;
    appendHistoryEntry(prev, savedBy);
    return next;
  });
}

export function rollbackPrintDesignConfig(targetVersion: number, savedBy = "مدير النظام"): PrintDesignConfig | null {
  return withPrintDesignFileLock(() => {
    const history = getPrintDesignHistory();
    const hit = history.find((e) => e.version === targetVersion);
    if (!hit) return null;
    return savePrintDesignConfig(hit.snapshot, savedBy);
  });
}
