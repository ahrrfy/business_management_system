import { lockEconomicInventoryScope, readEconomicVariant } from "../inventory/economicOwnership";
import { addQuantities, isQuantity, subtractQuantities } from "@shared/quantity";
import { splitWorkOrderMaterialValue } from "@shared/workOrderMaterialCost";
/**
 * تحرير **بنود** أمر الشغل (المواد) — إضافةً وحذفاً وتغييرَ كمّية، قبل التسليم.
 *
 * لماذا (بلاغ المالك ١٧/٨/٢٦): «الزبائن مزاجهم متقلّب… يعدّلون على طلباتهم وفواتيرهم كثيراً»،
 * ولم يكن في النظام **أيّ** مسارٍ لإضافة منتجٍ لأمر شغلٍ أو حذفه: `updateWorkOrder` يعدّل
 * العنوان والسعر والموعد فقط، وعلَّق الأمر صراحةً بأنّ «الكمية/المواد خارج النطاق… تغييرها بعد
 * بدء التنفيذ يستلزم عكس حركة مخزون — مؤجَّل عمداً». هذا الملف يرفع ذلك التأجيل بعكسٍ صحيح.
 *
 * ⭐ العقد **تصريحيّ لا تفاضليّ**: يرسل النداء **القائمة المطلوبة كاملةً**، والخدمة تشتقّ الفرق.
 *    هذا ليس ترفاً في التصميم — هو ما يجعل العملية **idempotent بطبيعتها**: إرسال القائمة نفسها
 *    مرّتين (نقرةٌ مزدوجة، إعادة إرسالٍ على شبكةٍ متذبذبة) يُنتج فرقاً = صفر ⇒ لا حركة مخزون
 *    مكرّرة ولا قيدَ مكرّر. ومسار الاستقبال بالذات يعمل على شبكة جوّالٍ متقطّعة.
 *
 * الأثر المالي يتبع **حالة الأمر**، لأنّ لحظة الاستهلاك هي `startWorkOrder`:
 *   · `RECEIVED` (لم يبدأ): المواد بياناتٌ محضة (`unitCost="0"`، بلا حركة مخزون) ⇒ التحرير
 *     إعادةُ كتابة صفوفٍ فقط. صفر أثر على المخزون والدفتر. وهي الحالة الغالبة عملياً.
 *   · `IN_PROGRESS`/`READY` (استُهلكت المواد وتُرحّلت WIP): كل فرقٍ يقابله **حركة مخزون معاكسة**
 *     (زيادة ⇒ استهلاك إضافيّ OUT، نقص ⇒ إعادةٌ للرفّ IN) + قيد ADJUST مُكمِّل يصحّح
 *     `WORK_IN_PROGRESS` مقابل `INVENTORY` بفرق التكلفة، و`materialsCost` يُعاد حسابه.
 *   · `DELIVERED`/`CANCELLED`: مرفوض (الفاتورة صدرت أو الأمر أُغلق).
 *
 * ثوابت مستنسَخة من `startWorkOrder` عمداً (لا تُبسَّط):
 *   · ترتيب القفل: `products` ثمّ `productVariants` ثمّ `branchStock`، تصاعدياً — منع deadlock مع
 *     الشراء/WAVG والبيع.
 *   · تجميع الكمية لكل صنف قبل الحركة (صفّان لنفس الصنف = حركةٌ واحدة).
 *   · بضاعة الأمانة مرفوضة مادةً (حصّة المودِع لا تُستهلك في إنتاجنا).
 */
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import Decimal from "decimal.js";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  branchStock,
  productUnits,
  productVariants,
  products,
  workOrderMaterials,
  workOrders,
} from "../../../drizzle/schema";
import { getDb, type Tx } from "../../db";
import { barcodeAmbiguityMessage, resolveBarcodeOwnerResult } from "../catalog/barcodeAliases";
import { buildCatalogSearchOrder, buildCatalogSearchWhere } from "../catalog/search";
import { createPostingIntent, creditLine, debitLine, signedPostingLines } from "../accounting/postingEngine";
import { logAuditTx } from "../auditService";
import { applyMovement, applyValuedInboundMovement, isBundleVariant, isServiceVariant } from "../inventoryService";
import { assertStockedOwnedMaterials } from "../inventory/materialEligibility";
import { postEntry } from "../ledgerService";
import { money, round2 } from "../money";
import { assertPeriodOpen } from "../periodLockService";
import { type Actor, withTx } from "../tx";
import { assertWorkOrderBranch, loadWorkOrder } from "./helpers";
import { assertWorkOrderMaterialAvailabilityTx } from "./create";
import type { WorkOrderMaterialInput } from "./types";
import { recordWorkOrderEvent } from "../workOrderEvents";
import type { ApprovedWorkOrderControl } from "./update";

/** نفس شكل مواد الإنشاء عمداً (`{variantId, baseQuantity}`) — عقدٌ واحد للإنشاء والتحرير. */
export type { WorkOrderMaterialInput } from "./types";

export interface SetWorkOrderMaterialsInput {
  workOrderId: number;
  expectedVersion?: number;
  reason?: string;
  /** القائمة **المطلوبة كاملةً** بعد التعديل (لا الفرق) — قائمةٌ فارغة تعني «بلا مواد». */
  materials: WorkOrderMaterialInput[];
}

export interface SetWorkOrderMaterialsResult {
  workOrderId: number;
  /** هل مسّ هذا التعديل المخزون/الدفتر فعلاً (أي كان الأمر قيد التنفيذ وتغيّر شيء)؟ */
  stockAdjusted: boolean;
  materialsCost: string;
  added: Array<{ variantId: number; baseQuantity: number }>;
  removed: Array<{ variantId: number; baseQuantity: number }>;
  changed: Array<{ variantId: number; from: number; to: number }>;
}

/** يجمع الكميات لكل صنف — صفّان لنفس الصنف سطرٌ واحدٌ منطقيّاً (مرآة `startWorkOrder`). */
function aggregate(rows: Array<{ variantId: number | string; baseQuantity: number }>): Map<number, number> {
  const map = new Map<number, number>();
  for (const r of rows) {
    const vid = Number(r.variantId);
    map.set(vid, addQuantities(map.get(vid) ?? 0, r.baseQuantity));
  }
  return map;
}

export async function setWorkOrderMaterialsInTx(
  tx: Tx,
  input: SetWorkOrderMaterialsInput,
  actor: Actor & { role?: string },
  control: ApprovedWorkOrderControl = {},
): Promise<SetWorkOrderMaterialsResult> {
    const reason = input.reason?.trim() ?? "";
    if (reason.length < 3 || reason.length > 500) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "سبب تعديل المواد مطلوب (3-500 محرف)" });
    }
    if (!Number.isInteger(input.expectedVersion) || Number(input.expectedVersion) <= 0) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "نسخة أمر الشغل المتوقعة مطلوبة" });
    }
    for (const m of input.materials) {
      if (!isQuantity(m.baseQuantity) || m.baseQuantity <= 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
          what: "تعذّر تعديل كمية المادة",
          why: "كمية المادة يجب أن تكون موجبة بدقة أربع منازل عشرية كحد أقصى",
          doThis: "أدخل كمية موجبة بأربع منازل عشرية أو أقل ثم أعد الحفظ",
        }) });
      }
      if (!Number.isInteger(m.variantId) || m.variantId <= 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "صنف المادة غير صالح" });
      }
    }

    const assertEditable = (row: typeof workOrders.$inferSelect): boolean => {
      assertWorkOrderBranch(row, actor);
      if (Number(row.version) !== Number(input.expectedVersion)) {
        throw new TRPCError({ code: "CONFLICT", message: "تغيّر أمر الشغل منذ فتحه — حدّث الصفحة ثم أعد المحاولة" });
      }
      if (row.invoiceId != null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "صدرت فاتورة لهذا الأمر — لا تعدّل المواد بعد الفوترة؛ استعمل «عكس الفاتورة مع إعادة فتح الأمر» أولاً لتعديل الخامات نظامياً",
        });
      }
      if (row.status === "DELIVERED") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "الأمر مُسلَّم وصدرت فاتورته — عالِج الفرق بمرتجعٍ أو بفاتورةٍ جديدة، لا بتعديل بنوده",
        });
      }
      if (row.status === "CANCELLED") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "لا تُعدَّل بنود أمرٍ ملغى" });
      }
      // المواد لم تُستهلَك بعد إلّا بعد البدء ⇒ الأثر المخزنيّ/الدفتريّ مشروطٌ بذلك وحده.
      const isConsumed = row.status === "IN_PROGRESS" || row.status === "READY";
      if (isConsumed && control.approvedControlRequestId == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "تعديل المواد بعد بدء التنفيذ يتطلب طلباً واعتماد مديرٍ آخر",
        });
      }
      return isConsumed;
    };

    // قفل الكتالوج قبل قفل رأس أمر الشغل في المسار المباشر (RECEIVED) منعاً لدورة أقفال
    // مع `loadWorkOrderAllocatedBase` عند بدء/تعديل أمرين يتشاركان المادة نفسها بالتوازي.
    let prelockedSet: Set<number> | null = null;
    if (control.approvedControlRequestId == null) {
      const [woHint] = await tx
        .select()
        .from(workOrders)
        .where(eq(workOrders.id, input.workOrderId))
        .limit(1);
      if (!woHint) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تعديل مواد أمر الشغل",
            why: `طلب الخدمة رقم #${input.workOrderId} غير موجود`,
            doThis: "حدّث قائمة أوامر الشغل وتحقّق من رقم الطلب ثم أعد المحاولة",
          }),
        });
      }
      assertEditable(woHint);
      const preRows = await tx
        .select({ variantId: workOrderMaterials.variantId })
        .from(workOrderMaterials)
        .where(eq(workOrderMaterials.workOrderId, input.workOrderId));
      const hintBaseVariantId = woHint.baseVariantId == null ? null : Number(woHint.baseVariantId);
      const hintEffective =
        woHint.baseConsumesInventory === false && hintBaseVariantId != null
          ? input.materials.filter((m) => Number(m.variantId) !== hintBaseVariantId)
          : input.materials;
      const prelockIds = Array.from(
        new Set([
          ...preRows.map((r) => Number(r.variantId)),
          ...hintEffective.map((m) => Number(m.variantId)),
        ]),
      ).sort((a, b) => a - b);
      await lockEconomicInventoryScope(tx, prelockIds);
      prelockedSet = new Set(prelockIds);
    }

    const wo = await loadWorkOrder(tx, input.workOrderId);
    const consumed = assertEditable(wo);

    const currentRows = await tx
      .select({
        id: workOrderMaterials.id,
        variantId: workOrderMaterials.variantId,
        baseQuantity: workOrderMaterials.baseQuantity,
        isBaseMaterial: workOrderMaterials.isBaseMaterial,
        unitCost: workOrderMaterials.unitCost,
        lineCost: workOrderMaterials.lineCost,
      })
      .from(workOrderMaterials)
      .where(eq(workOrderMaterials.workOrderId, input.workOrderId));

    const baseVariantId = wo.baseVariantId == null ? null : Number(wo.baseVariantId);
    const baseBaseQuantity = wo.baseBaseQuantity == null ? null : Number(wo.baseBaseQuantity);

    // إن كان الأمر مصنفاً كخدمة (لا تستهلك مخزون الصنف الأساس)، نستبعد أي سطر يحمل الصنف الأساس نفسه
    // من القائمة المطلوبة تلقائياً؛ لأن صنف الخدمة لا يُخزن ولا يدخل كمادة في workOrderMaterials.
    const effectiveMaterials =
      wo.baseConsumesInventory === false && baseVariantId != null
        ? input.materials.filter((m) => Number(m.variantId) !== baseVariantId)
        : input.materials;

    const currentQty = aggregate(currentRows);
    const desiredQty = aggregate(effectiveMaterials);
    const touchedIds = Array.from(
      new Set(Array.from(currentQty.keys()).concat(Array.from(desiredQty.keys()))),
    ).sort((a, b) => a - b);
    if (prelockedSet && touchedIds.some((id) => !prelockedSet.has(id))) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تغيّر أمر الشغل منذ فتحه",
          why: "عُدّلت خامات الأمر في اللحظة نفسها من جلسة أخرى قبل تثبيت التعديل",
          doThis: "حدّث صفحة أمر الشغل لترى أحدث الخامات ثم أعد حفظ تعديلك",
        }),
      });
    }
    const scope = await lockEconomicInventoryScope(tx, touchedIds);
    const added: SetWorkOrderMaterialsResult["added"] = [];
    const removed: SetWorkOrderMaterialsResult["removed"] = [];
    const changed: SetWorkOrderMaterialsResult["changed"] = [];
    for (const vid of touchedIds) {
      const from = currentQty.get(vid) ?? 0;
      const to = desiredQty.get(vid) ?? 0;
      if (from === to) continue;
      if (from === 0) added.push({ variantId: vid, baseQuantity: to });
      else if (to === 0) removed.push({ variantId: vid, baseQuantity: from });
      else changed.push({ variantId: vid, from, to });
    }
    const hasDelta = added.length > 0 || removed.length > 0 || changed.length > 0;

    // 0363 — الصنف الأساس المادي ليس سطراً اختيارياً في وصفة الأمر: هو البضاعة التي ستظهر
    // على فاتورة التسليم. حذفُه من المواد مع إبقائه في رأس الأمر كان يفوتر منتجاً بلا خصم مخزون.
    // اللقطة الثلاثية تميّز الخدمة من المادي؛ NULL على أمر تاريخي يعني أن الحقيقة غير موثوقة،
    // لذلك يفشل التحرير مغلقاً بدلاً من تخمين تصنيف اليوم أو أول وحدة حالية.
    const markedBaseRows = currentRows.filter((row) => row.isBaseMaterial === true);
    if (baseVariantId != null && wo.baseConsumesInventory == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر تعديل مواد أمر الشغل ${wo.orderNumber}`,
          why: "الأمر تاريخي ويحمل صنفاً أساسياً بلا لقطة موثوقة لوحدته وكمّيته وهل يستهلك مخزوناً؛ وتحرير مواده قد يحذف بضاعةً ستُفوتر بلا خصم",
          doThis: "أنشئ أمراً جديداً من الصنف والوحدة الصحيحين، أو نفّذ تصحيحاً إدارياً موثّقاً للأمر التاريخي قبل تعديل مواده",
        }),
      });
    }
    if (wo.baseConsumesInventory === true) {
      const marked = markedBaseRows[0];
      if (
        baseVariantId == null ||
        !isQuantity(baseBaseQuantity) ||
        Number(baseBaseQuantity) <= 0 ||
        markedBaseRows.length !== 1 ||
        Number(marked?.variantId ?? 0) !== baseVariantId ||
        Number(marked?.baseQuantity ?? 0) < Number(baseBaseQuantity)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `تعذّر تعديل مواد أمر الشغل ${wo.orderNumber}`,
            why: "سطر الصنف الأساس المادي لا يطابق لقطة الإنشاء: يجب أن يوجد سطر حاكم واحد للصنف نفسه وبكمية لا تقل عن الحصة الأساسية",
            doThis: "أوقف التعديل واطلب من المدير تصحيح سلامة الأمر أولاً؛ لا تحذف السطر ولا تستبدله يدوياً",
          }),
        });
      }
      const desiredBaseQuantity = desiredQty.get(baseVariantId) ?? 0;
      if (desiredBaseQuantity < Number(baseBaseQuantity)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر حذف أو تخفيض الصنف الأساس من أمر الشغل ${wo.orderNumber}`,
            why: `الكمية الأساسية الملزمة ${baseBaseQuantity} وحدة أساس، والقائمة المعدّلة تُبقي ${desiredBaseQuantity} فقط؛ وهذا يفوتر الصنف الأساس من دون إخراجه كاملاً من المخزون`,
            doThis: `أبقِ الصنف رقم ${baseVariantId} بكمية لا تقل عن ${baseBaseQuantity}، وعدّل المواد الإضافية وحدها؛ ولتغيير الصنف الأساس أنشئ أمراً جديداً موثّق الوحدة`,
          }),
        });
      }
    }

    // التحرير يثبت أهلية كل مادة ستبقى بلا نقصان، حتى لو كان الطلب idempotent. أمّا مادةٌ
    // تُخفّض بعد الاستهلاك (جزئياً أو كلياً) فلا نمنع عكسها إن عُطّلت؛ نقفلها للحركة ونسمح
    // بالخمول فقط، ثم نتحقق أدناه أنها ما زالت مخزنية مملوكة كي يكون عكس الحركة وWIP حقيقياً.
    const desiredIds = Array.from(desiredQty.keys()).sort((a, b) => a - b);
    const reducedIds = consumed
      ? touchedIds.filter(
          (variantId) =>
            (desiredQty.get(variantId) ?? 0) < (currentQty.get(variantId) ?? 0),
        )
      : [];
    const checkVariantIds: number[] = [];
    for (const vid of (consumed ? touchedIds : desiredIds)) {
      const current = await readEconomicVariant(tx, scope, vid);
      const isService = current.product.isService;
      const isBundle = current.product.isBundle;
      if (isService || isBundle) {
        if ((desiredQty.get(vid) ?? 0) > 0) {
          checkVariantIds.push(vid);
        }
      } else {
        checkVariantIds.push(vid);
      }
    }
    const materialInfo = await assertStockedOwnedMaterials(
      tx,
      checkVariantIds,
      "مادة أمر الشغل",
      { allowInactiveVariantIds: reducedIds, economicScope: scope },
    );

    // ✅ idempotency طبيعيّة: نفس القائمة مرّتين ⇒ فرقٌ صفر ⇒ خروجٌ نظيف بلا حركةٍ ولا قيد.
    if (!hasDelta) {
      return {
        workOrderId: input.workOrderId,
        stockAdjusted: false,
        materialsCost: round2(money(wo.materialsCost ?? "0")).toFixed(2),
        added, removed, changed,
      };
    }

    const costMap = new Map<number, Decimal>(
      Array.from(materialInfo, ([id, material]) => [
        id,
        round2(money(material.costPrice)),
      ]),
    );
    // ── الأثر المخزنيّ/الدفتريّ — فقط بعد بدء التنفيذ ──
    let costDelta = new Decimal(0);
    if (consumed) {
      const rowsByVariant = new Map<number, typeof currentRows>();
      for (const row of currentRows) {
        const variantId = Number(row.variantId);
        const rows = rowsByVariant.get(variantId) ?? [];
        rows.push(row);
        rowsByVariant.set(variantId, rows);
      }
      for (const vid of touchedIds) {
        const from = currentQty.get(vid) ?? 0;
        const to = desiredQty.get(vid) ?? 0;
        const delta = subtractQuantities(to, from);
        if (delta === 0) continue;
        if (delta > 0) {
          // كل زيادة بعد البدء **دفعة صرف جديدة** بلقطة WAVG الحالية المقفلة أعلاه. لا نعيد
          // تسعير الكمية القديمة، ولا نطمر الدفعتين في متوسطٍ مقربٍ يضيّع تكلفة الرجوع لاحقاً.
          const issueUnitCost = costMap.get(vid);
          if (!issueUnitCost) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: `تعذر صرف زيادة خامة الصنف #${vid}`,
                why: "لم تتوفر تكلفة WAVG مثبتة وقت الصرف",
                doThis: "حدث الصفحة وراجع رصيد الصنف وتكلفته قبل إعادة المحاولة",
              }),
            });
          }
          const issuedValue = round2(issueUnitCost.times(delta));
          costDelta = costDelta.plus(issuedValue);
          await applyMovement(tx, {
          economicScope: scope,
            variantId: vid,
            branchId: Number(wo.branchId),
            baseQuantity: delta,
            movementType: "OUT",
            referenceType: "WORK_ORDER",
            referenceId: input.workOrderId,
            documentNumber: wo.orderNumber,
            createdBy: actor.userId,
            // allowBackorder يخص البيع؛ زيادة مواد أمر بدأ يجب أن تحترم الرصيد
            // والحجوزات دائماً.
            respectProductBackorder: false,
            notes: `تعديل بنود أمر الشغل ${wo.orderNumber}`,
          });
          await tx.insert(workOrderMaterials).values({
            workOrderId: input.workOrderId,
            variantId: vid,
            baseQuantity: delta,
            // حصة الصنف الأساس الحاكمة تبقى في سطر الإنشاء الوحيد؛ الزيادة دفعةٌ لاحقة.
            isBaseMaterial: false,
            unitCost: issueUnitCost.toFixed(2),
            lineCost: issuedValue.toFixed(2),
          });
        } else {
          // الردّ LIFO على دفعات الصرف الفعلية: الزيادة الأحدث تعود أولاً بتكلفتها، ثم الدفعات
          // الأقدم. سطر الصنف الأساس الحاكم يبقى أخيراً ولا ينخفض دون حصته الملزمة.
          let remaining = -delta;
          let returnedValue = money(0);
          const batches = [...(rowsByVariant.get(vid) ?? [])].sort((a, b) => {
            const baseOrder = Number(a.isBaseMaterial === true) - Number(b.isBaseMaterial === true);
            return baseOrder !== 0 ? baseOrder : Number(b.id) - Number(a.id);
          });
          for (const batch of batches) {
            if (remaining <= 0) break;
            const minimumKeep = batch.isBaseMaterial === true && wo.baseConsumesInventory === true
              ? Number(baseBaseQuantity ?? 0)
              : 0;
            const removable = Math.max(0, subtractQuantities(batch.baseQuantity, minimumKeep));
            const take = Math.min(remaining, removable);
            if (take <= 0) continue;
            let split: ReturnType<typeof splitWorkOrderMaterialValue>;
            try {
              split = splitWorkOrderMaterialValue(batch, take);
            } catch (error) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: appErrorMessage({
                  what: `تعذّر ردّ دفعة خامة الصنف #${vid}`,
                  why: error instanceof Error ? error.message : "لقطة قيمة الصرف غير صالحة",
                  doThis: "راجع دفعات الصرف وقيمها التاريخية قبل تعديل المواد؛ لا تستبدلها بتكلفة اليوم",
                }),
              });
            }
            returnedValue = returnedValue.plus(split.returnedValue);
            const nextQuantity = subtractQuantities(batch.baseQuantity, take);
            if (nextQuantity === 0) {
              await tx.delete(workOrderMaterials).where(eq(workOrderMaterials.id, Number(batch.id)));
            } else {
              await tx
                .update(workOrderMaterials)
                .set({ baseQuantity: nextQuantity, lineCost: split.remainingValue.toFixed(2) })
                .where(eq(workOrderMaterials.id, Number(batch.id)));
            }
            remaining = subtractQuantities(remaining, take);
          }
          if (remaining !== 0) {
            throw new TRPCError({
              code: "CONFLICT",
              message: appErrorMessage({
                what: `تعذّر تخفيض مادة أمر الشغل ${wo.orderNumber}`,
                why: `لم تكفِ دفعات الصرف المثبتة للصنف #${vid} لتغطية ${-delta} وحدة؛ بقيت ${remaining} بلا دفعة تكلفة تاريخية`,
                doThis: "أوقف التعديل وراجع أسطر خامات الأمر وحركات صرفه؛ لا تُرجع المخزون بتكلفة اليوم تخميناً",
              }),
            });
          }
          returnedValue = round2(returnedValue);
          costDelta = costDelta.minus(returnedValue);
          // الحركة والقيمة وWAVG تُحدَّث تحت mutex الصنف وكل أرصدته في primitive واحدة.
          const isService = await isServiceVariant(tx, vid);
          const isBundle = await isBundleVariant(tx, vid);
          if (!isService && !isBundle) {
            await applyValuedInboundMovement(tx, {
              variantId: vid,
              branchId: Number(wo.branchId),
              baseQuantity: -delta,
              historicalValue: returnedValue,
              referenceType: "WORK_ORDER",
              referenceId: input.workOrderId,
              documentNumber: wo.orderNumber,
              createdBy: actor.userId,
              notes: `تعديل بنود أمر الشغل ${wo.orderNumber}`,
            });
          }
        }
      }
      costDelta = round2(costDelta);
      if (!costDelta.isZero()) {
        // قيدٌ **مُكمِّل** لا بديل: يصحّح WIP مقابل المخزون بفرق التكلفة وحده. بلا `dedupeKey`
        // لأنّ التعديلات المتعدّدة على الأمر نفسه مشروعة، والحماية من التكرار تأتي من كون
        // العقد تصريحياً (إعادة الإرسال ⇒ فرقٌ صفر ⇒ لا نصل هنا أصلاً).
        await postEntry(tx, {
          entryType: "ADJUST",
          branchId: Number(wo.branchId),
          cost: costDelta,
          amount: costDelta,
          createdBy: actor.userId,
          notes: `تعديل مواد أمر الشغل ${wo.orderNumber} — فرق تحويل إلى إنتاج تحت التشغيل`,
          // `signedPostingLines` لا `debitLine` مباشرةً: حذفُ مادةٍ يعطي فرقاً **سالباً**،
          // ومحرّك الترحيل يرفض مبلغاً سالباً على سطرٍ مباشر (أمسكه الاختبار) — العكس يُعبَّر
          // عنه بقلب الطرفين لا بإشارةٍ سالبة. نفس نمط عكس استحقاق الأمانة في `returnService`.
          postingIntent: createPostingIntent(
            "ADJUST_WIP_CONSUME",
            "ADJUST",
            signedPostingLines("WORK_IN_PROGRESS", "INVENTORY", costDelta),
            { roleDebits: { WORK_IN_PROGRESS: costDelta }, roleCredits: { INVENTORY: costDelta } },
          ),
          postingSourceComponents: { roleDebits: { WORK_IN_PROGRESS: costDelta }, roleCredits: { INVENTORY: costDelta } },
        });
      }
    }

    // قبل البدء لا توجد دفعات صرف: نعيد كتابة الوصفة المجمّعة بكلفة صفر. بعد البدء عُدّلت
    // الصفوف أعلاه **موضعياً** كي تبقى كل دفعة وتكلفتها التاريخية دليلاً للرجوع والإلغاء.
    if (!consumed) {
      const increasedForReceived = desiredIds
        .filter((vid) => (desiredQty.get(vid) ?? 0) > (currentQty.get(vid) ?? 0))
        .map((vid) => ({ variantId: vid, baseQuantity: desiredQty.get(vid)! }));
      await assertWorkOrderMaterialAvailabilityTx(
        tx,
        Number(wo.branchId),
        increasedForReceived,
        materialInfo,
        { excludeWorkOrderId: input.workOrderId },
      );
      await tx.delete(workOrderMaterials).where(eq(workOrderMaterials.workOrderId, input.workOrderId));
      for (const vid of desiredIds) {
        await tx.insert(workOrderMaterials).values({
          workOrderId: input.workOrderId,
          variantId: vid,
          baseQuantity: desiredQty.get(vid)!,
          isBaseMaterial: wo.baseConsumesInventory === true && vid === baseVariantId,
          unitCost: "0",
          lineCost: "0.00",
        });
      }
    }

    const newMaterialsCost = consumed
      ? round2(money(wo.materialsCost ?? "0").plus(costDelta))
      : round2(money(wo.materialsCost ?? "0"));
    await tx
      .update(workOrders)
      .set({
        ...(consumed ? { materialsCost: newMaterialsCost.toFixed(2) } : {}),
        // وسم التعديل — يغذّي التمييز البصريّ «مُعدَّلة» في الشاشات (طلب المالك ١٧/٨).
        // العدّاد يزيد ذرّياً في SQL (لا قراءة‑ثمّ‑كتابة) فلا يضيع تعديلٌ متزامن.
        materialsEditedAt: sql`NOW()`,
        materialsEditedBy: actor.userId,
        materialsEditCount: sql`${workOrders.materialsEditCount} + 1`,
      })
      .where(eq(workOrders.id, input.workOrderId));

    await recordWorkOrderEvent(tx, {
      workOrderId: input.workOrderId,
      eventType: "MATERIALS_UPDATED",
      payload: {
        added,
        removed,
        changed,
        stockAdjusted: consumed,
        materialsCost: newMaterialsCost.toFixed(2),
        reason,
        controlRequestId: control.approvedControlRequestId ?? null,
      },
      actorUserId: actor.userId,
      branchId: Number(wo.branchId),
      seq: control.approvedControlRequestId != null
        ? `control-${control.approvedControlRequestId}`
        : `v${Number(input.expectedVersion)}`,
    });

    return {
      workOrderId: input.workOrderId,
      stockAdjusted: consumed,
      materialsCost: newMaterialsCost.toFixed(2),
      added, removed, changed,
    };
}

export async function setWorkOrderMaterials(
  input: SetWorkOrderMaterialsInput,
  actor: Actor & { role?: string },
): Promise<SetWorkOrderMaterialsResult> {
  return withTx((tx) => setWorkOrderMaterialsInTx(tx, input, actor));
}

export interface WorkOrderMaterialCandidateRow {
  variantId: number;
  productId: number;
  productName: string;
  variantName: string | null;
  color: string | null;
  size: string | null;
  sku: string;
  productUnitId: number;
  unitName: string;
  conversionFactor: string;
  isBaseUnit: boolean;
  stockBase: number;
}

const workOrderMaterialEligibleSql = and(
  eq(products.isActive, true),
  eq(productVariants.isActive, true),
  eq(productUnits.isActive, true),
  eq(products.isService, false),
  eq(products.isBundle, false),
  eq(products.isConsignment, false),
  sql`(${products.productType} IS NULL OR ${products.productType} <> 'DIGITAL_CARD')`,
  sql`(${products.stockUsage} IS NULL OR ${products.stockUsage} IN ('MATERIAL_ONLY', 'SALE_AND_MATERIAL'))`,
)!;

export async function searchWorkOrderMaterials(
  input: { workOrderId: number; query: string; limit?: number },
  actor: Actor & { role?: string },
): Promise<WorkOrderMaterialCandidateRow[]> {
  const db = getDb();
  if (!db) return [];
  const [wo] = await db
    .select({ id: workOrders.id, branchId: workOrders.branchId })
    .from(workOrders)
    .where(eq(workOrders.id, input.workOrderId))
    .limit(1);
  if (!wo) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر الوصول إلى مواد أمر الشغل",
        why: "طلب الخدمة المطلوب غير موجود",
        doThis: "تحقّق من رقم أمر الشغل وحدّث الصفحة ثم أعد المحاولة",
      }),
    });
  }
  assertWorkOrderBranch(wo as any, actor);
  const trimmed = input.query.trim();
  if (trimmed.length < 2) return [];
  const search = buildCatalogSearchWhere(trimmed);
  const where = search ? and(workOrderMaterialEligibleSql, search) : workOrderMaterialEligibleSql;
  const order = search ? buildCatalogSearchOrder(trimmed) : [desc(products.id)];
  const branchId = Number(wo.branchId);
  const rows = await db
    .select({
      variantId: productVariants.id,
      productId: products.id,
      productName: products.name,
      variantName: productVariants.variantName,
      color: productVariants.color,
      size: productVariants.size,
      sku: productVariants.sku,
      productUnitId: productUnits.id,
      unitName: productUnits.unitName,
      conversionFactor: productUnits.conversionFactor,
      isBaseUnit: productUnits.isBaseUnit,
      stockBase: branchStock.quantity,
    })
    .from(productUnits)
    .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(branchStock, and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, branchId)))
    .where(where)
    .orderBy(...order)
    .limit(Math.min(Math.max(input.limit ?? 20, 1), 100));
  return rows.map((r) => ({
    variantId: Number(r.variantId),
    productId: Number(r.productId),
    productName: r.productName,
    variantName: r.variantName,
    color: r.color,
    size: r.size,
    sku: r.sku,
    productUnitId: Number(r.productUnitId),
    unitName: r.unitName,
    conversionFactor: String(r.conversionFactor ?? "1"),
    isBaseUnit: !!r.isBaseUnit,
    stockBase: Number(r.stockBase ?? 0),
  }));
}

export async function lookupWorkOrderMaterialByBarcode(
  input: { workOrderId: number; barcode: string },
  actor: Actor & { role?: string },
): Promise<WorkOrderMaterialCandidateRow | null> {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  const [wo] = await db
    .select({ id: workOrders.id, branchId: workOrders.branchId })
    .from(workOrders)
    .where(eq(workOrders.id, input.workOrderId))
    .limit(1);
  if (!wo) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر الوصول إلى مواد أمر الشغل",
        why: "طلب الخدمة المطلوب غير موجود",
        doThis: "تحقّق من رقم أمر الشغل وحدّث الصفحة ثم أعد المحاولة",
      }),
    });
  }
  assertWorkOrderBranch(wo as any, actor);
  const resolution = await resolveBarcodeOwnerResult(db, input.barcode);
  if (resolution.status === "NOT_FOUND") return null;
  if (resolution.status === "AMBIGUOUS") {
    throw new TRPCError({
      code: "CONFLICT",
      message: barcodeAmbiguityMessage("تعذّر إضافة المادة الممسوحة إلى أمر الشغل"),
    });
  }
  const branchId = Number(wo.branchId);
  const [row] = await db
    .select({
      variantId: productVariants.id,
      productId: products.id,
      productName: products.name,
      variantName: productVariants.variantName,
      color: productVariants.color,
      size: productVariants.size,
      sku: productVariants.sku,
      productUnitId: productUnits.id,
      unitName: productUnits.unitName,
      conversionFactor: productUnits.conversionFactor,
      isBaseUnit: productUnits.isBaseUnit,
      stockBase: branchStock.quantity,
    })
    .from(productUnits)
    .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(branchStock, and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, branchId)))
    .where(and(workOrderMaterialEligibleSql, eq(productUnits.id, resolution.owner.productUnitId)))
    .limit(1);
  if (!row) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر إضافة المادة الممسوحة إلى أمر الشغل",
        why: "الصنف الممسوح معطّل أو غير مخصّص كمادة إنتاج مخزنية مملوكة",
        doThis: "اختر مادة خاماً أو صنفاً مزدوج الاستخدام نشطاً ومملوكاً ثم أعد المسح",
      }),
    });
  }
  return {
    variantId: Number(row.variantId),
    productId: Number(row.productId),
    productName: row.productName,
    variantName: row.variantName,
    color: row.color,
    size: row.size,
    sku: row.sku,
    productUnitId: Number(row.productUnitId),
    unitName: row.unitName,
    conversionFactor: String(row.conversionFactor ?? "1"),
    isBaseUnit: !!row.isBaseUnit,
    stockBase: Number(row.stockBase ?? 0),
  };
}

export interface RecordWorkOrderSpoilageInput {
  workOrderId: number;
  variantId: number;
  baseQuantity: number;
  reason: string;
}

export async function recordWorkOrderSpoilage(
  input: RecordWorkOrderSpoilageInput,
  actor: Actor & { role?: string },
): Promise<{ workOrderId: number; variantId: number; baseQuantity: number; lossCostIqd: string }> {
  const reason = input.reason.trim();
  if (reason.length < 3 || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل تالف الطباعة",
        why: "سبب التلف أقصر من 3 أحرف أو يتجاوز 500 حرف",
        doThis: "اكتب سبب التلف بوضوح (مثال: انحشار ورق أو خطأ كبس حراري) ثم أعد الحفظ",
      }),
    });
  }
  if (!isQuantity(input.baseQuantity) || input.baseQuantity <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر تسجيل تالف الطباعة",
        why: "الكمية التالفة يجب أن تكون موجبة",
        doThis: "أدخل كمية تالفة أكبر من صفر بوحدة الأساس ثم أعد الحفظ",
      }),
    });
  }

  return withTx(async (tx) => {
    await assertPeriodOpen(tx, new Date());
    const scope = await lockEconomicInventoryScope(tx, [input.variantId]);
    const wo = await loadWorkOrder(tx, input.workOrderId);
    assertWorkOrderBranch(wo, actor);
    if (wo.status !== "IN_PROGRESS" && wo.status !== "READY") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تسجيل تالف طباعة على هذا الأمر",
          why: "لا يُسجَّل تالف الورشة إلا على أمر شغل قيد التنفيذ أو جاهز قبل إغلاقه النهائي",
          doThis: "ابدأ تنفيذ أمر الشغل أولاً إن كان مستلماً، أو سجّل تسوية مخزنية مستقلة للأوامر المغلقة",
        }),
      });
    }
    if (await isBundleVariant(tx, input.variantId) || await isServiceVariant(tx, input.variantId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل تالف طباعة لمادة غير مخزنية",
          why: "البكجات والخدمات لا تملك رصيداً مخزنياً ذاتياً يُخصم منه التالف",
          doThis: "اختر المادة الخام المخزنية المفردة التي تلفت أثناء التشغيل",
        }),
      });
    }
    await assertStockedOwnedMaterials(tx, [input.variantId]);
    const econVar = await readEconomicVariant(tx, scope, input.variantId);
    const branchId = Number(wo.branchId);
    await applyMovement(tx, {
      economicScope: scope,
      variantId: input.variantId,
      branchId,
      movementType: "OUT",
      baseQuantity: input.baseQuantity,
      referenceType: "WORKORDER_SPOILAGE",
      referenceId: Number(wo.id),
      documentNumber: wo.orderNumber,
      notes: `تالف طباعة أمر الشغل ${wo.orderNumber}: ${reason}`,
      createdBy: actor.userId,
      respectProductBackorder: false,
    });
    const lossCost = round2(money(econVar.costPrice ?? "0").times(input.baseQuantity));
    if (lossCost.gt(0)) {
      await postEntry(tx, {
        entryType: "ADJUST",
        dedupeKey: `WO-SPOILAGE:${wo.id}:${input.variantId}:${Date.now()}`,
        branchId,
        cost: lossCost,
        profit: lossCost.neg(),
        amount: lossCost,
        notes: `تالف طباعة (${wo.orderNumber}): ${reason}`,
        postingIntent: createPostingIntent(
          "ADJUST_INVENTORY_LOSS",
          "ADJUST",
          [debitLine("LOSSES", lossCost), creditLine("INVENTORY", lossCost)],
          { roleDebits: { LOSSES: lossCost }, roleCredits: { INVENTORY: lossCost } },
        ),
        postingSourceComponents: {
          roleDebits: { LOSSES: lossCost },
          roleCredits: { INVENTORY: lossCost },
        },
        createdBy: actor.userId,
      });
    }
    await recordWorkOrderEvent(tx, {
      workOrderId: Number(wo.id),
      eventType: "MATERIALS_UPDATED",
      actorUserId: actor.userId,
      branchId,
      seq: `spoilage-${Date.now()}`,
      payload: {
        spoilage: true,
        variantId: input.variantId,
        baseQuantity: input.baseQuantity,
        lossCostIqd: lossCost.toFixed(2),
        reason,
      },
    });
    await logAuditTx(
      tx,
      { userId: actor.userId, branchId },
      {
        action: "workOrder.spoilage.record",
        entityType: "workOrder",
        entityId: String(wo.id),
        oldValue: null,
        newValue: {
          orderNumber: wo.orderNumber,
          variantId: input.variantId,
          baseQuantity: input.baseQuantity,
          lossCostIqd: lossCost.toFixed(2),
          reason,
        },
      },
    );
    return {
      workOrderId: Number(wo.id),
      variantId: input.variantId,
      baseQuantity: input.baseQuantity,
      lossCostIqd: lossCost.toFixed(2),
    };
  });
}
