import { readFileSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSessionCookieOptions } from "../../cookies";
import { hasOverfilledPublicSensitiveBatch } from "../publicSensitiveBatch";
import { isPublicStorefrontProcedure } from "../publicStorefrontHost";
import { SseCapacityError, SseManager } from "../../realtime/sseManager";
import {
  buildTestTicket,
  hasDangerousEscPosSequence,
  validatePrinterName,
} from "../../services/printService";
import {
  DOCX_MIME,
  PDF_MIME,
  prepareJobApplicantCv,
} from "../../services/jobApplicantCvService";

type ZipPart = { name: string; bytes: Buffer };

function storedZip(parts: ZipPart[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(part.bytes.length, 18);
    local.writeUInt32LE(part.bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    localParts.push(local, name, part.bytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(part.bytes.length, 20);
    central.writeUInt32LE(part.bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + part.bytes.length;
  }
  const centralBytes = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(parts.length, 8);
  eocd.writeUInt16LE(parts.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, centralBytes, eocd]);
}

function mockReqRes() {
  const req = new EventEmitter() as any;
  req.headers = {};
  const res = new EventEmitter() as any;
  res.writableEnded = false;
  res.destroyed = false;
  res.write = vi.fn(() => true);
  res.end = vi.fn(() => {
    res.writableEnded = true;
  });
  return { req, res };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("EDGE-03 & APP-04 — mixed batch isolation + login rate limiter", () => {
  it("rejects mixing ANY isolated auth/password/kiosk procedure with another procedure", () => {
    for (const proc of [
      "auth.login",
      "auth.twoFactorVerify",
      "auth.resetPasswordWithToken",
      "auth.twoFactorSetupStart",
      "platformAdmin.login",
      "count.auth",
      "kiosk.deviceLogin",
      "kiosk.banner",
      "periodLock.unlock",
      "system.assertPassword",
      "recruitment.submit",
    ]) {
      expect(hasOverfilledPublicSensitiveBatch(`/${proc}`), proc).toBe(false);
      expect(
        hasOverfilledPublicSensitiveBatch(`/${proc},kiosk.publicBranches`),
        `${proc} mixed`,
      ).toBe(true);
      expect(
        hasOverfilledPublicSensitiveBatch(`/auth.me,${proc}`),
        `${proc} mixed reverse`,
      ).toBe(true);
    }
  });

  it("disables skipSuccessfulRequests on auth.login limiter and sets frameguard deny in server/index.ts", () => {
    const src = readFileSync(path.resolve(process.cwd(), "server/index.ts"), "utf8");
    const loginBlockStart = src.indexOf('!req.path.includes("auth.login")');
    const loginBlock = src.slice(loginBlockStart, loginBlockStart + 300);
    expect(loginBlock).toContain("skipSuccessfulRequests: false");
    expect(src).toContain('frameguard: { action: "deny" }');
  });
});

describe("EDGE-04 — public storefront host blocks all staff auth/2FA/session endpoints", () => {
  it("blocks all auth.* procedures on alarabiya.online while allowing barcode.verify", () => {
    for (const removed of [
      "auth.me",
      "auth.login",
      "auth.twoFactorVerify",
      "auth.changePassword",
      "auth.resetPasswordWithToken",
      "auth.twoFactorStatus",
      "auth.twoFactorSetupStart",
      "auth.twoFactorSetupConfirm",
      "auth.twoFactorDisable",
      "auth.twoFactorRegenerateCodes",
      "auth.mySessions",
      "auth.revokeSession",
      "auth.revokeMySessions",
    ]) {
      expect(isPublicStorefrontProcedure(removed), removed).toBe(false);
    }
    expect(isPublicStorefrontProcedure("barcode.verify")).toBe(true);
  });
});

describe("M-05 — production session cookies force Secure", () => {
  it("forces secure=true when NODE_ENV=production even without x-forwarded-proto", () => {
    vi.stubEnv("NODE_ENV", "production");
    const opts = getSessionCookieOptions({ protocol: "http", headers: {} } as any);
    expect(opts.secure).toBe(true);
    expect(opts.httpOnly).toBe(true);
    expect(opts.sameSite).toBe("strict");
  });

  it("keeps dynamic secure=false on plain HTTP in development/test", () => {
    vi.stubEnv("NODE_ENV", "development");
    const opts = getSessionCookieOptions({ protocol: "http", headers: {} } as any);
    expect(opts.secure).toBe(false);
  });
});

describe("EDGE-02 — /order-customization uses unified authenticateExpressRequest", () => {
  it("routes /order-customization through authenticateExpressRequest instead of raw getSessionContext", () => {
    const src = readFileSync(path.resolve(process.cwd(), "server/imageRoute.ts"), "utf8");
    const start = src.indexOf("r.get(/^\\/order-customization\\/.+$/,");
    const end = src.indexOf("r.get(\"/digital-provider/:id\"", start);
    const handler = src.slice(start, end);
    expect(handler).toContain("authenticateExpressRequest(req)");
    expect(handler).not.toContain("getSessionContext(req)");
  });
});

describe("EDGE-09 — SSE per-user FIFO eviction and global cap", () => {
  it("evicts oldest connection per user when exceeding maxPerUser and rejects when global maxTotal is reached", () => {
    const mgr = new SseManager({ maxPerUser: 2, maxTotal: 3 });
    try {
      const c1 = mockReqRes();
      const c2 = mockReqRes();
      const c3 = mockReqRes();
      const c4 = mockReqRes();
      const c5 = mockReqRes();

      mgr.registerClient({ id: "u1_1", userId: 1, role: "cashier", scopedBranchId: 1, req: c1.req, res: c1.res });
      mgr.registerClient({ id: "u1_2", userId: 1, role: "cashier", scopedBranchId: 1, req: c2.req, res: c2.res });
      // 3rd connection for user 1 evicts oldest (u1_1)
      mgr.registerClient({ id: "u1_3", userId: 1, role: "cashier", scopedBranchId: 1, req: c3.req, res: c3.res });
      expect(mgr.activeCount).toBe(2);
      expect(c1.res.end).toHaveBeenCalledTimes(1);
      expect(mgr.getStats().connectionIds).toEqual(["u1_2", "u1_3"]);

      // User 2 takes 3rd global slot
      mgr.registerClient({ id: "u2_1", userId: 2, role: "cashier", scopedBranchId: 1, req: c4.req, res: c4.res });
      expect(mgr.activeCount).toBe(3);
      expect(mgr.canAccept(3)).toBe(false);
      // User 1 still canAccept because it will evict its own oldest
      expect(mgr.canAccept(1)).toBe(true);
      expect(() =>
        mgr.registerClient({ id: "u3_1", userId: 3, role: "cashier", scopedBranchId: 1, req: c5.req, res: c5.res }),
      ).toThrow(SseCapacityError);
    } finally {
      mgr.closeAll();
    }
  });
});

describe("EDGE-10 — CV scanner blocks PDF /ObjStm and DOCX external templates", () => {
  it("rejects PDF with /ObjStm compressed object stream", () => {
    const pdf = Buffer.from("%PDF-1.7\n1 0 obj << /Type /ObjStm /N 1 /First 5 >>\nendobj\n%%EOF", "ascii");
    expect(() =>
      prepareJobApplicantCv({
        fileName: "cv.pdf",
        mimeType: PDF_MIME,
        base64: pdf.toString("base64"),
      }),
    ).toThrow(/عناصر تفاعلية/);
  });

  it("rejects DOCX with external attachedTemplate relationship while allowing safe https hyperlinks", () => {
    const baseParts: ZipPart[] = [
      {
        name: "[Content_Types].xml",
        bytes: Buffer.from(
          '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ),
      },
      { name: "_rels/.rels", bytes: Buffer.from("<Relationships/>") },
      { name: "word/document.xml", bytes: Buffer.from("<document/>") },
    ];
    const evilDocx = storedZip([
      ...baseParts,
      {
        name: "word/_rels/settings.xml.rels",
        bytes: Buffer.from(
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://evil.test/template.dotm" TargetMode="External"/></Relationships>',
        ),
      },
    ]);
    expect(() =>
      prepareJobApplicantCv({
        fileName: "cv.docx",
        mimeType: DOCX_MIME,
        base64: evilDocx.toString("base64"),
      }),
    ).toThrow(/خارجية غير مسموحة/);

    const safeDocx = storedZip([
      ...baseParts,
      {
        name: "word/_rels/document.xml.rels",
        bytes: Buffer.from(
          '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://github.com/candidate" TargetMode="External"/></Relationships>',
        ),
      },
    ]);
    expect(
      prepareJobApplicantCv({
        fileName: "cv.docx",
        mimeType: DOCX_MIME,
        base64: safeDocx.toString("base64"),
      }).mimeType,
    ).toBe(DOCX_MIME);
  });
});

describe("EDGE-12 — printService name regex & ESC/POS NV-RAM guard + Instagram header auth", () => {
  it("tightens printer name validation against $, /, #, and ..", () => {
    expect(validatePrinterName("EPSON TM-T(203dpi) Receipt6")).toBe(true);
    expect(validatePrinterName("HPRT LPQ58,1")).toBe(true);
    expect(validatePrinterName("POS$1")).toBe(false);
    expect(validatePrinterName("POS/../../etc")).toBe(false);
    expect(validatePrinterName("POS..bad")).toBe(false);
    expect(validatePrinterName("POS#1")).toBe(false);
  });

  it("blocks dangerous ESC/POS NV-RAM sequences while allowing test ticket and GS v 0 raster payloads", () => {
    expect(hasDangerousEscPosSequence(buildTestTicket())).toBe(false);
    // GS v 0 raster carrying bytes 0x1c 0x71 0x1d 0x28 0x45 inside pixel payload must NOT false-positive
    const rasterPayload = Buffer.from([
      0x1b, 0x40,
      0x1d, 0x76, 0x30, 0x00, 0x05, 0x00, 0x01, 0x00,
      0x1c, 0x71, 0x1d, 0x28, 0x45,
      0x1d, 0x56, 0x42, 0x00,
    ]);
    expect(hasDangerousEscPosSequence(rasterPayload)).toBe(false);

    // Direct NV-RAM commands outside raster must be rejected
    expect(hasDangerousEscPosSequence(Buffer.from([0x1b, 0x40, 0x1c, 0x71, 0x01]))).toBe(true);
    expect(hasDangerousEscPosSequence(Buffer.from([0x1b, 0x40, 0x1d, 0x28, 0x45, 0x03, 0x00]))).toBe(true);
    expect(hasDangerousEscPosSequence(Buffer.from([0x1b, 0x40, 0x1d, 0x28, 0x43, 0x03, 0x00]))).toBe(true);
    expect(hasDangerousEscPosSequence(Buffer.from([0x1b, 0x40, 0x1d, 0x28, 0x4c, 0x04, 0x00, 0x30, 67]))).toBe(true);
  });

  it("passes Instagram accessToken via Authorization Bearer header instead of query string", () => {
    const src = readFileSync(
      path.resolve(process.cwd(), "server/services/integrationService.ts"),
      "utf8",
    );
    const fnStart = src.indexOf("async function verifyInstagramConnection");
    const fnBody = src.slice(fnStart, fnStart + 600);
    expect(fnBody).not.toContain("access_token=");
    expect(fnBody).toContain("Authorization: `Bearer ${accessToken}`");
  });
});
