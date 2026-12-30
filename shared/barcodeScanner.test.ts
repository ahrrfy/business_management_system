import { describe, it, expect } from "vitest";
import {
  canonicalizeTrackingRef,
  matchTrackingCandidates,
  normalizeArabicKeyboardToAscii,
  normalizeBarcodeScannerInput,
  normalizeKnownSystemBarcode,
  looksLikeSystemBarcode,
  KNOWN_SYSTEM_PREFIXES,
  trackingCoreKey,
  trackingRefsEquivalent,
  unwrapBarcodeScanEnvelope,
} from "./barcodeScanner";

describe("barcodeScanner", () => {
  it("keeps standard ASCII barcodes unchanged", () => {
    expect(normalizeKnownSystemBarcode("ORD-2026-0001")).toBe("ORD-2026-0001");
    expect(normalizeKnownSystemBarcode("CN-2026-0042")).toBe("CN-2026-0042");
    expect(normalizeKnownSystemBarcode("INV-2026-0105")).toBe("INV-2026-0105");
    expect(normalizeKnownSystemBarcode("WO-2026-0089")).toBe("WO-2026-0089");
    expect(normalizeKnownSystemBarcode("RES-2026-0005")).toBe("RES-2026-0005");
    expect(normalizeKnownSystemBarcode("PO-2026-0012")).toBe("PO-2026-0012");
  });

  it("trims whitespace and directional marks", () => {
    expect(normalizeKnownSystemBarcode("  \tORD-2026-0001\n ")).toBe("ORD-2026-0001");
    expect(normalizeKnownSystemBarcode("\u200FCN-2026-0042\u2066")).toBe("CN-2026-0042");
  });

  it("normalizes Arabic-Indic digits to Latin", () => {
    expect(normalizeKnownSystemBarcode("ORD-٢٠٢٦-٠٠٠١")).toBe("ORD-2026-0001");
    expect(normalizeKnownSystemBarcode("CN-٢٠٢٦-٠٠٤٢")).toBe("CN-2026-0042");
    expect(normalizeKnownSystemBarcode("INV-٢٠٢٦-٠١٠٥")).toBe("INV-2026-0105");
  });

  it("translates Arabic 101 keyboard barcode scanner input", () => {
    expect(normalizeKnownSystemBarcode("خقي-2026-0001")).toBe("ORD-2026-0001");
    expect(normalizeKnownSystemBarcode("ؤى-2026-0042")).toBe("CN-2026-0042");
    expect(normalizeKnownSystemBarcode("صخ-2026-0089")).toBe("WO-2026-0089");
    expect(normalizeKnownSystemBarcode("÷آ{-2026-0105")).toBe("INV-2026-0105");
  });

  it("detects system barcode prefixes correctly", () => {
    expect(looksLikeSystemBarcode("ORD-2026-0001")).toBe(true);
    expect(looksLikeSystemBarcode("CN-1234")).toBe(true);
    expect(looksLikeSystemBarcode("INV-5678")).toBe(true);
    expect(looksLikeSystemBarcode("WO-9999")).toBe(true);
    expect(looksLikeSystemBarcode("1234567890")).toBe(false);
    expect(looksLikeSystemBarcode("UNKNOWN-123")).toBe(false);
  });

  it("strips ISO/IEC 15424 AIM symbology identifiers (]E0, ]C1, etc.)", () => {
    expect(normalizeKnownSystemBarcode("]E06281001234567")).toBe("6281001234567");
    expect(normalizeKnownSystemBarcode("]C1INV-2026-0105")).toBe("INV-2026-0105");
    expect(normalizeKnownSystemBarcode("]e01234567890123")).toBe("1234567890123");
    expect(normalizeKnownSystemBarcode("]A0ORD-2026-0001")).toBe("ORD-2026-0001");
  });

  it("normalizes FC/AC/TRK/SHP, shifted Arabic ASCII prefixes ([}-12 -> FC-12), space-separated prefixes, and physicalBurst waybills", () => {
    expect(normalizeKnownSystemBarcode("[}-12")).toBe("FC-12");
    expect(normalizeKnownSystemBarcode("ِ}-55")).toBe("AC-55");
    expect(normalizeKnownSystemBarcode("inv 10023")).toBe("INV-10023");
    expect(normalizeKnownSystemBarcode("cn 2026-0042")).toBe("CN-2026-0042");
    expect(normalizeKnownSystemBarcode("شقف-9988", { physicalBurst: true })).toBe("art-9988");
    expect(normalizeKnownSystemBarcode("محمد أحمد")).toBe("محمد أحمد");
  });

  it("includes all known system prefixes", () => {
    for (const p of ["ORD", "CN", "INV", "WO", "RES", "PO", "QUO", "FR", "AE", "CHG", "FC", "AC", "TRK", "SHP"]) {
      expect(KNOWN_SYSTEM_PREFIXES).toContain(p);
    }
  });

  it("does not corrupt /, ., or , when input contains Eastern Arabic or Persian digits without Arabic layout letters", () => {
    expect(normalizeBarcodeScannerInput("٢٠٢٦/٠٤/١٥")).toBe("2026/04/15");
    expect(normalizeBarcodeScannerInput("BG/٠٤٦٨٢٨٦.١,٢")).toBe("BG/0468286.1,2");
    expect(normalizeBarcodeScannerInput("۰۴۶۸۲۸۶/۱۲.۵")).toBe("0468286/12.5");
    expect(normalizeArabicKeyboardToAscii("÷آ{-١٠٠٠٥٥")).toBe("INV-100055");
  });

  it("unwraps carrier tracking QR URLs across query params, named paths, tail segments, and Arabic keyboard layout", () => {
    expect(unwrapBarcodeScanEnvelope("https://carrier.iq/track/0468286")).toBe("0468286");
    expect(unwrapBarcodeScanEnvelope("https://carrier.iq/track/0468286?city=بغداد")).toBe("0468286");
    expect(unwrapBarcodeScanEnvelope("https://carrier.iq/orders/view/BG-0468286#تفاصيل")).toBe("BG-0468286");
    expect(unwrapBarcodeScanEnvelope("https://carrier.iq/track/0468286?ref=whatsapp")).toBe("0468286");
    expect(unwrapBarcodeScanEnvelope("https://carrier.iq/orders/view/BG-0468286?p=1")).toBe("BG-0468286");
    expect(unwrapBarcodeScanEnvelope("https://erp.alroya.com/verify?p=INV%7C105%7Csig")).toBe("INV|105|sig");
    expect(canonicalizeTrackingRef("https://carrier.iq/track/٠٤٦٨٢٨٦?city=بغداد")).toBe("0468286");
    expect(unwrapBarcodeScanEnvelope("https://carrier.iq/orders/view/BG-0468286")).toBe("BG-0468286");
    expect(unwrapBarcodeScanEnvelope("https://carrier.iq/awb?tracking_number=00468286&lang=ar")).toBe("00468286");
    expect(unwrapBarcodeScanEnvelope("https://carrier.iq/portal?waybill=BG-468286")).toBe("BG-468286");
    expect(unwrapBarcodeScanEnvelope("https://waseet.iq/s/0468286")).toBe("0468286");
    expect(unwrapBarcodeScanEnvelope("اففحس:ظظcarrier>iqظtrackظ٠٤٦٨٢٨٦")).toBe("0468286");
    expect(unwrapBarcodeScanEnvelope("أحمد السلامي")).toBe("أحمد السلامي");
  });

  it("computes canonicalizeTrackingRef and trackingCoreKey for pure and prefixed tracking codes", () => {
    expect(canonicalizeTrackingRef("  ]C1٠٤٦٨٢٨٦\r\n")).toBe("0468286");
    expect(canonicalizeTrackingRef("https://carrier.iq/track/0468286")).toBe("0468286");
    expect(trackingCoreKey("0468286")).toBe("468286");
    expect(trackingCoreKey("00468286")).toBe("468286");
    expect(trackingCoreKey("468286")).toBe("468286");
    expect(trackingCoreKey("BG-0468286")).toBe("bg-468286");
    expect(trackingCoreKey("BG-468286")).toBe("bg-468286");
    expect(trackingCoreKey("BG/00468286")).toBe("bg/468286");
    expect(trackingCoreKey("000")).toBe("0");
    expect(trackingCoreKey("0")).toBe("0");
    expect(trackingCoreKey("BG-000")).toBe("bg-0");
    expect(trackingCoreKey("أ005", { normalizeScanner: false })).toBe("أ5");
    expect(trackingCoreKey("بغداد-0468286", { normalizeScanner: false })).toBe("بغداد-468286");
    expect(trackingCoreKey("")).toBe("");
    expect(trackingRefsEquivalent("BG-0468286", "BG-468286")).toBe(true);
  });

  it("enforces tiered matchTrackingCandidates (exact wins Tier 1; leading-zero core wins Tier 2 when unambiguous)", () => {
    const items = [
      { id: 1, ref: "0468286", group: 1 },
      { id: 2, ref: "468286", group: 2 },
    ];
    expect(
      matchTrackingCandidates(items, "0468286", (c) => [c.ref], { getGroupKey: (c) => c.group }),
    ).toMatchObject({ tier: "EXACT", matches: [items[0]] });
    expect(
      matchTrackingCandidates(items, "468286", (c) => [c.ref], { getGroupKey: (c) => c.group }),
    ).toMatchObject({ tier: "EXACT", matches: [items[1]] });
    expect(
      matchTrackingCandidates(items, "00468286", (c) => [c.ref], { getGroupKey: (c) => c.group }),
    ).toMatchObject({ tier: "AMBIGUOUS" });

    const single = [{ id: 10, ref: "BG-468286", group: 10 }];
    expect(
      matchTrackingCandidates(single, "BG-0468286", (c) => [c.ref], { getGroupKey: (c) => c.group }),
    ).toMatchObject({ tier: "CORE", matches: single });

    const groupedShipment = [
      { id: 21, ref: "468286", group: 21 },
      { id: 22, ref: "468286", group: 21 },
    ];
    expect(
      matchTrackingCandidates(groupedShipment, "0468286", (c) => [c.ref], { getGroupKey: (c) => c.group }),
    ).toMatchObject({ tier: "CORE", matches: groupedShipment });

    expect(
      matchTrackingCandidates(single, "   ", (c) => [c.ref]),
    ).toMatchObject({ tier: "NONE", matches: [] });
  });
});
