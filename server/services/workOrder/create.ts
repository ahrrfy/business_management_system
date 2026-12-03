import {
  RECEPTION_FEE_ALLOCATION,
  recordDeliveryFeeHeldInTx,
} from "../delivery/feeHeld";
import {
  lockConfirmedExternalPaymentAttempt,
  bindExternalPaymentAttempt,
} from "../posExternalPayment";
// إنشاء أمر شغل (RECEIVED) — لا يُستهلَك المخزون بعد؛ عربون مقبوض عند الإنشاء إن وُجد.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { formatDocumentNumber, stripDocPrefix } from "@shared/documentNumber";
import { and, asc, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import {
   branchStock,
  productionRecipeLines,
  productionRecipes,
  products,
  productUnits,
  productVariants,
  receipts,
  shifts,
  users,
  workOrderImages,
  workOrderMaterials,
  workOrders,
} from "../../../drizzle/schema";
import { extractInsertId } from "../../lib/insertId";
import {
  checkIdempotency,
  idempotencyHash,
  recordIdempotencyKey,
} from "../idempotency";
import { postEntry } from "../ledgerService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { money, round2, toDbMoney } from "../money";
import { assertPosPaymentMethodEnabled } from "../posPaymentPolicy";
import { logAuditTx } from "../auditService";
import { assertTelecomCollectAllowed } from "../reception/telecom";
import { type Actor, withTx } from "../tx";
import { nextWorkOrderNumber } from "./helpers";
import { loadOperationUserTx } from "../authorization/operationAuthority";
import { hasModuleAccess } from "@shared/permissions";
import { workOrderAssigneeAllowed } from "../authorization/operationRecipientEligibility";
import type { CreateWorkOrderInput } from "./types";
import type { Tx } from "../../db";
import { paymentAssetRole } from "../sale/paymentPosting";
import { lockMaterializedCashReceiptSourceForWrite } from "../cash/cashAvailability";
import { assertStockedOwnedMaterials, type StockedOwnedMaterial } from "../inventory/materialEligibility";
import { loadVariantAvailability } from "../catalog/variantAvailability";
import { readOpeningWindowState } from "../openingModeService";
import {
  assertNoUnexpectedRecipeSelections,
  exactRecipeMaterialQuantity,
  resolveRecipeLineSelections,
  type ServiceRecipeLine,
} from "../serviceRecipeConsumption";
import { addQuantities, isQuantity, subtractQuantities } from "@shared/quantity";
import {
  createWorkOrderDesignRevisionTx,
  normalizeDesignContentImages,
} from "./designApproval";
import { publishRealtimeEvent } from "../../realtime";
import {
  REALTIME_EVENT_TYPES,
  type WorkOrderCreatedPayload,
  type ReceptionQueueUpdatedPayload,
} from "@shared/realtimeEvents";

async function recipeMaterialScopeIds(
  tx: Tx,
  outputVariantId: number,
): Promise<number[]> {
  const heads = await tx
    .select({ id: productionRecipes.id })
    .from(productionRecipes)
    .where(eq(productionRecipes.outputVariantId, outputVariantId))
    .orderBy(productionRecipes.id);
  if (!heads.length) return [];
  const lines = await tx
    .select({ inputVariantId: productionRecipeLines.inputVariantId })
    .from(productionRecipeLines)
    .where(
      inArray(
        productionRecipeLines.recipeId,
        heads.map((head) => Number(head.id)),
      ),
    )
    .orderBy(productionRecipeLines.inputVariantId);
  return Array.from(
    new Set(lines.map((line) => Number(line.inputVariantId))),
  ).sort((a, b) => a - b);
}

/**
 * يقرأ تعريف خدمةٍ قراءةً حالية بعد قفل نطاق output+materials. لا نستعمل هنا
 * consistent read العام لأن المعاملة ربما انتظرت كاتب وصفة ثم بقيت على لقطة RR أقدم.
 */
async function loadLockedServiceRecipeLines(
  tx: Tx,
  outputVariantId: number,
  lockedScope: ReadonlySet<number>,
): Promise<ServiceRecipeLine[] | null> {
  const heads = await tx
    .select({
      id: productionRecipes.id,
      isActive: productionRecipes.isActive,
    })
    .from(productionRecipes)
    .where(eq(productionRecipes.outputVariantId, outputVariantId))
    .orderBy(productionRecipes.id)
    .for("update");
  const active = heads.filter((head) => head.isActive === true);
  if (active.length > 1) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `تعذّر إنشاء أمر الشغل للخدمة #${outputVariantId}`,
        why: "مرتبطة بأكثر من وصفة مواد فعّالة",
        doThis: "عطّل الوصفات الزائدة واترك وصفة فعّالة واحدة فقط",
      }),
    });
  }
  if (!active.length) {
    if (!heads.length) return null;
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `تعذّر إنشاء أمر الشغل للخدمة #${outputVariantId}`,
        why: "وصفة مواد الخدمة معطلة حالياً رغم وجود تعريف تاريخي لها",
        doThis: "فعّل وصفة مواد واحدة أو راجع إعداد الخدمة",
      }),
    });
  }

  const recipeId = Number(active[0].id);
  const rows = await tx
    .select({
      id: productionRecipeLines.id,
      inputVariantId: productionRecipeLines.inputVariantId,
      qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
      allowVariantChoice: productionRecipeLines.allowVariantChoice,
    })
    .from(productionRecipeLines)
    .where(eq(productionRecipeLines.recipeId, recipeId))
    .orderBy(productionRecipeLines.id)
    .for("update");
  if (!rows.length) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: `وصفة الخدمة #${recipeId} غير قابلة للتنفيذ`,
        why: "وصفة مواد الخدمة فعالة لكنها بلا مواد",
        doThis: "أضف مواد الوصفة أو عطّلها قبل إنشاء أمر الشغل",
      }),
    });
  }
  const lines: ServiceRecipeLine[] = rows.map((row) => ({
    id: Number(row.id),
    inputVariantId: Number(row.inputVariantId),
    qtyPerOutputBase: String(row.qtyPerOutputBase),
    allowVariantChoice: row.allowVariantChoice === true,
  }));
  const outsideScope = lines.find(
    (line) => !lockedScope.has(line.inputVariantId),
  );
  if (outsideScope) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تغيّرت وصفة الخدمة أثناء إنشاء أمر الشغل",
        why: `أُضيفت المادة #${outsideScope.inputVariantId} بعد تجهيز نطاق الأقفال`,
        doThis: "أعد المحاولة لقراءة الوصفة الجديدة كاملةً",
      }),
    });
  }
  await assertStockedOwnedMaterials(
    tx,
    lines.map((line) => line.inputVariantId),
    "مكوّن وصفة الخدمة",
  );
  return lines;
}

async function requireLockedReceptionShift(
  tx: Tx,
  actor: Actor,
  branchId: number,
  explicitShiftId: number | null,
  label: string,
): Promise<number> {
  const conditions = [
    eq(shifts.branchId, branchId),
    eq(shifts.status, "OPEN"),
    eq(shifts.shiftType, "RECEPTION"),
  ];
  if (explicitShiftId != null) conditions.push(eq(shifts.id, explicitShiftId));
  else conditions.push(eq(shifts.userId, actor.userId));
  const row = (
    await tx
      .select({ id: shifts.id })
      .from(shifts)
      .where(and(...conditions))
      .for("update")
      .limit(1)
  )[0];
  if (!row) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `افتح وردية استقبال في هذا الفرع قبل ${label}؛ لا يجوز تسجيل نقد DRAWER بلا وردية RECEPTION مقفلة`,
    });
  }
  return Number(row.id);
}

/**
 * حارس توفر وحجز مخزون خامات أمر الشغل عند الإنشاء أو زيادة الخامات قبل البدء (RECEIVED):
 * يطابق قواعد `startWorkOrder` تماماً (يحترم الحجوزات وطلبات المتجر وأوامر الشغل المستلمة الأخرى،
 * ولا يقبل السالب إلا ضمن نافذة وضع الافتتاح لصنف غير مُفتتَح بتكلفة موجبة وضمن السقف)،
 * كي لا يُقبل أمر شغل ويُقبض عربونه على صنف نافد ثم يتعطّل عند بدء التنفيذ.
 */
export async function assertWorkOrderMaterialAvailabilityTx(
  tx: Tx,
  branchId: number,
  requirements: readonly { variantId: number; baseQuantity: number }[],
  materialInfo: ReadonlyMap<number, StockedOwnedMaterial>,
  options: { excludeWorkOrderId?: number } = {},
): Promise<void> {
  if (!requirements.length) return;
  const variantIds = Array.from(
    new Set(requirements.map((r) => Number(r.variantId))),
  ).sort((a, b) => a - b);

  const availability = await loadVariantAvailability(tx, branchId, variantIds, {
    lock: true,
    excludeWorkOrderId: options.excludeWorkOrderId,
  });

  await tx
    .insert(branchStock)
    .values(variantIds.map((variantId) => ({ variantId, branchId, quantity: 0 })))
    .onDuplicateKeyUpdate({ set: { variantId: sql`${branchStock.variantId}` } });
  const stockRows = await tx
    .select({
      variantId: branchStock.variantId,
      quantity: branchStock.quantity,
      openedAt: branchStock.openedAt,
    })
    .from(branchStock)
    .where(and(eq(branchStock.branchId, branchId), inArray(branchStock.variantId, variantIds)))
    .orderBy(asc(branchStock.variantId))
    .for("update");
  const stockByVariant = new Map(
    stockRows.map((row) => [Number(row.variantId), row]),
  );

  let openingState: { active: boolean; maxQty: number } | null = null;
  const getOpening = async () => {
    if (!openingState) openingState = await readOpeningWindowState(tx);
    return openingState;
  };

  for (const req of requirements) {
    const vid = Number(req.variantId);
    const qty = req.baseQuantity;
    if (qty <= 0) continue;
    const stockRow = stockByVariant.get(vid);
    const currentQty = Number(stockRow?.quantity ?? 0);
    const reservedBase = availability.get(vid)?.reservedBase ?? 0;
    const availableAfterAllocations = Math.max(
      0,
      subtractQuantities(currentQty, reservedBase),
    );
    if (qty <= availableAfterAllocations) continue;

    const opening = await getOpening();
    const info = materialInfo.get(vid);
    const label = info?.name ?? `الصنف #${vid}`;
    const unitCost = round2(money(info?.costPrice ?? "0"));
    const unopenedAllowed =
      opening.active &&
      stockRow?.openedAt == null &&
      unitCost.gt(0) &&
      qty <= opening.maxQty;
    if (unopenedAllowed) {
      const projectedNet = subtractQuantities(
        subtractQuantities(currentQty, reservedBase),
        qty,
      );
      if (projectedNet < -opening.maxQty) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: `بلغ «${label}» حدّ البيع بالسالب في وضع الافتتاح`,
            why: `الحدّ ${opening.maxQty} وحدة أساس، والتخصيص سيصل بالرصيد إلى ${projectedNet}`,
            doThis:
              "اعتمد جرداً افتتاحياً يثبت رصيده الحقيقي (المخزون ← الجرد) ثم أعد المحاولة، أو ورد الصنف بشراء يرفع رصيده",
          }),
        });
      }
      continue;
    }

    if (reservedBase > 0 && currentQty >= qty) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: `رصيد «${label}» في هذا الفرع محجوز لطلب آخر`,
          why: `المتاح بعد الحجوزات وأوامر الشغل المستلمة ${availableAfterAllocations} وحدة أساس، والمطلوب ${qty}`,
          doThis:
            (availableAfterAllocations > 0
              ? `أنقص الكمية إلى ${availableAfterAllocations} وحدة أساس، أو `
              : "") +
            "أكمل أو ألغ الطلب الذي يحجز الكمية، أو اطلب من أمين المخزن تحويل الفرق من فرع آخر",
        }),
      });
    }

    const openingHint = opening.active
      ? !unitCost.gt(0)
        ? " — بدء أو استلام الأمر بالسالب في وضع الافتتاح يتطلب تكلفة مدخلة للمادة"
        : qty > opening.maxQty
          ? ` — كمية المادة تتجاوز سقف السطر السالب في وضع الافتتاح (${opening.maxQty} وحدة أساس)`
          : " — المادة مفتتحة (مجرودة) ورصيدها مثبت يخضع للفحص الصارم"
      : "";
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: `المخزون غير كافٍ لتخصيص «${label}» لأمر الشغل في هذا الفرع${openingHint}`,
        why: `المتاح ${availableAfterAllocations} وحدة أساس والمطلوب ${qty}`,
        doThis:
          (availableAfterAllocations > 0
            ? `أنقص الكمية إلى ${availableAfterAllocations} وحدة أساس، أو `
            : "") +
          "اطلب من أمين المخزن جرد الصنف أو تحويل الكمية من فرع آخر قبل استلام الأمر وقبض عربونه",
      }),
    });
  }
}

/** Create a work order in RECEIVED status — stock is NOT consumed yet. */
export async function createWorkOrderInTx(
  tx: Tx,
  input: CreateWorkOrderInput,
  actor: Actor,
  feeAllocationCapability?: typeof RECEPTION_FEE_ALLOCATION,
) {
  const requestFingerprint = input.clientRequestId
    ? idempotencyHash(input)
    : null;
  // الطريقة تغطّي عربون الأمر وأجرة التوصيل المقبوضة في الاستقبال؛ نغلقها
  // قبل idempotency وإنشاء الأمر حتى لا يبقى أثر تشغيلي من قبض مرفوض.
  if (input.paymentMethod != null)
    assertPosPaymentMethodEnabled(input.paymentMethod);
  // idempotency: إعادة طلب بنفس المفتاح ⇒ نُعيد الأمر الأول دون إنشاء/قبض عربون ثانٍ.
  const replayId = await checkIdempotency(
    tx,
    "workOrder.create",
    input.clientRequestId,
    requestFingerprint,
  );
  if (replayId) {
    const ex = (
      await tx
        .select({ orderNumber: workOrders.orderNumber })
        .from(workOrders)
        .where(eq(workOrders.id, replayId))
        .limit(1)
    )[0];
    return {
      workOrderId: replayId,
      orderNumber: ex?.orderNumber ?? "",
      idempotent: true,
    };
  }
  if (!input.title.trim())
    throw new TRPCError({ code: "BAD_REQUEST", message: "عنوان الأمر مطلوب" });
  if (!input.salePrice || money(input.salePrice).lte(0))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "سعر البيع يجب أن يكون موجباً",
    });
  if (
    actor.role != null &&
    actor.role !== "admin" &&
    actor.role !== "manager" &&
    money(input.laborCost ?? "0").gt(0)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "تكلفة العمالة لا يحددها الكاشير؛ يلزم مسار إداري موثّق",
    });
  }
  const qty = Math.trunc(input.quantity ?? 1);
  if (!Number.isInteger(qty) || qty <= 0)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "الكمية يجب أن تكون عدداً صحيحاً موجباً",
    });
  // تدقيق ١٧/٧: العربون لا يتجاوز سعر البيع الإجمالي (السعر ثابت لحظة الإنشاء) — عربون أكبر كان يُقبل
  // ثم يجعل الأمر غير قابل للتسليم نهائياً (deliver يرفض totalPaid > salePrice). الإشارة السالبة مصدودة بـzod.
  if (round2(money(input.deposit ?? "0")).gt(money(input.salePrice)))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "العربون لا يمكن أن يتجاوز سعر البيع الإجمالي للأمر",
    });

  // الإسناد تنفيذٌ تشغيلي: التفويض الجديد يلزم البدء والإنجاز، والأهلية القديمة تبقى للفني.
  // تركه null يضع الأمر في الطابور الوارد ليسحبه الفني من محطة التنفيذ.
  if (input.assignedTo != null) {
    const assigneeProfile = await loadOperationUserTx(tx, input.assignedTo);
    const assignee = (
      await tx
        .select({
          role: users.role,
          branchId: users.branchId,
          isActive: users.isActive,
        })
        .from(users)
        .where(eq(users.id, input.assignedTo))
        .limit(1)
    )[0];
    if (
      !assignee ||
      !assignee.isActive ||
      !workOrderAssigneeAllowed(assigneeProfile, assigneeProfile.role === "print_operator" && hasModuleAccess(assigneeProfile.role, (assigneeProfile.permissionsOverride as never) ?? null, "workorders", "FULL"), Number(input.branchId)) ||
      (assigneeProfile.branchId != null &&
        Number(assigneeProfile.branchId) !== Number(input.branchId))
    ) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "اختر منفّذاً فعّالاً مخوّلاً ببدء أمر الشغل وإنجازه في الفرع",
      });
    }
  }

  // القائمة الصريحة تبقى ذات الأولوية. عند خلوّها فقط، تستمد خدمةٌ ذات وصفة موادها من BOM؛
  // الخدمة التي لم يكن لها أي تاريخ وصفة تبقى عملاً خالصاً مشروعاً بلا مواد.
  const requestedMaterials = [...(input.materials ?? [])];
  for (const m of requestedMaterials) {
    if (
      !Number.isInteger(m.variantId) ||
      m.variantId <= 0 ||
      !isQuantity(m.baseQuantity) ||
      m.baseQuantity <= 0
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تثبيت كميات المواد لأمر الشغل",
          why: "معرّف المادة غير صالح أو كميتها ليست موجبة بدقة أربع منازل عشرية",
          doThis: "اختر مادة صالحة وأدخل كمية موجبة بأربع منازل عشرية أو أقل",
        }),
      });
  }
  const materialQuantities = new Map<number, number>();
  for (const material of requestedMaterials) {
    let total: number;
    try {
      total = addQuantities(materialQuantities.get(material.variantId) ?? 0, material.baseQuantity);
    } catch {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: `تعذّر تجميع كمية المادة #${material.variantId}`,
          why: "الكمية تتجاوز الحد العددي الآمن",
          doThis: "خفّض كمية المادة ثم أعد المحاولة",
        }),
      });
    }
    materialQuantities.set(material.variantId, total);
  }
  let materials = Array.from(materialQuantities, ([variantId, baseQuantity]) => ({
    variantId,
    baseQuantity,
  })).sort((a, b) => a.variantId - b.variantId);

  // v3-add-screens(100%): baseVariantId اختياري — طلب خدمة قد يكون خدمة تخصيص بلا منتج خام.
  // نقرأ نطاق الوصفة أولاً بلا قفل، ثم نقفل output+materials في SELECT واحد مرتب. هذا يطابق
  // ترتيب كاتب الوصفة ويمنع دورة output→material مقابل material→output.
  let baseIsService = false;
  let baseProductUnitId: number | null = null;
  let baseBaseQuantity: number | null = null;
  let baseConsumesInventory: boolean | null = null;
  let lockedBaseScope = new Set<number>();
  if (input.baseVariantId == null && input.baseProductUnitId != null) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إنشاء أمر الشغل",
        why: "أُرسلت وحدة منتج بلا صنف أساس",
        doThis: "اختر الصنف الأساس والوحدة معاً، أو اتركهما معاً لخدمة خالصة",
      }),
    });
  }
  if (input.baseVariantId == null) {
    assertNoUnexpectedRecipeSelections(input.recipeSelections, "أمر الشغل");
  }
  if (input.baseVariantId != null) {
    const recipeScope = await recipeMaterialScopeIds(tx, input.baseVariantId);
    const selectedVariantIds = (input.recipeSelections ?? [])
      .map((s) => Number(s.variantId))
      .filter((id) => Number.isInteger(id) && id > 0);
    const scopeIds = Array.from(
      new Set([
        input.baseVariantId,
        ...materials.map((material) => material.variantId),
        ...recipeScope,
        ...selectedVariantIds,
      ]),
    ).sort((a, b) => a - b);
    const lockedScope = await tx
      .select({
        id: productVariants.id,
        isService: products.isService,
        productName: products.name,
        productActive: products.isActive,
        variantActive: productVariants.isActive,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productVariants.id, scopeIds))
      .orderBy(productVariants.id)
      .for("update");
    lockedBaseScope = new Set(lockedScope.map((row) => Number(row.id)));
    const base = lockedScope.find(
      (row) => Number(row.id) === input.baseVariantId,
    );
    if (!base)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "المنتج الأساس لطلب الخدمة غير موجود",
      });
    if (base.productActive !== true || base.variantActive !== true) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `المنتج الأساس «${base.productName}» معطّل`,
          why: "المنتج أو متغيّره ليس نشطاً عند إنشاء أمر الشغل",
          doThis: "فعّل المنتج ومتغيّره، أو اختر منتجاً أساساً نشطاً",
        }),
      });
    }
    baseIsService = base.isService === true;
    baseConsumesInventory = !baseIsService;

    // إذا كان الصنف الأساس خدمة: فالخدمة لا تستهلك نفسها كمخزون مادي وتستثنى حتماً من المواد
    if (baseIsService) {
      materials = materials.filter(
        (material) => material.variantId !== input.baseVariantId,
      );
    }

    const selectedUnits = input.baseProductUnitId != null
      ? await tx
          .select({
            id: productUnits.id,
            variantId: productUnits.variantId,
            conversionFactor: productUnits.conversionFactor,
            isActive: productUnits.isActive,
          })
          .from(productUnits)
          .where(eq(productUnits.id, input.baseProductUnitId))
          .for("update")
          .limit(1)
      : await tx
          .select({
            id: productUnits.id,
            variantId: productUnits.variantId,
            conversionFactor: productUnits.conversionFactor,
            isActive: productUnits.isActive,
          })
          .from(productUnits)
          .where(
            and(
              eq(productUnits.variantId, input.baseVariantId),
              eq(productUnits.isActive, true),
            ),
          )
          .orderBy(desc(productUnits.isBaseUnit), asc(productUnits.id))
          .for("update")
          .limit(1);
    const selectedUnit = selectedUnits[0];
    if (
      !selectedUnit ||
      Number(selectedUnit.variantId) !== input.baseVariantId ||
      selectedUnit.isActive !== true
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر تثبيت وحدة الصنف الأساس",
          why: input.baseProductUnitId != null
            ? "الوحدة المختارة لا تخص الصنف الأساس أو أنها معطلة"
            : "لا توجد للصنف الأساس وحدة نشطة قابلة للحفظ",
          doThis: "اختر وحدة نشطة تخص الصنف ثم أعد إنشاء أمر الشغل",
        }),
      });
    }
    baseProductUnitId = Number(selectedUnit.id);
    baseBaseQuantity = exactRecipeMaterialQuantity(
      String(selectedUnit.conversionFactor),
      qty,
      "كمية الصنف الأساس",
    );
    if (!Number.isSafeInteger(baseBaseQuantity) || baseBaseQuantity <= 0) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر حفظ كمية الصنف الأساس لأمر الشغل",
          why: `حاصل تحويل الوحدة للكمية الأساسية (${baseBaseQuantity}) ليس عدداً صحيحاً موجباً، وبنود الفواتير تقبل أعداداً صحيحة فقط للوحدة الأساسية`,
          doThis: "اختر وحدة أو كمية ينتج عنها عدد صحيح موجب للوحدة الأساسية، أو اترك الصنف الأساس خدمة بدون ربط بند مخزني كسري",
        }),
      });
    }
  }

  if (!baseIsService) {
    assertNoUnexpectedRecipeSelections(input.recipeSelections, "أمر الشغل");
  } else if (input.baseVariantId != null) {
    const recipeLines = await loadLockedServiceRecipeLines(
      tx,
      input.baseVariantId,
      lockedBaseScope,
    );
    if (!recipeLines) {
      assertNoUnexpectedRecipeSelections(input.recipeSelections, "أمر الشغل");
    } else {
      const resolvedLines = await resolveRecipeLineSelections(
        tx,
        recipeLines,
        input.recipeSelections,
      );
      if (materials.length === 0) {
        const derived = new Map<number, number>();
        for (const line of resolvedLines) {
          const lineQuantity = exactRecipeMaterialQuantity(
            line.qtyPerOutputBase,
            baseBaseQuantity!,
            `مادة وصفة الخدمة #${line.variantId}`,
          );
          let total: number;
          try {
            total = addQuantities(derived.get(line.variantId) ?? 0, lineQuantity);
          } catch {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: appErrorMessage({
                what: "تعذّر اشتقاق مواد أمر الشغل",
                why: `كمية مادة وصفة الخدمة #${line.variantId} تتجاوز الحد الآمن`,
                doThis: "خفّض كمية الأمر أو عدّل وصفة الخدمة ثم أعد المحاولة",
              }),
            });
          }
          derived.set(line.variantId, total);
        }
        materials = Array.from(derived, ([variantId, baseQuantity]) => ({
          variantId,
          baseQuantity,
        })).sort((a, b) => a.variantId - b.variantId);
      }
    }
  }

  if (materials.length > 1) {
    const dedup = new Map<number, number>();
    for (const m of materials) {
      dedup.set(m.variantId, addQuantities(dedup.get(m.variantId) ?? 0, m.baseQuantity));
    }
    materials = Array.from(dedup, ([variantId, baseQuantity]) => ({
      variantId,
      baseQuantity,
    })).sort((a, b) => a.variantId - b.variantId);
  }

  // الصنف الأساس المادي حصة إلزامية يشتقها الخادم من الوحدة المختارة. إن كانت الواجهة
  // قد أرسلته ضمن المواد فلا نضاعفه؛ نحفظ الأكبر كي تبقى الزيادة المقصودة مادةً إضافية.
  if (
    input.baseVariantId != null &&
    baseConsumesInventory === true &&
    baseBaseQuantity != null
  ) {
    const explicit = materials.find(
      (material) => material.variantId === input.baseVariantId,
    )?.baseQuantity ?? 0;
    const mergedQuantity = Math.max(explicit, baseBaseQuantity);
    materials = materials.filter(
      (material) => material.variantId !== input.baseVariantId,
    );
    materials.push({
      variantId: input.baseVariantId,
      baseQuantity: mergedQuantity,
    });
    materials.sort((a, b) => a.variantId - b.variantId);
  }
  const materialInfo = await assertStockedOwnedMaterials(
    tx,
    materials.map((material) => material.variantId),
    "مادة أمر الشغل",
  );
  await assertWorkOrderMaterialAvailabilityTx(
    tx,
    input.branchId,
    materials,
    materialInfo,
  );

  // البطاقة مسار غير نقدي قابل للمطابقة؛ يلزم مرجع يمنع دفعة مجهولة المصدر.
  if (input.paymentMethod === "CARD" && !input.paymentReference?.trim()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "رقم العملية المرجعي مطلوب لدفع البطاقة",
    });
  }

  let orderNumber: string;
  if (input.orderNumber?.trim()) {
    const cleanOrder = stripDocPrefix(input.orderNumber.trim());
    const isUnifiedOrder = /^\d+(?:-\d+)?$/.test(cleanOrder);
    const isLegacySuffixedOrder = /^WO-\d+-\d{8}-\d+(?:-\d+)?$/i.test(cleanOrder);
    if (isUnifiedOrder || isLegacySuffixedOrder) {
      const isExplicitlySuffixed =
        /^\d+-\d+$/.test(cleanOrder) ||
        /^WO-\d+-\d{8}-\d+-\d+$/i.test(cleanOrder);
      const baseOrderNumber = isExplicitlySuffixed
        ? cleanOrder.replace(/-\d+$/, "")
        : cleanOrder;
      const hasExplicitSuffix =
        isExplicitlySuffixed || input.siblingIndex != null;
      const preferred =
        isExplicitlySuffixed && input.siblingIndex == null
          ? cleanOrder
          : formatDocumentNumber(baseOrderNumber, input.siblingIndex ?? undefined);
      const existingNums = await tx
        .select({ orderNumber: workOrders.orderNumber })
        .from(workOrders)
        .where(
          or(
            eq(workOrders.orderNumber, baseOrderNumber),
            like(workOrders.orderNumber, `${baseOrderNumber}-%`),
          ),
        )
        .for("update");
      const used = new Set(existingNums.map((r) => r.orderNumber));
      const needsSiblingSuffix =
        used.has(preferred) || (!hasExplicitSuffix && used.size > 0);
      if (!needsSiblingSuffix) {
        orderNumber = preferred;
      } else {
        let k = 1;
        while (used.has(formatDocumentNumber(baseOrderNumber, k))) {
          k += 1;
        }
        orderNumber = formatDocumentNumber(baseOrderNumber, k);
      }
    } else {
      orderNumber = input.orderNumber.trim();
    }
  } else {
    const rawOrderNumber = await nextWorkOrderNumber(tx, input.branchId);
    orderNumber =
      input.siblingIndex != null
        ? formatDocumentNumber(rawOrderNumber, input.siblingIndex)
        : rawOrderNumber;
  }
  const rawCustomization = input.customizationText?.trim() || "";
  const rawNotes = input.notes?.trim() || "";
  const customizationSnapshot =
    rawCustomization && rawNotes && !rawCustomization.includes(rawNotes)
      ? `${rawCustomization}\nملاحظات: ${rawNotes}`
      : (rawCustomization || rawNotes || null);
  const insRes = await tx.insert(workOrders).values({
    orderNumber,
    branchId: input.branchId,
    // ش٥ (0238): المسوّدة الجامعة — أوامرُ السلّة الواحدة تصير إخوة.
    draftId: input.draftId ?? null,
    customerId: input.customerId ?? null,
    baseVariantId: input.baseVariantId ?? null,
    baseProductUnitId,
    baseBaseQuantity,
    baseConsumesInventory,
    title: input.title.trim(),
    customizationText: customizationSnapshot,
    quantity: qty,
    materialsCost: "0",
    laborCost: input.laborCost
      ? round2(money(input.laborCost)).toFixed(2)
      : "0.00",
    salePrice: round2(money(input.salePrice)).toFixed(2),
    status: "RECEIVED",
    dueDate: input.dueDate ? new Date(input.dueDate) : null,
    createdBy: actor.userId,
    assignedTo: input.assignedTo ?? null,
    // v3-add-screens(100%): الأعمدة الجديدة تذهب مباشرة لجدول workOrders.
    receptionChannel: input.receptionChannel ?? "WALK_IN",
    channelHandle: input.channelHandle?.trim() || null,
    priority: input.priority ?? "NORMAL",
    deposit: input.deposit ? round2(money(input.deposit)).toFixed(2) : "0.00",
    // صدق طريقة الدفع (١٨/٨): الطريقة تخصّ **العربون**؛ أمرٌ بلا عربون يُختَم NULL. كان
    // `?? "CASH"` (ومعه default القاعدة) يسحق null الصريح القادم من المسوّدة/الواجهة فيُقرأ
    // أمرٌ لم يُقبض فيه دينار كأنّه «دُفع نقداً».
    paymentMethod: round2(money(input.deposit ?? "0")).gt(0)
      ? (input.paymentMethod ?? null)
      : null,
    // paymentMode (٢٨/٨/٢٦، هجرة 0276): افتراضي PREPAID. يُمرَّر 'COD' من مسار الاستقبال
    // لطلبات التوصيل التي سيُحصِّلها المندوب — يُتجاوز فحصُ الائتمان عند التسليم.
    // لطلبات التوصيل أو قنوات الاتصال عن بُعد (واتساب، هاتف، إنستغرام…) يكون الافتراضي COD
    // لضمان عدم حظر الزبائن النقديين عند دفع عربون جزئي مع تحصيل الباقي عند الاستلام أو التوصيل.
    paymentMode: input.paymentMode ?? (
      input.hasDelivery || (input.receptionChannel && input.receptionChannel !== "WALK_IN")
        ? "COD"
        : "PREPAID"
    ),
    paymentReference: input.paymentReference?.trim() || null,
    paymentReceiptUrl: input.paymentReceiptUrl?.trim() || null,
    hasDelivery: !!input.hasDelivery,
    deliveryAddress: input.deliveryAddress?.trim() || null,
    deliveryCost: input.deliveryCost
      ? round2(money(input.deliveryCost)).toFixed(2)
      : "0.00",
    deliveryPhone: input.deliveryPhone?.trim() || null,
    // ٥/٨ — الأجرة تمرير: تُخزَّن في عمودها وحدها ولا تُضمّ إلى salePrice أبداً.
    deliveryFeeCollection: input.deliveryFeeCollection ?? "COURIER",
    contactName: input.contactName?.trim() || null,
    contactPhone: input.contactPhone?.trim() || null,
  });
  const workOrderId = extractInsertId(insRes);
  // سجّل مفتاح الـidempotency فوراً بعد إدراج الأمر — طلبٌ متزامن مكرّر يصطدم بالقيد الفريد فيُلغى (ROLLBACK) قبل قبض العربون.
  if (input.clientRequestId)
    await recordIdempotencyKey(
      tx,
      "workOrder.create",
      input.clientRequestId,
      workOrderId,
      requestFingerprint,
    );

  // عربون مقبوض عند الإنشاء: نقدٌ حقيقي يدخل الصندوق ⇒ سجّله receipt(IN) بـshiftId + قيد PAYMENT_IN
  // (وإلا فهو نقد غير محتسَب في تسوية الوردية/الدفتر). يُربَط بالفاتورة عند التسليم.
  const depositD = round2(money(input.deposit ?? "0"));
  // ش٤ (§٧.٢): جزءٌ من العربون قد يكون قُبض **سلفاً** (عرابين مسوّدة عبر orderPayments) — له
  // إيصاله وقيده منذ لحظة قبضه، والإيصال هنا يُنشأ للجزء **الجديد** وحده (I5: لا إيصال ثانٍ
  // لمالٍ سبق قبضه). عمود deposit يخزّن الكامل (P+N) — هو ما يقرؤه deliver/cancel.
  const depositPreD = round2(money(input.depositPreCollected ?? "0"));
  if (depositPreD.gt(depositD)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "المقبوض سلفاً يتجاوز عربون الأمر — خلل توزيع",
    });
  }
  const totalNewDepositD = round2(depositD.minus(depositPreD));
  const depositLegs = input.depositPayments ?? [{ amount: totalNewDepositD.toFixed(2), method: input.paymentMethod ?? "CASH", reference: input.paymentReference }];
  if (input.depositPayments && (!depositLegs.reduce((sum, leg) => sum.plus(money(leg.amount)), money(0)).eq(totalNewDepositD) || depositLegs.some(leg => money(leg.amount).lte(0)))) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({ what: "تعذّر تثبيت عربون أمر الشغل", why: "تخصيص الدفعات لا يساوي العربون الجديد", doThis: "راجع توزيع الدفعات وأعد التثبيت" }) });
  }
  // ش٠ (V4): وردية السلة المُتحقَّق منها (من checkoutReception) تُلزِم درجاً واحداً لكل نقد
  // السلة؛ الإنشاء المفرد (بلا shiftId) يبقى على الحلّ الذاتي — يفاضل RECEPTION لو فُتحت وردِيتان.
  const basketShiftId = input.shiftId ?? null;
  for (const depositLeg of depositLegs) {
    const newDepositD = round2(money(depositLeg.amount));
    if (newDepositD.lte(0)) continue;
    const depositMethod = depositLeg.method;
    if (depositMethod !== "CASH" && !depositLeg.reference?.trim()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تسجيل عربون غير نقدي لأمر الشغل",
          why: "الدفعة الإلكترونية لا تحمل رقم مرجع قابل للمطابقة",
          doThis: "أدخل رقم مرجع البطاقة أو التحويل أو الكود ثم أعد حفظ أمر الشغل",
        }),
      });
    }
    // ش٥ (§٩.٤): عربون زين على الإنشاء المفرد المباشر (بلا shiftId من سلة الاستقبال) يمرّ
    // بضوابطه هنا — مسار السلة/المسوّدة أُسقط عنه (checkoutReceptionInTx فحص مبلغ القبض كله
    // سلفاً؛ إعادة الفحص لكل أمرٍ كانت سترفض سلّةً بأمرين على كودٍ واحدٍ مشروع).
    if ((depositMethod as string) === "TELECOM" && basketShiftId == null) {
      await assertTelecomCollectAllowed(tx, {
        userId: actor.userId,
        branchId: input.branchId,
        amount: newDepositD.toFixed(2),
        reference: depositLeg.reference,
      });
    }
    const shiftId =
      depositMethod === "CASH"
        ? await requireLockedReceptionShift(
            tx,
            actor,
            input.branchId,
            basketShiftId,
            "قبض عربون نقدي",
          )
        : basketShiftId;
    await lockMaterializedCashReceiptSourceForWrite(tx, {
      branchId: input.branchId,
      shiftId,
      cashBucket: depositMethod === "CASH" ? "DRAWER" : null,
      paymentMethod: depositMethod,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
    });
    const dRes = await tx.insert(receipts).values({
      branchId: input.branchId,
      shiftId,
      workOrderId,
      direction: "IN",
      amount: toDbMoney(newDepositD),
      paymentMethod: depositMethod,
      referenceNumber: depositLeg.reference?.trim() || null,
      // cashBucket='DRAWER' للعربون النقدي ⇒ يَدخل تسوية الدرج/Z-report (مرآة دفعة التسليم/البيع).
      // كان NULL ⇒ يُستثنى من computeExpectedCash (cashBucket='DRAWER') ⇒ فائضٌ زائف عند إقفال وردية الاستقبال.
      cashBucket: depositMethod === "CASH" ? "DRAWER" : null,
      status: "COMPLETED",
      approvalStatus: "APPROVED",
      createdBy: actor.userId,
    });
    const depositReceiptId = extractInsertId(dRes);
    // ش٠ (V3): هويّة إيصال العربون تُثبَّت على الأمر لحظة قبضه — قرّاؤها (deliver/cancel/dispatch)
    // لم يعودوا يلتقطون بـ`.limit(1)` الملتبسة مع إيصال أجرة COUNTER.
    // (depositReceiptId يحمل إيصال الجزء الجديد N وحده؛ حصص P حقيقتها في orderPayments.)
    await tx
      .update(workOrders)
      .set({ depositReceiptId })
      .where(and(eq(workOrders.id, workOrderId), sql`${workOrders.depositReceiptId} IS NULL`));
    const depositAssetRole = paymentAssetRole(
      depositMethod,
      depositMethod === "CASH" ? "DRAWER" : null,
      "IN",
    );
    const depositPostingSource = {
      roleDebits: { [depositAssetRole]: newDepositD },
      roleCredits: { OTHER_LIABILITY: newDepositD },
    };
    await postEntry(tx, {
      entryType: "PAYMENT_IN",
      branchId: input.branchId,
      receiptId: depositReceiptId,
      customerId: input.customerId ?? null,
      amount: newDepositD,
      notes: `[WO_DEPOSIT:${workOrderId}]`,
      paymentMethod: depositMethod, // دلو النقد للدفتر المزدوج (لا يُخزَّن)
      postingIntent: createPostingIntent(
        "PAYMENT_IN_OTHER",
        "PAYMENT_IN",
        [
          debitLine(depositAssetRole, newDepositD),
          creditLine("OTHER_LIABILITY", newDepositD),
        ],
        depositPostingSource,
      ),
      postingSourceComponents: depositPostingSource,
    });
  }

  // ٥/٨ — أجرة توصيل قُبضت في الاستقبال (COUNTER): نقدٌ حقيقيّ يدخل الدرج لكنه **ليس بيعاً**.
  // يُسجَّل إيصالاً مستقلاً عن الفاتورة + قيد DELIVERY_FEE_HELD (مبلغٌ فقط: لا إيراد ولا تكلفة
  // ولا ربح) ⇒ يظهر في «النقد المتوقّع» فيُطابِق الدرج فعلاً، ثم يُبرَّأ حين يُخصَم من توريد
  // المندوب. بلا هذا الإيصال يكون النقد في الدرج بلا مصدرٍ مسجَّل ⇒ فائضٌ يمنع إغلاق الوردية.
  const heldFeeD = round2(money(input.deliveryCost ?? "0"));
  if (
    input.hasDelivery &&
    (input.deliveryFeeCollection ?? "COURIER") === "COUNTER" &&
    heldFeeD.gt(0)
  ) {
    const feeTender = input.deliveryFeeTender;
    if (
      feeTender?.combinedWithPaymentIndex != null &&
      feeAllocationCapability !== RECEPTION_FEE_ALLOCATION
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر تخصيص أجرة أمر الشغل",
          why: "دمج إثبات العربون والأجرة يتم على رأس سلة الاستقبال",
          doThis:
            "استخدم سلة الاستقبال للقبض الموحد، أو أكّد إثباتاً مستقلاً لأجرة هذا الأمر",
        }),
      });
    const feeMethod = feeTender?.method ?? "CASH";
    const feeShiftId =
      feeMethod === "CASH"
        ? await requireLockedReceptionShift(
            tx,
            actor,
            input.branchId,
            basketShiftId,
            "قبض أجرة توصيل نقداً",
          )
        : basketShiftId;
    const attempt =
      feeMethod !== "CASH" &&
      feeAllocationCapability !== RECEPTION_FEE_ALLOCATION
        ? await lockConfirmedExternalPaymentAttempt(
            tx,
            {
              branchId: input.branchId,
              channel: "PRINT_POS",
              method: feeMethod,
              amount: heldFeeD.toFixed(2),
              attemptId: feeTender?.externalPaymentAttemptId,
              deviceId: feeTender?.externalPaymentDeviceId,
            },
            actor,
          )
        : null;
    if (feeMethod === "CASH" && feeTender?.externalPaymentAttemptId != null)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر قبض الأجرة نقداً",
          why: "الطلب النقدي يحمل إثبات دفع خارجي",
          doThis: "اختر الوسيلة الفعلية للقبض واحذف الإثبات من الدفعة النقدية",
        }),
      });
    const feeReceipt = await recordDeliveryFeeHeldInTx(tx, {
      branchId: input.branchId,
      shiftId: feeShiftId,
      workOrderId,
      amount: heldFeeD,
      actorUserId: actor.userId,
      tender: attempt
        ? { ...feeTender!, reference: attempt.externalReference }
        : feeTender,
      description: `أجرة توصيل مقبوضة أمانةً للمندوب — طلب ${orderNumber}`,
    });
    if (attempt)
      await bindExternalPaymentAttempt(
        tx,
        Number(attempt.id),
        null,
        feeReceipt.receiptId,
      );
  }

  for (const m of materials) {
    await tx.insert(workOrderMaterials).values({
      workOrderId,
      variantId: m.variantId,
      baseQuantity: m.baseQuantity,
      lineCost: "0.00",
      isBaseMaterial:
        baseConsumesInventory === true &&
        input.baseVariantId != null &&
        m.variantId === input.baseVariantId,
      unitCost: "0", // snapshot on consumption
    });
  }

  // السلامة المخزنية/المحاسبية (٢١/٦/٢٦): أُزيل إدراج `workOrderItems` (أصناف البيع المصغّرة).
  // كان طلب الخدمة يُخزّنها بلا خصم مخزون (start يستهلك المواد فقط) وبلا تكلفة (COGS) في الفاتورة
  // ⇒ مخزونٌ مُبالَغ فيه وربحٌ مُبالَغ فيه. القرار (أ): الأصناف الجاهزة تُباع بفاتورة بيع مستقلّة
  // عبر saleRouter (خصم مخزون + COGS + قيد SALE)، وطلب الخدمة يحمل خدمة التخصيص فقط. الجدول
  // workOrderItems يبقى في المخطّط (بلا كاتب) تفادياً لهجرة، وقد يُستعمل مستقبلاً لمنطق صحيح.

  // v3-add-screens(100%): صور نموذج العمل في جدولها الصحيح.
  const imgs = normalizeDesignContentImages(
    (input.designImages ?? []).filter((i) => i.url?.trim()).slice(0, 10),
  );
  if (imgs.length > 0) {
    await tx.insert(workOrderImages).values(
      imgs.map(
        (img) =>
          ({
            workOrderId,
            url: img.url,
            caption: img.caption,
            sortOrder: img.sortOrder,
            revision: 1,
          }) as any,
      ),
    );
  }

  // رأس نسخة مستقلّ عن الصور: حتى الطلب النصّي أو ذو صفر صور له مستندٌ مبصوم قابل للاعتماد.
  await createWorkOrderDesignRevisionTx(tx, {
    workOrderId,
    branchId: input.branchId,
    revision: 1,
    customizationSnapshot,
    images: imgs,
    reason: "إنشاء أمر الشغل",
    createdBy: actor.userId,
  });

  await logAuditTx(
    tx,
    { userId: actor.userId, branchId: input.branchId },
    {
      action: "workOrder.create",
      entityType: "workOrder",
      entityId: workOrderId,
      newValue: {
        orderNumber,
        branchId: input.branchId,
        status: "RECEIVED",
      },
    },
  );

  return { workOrderId, orderNumber };
}

/** Public wrapper for callers that create one work order outside a composed transaction. */
export async function createWorkOrder(
  input: CreateWorkOrderInput,
  actor: Actor,
) {
  const result = await withTx((tx) => createWorkOrderInTx(tx, input, actor));
  try {
    publishRealtimeEvent<WorkOrderCreatedPayload>(
      REALTIME_EVENT_TYPES.WORK_ORDER_CREATED,
      {
        workOrderId: result.workOrderId,
        orderNumber: result.orderNumber,
        branchId: input.branchId,
        title: input.customizationText?.slice(0, 100) || `أمر شغل #${result.orderNumber}`,
        status: "RECEIVED",
        customerName: input.contactName ?? undefined,
      },
      { branchId: input.branchId },
    );
    publishRealtimeEvent<ReceptionQueueUpdatedPayload>(
      REALTIME_EVENT_TYPES.RECEPTION_QUEUE_UPDATED,
      {
        orderId: result.workOrderId,
        orderNumber: result.orderNumber,
        branchId: input.branchId,
        status: "RECEIVED",
        customerName: input.contactName ?? undefined,
        readyForPickup: false,
      },
      { branchId: input.branchId },
    );
  } catch {
    // fail-safe
  }
  return result;
}
