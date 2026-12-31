import { describe, expect, it } from "vitest";
import { buildVoucherReceiptDoc, voucherPrintToV2Data, type VoucherPrintData } from "./voucherPrint";
import { buildVoucherV2Html } from "./printTemplatesV2";
import { docToHtml } from "./render";
import { CO } from "./brand";
import { buildCredentialsSlipDoc } from "./credentialsSlip80mm";
import { buildManagerBadgeThermalDoc } from "./managerBadge";
import {
  buildConsignmentThermalDoc,
  buildCustodyHandoverThermalDoc,
  buildDayCloseThermalDoc,
  buildMiniStatementThermalDoc,
  buildProductionTicketThermalDoc,
  buildPurchaseOrderThermalDoc,
  buildQuotationThermalDoc,
  buildStockTransferThermalDoc,
  buildTreasuryTransferThermalDoc,
} from "./thermalAdminReceipts";
import { buildPayslipThermalDoc } from "./printPayslip";
import { buildAttendanceStatementThermalDoc } from "./printAttendanceStatement";
import { buildTerminationSettlementThermalDoc } from "./printTerminationSettlement";
import { buildHrDecisionThermalDoc } from "./printHrDecisionAndPayrollSheet";
import { buildMonthlyAttendanceThermalDoc } from "./printMonthlyAttendance";
import { buildPurchaseReturnVoucherDoc } from "@/components/returns/printThermalReturnReceipt";

function sampleVoucher(overrides: Partial<VoucherPrintData> = {}): VoucherPrintData {
  return {
    voucherNumber: "PV-2026-0042",
    direction: "OUT",
    partyType: "SUPPLIER",
    voucherDate: "2026-12-27",
    createdAt: "2026-12-27T10:00:00Z",
    branchName: "الفرع الرئيسي",
    amount: "250000",
    paymentMethod: "CASH",
    paymentMethodLabel: "نقدي",
    partyTypeLabel: "مورد",
    partyName: "مطبعة الشرق",
    description: "دفعة على حساب المشتريات",
    approvalStatus: "APPROVED",
    status: "COMPLETED",
    createdByName: "أحمد",
    printedByName: "وليد",
    printRequestedAt: "2026-12-27T11:30:00Z",
    ...overrides,
  };
}

describe("voucherPrint & thermal brand-first engine", () => {
  it("renders ملغى / معكوس and never معتمد when voucher status is REVERSED", async () => {
    const doc = buildVoucherReceiptDoc(
      sampleVoucher({ status: "REVERSED", approvalStatus: "APPROVED" }),
    );
    const html = await docToHtml(doc);
    expect(doc.subtitle).toContain("ملغى / معكوس");
    expect(doc.meta.some((m) => m.includes("الحالة: ملغى / معكوس"))).toBe(true);
    expect(doc.meta.some((m) => m.includes("الحالة: معتمد"))).toBe(false);
    expect(html).toContain("ملغى / معكوس");
  });

  it("does not duplicate split-tender legs in totals when payments has multiple legs", () => {
    const doc = buildVoucherReceiptDoc(
      sampleVoucher({
        paymentMethod: "MIXED",
        paymentMethodLabel: "دفع مقسّم",
        payments: [
          { method: "CASH", amount: "150000", cashBucket: "TREASURY" },
          { method: "CARD", amount: "100000", reference: "POS-9911" },
        ],
      }),
    );
    expect(doc.columns).toEqual(["تفصيل وسيلة الدفع", "المبلغ"]);
    expect(doc.rows).toHaveLength(2);
    const totalLabels = (doc.totals ?? []).map((t) => t.label);
    expect(totalLabels.filter((l) => l.startsWith("شطر"))).toHaveLength(0);
  });

  it("includes tafqit, barcodeSet, and print audit metadata", () => {
    const doc = buildVoucherReceiptDoc(sampleVoucher());
    expect(doc.totals?.some((t) => t.label === "تفقيط المبلغ" && t.value.length > 0)).toBe(true);
    expect(doc.barcodeSet?.barcode128).toContain("PV-2026-0042");
    expect(doc.barcodeSet?.qrPayload).toContain("PV-2026-0042");
    expect(doc.meta.some((m) => m.includes("طُبع بواسطة: وليد"))).toBe(true);
    expect(doc.meta.some((m) => m.includes("وقت الطباعة:"))).toBe(true);
  });

  it("defaults includeBrandHeader to true in docToHtml and allows explicit opt-out", async () => {
    const baseDoc = {
      kind: "receipt" as const,
      title: "إيصال تجريبي",
      meta: ["التاريخ: 2026-12-27"],
      totals: [{ label: "الإجمالي", value: "10,000 د.ع", emphasize: true }],
    };
    const defaultHtml = await docToHtml(baseDoc);
    expect(defaultHtml).toContain("<header");
    expect(defaultHtml).toContain(CO.short);
    expect(defaultHtml).toContain(CO.name);

    const optOutHtml = await docToHtml({ ...baseDoc, includeBrandHeader: false });
    expect(optOutHtml).not.toContain("<header");
  });

  it("never places password inside QR payload in credentialsSlip80mm", async () => {
    const secret = "S3cr3t!Pass987";
    const doc = buildCredentialsSlipDoc({
      employeeName: "علي كريم",
      loginUrl: "https://erp.alarabiya.online/login",
      username: "ali.karim",
      password: secret,
      mustChangePassword: true,
    });
    expect(doc.barcodeSet?.qrPayload).toBe("https://erp.alarabiya.online/login");
    expect(doc.barcodeSet?.qrPayload).not.toContain(secret);
    const html = await docToHtml(doc);
    expect(html).toContain("علي كريم");
  });

  it("builds manager badge thermal doc with brand header and QR token", async () => {
    const doc = buildManagerBadgeThermalDoc({
      userName: "شهد",
      userRole: "مالك",
      branchName: "الفرع الرئيسي",
      badgeBarcode: "MGR-TOKEN-1234567890",
    });
    expect(doc.barcodeSet?.qrPayload).toBe("MGR-TOKEN-1234567890");
    const html = await docToHtml(doc);
    expect(html).toContain("شهد");
    expect(html).toContain("<header");
  });

  it("builds all administrative and HR 80mm thermal receipts cleanly", async () => {
    const docs = [
      buildMiniStatementThermalDoc({
        partyKind: "CUSTOMER",
        partyName: "شركة النور",
        periodLabel: "2026-12-01 — 2026-12-27",
        openingBalance: 100000,
        totalDebit: 50000,
        totalCredit: 25000,
        closingBalance: 125000,
        movements: [{ date: "2026-12-20", label: "فاتورة #1", amount: 50000 }],
      }),
      buildQuotationThermalDoc({
        quotationNumber: "QUO-2026-001",
        date: "2026-12-27",
        customerName: "مكتبة الهدى",
        items: [{ name: "ورق A4", quantity: 10, unitPrice: 5000, total: 50000 }],
        subtotal: 50000,
        total: 50000,
      }),
      buildPurchaseOrderThermalDoc({
        orderNumber: "PO-2026-009",
        date: "2026-12-27",
        statusLabel: "مُستلَم",
        supplierName: "مورد الورق",
        items: [{ name: "كرتون ورق", quantity: 5, unitCost: 20000, total: 100000 }],
        subtotal: 100000,
        total: 100000,
        paidAmount: 100000,
        remainingAmount: 0,
      }),
      buildProductionTicketThermalDoc({
        orderNumber: "PRD-2026-011",
        date: "2026-12-27",
        statusLabel: "مُرحَّل",
        outputs: [{ name: "دفتر 100 ورقة", quantity: 200 }],
        materials: [{ name: "ورق 80 غرام", quantity: 50 }],
        grandTotalCost: 300000,
      }),
      buildTreasuryTransferThermalDoc({
        reference: "TR-100",
        date: "2026-12-27",
        statusLabel: "مستلَم",
        fromLabel: "الفرع الرئيسي",
        toLabel: "فرع الكرادة",
        amount: 500000,
      }),
      buildDayCloseThermalDoc({
        periodLabel: "2026-12-27",
        branchLabel: "الفرع الرئيسي",
        totalIn: 1200000,
        totalOut: 300000,
        net: 900000,
        methods: [{ label: "نقدي", in: 1000000, out: 300000, net: 700000 }],
      }),
      buildStockTransferThermalDoc({
        transferNumber: "TRF-2026-05",
        date: "2026-12-27",
        statusLabel: "بالطريق",
        fromBranch: "المخزن المركزي",
        toBranch: "فرع المنصور",
        items: [{ name: "أقلام حبر", quantity: 50, unitName: "علبة" }],
      }),
      buildCustodyHandoverThermalDoc({
        reference: "AST-001",
        employeeName: "حسين جاسم",
        date: "2026-12-27",
        items: [{ name: "حاسوب محمول", code: "AST-001", serial: "SN-882", value: 900000 }],
      }),
      buildConsignmentThermalDoc({
        kind: "SETTLEMENT",
        number: "CS-12-2026-12-27",
        date: "2026-12-27",
        statusLabel: "2026-12-01 — 2026-12-27",
        supplierName: "دار المعرفة",
        items: [{ name: "كتاب مرجعي", quantity: 3, total: 45000 }],
        totalAmount: 45000,
      }),
      buildPayslipThermalDoc({
        employeeName: "محمد علي",
        employeeId: 7,
        position: "محاسب",
        period: "2026-12",
        runId: 55,
        statusLabel: "مدفوع",
        payTypeLabel: "شهري",
        baseSalary: "1000000",
        allowances: "100000",
        gross: "1100000",
        overtime: "0",
        commission: "50000",
        deductions: "175000",
        advanceDeduction: "150000",
        net: "975000",
      }),
      buildAttendanceStatementThermalDoc({
        employeeName: "محمد علي",
        employeeId: 7,
        period: "2026-12",
        from: "2026-12-01",
        to: "2026-12-31",
        totals: {
          scheduledHours: "208",
          payableHours: "208",
          unpaidHours: "0",
          basePay: "1100000",
          overtimeHours: "0",
          overtimePay: "0",
          absentDays: 0,
          unpaidLeaveDays: 0,
          shortHours: "0",
          reviewDays: 0,
        },
        advances: {
          totalDue: "200000",
          totalDeducted: "200000",
          lines: [
            {
              id: 1,
              sourceType: "SALARY_ADVANCE",
              amount: "200000",
              remaining: "0",
              deductedInRun: "200000",
              payrollPeriod: "2026-12",
              voucherNumber: "PV-2026-077",
            },
          ],
        },
        payrollSnapshot: {
          status: "approved",
          gross: "1100000",
          allowances: "100000",
          overtime: "0",
          commission: "0",
          deductions: "200000",
          net: "900000",
        },
      }),
      buildAttendanceStatementThermalDoc({
        employeeId: 9,
        employeeName: "سجاد كريم",
        period: "2026-12",
        from: "2026-12-01",
        to: "2026-12-31",
        amountDue: "900000",
        totals: {
          scheduledHours: "208",
          payableHours: "208",
          unpaidHours: "0",
          basePay: "900000",
          overtimeHours: "0",
          overtimePay: "0",
          absentDays: 0,
          unpaidLeaveDays: 0,
          shortHours: "0",
          reviewDays: 0,
        },
        advances: {
          totalDue: "150000.00",
          totalDeducted: "0.00",
          lines: [
            {
              id: 2,
              sourceType: "SALARY_ADVANCE",
              amount: "150000.00",
              remaining: "150000.00",
              dueAmount: "150000.00",
              deductedInRun: "0.00",
              payrollPeriod: "2026-12",
              voucherNumber: "PV-2026-088",
            },
          ],
        },
        payrollSnapshot: null,
      }),
      buildTerminationSettlementThermalDoc({
        id: 14,
        employeeName: "زيد كريم",
        terminationType: "resignation",
        lastDay: "2026-12-27",
        earnedGrossWages: "500000",
        wageReductions: "0",
        advanceRecovery: "100000",
        advanceVouchers: [{ id: 3, voucherNumber: "PV-2026-090", deductedAmount: "100000", remainingAmount: "0" }],
        incomeTax: "0",
        employeeSocialSecurity: "0",
        employerSocialSecurity: "0",
        leaveCompensation: "0",
        noticeCompensation: "0",
        eosBenefit: "0",
        otherSettlement: "0",
        evidenceNote: "تسوية نهائية معتمدة",
        remainingAdvanceAtRecognition: "100000",
        total: "400000",
        paymentMethod: "CASH",
        status: "completed",
      }),
      buildHrDecisionThermalDoc({
        kind: "SPOT_BONUS",
        decisionNumber: "BON-2026-01",
        decisionDate: "2026-12-27",
        employeeName: "نور الهدى",
        employeeId: 11,
        amount: "250000",
        reason: "مكافأة تميز تشغيلي",
      }),
      buildMonthlyAttendanceThermalDoc({
        period: "2026-12",
        rows: [
          {
            employeeId: 7,
            employeeName: "محمد علي",
            scheduledHours: "208",
            payableHours: "208",
            overtimeHours: "4",
            restWorkedHours: "0",
            hourlyRate: "5288",
            absentDays: 0,
            unpaidLeaveDays: 0,
            reviewDays: 0,
            totalDue: "1100000",
            advancesDue: "200000",
            netPayable: "900000",
          },
        ],
        totals: {
          employees: 1,
          payableHours: "208",
          overtimeHours: "4",
          restWorkedHours: "0",
          absentDays: 0,
          reviewDays: 0,
          totalDue: "1100000",
          advancesDue: "200000",
          netPayable: "900000",
        },
      }),
    ];

    for (const doc of docs) {
      const html = await docToHtml(doc);
      expect(html).toContain("<header");
      expect(html).toContain(CO.short);
      expect(html).toContain(doc.title);
    }

    // Without a payrollSnapshot, thermal attendance statement must display dueAmount (150,000), not zero deductedInRun.
    const liveAdvanceDoc = docs.find((d) =>
      d.meta?.some((m) => m.includes("سجاد كريم")),
    );
    expect(liveAdvanceDoc).toBeDefined();
    expect(
      liveAdvanceDoc?.rows?.some(
        (r) => r[0].includes("PV-2026-088") && r[1].includes("150,000"),
      ),
    ).toBe(true);
  });

  it("sanitizes voucher attachmentUrl/attachmentImageUrl rejecting svg+xml while allowing valid raster data URLs", async () => {
    const validPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const maliciousSvg =
      "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9ImFsZXJ0KDEpIi8+";

    const v2Rejected = await voucherPrintToV2Data(
      sampleVoucher({ attachmentUrl: maliciousSvg }),
    );
    expect(v2Rejected.attachmentImageUrl).toBeNull();

    const htmlRejected = buildVoucherV2Html({
      ...v2Rejected,
      attachmentImageUrl: maliciousSvg,
    });
    expect(htmlRejected).not.toContain("svg+xml");
    expect(htmlRejected).not.toContain("مُرفَق السند");

    const v2Accepted = await voucherPrintToV2Data(
      sampleVoucher({ attachmentUrl: validPng }),
    );
    expect(v2Accepted.attachmentImageUrl).toBe(validPng);
    const htmlAccepted = buildVoucherV2Html(v2Accepted);
    expect(htmlAccepted).toContain(validPng);
    expect(htmlAccepted).toContain("مُرفَق السند");
  });

  it("renders redacted purchase-return thermal vouchers safely without throwing on null or hidden amounts", () => {
    for (const hiddenVal of [null, "مخفي"] as const) {
      const doc = buildPurchaseReturnVoucherDoc({
        returnNumber: "PR-2026-0099",
        supplierName: "مطبعة الشرق",
        method: "CREDIT_OFFSET",
        totalAmount: hiddenVal,
        postedAt: "2026-12-30T10:00:00Z",
        items: [
          {
            name: "ورق A4",
            quantity: 3,
            unitCost: hiddenVal,
            lineTotal: hiddenVal,
          },
        ],
      });
      expect(doc.itemBlocks?.[0]?.quantityPrice).toContain("مخفي");
      expect(doc.itemBlocks?.[0]?.total).toBe("مخفي");
      expect(
        doc.totals?.find((t) => t.label === "إجمالي قيمة المرتجع للمورد")?.value,
      ).toBe("مخفي");
      expect(doc.totals?.some((t) => t.label === "تفقيط المبلغ")).toBe(false);
    }

    const numericDoc = buildPurchaseReturnVoucherDoc({
      returnNumber: "PR-2026-0100",
      supplierName: "مطبعة الشرق",
      method: "CASH_IN",
      totalAmount: "45000",
      postedAt: "2026-12-30T10:00:00Z",
      items: [{ name: "ورق A4", quantity: 3, unitCost: "15000", lineTotal: "45000" }],
    });
    expect(numericDoc.itemBlocks?.[0]?.quantityPrice).toContain("15,000 د.ع");
    expect(numericDoc.itemBlocks?.[0]?.total).toBe("45,000 د.ع");
    expect(
      numericDoc.totals?.find((t) => t.label === "إجمالي قيمة المرتجع للمورد")?.value,
    ).toBe("45,000 د.ع");
    expect(numericDoc.totals?.some((t) => t.label === "تفقيط المبلغ")).toBe(true);
  });
});
