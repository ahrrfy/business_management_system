/**
 * recipeService — وصفات/معايير الإنتاج: تعريف ثابت لمنتج متكرّر (ملزمة/كتاب).
 *
 * المكوّنات تُعرّف **لكل وحدة ناتج أساس واحدة** (مثلاً 30 ورقة/ملزمة). عند طلب إنتاج كمية Q:
 *   outputBase = convertToBaseQuantity(outputUnit, Q)
 *   inputBase  = qtyPerOutputBase × outputBase   (بدقة أربع منازل عشرية)
 * `recipePreview` يحسب الأسطر الجاهزة (مدخلات + مخرَج) + الكلفة الحيّة ⇒ يملأ نموذج الإنتاج.
 * الترحيل يمرّ بـ`createProduction` نفسه (مسار طفرة واحد آمن) مع linkedRecipeId.
 */
import { TRPCError } from "@trpc/server";
import { createHash } from "node:crypto";
import { appErrorMessage } from "@shared/errors";
import { moduleAccessAllowed } from "@shared/permissions";
import { NO_PRODUCT_RECIPE_FINGERPRINT, type ProductRecipeChange } from "@shared/productRecipeSave";
import { quantityNumber } from "@shared/quantity";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import {
  branchStock,
  categories,
  productPrices,
  productUnits,
  productVariants,
  products,
  productionOrders,
  productionRecipeLines,
  productionRecipes,
  type ProductUnit,
} from "../../drizzle/schema";
import type { Tx } from "../db";
import { convertToBaseQuantity } from "./inventoryService";
import { assertStockedOwnedMaterials } from "./inventory/materialEligibility";
import { loadVariantAvailability } from "./catalog/variantAvailability";
import { money, round2 } from "./money";
import { withTx, type Actor, type MaybeScopedActor } from "./tx";
import { assertOperationAuthorityTx } from "./authorization/operationAuthority";
import { extractInsertId } from "../lib/insertId";
import { escLike } from "../lib/sqlLike";
import { assertNoActiveDigitalInventoryBinding } from "./digitalCards/inventoryBindingGuard";
import { syncBundlesContainingComponents } from "./bundleService";
import { logAuditTx } from "./auditService";
import { variantDescriptor } from "@shared/variantDisplay";
import type {
  SubstituteRecipeMaterialInput,
  SubstituteRecipeMaterialResult,
} from "../../shared/recipeSubstitutionTypes";

export interface RecipeLineInput {
  inputVariantId: number;
  inputProductUnitId?: number | null;
  qtyPerOutputBase: string;
  allowVariantChoice?: boolean;
  notes?: string | null;
}

export interface CreateRecipeInput {
  name: string;
  outputVariantId: number;
  outputProductUnitId: number;
  laborPerOutputBase?: string | null;
  /** الهدر المعياري المتوقّع (كسر 0–1، مثل "0.05"). يُمتَص في كلفة الوحدة السليمة. */
  wasteStdPct?: string | null;
  notes?: string | null;
  /** الإنشاء الإداري المعتاد فعّال؛ النسخ/المسودّة يمرّران false صراحةً. */
  isActive?: boolean;
  lines: RecipeLineInput[];
  /** Optional for old clients; new editors always send the version they read. */
  expectedFingerprint?: string;
}

export interface CreateRecipeOptions {
  /** يتقدّم على input.isActive للمستدعي الداخلي الذي يملك معاملةً قائمة. */
  active?: boolean;
}

export type RecipeExecutionKind =
  | "INVENTORY_PRODUCTION"
  | "SERVICE_CONSUMPTION"
  | "UNSUPPORTED";

interface LockedRecipeVariant {
  id: number;
  productId: number;
  variantActive: boolean;
  productActive: boolean;
  isService: boolean;
  isBundle: boolean;
  isConsignment: boolean;
}

interface RecipeMutationSnapshot {
  head: {
    id: number;
    name: string;
    outputVariantId: number;
    outputProductUnitId: number;
    laborPerOutputBase: string;
    wasteStdPct: string;
    notes: string | null;
    isActive: boolean;
    updatedAt: Date;
  };
  lines: Array<{
    id: number;
    inputVariantId: number;
    inputProductUnitId: number | null;
    qtyPerOutputBase: string;
    allowVariantChoice: boolean;
    notes: string | null;
  }>;
}

function validateRecipeShape(input: CreateRecipeInput) {
  const name = String(input.name ?? "").trim();
  if (!name)
    throw new TRPCError({ code: "BAD_REQUEST", message: "اسم الوصفة مطلوب" });
  if (!input.outputVariantId || !input.outputProductUnitId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "حدّد المنتج الناتج ووحدته",
    });
  }
  if (!input.lines?.length)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "حدّد مكوّناً واحداً على الأقل",
    });
  const labor = round2(money(input.laborPerOutputBase ?? "0"));
  if (labor.isNegative()) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر حفظ الوصفة",
        why: "كلفة العمالة لا تكون سالبة",
        doThis: "أدخل صفراً أو كلفة عمالة موجبة",
      }),
    });
  }
  if (input.wasteStdPct != null && String(input.wasteStdPct).trim() !== "") {
    const w = money(input.wasteStdPct);
    if (w.isNegative() || w.gte(1))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "الهدر المعياري يجب أن يكون بين 0% وأقل من 100%",
      });
  }
  const seenInputVariantIds = new Set<number>();
  for (const l of input.lines) {
    if (!l.inputVariantId)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "صنف مكوّن غير صالح",
      });
    if (l.inputVariantId === input.outputVariantId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "المنتج الناتج لا يكون مكوّناً من نفسه",
      });
    }
    if (seenInputVariantIds.has(l.inputVariantId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حفظ الوصفة",
          why: "صنف المكوّن مكرر داخل الوصفة",
          doThis: "اجمع كميته في سطر واحد ثم أعد الحفظ",
        }),
      });
    }
    seenInputVariantIds.add(l.inputVariantId);
    const quantity = money(l.qtyPerOutputBase);
    if (quantity.decimalPlaces() > 4) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حفظ الوصفة",
          why: "كمية المكوّن تتجاوز دقة التخزين ذات الأربع منازل العشرية",
          doThis: "أدخل كمية بأربع منازل عشرية أو أقل بلا اعتماد على التقريب",
        }),
      });
    }
    if (quantity.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "كمية المكوّن لكل وحدة يجب أن تكون موجبة",
      });
    }
    try {
      quantityNumber(quantity);
    } catch {
      throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
        what: "تعذّر حفظ الوصفة",
        why: "كمية المكوّن غير منتهية أو تتجاوز المدى العشري المسموح للمخزون",
        doThis: "أدخل كمية موجبة ضمن دقة ومدى تخزين مواد الوصفة",
      }) });
    }
  }
  return name;
}

/** Validates unit ownership and preserves the runner's base-output-unit contract. */
async function validateRecipeUnits(
  tx: Tx,
  input: CreateRecipeInput,
): Promise<void> {
  const unitIds = [
    input.outputProductUnitId,
    ...input.lines
      .map((l) => l.inputProductUnitId)
      .filter((id): id is number => id != null),
  ];
  type CheckedUnit = Pick<
    ProductUnit,
    "id" | "variantId" | "isBaseUnit" | "isActive"
  >;
  const units = (await tx
    .select({
      id: productUnits.id,
      variantId: productUnits.variantId,
      isBaseUnit: productUnits.isBaseUnit,
      isActive: productUnits.isActive,
    })
    .from(productUnits)
    .where(inArray(productUnits.id, Array.from(new Set(unitIds))))
    .orderBy(productUnits.id)
    .for("update")) as CheckedUnit[];
  const byId = new Map<number, CheckedUnit>(
    units.map((u) => [Number(u.id), u]),
  );
  const output = byId.get(input.outputProductUnitId);
  if (!output || Number(output.variantId) !== input.outputVariantId)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "وحدة الناتج لا تخص الصنف الناتج",
    });
  if (!output.isActive)
    throw new TRPCError({ code: "BAD_REQUEST", message: "وحدة الناتج معطّلة" });
  if (!output.isBaseUnit)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "وصفة الإنتاج تُعرّف لكل وحدة ناتج أساسية؛ اختر الوحدة الأساسية للناتج",
    });
  for (const line of input.lines) {
    if (line.inputProductUnitId == null) continue;
    const unit = byId.get(line.inputProductUnitId);
    if (!unit || Number(unit.variantId) !== line.inputVariantId)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "وحدة المكوّن لا تخص صنف المكوّن",
      });
    if (!unit.isActive)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "وحدة أحد المكوّنات معطّلة",
      });
  }
}

/**
 * صف productVariants هو mutex ثابت لمجال الوصفة. نقفل الناتج وكل المواد بترتيب id واحد؛
 * قفل «صف وصفة موجود» وحده لا يحمي create/create لأن الصف المنافس لم يولد بعد.
 */
async function lockRecipeVariantScope(
  tx: Tx,
  variantIds: readonly number[],
): Promise<Map<number, LockedRecipeVariant>> {
  const ids = Array.from(new Set(variantIds.map(Number))).sort((a, b) => a - b);
  const refs = await tx
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
    })
    .from(productVariants)
    .where(inArray(productVariants.id, ids))
    .orderBy(asc(productVariants.id));
  const refByVariant = new Map(
    refs.map((row) => [Number(row.id), Number(row.productId)]),
  );
  const missing = ids.filter((id) => !refByVariant.has(id));
  if (missing.length) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر حفظ الوصفة",
        why: `الأصناف غير موجودة: ${missing.map((id) => `#${id}`).join("، ")}`,
        doThis: "حدّث الصفحة واختر أصنافاً موجودة ثم أعد الحفظ",
      }),
    });
  }

  const productIds = Array.from(new Set(refByVariant.values())).sort(
    (a, b) => a - b,
  );
  const lockedProducts = await tx
    .select({
      id: products.id,
      isActive: products.isActive,
      isService: products.isService,
      isBundle: products.isBundle,
      isConsignment: products.isConsignment,
    })
    .from(products)
    .where(inArray(products.id, productIds))
    .orderBy(asc(products.id))
    .for("update");
  const productById = new Map(
    lockedProducts.map((product) => [Number(product.id), product]),
  );

  const rows = await tx
    .select({
      id: productVariants.id,
      productId: productVariants.productId,
      variantActive: productVariants.isActive,
    })
    .from(productVariants)
    .where(inArray(productVariants.id, ids))
    .orderBy(asc(productVariants.id))
    .for("update");
  const byId = new Map<number, LockedRecipeVariant>();
  for (const row of rows) {
    const id = Number(row.id);
    const productId = Number(row.productId);
    if (refByVariant.get(id) !== productId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر حفظ الوصفة",
          why: `تغيّر ربط الصنف #${id} أثناء تثبيت الوصفة`,
          doThis: "حدّث الصفحة وراجع الأصناف ثم أعد الحفظ",
        }),
      });
    }
    const product = productById.get(productId);
    if (!product) {
      throw new TRPCError({
        code: "CONFLICT",
        message: appErrorMessage({
          what: "تعذّر حفظ الوصفة",
          why: `لم يعد منتج الصنف #${id} ضمن نطاق الأقفال`,
          doThis: "حدّث الصفحة وراجع الأصناف ثم أعد الحفظ",
        }),
      });
    }
    byId.set(id, {
      id,
      productId,
      variantActive: row.variantActive === true,
      productActive: product.isActive === true,
      isService: Boolean(product.isService),
      isBundle: Boolean(product.isBundle),
      isConsignment: Boolean(product.isConsignment),
    });
  }
  const missingAfterLock = ids.filter((id) => !byId.has(id));
  if (missingAfterLock.length) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر حفظ الوصفة",
        why: `الأصناف لم تعد موجودة: ${missingAfterLock.map((id) => `#${id}`).join("، ")}`,
        doThis: "حدّث الصفحة واختر أصنافاً موجودة ثم أعد الحفظ",
      }),
    });
  }
  return byId;
}

async function validateRecipeDefinition(
  tx: Tx,
  input: CreateRecipeInput,
  lockedVariants: Map<number, LockedRecipeVariant>,
): Promise<void> {
  const output = lockedVariants.get(Number(input.outputVariantId));
  if (!output) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذّر حفظ الوصفة",
        why: "صنف الناتج غير موجود",
        doThis: "حدّث الصفحة واختر ناتجاً موجوداً ثم أعد الحفظ",
      }),
    });
  }
  if (!output.productActive || !output.variantActive) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر حفظ الوصفة",
        why: "منتج الناتج أو متغيّره معطّل",
        doThis: "فعّل المنتج ومتغيّره أولاً، أو اختر ناتجاً نشطاً",
      }),
    });
  }
  if (output.isBundle) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر حفظ الوصفة",
        why: "البكج بلا رصيد ذاتي وتُدار مكوّناته من تعريف البكج لا من وصفة إنتاج",
        doThis: "استخدم مكوّنات البكج، أو اختر ناتجاً مخزنياً أو خدمة",
      }),
    });
  }
  if (output.isConsignment) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذّر حفظ الوصفة",
        why: "بضاعة الأمانة أصل غير مملوك للمنشأة ولا يصلح ناتجاً لوصفة إنتاج أو WAVG مملوك",
        doThis: "اختر ناتجاً مخزنياً مملوكاً أو خدمة",
      }),
    });
  }
  await validateRecipeUnits(tx, input);
  await assertStockedOwnedMaterials(
    tx,
    input.lines.map((line) => line.inputVariantId),
    "مكوّن الوصفة",
  );
}

async function readRecipeMutationSnapshot(
  tx: Tx,
  id: number,
  lock: boolean,
): Promise<RecipeMutationSnapshot | null> {
  const headQuery = tx
    .select({
      id: productionRecipes.id,
      name: productionRecipes.name,
      outputVariantId: productionRecipes.outputVariantId,
      outputProductUnitId: productionRecipes.outputProductUnitId,
      laborPerOutputBase: productionRecipes.laborPerOutputBase,
      wasteStdPct: productionRecipes.wasteStdPct,
      notes: productionRecipes.notes,
      isActive: productionRecipes.isActive,
      updatedAt: productionRecipes.updatedAt,
    })
    .from(productionRecipes)
    .where(eq(productionRecipes.id, id))
    .limit(1);
  const headRows = lock ? await headQuery.for("update") : await headQuery;
  const head = headRows[0];
  if (!head) return null;

  const linesQuery = tx
    .select({
      id: productionRecipeLines.id,
      inputVariantId: productionRecipeLines.inputVariantId,
      inputProductUnitId: productionRecipeLines.inputProductUnitId,
      qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
      allowVariantChoice: productionRecipeLines.allowVariantChoice,
      notes: productionRecipeLines.notes,
    })
    .from(productionRecipeLines)
    .where(eq(productionRecipeLines.recipeId, id))
    .orderBy(productionRecipeLines.id);
  const lineRows = lock ? await linesQuery.for("update") : await linesQuery;
  return {
    head: {
      id: Number(head.id),
      name: head.name,
      outputVariantId: Number(head.outputVariantId),
      outputProductUnitId: Number(head.outputProductUnitId),
      laborPerOutputBase: String(head.laborPerOutputBase),
      wasteStdPct: String(head.wasteStdPct),
      notes: head.notes ?? null,
      isActive: head.isActive === true,
      updatedAt: head.updatedAt,
    },
    lines: lineRows.map((line) => ({
      id: Number(line.id),
      inputVariantId: Number(line.inputVariantId),
      inputProductUnitId:
        line.inputProductUnitId == null
          ? null
          : Number(line.inputProductUnitId),
      qtyPerOutputBase: String(line.qtyPerOutputBase),
      allowVariantChoice: line.allowVariantChoice === true,
      notes: line.notes ?? null,
    })),
  };
}

function recipeSnapshotFingerprint(snapshot: RecipeMutationSnapshot): string {
  return createHash("sha256").update(JSON.stringify({
    ...snapshot.head,
    updatedAt: snapshot.head.updatedAt.getTime(),
    lines: snapshot.lines,
  })).digest("hex");
}

async function storedRecipeFingerprint(tx: Tx, recipeId: number): Promise<string> {
  const snapshot = await readRecipeMutationSnapshot(tx, recipeId, false);
  if (!snapshot) throwConcurrentRecipeChange();
  return recipeSnapshotFingerprint(snapshot);
}

/**
 * Prepare a composite editor save before its product row is locked. The complete
 * old/new material+output scope is locked once in the same products→variants order
 * as independent recipe writers; the returned step stays inside the caller's Tx.
 */
export async function prepareProductRecipeChangeTx(
  tx: Tx,
  productId: number,
  change: ProductRecipeChange,
  actor: Actor,
) {
  await assertOperationAuthorityTx(tx, actor, "catalog.updateProductVariants", (current) =>
    moduleAccessAllowed(current.role, current.persistedPermissionsOverride, "products", "FULL", ["manager"]),
  );
  await assertOperationAuthorityTx(tx, actor,
    change.recipeId == null ? "production.recipes.create" : "production.recipes.update",
    (current) => moduleAccessAllowed(current.role, current.persistedPermissionsOverride, "inventory", "FULL", ["manager"]),
  );
  validateRecipeShape(change);
  const productVariantRows = await tx.select({ id: productVariants.id }).from(productVariants)
    .where(eq(productVariants.productId, productId)).orderBy(productVariants.id);
  const productVariantIds = productVariantRows.map((row) => Number(row.id));
  const initial = change.recipeId == null ? null : await readRecipeMutationSnapshot(tx, change.recipeId, false);
  if (change.recipeId != null && !initial) throwConcurrentRecipeChange();
  const scope = await lockRecipeVariantScope(tx, [
    ...productVariantIds,
    change.outputVariantId,
    ...change.lines.map((line) => line.inputVariantId),
    ...(initial ? [initial.head.outputVariantId, ...initial.lines.map((line) => line.inputVariantId)] : []),
  ]);
  if (scope.get(change.outputVariantId)?.productId !== productId ||
    (initial && scope.get(initial.head.outputVariantId)?.productId !== productId)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: appErrorMessage({
      what: "لم تُحفَظ وصفة المنتج",
      why: "الوصفة أو صنف الناتج لا يخصّ المنتج الجاري تعديله",
      doThis: "افتح وصفة هذا المنتج نفسه ثم أعد الحفظ",
    }) });
  }
  const current = change.recipeId == null ? null : await readRecipeMutationSnapshot(tx, change.recipeId, true);
  if (initial && (!current || recipeSnapshotFingerprint(initial) !== recipeSnapshotFingerprint(current))) {
    throwConcurrentRecipeChange();
  }
  const currentFingerprint = current ? recipeSnapshotFingerprint(current) : NO_PRODUCT_RECIPE_FINGERPRINT;
  if (change.expectedFingerprint !== currentFingerprint) throwConcurrentRecipeChange();
  if (!current) {
    const existing = await tx.select({ id: productionRecipes.id }).from(productionRecipes)
      .where(inArray(productionRecipes.outputVariantId, productVariantIds)).limit(1).for("update");
    if (existing.length) throwConcurrentRecipeChange();
  }
  await assertNoActiveDigitalInventoryBinding(tx, Array.from(scope.keys()), "حفظ المنتج ووصفته أثناء إصدار سلة رقمية");
  return async () => {
    const result = change.recipeId == null
      ? await createRecipeInTx(tx, change, actor)
      : await updateRecipeInTx(tx, change.recipeId, change);
    await logAuditTx(tx, actor, {
      action: change.recipeId == null ? "production.recipe.create" : "production.recipe.update",
      entityType: "productionRecipe", entityId: result.recipeId,
      oldValue: current ? recipeSnapshotAsInput(current) : null,
      newValue: recipeSnapshotAsInput((await readRecipeMutationSnapshot(tx, result.recipeId, false))!),
    });
    return { recipeId: result.recipeId, recipeFingerprint: result.recipeFingerprint };
  };
}

function recipeSnapshotAsInput(
  snapshot: RecipeMutationSnapshot,
): CreateRecipeInput {
  return {
    name: snapshot.head.name,
    outputVariantId: snapshot.head.outputVariantId,
    outputProductUnitId: snapshot.head.outputProductUnitId,
    laborPerOutputBase: snapshot.head.laborPerOutputBase,
    wasteStdPct: snapshot.head.wasteStdPct,
    notes: snapshot.head.notes,
    isActive: snapshot.head.isActive,
    lines: snapshot.lines.map((line) => ({
      inputVariantId: line.inputVariantId,
      inputProductUnitId: line.inputProductUnitId,
      qtyPerOutputBase: line.qtyPerOutputBase,
      allowVariantChoice: line.allowVariantChoice,
      notes: line.notes,
    })),
  };
}

function throwConcurrentRecipeChange(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "لم تُحفَظ الوصفة",
      why: "تغيّرت الوصفة في جلسة أخرى أثناء العملية",
      doThis: "حدّث الصفحة وراجع القيم الجديدة ثم أعد المحاولة",
    }),
  });
}

async function assertActiveRecipeSlotAvailable(
  tx: Tx,
  outputVariantId: number,
  exceptRecipeId?: number,
): Promise<void> {
  const where =
    exceptRecipeId == null
      ? and(
          eq(productionRecipes.outputVariantId, outputVariantId),
          eq(productionRecipes.isActive, true),
        )
      : and(
          eq(productionRecipes.outputVariantId, outputVariantId),
          eq(productionRecipes.isActive, true),
          ne(productionRecipes.id, exceptRecipeId),
        );
  const existing = (
    await tx
      .select({ id: productionRecipes.id, name: productionRecipes.name })
      .from(productionRecipes)
      .where(where)
      .limit(1)
      .for("update")
  )[0];
  if (!existing) return;
  throw new TRPCError({
    code: "CONFLICT",
    message: appErrorMessage({
      what: "تعذّر تفعيل الوصفة",
      why: `الناتج مرتبط بوصفة فعّالة أخرى: «${existing.name}» (#${Number(existing.id)})`,
      doThis: "عطّل الوصفة الفعّالة الحالية أولاً، ثم فعّل الوصفة المطلوبة",
    }),
  });
}

function isActiveRecipeUniqueError(error: unknown): boolean {
  let cursor: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; cursor != null && depth < 12; depth += 1) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const candidate = cursor as {
      message?: unknown;
      sqlMessage?: unknown;
      cause?: unknown;
    };
    if (
      `${String(candidate.message ?? "")} ${String(candidate.sqlMessage ?? "")}`.includes(
        "uq_recipe_active_output",
      )
    ) {
      return true;
    }
    cursor = candidate.cause;
  }
  return false;
}

function rethrowRecipeWriteError(error: unknown): never {
  if (isActiveRecipeUniqueError(error)) {
    throw new TRPCError({
      code: "CONFLICT",
      message: appErrorMessage({
        what: "تعذّر تفعيل الوصفة",
        why: "أصبحت لهذا الناتج وصفة فعّالة أخرى بالتزامن",
        doThis: "حدّث قائمة الوصفات، وعطّل الوصفة الحالية قبل إعادة المحاولة",
      }),
    });
  }
  throw error;
}

function executionKindFor(row: {
  outputIsService: unknown;
  outputIsBundle: unknown;
  outputIsConsignment: unknown;
}): RecipeExecutionKind {
  if (Boolean(row.outputIsConsignment)) return "UNSUPPORTED";
  if (Boolean(row.outputIsBundle)) return "UNSUPPORTED";
  if (Boolean(row.outputIsService)) return "SERVICE_CONSUMPTION";
  return "INVENTORY_PRODUCTION";
}

function canRunProductionFor(row: {
  outputVariantId: unknown;
  outputUnitVariantId: unknown;
  outputProductActive: unknown;
  outputVariantActive: unknown;
  outputUnitActive: unknown;
  outputUnitIsBase: unknown;
  outputIsService: unknown;
  outputIsBundle: unknown;
  outputIsConsignment: unknown;
  isActive: unknown;
}): boolean {
  return (
    executionKindFor(row) === "INVENTORY_PRODUCTION" &&
    row.isActive === true &&
    row.outputProductActive === true &&
    row.outputVariantActive === true &&
    row.outputUnitActive === true &&
    row.outputUnitIsBase === true &&
    Number(row.outputUnitVariantId) === Number(row.outputVariantId)
  );
}

async function listRecipesInTx(
  tx: Tx,
  opts: { activeOnly?: boolean; runnableOnly?: boolean },
) {
  const where = opts.runnableOnly
    ? and(
        eq(productionRecipes.isActive, true),
        eq(products.isActive, true),
        eq(products.isService, false),
        eq(products.isBundle, false),
        eq(products.isConsignment, false),
        eq(productVariants.isActive, true),
        eq(productUnits.isActive, true),
        eq(productUnits.isBaseUnit, true),
        eq(productUnits.variantId, productionRecipes.outputVariantId),
      )
    : opts.activeOnly
      ? eq(productionRecipes.isActive, true)
      : undefined;
  const rows = await tx
    .select({
      id: productionRecipes.id,
      name: productionRecipes.name,
      outputVariantId: productionRecipes.outputVariantId,
      outputProductName: products.name,
      outputSku: productVariants.sku,
      outputUnitName: productUnits.unitName,
      laborPerOutputBase: productionRecipes.laborPerOutputBase,
      wasteStdPct: productionRecipes.wasteStdPct,
      outputCostPrice: productVariants.costPrice,
      outputIsService: products.isService,
      outputIsBundle: products.isBundle,
      outputIsConsignment: products.isConsignment,
      outputProductActive: products.isActive,
      outputVariantActive: productVariants.isActive,
      outputUnitActive: productUnits.isActive,
      outputUnitIsBase: productUnits.isBaseUnit,
      outputUnitVariantId: productUnits.variantId,
      isActive: productionRecipes.isActive,
      createdAt: productionRecipes.createdAt,
    })
    .from(productionRecipes)
    .leftJoin(
      productVariants,
      eq(productionRecipes.outputVariantId, productVariants.id),
    )
    .leftJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(
      productUnits,
      eq(productionRecipes.outputProductUnitId, productUnits.id),
    )
    .where(where)
    .orderBy(desc(productionRecipes.id));
  if (!rows.length) return [];
  // عدّاد المكوّنات لكل وصفة (استعلام مُجمَّع واحد).
  const ids = rows.map((row) => Number(row.id));
  const cntRows = await tx
    .select({
      recipeId: productionRecipeLines.recipeId,
      n: sql<string>`COUNT(*)`,
    })
    .from(productionRecipeLines)
    .where(inArray(productionRecipeLines.recipeId, ids))
    .groupBy(productionRecipeLines.recipeId);
  const cntMap = new Map(
    cntRows.map((row) => [Number(row.recipeId), Number(row.n)]),
  );
  const decorated = rows.map((row) => {
    const executionKind = executionKindFor(row);
    const linesCount = cntMap.get(Number(row.id)) ?? 0;
    return {
      ...row,
      outputIsService: Boolean(row.outputIsService),
      outputIsBundle: Boolean(row.outputIsBundle),
      outputIsConsignment: Boolean(row.outputIsConsignment),
      executionKind,
      canRunProduction: canRunProductionFor(row) && linesCount > 0,
      isActive: row.isActive === true,
      linesCount,
    };
  });
  return opts.runnableOnly
    ? decorated.filter((row) => row.canRunProduction)
    : decorated;
}

/** قائمة الإدارة: لا تُخفى وصفات الخدمات ولا وصفات الإرث غير المدعومة. */
export async function listRecipes(opts: { activeOnly?: boolean } = {}) {
  return withTx((tx) => listRecipesInTx(tx, opts));
}

/** قائمة تشغيل الإنتاج المخزني فقط؛ بيع الخدمات يستهلك وصفاتها في مسار البيع. */
export async function listRunnableRecipes() {
  return withTx((tx) => listRecipesInTx(tx, { runnableOnly: true }));
}

/** عدّ المتغيّرات النشطة لنفس المنتج لكل صنف مكوّن (لإظهار تبديل اللون/المتغير عند الطلب في الواجهة). */
async function loadActiveSiblingVariantCounts(
  tx: Tx,
  variantIds: readonly number[],
): Promise<Map<number, number>> {
  const uniqueIds = Array.from(new Set(variantIds.filter((id) => Number.isInteger(id) && id > 0)));
  const out = new Map<number, number>();
  if (!uniqueIds.length) return out;
  const prodRows = await tx
    .select({ id: productVariants.id, productId: productVariants.productId })
    .from(productVariants)
    .where(inArray(productVariants.id, uniqueIds));
  const productByVariant = new Map(prodRows.map((r) => [Number(r.id), Number(r.productId)]));
  const productIds = Array.from(new Set(prodRows.map((r) => Number(r.productId))));
  if (!productIds.length) return out;
  const countRows = await tx
    .select({
      productId: productVariants.productId,
      cnt: sql<string>`COUNT(*)`,
    })
    .from(productVariants)
    .where(and(inArray(productVariants.productId, productIds), eq(productVariants.isActive, true)))
    .groupBy(productVariants.productId);
  const countByProduct = new Map(countRows.map((r) => [Number(r.productId), Number(r.cnt)]));
  for (const vid of uniqueIds) {
    const pid = productByVariant.get(vid);
    out.set(vid, pid != null ? (countByProduct.get(pid) ?? 1) : 1);
  }
  return out;
}

/** تفاصيل وصفة + مكوّناتها بأسماء الأصناف. */
export async function getRecipe(id: number) {
  return withTx(async (tx) => {
    const head = (
      await tx
        .select({
          id: productionRecipes.id,
          name: productionRecipes.name,
          outputVariantId: productionRecipes.outputVariantId,
          outputProductUnitId: productionRecipes.outputProductUnitId,
          outputProductName: products.name,
          outputSku: productVariants.sku,
          outputUnitName: productUnits.unitName,
          laborPerOutputBase: productionRecipes.laborPerOutputBase,
          wasteStdPct: productionRecipes.wasteStdPct,
          outputCostPrice: productVariants.costPrice,
          outputIsService: products.isService,
          outputIsBundle: products.isBundle,
          outputIsConsignment: products.isConsignment,
          outputProductActive: products.isActive,
          outputVariantActive: productVariants.isActive,
          outputUnitActive: productUnits.isActive,
          outputUnitIsBase: productUnits.isBaseUnit,
          outputUnitVariantId: productUnits.variantId,
          notes: productionRecipes.notes,
          isActive: productionRecipes.isActive,
        })
        .from(productionRecipes)
        .leftJoin(
          productVariants,
          eq(productionRecipes.outputVariantId, productVariants.id),
        )
        .leftJoin(products, eq(productVariants.productId, products.id))
        .leftJoin(
          productUnits,
          eq(productionRecipes.outputProductUnitId, productUnits.id),
        )
        .where(eq(productionRecipes.id, id))
        .limit(1)
    )[0];
    if (!head)
      throw new TRPCError({ code: "NOT_FOUND", message: "الوصفة غير موجودة" });
    const lines = await tx
      .select({
        id: productionRecipeLines.id,
        inputVariantId: productionRecipeLines.inputVariantId,
        inputProductUnitId: productionRecipeLines.inputProductUnitId,
        inputProductName: products.name,
        inputSku: productVariants.sku,
        inputCostPrice: productVariants.costPrice,
        qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
        allowVariantChoice: productionRecipeLines.allowVariantChoice,
        notes: productionRecipeLines.notes,
      })
      .from(productionRecipeLines)
      .leftJoin(
        productVariants,
        eq(productionRecipeLines.inputVariantId, productVariants.id),
      )
      .leftJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productionRecipeLines.recipeId, id))
      .orderBy(productionRecipeLines.id);

    // وحدات كل صنف مكوّن (لمنتقي الوحدة في نموذج التعديل) — استعلام مُجمَّع واحد.
    const varIds = Array.from(
      new Set(lines.map((l: any) => Number(l.inputVariantId))),
    );
    const siblingCounts = await loadActiveSiblingVariantCounts(tx, varIds);
    const unitsByVariant = new Map<
      number,
      Array<{
        productUnitId: number;
        unitName: string;
        conversionFactor: string;
        isBaseUnit: boolean;
      }>
    >();
    if (varIds.length) {
      const unitRows = await tx
        .select({
          variantId: productUnits.variantId,
          id: productUnits.id,
          unitName: productUnits.unitName,
          conversionFactor: productUnits.conversionFactor,
          isBaseUnit: productUnits.isBaseUnit,
        })
        .from(productUnits)
        .where(inArray(productUnits.variantId, varIds));
      for (const u of unitRows) {
        const vid = Number(u.variantId);
        if (!unitsByVariant.has(vid)) unitsByVariant.set(vid, []);
        unitsByVariant.get(vid)!.push({
          productUnitId: Number(u.id),
          unitName: u.unitName,
          conversionFactor: String(u.conversionFactor),
          isBaseUnit: Boolean(u.isBaseUnit),
        });
      }
    }
    const linesOut = lines.map((l: any) => ({
      ...l,
      allowVariantChoice: l.allowVariantChoice === true,
      activeVariantCount: siblingCounts.get(Number(l.inputVariantId)) ?? 1,
      units: unitsByVariant.get(Number(l.inputVariantId)) ?? [],
    }));
    const executionKind = executionKindFor(head);
    return {
      ...head,
      outputIsService: Boolean(head.outputIsService),
      outputIsBundle: Boolean(head.outputIsBundle),
      outputIsConsignment: Boolean(head.outputIsConsignment),
      executionKind,
      canRunProduction: canRunProductionFor(head) && linesOut.length > 0,
      isActive: head.isActive === true,
      recipeFingerprint: await storedRecipeFingerprint(tx, id),
      lines: linesOut,
    };
  });
}

/**
 * نواة إنشاء قابلة لإعادة الاستخدام داخل معاملة الكتالوج؛ لا تفتح معاملةً متداخلة.
 * قفل outputVariant يمنع create/create، والقيد الفريد في 0359 يبقى الصمام البنيوي الأخير.
 */
export async function createRecipeInTx(
  tx: Tx,
  input: CreateRecipeInput,
  actor: { userId: number; branchId?: number | null },
  options: CreateRecipeOptions = {},
) {
  const name = validateRecipeShape(input);
  const active = options.active ?? input.isActive ?? true;
  const scopedIds = [
    input.outputVariantId,
    ...input.lines.map((line) => line.inputVariantId),
  ];
  const lockedVariants = await lockRecipeVariantScope(tx, scopedIds);
  if (input.expectedFingerprint !== undefined) {
    if (input.expectedFingerprint !== NO_PRODUCT_RECIPE_FINGERPRINT) throwConcurrentRecipeChange();
    const existing = await tx.select({ id: productionRecipes.id }).from(productionRecipes)
      .where(eq(productionRecipes.outputVariantId, input.outputVariantId)).limit(1).for("update");
    if (existing.length) throwConcurrentRecipeChange();
  }
  await assertNoActiveDigitalInventoryBinding(
    tx,
    scopedIds,
    "تغيير الوصفة أثناء إصدار سلة رقمية",
  );
  await validateRecipeDefinition(tx, input, lockedVariants);
  if (active) {
    await assertActiveRecipeSlotAvailable(tx, input.outputVariantId);
  }

  try {
    const insRes = await tx.insert(productionRecipes).values({
      name,
      outputVariantId: input.outputVariantId,
      outputProductUnitId: input.outputProductUnitId,
      laborPerOutputBase: round2(
        money(input.laborPerOutputBase ?? "0"),
      ).toFixed(2),
      wasteStdPct: money(input.wasteStdPct ?? "0").toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6),
      notes: input.notes?.trim() || null,
      isActive: active,
      createdBy: actor.userId,
    });
    const recipeId = extractInsertId(insRes);
    if (input.lines.length > 0) {
      await tx.insert(productionRecipeLines).values(
        input.lines.map((line) => ({
          recipeId,
          inputVariantId: line.inputVariantId,
          inputProductUnitId: line.inputProductUnitId ?? null,
          qtyPerOutputBase: money(line.qtyPerOutputBase)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
            .toFixed(4),
          allowVariantChoice: Boolean(line.allowVariantChoice),
          notes: line.notes?.trim() || null,
        })),
      );
    }
    return { recipeId, isActive: active, recipeFingerprint: await storedRecipeFingerprint(tx, recipeId) };
  } catch (error) {
    rethrowRecipeWriteError(error);
  }
}

/** إنشاء وصفة؛ النسخ يمرّر input.isActive=false كي لا يبدّل وصفة التنفيذ ضمناً. */
export async function createRecipe(
  input: CreateRecipeInput,
  actor: { userId: number; branchId?: number | null },
  options: CreateRecipeOptions = {},
) {
  return withTx((tx) => createRecipeInTx(tx, input, actor, options));
}

/** تحديث تعريف الوصفة مع قفل نطاقها ومنع محو هوية الناتج التاريخية. */
export async function updateRecipe(id: number, input: CreateRecipeInput) {
  return withTx((tx) => updateRecipeInTx(tx, id, input));
}

/** Recipe correction participating in an existing atomic editor transaction. */
export async function updateRecipeInTx(tx: Tx, id: number, input: CreateRecipeInput) {
    const name = validateRecipeShape(input);
    const initial = await readRecipeMutationSnapshot(tx, id, false);
    if (!initial)
      throw new TRPCError({ code: "NOT_FOUND", message: "الوصفة غير موجودة" });

    const lockedVariants = await lockRecipeVariantScope(tx, [
      initial.head.outputVariantId,
      ...initial.lines.map((line) => line.inputVariantId),
      input.outputVariantId,
      ...input.lines.map((line) => line.inputVariantId),
    ]);
    await assertNoActiveDigitalInventoryBinding(
      tx,
      Array.from(lockedVariants.keys()),
      "تعديل الوصفة أثناء إصدار سلة رقمية",
    );
    const current = await readRecipeMutationSnapshot(tx, id, true);
    if (!current) throwConcurrentRecipeChange();
    if (
      recipeSnapshotFingerprint(initial) !== recipeSnapshotFingerprint(current)
    ) {
      throwConcurrentRecipeChange();
    }
    if (input.expectedFingerprint !== undefined && input.expectedFingerprint !== recipeSnapshotFingerprint(current)) {
      throwConcurrentRecipeChange();
    }
    if (current.head.outputVariantId !== input.outputVariantId) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لم تُحفَظ الوصفة",
          why: "صنف الناتج هو هوية الوصفة ولا يتغيّر بعد إنشائها لأن العمليات السابقة تعتمد عليه",
          doThis:
            "أنشئ وصفة جديدة للناتج الآخر، وعطّل هذه الوصفة إن لم تعد مطلوبة",
        }),
      });
    }
    await validateRecipeDefinition(tx, input, lockedVariants);
    if (current.head.isActive) {
      await assertActiveRecipeSlotAvailable(tx, input.outputVariantId, id);
    }

    try {
      const existingNotesByVariant = new Map<number, Array<string | null>>();
      for (const prevLine of current.lines) {
        const list = existingNotesByVariant.get(prevLine.inputVariantId) ?? [];
        list.push(prevLine.notes ?? null);
        existingNotesByVariant.set(prevLine.inputVariantId, list);
      }
      const nextHeadNotes =
        input.notes === undefined
          ? current.head.notes
          : input.notes?.trim() || null;
      await tx
        .update(productionRecipes)
        .set({
          name,
          outputProductUnitId: input.outputProductUnitId,
          laborPerOutputBase: round2(
            money(input.laborPerOutputBase ?? "0"),
          ).toFixed(2),
          wasteStdPct: money(input.wasteStdPct ?? "0").toDecimalPlaces(6, Decimal.ROUND_HALF_UP).toFixed(6),
          notes: nextHeadNotes,
        })
        .where(eq(productionRecipes.id, id));
      await tx
        .delete(productionRecipeLines)
        .where(eq(productionRecipeLines.recipeId, id));
      if (input.lines.length > 0) {
        await tx.insert(productionRecipeLines).values(
          input.lines.map((line) => {
            const prevQueue = existingNotesByVariant.get(line.inputVariantId);
            const preservedLineNote =
              prevQueue && prevQueue.length > 0 ? prevQueue.shift() ?? null : null;
            return {
              recipeId: id,
              inputVariantId: line.inputVariantId,
              inputProductUnitId: line.inputProductUnitId ?? null,
              qtyPerOutputBase: money(line.qtyPerOutputBase)
                .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
                .toFixed(4),
              allowVariantChoice: Boolean(line.allowVariantChoice),
              notes:
                line.notes === undefined
                  ? preservedLineNote
                  : line.notes?.trim() || null,
            };
          }),
        );
      }
      return { recipeId: id, recipeFingerprint: await storedRecipeFingerprint(tx, id) };
    } catch (error) {
      rethrowRecipeWriteError(error);
    }
}

/**
 * استبدال مادة خام ببديل مع الحفظ الذري للوصفة وإعادة حساب تكاليف البكجات التابعة.
 *
 * الحوكمة: مدير فأعلى قديماً، أو تفويض حاليّ صريح باستبدال المادة الدائم.
 * التزامن: قفل هرمي كلي تصاعدي 2PL + فحص بصمة اللقطة التفاؤلي + فحص أهلية المخزون المملوك النشط.
 * التكافؤ: اعتماد كمية المادة السابقة تلقائياً إن لم تُحدد كمية جديدة صريحة.
 * الأثر المحاسبي: مزامنة تكاليف البكجات التابعة تلقائياً عبر syncBundlesContainingComponents لمنع أي Drift.
 * الأثر التدقيقي: توثيق الاستبدال في ملاحظات الوصفة ووسمها بالتاريخ وهوية المنفذ.
 */
export async function substituteRecipeMaterial(
  input: SubstituteRecipeMaterialInput,
  actor: MaybeScopedActor,
): Promise<SubstituteRecipeMaterialResult> {
  const role = String(actor.role ?? "").toUpperCase();
  return withTx(async (tx) => {
    const canonicalAuthorized = await assertOperationAuthorityTx(tx, actor, "production.recipes.substituteMaterial", true);
    if (!["ADMIN", "MANAGER"].includes(role) && !canonicalAuthorized) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "غير مصرح باعتماد تعديل الوصفة الدائم",
          why: "تحديث شجرة المواد الدائمة في الوصفة مقصور على دور مدير فأعلى لحماية التكاليف والتسعير",
          doThis: "استخدم الاستبدال المؤقت للدفعة، أو اطلب من مدير النظام اعتماد التعديل الدائم",
        }),
      });
    }
    const initial = await readRecipeMutationSnapshot(tx, input.recipeId, false);
    if (!initial) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: `الوصفة رقم #${input.recipeId} غير موجودة`,
          doThis: "تحقق من صحة رقم الوصفة أو حدّث الصفحة",
        }),
      });
    }

    const targetLine = initial.lines.find(
      (line) => line.inputVariantId === input.originalVariantId,
    );
    if (!targetLine) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: `الصنف الأصلي #${input.originalVariantId} ليس مكوّناً مسجلاً في وصفة «${initial.head.name}»`,
          doThis: "حدّث الصفحة وتحقق من مكوّنات الوصفة الحالية",
        }),
      });
    }

    if (input.substituteVariantId === input.originalVariantId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: "المادة البديلة مطابقة للمادة الأصلية — لا يمكن استبدال المادة بنفسها",
          doThis: "اختر صنفاً بديلاً مختلفاً عن المادة الأصلية",
        }),
      });
    }

    if (input.substituteVariantId === initial.head.outputVariantId) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: "المنتج الناتج لا يكون مكوّناً من نفسه",
          doThis: "اختر مادة خام أو صنفاً مختلفاً عن المنتج المراد إنتاجه",
        }),
      });
    }

    const otherLines = initial.lines.filter(
      (line) => line.inputVariantId !== input.originalVariantId,
    );
    if (otherLines.some((line) => line.inputVariantId === input.substituteVariantId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: "المادة البديلة موجودة بالفعل كمكوّن آخر داخل الوصفة",
          doThis: "اجمع كمية المادتين في سطر واحد عبر تعديل الوصفة",
        }),
      });
    }

    const allVariantIds = [
      initial.head.outputVariantId,
      ...initial.lines.map((line) => line.inputVariantId),
      input.substituteVariantId,
    ];
    const lockedVariants = await lockRecipeVariantScope(tx, allVariantIds);
    await assertNoActiveDigitalInventoryBinding(
      tx,
      Array.from(lockedVariants.keys()),
      "استبدال مادة الوصفة أثناء إصدار سلة رقمية",
    );

    const current = await readRecipeMutationSnapshot(tx, input.recipeId, true);
    if (!current) throwConcurrentRecipeChange();
    if (
      recipeSnapshotFingerprint(initial) !== recipeSnapshotFingerprint(current)
    ) {
      throwConcurrentRecipeChange();
    }

    const substituteVariant = lockedVariants.get(input.substituteVariantId);
    if (!substituteVariant) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: "المادة البديلة غير موجودة في النظام",
          doThis: "اختر صنفاً معرفاً ونشطاً في كتالوج المنتجات",
        }),
      });
    }
    if (!substituteVariant.productActive || !substituteVariant.variantActive) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: "المادة البديلة أو منتجها معطّل",
          doThis: "فعّل المنتج ومتغيّره أولاً، أو اختر مادة بديلة نشطة",
        }),
      });
    }
    if (substituteVariant.isService || substituteVariant.isBundle || substituteVariant.isConsignment) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: "المادة البديلة يجب أن تكون مخزوناً خاماً مملوكاً (ليست خدمة ولا بكج ولا أمانة)",
          doThis: "اختر صنفاً مخزنياً عادياً مملوكاً",
        }),
      });
    }

    // فحص أهلية المواد المخزنية المملوكة
    await assertStockedOwnedMaterials(tx, [input.substituteVariantId], "المادة البديلة للوصفة");

    if (input.substituteProductUnitId != null) {
      const [unit] = await tx
        .select({
          id: productUnits.id,
          variantId: productUnits.variantId,
          isActive: productUnits.isActive,
        })
        .from(productUnits)
        .where(eq(productUnits.id, input.substituteProductUnitId))
        .for("update")
        .limit(1);
      if (
        !unit ||
        Number(unit.variantId) !== input.substituteVariantId ||
        !unit.isActive
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر استبدال مادة الوصفة",
            why: "وحدة القياس المحددة لا تخص الصنف البديل أو معطلة",
            doThis: "اختر وحدة قياس صحيحة ونشطة تابعة للصنف البديل",
          }),
        });
      }
    }

    // اعتماد نفس كمية المادة السابقة تلقائياً إن لم يمرر المستخدم كمية جديدة صريحة
    const effectiveQty =
      input.qtyPerOutputBase != null && String(input.qtyPerOutputBase).trim() !== ""
        ? input.qtyPerOutputBase
        : targetLine.qtyPerOutputBase;
    const quantity = money(effectiveQty);
    if (quantity.decimalPlaces() > 4) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: "كمية المكوّن البديل تتجاوز دقة التخزين (4 منازل عشرية كحد أقصى)",
          doThis: "قرّب كمية المكوّن إلى 4 منازل عشرية على الأكثر",
        }),
      });
    }
    if (quantity.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر استبدال مادة الوصفة",
          why: "كمية المكوّن البديل لكل وحدة ناتج يجب أن تكون موجبة",
          doThis: "أدخل كمية أكبر من صفر لكل وحدة ناتج أساس",
        }),
      });
    }
    const formattedQty = quantity.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);

    try {
      await tx
        .update(productionRecipeLines)
        .set({
          inputVariantId: input.substituteVariantId,
          inputProductUnitId: input.substituteProductUnitId ?? null,
          qtyPerOutputBase: formattedQty,
          notes: input.notes?.trim() || `استبدال بديل للصنف #${input.originalVariantId}`,
        })
        .where(eq(productionRecipeLines.id, targetLine.id));

      const dateStr = new Date().toISOString().split("T")[0];
      const auditNote = `[استبدال مادة بتاريخ ${dateStr} بواسطة مستخدم #${actor.userId}: استبدال المادة #${input.originalVariantId} بالبديل #${input.substituteVariantId} (كمية: ${formattedQty})${input.reason ? ` — سبب: ${input.reason}` : ""}]`;
      const currentNotes = initial.head.notes?.trim() || "";
      let rotatedNotes = currentNotes ? `${currentNotes}\n${auditNote}` : auditNote;
      if (rotatedNotes.length > 2000) {
        const noteLines = rotatedNotes.split("\n");
        while (noteLines.length > 1 && noteLines.join("\n").length > 2000) {
          noteLines.shift();
        }
        rotatedNotes = noteLines.join("\n").slice(-2000);
      }

      await tx
        .update(productionRecipes)
        .set({
          notes: rotatedNotes,
          updatedAt: new Date(),
        })
        .where(eq(productionRecipes.id, input.recipeId));

      // مزامنة تكاليف البكجات التي تستخدم ناتج هذه الوصفة فوراً
      await syncBundlesContainingComponents(tx, [initial.head.outputVariantId]);

      return {
        success: true,
        recipeId: input.recipeId,
        originalVariantId: input.originalVariantId,
        substituteVariantId: input.substituteVariantId,
        qtyPerOutputBase: formattedQty,
        recipeName: initial.head.name,
        outputVariantId: initial.head.outputVariantId,
        auditLogged: true,
        noteRecorded: true,
      };
    } catch (error) {
      rethrowRecipeWriteError(error);
    }
  });
}

export async function setRecipeActive(id: number, active: boolean) {
  return withTx(async (tx) => {
    const initial = await readRecipeMutationSnapshot(tx, id, false);
    if (!initial)
      throw new TRPCError({ code: "NOT_FOUND", message: "الوصفة غير موجودة" });
    const lockedVariants = await lockRecipeVariantScope(tx, [
      initial.head.outputVariantId,
      ...initial.lines.map((line) => line.inputVariantId),
    ]);
    await assertNoActiveDigitalInventoryBinding(
      tx,
      Array.from(lockedVariants.keys()),
      "تغيير حالة الوصفة أثناء إصدار سلة رقمية",
    );
    const current = await readRecipeMutationSnapshot(tx, id, true);
    if (!current) throwConcurrentRecipeChange();
    if (
      recipeSnapshotFingerprint(initial) !== recipeSnapshotFingerprint(current)
    ) {
      throwConcurrentRecipeChange();
    }
    if (current.head.isActive === active) return { ok: true as const };

    if (active) {
      const definition = recipeSnapshotAsInput(current);
      validateRecipeShape(definition);
      await validateRecipeDefinition(tx, definition, lockedVariants);
      await assertActiveRecipeSlotAvailable(
        tx,
        current.head.outputVariantId,
        id,
      );
    }
    try {
      await tx
        .update(productionRecipes)
        .set({ isActive: active })
        .where(eq(productionRecipes.id, id));
      return { ok: true as const };
    } catch (error) {
      rethrowRecipeWriteError(error);
    }
  });
}

export async function deleteRecipe(id: number) {
  return withTx(async (tx) => {
    const initial = await readRecipeMutationSnapshot(tx, id, false);
    if (!initial)
      throw new TRPCError({ code: "NOT_FOUND", message: "الوصفة غير موجودة" });
    const lockedVariants = await lockRecipeVariantScope(tx, [
      initial.head.outputVariantId,
      ...initial.lines.map((line) => line.inputVariantId),
    ]);
    await assertNoActiveDigitalInventoryBinding(
      tx,
      Array.from(lockedVariants.keys()),
      "حذف الوصفة أثناء إصدار سلة رقمية",
    );
    const current = await readRecipeMutationSnapshot(tx, id, true);
    if (!current) throwConcurrentRecipeChange();
    if (
      recipeSnapshotFingerprint(initial) !== recipeSnapshotFingerprint(current)
    ) {
      throwConcurrentRecipeChange();
    }
    if (current.head.isActive) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر حذف الوصفة",
          why: "الوصفة فعّالة وقد تكون مسار الاستهلاك الحالي",
          doThis: "عطّل الوصفة أولاً، ثم راجع ارتباطاتها قبل الحذف",
        }),
      });
    }
    if (lockedVariants.get(current.head.outputVariantId)?.isService) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر حذف وصفة الخدمة",
          why: "مبيعات الخدمة لا تحمل رابط وصفة تاريخياً، وحذف آخر تعريف يحوّل البيع اللاحق إلى كلفة صفر",
          doThis:
            "اترك الوصفة معطّلة للاحتفاظ بالتاريخ، وأنشئ وصفة بديلة عند الحاجة",
        }),
      });
    }
    const linkedOrder = (
      await tx
        .select({ id: productionOrders.id })
        .from(productionOrders)
        .where(eq(productionOrders.linkedRecipeId, id))
        .limit(1)
        .for("update")
    )[0];
    if (linkedOrder) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذّر حذف الوصفة",
          why: `الوصفة مرتبطة بمستند إنتاج #${Number(linkedOrder.id)} ويجب أن يبقى تاريخه قابلاً للتدقيق`,
          doThis: "اترك الوصفة معطّلة بدلاً من حذفها",
        }),
      });
    }
    await tx.delete(productionRecipes).where(eq(productionRecipes.id, id));
    return { ok: true as const };
  });
}

export interface RecipePreviewResult {
  recipeId: number;
  outputVariantId: number;
  outputProductUnitId: number;
  outputName: string | null;
  outputBase: number;
  laborCost: string;
  materialsCost: string;
  totalCost: string;
  inputs: Array<{
    variantId: number;
    productName: string | null;
    sku: string | null;
    baseQuantity: number;
    unitCost: string;
    lineCost: string;
    available: number | null;
  }>;
}

/**
 * معاينة وصفة لكمية ناتج معيّنة ⇒ أسطر جاهزة لنموذج الإنتاج (بلا أي حركة مخزون).
 * يفرض أن استهلاك كل مكوّن المُحجَّم عدد صحيح، ويلتقط الكلفة الحيّة من costPrice،
 * والمتاح من رصيد الفرع (إن مُرِّر branchId) لتحذير «المتاح N» اللّيّن في الواجهة.
 */
export async function recipePreview(args: {
  recipeId: number;
  outputQuantity: string;
  branchId?: number | null;
}): Promise<RecipePreviewResult> {
  return withTx(async (tx) => {
    const head = (
      await tx
        .select({
          id: productionRecipes.id,
          name: productionRecipes.name,
          outputVariantId: productionRecipes.outputVariantId,
          outputProductUnitId: productionRecipes.outputProductUnitId,
          outputName: products.name,
          laborPerOutputBase: productionRecipes.laborPerOutputBase,
          wasteStdPct: productionRecipes.wasteStdPct,
          isActive: productionRecipes.isActive,
        })
        .from(productionRecipes)
        .leftJoin(
          productVariants,
          eq(productionRecipes.outputVariantId, productVariants.id),
        )
        .leftJoin(products, eq(productVariants.productId, products.id))
        .where(eq(productionRecipes.id, args.recipeId))
        .limit(1)
    )[0];
    if (!head)
      throw new TRPCError({ code: "NOT_FOUND", message: "الوصفة غير موجودة" });
    if (!head.isActive)
      throw new TRPCError({ code: "BAD_REQUEST", message: "الوصفة معطّلة" });

    const conv = await convertToBaseQuantity(
      tx,
      Number(head.outputProductUnitId),
      args.outputQuantity,
      Number(head.outputVariantId),
    );
    const outputBase = conv.baseQuantity;

    const recLines = await tx
      .select({
        inputVariantId: productionRecipeLines.inputVariantId,
        qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
        productName: products.name,
        sku: productVariants.sku,
      })
      .from(productionRecipeLines)
      .leftJoin(
        productVariants,
        eq(productionRecipeLines.inputVariantId, productVariants.id),
      )
      .leftJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productionRecipeLines.recipeId, args.recipeId))
      .orderBy(productionRecipeLines.id);
    if (!recLines.length)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "الوصفة بلا مكوّنات",
      });

    const inVarIds = Array.from(
      new Set(recLines.map((l: any) => Number(l.inputVariantId))),
    );
    const costRows = await tx
      .select({ id: productVariants.id, costPrice: productVariants.costPrice })
      .from(productVariants)
      .where(inArray(productVariants.id, inVarIds));
    const costMap = new Map(
      costRows.map((v: any) => [Number(v.id), v.costPrice]),
    );

    // المتاح بالفرع (إن وُجد) للتحذير اللّيّن.
    const availMap = new Map<number, number>();
    if (args.branchId) {
      const stockRows = await tx
        .select({ variantId: branchStock.variantId, qty: branchStock.quantity })
        .from(branchStock)
        .where(
          and(
            inArray(branchStock.variantId, inVarIds),
            eq(branchStock.branchId, args.branchId),
          ),
        );
      for (const s of stockRows)
        availMap.set(Number(s.variantId), Number(s.qty));
    }

    const rawWaste = money(head.wasteStdPct ?? "0");
    const wasteFraction = rawWaste.gt(0)
      ? rawWaste.lt(1)
        ? rawWaste
        : rawWaste.lt(100)
          ? rawWaste.div(100)
          : new Decimal(0)
      : new Decimal(0);
    const wasteMultiplier = new Decimal(1).plus(wasteFraction);

    let materialsCost = new Decimal(0);
    const inputs = recLines.map((l: any) => {
      const perOut = new Decimal(l.qtyPerOutputBase);
      const baseDec = perOut.times(outputBase);
      const baseQuantity = quantityNumber(baseDec);
      const unitCost = round2(
        money(costMap.get(Number(l.inputVariantId)) ?? "0"),
      );
      const lineCost = round2(unitCost.times(baseQuantity).times(wasteMultiplier));
      materialsCost = materialsCost.plus(lineCost);
      return {
        variantId: Number(l.inputVariantId),
        productName: l.productName ?? null,
        sku: l.sku ?? null,
        baseQuantity,
        unitCost: unitCost.toFixed(2),
        lineCost: lineCost.toFixed(2),
        available: availMap.has(Number(l.inputVariantId))
          ? availMap.get(Number(l.inputVariantId))!
          : null,
      };
    });

    materialsCost = round2(materialsCost);
    const laborCost = round2(
      money(head.laborPerOutputBase ?? "0").times(outputBase),
    );
    const totalCost = round2(materialsCost.plus(laborCost));

    return {
      recipeId: Number(head.id),
      outputVariantId: Number(head.outputVariantId),
      outputProductUnitId: Number(head.outputProductUnitId),
      outputName: head.outputName ?? null,
      outputBase,
      laborCost: laborCost.toFixed(2),
      materialsCost: materialsCost.toFixed(2),
      totalCost: totalCost.toFixed(2),
      inputs,
    };
  });
}

export interface ProductRecipeSummary {
  id: number;
  name: string;
  outputVariantId: number;
  outputProductUnitId: number;
  laborPerOutputBase: string;
  wasteStdPct: string;
  notes: string | null;
  isActive: boolean;
  createdAt: Date | null;
}

export interface ProductRecipeDetail extends ProductRecipeSummary {
  outputProductName: string | null;
  outputSku: string | null;
  outputUnitName: string | null;
  lines: Array<{
    id: number;
    inputVariantId: number;
    inputProductUnitId: number | null;
    inputProductName: string;
    inputSku: string;
    inputCostPrice: string;
    qtyPerOutputBase: string;
    allowVariantChoice: boolean;
    activeVariantCount: number;
    notes: string | null;
    units: Array<{
      productUnitId: number;
      unitName: string;
      conversionFactor: string;
      isBaseUnit: boolean;
    }>;
  }>;
}

export interface ProductRecipeResult {
  product: {
    id: number;
    name: string;
    categoryId: number | null;
    categoryName: string | null;
    isService: boolean;
    isBundle: boolean;
    isActive: boolean;
  };
  primaryVariantId: number | null;
  primaryProductUnitId: number | null;
  baseUnitName: string | null;
  sellingPrice: string | null;
  wholesalePrice: string | null;
  recipe: ProductRecipeDetail | null;
  recipeFingerprint: string;
  allRecipes: ProductRecipeSummary[];
}

/** استرجاع وصفة منتج (خدمة أو مادي) مع المتغير والوحدة الأساس وقائمة الوصفات المرتبطة */
export async function getRecipeForProduct(
  productId: number,
): Promise<ProductRecipeResult> {
  return withTx(async (tx) => {
    const productRows = await tx
      .select({
        id: products.id,
        name: products.name,
        categoryId: products.categoryId,
        categoryName: categories.name,
        isService: products.isService,
        isBundle: products.isBundle,
        isActive: products.isActive,
      })
      .from(products)
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .where(eq(products.id, productId))
      .limit(1);

    const product = productRows[0];
    if (!product) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر عرض وصفة المنتج",
          why: `المنتج رقم #${productId} غير موجود في الكتالوج`,
          doThis: "تحقق من رقم المنتج ثم أعد فتح بطاقة المنتج",
        }),
      });
    }

    const variants = await tx
      .select({
        id: productVariants.id,
        variantName: productVariants.variantName,
        sku: productVariants.sku,
        isActive: productVariants.isActive,
      })
      .from(productVariants)
      .where(eq(productVariants.productId, productId))
      .orderBy(asc(productVariants.id));

    const variantIds = variants.map((v) => Number(v.id));
    if (variantIds.length === 0) {
      return {
        product: {
          id: Number(product.id),
          name: product.name,
          categoryId: product.categoryId ? Number(product.categoryId) : null,
          categoryName: product.categoryName ?? null,
          isService: Boolean(product.isService),
          isBundle: Boolean(product.isBundle),
          isActive: Boolean(product.isActive),
        },
        primaryVariantId: null,
        primaryProductUnitId: null,
        baseUnitName: null,
        sellingPrice: null,
        wholesalePrice: null,
        recipe: null,
        recipeFingerprint: NO_PRODUCT_RECIPE_FINGERPRINT,
        allRecipes: [],
      };
    }

    const baseUnits = await tx
      .select({
        id: productUnits.id,
        variantId: productUnits.variantId,
        unitName: productUnits.unitName,
        isBaseUnit: productUnits.isBaseUnit,
      })
      .from(productUnits)
      .where(
        and(
          inArray(productUnits.variantId, variantIds),
          eq(productUnits.isBaseUnit, true),
          eq(productUnits.isActive, true),
        ),
      );

    const primaryVariantId = variantIds[0];
    const primaryUnit =
      baseUnits.find((u) => Number(u.variantId) === primaryVariantId) ??
      baseUnits[0];
    const primaryProductUnitId = primaryUnit ? Number(primaryUnit.id) : null;
    const baseUnitName = primaryUnit ? primaryUnit.unitName : null;

    const recipeRows = await tx
      .select({
        id: productionRecipes.id,
        name: productionRecipes.name,
        outputVariantId: productionRecipes.outputVariantId,
        outputProductUnitId: productionRecipes.outputProductUnitId,
        laborPerOutputBase: productionRecipes.laborPerOutputBase,
        wasteStdPct: productionRecipes.wasteStdPct,
        notes: productionRecipes.notes,
        isActive: productionRecipes.isActive,
        createdAt: productionRecipes.createdAt,
      })
      .from(productionRecipes)
      .where(inArray(productionRecipes.outputVariantId, variantIds))
      .orderBy(desc(productionRecipes.isActive), desc(productionRecipes.id));

    const allRecipes: ProductRecipeSummary[] = recipeRows.map((r) => ({
      id: Number(r.id),
      name: r.name,
      outputVariantId: Number(r.outputVariantId),
      outputProductUnitId: Number(r.outputProductUnitId),
      laborPerOutputBase: String(r.laborPerOutputBase ?? "0"),
      wasteStdPct: String(r.wasteStdPct ?? "0"),
      notes: r.notes ?? null,
      isActive: Boolean(r.isActive),
      createdAt: r.createdAt,
    }));

    const targetRecipe =
      recipeRows.find((r) => r.isActive === true) ?? recipeRows[0] ?? null;

    let fullRecipe: ProductRecipeDetail | null = null;
    if (targetRecipe) {
      const recId = Number(targetRecipe.id);
      const lines = await tx
        .select({
          id: productionRecipeLines.id,
          inputVariantId: productionRecipeLines.inputVariantId,
          inputProductUnitId: productionRecipeLines.inputProductUnitId,
          inputProductName: products.name,
          inputSku: productVariants.sku,
          inputCostPrice: productVariants.costPrice,
          qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
          allowVariantChoice: productionRecipeLines.allowVariantChoice,
          notes: productionRecipeLines.notes,
        })
        .from(productionRecipeLines)
        .leftJoin(
          productVariants,
          eq(productionRecipeLines.inputVariantId, productVariants.id),
        )
        .leftJoin(products, eq(productVariants.productId, products.id))
        .where(eq(productionRecipeLines.recipeId, recId))
        .orderBy(productionRecipeLines.id);

      const inVarIds = Array.from(
        new Set(lines.map((l) => Number(l.inputVariantId))),
      );
      const siblingCounts = await loadActiveSiblingVariantCounts(tx, inVarIds);
      const unitsByVariant = new Map<
        number,
        Array<{
          productUnitId: number;
          unitName: string;
          conversionFactor: string;
          isBaseUnit: boolean;
        }>
      >();
      if (inVarIds.length > 0) {
        const unitRows = await tx
          .select({
            variantId: productUnits.variantId,
            id: productUnits.id,
            unitName: productUnits.unitName,
            conversionFactor: productUnits.conversionFactor,
            isBaseUnit: productUnits.isBaseUnit,
          })
          .from(productUnits)
          .where(inArray(productUnits.variantId, inVarIds));
        for (const u of unitRows) {
          const vid = Number(u.variantId);
          if (!unitsByVariant.has(vid)) unitsByVariant.set(vid, []);
          unitsByVariant.get(vid)!.push({
            productUnitId: Number(u.id),
            unitName: u.unitName,
            conversionFactor: String(u.conversionFactor),
            isBaseUnit: Boolean(u.isBaseUnit),
          });
        }
      }

      const outVariant = variants.find(
        (v) => Number(v.id) === Number(targetRecipe.outputVariantId),
      );
      const outUnit = baseUnits.find(
        (u) => Number(u.id) === Number(targetRecipe.outputProductUnitId),
      );

      fullRecipe = {
        id: recId,
        name: targetRecipe.name,
        outputVariantId: Number(targetRecipe.outputVariantId),
        outputProductUnitId: Number(targetRecipe.outputProductUnitId),
        outputProductName: product.name,
        outputSku: outVariant?.sku ?? null,
        outputUnitName: outUnit?.unitName ?? null,
        laborPerOutputBase: String(targetRecipe.laborPerOutputBase ?? "0"),
        wasteStdPct: String(targetRecipe.wasteStdPct ?? "0"),
        notes: targetRecipe.notes ?? null,
        isActive: Boolean(targetRecipe.isActive),
        createdAt: targetRecipe.createdAt,
        lines: lines.map((l) => ({
          id: Number(l.id),
          inputVariantId: Number(l.inputVariantId),
          inputProductUnitId:
            l.inputProductUnitId != null ? Number(l.inputProductUnitId) : null,
          inputProductName: l.inputProductName ?? "",
          inputSku: l.inputSku ?? "",
          inputCostPrice: String(l.inputCostPrice ?? "0"),
          qtyPerOutputBase: String(l.qtyPerOutputBase),
          allowVariantChoice: l.allowVariantChoice === true,
          activeVariantCount: siblingCounts.get(Number(l.inputVariantId)) ?? 1,
          notes: l.notes ?? null,
          units: unitsByVariant.get(Number(l.inputVariantId)) ?? [],
        })),
      };
    }

    let sellingPrice: string | null = null;
    let wholesalePrice: string | null = null;
    if (primaryProductUnitId) {
      const priceRows = await tx
        .select({
          priceTier: productPrices.priceTier,
          price: productPrices.price,
        })
        .from(productPrices)
        .where(eq(productPrices.productUnitId, primaryProductUnitId));
      for (const pr of priceRows) {
        if (pr.priceTier === "RETAIL") sellingPrice = String(pr.price);
        if (pr.priceTier === "WHOLESALE") wholesalePrice = String(pr.price);
      }
      if (!sellingPrice && priceRows.length > 0) {
        sellingPrice = String(priceRows[0].price);
      }
    }

    return {
      product: {
        id: Number(product.id),
        name: product.name,
        categoryId: product.categoryId ? Number(product.categoryId) : null,
        categoryName: product.categoryName ?? null,
        isService: Boolean(product.isService),
        isBundle: Boolean(product.isBundle),
        isActive: Boolean(product.isActive),
      },
      primaryVariantId,
      primaryProductUnitId,
      baseUnitName,
      sellingPrice,
      wholesalePrice,
      recipe: fullRecipe,
      recipeFingerprint: fullRecipe ? await storedRecipeFingerprint(tx, fullRecipe.id) : NO_PRODUCT_RECIPE_FINGERPRINT,
      allRecipes,
    };
  });
}

export interface RecipeSuggestion {
  recipeId: number;
  recipeName: string;
  productId: number;
  productName: string;
  categoryName: string | null;
  matchReason: string;
  matchScore: number;
  laborPerOutputBase: string;
  wasteStdPct: string;
  notes: string | null;
  lineCount: number;
  estimatedUnitCost: string;
  lines: Array<{
    inputVariantId: number;
    inputProductUnitId: number | null;
    inputProductName: string;
    inputSku: string;
    inputCostPrice: string;
    qtyPerOutputBase: string;
    unitName: string;
    notes: string | null;
  }>;
}

const ARABIC_STOP_WORDS = new Set([
  "مع", "في", "من", "عن", "على", "الى", "او", "ثم", "كل", "هو", "هي", "تم", "غير", "بين", "ذو", "ذات",
]);

function tokenizeArabic(str: string): string[] {
  return (str || "")
    .toLowerCase()
    .replace(/[أإآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/[^\w\u0600-\u06FF\s]/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^(ال|وال|فال|بال|كال)/, "").trim())
    .filter((w) => w.length >= 2 && !ARABIC_STOP_WORDS.has(w));
}

function safeDecimal(v: string | number | null | undefined, def = 0): Decimal {
  if (v == null || v === "") return new Decimal(def);
  try {
    const d = new Decimal(v);
    return d.isNaN() ? new Decimal(def) : d;
  } catch {
    return new Decimal(def);
  }
}

/** محرك الاقتراحات التنبؤية للوصفات بناءً على الصنف والاسم وتطابق الكلمات الدلالية */
export async function suggestSimilarRecipes(
  productId: number,
  limit: number = 5,
): Promise<RecipeSuggestion[]> {
  return withTx(async (tx) => {
    const target = (
      await tx
        .select({
          id: products.id,
          name: products.name,
          categoryId: products.categoryId,
          isService: products.isService,
        })
        .from(products)
        .where(eq(products.id, productId))
        .limit(1)
    )[0];
    if (!target) return [];

    const targetTokens = new Set(tokenizeArabic(target.name));

    const candidateRecipes = await tx
      .select({
        recipeId: productionRecipes.id,
        recipeName: productionRecipes.name,
        laborPerOutputBase: productionRecipes.laborPerOutputBase,
        wasteStdPct: productionRecipes.wasteStdPct,
        notes: productionRecipes.notes,
        productId: products.id,
        productName: products.name,
        categoryId: products.categoryId,
        categoryName: categories.name,
        isService: products.isService,
      })
      .from(productionRecipes)
      .innerJoin(productVariants, eq(productionRecipes.outputVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .where(
        and(
          eq(productionRecipes.isActive, true),
          eq(products.isActive, true),
          ne(products.id, productId),
        ),
      )
      .orderBy(desc(productionRecipes.id))
      .limit(150);

    const seenProducts = new Set<number>();
    const scoredCandidates: Array<{
      recipe: (typeof candidateRecipes)[0];
      score: number;
      reasons: string[];
    }> = [];

    for (const cand of candidateRecipes) {
      const pid = Number(cand.productId);
      if (seenProducts.has(pid)) continue;
      seenProducts.add(pid);

      let score = 0;
      const reasons: string[] = [];

      if (
        target.categoryId != null &&
        cand.categoryId != null &&
        Number(target.categoryId) === Number(cand.categoryId)
      ) {
        score += 50;
        reasons.push(cand.categoryName ? `نفس التصنيف (${cand.categoryName})` : "نفس التصنيف");
      }

      const candTokens = tokenizeArabic(cand.productName);
      const matchedTokens: string[] = [];
      for (const token of candTokens) {
        if (targetTokens.has(token)) {
          matchedTokens.push(token);
        }
      }
      if (matchedTokens.length > 0) {
        score += matchedTokens.length * 20;
        reasons.push(`تطابق في الكلمات: ${matchedTokens.slice(0, 3).join("، ")}`);
      }

      // إشعار كودكس P2: اشتراط وجود تقاطع دلالي فعلي (تصنيف أو كلمات مشتركة) قبل قبول الاقتراح
      if (reasons.length === 0) {
        continue;
      }

      if (Boolean(target.isService) === Boolean(cand.isService)) {
        score += 10;
      }

      if (score > 0) {
        scoredCandidates.push({
          recipe: cand,
          score,
          reasons,
        });
      }
    }

    scoredCandidates.sort((a, b) => b.score - a.score);
    const topCandidates = scoredCandidates.slice(0, limit);
    if (topCandidates.length === 0) return [];

    const recipeIds = topCandidates.map((c) => Number(c.recipe.recipeId));

    const lineRows = await tx
      .select({
        recipeId: productionRecipeLines.recipeId,
        inputVariantId: productionRecipeLines.inputVariantId,
        inputProductUnitId: productionRecipeLines.inputProductUnitId,
        qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
        notes: productionRecipeLines.notes,
        productName: products.name,
        variantName: productVariants.variantName,
        sku: productVariants.sku,
        costPrice: productVariants.costPrice,
        baseUnitId: productUnits.id,
        unitName: productUnits.unitName,
      })
      .from(productionRecipeLines)
      .innerJoin(productVariants, eq(productionRecipeLines.inputVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(
        productUnits,
        and(eq(productUnits.variantId, productVariants.id), eq(productUnits.isBaseUnit, true)),
      )
      .where(inArray(productionRecipeLines.recipeId, recipeIds))
      .orderBy(productionRecipeLines.id);

    const linesByRecipe = new Map<number, typeof lineRows>();
    for (const row of lineRows) {
      const rId = Number(row.recipeId);
      if (!linesByRecipe.has(rId)) linesByRecipe.set(rId, []);
      linesByRecipe.get(rId)!.push(row);
    }

    return topCandidates.map(({ recipe, score, reasons }) => {
      const rLines = linesByRecipe.get(Number(recipe.recipeId)) ?? [];

      let materialsTotal = new Decimal(0);
      const mappedLines = rLines.map((l) => {
        const qty = safeDecimal(l.qtyPerOutputBase, 0);
        const cost = safeDecimal(l.costPrice, 0);
        materialsTotal = materialsTotal.plus(qty.mul(cost));
        const displayName = l.variantName ? `${l.productName} (${l.variantName})` : l.productName;
        return {
          inputVariantId: Number(l.inputVariantId),
          inputProductUnitId: l.baseUnitId
            ? Number(l.baseUnitId)
            : (l.inputProductUnitId ? Number(l.inputProductUnitId) : null),
          inputProductName: displayName,
          inputSku: l.sku,
          inputCostPrice: String(l.costPrice || "0"),
          qtyPerOutputBase: String(l.qtyPerOutputBase),
          unitName: l.unitName || "وحدة",
          notes: l.notes,
        };
      });

      const labor = Decimal.max(0, safeDecimal(recipe.laborPerOutputBase, 0));
      const rawWaste = safeDecimal(recipe.wasteStdPct, 0);
      const wastePct = rawWaste.gt(0) && rawWaste.lt(1) ? rawWaste : new Decimal(0);
      const totalBeforeWaste = materialsTotal.plus(labor);
      const wasteFactor =
        wastePct.gt(0) && wastePct.lt(1) ? new Decimal(1).minus(wastePct) : new Decimal(1);
      const estimatedUnitCost = wasteFactor.gt(0)
        ? round2(totalBeforeWaste.div(wasteFactor)).toString()
        : totalBeforeWaste.toString();

      return {
        recipeId: Number(recipe.recipeId),
        recipeName: recipe.recipeName,
        productId: Number(recipe.productId),
        productName: recipe.productName,
        categoryName: recipe.categoryName,
        matchReason: reasons.join(" · ") || "منتج مشابه",
        matchScore: score,
        laborPerOutputBase: labor.toString(),
        wasteStdPct: wastePct.toString(),
        notes: recipe.notes,
        lineCount: mappedLines.length,
        estimatedUnitCost,
        lines: mappedLines,
      };
    }).filter((r) => r.lineCount > 0);
  });
}

export interface RecipeImportItem {
  recipeId: number;
  recipeName: string;
  productId: number;
  productName: string;
  categoryName: string | null;
  laborPerOutputBase: string;
  wasteStdPct: string;
  notes: string | null;
  lineCount: number;
  estimatedUnitCost: string;
  lines: Array<{
    inputVariantId: number;
    inputProductUnitId: number | null;
    inputProductName: string;
    inputSku: string;
    inputCostPrice: string;
    qtyPerOutputBase: string;
    unitName: string;
    notes: string | null;
  }>;
}

/** استعراض وبحث الوصفات المسجلة في النظام لاستيرادها كقالب تشغيلي */
export async function listRecipesForImport(options: {
  query?: string;
  excludeProductId?: number;
  limit?: number;
}): Promise<RecipeImportItem[]> {
  return withTx(async (tx) => {
    const lim = Math.min(Math.max(1, options.limit ?? 20), 50);
    const search = options.query?.trim();

    let queryCond = and(
      eq(productionRecipes.isActive, true),
      eq(products.isActive, true),
      options.excludeProductId ? ne(products.id, options.excludeProductId) : sql`1=1`,
    );

    if (search) {
      const escaped = `%${escLike(search)}%`;
      queryCond = and(
        queryCond,
        sql`(${productionRecipes.name} LIKE ${escaped} ESCAPE '!' OR ${products.name} LIKE ${escaped} ESCAPE '!' OR ${productVariants.sku} LIKE ${escaped} ESCAPE '!')`,
      );
    }

    const candidateRecipes = await tx
      .select({
        recipeId: productionRecipes.id,
        recipeName: productionRecipes.name,
        laborPerOutputBase: productionRecipes.laborPerOutputBase,
        wasteStdPct: productionRecipes.wasteStdPct,
        notes: productionRecipes.notes,
        productId: products.id,
        productName: products.name,
        categoryName: categories.name,
      })
      .from(productionRecipes)
      .innerJoin(productVariants, eq(productionRecipes.outputVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(categories, eq(products.categoryId, categories.id))
      .where(queryCond)
      .orderBy(desc(productionRecipes.id))
      .limit(lim);

    if (candidateRecipes.length === 0) return [];

    const recipeIds = candidateRecipes.map((c) => Number(c.recipeId));

    const lineRows = await tx
      .select({
        recipeId: productionRecipeLines.recipeId,
        inputVariantId: productionRecipeLines.inputVariantId,
        inputProductUnitId: productionRecipeLines.inputProductUnitId,
        qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
        notes: productionRecipeLines.notes,
        productName: products.name,
        variantName: productVariants.variantName,
        sku: productVariants.sku,
        costPrice: productVariants.costPrice,
        baseUnitId: productUnits.id,
        unitName: productUnits.unitName,
      })
      .from(productionRecipeLines)
      .innerJoin(productVariants, eq(productionRecipeLines.inputVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(
        productUnits,
        and(eq(productUnits.variantId, productVariants.id), eq(productUnits.isBaseUnit, true)),
      )
      .where(inArray(productionRecipeLines.recipeId, recipeIds))
      .orderBy(productionRecipeLines.id);

    const linesByRecipe = new Map<number, typeof lineRows>();
    for (const row of lineRows) {
      const rId = Number(row.recipeId);
      if (!linesByRecipe.has(rId)) linesByRecipe.set(rId, []);
      linesByRecipe.get(rId)!.push(row);
    }

    return candidateRecipes.map((recipe) => {
      const rLines = linesByRecipe.get(Number(recipe.recipeId)) ?? [];

      let materialsTotal = new Decimal(0);
      const mappedLines = rLines.map((l) => {
        const qty = safeDecimal(l.qtyPerOutputBase, 0);
        const cost = safeDecimal(l.costPrice, 0);
        materialsTotal = materialsTotal.plus(qty.mul(cost));
        const displayName = l.variantName ? `${l.productName} (${l.variantName})` : l.productName;
        return {
          inputVariantId: Number(l.inputVariantId),
          inputProductUnitId: l.baseUnitId
            ? Number(l.baseUnitId)
            : (l.inputProductUnitId ? Number(l.inputProductUnitId) : null),
          inputProductName: displayName,
          inputSku: l.sku,
          inputCostPrice: String(l.costPrice || "0"),
          qtyPerOutputBase: String(l.qtyPerOutputBase),
          unitName: l.unitName || "وحدة",
          notes: l.notes,
        };
      });

      const labor = Decimal.max(0, safeDecimal(recipe.laborPerOutputBase, 0));
      const rawWaste = safeDecimal(recipe.wasteStdPct, 0);
      const wastePct = rawWaste.gt(0) && rawWaste.lt(1) ? rawWaste : new Decimal(0);
      const totalBeforeWaste = materialsTotal.plus(labor);
      const wasteFactor =
        wastePct.gt(0) && wastePct.lt(1) ? new Decimal(1).minus(wastePct) : new Decimal(1);
      const estimatedUnitCost = wasteFactor.gt(0)
        ? round2(totalBeforeWaste.div(wasteFactor)).toString()
        : totalBeforeWaste.toString();

      return {
        recipeId: Number(recipe.recipeId),
        recipeName: recipe.recipeName,
        productId: Number(recipe.productId),
        productName: recipe.productName,
        categoryName: recipe.categoryName,
        laborPerOutputBase: labor.toString(),
        wasteStdPct: wastePct.toString(),
        notes: recipe.notes,
        lineCount: mappedLines.length,
        estimatedUnitCost,
        lines: mappedLines,
      };
    }).filter((r) => r.lineCount > 0);
  });
}

export interface RecipeStockAvailabilityComponent {
  variantId: number;
  productName: string | null;
  sku: string | null;
  available: number;
  onHand: number;
  requiredPerUnit: string;
  maxUnitsFromThis: number;
  isLimiting: boolean;
  unitName: string;
  costPrice: string;
}

export interface RecipeStockAvailabilityResult {
  branchId: number;
  maxCapacity: number;
  limitingComponent: string | null;
  allAvailable: boolean;
  components: RecipeStockAvailabilityComponent[];
}

/** فحص فوري لتوفر المواد الخام في مخزون الفرع وحساب الطاقة الإنتاجية الفورية */
export async function checkRecipeMaterialsAvailability(args: {
  branchId: number;
  lines: Array<{ inputVariantId: number; qtyPerOutputBase: string }>;
}): Promise<RecipeStockAvailabilityResult> {
  return withTx(async (tx) => {
    const inVarIds = Array.from(
      new Set(
        args.lines
          .map((l) => Number(l.inputVariantId))
          .filter((id) => Number.isFinite(id) && id > 0),
      ),
    );

    if (inVarIds.length === 0) {
      return {
        branchId: args.branchId || 0,
        maxCapacity: 0,
        limitingComponent: null,
        allAvailable: false,
        components: [],
      };
    }

    const availability =
      args.branchId && args.branchId > 0
        ? await loadVariantAvailability(tx, args.branchId, inVarIds)
        : new Map();

    const varRows = await tx
      .select({
        variantId: productVariants.id,
        sku: productVariants.sku,
        productName: products.name,
        variantName: productVariants.variantName,
        costPrice: productVariants.costPrice,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productVariants.id, inVarIds));

    const varMap = new Map<number, (typeof varRows)[0]>();
    for (const v of varRows) {
      varMap.set(Number(v.variantId), v);
    }

    const byVariant = new Map<number, Decimal>();
    for (const l of args.lines) {
      const vid = Number(l.inputVariantId);
      if (!Number.isFinite(vid) || vid <= 0) continue;
      const qty = Decimal.max(0, safeDecimal(l.qtyPerOutputBase, 0));
      const existing = byVariant.get(vid) ?? new Decimal(0);
      byVariant.set(vid, existing.plus(qty));
    }

    let minCapacity = Number.POSITIVE_INFINITY;
    const rawComponents = inVarIds.map((variantId) => {
      const avail = availability.get(variantId);
      const available = avail?.availableBase ?? 0;
      const onHand = avail?.onHandBase ?? 0;
      const coef = byVariant.get(variantId) ?? new Decimal(0);
      const vInfo = varMap.get(variantId);
      const displayName = vInfo
        ? vInfo.variantName
          ? `${vInfo.productName} (${vInfo.variantName})`
          : vInfo.productName
        : `صنف #${variantId}`;

      const isRequired = coef.gt(0);
      const maxUnits = isRequired
        ? Math.floor(new Decimal(Math.max(0, available)).div(coef).toNumber())
        : null;

      if (maxUnits !== null && maxUnits < minCapacity) {
        minCapacity = maxUnits;
      }

      return {
        variantId,
        productName: displayName,
        sku: vInfo?.sku ?? null,
        available: Math.max(0, available),
        onHand,
        requiredPerUnit: coef.toString(),
        maxUnitsFromThis: maxUnits !== null ? maxUnits : Math.max(0, available),
        unitName: "وحدة",
        isRequired,
        costPrice: vInfo?.costPrice ? String(vInfo.costPrice) : "0",
      };
    });

    const finalCapacity = Number.isFinite(minCapacity) ? Math.max(0, minCapacity) : 0;
    const components: RecipeStockAvailabilityComponent[] = rawComponents.map((c) => ({
      variantId: c.variantId,
      productName: c.productName,
      sku: c.sku,
      available: c.available,
      onHand: c.onHand,
      requiredPerUnit: c.requiredPerUnit,
      maxUnitsFromThis: c.maxUnitsFromThis,
      unitName: c.unitName,
      isLimiting: c.isRequired && c.maxUnitsFromThis === finalCapacity,
      costPrice: c.costPrice,
    }));
    const limiting = components.find((c) => c.isLimiting && c.maxUnitsFromThis === finalCapacity);

    return {
      branchId: args.branchId,
      maxCapacity: finalCapacity,
      limitingComponent: limiting?.productName ?? null,
      allAvailable: finalCapacity > 0,
      components,
    };
  });
}



export interface CustomizableLineVariantOption {
  variantId: number;
  label: string;
  color: string | null;
  colorHex: string | null;
  availableBase: number;
}

export interface CustomizableRecipeLineOption {
  recipeId: number;
  outputVariantId: number;
  outputProductId: number;
  recipeLineId: number;
  inputProductId: number;
  defaultInputVariantId: number;
  materialName: string;
  qtyPerOutputBase: string;
  options: CustomizableLineVariantOption[];
}

export interface CustomizableRecipeLineOptionsResult {
  lines: CustomizableRecipeLineOption[];
  byRecipeLineId: Record<string, CustomizableRecipeLineOption>;
}

/**
 * خيارات المتغيّرات/الألوان القابلة للاختيار عند الطلب لأسطر الوصفات الفعّالة (allowVariantChoice = true).
 * تحجب costPrice تماماً لتصلح لسطح الكاشير/الاستقبال (productsReadProcedure).
 */
export async function getCustomizableRecipeLineOptions(args: {
  branchId: number | null;
  productId?: number | null;
  variantId?: number | null;
}): Promise<CustomizableRecipeLineOptionsResult> {
  if (args.variantId != null) {
    const vid = Number(args.variantId);
    if (!Number.isInteger(vid) || vid <= 0) {
      return { lines: [], byRecipeLineId: {} };
    }
  }
  if (args.productId != null) {
    const pid = Number(args.productId);
    if (!Number.isInteger(pid) || pid <= 0) {
      return { lines: [], byRecipeLineId: {} };
    }
  }
  return withTx(async (tx) => {
    let targetVariantIds: number[] | null = null;
    if (args.variantId != null) {
      targetVariantIds = [Number(args.variantId)];
    } else if (args.productId != null) {
      const pVars = await tx
        .select({ id: productVariants.id })
        .from(productVariants)
        .where(eq(productVariants.productId, Number(args.productId)));
      targetVariantIds = pVars.map((v) => Number(v.id));
      if (!targetVariantIds.length) return { lines: [], byRecipeLineId: {} };
    }

    const activeRecipes = await tx
      .select({
        recipeId: productionRecipes.id,
        outputVariantId: productionRecipes.outputVariantId,
        outputProductId: productVariants.productId,
      })
      .from(productionRecipes)
      .innerJoin(productVariants, eq(productionRecipes.outputVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          eq(productionRecipes.isActive, true),
          eq(products.isActive, true),
          eq(products.isService, true),
          targetVariantIds ? inArray(productionRecipes.outputVariantId, targetVariantIds) : sql`1=1`,
          args.productId != null ? eq(productVariants.productId, Number(args.productId)) : sql`1=1`,
        ),
      )
      .orderBy(asc(productionRecipes.id));

    if (!activeRecipes.length) return { lines: [], byRecipeLineId: {} };

    const recipeIds = activeRecipes.map((r) => Number(r.recipeId));
    const recipeMetaById = new Map(
      activeRecipes.map((r) => [
        Number(r.recipeId),
        {
          outputVariantId: Number(r.outputVariantId),
          outputProductId: Number(r.outputProductId),
        },
      ]),
    );

    const customizableRows = await tx
      .select({
        recipeLineId: productionRecipeLines.id,
        recipeId: productionRecipeLines.recipeId,
        defaultInputVariantId: productionRecipeLines.inputVariantId,
        qtyPerOutputBase: productionRecipeLines.qtyPerOutputBase,
        inputProductId: productVariants.productId,
        materialName: products.name,
      })
      .from(productionRecipeLines)
      .innerJoin(productVariants, eq(productionRecipeLines.inputVariantId, productVariants.id))
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(
        and(
          inArray(productionRecipeLines.recipeId, recipeIds),
          eq(productionRecipeLines.allowVariantChoice, true),
          eq(products.isActive, true),
          eq(products.isService, false),
          eq(products.isBundle, false),
          eq(products.isConsignment, false),
        ),
      )
      .orderBy(asc(productionRecipeLines.recipeId), asc(productionRecipeLines.id));

    if (!customizableRows.length) return { lines: [], byRecipeLineId: {} };

    const inputProductIds = Array.from(
      new Set(customizableRows.map((row) => Number(row.inputProductId))),
    );
    const siblingVariants = await tx
      .select({
        id: productVariants.id,
        productId: productVariants.productId,
        variantName: productVariants.variantName,
        color: productVariants.color,
        colorHex: productVariants.colorHex,
        size: productVariants.size,
        variantKind: productVariants.variantKind,
        sku: productVariants.sku,
      })
      .from(productVariants)
      .where(
        and(
          inArray(productVariants.productId, inputProductIds),
          eq(productVariants.isActive, true),
        ),
      )
      .orderBy(asc(productVariants.id));

    const allOptionVariantIds = siblingVariants.map((v) => Number(v.id));
    const availability =
      args.branchId != null && args.branchId > 0 && allOptionVariantIds.length > 0
        ? await loadVariantAvailability(tx, args.branchId, allOptionVariantIds)
        : new Map();

    const optionsByProductId = new Map<number, CustomizableLineVariantOption[]>();
    for (const v of siblingVariants) {
      const pid = Number(v.productId);
      const vid = Number(v.id);
      const label =
        variantDescriptor({
          variantName: v.variantName,
          color: v.color,
          size: v.size,
          variantKind: v.variantKind,
          sku: v.sku,
        }) ||
        v.variantName ||
        v.color ||
        v.sku ||
        `#${vid}`;
      const list = optionsByProductId.get(pid) ?? [];
      list.push({
        variantId: vid,
        label,
        color: v.color ?? null,
        colorHex: v.colorHex ?? null,
        availableBase: availability.get(vid)?.availableBase ?? 0,
      });
      optionsByProductId.set(pid, list);
    }

    const lines: CustomizableRecipeLineOption[] = [];
    const byRecipeLineId: Record<string, CustomizableRecipeLineOption> = {};
    for (const row of customizableRows) {
      const recipeMeta = recipeMetaById.get(Number(row.recipeId));
      if (!recipeMeta) continue;
      const item: CustomizableRecipeLineOption = {
        recipeId: Number(row.recipeId),
        outputVariantId: recipeMeta.outputVariantId,
        outputProductId: recipeMeta.outputProductId,
        recipeLineId: Number(row.recipeLineId),
        inputProductId: Number(row.inputProductId),
        defaultInputVariantId: Number(row.defaultInputVariantId),
        materialName: row.materialName,
        qtyPerOutputBase: String(row.qtyPerOutputBase),
        options: optionsByProductId.get(Number(row.inputProductId)) ?? [],
      };
      lines.push(item);
      byRecipeLineId[String(item.recipeLineId)] = item;
    }

    return { lines, byRecipeLineId };
  });
}
