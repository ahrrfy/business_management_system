import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompanyStatementImport } from "@/components/delivery/CompanyStatementImport";
import {
  canonicalizeStatementHeader,
  filterOperationalRows,
  mergeDisplayedSelection,
  manifestCanPrint,
  previewStatementImport,
  readStatementImportFile,
  selectedShipmentRemittance,
  sumStatementDeclaredFees,
} from "./deliveryOperations";

const candidates = [
  {
    id: 1,
    consignmentNumber: "CN-1",
    externalTrackingRef: "00111",
    codAmount: "100.10",
    collectedAmount: "0",
    customerName: "أحمد السلامي",
    recipientPhone: "07801234567",
  },
  {
    id: 2,
    consignmentNumber: "CN-2",
    externalTrackingRef: "222",
    codAmount: "20",
    collectedAmount: "0",
    customerName: "محمد",
    recipientPhone: "07701234567",
  },
];
describe("delivery operational scope", () => {
  it("builds remittance only from the scanned shipment, never older unrelated cash", () => {
    const rows = [
      { id: 1, cashInCourierCustody: "10000" },
      { id: 2, cashInCourierCustody: "4000" },
      { id: 3, cashInCourierCustody: "24000" },
    ];
    expect(selectedShipmentRemittance(rows, [{ key: "selected", memberIds: [3], expectedCash: "24000" }]))
      .toEqual({ ok: true, total: "24000.00", lines: [{ consignmentId: 3, collectedAmount: "24000.00" }] });
  });
  it("keeps all selected shipment members together and rejects a stale or incomplete preview", () => {
    const rows = [{ id: 1, cashInCourierCustody: "100" }, { id: 2, cashInCourierCustody: "200" }];
    const shipment = { key: "group", memberIds: [1, 2], expectedCash: "300" };
    expect(selectedShipmentRemittance(rows, [shipment])).toMatchObject({ ok: true, total: "300.00", lines: [
      { consignmentId: 1, collectedAmount: "100.00" }, { consignmentId: 2, collectedAmount: "200.00" },
    ] });
    expect(selectedShipmentRemittance(rows.slice(0, 1), [shipment])).toMatchObject({ ok: false });
    expect(selectedShipmentRemittance(rows, [{ ...shipment, expectedCash: "250" }])).toMatchObject({ ok: false });
    expect(selectedShipmentRemittance(rows, [shipment, shipment])).toMatchObject({ ok: false });
  });
  it("requires every Arabic search term and matches Iraqi phone formats", () => {
    expect(
      filterOperationalRows(candidates, "احمد سلامي 9647801234567").map(
        (r) => r.id,
      ),
    ).toEqual([1]);
    expect(filterOperationalRows(candidates, "احمد محمد")).toEqual([]);
    expect(filterOperationalRows(candidates, "CN-2").map((r) => r.id)).toEqual([
      2,
    ]);
    const groupedRows = [
      { ...candidates[0], shipmentNumber: "CN-1", shipmentTrackingRef: "SHIP-TRK-77" },
      { ...candidates[1], externalTrackingRef: null, shipmentNumber: "CN-1", shipmentTrackingRef: "SHIP-TRK-77" },
    ];
    expect(filterOperationalRows(groupedRows, "SHIP-TRK-77").map((r) => r.id)).toEqual([1, 2]);
    expect(filterOperationalRows(groupedRows, "CN-1").map((r) => r.id)).toEqual([1, 2]);
  });
  it("selects only displayed rows and preserves hidden selections and manual amounts", () => {
    const current = {
      1: { selected: true, amount: "0.10" },
      3: { selected: true, amount: "55.99" },
    };
    expect(
      mergeDisplayedSelection(current, [{ id: 2 }], () => ({
        selected: true,
        amount: "20",
      })),
    ).toEqual({ ...current, 2: { selected: true, amount: "20" } });
    expect(
      mergeDisplayedSelection(current, [{ id: 1 }], () => ({
        selected: false,
        amount: "0",
      }))[3],
    ).toEqual(current[3]);
  });
  it("blocks signature-ready printing on page failure, active fetch, empty or incomplete explicit selection", () => {
    const complete = {
      isLoading: false,
      isFetching: false,
      isError: false,
      hasNextPage: false,
      availableIds: [1, 2],
    };
    expect(manifestCanPrint(complete)).toBe(true);
    for (const patch of [
      { isError: true },
      { isFetching: true },
      { hasNextPage: true },
      { requestedIds: [] },
      { requestedIds: [1, 3] },
    ])
      expect(manifestCanPrint({ ...complete, ...patch })).toBe(false);
    expect(manifestCanPrint({ ...complete, requestedIds: [2] })).toBe(true);
  });
});
describe("company statement preview", () => {
  const preview = (
    rows: Parameters<typeof previewStatementImport>[0],
    selected = new Set<number>(),
  ) => previewStatementImport(rows, candidates, 7, selected);
  it("accepts a partial amount only with an explicit invoice identity and rejects excess", () => {
    expect(preview([{ consignmentId: 2, collectedAmount: "19" }])[0].verdict).toBe("READY");
    expect(preview([{ consignmentId: 2, collectedAmount: "21" }])[0].verdict).not.toBe("READY");
    expect(preview([{ consignmentId: 2, collectedAmount: "20" }])[0].verdict).toBe("READY");
  });
  it("resolves exact IDs/tracking, tolerates leading zeros bidirectionally with Tier 1 exact priority, and accepts safe numeric integer cells", () => {
    expect(
      preview([{ externalTrackingRef: "00111", collectedAmount: "١٠٠٫١٠" }])[0],
    ).toMatchObject({
      verdict: "READY",
      candidate: { id: 1 },
      collectedAmount: "100.10",
    });
    expect(
      preview([{ externalTrackingRef: "111", collectedAmount: "100.10" }])[0],
    ).toMatchObject({
      verdict: "READY",
      candidate: { id: 1 },
      collectedAmount: "100.10",
    });
    expect(
      preview([{ externalTrackingRef: 111, collectedAmount: "100.10" }])[0],
    ).toMatchObject({
      verdict: "READY",
      candidate: { id: 1 },
      collectedAmount: "100.10",
    });
    // Tier 1 exact match beats Tier 2 leading-zero-stripped match when both exist
    const tieredCandidates = [
      { ...candidates[0], id: 1, externalTrackingRef: "0468286", codAmount: "50" },
      { ...candidates[1], id: 2, externalTrackingRef: "468286", codAmount: "60" },
    ];
    expect(
      previewStatementImport(
        [{ externalTrackingRef: "0468286", collectedAmount: "50" }],
        tieredCandidates,
        7,
        new Set(),
      )[0],
    ).toMatchObject({ verdict: "READY", candidate: { id: 1 } });
    expect(
      previewStatementImport(
        [{ externalTrackingRef: "468286", collectedAmount: "60" }],
        tieredCandidates,
        7,
        new Set(),
      )[0],
    ).toMatchObject({ verdict: "READY", candidate: { id: 2 } });
    expect(
      previewStatementImport(
        [{ externalTrackingRef: "00468286", collectedAmount: "50" }],
        tieredCandidates,
        7,
        new Set(),
      )[0].verdict,
    ).toBe("AMBIGUOUS");
    expect(
      preview([{ consignmentId: 2, collectedAmount: "0" }])[0],
    ).toMatchObject({ verdict: "READY", allocations: [{ consignmentId: 2, collectedAmount: "0.00" }] });
    expect(preview([{ consignmentId: 1, collectedAmount: ".5" }])[0].verdict).toBe("READY");
  });
  it("never interprets file references as scanner HID keys or AIM barcode prefixes, and rejects unsafe non-integer tracking values", () => {
    for (const tracking of ["ش", "]C1123"]) {
      expect(
        previewStatementImport(
          [{ externalTrackingRef: tracking, collectedAmount: "1" }],
          [
            {
              ...candidates[0],
              externalTrackingRef: tracking === "ش" ? "a" : "123",
            },
          ],
          7,
          new Set(),
        )[0].verdict,
      ).toBe("UNMATCHED");
    }
    expect(
      previewStatementImport(
        [{ externalTrackingRef: "BG-0468286", collectedAmount: "100.10" }],
        [{ ...candidates[0], externalTrackingRef: "BG-468286" }],
        7,
        new Set(),
      )[0].verdict,
    ).toBe("READY");
    for (const badRef of [111.5, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 1, true]) {
      expect(
        preview([{ externalTrackingRef: badRef, collectedAmount: "1" }])[0].verdict,
      ).toBe("INVALID_REFERENCE");
    }
  });
  it("discloses wrong-party, missing, conflicting, ambiguous and already selected identities", () => {
    expect(
      preview([{ consignmentId: 1, partyId: 8, collectedAmount: "1" }])[0]
        .verdict,
    ).toBe("WRONG_PARTY");
    expect(
      preview([{ consignmentId: 9, collectedAmount: "1" }])[0].verdict,
    ).toBe("UNMATCHED");
    expect(
      preview([
        { consignmentId: 1, externalTrackingRef: "222", collectedAmount: "1" },
      ])[0].verdict,
    ).toBe("IDENTIFIER_CONFLICT");
    expect(
      preview([{ consignmentId: 1, collectedAmount: "1" }], new Set([1]))[0]
        .verdict,
    ).toBe("ALREADY_SELECTED");
    expect(
      previewStatementImport(
        [{ externalTrackingRef: "00111", collectedAmount: "1" }],
        [...candidates, { ...candidates[0], id: 3 }],
        7,
        new Set(),
      )[0].verdict,
    ).toBe("AMBIGUOUS");
  });
  it("rejects all duplicate rows instead of silently choosing the first amount", () => {
    expect(
      preview([
        { consignmentId: 1, collectedAmount: "100.10" },
        { externalTrackingRef: "00111", collectedAmount: "100.10" },
      ]).map((r) => r.verdict),
    ).toEqual(["DUPLICATE", "DUPLICATE"]);
  });
  it("allocates one tracking total across shipment balances without duplicating money", () => {
    const shipment = candidates.map((row) => ({
      ...row,
      shipmentLeaderConsignmentId: 1,
      shipmentInvoiceCount: 2,
      externalTrackingRef: row.id === 1 ? "00111" : null,
    }));
    const result = previewStatementImport([{ externalTrackingRef: "00111", collectedAmount: "120.10" }], shipment, 7, new Set())[0];
    expect(result).toMatchObject({ verdict: "READY", collectedAmount: "120.10", allocations: [
      { consignmentId: 1, collectedAmount: "100.10" },
      { consignmentId: 2, collectedAmount: "20.00" },
    ] });
    expect(previewStatementImport([{ externalTrackingRef: "00111", collectedAmount: "120.11" }], shipment, 7, new Set())[0].verdict).toBe("EXCESS_AMOUNT");
    expect(previewStatementImport([{ externalTrackingRef: "00111", collectedAmount: "100.11" }], shipment, 7, new Set())[0].verdict).toBe("SHORT_AMOUNT");
    expect(previewStatementImport([{ externalTrackingRef: "00111", collectedAmount: "120.10" }], shipment, 7, new Set([2]))[0].verdict).toBe("ALREADY_SELECTED");
    expect(previewStatementImport([{ externalTrackingRef: "00111", collectedAmount: "120.10" }], shipment.slice(0, 1), 7, new Set())[0].verdict).not.toBe("READY");
    expect(previewStatementImport([
      { externalTrackingRef: "00111", collectedAmount: "120.10" },
      { consignmentId: 2, collectedAmount: "20.00" },
    ], shipment, 7, new Set()).map((row) => row.verdict)).toEqual(["DUPLICATE", "DUPLICATE"]);
  });
  it("keeps explicit consignment amounts per invoice when a file lists shipment members separately", () => {
    const shipment = candidates.map((row) => ({ ...row, shipmentLeaderConsignmentId: 1, shipmentInvoiceCount: 2 }));
    expect(previewStatementImport([{ consignmentId: 1, collectedAmount: "100.10" }, { consignmentId: 2, collectedAmount: "20.00" }], shipment, 7, new Set()).map((row) => row.verdict)).toEqual(["READY", "READY"]);
    expect(previewStatementImport([{ consignmentId: 1, collectedAmount: "40" }], shipment, 7, new Set())[0].verdict).toBe("INCOMPLETE_SHIPMENT");
    expect(previewStatementImport([{ consignmentId: 1, collectedAmount: "40" }], shipment, 7, new Set([2]))[0]).toMatchObject({ verdict: "READY", allocations: [{ consignmentId: 1, collectedAmount: "40.00" }] });
  });
  it("recognizes one tracking reference shared by members of the same physical shipment", () => {
    const shipment = candidates.map((row) => ({ ...row, shipmentLeaderConsignmentId: 1,
      shipmentInvoiceCount: 3, externalTrackingRef: null, shipmentTrackingRef: "ORIGINAL-SHIPMENT" }));
    expect(previewStatementImport([{ externalTrackingRef: "ORIGINAL-SHIPMENT", collectedAmount: "120.10" }], shipment, 7, new Set())[0])
      .toMatchObject({ verdict: "READY", allocations: [{ consignmentId: 1, collectedAmount: "100.10" }, { consignmentId: 2, collectedAmount: "20.00" }] });
  });
  it("rejects malformed money, excess precision, unsafe IDs and oversized money without coercion", () => {
    for (const value of [
      "",
      "-1",
      "NaN",
      "Infinity",
      "1e3",
      "1,000",
      "1.001",
      "text10",
      "10000000000000",
    ])
      expect(
        preview([{ consignmentId: 1, collectedAmount: value }])[0].verdict,
      ).toBe("INVALID_AMOUNT");
    expect(
      preview([{ consignmentId: "1x", collectedAmount: "1" }])[0].verdict,
    ).toBe("INVALID_ID");
    expect(
      preview([{ consignmentId: 1, collectedAmount: "100.11" }])[0].verdict,
    ).toBe("EXCESS_AMOUNT");
  });
});

describe("strict company statement file reader", () => {
  const csv = (text: string) =>
    ({
      name: "statement.csv",
      arrayBuffer: async () => new TextEncoder().encode(text).buffer,
    }) as File;
  it("keeps CSV tracking zeros and physical row numbers, without executing selections", async () => {
    const sheet = await readStatementImportFile(
      csv("externalTrackingRef,collectedAmount\n\n00111,0.10\n"),
    );
    expect(sheet).toEqual({
      rows: [{ externalTrackingRef: "00111", collectedAmount: "0.10" }],
      rowNumbers: [3],
    });
  });
  it("rejects unmatched quote, extra cells, missing cells and duplicate header corruption", async () => {
    for (const source of [
      'externalTrackingRef,collectedAmount\n123,"1',
      "externalTrackingRef,collectedAmount\n123,1,999",
      "externalTrackingRef,collectedAmount\n123",
      "externalTrackingRef,collectedAmount,collectedAmount\n123,1,2",
    ]) {
      await expect(readStatementImportFile(csv(source))).rejects.toThrow();
    }
  });
  it("accepts XLSX textual and numeric integer tracking cells while rejecting fractional numeric tracking", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook(),
      sheet = workbook.addWorksheet("Statement");
    sheet.addRow(["externalTrackingRef", "collectedAmount"]);
    sheet.addRow([111, 100.1]);
    sheet.getCell("A2").numFmt = "00000";
    sheet.addRow(["0222", 20]);
    sheet.addRow([222.5, 20]);
    const bytes = await workbook.xlsx.writeBuffer();
    const parsed = await readStatementImportFile({
      name: "statement.xlsx",
      arrayBuffer: async () => bytes,
    } as File);
    expect(
      previewStatementImport(parsed.rows, candidates, 7, new Set()).map(
        (row) => row.verdict,
      ),
    ).toEqual(["READY", "READY", "INVALID_REFERENCE"]);
  });
  it("maps Arabic column headers and sums declaredFee across READY rows only", async () => {
    const sheet = await readStatementImportFile(
      csv("رقم التتبع,المبلغ المحصل,أجرة التوصيل\n0111,100.10,5000\n0222,20,-4000\n999999,50,3000\n"),
    );
    expect(canonicalizeStatementHeader("رقم البوليصة")).toBe("externalTrackingRef");
    expect(canonicalizeStatementHeader("أجرة الشركة")).toBe("deliveryFee");
    const res = previewStatementImport(sheet.rows, candidates, 7, new Set());
    expect(res.map((r) => r.verdict)).toEqual(["READY", "READY", "UNMATCHED"]);
    expect(sumStatementDeclaredFees(res)).toBe("9000.00");
    expect(sumStatementDeclaredFees([{ verdict: "READY", declaredFee: null }])).toBeNull();

    const malformedFee = previewStatementImport(
      [{ externalTrackingRef: "0111", collectedAmount: "100.10", deliveryFee: "5,000" }],
      candidates,
      7,
      new Set(),
    );
    expect(malformedFee[0]?.verdict).toBe("INVALID_AMOUNT");
  });
  it("rejects XLSX formula identities even when a cached result could match", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook(),
      sheet = workbook.addWorksheet("Statement");
    sheet.addRow(["externalTrackingRef", "collectedAmount"]);
    sheet.addRow([{ formula: '"00111"', result: "00111" }, "0.10"]);
    const bytes = await workbook.xlsx.writeBuffer();
    await expect(
      readStatementImportFile({
        name: "statement.xlsx",
        arrayBuffer: async () => bytes,
      } as File),
    ).rejects.toThrow();
  });

  it("unwraps XLSX formula/richText cells on amount/fee/net/status columns and tolerates leading zeros on invoice/order refs", async () => {
    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Statement");
    sheet.addRow([
      "invoiceNumber",
      "collectedAmount",
      "deliveryFee",
      "netAmount",
      "status",
    ]);
    sheet.addRow([
      "00105",
      { formula: "100.10", result: 100.1 },
      { formula: "5", result: 5 },
      { formula: "B2-C2", result: 95.1 },
      { richText: [{ text: "تم " }, { text: "التسليم" }] },
    ]);
    const bytes = await workbook.xlsx.writeBuffer();
    const parsed = await readStatementImportFile({
      name: "statement.xlsx",
      arrayBuffer: async () => bytes,
    } as File);
    const enrichedCandidates = [
      { ...candidates[0], invoiceNumber: "INV-105", orderNumber: "ORD-42" },
      { ...candidates[1], invoiceNumber: "INV-206", orderNumber: "ORD-99" },
    ];
    const res = previewStatementImport(
      parsed.rows,
      enrichedCandidates,
      7,
      new Set(),
    );
    expect(res[0]).toMatchObject({
      verdict: "READY",
      candidate: { id: 1 },
      collectedAmount: "100.10",
      declaredFee: "5.00",
      declaredNet: "95.10",
      declaredStatus: "تم التسليم",
    });

    const orderMatch = previewStatementImport(
      [{ orderNumber: "00099", collectedAmount: "20" }],
      enrichedCandidates,
      7,
      new Set(),
    );
    expect(orderMatch[0]).toMatchObject({
      verdict: "READY",
      candidate: { id: 2 },
      collectedAmount: "20.00",
    });

    expect(canonicalizeStatementHeader("رقم البوليصة / التتبع")).toBe("externalTrackingRef");
    expect(canonicalizeStatementHeader("المبلغ المحصّل")).toBe("collectedAmount");
    expect(canonicalizeStatementHeader("أجرة التوصيل")).toBe("deliveryFee");
    expect(canonicalizeStatementHeader("أجور الشركة")).toBe("deliveryFee");
    expect(canonicalizeStatementHeader("أجرة الكشف")).toBe("deliveryFee");
  });

  it("renders CompanyStatementImport helper copy and missing-header errors in pure Iraqi Arabic without raw camelCase identifiers, and strips RTL bidi marks", async () => {
    const html = renderToStaticMarkup(
      React.createElement(CompanyStatementImport, {
        partyId: 7,
        candidates,
        selectedIds: [],
        disabled: false,
        onApply: () => {},
      }),
    );
    expect(html).toContain("رقم البوليصة / التتبع");
    expect(html).toContain("المبلغ المحصّل");
    expect(html).toContain("أجرة التوصيل");
    for (const rawId of [
      "collectedAmount",
      "externalTrackingRef",
      "deliveryFee",
      "consignmentId",
      "invoiceNumber",
      "orderNumber",
      "partyId",
      "netAmount",
    ]) {
      expect(html).not.toContain(rawId);
    }

    let missingHeaderMessage = "";
    try {
      await readStatementImportFile(csv("الزبون,المحافظة\nأحمد,بغداد\n"));
    } catch (err) {
      missingHeaderMessage = err instanceof Error ? err.message : String(err);
    }
    expect(missingHeaderMessage).toContain("المبلغ المحصّل");
    expect(missingHeaderMessage).toContain("رقم البوليصة / التتبع");
    for (const rawId of [
      "collectedAmount",
      "externalTrackingRef",
      "deliveryFee",
      "consignmentId",
      "invoiceNumber",
      "orderNumber",
    ]) {
      expect(missingHeaderMessage).not.toContain(rawId);
    }

    await expect(
      readStatementImportFile(csv("\u200f,المبلغ المحصّل\n0111,100.10\n")),
    ).rejects.toThrow("ترويسات الأعمدة يجب أن تكون نصوصاً غير فارغة");

    const bidiSheet = await readStatementImportFile(
      csv(
        "\u200fرقم البوليصة \u200e/ التتبع,\u200fالمبلغ المحصّل,\u200fأجور الشركة\n\u200eبغداد-0468286,\u200e100.10,5000\u200f\n",
      ),
    );
    const arabicPrefixedCandidate = [
      { ...candidates[0], externalTrackingRef: "بغداد-468286" },
    ];
    const bidiPreview = previewStatementImport(
      bidiSheet.rows,
      arabicPrefixedCandidate,
      7,
      new Set(),
    );
    expect(bidiPreview[0]).toMatchObject({
      verdict: "READY",
      collectedAmount: "100.10",
      declaredFee: "5000.00",
    });
  });
});
