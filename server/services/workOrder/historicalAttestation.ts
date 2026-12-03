import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, eq, inArray, isNotNull, like, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import { addQuantities, quantityNumber } from "@shared/quantity";
import {
  buildWorkOrderInvoiceItemName,
  buildWorkOrderInvoiceSpecSnapshot,
} from "@shared/workOrderInvoiceContract";
import {
  accountingEntries,
  invoiceItemServiceMaterials,
  invoiceItems,
  invoices,
  productVariants,
  productionRecipeLines,
  productionRecipes,
  products,
  sadaqahInvoiceAllocations,
  workOrderMaterials,
  workOrders,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { logAuditTx } from "../auditService";
import { withIdempotency } from "../idempotency";
import { lockEconomicInventoryScope } from "../inventory/economicOwnership";
import { assertStockedOwnedMaterials } from "../inventory/materialEligibility";
import { applyMovement } from "../inventoryService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
  type AccountRole,
  type PostingSourceComponents,
} from "../accounting/postingEngine";
import { postEntry } from "../ledgerService";
import { money, round2, toDbMoney } from "../money";
import { getActiveLock } from "../periodLockService";
import { lockFinancialPostingGate } from "../reports/monthCloseGate";
import type { Actor } from "../tx";
import { recordWorkOrderEvent } from "../workOrderEvents";
import { syncInvoiceSadaqahInTx } from "../zakatSadaqah/invoiceHook";

function snapshotUnitCost(raw: string | number | Decimal | null | undefined): string {
  return toDbMoney(round2(money(raw ?? "0")));
}

function calculateMaterialLineCost(
  unitCost: string | number | Decimal,
  baseQuantity: number | string | Decimal,
): Decimal {
  return round2(money(unitCost).times(new Decimal(baseQuantity)));
}

export type HistoricalAttestationMode =
  | "STOCK_AND_COST"
  | "COST_ONLY"
  | "CONFIRM_PURE_SERVICE_ZERO_COST";

export interface HistoricalAttestationMaterialInput {
  variantId: number;
  baseQuantity: string | number;
  unitCostOverride?: string | null;
}

export interface AttestHistoricalWorkOrderMaterialsInput {
  workOrderId: number;
  mode: HistoricalAttestationMode;
  materials: HistoricalAttestationMaterialInput[];
  reason: string;
  clientRequestId?: string | null;
  allowConsumables?: boolean;
  now?: Date;
}

export interface AttestHistoricalWorkOrderMaterialsResult {
  workOrderId: number;
  invoiceId: number;
  invoiceItemId: number;
  mode: HistoricalAttestationMode;
  priorMaterialsCost: string;
  newMaterialsCost: string;
  deltaCost: string;
  invoiceCostTotal: string;
  retroEntryDedupeKey: string | null;
  effectiveEntryDate: string;
}

export type HistoricalReconciliationCohort =
  | "COHORT_A_RECORDED_MATERIALS"
  | "COHORT_B1_DETERMINISTIC_BOM_CANDIDATE"
  | "COHORT_B2_CUSTOM_UNATTESTED_ZERO_COST"
  | "COHORT_C_REVERSED_OR_VOIDED"
  | "ALREADY_SYNCHRONIZED";

export interface AggregatedServiceMaterialSnapshot {
  materialVariantId: number;
  baseQuantity: number;
  unitCost: string;
  lineCost: string;
}

export interface MaterialRowForAggregation {
  variantId: number;
  baseQuantity: number | string;
  unitCost: string;
  lineCost: string | null;
  isService?: boolean | null;
  isBundle?: boolean | null;
}

/**
 * يحلّ كمية الأساس الصحيحة الموجبة لبند فاتورة أمر الشغل (TRAP-01: `invoiceItems.baseQuantity` عمود INT).
 */
export function resolveEffectiveWorkOrderInvoiceBaseQuantity(input: {
  woQuantity: number;
  baseBaseQuantity?: number | string | null;
}): number {
  const fromBase =
    input.baseBaseQuantity != null ? Number(input.baseBaseQuantity) : NaN;
  if (Number.isFinite(fromBase) && fromBase >= 1) {
    return Math.max(1, Math.round(fromBase));
  }
  return Math.max(1, Math.round(Number(input.woQuantity) || 1));
}

/**
 * يجمّع أسطر `workOrderMaterials` حسب `variantId` لإدراجها في `invoiceItemServiceMaterials`
 * دون انتهاك `uq_iism_item_material` أو `chk_iism_quantity_positive` (TRAP-02).
 */
export function aggregateMaterialsForInvoiceSnapshot(
  rows: readonly MaterialRowForAggregation[],
): {
  aggregated: AggregatedServiceMaterialSnapshot[];
  totalMaterialsCost: Decimal;
} {
  const byVariant = new Map<
    number,
    { baseQuantity: number; totalLineCost: Decimal }
  >();
  let totalMaterialsCost = money(0);

  for (const row of rows) {
    if (row.isService === true || row.isBundle === true) continue;
    const variantId = Number(row.variantId);
    const qty = quantityNumber(new Decimal(row.baseQuantity));
    if (!Number.isSafeInteger(variantId) || variantId <= 0 || qty <= 0) continue;

    const rowCost =
      row.lineCost != null && String(row.lineCost).trim() !== ""
        ? round2(money(row.lineCost))
        : calculateMaterialLineCost(row.unitCost, qty);

    totalMaterialsCost = totalMaterialsCost.plus(rowCost);
    const current = byVariant.get(variantId) ?? {
      baseQuantity: 0,
      totalLineCost: money(0),
    };
    current.baseQuantity = addQuantities(current.baseQuantity, qty);
    current.totalLineCost = current.totalLineCost.plus(rowCost);
    byVariant.set(variantId, current);
  }

  const aggregated: AggregatedServiceMaterialSnapshot[] = Array.from(
    byVariant.entries(),
  )
    .filter(([, v]) => v.baseQuantity > 0)
    .sort((a, b) => a[0] - b[0])
    .map(([materialVariantId, v]) => {
      const exactLineCost = round2(v.totalLineCost);
      const weightedUnitCost = round2(exactLineCost.div(v.baseQuantity));
      return {
        materialVariantId,
        baseQuantity: v.baseQuantity,
        unitCost: toDbMoney(weightedUnitCost),
        lineCost: toDbMoney(exactLineCost),
      };
    });

  return {
    aggregated,
    totalMaterialsCost: round2(totalMaterialsCost),
  };
}

/**
 * يحدّد تاريخ القيد المحاسبي الفعّال مع احترام إقفال الفترات المالية (TRAP-08: UTC YYYY-MM-DD).
 * إذا كان تاريخ الفاتورة الأصلي يقع داخل شهر مُقفَل (`<= cutoffDate`) بينما اليوم مفتوح،
 * يُؤرَّخ قيد التسوية التراكمي بتاريخ اليوم المفتوح دون لمس قيود الشهر المُقفَل.
 */
export function computeEffectiveOpenPeriodDate(input: {
  originalInvoiceDate: Date;
  cutoffDate: string | null;
  now: Date;
}): Date {
  const origDay = input.originalInvoiceDate.toISOString().slice(0, 10);
  if (!input.cutoffDate || origDay > input.cutoffDate) {
    return input.originalInvoiceDate;
  }
  return input.now;
}

/**
 * يصنّف أمر الشغل المسلَّم ضمن شرائح التسوية التاريخية (Cohort A / B1 / B2 / C).
 */
export function classifyHistoricalWorkOrderCohort(input: {
  invoiceStatus: string;
  hasRecordedMaterials: boolean;
  recordedMaterialsCost: string | number;
  hasExistingInvoiceItem: boolean;
  existingInvoiceItemLineCost?: string | null;
  existingServiceMaterialsCount: number;
  serviceMaterialsSnapshotted?: boolean;
  hasDeterministicServiceBom: boolean;
}): HistoricalReconciliationCohort {
  const deadStatuses = new Set(["RETURNED", "CANCELLED", "SUPERSEDED"]);
  if (deadStatuses.has(input.invoiceStatus)) {
    return input.hasExistingInvoiceItem
      ? "ALREADY_SYNCHRONIZED"
      : "COHORT_C_REVERSED_OR_VOIDED";
  }

  const matCost = round2(money(input.recordedMaterialsCost ?? "0"));
  if (input.hasRecordedMaterials || matCost.gt(0)) {
    const itemCostMatches =
      input.hasExistingInvoiceItem &&
      round2(money(input.existingInvoiceItemLineCost ?? "0")).eq(matCost);
    const snapshotMatches = input.hasRecordedMaterials
      ? input.existingServiceMaterialsCount > 0 &&
        input.serviceMaterialsSnapshotted === true
      : input.serviceMaterialsSnapshotted === true;
    return itemCostMatches && snapshotMatches
      ? "ALREADY_SYNCHRONIZED"
      : "COHORT_A_RECORDED_MATERIALS";
  }

  if (input.hasDeterministicServiceBom) {
    return "COHORT_B1_DETERMINISTIC_BOM_CANDIDATE";
  }

  if (!input.hasExistingInvoiceItem || input.serviceMaterialsSnapshotted !== true) {
    return "COHORT_B2_CUSTOM_UNATTESTED_ZERO_COST";
  }

  return "ALREADY_SYNCHRONIZED";
}

function assertOwnerOrAdminAuthority(
  actor: Actor & { role?: string; isOwner?: boolean | null },
): void {
  if (actor.isOwner === true || actor.role === "admin") return;
  throw new TRPCError({
    code: "FORBIDDEN",
    message: appErrorMessage({
      what: "تعذّر توثيق التكلفة التاريخية لأمر الشغل",
      why: "التسوية التاريخية لتكلفة أوامر الشغل محصورة بالمالك أو المدير العام للنظام",
      doThis: "اطلب من المالك أو المدير العام مراجعة المستند واعتماد توثيق المواد",
    }),
  });
}

async function ensureWorkOrderInvoiceItemTx(
  tx: Tx,
  params: {
    wo: {
      id: number;
      orderNumber: string;
      title: string;
      serviceType?: string | null;
      customizationText?: string | null;
      quantity: number;
      salePrice: string;
      baseVariantId: number | null;
      baseProductUnitId: number | null;
      baseBaseQuantity: number | null;
    };
    inv: {
      id: number;
      subtotal: string;
      status: string;
    };
    baseProductName: string | null;
    lineCost: Decimal;
    serviceMaterialsSnapshotted: boolean;
    allowZeroMaterials?: boolean;
    zeroMaterialsConfirmed?: boolean;
    markReturnedFull?: boolean;
  },
): Promise<{ invoiceItemId: number; effectiveBaseQty: number; created: boolean }> {
  const existingItems = await tx
    .select()
    .from(invoiceItems)
    .where(eq(invoiceItems.invoiceId, params.inv.id))
    .orderBy(asc(invoiceItems.id))
    .for("update");

  const effectiveBaseQty = resolveEffectiveWorkOrderInvoiceBaseQuantity({
    woQuantity: params.wo.quantity,
    baseBaseQuantity: params.wo.baseBaseQuantity,
  });
  const qtyNum = Math.max(1, Number(params.wo.quantity) || 1);
  const lineTotal = round2(money(params.inv.subtotal ?? params.wo.salePrice));
  const unitPrice = round2(lineTotal.div(qtyNum));
  const unitCost = round2(params.lineCost.div(effectiveBaseQty));
  const itemNameSnapshot = buildWorkOrderInvoiceItemName({
    orderNumber: params.wo.orderNumber,
    title: params.wo.title,
    baseProductName: params.baseProductName,
  });
  const specSnapshotJson = buildWorkOrderInvoiceSpecSnapshot({
    workOrderId: params.wo.id,
    orderNumber: params.wo.orderNumber,
    title: params.wo.title,
    serviceType: params.wo.serviceType ?? null,
    customizationText: params.wo.customizationText ?? null,
    allowZeroMaterials: params.allowZeroMaterials,
    zeroMaterialsConfirmed: params.zeroMaterialsConfirmed,
  });

  const matched =
    existingItems.find((r) => Number(r.workOrderId) === params.wo.id) ??
    existingItems[0];

  if (matched) {
    const itemId = Number(matched.id);
    await tx
      .update(invoiceItems)
      .set({
        workOrderId: params.wo.id,
        lineCost: toDbMoney(params.lineCost),
        unitCost: toDbMoney(unitCost),
        serviceMaterialsSnapshotted: params.serviceMaterialsSnapshotted,
        itemNameSnapshot: matched.itemNameSnapshot ?? itemNameSnapshot,
        specSnapshotJson: matched.specSnapshotJson ?? specSnapshotJson,
      })
      .where(eq(invoiceItems.id, itemId));
    return { invoiceItemId: itemId, effectiveBaseQty: Number(matched.baseQuantity) || effectiveBaseQty, created: false };
  }

  const ins = await tx.insert(invoiceItems).values({
    invoiceId: params.inv.id,
    variantId: params.wo.baseVariantId,
    productUnitId: params.wo.baseProductUnitId,
    workOrderId: params.wo.id,
    quantity: qtyNum.toFixed(3),
    baseQuantity: effectiveBaseQty,
    returnedBaseQuantity: params.markReturnedFull ? effectiveBaseQty : 0,
    returnedRestockedBaseQuantity: 0,
    unitPrice: toDbMoney(unitPrice),
    unitCost: toDbMoney(unitCost),
    lineCost: toDbMoney(params.lineCost),
    serviceMaterialsSnapshotted: params.serviceMaterialsSnapshotted,
    discountPercent: "0",
    discountAmount: "0",
    total: toDbMoney(lineTotal),
    itemNameSnapshot,
    specSnapshotJson,
  });

  return {
    invoiceItemId: extractInsertId(ins),
    effectiveBaseQty,
    created: true,
  };
}

async function replaceInvoiceServiceMaterialSnapshotTx(
  tx: Tx,
  invoiceItemId: number,
  aggregated: readonly AggregatedServiceMaterialSnapshot[],
): Promise<void> {
  await tx
    .delete(invoiceItemServiceMaterials)
    .where(eq(invoiceItemServiceMaterials.invoiceItemId, invoiceItemId));
  if (!aggregated.length) return;
  await tx.insert(invoiceItemServiceMaterials).values(
    aggregated.map((m) => ({
      invoiceItemId,
      materialVariantId: m.materialVariantId,
      baseQuantity: m.baseQuantity,
      unitCost: m.unitCost,
      lineCost: m.lineCost,
    })),
  );
}

async function nextRetroCogsDedupeKeyTx(
  tx: Tx,
  invoiceId: number,
): Promise<{ dedupeKey: string; rev: number }> {
  const prefix = `WO-RETRO-COGS:${invoiceId}:v`;
  const existing = await tx
    .select({ dedupeKey: accountingEntries.dedupeKey })
    .from(accountingEntries)
    .where(
      and(
        eq(accountingEntries.invoiceId, invoiceId),
        like(accountingEntries.dedupeKey, `${prefix}%`),
      ),
    )
    .for("update");
  let maxRev = 0;
  for (const r of existing) {
    // الذيل `<rev>` أو `<rev>:LOSS` (قيد COST_ONLY المقابل لحساب الخسائر) — نقرأ رقم المراجعة وحده.
    const tail = String(r.dedupeKey ?? "").slice(prefix.length);
    const n = Number(tail.split(":")[0]);
    if (Number.isSafeInteger(n) && n > maxRev) maxRev = n;
  }
  const rev = maxRev + 1;
  return { dedupeKey: `${prefix}${rev}`, rev };
}

/**
 * يوثّق المواد الخام/المستهلكات التاريخية لأمر شغل مسلَّم ذرّياً (للمالك أو المدير العام):
 * - `STOCK_AND_COST`: يخصم الرصيد المخزني فعلياً (`applyMovement OUT`) بمتوسط التكلفة المرجّح الحيّ.
 * - `COST_ONLY`: يُثبت التكلفة مالياً دون حركة مخزون (حين يكون الجرد السابق قد امتصّ فرق الرول فعلياً).
 * - `CONFIRM_PURE_SERVICE_ZERO_COST`: يوثّق رسمياً أن أمر الشغل خدمة خالصة بلا مواد خام.
 *
 * يرحّل فرق التكلفة بقيد `ADJUST` تزايدي (`WO-RETRO-COGS:<invoiceId>:v<rev>`) في الفترة المفتوحة،
 * ويعيد مزامنة وعاء الصدقة (`syncInvoiceSadaqahInTx`) تلقائياً.
 */
export async function attestHistoricalWorkOrderMaterialsInTx(
  tx: Tx,
  actor: Actor & { role?: string; isOwner?: boolean | null },
  input: AttestHistoricalWorkOrderMaterialsInput,
): Promise<AttestHistoricalWorkOrderMaterialsResult> {
  assertOwnerOrAdminAuthority(actor);

  const cleanReason = input.reason?.trim() ?? "";
  if (cleanReason.length < 3) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر توثيق التكلفة التاريخية لأمر الشغل",
        why: "سبب التوثيق مطلوب (٣ أحرف على الأقل) لحفظ الأثر التدقيقي",
        doThis: "أدخل سبب التوثيق ومصدر الدليل ثم أعد المحاولة",
      }),
    });
  }

  if (input.mode === "CONFIRM_PURE_SERVICE_ZERO_COST" && input.materials.length > 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعارض في نمط التوثيق التاريخي",
        why: "اخترت إقرار خدمة خالصة بلا مواد مع إرسال قائمة مواد في الطلب نفسه",
        doThis: "فرّغ قائمة المواد لتأكيد الخدمة الخالصة أو اختر نمط إثبات التكلفة",
      }),
    });
  }

  if (input.mode !== "CONFIRM_PURE_SERVICE_ZERO_COST" && input.materials.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر توثيق المواد التاريخية",
        why: "لم تُحدَّد أي مادة خام أو مستهلك لإثبات تكلفته على أمر الشغل",
        doThis: "أضف المواد المستهلكة بكمياتها أو اختر إقرار الخدمة الخالصة بلا مواد",
      }),
    });
  }

  const normalizedInputs = new Map<
    number,
    { baseQuantity: number; unitCostOverride: string | null }
  >();
  for (const m of input.materials) {
    const vid = Number(m.variantId);
    if (!Number.isSafeInteger(vid) || vid <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر توثيق المواد التاريخية",
          why: `معرّف المادة #${String(m.variantId)} غير صالح`,
          doThis: "اختر مادة مخزنية صحيحة من الكتالوج",
        }),
      });
    }
    let qty: number;
    try {
      qty = quantityNumber(new Decimal(m.baseQuantity));
    } catch {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر قبول كمية المادة التاريخية",
          why: `الكمية (${String(m.baseQuantity)}) غير موجبة أو تتجاوز ٤ منازل عشرية`,
          doThis: "أدخل كمية موجبة بالوحدة الأساس بحد أقصى ٤ منازل عشرية",
        }),
      });
    }
    if (qty <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر قبول كمية المادة التاريخية",
          why: "كمية المادة يجب أن تكون أكبر من صفر",
          doThis: "أدخل كمية موجبة للمادة المستهلكة",
        }),
      });
    }
    const override = m.unitCostOverride?.trim() || null;
    const prev = normalizedInputs.get(vid);
    if (prev && prev.unitCostOverride !== override) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعارض في تكلفة الوحدة لنفس المادة",
          why: `المادة #${vid} تكرّرت بتكلفتَي وحدة مختلفتين ضمن نفس طلب التوثيق`,
          doThis: "وحّد السطر لنفس المادة بتكلفة وحدة واحدة",
        }),
      });
    }
    normalizedInputs.set(vid, {
      baseQuantity: prev ? addQuantities(prev.baseQuantity, qty) : qty,
      unitCostOverride: override,
    });
  }

  const executeAttestation = async (): Promise<AttestHistoricalWorkOrderMaterialsResult> => {
    await lockFinancialPostingGate(tx);

    const variantIds = Array.from(normalizedInputs.keys()).sort((a, b) => a - b);
    const economicScope = variantIds.length
      ? await lockEconomicInventoryScope(tx, variantIds)
      : undefined;
    const verifiedVariants = variantIds.length
      ? await assertStockedOwnedMaterials(
          tx,
          variantIds,
          "مادة التوثيق التاريخي لأمر الشغل",
          {
            economicScope,
            usageCheck:
              input.allowConsumables !== false
                ? "material_or_consumable"
                : "material",
            allowInactiveVariantIds:
              input.mode === "COST_ONLY" ? variantIds : [],
          },
        )
      : new Map();

    const wo = (
      await tx
        .select()
        .from(workOrders)
        .where(eq(workOrders.id, input.workOrderId))
        .for("update")
        .limit(1)
    )[0];
    if (!wo) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "أمر الشغل غير موجود",
          why: `لا يوجد أمر شغل بالمعرّف #${input.workOrderId}`,
          doThis: "تحقّق من رقم أمر الشغل وأعد المحاولة",
        }),
      });
    }
    if (wo.status !== "DELIVERED" || wo.invoiceId == null) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر التوثيق التاريخي لأمر الشغل #${wo.orderNumber}`,
          why: "التوثيق التاريخي مخصّص لأوامر الشغل المسلَّمة والمفوترة فقط؛ الأوامر الجارية تُعدَّل موادها من محرّر المواد المعتاد",
          doThis: "استعمل محرّر مواد أمر الشغل للأوامر غير المسلَّمة",
        }),
      });
    }

    const invoiceId = Number(wo.invoiceId);
    const inv = (
      await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, invoiceId))
        .for("update")
        .limit(1)
    )[0];
    if (!inv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: `تعذّر العثور على فاتورة أمر الشغل #${wo.orderNumber}`,
          why: `الفاتورة المرتبطة #${invoiceId} غير موجودة`,
          doThis: "راجع سلامة ربط أمر الشغل بالفاتورة مع مسؤول النظام",
        }),
      });
    }
    if (
      inv.status === "CANCELLED" ||
      inv.status === "SUPERSEDED" ||
      inv.status === "RETURNED"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر توثيق تكلفة الفاتورة ${inv.invoiceNumber}`,
          why: `الفاتورة في حالة نهائية غير نشطة (${inv.status})`,
          doThis: "لا يُسجَّل استهلاكٌ جديد على فاتورة ملغاة أو مرتجعة بالكامل",
        }),
      });
    }

    const existingMats = await tx
      .select()
      .from(workOrderMaterials)
      .where(eq(workOrderMaterials.workOrderId, input.workOrderId))
      .orderBy(asc(workOrderMaterials.id))
      .for("update");

    const priorMaterialsCost = round2(money(wo.materialsCost ?? "0"));
    const now = input.now ?? new Date();
    const activeLock = await getActiveLock(tx);
    const effectiveEntryDate = computeEffectiveOpenPeriodDate({
      originalInvoiceDate: inv.invoiceDate ?? inv.createdAt ?? now,
      cutoffDate: activeLock?.cutoffDate ?? null,
      now,
    });

    const baseProdRow =
      wo.baseVariantId != null
        ? (
            await tx
              .select({ name: products.name })
              .from(productVariants)
              .innerJoin(products, eq(productVariants.productId, products.id))
              .where(eq(productVariants.id, Number(wo.baseVariantId)))
              .limit(1)
          )[0]
        : undefined;

    if (input.mode === "CONFIRM_PURE_SERVICE_ZERO_COST") {
      if (existingMats.length > 0 || priorMaterialsCost.gt(0)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `تعذّر إقرار صفرية المواد لأمر الشغل #${wo.orderNumber}`,
            why: "أمر الشغل يحمل مواد أو تكلفة مسجّلة بالفعل",
            doThis: "راجع المواد المسجّلة بدلاً من وسمه كخدمة خالصة بلا مواد",
          }),
        });
      }

      const itemRes = await ensureWorkOrderInvoiceItemTx(tx, {
        wo: {
          id: Number(wo.id),
          orderNumber: wo.orderNumber,
          title: wo.title,
          customizationText: wo.customizationText,
          quantity: Number(wo.quantity),
          salePrice: String(wo.salePrice),
          baseVariantId: wo.baseVariantId == null ? null : Number(wo.baseVariantId),
          baseProductUnitId:
            wo.baseProductUnitId == null ? null : Number(wo.baseProductUnitId),
          baseBaseQuantity:
            wo.baseBaseQuantity == null ? null : Number(wo.baseBaseQuantity),
        },
        inv: {
          id: invoiceId,
          subtotal: String(inv.subtotal),
          status: inv.status,
        },
        baseProductName: baseProdRow?.name ?? null,
        lineCost: money(0),
        serviceMaterialsSnapshotted: true,
        zeroMaterialsConfirmed: true,
      });

      await syncInvoiceSadaqahInTx(tx, invoiceId, actor.userId, {
        effectiveDate: effectiveEntryDate,
      });

      await recordWorkOrderEvent(tx, {
        workOrderId: Number(wo.id),
        eventType: "MATERIALS_UPDATED",
        fromStatus: wo.status,
        toStatus: wo.status,
        actorUserId: actor.userId,
        branchId: Number(wo.branchId),
        seq: `hist-zero-${now.getTime()}`,
        payload: {
          historicalAttestation: true,
          mode: input.mode,
          reason: cleanReason,
          priorMaterialsCost: "0.00",
          newMaterialsCost: "0.00",
        },
      });
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: Number(wo.branchId) },
        {
          action: "workOrder.historicalCostAttest",
          entityType: "workOrder",
          entityId: Number(wo.id),
          oldValue: { materialsCost: "0.00", serviceMaterialsSnapshotted: false },
          newValue: {
            mode: input.mode,
            invoiceId,
            materialsCost: "0.00",
            serviceMaterialsSnapshotted: true,
            reason: cleanReason,
          },
        },
      );

      return {
        workOrderId: Number(wo.id),
        invoiceId,
        invoiceItemId: itemRes.invoiceItemId,
        mode: input.mode,
        priorMaterialsCost: "0.00",
        newMaterialsCost: "0.00",
        deltaCost: "0.00",
        invoiceCostTotal: String(inv.costTotal ?? "0.00"),
        retroEntryDedupeKey: null,
        effectiveEntryDate: effectiveEntryDate.toISOString().slice(0, 10),
      };
    }

    for (const vid of variantIds) {
      const spec = normalizedInputs.get(vid)!;
      const meta = verifiedVariants.get(vid)!;
      const resolvedUnitCost =
        input.mode === "STOCK_AND_COST"
          ? snapshotUnitCost(meta.costPrice)
          : snapshotUnitCost(spec.unitCostOverride ?? meta.costPrice);

      if (input.mode === "STOCK_AND_COST" && spec.unitCostOverride != null) {
        if (!money(spec.unitCostOverride).eq(money(resolvedUnitCost))) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: `تعذّر تجاوز تكلفة الوحدة للمادة «${meta.name}» مع خصم المخزون`,
              why: "خصم المخزون الفعلي يجب أن يخرج بمتوسط التكلفة المرجّح الحيّ للمادة حفاظاً على تطابق الأستاذ مع المخزون",
              doThis: "اترك تكلفة الوحدة فارغة لاعتماد متوسط التكلفة الحيّ، أو اختر التوثيق المالي فقط (COST_ONLY) إن كان الجرد قد امتصّ الكمية",
            }),
          });
        }
      }

      if (money(resolvedUnitCost).lte(0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر توثيق المادة «${meta.name}» بتكلفة صفرية`,
            why: "متوسط تكلفة المادة الحالي يساوي صفراً ولم تُحدَّد تكلفة وحدة موجبة",
            doThis:
              input.mode === "COST_ONLY"
                ? "أدخل تكلفة الوحدة التاريخية الموجبة للمادة أو حدّث تكلفتها أولاً"
                : "ثبّت تكلفة شراء/تقييم المادة أولاً قبل خصمها من المخزون",
          }),
        });
      }

      if (input.mode === "STOCK_AND_COST") {
        await applyMovement(tx, {
          economicScope,
          variantId: vid,
          branchId: Number(wo.branchId),
          baseQuantity: spec.baseQuantity,
          movementType: "OUT",
          referenceType: "WORK_ORDER",
          referenceId: Number(wo.id),
          documentNumber: wo.orderNumber,
          notes: `توثيق استهلاك تاريخي لأمر الشغل ${wo.orderNumber} — ${cleanReason}`,
          createdBy: actor.userId,
        });
      }

      const lineCost = calculateMaterialLineCost(resolvedUnitCost, spec.baseQuantity);
      await tx.insert(workOrderMaterials).values({
        workOrderId: Number(wo.id),
        variantId: vid,
        baseQuantity: spec.baseQuantity,
        unitCost: resolvedUnitCost,
        lineCost: toDbMoney(lineCost),
        isBaseMaterial: false,
      });
    }

    const allMatRows = await tx
      .select({
        variantId: workOrderMaterials.variantId,
        baseQuantity: workOrderMaterials.baseQuantity,
        unitCost: workOrderMaterials.unitCost,
        lineCost: workOrderMaterials.lineCost,
        isService: products.isService,
        isBundle: products.isBundle,
      })
      .from(workOrderMaterials)
      .innerJoin(
        productVariants,
        eq(workOrderMaterials.variantId, productVariants.id),
      )
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(workOrderMaterials.workOrderId, Number(wo.id)))
      .orderBy(asc(workOrderMaterials.id));

    const { aggregated, totalMaterialsCost: newMaterialsCost } =
      aggregateMaterialsForInvoiceSnapshot(allMatRows);

    const postedCogsRows = await tx
      .select({
        totalPostedCost: sql<string>`CAST(COALESCE(SUM(${accountingEntries.cost}), 0) AS CHAR)`,
      })
      .from(accountingEntries)
      .where(
        and(
          eq(accountingEntries.invoiceId, invoiceId),
          sql`(${accountingEntries.entryType} = 'SALE' OR (${accountingEntries.entryType} = 'ADJUST' AND ${accountingEntries.dedupeKey} LIKE ${`WO-RETRO-COGS:${invoiceId}:%`}))`,
        ),
      );
    const alreadyPostedCogs = round2(
      money(postedCogsRows[0]?.totalPostedCost ?? priorMaterialsCost),
    );
    const deltaCost = round2(newMaterialsCost.minus(alreadyPostedCogs));
    const laborCost = round2(money(wo.laborCost ?? "0"));
    // TRAP-04: نحافظ على invoices.costTotal = materialsCost + laborCost بينما lineCost/COGS = materialsCost.
    const invoiceCostTotal = round2(newMaterialsCost.plus(laborCost));

    await tx
      .update(workOrders)
      .set({ materialsCost: toDbMoney(newMaterialsCost) })
      .where(eq(workOrders.id, Number(wo.id)));

    await tx
      .update(invoices)
      .set({ costTotal: toDbMoney(invoiceCostTotal) })
      .where(eq(invoices.id, invoiceId));

    const itemRes = await ensureWorkOrderInvoiceItemTx(tx, {
      wo: {
        id: Number(wo.id),
        orderNumber: wo.orderNumber,
        title: wo.title,
        customizationText: wo.customizationText,
        quantity: Number(wo.quantity),
        salePrice: String(wo.salePrice),
        baseVariantId: wo.baseVariantId == null ? null : Number(wo.baseVariantId),
        baseProductUnitId:
          wo.baseProductUnitId == null ? null : Number(wo.baseProductUnitId),
        baseBaseQuantity:
          wo.baseBaseQuantity == null ? null : Number(wo.baseBaseQuantity),
      },
      inv: {
        id: invoiceId,
        subtotal: String(inv.subtotal),
        status: inv.status,
      },
      baseProductName: baseProdRow?.name ?? null,
      lineCost: newMaterialsCost,
      serviceMaterialsSnapshotted: true,
    });

    await replaceInvoiceServiceMaterialSnapshotTx(
      tx,
      itemRes.invoiceItemId,
      aggregated,
    );

    let retroEntryDedupeKey: string | null = null;
    let revSeq = 0;
    if (!deltaCost.eq(0)) {
      const next = await nextRetroCogsDedupeKeyTx(tx, invoiceId);
      const counterRole: AccountRole =
        input.mode === "STOCK_AND_COST" ? "INVENTORY" : "LOSSES";
      // الطرف المقابل LOSSES (COST_ONLY/تأكيد الخدمة الخالصة) يعيد تصنيف خسارة جرد سبق احتسابها إلى COGS؛
      // اللاحقة `:LOSS` تسمح لقائمة الدخل المشتقة (LEGACY_DERIVED) بإسقاط الأثر المقابل على الخسائر
      // فلا يُخصم الاستهلاك نفسه من صافي الربح مرتين (مرة بالجرد ومرة بتكلفة المواد).
      retroEntryDedupeKey =
        counterRole === "LOSSES" ? `${next.dedupeKey}:LOSS` : next.dedupeKey;
      revSeq = next.rev;
      const absAmt = deltaCost.abs();
      const retroLines = deltaCost.gt(0)
        ? [debitLine("COGS", absAmt), creditLine(counterRole, absAmt)]
        : [debitLine(counterRole, absAmt), creditLine("COGS", absAmt)];
      const retroSource: PostingSourceComponents = deltaCost.gt(0)
        ? {
            roleDebits: { COGS: absAmt },
            roleCredits: { [counterRole]: absAmt },
          }
        : {
            roleDebits: { [counterRole]: absAmt },
            roleCredits: { COGS: absAmt },
          };
      await postEntry(tx, {
        entryType: "ADJUST",
        dedupeKey: retroEntryDedupeKey,
        branchId: Number(inv.branchId),
        invoiceId,
        customerId: inv.customerId == null ? null : Number(inv.customerId),
        revenue: money(0),
        cost: deltaCost,
        profit: deltaCost.neg(),
        amount: absAmt,
        entryDate: effectiveEntryDate,
        createdBy: actor.userId,
        notes: `توثيق تكلفة مواد تاريخية لأمر الشغل #${wo.orderNumber} (${input.mode}) — ${cleanReason}`,
        postingIntent: createPostingIntent(
          "ADJUST_WO_RETRO_COGS",
          "ADJUST",
          retroLines,
          retroSource,
        ),
        postingSourceComponents: retroSource,
      });
    }

    await syncInvoiceSadaqahInTx(tx, invoiceId, actor.userId, {
      effectiveDate: effectiveEntryDate,
    });

    await recordWorkOrderEvent(tx, {
      workOrderId: Number(wo.id),
      eventType: "MATERIALS_UPDATED",
      fromStatus: wo.status,
      toStatus: wo.status,
      actorUserId: actor.userId,
      branchId: Number(wo.branchId),
      seq: `hist-attest-${revSeq || now.getTime()}`,
      payload: {
        historicalAttestation: true,
        mode: input.mode,
        reason: cleanReason,
        priorMaterialsCost: toDbMoney(priorMaterialsCost),
        newMaterialsCost: toDbMoney(newMaterialsCost),
        deltaCost: toDbMoney(deltaCost),
        retroEntryDedupeKey,
      },
    });

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId: Number(wo.branchId) },
      {
        action: "workOrder.historicalCostAttest",
        entityType: "workOrder",
        entityId: Number(wo.id),
        oldValue: {
          materialsCost: toDbMoney(priorMaterialsCost),
        },
        newValue: {
          mode: input.mode,
          invoiceId,
          materialsCost: toDbMoney(newMaterialsCost),
          deltaCost: toDbMoney(deltaCost),
          invoiceCostTotal: toDbMoney(invoiceCostTotal),
          retroEntryDedupeKey,
          reason: cleanReason,
        },
      },
    );

    return {
      workOrderId: Number(wo.id),
      invoiceId,
      invoiceItemId: itemRes.invoiceItemId,
      mode: input.mode,
      priorMaterialsCost: toDbMoney(priorMaterialsCost),
      newMaterialsCost: toDbMoney(newMaterialsCost),
      deltaCost: toDbMoney(deltaCost),
      invoiceCostTotal: toDbMoney(invoiceCostTotal),
      retroEntryDedupeKey,
      effectiveEntryDate: effectiveEntryDate.toISOString().slice(0, 10),
    };
  };

  if (input.clientRequestId) {
    const idem = await withIdempotency(
      tx,
      {
        operation: "workOrder.attestHistoricalMaterials",
        clientRequestId: input.clientRequestId,
        payload: {
          workOrderId: input.workOrderId,
          mode: input.mode,
          materials: Array.from(normalizedInputs.entries()),
          reason: cleanReason,
        },
      },
      async () => {
        const result = await executeAttestation();
        return { refId: result.invoiceId, result };
      },
    );
    if (idem.result) return idem.result;
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تم تنفيذ طلب التوثيق التاريخي مسبقاً",
        why: "مفتاح عدم التكرار (clientRequestId) مسجّل لعملية سابقة مكتملة",
        doThis: "حدّث الصفحة لمراجعة التكلفة الموثّقة",
      }),
    });
  }

  return executeAttestation();
}

export interface HistoricalReviewCandidate {
  cohort: "COHORT_B1_DETERMINISTIC_BOM_CANDIDATE" | "COHORT_B2_CUSTOM_UNATTESTED_ZERO_COST";
  workOrderId: number;
  orderNumber: string;
  invoiceId: number;
  invoiceNumber: string;
  title: string;
  salePrice: string;
  proposedBomMaterials?: Array<{
    variantId: number;
    productName: string;
    baseQuantity: number;
    liveUnitCost: string;
    theoreticalLineCost: string;
  }>;
  proposedTheoreticalCost?: string;
}

export interface ReconcileWorkOrderInvoiceHistoryReport {
  scannedWorkOrders: number;
  cohortARepaired: number;
  cohortB1ItemsMaterialized: number;
  cohortB2ItemsMaterialized: number;
  cohortCItemsMaterialized: number;
  reusedInvoicesSadaqahSynced: number;
  retroCogsEntriesPosted: number;
  totalRetroCogsDeltaIqd: string;
  attestationsApplied: number;
  reviewQueue: HistoricalReviewCandidate[];
}

/**
 * قراءة تشخيصية فقط (`--review`) بلا أي كتابة أو قفل.
 */
export async function buildHistoricalWorkOrderReviewReport(
  db: DB | Tx,
): Promise<{
  countsByCohort: Record<HistoricalReconciliationCohort, number>;
  reusedInvoiceSadaqahGaps: number;
  reviewQueue: HistoricalReviewCandidate[];
}> {
  const wos = await db
    .select({
      woId: workOrders.id,
      orderNumber: workOrders.orderNumber,
      title: workOrders.title,
      quantity: workOrders.quantity,
      salePrice: workOrders.salePrice,
      materialsCost: workOrders.materialsCost,
      baseVariantId: workOrders.baseVariantId,
      baseBaseQuantity: workOrders.baseBaseQuantity,
      invoiceId: workOrders.invoiceId,
      invoiceNumber: invoices.invoiceNumber,
      invoiceStatus: invoices.status,
    })
    .from(workOrders)
    .innerJoin(invoices, eq(workOrders.invoiceId, invoices.id))
    .where(isNotNull(workOrders.invoiceId))
    .orderBy(asc(workOrders.id));

  const countsByCohort: Record<HistoricalReconciliationCohort, number> = {
    COHORT_A_RECORDED_MATERIALS: 0,
    COHORT_B1_DETERMINISTIC_BOM_CANDIDATE: 0,
    COHORT_B2_CUSTOM_UNATTESTED_ZERO_COST: 0,
    COHORT_C_REVERSED_OR_VOIDED: 0,
    ALREADY_SYNCHRONIZED: 0,
  };
  const reviewQueue: HistoricalReviewCandidate[] = [];
  if (!wos.length) {
    return { countsByCohort, reusedInvoiceSadaqahGaps: 0, reviewQueue };
  }

  const woIds = wos.map((w) => Number(w.woId));
  const invIds = wos.map((w) => Number(w.invoiceId));
  const [mats, items, allocs] = await Promise.all([
    db
      .select({
        workOrderId: workOrderMaterials.workOrderId,
        variantId: workOrderMaterials.variantId,
      })
      .from(workOrderMaterials)
      .where(inArray(workOrderMaterials.workOrderId, woIds)),
    db
      .select({
        id: invoiceItems.id,
        invoiceId: invoiceItems.invoiceId,
        lineCost: invoiceItems.lineCost,
        serviceMaterialsSnapshotted: invoiceItems.serviceMaterialsSnapshotted,
      })
      .from(invoiceItems)
      .where(inArray(invoiceItems.invoiceId, invIds)),
    db
      .select({
        invoiceId: sadaqahInvoiceAllocations.invoiceId,
        eligibilityStatus: sadaqahInvoiceAllocations.status,
      })
      .from(sadaqahInvoiceAllocations)
      .where(inArray(sadaqahInvoiceAllocations.invoiceId, invIds)),
  ]);

  const itemIds = items.map((i) => Number(i.id));
  const iismRows = itemIds.length
    ? await db
        .select({ invoiceItemId: invoiceItemServiceMaterials.invoiceItemId })
        .from(invoiceItemServiceMaterials)
        .where(inArray(invoiceItemServiceMaterials.invoiceItemId, itemIds))
    : [];

  const matsCountByWo = new Map<number, number>();
  for (const m of mats) {
    const id = Number(m.workOrderId);
    matsCountByWo.set(id, (matsCountByWo.get(id) ?? 0) + 1);
  }
  const itemsByInv = new Map<number, (typeof items)[number]>();
  for (const it of items) itemsByInv.set(Number(it.invoiceId), it);
  const iismCountByItem = new Map<number, number>();
  for (const r of iismRows) {
    const id = Number(r.invoiceItemId);
    iismCountByItem.set(id, (iismCountByItem.get(id) ?? 0) + 1);
  }
  const allocByInv = new Map<number, string>();
  for (const a of allocs) allocByInv.set(Number(a.invoiceId), a.eligibilityStatus);

  const baseVarIds = Array.from(
    new Set(wos.map((w) => (w.baseVariantId == null ? 0 : Number(w.baseVariantId))).filter((n) => n > 0)),
  );
  const activeRecipes = baseVarIds.length
    ? await db
        .select({
          id: productionRecipes.id,
          outputVariantId: productionRecipes.outputVariantId,
          isService: products.isService,
        })
        .from(productionRecipes)
        .innerJoin(productVariants, eq(productionRecipes.outputVariantId, productVariants.id))
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(
          and(
            inArray(productionRecipes.outputVariantId, baseVarIds),
            eq(productionRecipes.isActive, true),
            eq(products.isService, true),
          ),
        )
    : [];
  const recipeIds = activeRecipes.map((r) => Number(r.id));
  const recipeLines = recipeIds.length
    ? await db
        .select({
          recipeId: productionRecipes.id,
          lineRecipeId: productionRecipeLines.recipeId,
          variantId: productionRecipeLines.inputVariantId,
          qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
          allowVariantChoice: productionRecipeLines.allowVariantChoice,
          costPrice: productVariants.costPrice,
          productName: products.name,
        })
        .from(productionRecipeLines)
        .innerJoin(productionRecipes, eq(productionRecipeLines.recipeId, productionRecipes.id))
        .innerJoin(productVariants, eq(productionRecipeLines.inputVariantId, productVariants.id))
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(inArray(productionRecipeLines.recipeId, recipeIds))
    : [];

  const deterministicBomByOutputVar = new Map<
    number,
    Array<(typeof recipeLines)[number]>
  >();
  for (const rec of activeRecipes) {
    const rLines = recipeLines.filter(
      (l) => Number(l.lineRecipeId) === Number(rec.id),
    );
    if (rLines.length > 0 && rLines.every((l) => !l.allowVariantChoice)) {
      deterministicBomByOutputVar.set(Number(rec.outputVariantId), rLines);
    }
  }

  let reusedInvoiceSadaqahGaps = 0;

  for (const w of wos) {
    const woId = Number(w.woId);
    const invId = Number(w.invoiceId);
    const it = itemsByInv.get(invId);
    const iismCount = it ? (iismCountByItem.get(Number(it.id)) ?? 0) : 0;
    const bomLines =
      w.baseVariantId != null
        ? deterministicBomByOutputVar.get(Number(w.baseVariantId))
        : undefined;

    if (
      w.invoiceStatus === "PAID" &&
      allocByInv.get(invId) === "NOT_COMPLETED"
    ) {
      reusedInvoiceSadaqahGaps += 1;
    }

    const cohort = classifyHistoricalWorkOrderCohort({
      invoiceStatus: w.invoiceStatus,
      hasRecordedMaterials: (matsCountByWo.get(woId) ?? 0) > 0,
      recordedMaterialsCost: w.materialsCost,
      hasExistingInvoiceItem: Boolean(it),
      existingInvoiceItemLineCost: it?.lineCost ?? null,
      existingServiceMaterialsCount: iismCount,
      serviceMaterialsSnapshotted: it?.serviceMaterialsSnapshotted ?? false,
      hasDeterministicServiceBom: Boolean(bomLines?.length),
    });
    countsByCohort[cohort] += 1;

    if (cohort === "COHORT_B1_DETERMINISTIC_BOM_CANDIDATE" && bomLines) {
      const outBaseQty = resolveEffectiveWorkOrderInvoiceBaseQuantity({
        woQuantity: Number(w.quantity),
        baseBaseQuantity: w.baseBaseQuantity,
      });
      let theoTotal = money(0);
      const proposedBomMaterials = bomLines.map((bl) => {
        const consumed = quantityNumber(
          new Decimal(bl.qtyPerOutputBase)
            .times(outBaseQty)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
        );
        const unitCost = snapshotUnitCost(bl.costPrice);
        const lineCost = calculateMaterialLineCost(unitCost, consumed);
        theoTotal = theoTotal.plus(lineCost);
        return {
          variantId: Number(bl.variantId),
          productName: bl.productName,
          baseQuantity: consumed,
          liveUnitCost: unitCost,
          theoreticalLineCost: toDbMoney(lineCost),
        };
      });
      reviewQueue.push({
        cohort,
        workOrderId: woId,
        orderNumber: w.orderNumber,
        invoiceId: invId,
        invoiceNumber: w.invoiceNumber,
        title: w.title,
        salePrice: String(w.salePrice),
        proposedBomMaterials,
        proposedTheoreticalCost: toDbMoney(round2(theoTotal)),
      });
    } else if (cohort === "COHORT_B2_CUSTOM_UNATTESTED_ZERO_COST") {
      reviewQueue.push({
        cohort,
        workOrderId: woId,
        orderNumber: w.orderNumber,
        invoiceId: invId,
        invoiceNumber: w.invoiceNumber,
        title: w.title,
        salePrice: String(w.salePrice),
      });
    }
  }

  return { countsByCohort, reusedInvoiceSadaqahGaps, reviewQueue };
}

/**
 * ينفّذ الردم الهيكلي والمحاسبي الحتمي (Cohort A + Layer-1 لـ B1/B2 + Cohort C + Sadaqah Reused Invoices)
 * مع تطبيق قوائم التوثيق الصريحة للمالك (`attestations`) داخل معاملة `withTx` ذرّية واحدة.
 */
export async function reconcileWorkOrderInvoiceHistoryInTx(
  tx: Tx,
  actor: Actor & { role?: string; isOwner?: boolean | null },
  options: {
    attestations?: AttestHistoricalWorkOrderMaterialsInput[];
    now?: Date;
  } = {},
): Promise<ReconcileWorkOrderInvoiceHistoryReport> {
  assertOwnerOrAdminAuthority(actor);
  await lockFinancialPostingGate(tx);

  const now = options.now ?? new Date();
  const activeLock = await getActiveLock(tx);

  const wos = await tx
    .select()
    .from(workOrders)
    .where(isNotNull(workOrders.invoiceId))
    .orderBy(asc(workOrders.id))
    .for("update");

  let cohortARepaired = 0;
  let cohortB1ItemsMaterialized = 0;
  let cohortB2ItemsMaterialized = 0;
  let cohortCItemsMaterialized = 0;
  let reusedInvoicesSadaqahSynced = 0;
  let retroCogsEntriesPosted = 0;
  let totalRetroCogsDelta = money(0);

  for (const wo of wos) {
    const woId = Number(wo.id);
    const invId = Number(wo.invoiceId);
    const inv = (
      await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, invId))
        .for("update")
        .limit(1)
    )[0];
    if (!inv) continue;

    const baseProdRow =
      wo.baseVariantId != null
        ? (
            await tx
              .select({
                name: products.name,
                isService: products.isService,
                allowZeroMaterialsWorkOrder: products.allowZeroMaterialsWorkOrder,
              })
              .from(productVariants)
              .innerJoin(products, eq(productVariants.productId, products.id))
              .where(eq(productVariants.id, Number(wo.baseVariantId)))
              .limit(1)
          )[0]
        : undefined;

    const deadStatuses = new Set(["RETURNED", "CANCELLED", "SUPERSEDED"]);
    if (deadStatuses.has(inv.status)) {
      const itemRes = await ensureWorkOrderInvoiceItemTx(tx, {
        wo: {
          id: woId,
          orderNumber: wo.orderNumber,
          title: wo.title,
          customizationText: wo.customizationText,
          quantity: Number(wo.quantity),
          salePrice: String(wo.salePrice),
          baseVariantId: wo.baseVariantId == null ? null : Number(wo.baseVariantId),
          baseProductUnitId:
            wo.baseProductUnitId == null ? null : Number(wo.baseProductUnitId),
          baseBaseQuantity:
            wo.baseBaseQuantity == null ? null : Number(wo.baseBaseQuantity),
        },
        inv: {
          id: invId,
          subtotal: String(inv.subtotal),
          status: inv.status,
        },
        baseProductName: baseProdRow?.name ?? null,
        lineCost: round2(money(wo.materialsCost ?? "0")),
        serviceMaterialsSnapshotted: false,
        markReturnedFull: true,
      });
      if (itemRes.created) cohortCItemsMaterialized += 1;
      continue;
    }

    const matRows = await tx
      .select({
        variantId: workOrderMaterials.variantId,
        baseQuantity: workOrderMaterials.baseQuantity,
        unitCost: workOrderMaterials.unitCost,
        lineCost: workOrderMaterials.lineCost,
        isService: products.isService,
        isBundle: products.isBundle,
      })
      .from(workOrderMaterials)
      .innerJoin(
        productVariants,
        eq(workOrderMaterials.variantId, productVariants.id),
      )
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(workOrderMaterials.workOrderId, woId))
      .orderBy(asc(workOrderMaterials.id));

    const { aggregated, totalMaterialsCost: computedMatCost } =
      aggregateMaterialsForInvoiceSnapshot(matRows);
    const headerMatCost = round2(money(wo.materialsCost ?? "0"));
    const trueMaterialsCost = aggregated.length > 0 ? computedMatCost : headerMatCost;

    const effectiveEntryDate = computeEffectiveOpenPeriodDate({
      originalInvoiceDate: inv.invoiceDate ?? inv.createdAt ?? now,
      cutoffDate: activeLock?.cutoffDate ?? null,
      now,
    });

    if (aggregated.length > 0 || trueMaterialsCost.gt(0)) {
      const existingItem = (
        await tx
          .select()
          .from(invoiceItems)
          .where(eq(invoiceItems.invoiceId, invId))
          .limit(1)
      )[0];
      const existingIismCount = existingItem
        ? (
            await tx
              .select({ id: invoiceItemServiceMaterials.id })
              .from(invoiceItemServiceMaterials)
              .where(
                eq(invoiceItemServiceMaterials.invoiceItemId, Number(existingItem.id)),
              )
          ).length
        : 0;

      const needsItemOrCostFix =
        !existingItem ||
        !round2(money(existingItem.lineCost)).eq(trueMaterialsCost) ||
        existingItem.serviceMaterialsSnapshotted !== true ||
        (aggregated.length > 0 && existingIismCount !== aggregated.length);

      if (needsItemOrCostFix) {
        const laborCost = round2(money(wo.laborCost ?? "0"));
        const expectedCostTotal = round2(trueMaterialsCost.plus(laborCost));

        if (!headerMatCost.eq(trueMaterialsCost)) {
          await tx
            .update(workOrders)
            .set({ materialsCost: toDbMoney(trueMaterialsCost) })
            .where(eq(workOrders.id, woId));
        }
        if (!round2(money(inv.costTotal ?? "0")).eq(expectedCostTotal)) {
          await tx
            .update(invoices)
            .set({ costTotal: toDbMoney(expectedCostTotal) })
            .where(eq(invoices.id, invId));
        }

        const itemRes = await ensureWorkOrderInvoiceItemTx(tx, {
          wo: {
            id: woId,
            orderNumber: wo.orderNumber,
            title: wo.title,
                        customizationText: wo.customizationText,
            quantity: Number(wo.quantity),
            salePrice: String(wo.salePrice),
            baseVariantId: wo.baseVariantId == null ? null : Number(wo.baseVariantId),
            baseProductUnitId:
              wo.baseProductUnitId == null ? null : Number(wo.baseProductUnitId),
            baseBaseQuantity:
              wo.baseBaseQuantity == null ? null : Number(wo.baseBaseQuantity),
          },
          inv: {
            id: invId,
            subtotal: String(inv.subtotal),
            status: inv.status,
          },
          baseProductName: baseProdRow?.name ?? null,
          lineCost: trueMaterialsCost,
          serviceMaterialsSnapshotted: true,
        });

        await replaceInvoiceServiceMaterialSnapshotTx(
          tx,
          itemRes.invoiceItemId,
          aggregated,
        );

        const postedRows = await tx
          .select({
            totalPostedCost: sql<string>`CAST(COALESCE(SUM(${accountingEntries.cost}), 0) AS CHAR)`,
          })
          .from(accountingEntries)
          .where(
            and(
              eq(accountingEntries.invoiceId, invId),
              sql`(${accountingEntries.entryType} = 'SALE' OR (${accountingEntries.entryType} = 'ADJUST' AND ${accountingEntries.dedupeKey} LIKE ${`WO-RETRO-COGS:${invId}:%`}))`,
            ),
          );
        const postedCogs = round2(money(postedRows[0]?.totalPostedCost ?? "0"));
        const delta = round2(trueMaterialsCost.minus(postedCogs));
        if (!delta.eq(0)) {
          const { dedupeKey } = await nextRetroCogsDedupeKeyTx(tx, invId);
          const absDelta = delta.abs();
          const retroLines = delta.gt(0)
            ? [debitLine("COGS", absDelta), creditLine("WORK_IN_PROGRESS", absDelta)]
            : [debitLine("WORK_IN_PROGRESS", absDelta), creditLine("COGS", absDelta)];
          const retroSource: PostingSourceComponents = delta.gt(0)
            ? {
                roleDebits: { COGS: absDelta },
                roleCredits: { WORK_IN_PROGRESS: absDelta },
              }
            : {
                roleDebits: { WORK_IN_PROGRESS: absDelta },
                roleCredits: { COGS: absDelta },
              };
          await postEntry(tx, {
            entryType: "ADJUST",
            dedupeKey,
            branchId: Number(inv.branchId),
            invoiceId: invId,
            customerId: inv.customerId == null ? null : Number(inv.customerId),
            revenue: money(0),
            cost: delta,
            profit: delta.neg(),
            amount: absDelta,
            entryDate: effectiveEntryDate,
            createdBy: actor.userId,
            notes: `ردم تكلفة مواد مسجّلة تاريخياً لأمر الشغل #${wo.orderNumber}`,
            postingIntent: createPostingIntent(
              "ADJUST_WO_RETRO_COGS",
              "ADJUST",
              retroLines,
              retroSource,
            ),
            postingSourceComponents: retroSource,
          });
          retroCogsEntriesPosted += 1;
          totalRetroCogsDelta = totalRetroCogsDelta.plus(delta);
        }

        await syncInvoiceSadaqahInTx(tx, invId, actor.userId, {
          effectiveDate: effectiveEntryDate,
        });
        cohortARepaired += 1;
      }
    } else {
      // Cohort B1 / B2 Layer 1: تجسيد بند الفاتورة فوراً لإنهاء «البنود (0)» دون اختلاق حركات مخزون.
      const allowZero = baseProdRow?.allowZeroMaterialsWorkOrder === true;
      const itemRes = await ensureWorkOrderInvoiceItemTx(tx, {
        wo: {
          id: woId,
          orderNumber: wo.orderNumber,
          title: wo.title,
          customizationText: wo.customizationText,
          quantity: Number(wo.quantity),
          salePrice: String(wo.salePrice),
          baseVariantId: wo.baseVariantId == null ? null : Number(wo.baseVariantId),
          baseProductUnitId:
            wo.baseProductUnitId == null ? null : Number(wo.baseProductUnitId),
          baseBaseQuantity:
            wo.baseBaseQuantity == null ? null : Number(wo.baseBaseQuantity),
        },
        inv: {
          id: invId,
          subtotal: String(inv.subtotal),
          status: inv.status,
        },
        baseProductName: baseProdRow?.name ?? null,
        lineCost: money(0),
        serviceMaterialsSnapshotted: allowZero,
        allowZeroMaterials: allowZero,
      });

      if (itemRes.created) {
        if (wo.baseVariantId != null && baseProdRow?.isService) {
          cohortB1ItemsMaterialized += 1;
        } else {
          cohortB2ItemsMaterialized += 1;
        }
      }
    }

    // إصلاح فجوة deliver.ts:619 للفواتير المُعاد استخدامها والتي بقيت صدقتها معلّقة على NOT_COMPLETED.
    if (inv.status === "PAID" && wo.status === "DELIVERED") {
      const alloc = (
        await tx
          .select({
            eligibilityStatus: sadaqahInvoiceAllocations.status,
          })
          .from(sadaqahInvoiceAllocations)
          .where(eq(sadaqahInvoiceAllocations.invoiceId, invId))
          .limit(1)
      )[0];
      if (!alloc || alloc.eligibilityStatus === "NOT_COMPLETED") {
        await syncInvoiceSadaqahInTx(tx, invId, actor.userId, {
          effectiveDate: effectiveEntryDate,
        });
        reusedInvoicesSadaqahSynced += 1;
      }
    }
  }

  let attestationsApplied = 0;
  for (const att of options.attestations ?? []) {
    const res = await attestHistoricalWorkOrderMaterialsInTx(tx, actor, {
      ...att,
      now,
    });
    attestationsApplied += 1;
    if (res.retroEntryDedupeKey) {
      retroCogsEntriesPosted += 1;
      totalRetroCogsDelta = totalRetroCogsDelta.plus(money(res.deltaCost));
    }
  }

  const postReview = await buildHistoricalWorkOrderReviewReport(tx);

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: actor.branchId ?? null },
    {
      action: "workOrder.reconcileInvoiceHistory",
      entityType: "systemReconciliation",
      entityId: 0,
      newValue: {
        scannedWorkOrders: wos.length,
        cohortARepaired,
        cohortB1ItemsMaterialized,
        cohortB2ItemsMaterialized,
        cohortCItemsMaterialized,
        reusedInvoicesSadaqahSynced,
        retroCogsEntriesPosted,
        totalRetroCogsDeltaIqd: toDbMoney(round2(totalRetroCogsDelta)),
        attestationsApplied,
      },
    },
  );

  return {
    scannedWorkOrders: wos.length,
    cohortARepaired,
    cohortB1ItemsMaterialized,
    cohortB2ItemsMaterialized,
    cohortCItemsMaterialized,
    reusedInvoicesSadaqahSynced,
    retroCogsEntriesPosted,
    totalRetroCogsDeltaIqd: toDbMoney(round2(totalRetroCogsDelta)),
    attestationsApplied,
    reviewQueue: postReview.reviewQueue,
  };
}
