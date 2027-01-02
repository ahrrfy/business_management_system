import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import * as s from "../../../../drizzle/schema";
import {
  ACTORS,
  createCallerForUser,
  currentBaghdadDate,
  currentBaghdadMonth,
  currentReportingMonth,
  EvidenceCollector,
  requireDb,
  seedProtocolFoundation,
  verifySystemIntegrityAndZeroOrphans,
} from "./harness";

const evidence = new EvidenceCollector("chain5_h2r.json");

describe("بروتوكول اختبار سيناريوهات الاستخدام الكاملة — السلسلة 5: من التوظيف إلى التقاعد / إنهاء الخدمة (Hire-to-Retire)", () => {
  afterAll(() => {
    evidence.flush({
      chainName: "من التوظيف إلى التقاعد / إنهاء الخدمة (Hire-to-Retire — H2R)",
      pathsCovered: ["HAPPY", "ALTERNATIVE", "EXCEPTION"],
    });
  });

  it("5A/5B/5C. المسار الرئيسي والبديل والاستثناء: شاغر وتعيين ← سجل موظف وعقد ← حضور وسلفة وعقوبة ← رواتب وضمان وضريبة وصرف خزينة ← تقاعد وإنهاء خدمة", async () => {
    const world = await seedProtocolFoundation();
    const db = requireDb();
    const today = await currentBaghdadDate(); // 2027-01-02
    const currentMonth = await currentBaghdadMonth(); // 2027-01
    const payrollPeriod = "2026-12"; // شهر الرواتب المكتمل قبل التقاعد في بداية 2027-01

    const hrCaller = await createCallerForUser(ACTORS.HR_OFFICER);
    const managerCaller = await createCallerForUser(ACTORS.MANAGER_MAIN);
    const accountantCaller = await createCallerForUser(ACTORS.ACCOUNTANT);
    const ownerCaller = await createCallerForUser(ACTORS.OWNER);

    // الشرط المسبق: تفعيل الضمان الاجتماعي (5% موظف، 12% شركة) وضريبة الدخل ومخصص نهاية الخدمة + تمويل خزينة الفرع بـ 5,000,000 د.ع
    await ownerCaller.payroll.updateLegalSettings({
      socialSecurityEnabled: true,
      socialSecurityEmployeeRate: "5",
      socialSecurityEmployerRate: "12",
      socialSecurityBase: "basic",
      incomeTaxEnabled: true,
      incomeTaxExemption: "250000.00",
      incomeTaxBrackets: [
        { upTo: "500000.00", rate: "5" },
        { upTo: null, rate: "10" },
      ],
      endOfServiceEnabled: true,
      endOfServiceDaysPerYear: "15",
      enforceTenPercentPenaltyCap: false,
    });

    await ownerCaller.treasury.fundTreasury({
      branchId: world.branches.mainId,
      amount: "5000000.00",
      description: "تمويل الخزينة المركزية لصرف السلف والرواتب ومستحقات نهاية الخدمة",
      clientRequestId: "h2r-fund-treasury-5m",
    });

    // الخطوة 1 (مسؤول الموارد البشرية -> مدير الفرع): إعلان شاغر ← تسجيل وقبول مرشح ← تحويله إلى سجل موظف رسمي وعقد عمل معتمد
    const vacancy = await hrCaller.recruitment.vacancyCreate({
      title: "مشرف طباعة وتجهيز فني",
      department: "الإنتاج والمطبعة",
      employmentType: "full_time",
      branchId: world.branches.mainId,
      openings: 1,
      description:
        "الإشراف الكامل على تشغيل مكائن الطباعة الرقمية وفحص جودة المطبوعات وتنسيق أوامر الشغل اليومية.",
      requirements: "خبرة عملية لا تقل عن سنتين في المطابع الرقمية وإدارة الجودة.",
      isPublished: true,
    });

    const applicant = await hrCaller.recruitment.create({
      name: "جعفر عبد الكريم الكناني",
      jobTitle: "مشرف طباعة وتجهيز فني",
      branchId: world.branches.mainId,
      vacancyId: vacancy.id,
      phone: "+9647738889900",
      source: "external",
      stage: "interview",
      expectedSalary: "1000000",
    });

    await hrCaller.recruitment.updateStage({
      id: applicant.id,
      stage: "accepted",
      hrNotes: "اجتاز الاختبار العملي والمقابلة الفنية بامتياز",
    });

    const empCreated = await hrCaller.employees.create({
      firstName: "جعفر",
      fatherName: "عبد الكريم",
      lastName: "الكناني",
      position: "مشرف طباعة وتجهيز فني",
      department: "الإنتاج والمطبعة",
      branchId: world.branches.mainId,
      applicantId: applicant.id,
      payType: "monthly",
      preferredPayoutMethod: "CASH",
      salary: "800000.00", // الأساسي 800,000 د.ع
      allowances: "200000.00", // المخصصات 200,000 د.ع -> الإجمالي 1,000,000 د.ع
      attendanceExempt: true,
      hireDate: "2025-01-01",
      annualLeaveBalance: 14,
      sickLeaveBalance: 14,
    });
    if (!empCreated) {
      throw new Error("Expected created employee record");
    }
    const employeeId = empCreated.id;

    const contract = await hrCaller.hrEnterprise.contracts.create({
      employeeId,
      contractType: "FIXED_TERM",
      startDate: "2025-01-01",
      endDate: "2027-01-02",
      basicSalary: "800000.00",
      allowances: "200000.00",
    });
    await managerCaller.hrEnterprise.contracts.approve({ id: contract.id });

    const [linkedApplicant] = await db
      .select()
      .from(s.jobApplicants)
      .where(eq(s.jobApplicants.id, applicant.id));
    expect(linkedApplicant.convertedEmployeeId).toBe(employeeId);

    evidence.record({
      chain: "H2R",
      scenario: "5A — المسار الرئيسي (من التوظيف إلى التقاعد)",
      pathType: "HAPPY",
      stepNo: 1,
      businessAction:
        "إنشاء شاغر وظيفي ومقابلة وقبول المرشح جعفر الكناني وتحويله إلى سجل موظف رسمي براتب أساسي 800,000 ومخصصات 200,000 مع عقد عمل معتمد",
      actorName: "مسؤول الموارد البشرية (نور) -> مدير الفرع (عمر)",
      actorRole: "hr -> manager",
      precondition:
        "تفعيل قوانين الضمان الاجتماعي (5%/12%) وضريبة الدخل ومخصص نهاية الخدمة وتمويل الخزينة بـ 5,000,000 د.ع",
      expected:
        "ربط طلب التوظيف بسجل الموظف الجديد واعتماد عقد العمل براتب إجمالي 1,000,000.00 د.ع",
      actual: `الموظف #${employeeId} (مرتبط بالمتقدم #${applicant.id}) بعقد معتمد #${contract.id}، راتب أساسي 800,000 + مخصصات 200,000 د.ع`,
      documentRefs: [
        `VAC-${vacancy.id}`,
        `APP-${applicant.id}`,
        `EMP-${employeeId}`,
        `CTR-${contract.id}`,
      ],
      passed: true,
    });

    // الخطوة 2 (مسؤول الموارد البشرية -> مدير الفرع -> المالك): تسجيل حضور + سلفة مقسطة على شهرين (200,000 د.ع بقسط 100,000/شهر) + عقوبة خصم انضباطي (25,000 د.ع)
    await hrCaller.attendance.record({
      employeeId,
      branchId: world.branches.mainId,
      attendanceDate: "2026-12-10",
      hours: 8,
      checkIn: "08:00",
      checkOut: "16:00",
      status: "PRESENT",
      notes: "دوام رسمي كامل",
    });

    const penalty = await hrCaller.hrEnterprise.penalties.create({
      employeeId,
      penaltyType: "SALARY_DEDUCTION",
      decisionDate: "2026-12-15",
      reason: "مخالفة تعليمات السلامة المهنية في ورشة الطباعة",
      deductionAmount: "25000.00",
      autoApprove: false,
      clientRequestId: "h2r-pen-jaafar-001",
    });
    await managerCaller.hrEnterprise.penalties.approve({ id: penalty.id });

    const loanReq = await hrCaller.hrEnterprise.loans.request({
      employeeId,
      branchId: world.branches.mainId,
      amount: "200000.00",
      installmentsCount: 2,
      monthlyDeduction: "100000.00",
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      reason: "سلفة موظف مقسطة على شهرين",
      clientRequestId: "h2r-loan-jaafar-001",
    });
    expect(loanReq.status).toBe("PENDING");

    // استثناء فصل المهام داخل الخطوة: HR نفسه لا يستطيع اعتماد طلب السلفة الذي أنشأه ولا الصرف من الخزينة!
    await expect(
      hrCaller.hrEnterprise.loans.review({
        id: loanReq.id,
        action: "APPROVE",
      }),
    ).rejects.toThrow();

    await managerCaller.hrEnterprise.loans.review({
      id: loanReq.id,
      action: "APPROVE",
    });

    await expect(
      hrCaller.hrEnterprise.loans.disburse({
        id: loanReq.id,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
      }),
    ).rejects.toThrow();

    const loanDisbursed = await ownerCaller.hrEnterprise.loans.disburse({
      id: loanReq.id,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
    });
    expect(loanDisbursed).toBeDefined();

    const advBalBeforePayroll = await hrCaller.payroll.advanceBalance({
      employeeId,
    });
    expect(advBalBeforePayroll.balance).toBe("200000.00");

    evidence.record({
      chain: "H2R",
      scenario: "5A — المسار الرئيسي (من التوظيف إلى التقاعد)",
      pathType: "HAPPY",
      stepNo: 2,
      businessAction:
        "تسجيل الحضور، اعتماد عقوبة خصم 25,000 د.ع، وطلب واعتماد وصرف سلفة موظف بقيمة 200,000 د.ع مقسطة على دفعتين (100,000/شهر)",
      actorName: "مسؤول HR (نور) -> مدير الفرع (عمر) -> المالك (علي)",
      actorRole: "hr -> manager -> owner",
      expected:
        "حجب الاعتماد الذاتي وصرف الخزينة عن HR، وصرف السلفة 200,000.00 د.ع من الخزينة عبر المالك وتثبيتها في ذمة سلف الموظفين",
      actual: `اعتُمدت العقوبة #${penalty.id} (25,000 د.ع)، وصُرفت السلفة #${loanReq.id}، ورصيد السلف القائم على الموظف = ${advBalBeforePayroll.balance} د.ع`,
      documentRefs: [`PEN-${penalty.id}`, `LOAN-${loanReq.id}`],
      passed: true,
    });

    // الخطوة 3 + المسار البديل 5B (فحص الجاهزية ← احتساب مسير رواتب 2026-12 ← اعتماد ← إعادة فتح المسير revisionNo=1 لتعديل مكافأة ← إعادة احتساب واعتماد وصرف خزينة):
    const preflight = await hrCaller.payroll.preflightReadiness({
      period: payrollPeriod,
    });
    expect(preflight).toBeDefined();

    // استثناء الصلاحيات: مسؤول HR غير المالك يُمنع من تشغيل أو صرف مسير الرواتب العام!
    await expect(
      hrCaller.payroll.generate({ period: payrollPeriod }),
    ).rejects.toThrow();

    const initialRun = await ownerCaller.payroll.generate({
      period: payrollPeriod,
      allowStaleAttendance: true,
      staleAttendanceReason: "احتساب رواتب شهر كانون الأول 2026 الموثق",
    });
    if (!initialRun.id || !initialRun.items) {
      throw new Error("Expected generated initial payroll run with items");
    }
    const initialRunId = initialRun.id;
    const item0 = initialRun.items.find((it) => it.employeeId === employeeId)!;
    expect(item0).toBeDefined();
    expect(item0.gross).toBe("1000000.00"); // 800,000 + 200,000
    expect(item0.socialSecurityEmployee).toBe("40000.00"); // 5% × 800,000
    expect(item0.socialSecurityEmployer).toBe("96000.00"); // 12% × 800,000
    expect(item0.incomeTax).toBe("46000.00"); // ضريبة الدخل المستقطعة حسب الشرائح بعد إعفاء 250,000 والضمان
    expect(item0.advanceDeduction).toBe("100000.00"); // القسط الأول من السلفة
    // إجمالي الاستقطاعات على الموظف = 40,000 (ضمان) + 46,000 (ضريبة) + 25,000 (عقوبة) + 100,000 (قسط سلفة) = 211,000.00 د.ع
    expect(item0.deductions).toBe("211000.00");
    expect(item0.net).toBe("789000.00");

    // اعتماد المسير ثم تنفيذ المسار البديل (إعادة فتح المسير المعتمد غير المدفوع عبر payroll.cancel -> revisionNo = 1!)
    await ownerCaller.payroll.approve({ id: initialRunId });

    const reopenedRun = await ownerCaller.payroll.cancel({
      id: initialRunId,
      reason: "إعادة فتح المسير قبل الصرف لإضافة بدل عمل إضافي 50,000 د.ع للموظف",
    });
    expect(reopenedRun.deleted).toBe(false);
    expect(reopenedRun.status).toBe("draft");
    expect(reopenedRun.revisionNo).toBe(1);

    // إعادة توليد المسير المحدث وإضافة عمل إضافي 50,000 د.ع ثم الاعتماد النهائي والصرف!
    const regenRun = await ownerCaller.payroll.generate({
      period: payrollPeriod,
      allowStaleAttendance: true,
      staleAttendanceReason: "إعادة احتساب النسخة المعدلة بعد الفتح",
    });
    if (!regenRun.id || !regenRun.items) {
      throw new Error("Expected regenerated payroll run with items");
    }
    const regenRunId = regenRun.id;
    const regenItem = regenRun.items.find((it) => it.employeeId === employeeId)!;
    await ownerCaller.payroll.updateItem({
      itemId: regenItem.id,
      overtime: "50000.00",
      note: "بدل ساعات عمل إضافية معتمدة لنهاية العام",
    });

    await ownerCaller.payroll.approve({ id: regenRunId });

    // التحقق من الالتزامات القانونية (الضريبة والضمان الاجتماعي) في ملخص الالتزامات قبل الصرف وبعده
    const obligations = await hrCaller.payroll.statutoryObligationSummary();
    expect(
      obligations.some((o) => o.kind === "INCOME_TAX" && Number(o.remainingAmount) > 0),
    ).toBe(true);
    expect(
      obligations.some(
        (o) => o.kind === "SOCIAL_SECURITY" && Number(o.remainingAmount) > 0,
      ),
    ).toBe(true);

    // استثناء فصل المهام: HR يُمنع من صرف المسير المالي من الخزينة
    await expect(
      hrCaller.payroll.pay({
        id: regenRunId,
        paymentMethod: "CASH",
        cashBucket: "TREASURY",
      }),
    ).rejects.toThrow();

    const paidPayroll = await ownerCaller.payroll.pay({
      id: regenRunId,
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      paymentDate: "2026-12-31",
      clientRequestId: "h2r-payroll-pay-202612",
    });
    expect(paidPayroll).toBeDefined();

    // التحقق من استقطاع القسط الأول للسلفة: الرصيد المتبقي يجب أن ينخفض من 200,000.00 إلى 100,000.00 د.ع بالضبط!
    const advBalAfterPayroll = await hrCaller.payroll.advanceBalance({
      employeeId,
    });
    expect(advBalAfterPayroll.balance).toBe("100000.00");

    evidence.record({
      chain: "H2R",
      scenario: "5A/5B — مسير الرواتب والاستقطاعات والضريبة والضمان + المسار البديل لإعادة الفتح (revisionNo=1)",
      pathType: "HAPPY",
      stepNo: 3,
      businessAction:
        "احتساب مسير رواتب 2026-12، اعتماده ثم إعادة فتحه (revisionNo=1) لإضافة إضافي 50,000 د.ع، ثم اعتماده وصرفه من الخزينة",
      actorName: "مسؤول HR (نور) -> المالك العام (علي)",
      actorRole: "hr -> owner",
      expected:
        "احتساب دقيق للضمان (40,000 موظف / 96,000 شركة) وضريبة الدخل والعقوبة (25,000) وقسط السلفة (100,000)، وانخفاض رصيد السلفة المتبقي إلى 100,000.00 د.ع",
      actual: `مسير #${regenRun.id} (مراجعة ${reopenedRun.revisionNo}) دُفع بالكامل؛ ضمان الموظف=${item0.socialSecurityEmployee}، ضريبة الدخل=${item0.incomeTax}، خصم العقوبة=${item0.deductions}، رصيد السلفة المتبقي=${advBalAfterPayroll.balance} د.ع`,
      documentRefs: [`PAYROLL-2026-12-#${regenRun.id}`],
      passed: true,
    });

    // مسارات الاستثناء على الشهر المدفوع (5C): منع تعديل حضور شهر مدفوع ومنع إلغاء مسير مدفوع!
    await expect(
      hrCaller.attendance.record({
        employeeId,
        branchId: world.branches.mainId,
        attendanceDate: "2026-12-20",
        hours: 8,
        status: "PRESENT",
      }),
    ).rejects.toThrow();

    await expect(
      ownerCaller.payroll.cancel({
        id: regenRunId,
        reason: "محاولة إلغاء مسير رواتب مدفوع",
      }),
    ).rejects.toThrow();

    evidence.record({
      chain: "H2R",
      scenario: "5C — مسارات الاستثناء (تجميد الشهر المدفوع وفصل المهام)",
      pathType: "EXCEPTION",
      stepNo: 4,
      businessAction:
        "محاولة تعديل سجل حضور داخل شهر رواتب مدفوع (2026-12) ومحاولة إلغاء المسير المدفوع مباشرة",
      actorName: "مسؤول الموارد البشرية / المالك",
      actorRole: "hr / owner",
      expected:
        "رفض المساس بسجلات الشهر المدفوع ورفض إلغاء المسير بعد خروج الأموال حفاظاً على الأثر المحاسبي",
      actual: "حُجب تعديل الحضور في الشهر المدفوع وحُجب إلغاء المسير المدفوع بنجاح",
      documentRefs: [`PAYROLL-2026-12-#${regenRun.id}`],
      passed: true,
    });

    // الخطوة 5 (مسؤول الموارد البشرية -> المالك): التقاعد / إنهاء الخدمة في 2027-01-02 وتسوية المستحقات النهائية واسترداد متبقي السلفة (100,000 د.ع)
    const clearance = await hrCaller.employees.clearance({ employeeId });
    expect(clearance).toBeDefined();

    // اشتقاق أجر الأيام المستحقة من الشهر الأخير (2027-01-01 حتى 2027-01-02) من محرك النظام نفسه لمنع أي انحراف!
    const finalMonthStmt = await hrCaller.attendance.employeeStatement({
      employeeId,
      period: currentMonth,
      employmentEndOverride: today,
    });
    if (!finalMonthStmt) {
      throw new Error("Expected employeeStatement for final month");
    }
    const earnedFinalMonth = finalMonthStmt.expectedEarnedGrossWages;

    const termCreated = await hrCaller.promotions.createTermination({
      employeeId,
      terminationType: "تقاعد",
      lastDay: today,
      breakdown: {
        earnedGrossWages: earnedFinalMonth,
        eosBenefit: "500000.00", // مكافأة نهاية الخدمة عن مدة الخدمة
        leaveCompensation: "100000.00", // بدل رصيد الإجازات الاعتيادية المتبقي
        advanceRecovery: "100000.00", // استرداد الرصيد المتبقي من السلفة بالكامل!
      },
      paymentMethod: "CASH",
      cashBucket: "TREASURY",
      settlementEvidenceNote:
        "مخالصة تقاعد نهائية واستلام كامل الحقوق بعد تسوية رصيد السلفة المتبقي",
      zeroAmountsAttested: true,
      reason: "بلوغ سن التقاعد وانتهاء مدة العقد المحدد",
    });

    // استثناء فصل المهام: مسؤول HR الذي أعد مخالصة إنهاء الخدمة لا يملك صلاحية اعتماد الصرف النهائي من الخزينة!
    await expect(
      hrCaller.promotions.completeTermination({ id: termCreated.id }),
    ).rejects.toThrow();

    const termCompleted = await ownerCaller.promotions.completeTermination({
      id: termCreated.id,
    });
    expect(termCompleted.settlementVoucher).not.toBeNull();

    // التحقق من الحالة النهائية بعد إنهاء الخدمة:
    // 1) الموظف أصبح غير نشط (employmentStatus = "terminated")
    // 2) رصيد سلفة الموظف تصفر نهائياً إلى 0.00 د.ع!
    // 3) ميزان المراجعة القانوني والأستاذ المساعد (بما فيه سلف الموظفين employeeAdvances) بصفر انحراف وصفر أيتام!
    const [empAfterTerm] = await db
      .select()
      .from(s.employees)
      .where(eq(s.employees.id, employeeId));
    const advBalAfterTerm = await hrCaller.payroll.advanceBalance({
      employeeId,
    });
    const statTb = await ownerCaller.statutoryAccounting.trialBalance({
      from: "2026-12-01",
      to: today,
    });
    const finPos = await accountantCaller.reports.financialPosition({
      asOf: today,
    });
    const integrity = await verifySystemIntegrityAndZeroOrphans(
      await currentReportingMonth(),
    );

    expect(empAfterTerm.employmentStatus).toBe("terminated");
    expect(empAfterTerm.isActive).toBe(false);
    expect(advBalAfterTerm.balance).toBe("0.00");
    expect(finPos.employeeAdvanceReceivable).toBe("0.00");
    expect(statTb.available).toBe(true);
    if (statTb.available) {
      expect(statTb.totals.difference).toBe("0.00");
    }
    expect(integrity.imbalancedJournals).toBe(0);
    expect(integrity.reconcileSummary.employeeAdvancesDriftCount).toBe(0);
    expect(integrity.reconcileSummary.doubleEntryImbalancedCount).toBe(0);

    evidence.record({
      chain: "H2R",
      scenario: "5A — المسار الرئيسي (إنهاء الخدمة / التقاعد والتسوية الختامية)",
      pathType: "HAPPY",
      stepNo: 5,
      businessAction:
        "فحص براءة الذمة، احتساب مخالصة التقاعد (أجر الشهر الأخير + مكافأة نهاية الخدمة 500,000 + بدل إجازات 100,000 - استرداد السلفة 100,000) واعتمادها وصرفها من الخزينة",
      actorName: "مسؤول HR (نور) -> المالك العام (علي)",
      actorRole: "hr -> owner",
      expected:
        "حجب الاعتماد النهائي عن HR، صرف سند تسوية نهاية الخدمة عبر المالك، تحول الموظف إلى terminated، وتصفير سلف الموظفين إلى 0.00 د.ع",
      actual: `اكتملت تسوية التقاعد #${termCompleted.id} بسند صرف ${termCompleted.settlementVoucher?.voucherNumber}، حالة الموظف = ${empAfterTerm.employmentStatus}، رصيد السلفة = ${advBalAfterTerm.balance} د.ع، فرق ميزان المراجعة = 0.00، انحراف الأستاذ = 0`,
      documentRefs: [
        `TERM-${termCompleted.id}`,
        termCompleted.settlementVoucher?.voucherNumber ?? "VCH-TERM",
      ],
      passed: true,
    });
  }, 180_000);
});
