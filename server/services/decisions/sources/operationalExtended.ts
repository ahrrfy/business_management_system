/**
 * مصادرُ القرار التشغيلية الإضافية الموصولة بصندوق «مطلوب مني الآن» (MyWork):
 * - استثناء العدّ اليومي الفائت للخزينة (حسم مباشر APPROVE / REJECT)
 * - دورات الرواتب بوضع المسودة للمالك
 * - جلسات الجرد بوضع المراجعة والاعتماد
 * - طلبات ردّ خسارة البطاقات الرقمية المعلّقة
 * - قرارات العقوبات وعقود الموظفين بوضع المسودة (OPEN_ONLY)
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  branches,
  cashMissedDailyCountExceptions,
  digitalSaleDetails,
  employeeContracts,
  employeePenalties,
  employees,
  invoices,
  payrollRuns,
  stocktakeSessions,
} from "../../../../drizzle/schema";
import { decideMissedDailyCountException } from "../../cash/missedDailyCountException";
import { requireDb } from "../../tx";
import { serviceActor } from "../gate";
import { buildRow, decided, decisionKeyFor, defaultMessage, outcomeFor, statusOf } from "../rows";
import type { DecisionSource } from "../types";
import { reportScan, scanAfter, scanPosition } from "../scan";
import { branchNames, freshnessFrom, ids, scopeBranch, sodHidden, userNames } from "./common";

// ───────────────────── ١) استثناء العدّ اليومي الفائت للنقد ─────────────────────

export const missedDailyCountSource: DecisionSource = {
  key: "cash.missedDailyCount",
  kinds: ["cash.missedDailyCount.decide"],
  gate: { type: "MODULE", moduleKey: "treasury", roles: ["manager", "accountant"] },
  supportedActions: ["APPROVE", "REJECT"],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 200;
    const rawRows = await db
      .select()
      .from(cashMissedDailyCountExceptions)
      .where(
        and(
          eq(cashMissedDailyCountExceptions.status, "PENDING"),
          branchId == null ? undefined : eq(cashMissedDailyCountExceptions.branchId, branchId),
          scanAfter(cashMissedDailyCountExceptions.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(cashMissedDailyCountExceptions.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const bNames = await branchNames(db, ids(rows.map((r) => r.branchId)));
    const uNames = await userNames(db, ids(rows.map((r) => r.requestedByUserId)));
    return rows
      .filter((r) => !sodHidden({ blocked: [r.requestedByUserId], actor, trigger: "ERASE_EFFECT" }))
      .map((r) =>
        buildRow(
          {
            kind: "cash.missedDailyCount.decide",
            id: Number(r.id),
            title: `استثناء عد يومي فائت · ${r.businessDate}`,
            branchId: Number(r.branchId),
            branchName: bNames.get(Number(r.branchId)) ?? null,
            requestedBy: Number(r.requestedByUserId),
            requestedByName: uNames.get(Number(r.requestedByUserId)) ?? null,
            requestedAt: r.requestedAt,
            reason: r.reason,
            expectedVersion: Number(r.version),
            summaryItems: [
              { label: `تاريخ العمل الفائت: ${r.businessDate}` },
              { label: `تاريخ مطابقة الترحيل: ${r.carryForwardBusinessDate}` },
            ],
            trigger: "ERASE_EFFECT",
          },
          scope.now,
        ),
      );
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: cashMissedDailyCountExceptions.status })
            .from(cashMissedDailyCountExceptions)
            .where(eq(cashMissedDailyCountExceptions.id, id))
            .limit(1)
        )[0]?.status,
      ["PENDING"],
    ),
  async decide(input, actor) {
    const subject = `استثناء العد اليومي الفائت رقم ${input.id}`;
    const rawNote = (input.reason ?? "").trim();
    const note =
      rawNote.length >= 10
        ? rawNote
        : input.action === "REJECT"
          ? `رفض استثناء العد اليومي الفائت: ${rawNote || "قرار مراجعة"}`
          : `اعتماد استثناء العد اليومي الفائت من صندوق القرار${rawNote ? `: ${rawNote}` : ""}`;
    const res = await decideMissedDailyCountException(
      {
        exceptionId: input.id,
        expectedVersion: input.expectedVersion ?? 1,
        decision: input.action === "REJECT" ? "REJECTED" : "APPROVED",
        note: note.slice(0, 500),
        clientRequestId: decisionKeyFor(input.clientRequestId),
      },
      serviceActor(actor),
      {
        userId: actor.userId,
        branchId: actor.branchId,
        screenPath: "/my-work",
      },
    );
    const outcome = outcomeFor(input.action, statusOf(res));
    return decided(input, outcome, defaultMessage(outcome, subject));
  },
};

// ───────────────────── ٢) دورات الرواتب بانتظار اعتماد المالك ─────────────────────

export const payrollRunOpenSource: DecisionSource = {
  key: "payroll.run",
  kinds: ["payroll.run.approve"],
  gate: { type: "OWNER", moduleKey: "hr" },
  supportedActions: [],
  async list(actor, scope) {
    if (!actor.isOwner) return [];
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select()
      .from(payrollRuns)
      .where(
        and(
          eq(payrollRuns.status, "draft"),
          branchId == null ? undefined : eq(payrollRuns.branchId, branchId),
          scanAfter(payrollRuns.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(payrollRuns.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const bNames = await branchNames(db, ids(rows.map((r) => r.branchId)));
    return rows.map((r) =>
      buildRow(
        {
          kind: "payroll.run.approve",
          id: Number(r.id),
          title: `دورة رواتب مسودة · ${r.period}`,
          amount: r.totalNet,
          branchId: r.branchId == null ? null : Number(r.branchId),
          branchName: r.branchId == null ? "كل الفروع" : (bNames.get(Number(r.branchId)) ?? null),
          requestedBy: null,
          requestedByName: null,
          requestedAt: r.createdAt,
          allowedActions: [],
          rejectReason: "NOT_SUPPORTED",
          openActionLabel: "مراجعة واعتماد مسير الرواتب",
          summaryItems: [
            { label: `الشهر: ${r.period}` },
            { label: `عدد الموظفين: ${r.employeeCount}` },
            { label: "صافي الرواتب", unitPrice: r.totalNet },
          ],
        },
        scope.now,
      ),
    );
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: payrollRuns.status })
            .from(payrollRuns)
            .where(eq(payrollRuns.id, id))
            .limit(1)
        )[0]?.status,
      ["draft"],
    ),
  async decide() {
    throw new Error("OPEN_ONLY source");
  },
};

// ───────────────────── ٣) جلسات الجرد بوضع المراجعة والاعتماد ─────────────────────

export const stocktakeSessionOpenSource: DecisionSource = {
  key: "stocktake.session",
  kinds: ["stocktake.session.approve"],
  gate: { type: "MODULE", moduleKey: "inventory", roles: ["manager"] },
  supportedActions: [],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select()
      .from(stocktakeSessions)
      .where(
        and(
          eq(stocktakeSessions.status, "REVIEW"),
          branchId == null ? undefined : eq(stocktakeSessions.branchId, branchId),
          scanAfter(stocktakeSessions.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(stocktakeSessions.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const bNames = await branchNames(db, ids(rows.map((r) => r.branchId)));
    const uNames = await userNames(db, ids(rows.map((r) => r.createdBy)));
    return rows.map((r) =>
      buildRow(
        {
          kind: "stocktake.session.approve",
          id: Number(r.id),
          title: `اعتماد جلسة جرد · ${r.code} (${r.name})`,
          branchId: Number(r.branchId),
          branchName: bNames.get(Number(r.branchId)) ?? null,
          requestedBy: r.createdBy == null ? null : Number(r.createdBy),
          requestedByName: r.createdBy == null ? null : (uNames.get(Number(r.createdBy)) ?? null),
          requestedAt: r.submittedAt ?? r.createdAt,
          allowedActions: [],
          rejectReason: "NOT_SUPPORTED",
          openActionLabel: "فتح تقرير الجرد والاعتماد",
          summaryItems: [
            { label: `رمز الجلسة: ${r.code}` },
            { label: `نطاق الجرد: ${r.scopeType}` },
          ],
        },
        scope.now,
      ),
    );
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: stocktakeSessions.status })
            .from(stocktakeSessions)
            .where(eq(stocktakeSessions.id, id))
            .limit(1)
        )[0]?.status,
      ["REVIEW"],
    ),
  async decide() {
    throw new Error("OPEN_ONLY source");
  },
};

// ───────────────────── ٤) طلبات ردّ خسارة البطاقات الرقمية المعلّقة ─────────────────────

export const digitalCardLossRefundOpenSource: DecisionSource = {
  key: "digitalCards.lossRefund",
  kinds: ["digitalCards.lossRefund.approve", "digitalCards.lossRefund.reject"],
  gate: { type: "MODULE", moduleKey: "digital_cards", roles: ["manager"] },
  supportedActions: [],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select({
        invoiceId: digitalSaleDetails.invoiceId,
        invoiceNumber: invoices.invoiceNumber,
        branchId: invoices.branchId,
        requestedBy: sql<number | null>`MIN(${digitalSaleDetails.lossRefundRequestedBy})`,
        requestedAt: sql<Date | null>`MIN(${digitalSaleDetails.lossRefundRequestedAt})`,
        reason: sql<string | null>`MAX(${digitalSaleDetails.lossRefundReason})`,
        totalLoss: sql<string>`COALESCE(SUM(${digitalSaleDetails.sellPriceSnapshot}), 0)`,
        cardCount: sql<number>`COUNT(*)`,
      })
      .from(digitalSaleDetails)
      .innerJoin(invoices, eq(invoices.id, digitalSaleDetails.invoiceId))
      .where(
        and(
          eq(digitalSaleDetails.fulfillmentStatus, "LOSS_REFUND_PENDING"),
          branchId == null ? undefined : eq(invoices.branchId, branchId),
          scanAfter(digitalSaleDetails.invoiceId, scanPosition(scope)),
        ),
      )
      .groupBy(digitalSaleDetails.invoiceId, invoices.invoiceNumber, invoices.branchId)
      .orderBy(asc(digitalSaleDetails.invoiceId))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.invoiceId) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const bNames = await branchNames(db, ids(rows.map((r) => r.branchId)));
    const uNames = await userNames(db, ids(rows.map((r) => r.requestedBy)));
    return rows
      .filter((r) => !sodHidden({ blocked: [r.requestedBy], actor, trigger: "MONEY_OUT" }))
      .map((r) =>
        buildRow(
          {
            kind: "digitalCards.lossRefund.approve",
            id: Number(r.invoiceId),
            title: `رد خسارة بطاقة رقمية · فاتورة ${r.invoiceNumber}`,
            amount: r.totalLoss,
            branchId: Number(r.branchId),
            branchName: bNames.get(Number(r.branchId)) ?? null,
            requestedBy: r.requestedBy == null ? null : Number(r.requestedBy),
            requestedByName: r.requestedBy == null ? null : (uNames.get(Number(r.requestedBy)) ?? null),
            requestedAt: r.requestedAt ?? scope.now,
            reason: r.reason ?? undefined,
            allowedActions: [],
            rejectReason: "NOT_SUPPORTED",
            openActionLabel: "فتح الفاتورة وحسم رد الخسارة",
            summaryItems: [
              { label: `عدد البطاقات المعلقة: ${r.cardCount}` },
              { label: "اجمالي مبلغ الرد", unitPrice: r.totalLoss },
            ],
          },
          scope.now,
        ),
      );
  },
  freshness: (invoiceId) =>
    freshnessFrom(
      async () => {
        const [pending] = await requireDb()
          .select({ id: digitalSaleDetails.id })
          .from(digitalSaleDetails)
          .where(
            and(
              eq(digitalSaleDetails.invoiceId, invoiceId),
              eq(digitalSaleDetails.fulfillmentStatus, "LOSS_REFUND_PENDING"),
            ),
          )
          .limit(1);
        return pending ? "PENDING" : "DECIDED";
      },
      ["PENDING"],
    ),
  async decide() {
    throw new Error("OPEN_ONLY source");
  },
};

// ───────────────────── ٥) عقوبات وعقود الموظفين بانتظار الاعتماد ─────────────────────

export const hrPenaltyOpenSource: DecisionSource = {
  key: "hrEnterprise.penalty",
  kinds: ["hrEnterprise.penalty.approve"],
  gate: { type: "MODULE_MAP", moduleKey: "hr", branchScoped: true },
  supportedActions: [],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select({
        penalty: employeePenalties,
        firstName: employees.firstName,
        lastName: employees.lastName,
        branchName: branches.name,
      })
      .from(employeePenalties)
      .innerJoin(employees, eq(employees.id, employeePenalties.employeeId))
      .leftJoin(branches, eq(branches.id, employeePenalties.branchId))
      .where(
        and(
          eq(employeePenalties.status, "DRAFT"),
          branchId == null ? undefined : eq(employeePenalties.branchId, branchId),
          scanAfter(employeePenalties.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(employeePenalties.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.penalty.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const uNames = await userNames(db, ids(rows.map((r) => r.penalty.createdById)));
    return rows.map(({ penalty, firstName, lastName, branchName }) => {
      const empName = [firstName, lastName].filter(Boolean).join(" ");
      return buildRow(
        {
          kind: "hrEnterprise.penalty.approve",
          id: Number(penalty.id),
          hrefId: Number(penalty.employeeId),
          title: `اعتماد عقوبة ادارية · ${empName}`,
          party: empName,
          amount: penalty.deductionAmount,
          branchId: penalty.branchId == null ? null : Number(penalty.branchId),
          branchName: branchName ?? null,
          requestedBy: Number(penalty.createdById),
          requestedByName: uNames.get(Number(penalty.createdById)) ?? null,
          requestedAt: penalty.createdAt,
          reason: penalty.reason,
          allowedActions: [],
          rejectReason: "NOT_SUPPORTED",
          openActionLabel: "فتح ملف الموظف والاعتماد",
          summaryItems: [
            { label: `نوع العقوبة: ${penalty.penaltyType}` },
            { label: "مبلغ الاستقطاع", unitPrice: penalty.deductionAmount },
          ],
        },
        scope.now,
      );
    });
  },
  freshness: async () => "PENDING",
  async decide() {
    throw new Error("OPEN_ONLY source");
  },
};

export const hrContractOpenSource: DecisionSource = {
  key: "hrEnterprise.contract",
  kinds: ["hrEnterprise.contract.approve"],
  gate: { type: "MODULE_MAP", moduleKey: "hr", branchScoped: true },
  supportedActions: [],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const db = requireDb();
    const LIMIT = 100;
    const rawRows = await db
      .select({
        contract: employeeContracts,
        firstName: employees.firstName,
        lastName: employees.lastName,
        branchName: branches.name,
      })
      .from(employeeContracts)
      .innerJoin(employees, eq(employees.id, employeeContracts.employeeId))
      .leftJoin(branches, eq(branches.id, employeeContracts.branchId))
      .where(
        and(
          eq(employeeContracts.status, "DRAFT"),
          isNull(employeeContracts.approvedAt),
          branchId == null ? undefined : eq(employeeContracts.branchId, branchId),
          scanAfter(employeeContracts.id, scanPosition(scope)),
        ),
      )
      .orderBy(asc(employeeContracts.id))
      .limit(LIMIT + 1);
    const hasMore = rawRows.length > LIMIT;
    const rows = hasMore ? rawRows.slice(0, LIMIT) : rawRows;
    reportScan(scope, rows.map((r) => ({ id: Number(r.contract.id) })), LIMIT, { hasMore });
    if (!rows.length) return [];
    const uNames = await userNames(db, ids(rows.map((r) => r.contract.createdById)));
    return rows.map(({ contract, firstName, lastName, branchName }) => {
      const empName = [firstName, lastName].filter(Boolean).join(" ");
      return buildRow(
        {
          kind: "hrEnterprise.contract.approve",
          id: Number(contract.id),
          hrefId: Number(contract.employeeId),
          title: `اعتماد عقد عمل · ${empName}`,
          party: empName,
          amount: contract.basicSalary ?? "0.00",
          branchId: contract.branchId == null ? null : Number(contract.branchId),
          branchName: branchName ?? null,
          requestedBy: Number(contract.createdById),
          requestedByName: uNames.get(Number(contract.createdById)) ?? null,
          requestedAt: contract.createdAt,
          allowedActions: [],
          rejectReason: "NOT_SUPPORTED",
          openActionLabel: "فتح ملف الموظف والاعتماد",
          summaryItems: [
            { label: `نوع العقد: ${contract.contractType}` },
            { label: `تاريخ المباشرة: ${contract.startDate}` },
          ],
        },
        scope.now,
      );
    });
  },
  freshness: async () => "PENDING",
  async decide() {
    throw new Error("OPEN_ONLY source");
  },
};

export const EXTENDED_OPERATIONAL_SOURCES: readonly DecisionSource[] = [
  missedDailyCountSource,
  payrollRunOpenSource,
  stocktakeSessionOpenSource,
  digitalCardLossRefundOpenSource,
  hrPenaltyOpenSource,
  hrContractOpenSource,
];
