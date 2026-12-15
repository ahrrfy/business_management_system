import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { eq } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { isQuantity, quantityDecimal } from "@shared/quantity";
import { splitWorkOrderMaterialValue } from "@shared/workOrderMaterialCost";
import { workOrderMaterials, workOrders } from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { createPostingIntent, creditLine, debitLine } from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { lockEconomicInventoryScope, readEconomicVariant } from "../inventory/economicOwnership";
import { applyValuedInboundMovement } from "../inventoryService";
import { postEntry } from "../ledgerService";
import { money, round2 } from "../money";
import type { Actor } from "../tx";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { assertNoLiveConsignment, assertWorkOrderBranch, loadWorkOrder } from "./helpers";
import type { ApprovedWorkOrderControl } from "./update";

export interface ReopenStatusMaterialDecision {
  workOrderMaterialId: number;
  returnBase: number | string;
  wasteBase: number | string;
}

export interface ReopenWorkOrderStatusInput {
  workOrderId: number;
  expectedVersion: number;
  targetStatus: "IN_PROGRESS" | "RECEIVED";
  reason: string;
  clearAssignee?: boolean;
  confirmAllMaterialsReturnedUsable?: boolean;
  materials?: ReopenStatusMaterialDecision[] | null;
}

/**
 * تراجع محكوم في مرحلة أمر الشغل (READY -> IN_PROGRESS، أو IN_PROGRESS -> RECEIVED)
 * دون إلغاء الأمر أو فقدان عربونه. يشترط عدم صدور فاتورة وعدم وجود إرسالية حية.
 */
export async function reopenWorkOrderStatusInTx(
  tx: Tx,
  input: ReopenWorkOrderStatusInput,
  actor: Actor & { role?: string; isOwner?: boolean },
  control: ApprovedWorkOrderControl = {},
) {
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب تراجع مرحلة أمر الشغل مطلوب",
        why: "يجب كتابة سبب واضح (3-500 محرف) لتوثيق إعادة فتح المرحلة",
        doThis: "اكتب سبب التراجع ثم أعد المحاولة",
      }),
    });
  }
  if (control.approvedControlRequestId == null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تراجع حالة أمر الشغل يتطلب طلب تحكّم معتمداً",
        why: "إعادة المرحلة للخلف تمسّ سير الإنتاج أو رصيد WIP وتخضع لموافقة المدير/المالك",
        doThis: "أرسل طلب تراجع حالة (REOPEN_STATUS) لاعتماده",
      }),
    });
  }

  const wo = await loadWorkOrder(tx, input.workOrderId);
  assertWorkOrderBranch(wo, actor);
  if (Number(wo.version) !== Number(input.expectedVersion)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّر أمر الشغل قبل اعتماد تراجع المرحلة",
        why: "تم تعديل الأمر في شاشة أخرى منذ تقديم الطلب",
        doThis: "حدّث الصفحة وقدّم طلباً جديداً بالنسخة الحالية",
      }),
    });
  }
  if (wo.invoiceId != null) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن تراجع المرحلة لأمر شغل مفوتر",
        why: `صدرت فاتورة لهذا الأمر (#${wo.invoiceId})`,
        doThis: "استخدم «عكس التسليم وإعادة الفتح» بدلاً من تراجع الحالة",
      }),
    });
  }
  await assertNoLiveConsignment(tx, Number(wo.id), "reclassify");

  const fromStatus = wo.status;
  const toStatus = input.targetStatus;
  const allowed =
    (fromStatus === "READY" && toStatus === "IN_PROGRESS") ||
    (fromStatus === "IN_PROGRESS" && toStatus === "RECEIVED");
  if (!allowed) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "انتقال التراجع غير مدعوم لهذه المرحلة",
        why: `الأمر حالياً في مرحلة «${fromStatus}» والمطلوب «${toStatus}» — المسارات المسموحة: READY ← IN_PROGRESS و IN_PROGRESS ← RECEIVED`,
        doThis: fromStatus === "READY" && toStatus === "RECEIVED"
          ? "أعد الأمر إلى قيد التنفيذ أولاً ثم إلى الاستلام، أو نفّذ التعديل المطلوب مباشرةً"
          : "راجع المرحلة الحالية للأمر قبل إرسال الطلب",
      }),
    });
  }

  if (fromStatus === "READY" && toStatus === "IN_PROGRESS") {
    await tx
      .update(workOrders)
      .set({
        status: "IN_PROGRESS",
        workSeconds: null,
      })
      .where(eq(workOrders.id, Number(wo.id)));
  } else {
    // IN_PROGRESS -> RECEIVED: عكس استهلاك الخامات وWIP بنفس قاعدة cancel.ts (راجع + هدر = المستهلك)
    const mats = await tx
      .select()
      .from(workOrderMaterials)
      .where(eq(workOrderMaterials.workOrderId, Number(wo.id)))
      .for("update");

    if (mats.length > 0) {
      const explicit = input.materials ?? [];
      const decisions = new Map<number, { returnBase: number; wasteBase: number }>();
      if (explicit.length === 0 && input.confirmAllMaterialsReturnedUsable !== true) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر إرجاع أمر الشغل ${wo.orderNumber} إلى الاستلام`,
            why: `يحتوي الأمر على ${mats.length} سطر خامة مستهلكة دون قرار صريح بمصيرها (راجع/تالف)`,
            doThis: "حدّد الكمية الراجعة الصالحة والكمية التالفة لكل مادة، أو أكّد عودة جميع المواد صالحة",
          }),
        });
      }
      for (const d of explicit) {
        const mid = Number(d.workOrderMaterialId);
        const row = mats.find((m) => Number(m.id) === mid);
        if (!row) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "قرار خامة يشير إلى سطر غير موجود في أمر الشغل",
              why: `السطر #${mid} غير موجود ضمن خامات الأمر ${wo.orderNumber}`,
              doThis: "حدّث الصفحة وأعد إرسال قرار الخامات",
            }),
          });
        }
        const ret = Number(d.returnBase);
        const waste = Number(d.wasteBase);
        if (!isQuantity(ret) || !isQuantity(waste) || ret < 0 || waste < 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "كمية الراجع أو الهدر غير صالحة",
              why: `السطر #${mid}: راجع=${d.returnBase} · هدر=${d.wasteBase}`,
              doThis: "أدخل أرقاماً غير سالبة مجموعها يساوي الكمية المستهلكة بالضبط",
            }),
          });
        }
        const consumed = Number(row.baseQuantity);
        if (!quantityDecimal(ret).plus(waste).eq(consumed)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "مجموع الراجع والهدر لا يساوي الكمية المستهلكة",
              why: `في السطر #${mid}: ${ret} + ${waste} ≠ ${consumed}`,
              doThis: `اضبط الراجع والهدر ليبلغ مجموعهما ${consumed} بالضبط`,
            }),
          });
        }
        decisions.set(mid, { returnBase: ret, wasteBase: waste });
      }
      if (explicit.length > 0 && mats.some((m) => !decisions.has(Number(m.id)))) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "قرار الخامات ناقص",
            why: "يجب تحديد مصير كل سطر خامة مستهلك قبل الإرجاع للاستلام",
            doThis: "أكمل إدخال الراجع والهدر لجميع الخامات ثم أعد الإرسال",
          }),
        });
      }

      const variantIds = Array.from(new Set(mats.map((m) => Number(m.variantId)))).sort((a, b) => a - b);
      const scope = await lockEconomicInventoryScope(tx, variantIds);
      const nonStockVariants = new Set<number>();
      for (const vid of variantIds) {
        const cur = await readEconomicVariant(tx, scope, vid);
        if (cur.product.isService || cur.product.isBundle) nonStockVariants.add(vid);
      }

      let returnedCost = money(0);
      const returnedByVariant = new Map<number, { quantity: number; value: Decimal }>();
      for (const m of mats) {
        const vid = Number(m.variantId);
        const isNonStock = nonStockVariants.has(vid);
        const consumed = Number(m.baseQuantity);
        const dec = decisions.get(Number(m.id)) ?? { returnBase: consumed, wasteBase: 0 };
        if (!isNonStock && dec.returnBase > 0) {
          const split = splitWorkOrderMaterialValue(m, dec.returnBase);
          returnedCost = returnedCost.plus(split.returnedValue);
          const prev = returnedByVariant.get(vid) ?? { quantity: 0, value: money(0) };
          returnedByVariant.set(vid, {
            quantity: Number(quantityDecimal(prev.quantity).plus(dec.returnBase).toFixed(4)),
            value: round2(prev.value.plus(split.returnedValue)),
          });
        }
        // إعادة سطر المادة لحالة ما قبل البدء (unitCost=0) كي يُعاد احتساب تكلفته عند البدء القادم
        await tx
          .update(workOrderMaterials)
          .set({ unitCost: "0.00", lineCost: "0.00" })
          .where(eq(workOrderMaterials.id, Number(m.id)));
      }
      returnedCost = round2(returnedCost);
      for (const [variantId, returned] of Array.from(returnedByVariant.entries()).sort((a, b) => a[0] - b[0])) {
        await applyValuedInboundMovement(tx, {
          variantId,
          branchId: Number(wo.branchId),
          baseQuantity: returned.quantity,
          historicalValue: returned.value,
          referenceType: "WORK_ORDER_CANCEL",
          referenceId: Number(wo.id),
          documentNumber: wo.orderNumber,
          createdBy: actor.userId,
        });
      }

      const materialsCost = round2(money(wo.materialsCost ?? "0"));
      const wastedCost = round2(Decimal.max(0, materialsCost.minus(returnedCost)));
      if (returnedCost.gt(0)) {
        await postEntry(tx, {
          entryType: "ADJUST",
          dedupeKey: `WO-WIP-REOPEN:${Number(wo.id)}:c${control.approvedControlRequestId}`,
          branchId: Number(wo.branchId),
          cost: returnedCost,
          amount: returnedCost,
          notes: `عكس إنتاج تحت التشغيل لتراجع أمر الشغل ${wo.orderNumber} إلى الاستلام`,
          postingIntent: createPostingIntent(
            "ADJUST_WIP_CANCEL",
            "ADJUST",
            [debitLine("INVENTORY", returnedCost), creditLine("WORK_IN_PROGRESS", returnedCost)],
            { roleDebits: { INVENTORY: returnedCost }, roleCredits: { WORK_IN_PROGRESS: returnedCost } },
          ),
          postingSourceComponents: {
            roleDebits: { INVENTORY: returnedCost },
            roleCredits: { WORK_IN_PROGRESS: returnedCost },
          },
        });
      }
      if (wastedCost.gt(0)) {
        await postEntry(tx, {
          entryType: "ADJUST",
          dedupeKey: `WO-WIP-REOPEN-WASTE:${Number(wo.id)}:c${control.approvedControlRequestId}`,
          branchId: Number(wo.branchId),
          cost: wastedCost,
          profit: wastedCost.neg(),
          amount: wastedCost,
          notes: `هدر خامة عند تراجع أمر الشغل ${wo.orderNumber} إلى الاستلام`,
          postingIntent: createPostingIntent(
            "ADJUST_WIP_WASTE",
            "ADJUST",
            [debitLine("LOSSES", wastedCost), creditLine("WORK_IN_PROGRESS", wastedCost)],
            { roleDebits: { LOSSES: wastedCost }, roleCredits: { WORK_IN_PROGRESS: wastedCost } },
          ),
          postingSourceComponents: {
            roleDebits: { LOSSES: wastedCost },
            roleCredits: { WORK_IN_PROGRESS: wastedCost },
          },
        });
      }
    }

    await tx
      .update(workOrders)
      .set({
        status: "RECEIVED",
        materialsCost: "0.00",
        workStartedAt: null,
        workSeconds: 0,
        ...(input.clearAssignee ? { assignedTo: null } : {}),
      })
      .where(eq(workOrders.id, Number(wo.id)));
  }

  await recordWorkOrderEvent(tx, {
    workOrderId: Number(wo.id),
    eventType: "STATUS_REOPENED",
    fromStatus,
    toStatus,
    payload: {
      reason,
      controlRequestId: control.approvedControlRequestId,
      clearAssignee: Boolean(input.clearAssignee),
    },
    actorUserId: actor.userId,
    branchId: Number(wo.branchId),
    seq: `control-${control.approvedControlRequestId}-${fromStatus}-to-${toStatus}`,
  });

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: Number(wo.branchId) },
    {
      action: "workOrder.reopenStatus",
      entityType: "workOrder",
      entityId: Number(wo.id),
      branchId: Number(wo.branchId),
      oldValue: { status: fromStatus },
      newValue: { status: toStatus, reason, controlRequestId: control.approvedControlRequestId },
    },
  );

  return {
    workOrderId: Number(wo.id),
    fromStatus,
    toStatus,
    version: Number(wo.version) + 1,
  };
}
