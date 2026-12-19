import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { addQuantities, multiplyQuantities, quantityDecimal, subtractQuantities } from "@shared/quantity";
import {
  branchStock,
  bundleComponents,
  onlineOrderItems,
  onlineOrders,
  products,
  productUnits,
  productVariants,
  reservationStock,
  workOrderMaterials,
  workOrders,
} from "../../../drizzle/schema";
import type { DB, Tx } from "../../db";
import { lockInventoryVariants } from "../inventory/stockLock";

/**
 * لقطة المخزون الحاكمة لكل (variant × branch).
 *
 * - `onHandBase` موقّع عمداً: لا نخفي العجز المخزني التاريخي.
 * - `availableBase` هو ATP التشغيلي، لذلك لا ينزل عن الصفر.
 * - `reservedBase` يجمع الحجز الرسمي وتخصيص طلبات المتجر النشطة. الطلب الإلكتروني
 *   نفسه هو سجل التخصيص القابل للتدقيق؛ CANCELLED/SHIPPED/DELIVERED تحرّره بحالته.
 * - البكج لا يملك رصيداً مستقلاً؛ تُشتق طاقته من مكوّناته مرة واحدة، ولا يُطرح
 *   أي صف legacy في reservationStock خاص بالـbundle مرةً ثانية.
 */
export interface VariantAvailability {
  onHandBase: number;
  /** صف reservationStock الرسمي وحده؛ يُفصل داخلياً لحسم تحويل صاحب الحجز. */
  formalReservationBase: number;
  reservedBase: number;
  availableBase: number;
  hasStockRow: boolean;
  isBundle: boolean;
  isService: boolean;
  allowBackorder?: boolean;
  /** للبكج وحده: تفسير الطاقة المشتقّة — من يحدّها وهل يمنع البيع. `null` لغير البكج. */
  bundleCapacity: BundleCapacity | null;
}

/**
 * سبب طاقة البكج كما تُعرَض للمستخدم. صفرٌ بلا سبب كان يجعل البكج يبدو معطوباً وهو يعمل:
 * لا فرق بصرياً بين «بكج بلا وصفة» (بيانات معطوبة) و«مكوّن نافد» (حالة تشغيلية عادية).
 */
export type BundleCapacityStatus =
  /** الوصفة سليمة ومكوّناتها تكفي لبكجٍ واحد على الأقل. */
  | "OK"
  /** منتجٌ موسومٌ بكجاً بلا مكوّنات — بيانات معطوبة تمنع البيع (حارس createSale نفسه). */
  | "NO_RECIPE"
  /** مكوّنٌ معطَّل (منتجه أو متغيّره) — البيع مرفوض حتى لو توفّر رصيده. */
  | "COMPONENT_INACTIVE"
  /** مكوّنٌ محذوف/بكجٌ متداخل — لا يمكن اشتقاق الطاقة أصلاً. */
  | "COMPONENT_UNRESOLVED"
  /** الوصفة سليمة لكن أضعف مكوّن لا يكفي لبكجٍ واحد. */
  | "COMPONENT_OUT_OF_STOCK";

export interface BundleCapacity {
  status: BundleCapacityStatus;
  /** المكوّن الذي يحدّ الطاقة (الأشحّ) — مصدرُ الرقم المعروض، و«ماذا أشتري» عملياً. */
  limiting: {
    variantId: number;
    productName: string;
    sku: string | null;
    /** كم وحدة أساس من المكوّن يحتاجها بكجٌ واحد. */
    requiredPerBundle: number;
    componentOnHandBase: number;
    componentAvailableBase: number;
  } | null;
}

type QueryDb = DB | Tx;

/** يوسّع اتحاد البكجات ومكوّناتها قبل أول mutex، كي لا نقفل bundle ثم مكوّناً أدنى. */
async function availabilityVariantClosure(db: QueryDb, seedIds: number[]): Promise<number[]> {
  const all = new Set<number>();
  let frontier = Array.from(new Set(seedIds)).sort((a, b) => a - b);
  while (frontier.length) {
    const current = frontier.filter((id) => !all.has(id));
    if (!current.length) break;
    current.forEach((id) => all.add(id));
    const bundles = await db
      .select({ variantId: productVariants.id })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(and(inArray(productVariants.id, current), eq(products.isBundle, true)));
    if (!bundles.length) break;
    const components = await db
      .select({ componentVariantId: bundleComponents.componentVariantId })
      .from(bundleComponents)
      .where(inArray(bundleComponents.bundleVariantId, bundles.map((row) => Number(row.variantId))));
    frontier = components.map((row) => Number(row.componentVariantId));
  }
  return Array.from(all).sort((a, b) => a - b);
}

export interface LoadVariantAvailabilityOptions {
  /**
   * قراءة حاليّة مع قفل حتمي للمتغيّرات. تستعملها كتابة الطلب الإلكتروني كي تتسلسل
   * محاولتان على آخر قطعة حتى لو بدأت كلتاهما قبل التزام الأخرى تحت REPEATABLE READ.
   */
  lock?: boolean;
  /** داخلي: استدعاء الجذر قفل اتحاد البكج/المكوّنات مسبقاً. */
  lockVariantsPrelocked?: boolean;
  /** الطلب الجاري إدراجه يخصّص مخزونه في صفوفه؛ نستثنيه عند فحصه الذاتي فقط. */
  excludeOnlineOrderId?: number;
  /** أمر الشغل الجاري بدؤه أو تعديل مواده يخصّص خاماته وهو بحالة RECEIVED؛ نستثنيه عند فحصه الذاتي فقط. */
  excludeWorkOrderId?: number;
}

// أثناء النشر المختلط قد يكتب إصدارٌ قديم NULL؛ تاريخ الطلب هو fallback حتمي لا حجزٌ أبدي.
const activeOnlineAllocationCondition = sql`
  ${onlineOrders.invoiceId} IS NULL
  AND (
    ${onlineOrders.status} IN ('CONFIRMED', 'PROCESSING')
    OR (
      ${onlineOrders.status} = 'PENDING'
      AND COALESCE(
        \`onlineOrders\`.\`reservationExpiresAt\`,
        DATE_ADD(\`onlineOrders\`.\`orderDate\`, INTERVAL 24 HOUR)
      ) > CURRENT_TIMESTAMP(3)
    )
  )
`;

export interface LockedProductUnit {
  id: number;
  variantId: number;
  unitName: string;
  conversionFactor: string;
  isActive: boolean;
}

/**
 * قفل وحدات المنتج هو mutex معنى الكمية في طلب المتجر. يجب أخذه بعد قفل العميل
 * وقبل variant/branchStock ثم صفوف الطلبات، كي لا يتغيّر conversionFactor بين
 * لقطة السلة وتثبيت تخصيصها، وكي يشترك الإنشاء والتعديل في ترتيب أقفال واحد.
 */
export async function lockProductUnitsForOnlineAllocation(
  db: QueryDb,
  productUnitIds: number[],
): Promise<LockedProductUnit[]> {
  const ids = Array.from(new Set(productUnitIds.map(Number).filter((id) =>
    Number.isSafeInteger(id) && id > 0))).sort((a, b) => a - b);
  if (!ids.length) return [];
  const rows = await db
    .select({
      id: productUnits.id,
      variantId: productUnits.variantId,
      unitName: productUnits.unitName,
      conversionFactor: productUnits.conversionFactor,
      isActive: productUnits.isActive,
    })
    .from(productUnits)
    .where(inArray(productUnits.id, ids))
    .orderBy(asc(productUnits.id))
    .for("update");
  return rows.map((row) => ({
    id: Number(row.id),
    variantId: Number(row.variantId),
    unitName: row.unitName,
    conversionFactor: String(row.conversionFactor),
    isActive: row.isActive === true,
  }));
}

/** يمنع تغيير معنى وحدة طلب نشط؛ وإلا يحجز الطلب عاملاً ثم يشحن عاملاً آخر. */
export async function assertNoActiveOnlineOrderUnitChanges(
  db: QueryDb,
  productUnitIds: number[],
): Promise<void> {
  const ids = Array.from(new Set(productUnitIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)));
  if (!ids.length) return;
  // لا يكفي قفل onlineOrderItems: قد يرى التعديل «لا طلب» ثم ينتظر وحدةً قفلها
  // إنشاء الطلب، وبعد التزامه يغيّر العامل. الوحدة أولاً تجعل الفحص Current Read صحيحاً.
  await lockProductUnitsForOnlineAllocation(db, ids);
  const active = (
    await db
      .select({ productUnitId: onlineOrderItems.productUnitId })
      .from(onlineOrderItems)
      .innerJoin(onlineOrders, eq(onlineOrderItems.onlineOrderId, onlineOrders.id))
      .where(and(
        activeOnlineAllocationCondition,
        inArray(onlineOrderItems.productUnitId, ids),
      ))
      .for("update")
      .limit(1)
  )[0];
  if (active) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "لا يمكن تغيير معامل/حالة وحدة مرتبطة بطلب متجر نشط — ألغِ الطلب أو أرسله أولاً",
    });
  }
}

/** يمنع تبديل وصفة بكج طلبه زبون ولم يُحسم بعد. */
export async function assertNoActiveOnlineOrderBundleChange(
  db: QueryDb,
  bundleVariantId: number,
): Promise<void> {
  const active = (
    await db
      .select({ id: onlineOrderItems.id })
      .from(onlineOrderItems)
      .innerJoin(onlineOrders, eq(onlineOrderItems.onlineOrderId, onlineOrders.id))
      .where(and(
        activeOnlineAllocationCondition,
        eq(onlineOrderItems.variantId, bundleVariantId),
      ))
      .for("update")
      .limit(1)
  )[0];
  if (active) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "لا يمكن تغيير مكوّنات بكج مرتبط بطلب متجر نشط — ألغِ الطلب أو أرسله أولاً",
    });
  }
}

async function loadOnlineAllocatedBase(
  db: QueryDb,
  branchId: number,
  variantIds: number[],
  options: LoadVariantAvailabilityOptions,
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (!variantIds.length) return result;

  const orderConditions = [
    eq(onlineOrders.branchId, branchId),
    activeOnlineAllocationCondition,
  ];
  if (options.excludeOnlineOrderId != null) {
    orderConditions.push(ne(onlineOrders.id, options.excludeOnlineOrderId));
  }

  // البنود المباشرة فقط. بند البكج لا يُخصَّص على variant وهمي بل يُوسَّع أدناه.
  const directQuery = db
    .select({
      variantId: onlineOrderItems.variantId,
      baseQuantity: onlineOrderItems.baseQuantity,
    })
    .from(onlineOrderItems)
    .innerJoin(onlineOrders, eq(onlineOrderItems.onlineOrderId, onlineOrders.id))
    .innerJoin(productVariants, eq(onlineOrderItems.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(and(
      ...orderConditions,
      eq(products.isBundle, false),
      inArray(onlineOrderItems.variantId, variantIds),
    ))
    .orderBy(asc(onlineOrderItems.variantId), asc(onlineOrderItems.id));
  const directRows = options.lock ? await directQuery.for("share") : await directQuery;
  for (const row of directRows) {
    const variantId = Number(row.variantId);
    result.set(variantId, addQuantities(result.get(variantId) ?? 0, Math.max(0, Number(row.baseQuantity))));
  }

  // تخصيص البكج = كمية البكج الأساس × كمية المكوّن في الوصفة. لا نضيف تخصيصاً
  // للبكج نفسه، وبذلك لا يحدث double subtraction عند اشتراك بكج وبند مباشر بمكوّن واحد.
  const bundleQuery = db
    .select({
      orderItemId: onlineOrderItems.id,
      baseQuantity: onlineOrderItems.baseQuantity,
      componentVariantId: bundleComponents.componentVariantId,
      componentBaseQuantity: bundleComponents.componentBaseQuantity,
    })
    .from(onlineOrderItems)
    .innerJoin(onlineOrders, eq(onlineOrderItems.onlineOrderId, onlineOrders.id))
    .innerJoin(productVariants, eq(onlineOrderItems.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .innerJoin(bundleComponents, eq(bundleComponents.bundleVariantId, onlineOrderItems.variantId))
    .where(and(
      ...orderConditions,
      eq(products.isBundle, true),
      inArray(bundleComponents.componentVariantId, variantIds),
    ))
    .orderBy(asc(bundleComponents.componentVariantId), asc(onlineOrderItems.id));
  const bundleRows = options.lock ? await bundleQuery.for("share") : await bundleQuery;
  for (const row of bundleRows) {
    const variantId = Number(row.componentVariantId);
    const allocated = multiplyQuantities(Math.max(0, Number(row.baseQuantity)), Math.max(0, Number(row.componentBaseQuantity)));
    result.set(variantId, addQuantities(result.get(variantId) ?? 0, allocated));
  }
  return result;
}

/**
 * تخصيص خامات وأصناف أوامر الشغل المستلمة (RECEIVED) التي لم يبدأ تنفيذها بعد:
 * عند البدء (IN_PROGRESS) يُخصم الرصيد فعلياً من branchStock وتخرج الحالة تلقائياً من RECEIVED
 * في نفس المعاملة الذرية، وعند الإلغاء (CANCELLED) تتحرر فوراً بلا جدول حجز منفصل ينجرف.
 *
 * سلامة الأقفال (منع deadlock مع أوامر الشغل):
 *   1. نقرأ `workOrderMaterials` أولاً قراءةً حالية (`FOR SHARE` تحت `lockInventoryVariants`)؛
 *      فإن لم توجد أسطر للصنف نخرج فوراً بصفر أقفال على جدول `workOrders`.
 *   2. نستبعد بلقطة غير قافلة كل أمر تجاوز حالة `RECEIVED` أو يتبع فرعاً آخر — لأن `RECEIVED`
 *      حالة ابتدائية أحادية الاتجاه لا يعود إليها أي أمر بعد مغادرتها، و`branchId` ثابت؛
 *      فلا نلمس ولا نقفل رؤوس أوامر `IN_PROGRESS`/`READY`/`DELIVERED`/`CANCELLED` أبداً.
 *   3. نقفل بالمفتاح الأساسي (`LOCK_REC_NOT_GAP` بلا أقفال فجوات) الأوامر المرشحة المتبقية فقط،
 *      بينما تقفل مسارات `startWorkOrder` و`setWorkOrderMaterialsInTx` أصناف المخزون قبل رأس الأمر.
 */
async function loadWorkOrderAllocatedBase(
  db: QueryDb,
  branchId: number,
  variantIds: number[],
  options: LoadVariantAvailabilityOptions,
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (!variantIds.length) return result;

  const matConditions = [
    eq(products.isBundle, false),
    eq(products.isService, false),
    inArray(workOrderMaterials.variantId, variantIds),
  ];
  if (options.excludeWorkOrderId != null) {
    matConditions.push(ne(workOrderMaterials.workOrderId, options.excludeWorkOrderId));
  }

  const matQuery = db
    .select({
      workOrderId: workOrderMaterials.workOrderId,
      variantId: workOrderMaterials.variantId,
      baseQuantity: workOrderMaterials.baseQuantity,
    })
    .from(workOrderMaterials)
    .innerJoin(productVariants, eq(workOrderMaterials.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(and(...matConditions))
    .orderBy(asc(workOrderMaterials.variantId), asc(workOrderMaterials.id));
  const matRows = options.lock ? await matQuery.for("share") : await matQuery;
  if (!matRows.length) return result;

  const candidateOrderIds = Array.from(
    new Set(matRows.map((row) => Number(row.workOrderId))),
  ).sort((a, b) => a - b);

  // تصفية غير قافلة تستبعد الأوامر التاريخية التي غادرت RECEIVED سلفاً أو تخص فرعاً آخر،
  // مع الإبقاء على ما ظهر RECEIVED في اللقطة أو أُدرج بعدها للتحقق الحالي على المفتاح الأساسي.
  const snapshotOrders = await db
    .select({
      id: workOrders.id,
      branchId: workOrders.branchId,
      status: workOrders.status,
    })
    .from(workOrders)
    .where(inArray(workOrders.id, candidateOrderIds));
  const snapshotById = new Map(
    snapshotOrders.map((row) => [Number(row.id), row]),
  );
  const activeCandidateIds = candidateOrderIds.filter((id) => {
    const snap = snapshotById.get(id);
    if (!snap) return true;
    return Number(snap.branchId) === branchId && snap.status === "RECEIVED";
  });
  if (!activeCandidateIds.length) return result;

  const woQuery = db
    .select({ id: workOrders.id })
    .from(workOrders)
    .where(
      and(
        inArray(workOrders.id, activeCandidateIds),
        eq(workOrders.branchId, branchId),
        eq(workOrders.status, "RECEIVED"),
      ),
    )
    .orderBy(asc(workOrders.id));
  const receivedRows = options.lock ? await woQuery.for("share") : await woQuery;
  if (!receivedRows.length) return result;
  const receivedOrderIds = new Set(receivedRows.map((row) => Number(row.id)));

  for (const row of matRows) {
    if (!receivedOrderIds.has(Number(row.workOrderId))) continue;
    const variantId = Number(row.variantId);
    result.set(
      variantId,
      addQuantities(result.get(variantId) ?? 0, Math.max(0, Number(row.baseQuantity))),
    );
  }
  return result;
}

export async function loadVariantAvailability(
  db: QueryDb,
  branchId: number,
  variantIds: number[],
  options: LoadVariantAvailabilityOptions = {},
  ancestry: ReadonlySet<number> = new Set(),
): Promise<Map<number, VariantAvailability>> {
  const ids = Array.from(new Set(variantIds.map(Number).filter((id) =>
    Number.isSafeInteger(id) && id > 0 && !ancestry.has(id)))).sort((a, b) => a - b);
  if (!ids.length) return new Map();
  if (options.lock && !options.lockVariantsPrelocked) {
    await lockInventoryVariants(db as Tx, await availabilityVariantClosure(db, ids));
  }

  const directQuery = db
    .select({
      variantId: productVariants.id,
      isBundle: products.isBundle,
      isService: products.isService,
      allowBackorder: products.allowBackorder,
      onHandBase: branchStock.quantity,
      reservedBase: reservationStock.reservedBase,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(
      branchStock,
      and(eq(branchStock.variantId, productVariants.id), eq(branchStock.branchId, branchId)),
    )
    .leftJoin(
      reservationStock,
      and(eq(reservationStock.variantId, productVariants.id), eq(reservationStock.branchId, branchId)),
    )
    .where(inArray(productVariants.id, ids))
    .orderBy(asc(productVariants.id));
  // productVariants المضمون الوجود هو mutex الحاكم، بترتيب id؛ بعده فقط تُقفل أرصدة
  // الفروع في مسارات الحركة/WAVG. القراءة القافلة Current Read.
  // Keep joined metadata shared: upgrading products after the variant mutex
  // deadlocks with an economic writer holding product S while waiting for variant X.
  const directRows = options.lock ? await directQuery.for("share") : await directQuery;
  const onlineAllocated = await loadOnlineAllocatedBase(db, branchId, ids, options);
  const workOrderAllocated = await loadWorkOrderAllocatedBase(db, branchId, ids, options);

  const result = new Map<number, VariantAvailability>();
  const bundleIds: number[] = [];
  for (const row of directRows) {
    const variantId = Number(row.variantId);
    const onHandBase = Number(row.onHandBase ?? 0);
    const formalReservationBase = Math.max(0, Number(row.reservedBase ?? 0));
    const reservedBase = addQuantities(
      formalReservationBase,
      addQuantities(
        Math.max(0, onlineAllocated.get(variantId) ?? 0),
        Math.max(0, workOrderAllocated.get(variantId) ?? 0),
      ),
    );
    const isBundle = row.isBundle === true;
    result.set(variantId, {
      onHandBase,
      formalReservationBase,
      reservedBase,
      availableBase: Math.max(0, subtractQuantities(onHandBase, reservedBase)),
      hasStockRow: row.onHandBase != null,
      isBundle,
      isService: row.isService === true,
      allowBackorder: !isBundle && row.allowBackorder === true,
      bundleCapacity: null,
    });
    if (isBundle) bundleIds.push(variantId);
  }

  if (!bundleIds.length) return result;
  const componentRows = await db
    .select({
      bundleVariantId: bundleComponents.bundleVariantId,
      componentVariantId: bundleComponents.componentVariantId,
      componentBaseQuantity: bundleComponents.componentBaseQuantity,
      sortOrder: bundleComponents.sortOrder,
    })
    .from(bundleComponents)
    .where(inArray(bundleComponents.bundleVariantId, bundleIds))
    .orderBy(asc(bundleComponents.bundleVariantId), asc(bundleComponents.sortOrder), asc(bundleComponents.componentVariantId));
  const componentIds = Array.from(new Set(componentRows.map((row) => Number(row.componentVariantId))));
  const nextAncestry = new Set(ancestry);
  for (const bundleId of bundleIds) nextAncestry.add(bundleId);
  const componentAvailability = componentIds.length
    ? await loadVariantAvailability(
        db,
        branchId,
        componentIds,
        { ...options, lockVariantsPrelocked: true },
        nextAncestry,
      )
    : new Map<number, VariantAvailability>();
  // بطاقة تعريف المكوّن: تُقرأ مرّةً واحدةً لكل الصفحة (لا N+1) كي يقول التفسير **أيّ صنفٍ**
  // يحدّ البكج — الرقم وحده لا يخبر الموظّف بماذا يشتري ليُطلق البكج.
  const componentMeta = new Map<number, { productName: string; sku: string | null; isActive: boolean }>();
  if (componentIds.length) {
    const metaRows = await db
      .select({
        variantId: productVariants.id,
        sku: productVariants.sku,
        variantActive: productVariants.isActive,
        productName: products.name,
        productActive: products.isActive,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productVariants.id, componentIds));
    for (const row of metaRows) {
      componentMeta.set(Number(row.variantId), {
        productName: row.productName,
        sku: row.sku ?? null,
        isActive: row.variantActive !== false && row.productActive !== false,
      });
    }
  }

  const blockedBundle = (status: BundleCapacityStatus, limiting: BundleCapacity["limiting"]): VariantAvailability => ({
    onHandBase: 0,
    formalReservationBase: 0,
    reservedBase: 0,
    availableBase: 0,
    hasStockRow: false,
    isBundle: true,
    isService: false,
    bundleCapacity: { status, limiting },
  });

  for (const bundleId of bundleIds) {
    const components = componentRows.filter((row) => Number(row.bundleVariantId) === bundleId);
    if (!components.length) {
      // منتجٌ موسومٌ بكجاً بلا وصفة: `createSale` يرفض بيعه صراحةً، فلا يجوز أن تعرضه
      // الشاشة كـ«نافد» — السبب بيانات لا مخزون، وعلاجه إضافة المكوّنات لا الشراء.
      result.set(bundleId, blockedBundle("NO_RECIPE", null));
      continue;
    }

    const describe = (component: (typeof components)[number], availability: VariantAvailability | undefined) => {
      const variantId = Number(component.componentVariantId);
      const meta = componentMeta.get(variantId);
      return {
        variantId,
        productName: meta?.productName ?? `المكوّن #${variantId}`,
        sku: meta?.sku ?? null,
        requiredPerBundle: Number(component.componentBaseQuantity),
        componentOnHandBase: availability?.onHandBase ?? 0,
        componentAvailableBase: availability?.availableBase ?? 0,
      };
    };

    // أسبقية التفسير: المعطَّل يمنع البيع مهما كان رصيده (حارس createSale)، ثم المتعذّر حلّه،
    // ثم شحّ الرصيد. الترتيب يضمن أن يرى الموظّف السبب **القابل للعلاج أوّلاً**.
    const inactive = components.find((component) => {
      const meta = componentMeta.get(Number(component.componentVariantId));
      return meta != null && !meta.isActive;
    });
    if (inactive) {
      result.set(
        bundleId,
        blockedBundle("COMPONENT_INACTIVE", describe(inactive, componentAvailability.get(Number(inactive.componentVariantId)))),
      );
      continue;
    }

    let onHandCapacity = Number.POSITIVE_INFINITY;
    let availableCapacity = Number.POSITIVE_INFINITY;
    let limitingComponent: (typeof components)[number] | null = null;
    let unresolved: (typeof components)[number] | null = null;
    for (const component of components) {
      const quantity = Number(component.componentBaseQuantity);
      const availability = componentAvailability.get(Number(component.componentVariantId));
      if (!availability || !Number.isFinite(quantity) || quantity <= 0 || availability.isBundle) {
        unresolved = component;
        break;
      }
      if (availability.isService) continue;
      onHandCapacity = Math.min(onHandCapacity, quantityDecimal(availability.onHandBase).div(quantity).floor().toNumber());
      const componentCapacity = quantityDecimal(availability.availableBase).div(quantity).floor().toNumber();
      if (componentCapacity < availableCapacity) {
        availableCapacity = componentCapacity;
        limitingComponent = component;
      }
    }

    if (unresolved) {
      result.set(
        bundleId,
        blockedBundle("COMPONENT_UNRESOLVED", describe(unresolved, componentAvailability.get(Number(unresolved.componentVariantId)))),
      );
      continue;
    }
    if (onHandCapacity === Number.POSITIVE_INFINITY || availableCapacity === Number.POSITIVE_INFINITY) {
      // وصفةٌ بلا مكوّنٍ مخزَّن واحد (خدمات فقط) — لا طاقة قابلة للاشتقاق.
      result.set(bundleId, blockedBundle("COMPONENT_UNRESOLVED", null));
      continue;
    }

    const availableBase = Math.max(0, availableCapacity);
    const limiting = limitingComponent
      ? describe(limitingComponent, componentAvailability.get(Number(limitingComponent.componentVariantId)))
      : null;
    result.set(bundleId, {
      onHandBase: onHandCapacity,
      // لا يوجد صف حجز للبكج نفسه؛ السعة مشتقة من المكونات ولا تُستعمل لحركة مباشرة.
      formalReservationBase: 0,
      reservedBase: Math.max(0, onHandCapacity - availableBase),
      availableBase,
      hasStockRow: components.every((component) =>
        componentAvailability.get(Number(component.componentVariantId))?.isService === true
          || componentAvailability.get(Number(component.componentVariantId))?.hasStockRow === true),
      isBundle: true,
      isService: false,
      bundleCapacity: { status: availableBase > 0 ? "OK" : "COMPONENT_OUT_OF_STOCK", limiting },
    });
  }

  return result;
}
