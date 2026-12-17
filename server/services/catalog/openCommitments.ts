import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { appErrorMessage } from "@shared/errors";
import {
  bundleComponents,
  costRevaluationRequests,
  costUpdateWaveItems,
  costUpdateWaves,
  giftVoucherLines,
  giftVouchers,
  onlineOrderItems,
  onlineOrders,
  productUnits,
  productVariants,
  products,
  productionRecipeLines,
  productionRecipes,
  purchaseRequisitionItems,
  purchaseRequisitions,
  quotationItems,
  quotations,
  receptionDraftLines,
  receptionDrafts,
  reservationLines,
  reservations,
  stockAdjustmentRequests,
  stockTransferLines,
  stockTransfers,
  supplierInvoiceLines,
  supplierInvoices,
  workOrderMaterials,
  workOrders,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import { requireDb } from "../tx";

export interface OpenCommitmentCategory {
  key: string;
  label: string;
  count: number;
  affectedWhenNotSellable: boolean;
  affectedWhenNotMaterial: boolean;
}

export interface ProductOpenCommitmentsSummary {
  productId: number;
  total: number;
  categories: OpenCommitmentCategory[];
}

export async function getProductOpenCommitments(
  productId: number,
): Promise<ProductOpenCommitmentsSummary> {
  const db = requireDb();
  const variantRows = await db
    .select({ id: productVariants.id })
    .from(productVariants)
    .where(eq(productVariants.productId, productId));
  const variantIds = variantRows.map((r) => Number(r.id));
  if (!variantIds.length) {
    return { productId, total: 0, categories: [] };
  }
  const unitRows = await db
    .select({ id: productUnits.id })
    .from(productUnits)
    .where(inArray(productUnits.variantId, variantIds));
  const unitIds = unitRows.map((r) => Number(r.id));

  const [
    quoteRow,
    resRow,
    onlineRow,
    draftRow,
    bundleRow,
    recipeInputRow,
    woRow,
    reqRow,
    giftRow,
    stockAdjRow,
    costRevalRow,
    costWaveRow,
    supplierInvRow,
    transferRow,
  ] = await Promise.all([
    db
      .select({ n: sql<number>`count(distinct ${quotations.id})` })
      .from(quotationItems)
      .innerJoin(quotations, eq(quotationItems.quotationId, quotations.id))
      .where(
        and(
          inArray(quotationItems.variantId, variantIds),
          inArray(quotations.status, ["DRAFT", "SENT", "ACCEPTED"]),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${reservations.id})` })
      .from(reservationLines)
      .innerJoin(reservations, eq(reservationLines.reservationId, reservations.id))
      .where(
        and(
          inArray(reservationLines.variantId, variantIds),
          eq(reservations.status, "ACTIVE"),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${onlineOrders.id})` })
      .from(onlineOrderItems)
      .innerJoin(onlineOrders, eq(onlineOrderItems.onlineOrderId, onlineOrders.id))
      .where(
        and(
          inArray(onlineOrderItems.variantId, variantIds),
          inArray(onlineOrders.status, ["PENDING", "CONFIRMED", "PROCESSING"]),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${receptionDrafts.id})` })
      .from(receptionDraftLines)
      .innerJoin(receptionDrafts, eq(receptionDraftLines.draftId, receptionDrafts.id))
      .where(
        and(
          unitIds.length
            ? sql`(${inArray(receptionDraftLines.variantId, variantIds)} OR ${inArray(receptionDraftLines.productUnitId, unitIds)})`
            : inArray(receptionDraftLines.variantId, variantIds),
          eq(receptionDrafts.status, "OPEN"),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${bundleComponents.bundleVariantId})` })
      .from(bundleComponents)
      .innerJoin(productVariants, eq(bundleComponents.bundleVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          inArray(bundleComponents.componentVariantId, variantIds),
          eq(productVariants.isActive, true),
          eq(products.isActive, true),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${productionRecipes.id})` })
      .from(productionRecipeLines)
      .innerJoin(productionRecipes, eq(productionRecipeLines.recipeId, productionRecipes.id))
      .where(
        and(
          inArray(productionRecipeLines.inputVariantId, variantIds),
          eq(productionRecipes.isActive, true),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${workOrders.id})` })
      .from(workOrderMaterials)
      .innerJoin(workOrders, eq(workOrderMaterials.workOrderId, workOrders.id))
      .where(
        and(
          inArray(workOrderMaterials.variantId, variantIds),
          inArray(workOrders.status, ["RECEIVED", "IN_PROGRESS", "READY"]),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${purchaseRequisitions.id})` })
      .from(purchaseRequisitionItems)
      .innerJoin(
        purchaseRequisitions,
        eq(purchaseRequisitionItems.requisitionId, purchaseRequisitions.id),
      )
      .where(
        and(
          inArray(purchaseRequisitionItems.variantId, variantIds),
          inArray(purchaseRequisitions.status, [
            "DRAFT",
            "SUBMITTED",
            "APPROVED",
            "PARTIALLY_ORDERED",
          ]),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${giftVouchers.id})` })
      .from(giftVoucherLines)
      .innerJoin(giftVouchers, eq(giftVoucherLines.giftVoucherId, giftVouchers.id))
      .where(
        and(
          unitIds.length
            ? sql`(${inArray(giftVoucherLines.variantId, variantIds)} OR ${inArray(giftVoucherLines.productUnitId, unitIds)})`
            : inArray(giftVoucherLines.variantId, variantIds),
          inArray(giftVouchers.status, ["DRAFT", "PENDING_APPROVAL", "APPROVED"]),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${stockAdjustmentRequests.id})` })
      .from(stockAdjustmentRequests)
      .where(
        and(
          inArray(stockAdjustmentRequests.variantId, variantIds),
          eq(stockAdjustmentRequests.status, "PENDING_APPROVAL"),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${costRevaluationRequests.id})` })
      .from(costRevaluationRequests)
      .where(
        and(
          inArray(costRevaluationRequests.variantId, variantIds),
          eq(costRevaluationRequests.status, "PENDING_APPROVAL"),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${costUpdateWaves.id})` })
      .from(costUpdateWaveItems)
      .innerJoin(costUpdateWaves, eq(costUpdateWaveItems.waveId, costUpdateWaves.id))
      .where(
        and(
          inArray(costUpdateWaveItems.variantId, variantIds),
          eq(costUpdateWaves.status, "PENDING_APPROVAL"),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${supplierInvoices.id})` })
      .from(supplierInvoiceLines)
      .innerJoin(supplierInvoices, eq(supplierInvoiceLines.supplierInvoiceId, supplierInvoices.id))
      .where(
        and(
          inArray(supplierInvoiceLines.variantId, variantIds),
          inArray(supplierInvoices.status, ["DRAFT", "ON_HOLD", "MATCHED"]),
          eq(supplierInvoices.draftState, "ACTIVE"),
        ),
      ),
    db
      .select({ n: sql<number>`count(distinct ${stockTransfers.id})` })
      .from(stockTransferLines)
      .innerJoin(stockTransfers, eq(stockTransferLines.transferId, stockTransfers.id))
      .where(
        and(
          inArray(stockTransferLines.variantId, variantIds),
          eq(stockTransfers.status, "IN_TRANSIT"),
        ),
      ),
  ]);

  const categories: OpenCommitmentCategory[] = [
    {
      key: "openQuotations",
      label: "عروض أسعار مفتوحة (مسودة/مرسلة/مقبولة)",
      count: Number(quoteRow[0]?.n ?? 0),
      affectedWhenNotSellable: true,
      affectedWhenNotMaterial: false,
    },
    {
      key: "activeReservations",
      label: "حجوزات عملاء نشطة",
      count: Number(resRow[0]?.n ?? 0),
      affectedWhenNotSellable: true,
      affectedWhenNotMaterial: false,
    },
    {
      key: "activeOnlineOrders",
      label: "طلبات متجر إلكتروني قيد التنفيذ",
      count: Number(onlineRow[0]?.n ?? 0),
      affectedWhenNotSellable: true,
      affectedWhenNotMaterial: false,
    },
    {
      key: "openReceptionDrafts",
      label: "مسوّدات استقبال مفتوحة",
      count: Number(draftRow[0]?.n ?? 0),
      affectedWhenNotSellable: true,
      affectedWhenNotMaterial: true,
    },
    {
      key: "activeBundles",
      label: "بكجات نشطة تعتمد عليه كمكوّن",
      count: Number(bundleRow[0]?.n ?? 0),
      affectedWhenNotSellable: true,
      affectedWhenNotMaterial: false,
    },
    {
      key: "activeRecipesInput",
      label: "وصفات إنتاج/خدمة نشطة تعتمد عليه كمادة",
      count: Number(recipeInputRow[0]?.n ?? 0),
      affectedWhenNotSellable: false,
      affectedWhenNotMaterial: true,
    },
    {
      key: "openWorkOrders",
      label: "أوامر شغل مفتوحة تستهلكه كمادة",
      count: Number(woRow[0]?.n ?? 0),
      affectedWhenNotSellable: false,
      affectedWhenNotMaterial: true,
    },
    {
      key: "openRequisitions",
      label: "طلبات شراء مفتوحة",
      count: Number(reqRow[0]?.n ?? 0),
      affectedWhenNotSellable: false,
      affectedWhenNotMaterial: false,
    },
    {
      key: "pendingGifts",
      label: "سندات هدايا بانتظار الاعتماد أو التسليم",
      count: Number(giftRow[0]?.n ?? 0),
      affectedWhenNotSellable: true,
      affectedWhenNotMaterial: false,
    },
    {
      key: "pendingGovernance",
      label: "تسويات مخزنية أو إعادة تقييم تكلفة بانتظار الاعتماد",
      count:
        Number(stockAdjRow[0]?.n ?? 0) +
        Number(costRevalRow[0]?.n ?? 0) +
        Number(costWaveRow[0]?.n ?? 0),
      affectedWhenNotSellable: false,
      affectedWhenNotMaterial: false,
    },
    {
      key: "openSupplierInvoices",
      label: "مسودات فواتير موردين غير مرحّلة",
      count: Number(supplierInvRow[0]?.n ?? 0),
      affectedWhenNotSellable: false,
      affectedWhenNotMaterial: false,
    },
    {
      key: "inTransitTransfers",
      label: "تحويلات مخزنية بالطريق بين الفروع",
      count: Number(transferRow[0]?.n ?? 0),
      affectedWhenNotSellable: false,
      affectedWhenNotMaterial: false,
    },
  ].filter((c) => c.count > 0);

  const total = categories.reduce((sum, c) => sum + c.count, 0);
  return { productId, total, categories };
}

/**
 * حارس المنع الحتمي من تعطيل صنف مرتبط ببكج نشط أو وصفة نشطة أو طلب مفتوح (الخيار أ المعتمد):
 * يعرض أسماء البكجات وأرقام الطلبات المرتبطة فوراً ليتم فكّ الارتباط أو حسم الطلب أولاً.
 */
export async function assertNoOpenDeactivationCommitmentsTx(
  tx: Tx,
  productId: number,
  variantIdsInput?: readonly number[],
): Promise<void> {
  const variantIds =
    variantIdsInput && variantIdsInput.length
      ? Array.from(new Set(variantIdsInput.map(Number)))
      : (
          await tx
            .select({ id: productVariants.id })
            .from(productVariants)
            .where(eq(productVariants.productId, productId))
        ).map((r) => Number(r.id));
  if (!variantIds.length) return;

  const unitIds = (
    await tx
      .select({ id: productUnits.id })
      .from(productUnits)
      .where(inArray(productUnits.variantId, variantIds))
  ).map((r) => Number(r.id));

  const [
    activeBundles,
    activeRecipes,
    activeOnline,
    activeRes,
    openDrafts,
    openWorkOrders,
    openQuotations,
    openRequisitions,
    pendingGifts,
    pendingStockAdjustments,
    pendingCostRevals,
    pendingCostWaves,
    openSupplierInvoices,
    inTransitTransfers,
  ] = await Promise.all([
    tx
      .selectDistinct({ name: products.name })
      .from(bundleComponents)
      .innerJoin(productVariants, eq(bundleComponents.bundleVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          inArray(bundleComponents.componentVariantId, variantIds),
          eq(productVariants.isActive, true),
          eq(products.isActive, true),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ id: productionRecipes.id, name: products.name })
      .from(productionRecipeLines)
      .innerJoin(productionRecipes, eq(productionRecipeLines.recipeId, productionRecipes.id))
      .innerJoin(productVariants, eq(productionRecipes.outputVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          inArray(productionRecipeLines.inputVariantId, variantIds),
          eq(productionRecipes.isActive, true),
          eq(products.isActive, true),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ orderNumber: onlineOrders.orderNumber })
      .from(onlineOrderItems)
      .innerJoin(onlineOrders, eq(onlineOrderItems.onlineOrderId, onlineOrders.id))
      .where(
        and(
          inArray(onlineOrderItems.variantId, variantIds),
          inArray(onlineOrders.status, ["PENDING", "CONFIRMED", "PROCESSING"]),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ id: reservations.id })
      .from(reservationLines)
      .innerJoin(reservations, eq(reservationLines.reservationId, reservations.id))
      .where(
        and(
          inArray(reservationLines.variantId, variantIds),
          eq(reservations.status, "ACTIVE"),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ id: receptionDrafts.id })
      .from(receptionDraftLines)
      .innerJoin(receptionDrafts, eq(receptionDraftLines.draftId, receptionDrafts.id))
      .where(
        and(
          unitIds.length
            ? sql`(${inArray(receptionDraftLines.variantId, variantIds)} OR ${inArray(receptionDraftLines.productUnitId, unitIds)})`
            : inArray(receptionDraftLines.variantId, variantIds),
          eq(receptionDrafts.status, "OPEN"),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ orderNumber: workOrders.orderNumber })
      .from(workOrderMaterials)
      .innerJoin(workOrders, eq(workOrderMaterials.workOrderId, workOrders.id))
      .where(
        and(
          inArray(workOrderMaterials.variantId, variantIds),
          inArray(workOrders.status, ["RECEIVED", "IN_PROGRESS", "READY"]),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ quoteNumber: quotations.quoteNumber })
      .from(quotationItems)
      .innerJoin(quotations, eq(quotationItems.quotationId, quotations.id))
      .where(
        and(
          unitIds.length
            ? sql`(${inArray(quotationItems.variantId, variantIds)} OR ${inArray(quotationItems.productUnitId, unitIds)})`
            : inArray(quotationItems.variantId, variantIds),
          inArray(quotations.status, ["DRAFT", "SENT", "ACCEPTED"]),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ requisitionNumber: purchaseRequisitions.requisitionNumber })
      .from(purchaseRequisitionItems)
      .innerJoin(
        purchaseRequisitions,
        eq(purchaseRequisitionItems.requisitionId, purchaseRequisitions.id),
      )
      .where(
        and(
          unitIds.length
            ? sql`(${inArray(purchaseRequisitionItems.variantId, variantIds)} OR ${inArray(purchaseRequisitionItems.productUnitId, unitIds)})`
            : inArray(purchaseRequisitionItems.variantId, variantIds),
          inArray(purchaseRequisitions.status, [
            "DRAFT",
            "SUBMITTED",
            "APPROVED",
            "PARTIALLY_ORDERED",
          ]),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ giftNumber: giftVouchers.giftNumber })
      .from(giftVoucherLines)
      .innerJoin(giftVouchers, eq(giftVoucherLines.giftVoucherId, giftVouchers.id))
      .where(
        and(
          unitIds.length
            ? sql`(${inArray(giftVoucherLines.variantId, variantIds)} OR ${inArray(giftVoucherLines.productUnitId, unitIds)})`
            : inArray(giftVoucherLines.variantId, variantIds),
          inArray(giftVouchers.status, ["DRAFT", "PENDING_APPROVAL", "APPROVED"]),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ id: stockAdjustmentRequests.id })
      .from(stockAdjustmentRequests)
      .where(
        and(
          inArray(stockAdjustmentRequests.variantId, variantIds),
          eq(stockAdjustmentRequests.status, "PENDING_APPROVAL"),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ id: costRevaluationRequests.id })
      .from(costRevaluationRequests)
      .where(
        and(
          inArray(costRevaluationRequests.variantId, variantIds),
          eq(costRevaluationRequests.status, "PENDING_APPROVAL"),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ id: costUpdateWaves.id })
      .from(costUpdateWaveItems)
      .innerJoin(costUpdateWaves, eq(costUpdateWaveItems.waveId, costUpdateWaves.id))
      .where(
        and(
          inArray(costUpdateWaveItems.variantId, variantIds),
          eq(costUpdateWaves.status, "PENDING_APPROVAL"),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ id: supplierInvoices.id, externalInvoiceNumber: supplierInvoices.externalInvoiceNumber })
      .from(supplierInvoiceLines)
      .innerJoin(supplierInvoices, eq(supplierInvoiceLines.supplierInvoiceId, supplierInvoices.id))
      .where(
        and(
          inArray(supplierInvoiceLines.variantId, variantIds),
          inArray(supplierInvoices.status, ["DRAFT", "ON_HOLD", "MATCHED"]),
          eq(supplierInvoices.draftState, "ACTIVE"),
        ),
      )
      .limit(8),
    tx
      .selectDistinct({ transferNumber: stockTransfers.transferNumber })
      .from(stockTransferLines)
      .innerJoin(stockTransfers, eq(stockTransferLines.transferId, stockTransfers.id))
      .where(
        and(
          inArray(stockTransferLines.variantId, variantIds),
          eq(stockTransfers.status, "IN_TRANSIT"),
        ),
      )
      .limit(8),
  ]);

  const blockers: string[] = [];
  if (activeBundles.length) {
    blockers.push(`بكجات نشطة (${activeBundles.map((b) => `«${b.name}»`).join("، ")})`);
  }
  if (activeRecipes.length) {
    blockers.push(`وصفات إنتاج/خدمة نشطة (${activeRecipes.map((r) => `«${r.name}»`).join("، ")})`);
  }
  if (activeOnline.length) {
    blockers.push(`طلبات متجر قيد التجهيز (${activeOnline.map((o) => o.orderNumber).join("، ")})`);
  }
  if (activeRes.length) {
    blockers.push(`حجوزات زبائن نشطة (${activeRes.map((r) => `#${r.id}`).join("، ")})`);
  }
  if (openDrafts.length) {
    blockers.push(`مسودات استقبال مفتوحة (${openDrafts.map((d) => `#${d.id}`).join("، ")})`);
  }
  if (openWorkOrders.length) {
    blockers.push(`أوامر شغل مفتوحة (${openWorkOrders.map((w) => w.orderNumber).join("، ")})`);
  }
  if (openQuotations.length) {
    blockers.push(`عروض أسعار مفتوحة (${openQuotations.map((q) => q.quoteNumber).join("، ")})`);
  }
  if (openRequisitions.length) {
    blockers.push(`طلبات شراء مفتوحة (${openRequisitions.map((r) => r.requisitionNumber).join("، ")})`);
  }
  if (pendingGifts.length) {
    blockers.push(`سندات هدايا معلّقة (${pendingGifts.map((g) => g.giftNumber).join("، ")})`);
  }
  if (pendingStockAdjustments.length) {
    blockers.push(`طلبات تسوية مخزون بانتظار الاعتماد (${pendingStockAdjustments.map((s) => `#${s.id}`).join("، ")})`);
  }
  if (pendingCostRevals.length || pendingCostWaves.length) {
    const refs = [
      ...pendingCostRevals.map((c) => `تقييم #${c.id}`),
      ...pendingCostWaves.map((w) => `موجة #${w.id}`),
    ];
    blockers.push(`طلبات إعادة تقييم تكلفة معلّقة (${refs.join("، ")})`);
  }
  if (openSupplierInvoices.length) {
    blockers.push(
      `مسودات فواتير موردين غير مرحّلة (${openSupplierInvoices.map((s) => s.externalInvoiceNumber || `#${s.id}`).join("، ")})`,
    );
  }
  if (inTransitTransfers.length) {
    blockers.push(`تحويلات مخزنية بالطريق (${inTransitTransfers.map((t) => t.transferNumber).join("، ")})`);
  }

  if (blockers.length > 0) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "لا يمكن تعطيل هذا الصنف لوجود ارتباطات أو طلبات مفتوحة تعتمد عليه",
        why: `الصنف مرتبط حالياً بـ: ${blockers.join(" · ")}`,
        doThis:
          "فكّ ارتباط الصنف من البكجات/الوصفات النشطة أو أكمل الطلبات والحجوزات المفتوحة أولاً، ثم أعد تعطيله",
      }),
    });
  }
}
