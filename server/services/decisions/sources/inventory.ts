/**
 * مصادرُ المخزون: تسويةُ الرصيد وإعادةُ تقييم التكلفة — بوّابة `inventoryManagerProcedure`
 * (`moduleProcedure(["manager"], "inventory", "FULL")`)، والحسمُ بدوالّ الخدمة نفسها.
 */
import { reportScan, scanAfter, scanPosition } from "../scan";
import { and, asc, eq, ne, notExists } from "drizzle-orm";
import { costRevaluationApprovalTrigger, stockAdjustmentApprovalTrigger } from "@shared/approvalTriggers";
import {
  COST_WAVE_MIN_REASON_LENGTH,
  COST_WAVE_REQUIRED_APPROVALS,
  COST_WAVE_PURPOSE_LABELS,
  COST_WAVE_RULE_LABELS,
} from "@shared/costWave";
import { decisionSubkindLabel } from "@shared/decisionRegistry";
import { canViewOperationData } from "@shared/operationPermissions";
import {
  costRevaluationRequests,
  costUpdateWaves,
  costUpdateWaveApprovals,
  stockAdjustmentRequests,
  users,
} from "../../../../drizzle/schema";
import {
  approveStockAdjustment,
  listStockAdjustmentRequests,
  rejectStockAdjustment,
} from "../../inventory/adjustmentApproval";
import {
  approveCostRevaluation,
  listCostRevaluations,
  rejectCostRevaluation,
} from "../../inventory/costRevaluationRequest";
import {
  approveCostWave,
  rejectCostWave,
} from "../../inventory/costWaveService";
import { requireDb } from "../../tx";
import { serviceActor } from "../gate";
import { buildRow, decided, defaultMessage, itemLabel } from "../rows";
import type { DecisionSource } from "../types";
import { branchNames, freshnessFrom, ids, scopeBranch, sodHidden, variantLabels } from "./common";
import { variantDescriptor } from "@shared/variantDisplay";

const STOCK_ADJUSTMENT_REASON_LABELS: Readonly<Record<string, string>> = {
  STOCK_TAKE: "جرد",
  DAMAGE: "تالف",
  LOSS: "فقد",
  THEFT: "سرقة",
  SAMPLE: "عينة",
  INTERNAL_USE: "استخدام داخلي",
  GIFT: "إهداء",
  CORRECTION: "تصحيح",
  OTHER: "أخرى",
};

/**
 * [`inventoryRouter.ts:430`](../../../routers/inventoryRouter.ts) ⇐ `approveStockAdjustment`.
 * فصلُ المهام في الخدمة: الطالب لا يعتمد طلبه إلّا إن كان admin (`assertIndependentInventoryReviewer`).
 */
export const stockAdjustmentSource: DecisionSource = {
  key: "inventory.adjustment",
  kinds: ["inventory.adjustment.approve", "inventory.adjustment.reject"],
  gate: { type: "MODULE", moduleKey: "inventory", roles: ["manager"] },
  supportedActions: ["APPROVE", "REJECT"],
  async list(actor, scope) {
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const rows = await listStockAdjustmentRequests({ branchId, status: "PENDING_APPROVAL", order: "ASC", scan: scanPosition(scope) });
    reportScan(scope, rows, 500);
    const names = await branchNames(requireDb(), ids(rows.map((r) => r.branchId)));
    return rows
      .filter((r) => !sodHidden({ blocked: [r.createdBy], actor, adminExempt: true, trigger: "ERASE_EFFECT" }))
      .map((r) => {
        const current = Number(r.currentQuantity ?? r.expectedQuantity ?? 0);
        const target = Number(r.targetQuantity);
        const variantText =
          variantDescriptor({
            productName: r.productName,
            variantName: r.variantName,
            color: r.color,
            size: r.size,
            variantKind: r.variantKind,
            sku: r.sku,
          }) ||
          r.variantName ||
          null;
        return buildRow(
          {
            kind: "inventory.adjustment.approve",
            id: Number(r.id),
            title: `تسوية مخزون · ${itemLabel([r.productName, variantText, r.sku])}`,
            subkind: r.reason ? (STOCK_ADJUSTMENT_REASON_LABELS[String(r.reason)] ?? String(r.reason)) : null,
            branchId: Number(r.branchId),
            branchName: names.get(Number(r.branchId)) ?? null,
            requestedBy: r.createdBy == null ? null : Number(r.createdBy),
            requestedByName: r.createdByName ?? null,
            requestedAt: r.createdAt,
            summaryItems: [
              {
                label: itemLabel([r.productName, variantText]),
                variant: variantText,
                colorHex: r.colorHex ?? null,
                sku: r.sku ?? null,
                qty: `${current} → ${target}`,
                unit: "بالوحدة الأساس",
              },
              { label: "الفرق", qty: target - current },
            ],
            reason: r.notes ?? null,
            trigger: stockAdjustmentApprovalTrigger("APPROVE"),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: stockAdjustmentRequests.status })
            .from(stockAdjustmentRequests)
            .where(eq(stockAdjustmentRequests.id, id))
            .limit(1)
        )[0]?.status,
      ["PENDING_APPROVAL"],
    ),
  async decide(input, actor) {
    const subject = `تسوية المخزون رقم ${input.id}`;
    if (input.action === "REJECT") {
      await rejectStockAdjustment(input.id, serviceActor(actor), input.reason ?? "");
      return decided(input, "REJECTED", defaultMessage("REJECTED", subject));
    }
    const res = await approveStockAdjustment(input.id, serviceActor(actor));
    return decided(
      input,
      "EXECUTED",
      `${subject}: اعتُمدت — الرصيد الجديد ${res.newQuantity} (فرق ${res.delta > 0 ? "+" : ""}${res.delta}).`,
    );
  },
};

/**
 * [`inventoryRouter.ts:543`](../../../routers/inventoryRouter.ts) ⇐ `approveCostRevaluation`.
 * نفسُ فصل المهام المحلّيّ (الطالب لا يعتمد إلّا admin).
 */
export const costRevaluationSource: DecisionSource = {
  key: "inventory.costRevaluation",
  kinds: ["inventory.costRevaluation.approve", "inventory.costRevaluation.reject"],
  gate: { type: "MODULE", moduleKey: "inventory", roles: ["manager"] },
  supportedActions: ["APPROVE", "REJECT"],
  async list(actor, scope) {
    const visibility = actor.operationUser ?? actor;
    if (!canViewOperationData(visibility, "purchaseCost") ||
        !canViewOperationData(visibility, "profitMargin")) return [];
    const branchId = scopeBranch(actor, scope);
    if (branchId === "NONE") return [];
    const rows = await listCostRevaluations({ status: "PENDING_APPROVAL", branchId, limit: 200, order: "ASC", scan: scanPosition(scope) }, serviceActor(actor));
    reportScan(scope, rows, 200);
    const variants = await variantLabels(requireDb(), ids(rows.map((r) => r.variantId)));
    return rows
      .filter((r) => !sodHidden({ blocked: [r.createdBy], actor, adminExempt: true, trigger: "ERASE_EFFECT" }))
      .map((r) => {
        const v = variants.get(Number(r.variantId));
        const variantText = v?.descriptor || r.variantLabel || null;
        return buildRow(
          {
            kind: "inventory.costRevaluation.approve",
            id: r.id,
            title: `اعادة تقييم تكلفة · ${itemLabel([r.productName, variantText])}`,
            subkind: decisionSubkindLabel(r.purpose),
            amount: r.expectedValueDelta,
            branchId: r.branchId,
            branchName: r.branchName,
            requestedBy: r.createdBy,
            requestedByName: r.createdByName,
            requestedAt: r.createdAt,
            summaryItems: [
              {
                label: itemLabel([r.productName, variantText]),
                variant: variantText,
                colorHex: v?.colorHex ?? null,
                sku: v?.sku ?? null,
                qty: r.expectedQuantity,
                unit: "بالوحدة الأساس",
              },
              { label: "التكلفة الحالية", unitPrice: r.oldCost },
              { label: "التكلفة الجديدة", unitPrice: r.newCost },
              { label: "الكمية المتأثرة", qty: r.expectedQuantity, unit: "بالوحدة الأساس" },
            ],
            reason: r.reason,
            trigger: costRevaluationApprovalTrigger("APPROVE"),
          },
          scope.now,
        );
      });
  },
  freshness: (id) =>
    freshnessFrom(
      async () =>
        (
          await requireDb()
            .select({ status: costRevaluationRequests.status })
            .from(costRevaluationRequests)
            .where(eq(costRevaluationRequests.id, id))
            .limit(1)
        )[0]?.status,
      ["PENDING_APPROVAL"],
    ),
  async decide(input, actor) {
    const subject = `اعادة تقييم التكلفة رقم ${input.id}`;
    if (input.action === "REJECT") {
      await rejectCostRevaluation(input.id, serviceActor(actor), input.reason ?? "");
      return decided(input, "REJECTED", defaultMessage("REJECTED", subject));
    }
    const res = await approveCostRevaluation(input.id, serviceActor(actor));
    return decided(
      input,
      "EXECUTED",
      `${subject}: اعتُمدت — التكلفة الجديدة ${res.newCost} وقيود مرحلة ${res.postedEntries}.`,
    );
  },
};

/** موجات التكلفة تظهر للمعتمد المؤهل التالي فقط؛ المعتمد السابق والمنشئ مستبعدان في الخدمة. */
export const costWaveSource: DecisionSource = {
  key: "inventory.costWave",
  kinds: ["inventory.costWave.approve", "inventory.costWave.reject"],
  gate: { type: "MODULE", moduleKey: "inventory", roles: ["manager"] },
  supportedActions: ["APPROVE", "REJECT"],
  async list(actor, scope) {
    const visibility = actor.operationUser ?? actor;
    if (!canViewOperationData(visibility, "purchaseCost") ||
        !canViewOperationData(visibility, "profitMargin")) return [];
    const scopedBranch = scopeBranch(actor, scope);
    if (scopedBranch === "NONE") return [];
    // The inbox grants the selected decision, not the unrelated inventory.costWaves read RPC.
    // Mirror AWAITING_MINE identity/branch exclusions before the bounded source sample.
    const db = requireDb();
    const candidates = await db.select({ wave: costUpdateWaves, createdByName: users.name })
      .from(costUpdateWaves).leftJoin(users, eq(users.id, costUpdateWaves.createdBy))
      .where(and(eq(costUpdateWaves.status, "PENDING_APPROVAL"), ne(costUpdateWaves.createdBy, actor.userId),
        scanAfter(costUpdateWaves.id, scanPosition(scope)),
        scopedBranch == null ? undefined : eq(costUpdateWaves.branchId, scopedBranch),
        actor.crossBranch ? undefined : eq(costUpdateWaves.isCrossBranch, false),
        notExists(db.select({ id: costUpdateWaveApprovals.id }).from(costUpdateWaveApprovals).where(and(eq(costUpdateWaveApprovals.waveId, costUpdateWaves.id), eq(costUpdateWaveApprovals.approverId, actor.userId)))),
      )).orderBy(asc(costUpdateWaves.id)).limit(101);
    reportScan(scope, candidates.map(row => row.wave), 101);
    const rows = candidates.map(({ wave, createdByName }) => ({ ...wave, createdByName, requiredApprovals: COST_WAVE_REQUIRED_APPROVALS }));
    const names = await branchNames(db, ids(rows.map((row) => row.branchId)));
    return rows.map((row) =>
      buildRow(
        {
          kind: "inventory.costWave.approve",
          id: row.id,
          title: `موجة تكلفة · ${row.name}`,
          subkind: decisionSubkindLabel(row.purpose),
          amount: row.expectedValueDelta,
          branchId: row.branchId,
          branchName: names.get(Number(row.branchId)) ?? null,
          requestedBy: row.createdBy,
          requestedByName: row.createdByName,
          requestedAt: row.createdAt,
          summaryItems: [
            { label: "الغرض: " + COST_WAVE_PURPOSE_LABELS[row.purpose] },
            { label: "القاعدة: " + COST_WAVE_RULE_LABELS[row.ruleType], qty: row.changeValue },
            { label: "الاصناف المتأثرة", qty: row.itemCount },
            { label: "الأصناف المستبعدة — أسبابها وتفاصيلها في المستند", qty: row.skippedCount },
            { label: "الكمية المتأثرة", qty: row.expectedQuantity, unit: "بالوحدة الاساس" },
            { label: "قيمة المخزون قبل", unitPrice: row.inventoryValueBefore },
            { label: "قيمة المخزون بعد", unitPrice: row.inventoryValueAfter },
            { label: "تقدم الاعتماد", qty: `${row.approvalCount} من ${row.requiredApprovals}` },
          ],
          reason: row.reason,
          reasonMinLength: COST_WAVE_MIN_REASON_LENGTH,
          approveBlockedReason: "اعتماد موجة التكلفة متاح من شاشة التفاصيل فقط بعد مراجعة الأصناف المستبعدة وأسبابها.",
          openActionLabel: "مراجعة التفاصيل والاعتماد",
          trigger: costRevaluationApprovalTrigger("APPROVE"),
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
            .select({ status: costUpdateWaves.status })
            .from(costUpdateWaves)
            .where(eq(costUpdateWaves.id, id))
            .limit(1)
        )[0]?.status,
      ["PENDING_APPROVAL"],
    ),
  async decide(input, actor) {
    const subject = `موجة التكلفة رقم ${input.id}`;
    if (input.action === "REJECT") {
      await rejectCostWave(input.id, input.reason ?? "", serviceActor(actor));
      return decided(input, "REJECTED", defaultMessage("REJECTED", subject));
    }
    const result = await approveCostWave(input.id, serviceActor(actor));
    if (result.status === "CONFLICTED") {
      return decided(input, "STALE", `${subject}: تعارضت لقطة التكلفة أو الكمية ولم يطبق اي تغيير.`);
    }
    if (result.status === "PENDING_APPROVAL") {
      return decided(
        input,
        "REQUESTED",
        `${subject}: سُجل اعتمادك (${result.approvalCount}) وما زالت تنتظر الاعتماد المستقل التالي.`,
      );
    }
    return decided(
      input,
      "EXECUTED",
      `${subject}: اعتُمدت وطُبقت على ${result.appliedItems} صنف و${result.postedEntries ?? 0} قيد مرحلة.`,
    );
  },
};
