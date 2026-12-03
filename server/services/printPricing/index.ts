// خدمة تسعير الطباعة الرقمية — طبقة القاعدة: قراءة الإعدادات + محمّل الحاسبة + CRUD الإعدادات.
// الحساب النقيّ في compute.ts. كل الكتابات ذرّية (withTx). محصورة بالمدير في الراوتر.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  printFacePrices,
  printFinishingOptions,
  printPaperUpcharges,
  printPricingSettings,
  printWideMedia,
} from "../../../drizzle/schema";
import type { PrintMaterialConsumptionBasis } from "@shared/workOrderInvoiceContract";
import { getDb, type Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { canSeeCostForUser } from "../../trpc";
import { assertStockedOwnedMaterials } from "../inventory/materialEligibility";
import { toDbMoney } from "../money";
import { withTx } from "../tx";
import {
  computePrintEstimate,
  type PrintEstimateWithMaterialsResult,
  type PrintMaterialBasisInput,
  type ResolvedFinishing,
} from "./compute";
import type {
  ColorMode,
  FinishingUnit,
  PaperSizeCode,
  PaperUpchargeUnit,
  PricingMode,
  PrintEstimateInput,
} from "@shared/printPricing";

export { computePrintEstimate } from "./compute";
export type {
  PrintEstimateWithMaterialsResult,
  PrintMaterialBasisInput,
  ResolvedEstimateConfig,
} from "./compute";

function normalizeStoredBasis(
  basis: PrintMaterialBasisInput | null | undefined,
): PrintMaterialConsumptionBasis | null {
  if (basis == null) return null;
  return basis === "PER_UNIT" ? "PER_COPY" : basis;
}

async function normalizeMaterialBindingPatch(
  tx: Tx,
  input: {
    materialVariantId?: number | null;
    consumptionBasis?: PrintMaterialBasisInput | null;
    consumptionFactor?: string | null;
  },
  defaultBasis: PrintMaterialConsumptionBasis,
  isCreate: boolean,
): Promise<Record<string, unknown>> {
  const patch: Record<string, unknown> = {};
  if (input.materialVariantId === null) {
    patch.materialVariantId = null;
    patch.consumptionBasis = null;
    patch.consumptionFactor = null;
    return patch;
  }
  if (input.materialVariantId !== undefined) {
    await assertStockedOwnedMaterials(tx, [input.materialVariantId], "مادة تسعير الطباعة");
    patch.materialVariantId = input.materialVariantId;
    patch.consumptionBasis =
      normalizeStoredBasis(input.consumptionBasis) ?? defaultBasis;
    patch.consumptionFactor = input.consumptionFactor ?? "1.0000";
    return patch;
  }
  if (!isCreate) {
    if (input.consumptionBasis !== undefined) {
      patch.consumptionBasis = normalizeStoredBasis(input.consumptionBasis);
    }
    if (input.consumptionFactor !== undefined) {
      patch.consumptionFactor = input.consumptionFactor;
    }
  }
  return patch;
}

// ─── قراءة الإعدادات ────────────────────────────────────────────────────────

export interface PrintPricingSettingsRow {
  pricingMode: PricingMode;
  defaultMarginPercent: string;
  setupFee: string;
}

/** الصفّ المفرد أو الافتراضات (وضع الهامش، صفر هامش/تجهيز) — لا يُنشئ صفّاً. */
async function readSettings(): Promise<PrintPricingSettingsRow> {
  const db = getDb();
  const row = db
    ? (
        await db
          .select({
            pricingMode: printPricingSettings.pricingMode,
            defaultMarginPercent: printPricingSettings.defaultMarginPercent,
            setupFee: printPricingSettings.setupFee,
          })
          .from(printPricingSettings)
          .orderBy(asc(printPricingSettings.id))
          .limit(1)
      )[0]
    : undefined;
  return {
    pricingMode: (row?.pricingMode as PricingMode) ?? "MARGIN",
    defaultMarginPercent: row?.defaultMarginPercent ?? "0",
    setupFee: row?.setupFee ?? "0",
  };
}

export interface FacePriceRow {
  id: number;
  paperSize: PaperSizeCode;
  colorMode: ColorMode;
  pricePerFace: string;
}
export interface PaperUpchargeRow {
  id: number;
  name: string;
  unit: PaperUpchargeUnit;
  upcharge: string;
  materialVariantId: number | null;
  consumptionBasis: PrintMaterialConsumptionBasis | null;
  consumptionFactor: string | null;
  isActive: boolean;
}
export interface WideMediaRow {
  id: number;
  name: string;
  pricePerSqm: string;
  materialVariantId: number | null;
  consumptionBasis: PrintMaterialConsumptionBasis | null;
  consumptionFactor: string | null;
  isActive: boolean;
}
export interface FinishingRow {
  id: number;
  name: string;
  unit: FinishingUnit;
  price: string;
  materialVariantId: number | null;
  consumptionBasis: PrintMaterialConsumptionBasis | null;
  consumptionFactor: string | null;
  isActive: boolean;
}

export interface PrintPricingBundle {
  settings: PrintPricingSettingsRow;
  facePrices: FacePriceRow[];
  paperUpcharges: PaperUpchargeRow[];
  wideMedia: WideMediaRow[];
  finishings: FinishingRow[];
}

/** كل الإعدادات دفعةً — لشاشة الإعدادات ولملء قوائم الحاسبة (تُصفّي isActive عندها). */
export async function getPrintPricingBundle(): Promise<PrintPricingBundle> {
  const db = getDb();
  if (!db) {
    return { settings: await readSettings(), facePrices: [], paperUpcharges: [], wideMedia: [], finishings: [] };
  }
  const [settings, facePrices, paperUpcharges, wideMedia, finishings] = await Promise.all([
    readSettings(),
    db
      .select({
        id: printFacePrices.id,
        paperSize: printFacePrices.paperSize,
        colorMode: printFacePrices.colorMode,
        pricePerFace: printFacePrices.pricePerFace,
      })
      .from(printFacePrices)
      .orderBy(asc(printFacePrices.paperSize), asc(printFacePrices.colorMode)),
    db
      .select({
        id: printPaperUpcharges.id,
        name: printPaperUpcharges.name,
        unit: printPaperUpcharges.unit,
        upcharge: printPaperUpcharges.upcharge,
        materialVariantId: printPaperUpcharges.materialVariantId,
        consumptionBasis: printPaperUpcharges.consumptionBasis,
        consumptionFactor: printPaperUpcharges.consumptionFactor,
        isActive: printPaperUpcharges.isActive,
      })
      .from(printPaperUpcharges)
      .orderBy(asc(printPaperUpcharges.name)),
    db
      .select({
        id: printWideMedia.id,
        name: printWideMedia.name,
        pricePerSqm: printWideMedia.pricePerSqm,
        materialVariantId: printWideMedia.materialVariantId,
        consumptionBasis: printWideMedia.consumptionBasis,
        consumptionFactor: printWideMedia.consumptionFactor,
        isActive: printWideMedia.isActive,
      })
      .from(printWideMedia)
      .orderBy(asc(printWideMedia.name)),
    db
      .select({
        id: printFinishingOptions.id,
        name: printFinishingOptions.name,
        unit: printFinishingOptions.unit,
        price: printFinishingOptions.price,
        materialVariantId: printFinishingOptions.materialVariantId,
        consumptionBasis: printFinishingOptions.consumptionBasis,
        consumptionFactor: printFinishingOptions.consumptionFactor,
        isActive: printFinishingOptions.isActive,
      })
      .from(printFinishingOptions)
      .orderBy(asc(printFinishingOptions.name)),
  ]);
  return {
    settings,
    facePrices: facePrices as FacePriceRow[],
    paperUpcharges: paperUpcharges as PaperUpchargeRow[],
    wideMedia: wideMedia as WideMediaRow[],
    finishings: finishings as FinishingRow[],
  };
}

/** يحجب نسبة الهامش الافتراضية عن الأدوار غير المخوّلة برؤية التكلفة والربح (RBAC-07). */
export async function getPrintPricingBundleForUser(
  user: Parameters<typeof canSeeCostForUser>[0],
): Promise<PrintPricingBundle> {
  const bundle = await getPrintPricingBundle();
  if (canSeeCostForUser(user)) return bundle;
  return {
    ...bundle,
    settings: {
      ...bundle.settings,
      defaultMarginPercent: "0",
    },
  };
}

// ─── محمّل الحاسبة ──────────────────────────────────────────────────────────

function requireDb() {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة." });
  return db;
}

/** يحلّ خيارات التشطيب المختارة (فعّالة فقط، بترتيب الإدخال). يرمي إن اختير خيار محذوف/معطّل. */
async function resolveFinishings(finishingIds: number[] | undefined): Promise<ResolvedFinishing[]> {
  if (!finishingIds || finishingIds.length === 0) return [];
  const db = requireDb();
  const rows = await db
    .select({
      id: printFinishingOptions.id,
      name: printFinishingOptions.name,
      unit: printFinishingOptions.unit,
      price: printFinishingOptions.price,
      materialVariantId: printFinishingOptions.materialVariantId,
      consumptionBasis: printFinishingOptions.consumptionBasis,
      consumptionFactor: printFinishingOptions.consumptionFactor,
      isActive: printFinishingOptions.isActive,
    })
    .from(printFinishingOptions)
    .where(inArray(printFinishingOptions.id, finishingIds));
  const byId = new Map(rows.filter((r) => r.isActive).map((r) => [r.id, r]));
  return finishingIds.map((id) => {
    const r = byId.get(id);
    if (!r) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر احتساب تسعيرة الطباعة",
          why: "أحد خيارات التشطيب المختارة غير موجود أو معطّل",
          doThis: "حدّث قائمة التشطيبات واختر خياراً نشطاً",
        }),
      });
    }
    return {
      name: r.name,
      unit: r.unit as FinishingUnit,
      price: r.price,
      materialVariantId: r.materialVariantId,
      consumptionBasis: r.consumptionBasis,
      consumptionFactor: r.consumptionFactor,
    };
  });
}

/** الحاسبة: يحمّل الإعدادات والصفوف المطلوبة ثم يحسب (نقيّاً)، مع حجب الكلفة والهامش لغير المخوّل. */
export async function estimatePrintForUser(
  input: PrintEstimateInput,
  user: Parameters<typeof canSeeCostForUser>[0],
): Promise<PrintEstimateWithMaterialsResult> {
  const canSee = canSeeCostForUser(user);
  const effectiveInput: PrintEstimateInput = canSee
    ? input
    : { ...input, marginPercentOverride: null };
  const result = await estimatePrint(effectiveInput);
  if (canSee) return result;
  return {
    ...result,
    lines: [],
    totalCost: "0.00",
    marginPercent: "0",
  };
}

export async function estimatePrint(
  input: PrintEstimateInput,
): Promise<PrintEstimateWithMaterialsResult> {
  const db = requireDb();
  const settings = await readSettings();

  if (input.category === "SMALL") {
    const [faceRow, finishings] = await Promise.all([
      db
        .select({ pricePerFace: printFacePrices.pricePerFace })
        .from(printFacePrices)
        .where(and(eq(printFacePrices.paperSize, input.paperSize), eq(printFacePrices.colorMode, input.colorMode)))
        .limit(1),
      resolveFinishings(input.finishingIds),
    ]);

    let paperUpcharge = null;
    if (input.paperUpchargeId != null) {
      const pu = (
        await db
          .select({
            name: printPaperUpcharges.name,
            unit: printPaperUpcharges.unit,
            upcharge: printPaperUpcharges.upcharge,
            materialVariantId: printPaperUpcharges.materialVariantId,
            consumptionBasis: printPaperUpcharges.consumptionBasis,
            consumptionFactor: printPaperUpcharges.consumptionFactor,
            isActive: printPaperUpcharges.isActive,
          })
          .from(printPaperUpcharges)
          .where(eq(printPaperUpcharges.id, input.paperUpchargeId))
          .limit(1)
      )[0];
      if (!pu || !pu.isActive) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: appErrorMessage({
            what: "تعذّر احتساب تسعيرة الطباعة",
            why: "الورق المميّز المختار غير موجود أو معطّل",
            doThis: "حدّث القائمة واختر ورقاً مميّزاً نشطاً",
          }),
        });
      }
      paperUpcharge = {
        name: pu.name,
        unit: pu.unit as PaperUpchargeUnit,
        upcharge: pu.upcharge,
        materialVariantId: pu.materialVariantId,
        consumptionBasis: pu.consumptionBasis,
        consumptionFactor: pu.consumptionFactor,
      };
    }

    return computePrintEstimate(input, {
      settings,
      facePrice: faceRow[0]?.pricePerFace, // undefined ⇒ compute يرمي رسالة «أضِف سعر الوجه».
      paperUpcharge,
      finishings,
    });
  }

  // WIDE
  const [mediaRow, finishings] = await Promise.all([
    db
      .select({
        name: printWideMedia.name,
        pricePerSqm: printWideMedia.pricePerSqm,
        materialVariantId: printWideMedia.materialVariantId,
        consumptionBasis: printWideMedia.consumptionBasis,
        consumptionFactor: printWideMedia.consumptionFactor,
        isActive: printWideMedia.isActive,
      })
      .from(printWideMedia)
      .where(eq(printWideMedia.id, input.mediaId))
      .limit(1),
    resolveFinishings(input.finishingIds),
  ]);
  const media = mediaRow[0];
  if (!media || !media.isActive) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر احتساب تسعيرة الطباعة",
        why: "وسيط الطباعة العريضة المختار غير موجود أو معطّل",
        doThis: "حدّث القائمة واختر وسيطاً نشطاً",
      }),
    });
  }
  return computePrintEstimate(input, {
    settings,
    media: {
      name: media.name,
      pricePerSqm: media.pricePerSqm,
      materialVariantId: media.materialVariantId,
      consumptionBasis: media.consumptionBasis,
      consumptionFactor: media.consumptionFactor,
    },
    finishings,
  });
}

// ─── CRUD الإعدادات (المدير) ────────────────────────────────────────────────

export interface UpdateSettingsInput {
  pricingMode?: PricingMode;
  defaultMarginPercent?: string;
  setupFee?: string;
}

export async function updatePrintPricingSettings(input: UpdateSettingsInput, updatedBy: number): Promise<void> {
  const patch: Record<string, unknown> = { updatedBy };
  if (input.pricingMode !== undefined) patch.pricingMode = input.pricingMode;
  if (input.defaultMarginPercent !== undefined) patch.defaultMarginPercent = input.defaultMarginPercent;
  if (input.setupFee !== undefined) patch.setupFee = toDbMoney(input.setupFee);
  await withTx(async (tx) => {
    await tx
      .insert(printPricingSettings)
      .values({
        id: 1,
        pricingMode: input.pricingMode ?? "MARGIN",
        defaultMarginPercent: input.defaultMarginPercent ?? "0",
        setupFee: input.setupFee !== undefined ? toDbMoney(input.setupFee) : "0",
        updatedBy,
      })
      .onDuplicateKeyUpdate({ set: patch });
  });
}

/** يضبط سعر الوجه لـ(المقاس، النمط) — upsert (تعديل الموجود بدل صفٍّ مكرّر). */
export async function upsertFacePrice(
  input: { paperSize: PaperSizeCode; colorMode: ColorMode; pricePerFace: string },
  updatedBy: number,
): Promise<void> {
  await withTx(async (tx) => {
    const existing = (
      await tx
        .select({ id: printFacePrices.id })
        .from(printFacePrices)
        .where(and(eq(printFacePrices.paperSize, input.paperSize), eq(printFacePrices.colorMode, input.colorMode)))
        .limit(1)
    )[0];
    if (existing) {
      await tx
        .update(printFacePrices)
        .set({ pricePerFace: toDbMoney(input.pricePerFace), updatedBy })
        .where(eq(printFacePrices.id, existing.id));
    } else {
      await tx.insert(printFacePrices).values({
        paperSize: input.paperSize,
        colorMode: input.colorMode,
        pricePerFace: toDbMoney(input.pricePerFace),
        updatedBy,
      });
    }
  });
}

/** يحذف سعر وجهٍ (يُلغي تسعير مقاس/نمط). */
export async function deleteFacePrice(id: number): Promise<void> {
  await withTx(async (tx) => {
    await tx.delete(printFacePrices).where(eq(printFacePrices.id, id));
  });
}

/** ورق مميّز — إنشاء/تعديل (تعطيل = isActive:false). */
export async function createPaperUpcharge(input: {
  name: string;
  unit: PaperUpchargeUnit;
  upcharge: string;
  materialVariantId?: number | null;
  consumptionBasis?: PrintMaterialBasisInput | null;
  consumptionFactor?: string | null;
}): Promise<{ id: number }> {
  return withTx(async (tx) => {
    const binding = await normalizeMaterialBindingPatch(tx, input, input.unit, true);
    const res = await tx
      .insert(printPaperUpcharges)
      .values({
        name: input.name.trim(),
        unit: input.unit,
        upcharge: toDbMoney(input.upcharge),
        ...binding,
      });
    return { id: extractInsertId(res) };
  });
}

export async function updatePaperUpcharge(input: {
  id: number;
  name?: string;
  unit?: PaperUpchargeUnit;
  upcharge?: string;
  materialVariantId?: number | null;
  consumptionBasis?: PrintMaterialBasisInput | null;
  consumptionFactor?: string | null;
  isActive?: boolean;
}): Promise<void> {
  await withTx(async (tx) => {
    const binding = await normalizeMaterialBindingPatch(
      tx,
      input,
      input.unit ?? "PER_SHEET",
      false,
    );
    const patch: Record<string, unknown> = { ...binding };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.unit !== undefined) patch.unit = input.unit;
    if (input.upcharge !== undefined) patch.upcharge = toDbMoney(input.upcharge);
    if (input.isActive !== undefined) patch.isActive = input.isActive;
    if (Object.keys(patch).length === 0) return;
    await tx.update(printPaperUpcharges).set(patch).where(eq(printPaperUpcharges.id, input.id));
  });
}

/** وسيط عريض — إنشاء/تعديل. */
export async function createWideMedia(input: {
  name: string;
  pricePerSqm: string;
  materialVariantId?: number | null;
  consumptionBasis?: PrintMaterialBasisInput | null;
  consumptionFactor?: string | null;
}): Promise<{ id: number }> {
  return withTx(async (tx) => {
    const binding = await normalizeMaterialBindingPatch(tx, input, "PER_SQM", true);
    const res = await tx
      .insert(printWideMedia)
      .values({
        name: input.name.trim(),
        pricePerSqm: toDbMoney(input.pricePerSqm),
        ...binding,
      });
    return { id: extractInsertId(res) };
  });
}

export async function updateWideMedia(input: {
  id: number;
  name?: string;
  pricePerSqm?: string;
  materialVariantId?: number | null;
  consumptionBasis?: PrintMaterialBasisInput | null;
  consumptionFactor?: string | null;
  isActive?: boolean;
}): Promise<void> {
  await withTx(async (tx) => {
    const binding = await normalizeMaterialBindingPatch(tx, input, "PER_SQM", false);
    const patch: Record<string, unknown> = { ...binding };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.pricePerSqm !== undefined) patch.pricePerSqm = toDbMoney(input.pricePerSqm);
    if (input.isActive !== undefined) patch.isActive = input.isActive;
    if (Object.keys(patch).length === 0) return;
    await tx.update(printWideMedia).set(patch).where(eq(printWideMedia.id, input.id));
  });
}

/** خيار تشطيب — إنشاء/تعديل. */
export async function createFinishing(input: {
  name: string;
  unit: FinishingUnit;
  price: string;
  materialVariantId?: number | null;
  consumptionBasis?: PrintMaterialBasisInput | null;
  consumptionFactor?: string | null;
}): Promise<{ id: number }> {
  return withTx(async (tx) => {
    const binding = await normalizeMaterialBindingPatch(tx, input, input.unit, true);
    const res = await tx
      .insert(printFinishingOptions)
      .values({
        name: input.name.trim(),
        unit: input.unit,
        price: toDbMoney(input.price),
        ...binding,
      });
    return { id: extractInsertId(res) };
  });
}

export async function updateFinishing(input: {
  id: number;
  name?: string;
  unit?: FinishingUnit;
  price?: string;
  materialVariantId?: number | null;
  consumptionBasis?: PrintMaterialBasisInput | null;
  consumptionFactor?: string | null;
  isActive?: boolean;
}): Promise<void> {
  await withTx(async (tx) => {
    const binding = await normalizeMaterialBindingPatch(
      tx,
      input,
      input.unit ?? "PER_COPY",
      false,
    );
    const patch: Record<string, unknown> = { ...binding };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.unit !== undefined) patch.unit = input.unit;
    if (input.price !== undefined) patch.price = toDbMoney(input.price);
    if (input.isActive !== undefined) patch.isActive = input.isActive;
    if (Object.keys(patch).length === 0) return;
    await tx.update(printFinishingOptions).set(patch).where(eq(printFinishingOptions.id, input.id));
  });
}
