import Decimal from "decimal.js";
import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  buildWorkOrderInvoiceItemName,
  buildWorkOrderInvoiceSpecSnapshot,
  type WorkOrderInvoiceSpecSnapshot,
} from "@shared/workOrderInvoiceContract";
import { titleForChannel } from "@shared/productChannelTitles";
import {
  invoiceItemServiceMaterials,
  invoiceItems,
  productUnits,
  productVariants,
  products,
  workOrderMaterials,
  type WorkOrder,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { money, round2 } from "../money";
import type { requireWorkOrderBaseSnapshot } from "./baseInventorySnapshot";

export type WorkOrderBaseSnapshot = NonNullable<
  ReturnType<typeof requireWorkOrderBaseSnapshot>
>;

export interface RawWorkOrderMaterialForSnapshot {
  variantId: number | string;
  baseQuantity: number | string;
  unitCost?: string | number | null;
  lineCost?: string | number | null;
}

export interface VariantKindFlags {
  isService?: boolean | null;
  isBundle?: boolean | null;
}

export interface AggregatedServiceMaterialSnapshot {
  materialVariantId: number;
  baseQuantity: number;
  unitCost: string;
  lineCost: string;
}

export interface WorkOrderInvoiceLineEconomicsInput {
  workOrderId: number;
  orderNumber: string;
  title?: string | null;
  customizationText?: string | null;
  quantity: number | string;
  salePrice: string | number;
  materialsCost: string | number;
  baseSnapshot?: WorkOrderBaseSnapshot | null;
  baseProductName?: string | null;
  allowZeroMaterials?: boolean;
  zeroMaterialsConfirmed?: boolean;
}

export interface WorkOrderInvoiceLineEconomics {
  variantId: number | null;
  productUnitId: number | null;
  workOrderId: number;
  quantity: string;
  baseQuantity: number;
  unitPrice: string;
  unitCost: string;
  lineCost: string;
  total: string;
  itemNameSnapshot: string;
  specSnapshotJson: WorkOrderInvoiceSpecSnapshot;
  serviceMaterialsSnapshotted: true;
}

/**
 * تصحيح ذري للقطة الوحدة/الكمية للأوامر التاريخية قبل هجرة 0363 (موحّد بين التسليم المباشر والإرسال للتوصيل).
 */
export async function repairWorkOrderBaseUnitSnapshotInTx(
  tx: Tx,
  wo: Pick<
    WorkOrder,
    | "id"
    | "quantity"
    | "baseVariantId"
    | "baseProductUnitId"
    | "baseBaseQuantity"
    | "baseConsumesInventory"
  >,
): Promise<void> {
  if (wo.baseVariantId == null || wo.baseProductUnitId != null) return;

  const allUnits = await tx
    .select({
      id: productUnits.id,
      isBaseUnit: productUnits.isBaseUnit,
      isActive: productUnits.isActive,
      conversionFactor: productUnits.conversionFactor,
    })
    .from(productUnits)
    .where(eq(productUnits.variantId, Number(wo.baseVariantId)));

  type UnitRow = (typeof allUnits)[number];
  const pickBestUnit = (rows: UnitRow[]): UnitRow | undefined => {
    const byIdAsc = (a: UnitRow, b: UnitRow) => Number(a.id) - Number(b.id);
    const t1 = rows.filter((u) => u.isBaseUnit && u.isActive);
    if (t1.length) return t1.sort(byIdAsc)[0];
    const t2 = rows.filter(
      (u) => u.isActive && Number(u.conversionFactor) === 1,
    );
    if (t2.length) return t2.sort(byIdAsc)[0];
    const t3 = rows.filter((u) => u.isBaseUnit);
    if (t3.length) return t3.sort(byIdAsc)[0];
    return rows.sort(byIdAsc)[0];
  };
  const bestUnit = pickBestUnit(allUnits);

  const productRow = bestUnit
    ? (
        await tx
          .select({ isService: products.isService })
          .from(productVariants)
          .innerJoin(products, eq(productVariants.productId, products.id))
          .where(eq(productVariants.id, Number(wo.baseVariantId)))
          .limit(1)
      )[0]
    : undefined;

  if (bestUnit && productRow != null) {
    const convFactor = Number(bestUnit.conversionFactor);
    const computedBaseQty = Math.max(
      1,
      Math.round(Number(wo.quantity) * convFactor),
    );
    const baseConsumesInventory = productRow.isService === false;

    await tx.execute(
      sql`UPDATE \`workOrders\`
          SET \`baseProductUnitId\`     = ${Number(bestUnit.id)},
              \`baseBaseQuantity\`      = ${computedBaseQty},
              \`baseConsumesInventory\` = ${baseConsumesInventory ? 1 : 0}
          WHERE id = ${Number(wo.id)}
            AND \`baseProductUnitId\` IS NULL`,
    );

    (wo as { baseProductUnitId: number | null }).baseProductUnitId = Number(
      bestUnit.id,
    );
    (wo as { baseBaseQuantity: number | null }).baseBaseQuantity =
      computedBaseQty;
    (wo as { baseConsumesInventory: boolean | null }).baseConsumesInventory =
      baseConsumesInventory;
  }
}

/**
 * يحسب حقول بند فاتورة أمر الشغل (`invoiceItems`) بدقة عشرية صارمة:
 * - `baseQuantity` عدد صحيح موجب دائماً (`TRAP-01`).
 * - `lineCost = materialsCost` دائماً (`TRAP-04` — تكلفة المواد المحاسبية دون رسملة الأجور التحليلية).
 * - `unitCost = round2(materialsCost / effectiveBaseQty)` (يصلح خطأ القسمة على `wo.quantity` عند اختلاف معامل التحويل).
 */
export function computeWorkOrderInvoiceLineEconomics(
  input: WorkOrderInvoiceLineEconomicsInput,
): WorkOrderInvoiceLineEconomics {
  const qty = Math.max(1, Math.round(Number(input.quantity) || 1));
  const effectiveBaseQty = Math.max(
    1,
    Math.round(Number(input.baseSnapshot?.baseQuantity ?? qty)),
  );
  const salePriceD = round2(money(input.salePrice));
  const materialsCostD = Decimal.max(0, round2(money(input.materialsCost ?? "0")));
  const unitPriceD = round2(salePriceD.dividedBy(qty));
  const unitCostD = round2(materialsCostD.dividedBy(effectiveBaseQty));

  const itemNameSnapshot = buildWorkOrderInvoiceItemName({
    orderNumber: input.orderNumber,
    title: input.title,
    baseProductName: input.baseProductName,
  });

  const specSnapshotJson = buildWorkOrderInvoiceSpecSnapshot({
    workOrderId: Number(input.workOrderId),
    orderNumber: input.orderNumber,
    title: input.title,
    customizationText: input.customizationText,
    allowZeroMaterials: input.allowZeroMaterials,
    zeroMaterialsConfirmed: input.zeroMaterialsConfirmed,
  });

  return {
    variantId: input.baseSnapshot?.variantId ?? null,
    productUnitId: input.baseSnapshot?.productUnitId ?? null,
    workOrderId: Number(input.workOrderId),
    quantity: Number(qty).toFixed(3),
    baseQuantity: effectiveBaseQty,
    unitPrice: unitPriceD.toFixed(2),
    unitCost: unitCostD.toFixed(2),
    lineCost: materialsCostD.toFixed(2),
    total: salePriceD.toFixed(2),
    itemNameSnapshot,
    specSnapshotJson,
    serviceMaterialsSnapshotted: true,
  };
}

/**
 * يجمّع أسطر `workOrderMaterials` المستهلكة حسب `variantId` لإدراجها في `invoiceItemServiceMaterials` (`TRAP-02`):
 * - يمنع تكرار `(invoiceItemId, materialVariantId)` (`uq_iism_item_material`).
 * - يتخطّى الأصناف الخدمية والبكجات والكميات غير الموجبة (`chk_iism_quantity_positive`).
 * - يحافظ على ٤ منازل عشرية للكمية ويزن `unitCost` من مجموع `lineCost`.
 */
export function aggregateWorkOrderMaterialsForSnapshot(
  rows: readonly RawWorkOrderMaterialForSnapshot[],
  variantFlags?: ReadonlyMap<number, VariantKindFlags>,
): AggregatedServiceMaterialSnapshot[] {
  const grouped = new Map<
    number,
    { sumBaseQty: Decimal; sumLineCost: Decimal }
  >();

  for (const row of rows) {
    const variantId = Number(row.variantId);
    if (!Number.isInteger(variantId) || variantId <= 0) continue;
    const flags = variantFlags?.get(variantId);
    if (flags?.isService === true || flags?.isBundle === true) continue;

    const qtyD = new Decimal(String(row.baseQuantity ?? 0)).toDecimalPlaces(
      4,
      Decimal.ROUND_HALF_UP,
    );
    if (qtyD.lte(0)) continue;

    const rowLineCost =
      row.lineCost != null && String(row.lineCost).trim() !== ""
        ? round2(money(row.lineCost))
        : round2(money(row.unitCost ?? "0").times(qtyD));
    const clampedLineCost = Decimal.max(0, rowLineCost);

    const existing = grouped.get(variantId);
    if (existing) {
      existing.sumBaseQty = existing.sumBaseQty
        .plus(qtyD)
        .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
      existing.sumLineCost = round2(existing.sumLineCost.plus(clampedLineCost));
    } else {
      grouped.set(variantId, {
        sumBaseQty: qtyD,
        sumLineCost: clampedLineCost,
      });
    }
  }

  return Array.from(grouped.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, agg]) => agg.sumBaseQty.gt(0))
    .map(([materialVariantId, agg]) => {
      const sumLineCost = Decimal.max(0, round2(agg.sumLineCost));
      const weightedUnitCost = Decimal.max(
        0,
        round2(sumLineCost.dividedBy(agg.sumBaseQty)),
      );
      return {
        materialVariantId,
        baseQuantity: agg.sumBaseQty.toNumber(),
        unitCost: weightedUnitCost.toFixed(2),
        lineCost: sumLineCost.toFixed(2),
      };
    });
}

export interface MaterializeWorkOrderInvoiceItemsParams {
  wo: Pick<
    WorkOrder,
    | "id"
    | "orderNumber"
    | "title"
    | "customizationText"
    | "quantity"
    | "salePrice"
    | "materialsCost"
  >;
  invoiceId: number;
  baseSnapshot?: WorkOrderBaseSnapshot | null;
}

/**
 * يُنشئ ذرّياً سطر `invoiceItems` الموحّد + لقطة `invoiceItemServiceMaterials` لأي فاتورة `WORKORDER`
 * (سواء كان الأمر مرتبطاً بصنف كتالوج أو خدمة مخصّصة بلا `baseVariantId`).
 */
export async function materializeWorkOrderInvoiceItemsInTx(
  tx: Tx,
  params: MaterializeWorkOrderInvoiceItemsParams,
): Promise<{
  invoiceItemId: number;
  snapshottedMaterialsCount: number;
}> {
  const { wo, invoiceId, baseSnapshot } = params;

  const productNameRow =
    baseSnapshot != null
      ? (
          await tx
            .select({
              name: products.name,
              invoiceLabel: products.invoiceLabel,
              shortTitle: products.shortTitle,
              allowZeroMaterialsWorkOrder: products.allowZeroMaterialsWorkOrder,
            })
            .from(productVariants)
            .innerJoin(products, eq(productVariants.productId, products.id))
            .where(eq(productVariants.id, baseSnapshot.variantId))
            .limit(1)
        )[0]
      : undefined;

  const baseProductName = productNameRow
    ? titleForChannel(productNameRow, "invoice")
    : null;

  const line = computeWorkOrderInvoiceLineEconomics({
    workOrderId: Number(wo.id),
    orderNumber: wo.orderNumber,
    title: wo.title,
    customizationText: wo.customizationText,
    quantity: wo.quantity,
    salePrice: wo.salePrice,
    materialsCost: wo.materialsCost,
    baseSnapshot: baseSnapshot ?? null,
    baseProductName,
    allowZeroMaterials: productNameRow?.allowZeroMaterialsWorkOrder === true,
  });

  const itemRes = await tx.insert(invoiceItems).values({
    invoiceId,
    variantId: line.variantId,
    productUnitId: line.productUnitId,
    workOrderId: line.workOrderId,
    quantity: line.quantity,
    baseQuantity: line.baseQuantity,
    unitPrice: line.unitPrice,
    unitCost: line.unitCost,
    lineCost: line.lineCost,
    serviceMaterialsSnapshotted: line.serviceMaterialsSnapshotted,
    discountAmount: "0",
    total: line.total,
    itemNameSnapshot: line.itemNameSnapshot,
    specSnapshotJson: line.specSnapshotJson,
  });
  const invoiceItemId = extractInsertId(itemRes);

  const rawMats = await tx
    .select({
      variantId: workOrderMaterials.variantId,
      baseQuantity: workOrderMaterials.baseQuantity,
      unitCost: workOrderMaterials.unitCost,
      lineCost: workOrderMaterials.lineCost,
    })
    .from(workOrderMaterials)
    .where(eq(workOrderMaterials.workOrderId, Number(wo.id)))
    .orderBy(asc(workOrderMaterials.id));

  let snapshottedMaterialsCount = 0;
  if (rawMats.length > 0) {
    const matVariantIds = Array.from(
      new Set(rawMats.map((m) => Number(m.variantId)).filter((id) => id > 0)),
    ).sort((a, b) => a - b);

    const variantRows =
      matVariantIds.length > 0
        ? await tx
            .select({
              variantId: productVariants.id,
              isService: products.isService,
              isBundle: products.isBundle,
            })
            .from(productVariants)
            .innerJoin(products, eq(productVariants.productId, products.id))
            .where(inArray(productVariants.id, matVariantIds))
        : [];

    const variantFlags = new Map<number, VariantKindFlags>(
      variantRows.map((r) => [
        Number(r.variantId),
        { isService: r.isService, isBundle: r.isBundle },
      ]),
    );

    const aggregated = aggregateWorkOrderMaterialsForSnapshot(
      rawMats,
      variantFlags,
    );
    if (aggregated.length > 0) {
      await tx.insert(invoiceItemServiceMaterials).values(
        aggregated.map((m) => ({
          invoiceItemId,
          materialVariantId: m.materialVariantId,
          baseQuantity: m.baseQuantity,
          unitCost: m.unitCost,
          lineCost: m.lineCost,
        })),
      );
      snapshottedMaterialsCount = aggregated.length;
    }
  }

  return { invoiceItemId, snapshottedMaterialsCount };
}
