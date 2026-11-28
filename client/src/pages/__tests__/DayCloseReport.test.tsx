import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { moduleAccessAllowed } from "@shared/permissions";

const readPage = (name: string) =>
  readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const readCashService = () =>
  readFileSync(new URL("../../../../server/services/cashDailyReconciliationService.ts", import.meta.url), "utf8");
const readDayCloseService = () =>
  readFileSync(new URL("../../../../server/services/reportsDayCloseService.ts", import.meta.url), "utf8");
const readTreasuryRouter = () =>
  readFileSync(new URL("../../../../server/routers/treasuryRouter.ts", import.meta.url), "utf8");

describe("عقد صلاحيات وحالات تحميل المطابقة اليومية والعهد", () => {
  it("يعرض الحل بسند تصحيح كحالة تاريخية صادقة لا كمطابقة", () => {
    const source = readPage("DayCloseReport.tsx");
    expect(source).toContain('saved.status === "RESOLVED_WITH_ADJUSTMENT"');
    expect(source).toContain("محلول بسند تصحيح");
    expect(source).toContain("رقم قضية فرق النقد");
  });

  it("يطابق زر إدارة المطابقة بوابة الخادم ويدعم المنح الصريح", () => {
    const source = readPage("DayCloseReport.tsx");

    expect(source).toContain("const canManageDaily = moduleAccessAllowed(");
    expect(source).toContain('["manager", "accountant"]');
    expect(
      moduleAccessAllowed(
        "auditor",
        { treasury: "FULL" },
        "treasury",
        "FULL",
        ["manager", "accountant"],
      ),
    ).toBe(true);
    expect(
      moduleAccessAllowed(
        "accountant",
        { treasury: "NONE" },
        "treasury",
        "FULL",
        ["manager", "accountant"],
      ),
    ).toBe(false);
  });

  it("يرسل إعادة الفتح بنسخة متوقعة ومفتاح ثابت لا يدوّر إلا بعد النجاح", () => {
    const source = readPage("DayCloseReport.tsx");

    expect(source).toContain("const [reopenRequestId, setReopenRequestId] = useState(newClientRequestId)");
    expect(source).toContain("expectedVersion: Number(saved.version)");
    expect(source).toContain("clientRequestId: reopenRequestId");
    expect(source).toContain("reopenReason.trim().length < 10 || !reopenRequestId");
    expect(source).toContain("setReopenRequestId(newClientRequestId());");
  });

  it("يقفل إعادة الفتح على الحالة والنسخة ويفحص idempotency بعد القفل", () => {
    const source = readCashService();
    const routerSource = readTreasuryRouter();
    const routerContract = routerSource.slice(
      routerSource.indexOf("reopenDailyCashReconciliation:"),
      routerSource.indexOf("pendingHandoverReceipts:"),
    );

    expect(routerContract).toContain("expectedVersion: z.number().int().positive()");
    expect(routerContract).toContain("clientRequestId: z.string().trim().min(1).max(64)");
    expect(source).toContain("checkReopenIdempotencyCurrentTx(");
    expect(source).toContain('eq(cashDailyReconciliations.status, "CLOSED")');
    expect(source).toContain("eq(cashDailyReconciliations.version, input.expectedVersion)");
    expect(source).toContain("if (affectedRows !== 1)");
    expect(source).toContain("await recordIdempotencyKey(");
    expect(source).toContain("reopenedVersion: input.expectedVersion + 1");
  });

  it("لا يخفي فشل تحميل طابور العهد أو العهد الشخصية أو قائمة المستلمين", () => {
    const treasurySource = readPage("Treasury.tsx");
    const handoversSectionSource = readFileSync(
      new URL("../../components/treasury/PendingHandoversSection.tsx", import.meta.url),
      "utf8",
    );
    const source = `${treasurySource}\n${handoversSectionSource}`;

    for (const query of ["pendingQueue", "pendingHandovers", "handoverRecipients"]) {
      expect(source).toContain(`${query}.isLoading`);
      expect(source).toContain(`${query}.isError`);
      expect(source).toContain(`${query}.refetch()`);
    }
    expect(source).toContain("لا يمكن افتراض عدم وجود عهد");
    expect(source).toContain("أُوقفت إعادة الإسناد لحين نجاح التحميل");
    expect(source).toContain("const legacyGovernHandovers = moduleAccessAllowed(");
    expect(source).toContain('treasuryOperationAllowed(me.data, "treasury.pendingHandoverQueue", legacyGovernHandovers)');
    expect(source).toContain('treasuryOperationAllowed(me.data, "treasury.reassignHandoverReceipt", legacyGovernHandovers)');
    expect(source).toContain("enabled: canGovernHandovers");
    expect(source).not.toContain("enabled: isAdmin || isManager");
  });

  it("يعرض التدفقات النقدية المباشرة (DirectOperationsPanel) ولا يخفي النقد عند عدم وجود ورديات", () => {
    const source = readPage("DayCloseReport.tsx");

    expect(source).toContain("import { DirectOperationsPanel } from");
    expect(source).toContain("dc.shifts.length === 0 && dc.directOperations.receiptCount === 0");
    expect(source).toContain("<DirectOperationsPanel direct={dc.directOperations}");
    expect(source).toContain("fmtAr(dc.totals.closedExpected)");
    expect(source).toContain("حركة نقدية مباشرة (خارج الأدراج)");
  });

  it("يفصل أقسام الشاشة ولا يحقن الخزينة أو الموقف النهائي كوردية وهمية", () => {
    const source = readPage("DayCloseReport.tsx");
    const service = readDayCloseService();

    expect(source).not.toContain('shiftId: "مباشر"');
    expect(source).not.toContain('shiftId: "نهائي"');
    expect(source).toContain("<DirectOperationsPanel direct={dc.directOperations}");
    expect(source).toContain("إجمالي المقبوضات المباشرة");
    expect(source).toContain("متوقع الأدراج (منفصل عن الخزينة)");
    expect(source).toContain("الرقم النهائي المتوقع");
    expect(source).toContain("fmtAr(dc.totals.shiftCashIn)");
    expect(source).toContain("fmtAr(dc.totals.shiftOperatingOut)");
    expect(source).toContain("fmtAr(dc.totals.shiftExpected)");
    expect(service).toContain("salesCash: toDbMoney(tSales)");
    expect(service).toContain("operatingOut: toDbMoney(tOpOut)");
    expect(service).toContain("expected: toDbMoney(tExpected)");
    expect(service).not.toContain("tExpected.plus(directNetCash)");
  });

  it("يصدر الورديات والخزينة في ورقتين مستقلتين ويطبع ملخص الخزينة حتى بلا ورديات", () => {
    const source = readPage("DayCloseReport.tsx");

    expect(source).toContain('import { exportSheets } from "@/lib/export"');
    expect(source).toContain('sheetName: "مطابقة الورديات"');
    expect(source).toContain('sheetName: "الخزينة والمطابقة"');
    expect(source).toContain('recordType: "ملخص المطابقة النهائية"');
    expect(source).toContain("...dc.directMovements.details.map");
    expect(source).toContain('title: "الموقف النقدي والخزينة"');
    expect(source).toContain('title: "الحركات النقدية المباشرة"');
    expect(source).toContain('label: "المتوقع النهائي"');
    expect(source).toContain('label: "المعدود الفعلي"');
    expect(source).toContain('label: "فرق المطابقة"');
    expect(source.match(/\.\.\.dc\.directMovements\.details\.map/g)).toHaveLength(2);
    expect(source).toContain('emptyText: "لا ورديات في هذا اليوم؛ بيانات الخزينة والمطابقة موضحة في القسم المستقل أعلاه."');
    expect(source).not.toContain('shiftId: "مباشر"');
    expect(source).not.toContain('shiftId: "نهائي"');
  });

  it("يفصل موضع النقد النهائي عن حجم حركة اليوم ولا يجمع المغلق مع الخزينة مرتين", () => {
    const source = readPage("DayCloseReport.tsx");
    const service = readDayCloseService();

    expect(source).toMatch(/الموقف النقدي النهائي\s*للـ?فرع/);
    expect(source).toContain("الخزينة + الأدراج المفتوحة + النقد بالطريق");
    expect(source).not.toContain("D(dc.totals.physicalDrawerCash).plus(saved.countedTreasuryCash)");
    expect(service).toContain("expectedCashOnHand");
    expect(service).toMatch(/expectedTreasuryCash\s*\.plus\(expectedDrawersCash\)/);
    expect(service).toContain("closedByCutoff");
    expect(service).toContain("lt(eventAt, endExclusive)");
    expect(service).toContain("leftJoin(cutoffDrawerReceipts");
    expect(service).not.toContain("inArray(receipts.shiftId, cutoffShiftIds)");
    expect(source).toContain('blocker.code === "STALE_EVIDENCE"');
    expect(source).toContain('saved?.status !== "REOPENED"');
    expect(source).toContain("D(saved.countedTreasuryCash).minus(position.expectedCashOnHand).toFixed(2)");
    expect(source).toContain('label="النقد المعدود فعلياً"');
    expect(source).toContain('label="فرق المطابقة النهائي"');
    expect(source).not.toContain("Number(dc.cashPosition.expectedCashOnHand)");
    expect(source).not.toContain("Number(finalVariance)");
    expect(source).toContain("if (!dc.cashPosition)");
    expect(source).toContain("exportDisabled={!dc || dailyEvidenceUnavailable || !dc.cashPosition");
    expect(source).toContain("printDisabled={!dc || dailyEvidenceUnavailable || !dc.cashPosition");
    expect(source).toContain("value={finalVariance}");
  });

  it("لا يخفي الرواتب النقدية ويصنف مصروفات الشراء المرتبطة بإيصالاتها", () => {
    const service = readDayCloseService();

    expect(service).not.toContain(".from(payrollAccountingEvents)");
    expect(service).toContain("purchaseCharges.paymentReceiptId");
    expect(service).toContain("${purchaseCharges.id} IS NOT NULL");
    expect(service).toContain("r.purchaseChargeId != null");
    expect(service).toContain('"مصروف شراء"');
  });

  it("يعطي فرق الجرد النهائي أولوية لون على تطابق الورديات", () => {
    const source = readPage("DayCloseReport.tsx");

    expect(source).toContain("const reconciliationBorderClass = finalVariance != null");
    expect(source).toContain("<Card className={reconciliationBorderClass}>");
    expect(source).not.toContain("finalMatched || balanced");
  });

  it("يعتمد نطاق الفرع الذي فرضه الخادم للعنوان والجرد", () => {
    const source = readPage("DayCloseReport.tsx");

    expect(source).toContain("const scopedFilterBranchId = resolveScopedBranchFilter(me.data, branchId);");
    expect(source).toContain('const effectiveBranchId: number | "" = dc?.branchId ?? scopedFilterBranchId ?? ""');
    expect(source).toContain('{ branchId: Number(effectiveBranchId || 0), businessDate: date }');
    expect(source).toContain('{ enabled: effectiveBranchId !== "" && treasuryOperationAllowed(me.data, "treasury.dailyCashReconciliation", true) }');
    expect(source).toContain('const branchLabel = resolveScopedBranchLabel(me.data, branches.data, effectiveBranchId, "كل الفروع")');
    expect(source).toContain('const dailyPanel = effectiveBranchId === ""');
  });

  it("ينتظر دليل الخزينة الناجح قبل تمكين التصدير والطباعة لفرع", () => {
    const source = readPage("DayCloseReport.tsx");

    expect(source).toContain("const dailyEvidenceUnavailable =");
    expect(source).toContain("dailyQ.isFetching || dailyQ.isError || dailyQ.data == null");
    expect(source).toContain("exportDisabled={!dc || dailyEvidenceUnavailable");
    expect(source).toContain("printDisabled={!dc || dailyEvidenceUnavailable");
  });

  it("يبني التقرير المالي من لقطة واحدة ولا يعيد مسح دليل كل فرع", () => {
    const service = readDayCloseService();

    expect(service).toContain("return withTx(async (db) => {");
    expect(service).not.toContain("buildDailyCashEvidenceTx");
    expect(service).toContain('alias(receipts, "dayCloseTransferSentReceipt")');
    expect(service).toContain("sentReceiptId");
    expect(service).toContain("orphanCash");
    expect(service).toContain("leftJoin(sourceShift");
  });
});
