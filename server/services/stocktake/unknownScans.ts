// طابور «الباركود المجهول» — جانب المشرف (وثيقة «الجرد بالباركود» ٢٢/٨، ب-٤).
//
// المشرف يرى ما التقطه الميدان من باركوداتٍ خارج نطاق الجلسة، فيقرّر لكلٍّ:
//   - ADD_TO_SCOPE: صنفٌ معروفٌ خارج النطاق ⇒ يُحلّ الباركود إلى متغيّره ويُلحق بالجلسة (لقطة رصيد/تكلفة).
//   - DISMISS: صنفٌ مجهولٌ تماماً أو غير ذي صلة ⇒ يُغلق بملاحظة (يبقى في السجل append-only).
// الحلّ يعبُر الأساسيّ والبديل معاً (نفس منطق resolveBarcodeOwner)، ويُرفض الخدميّ/البكج.
import { TRPCError } from "@trpc/server";
import { appErrorMessage } from "@shared/errors";
import { loadOpeningPurchaseLinkedVariantIds } from "./openingEligibility";
import { assertNoActiveStocktakeOverlap, withStocktakeScopeTx } from "./overlapGuard";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import {
  branchStock,
  products,
  productUnitBarcodes,
  productUnits,
  productVariants,
  stocktakeAssignments,
  stocktakeItems,
  stocktakeSessions,
  stocktakeUnknownScans,
} from "../../../drizzle/schema";
import type { Tx } from "../../db";
import {
  barcodeComparisonKey,
  barcodeIdentityCandidates,
  canonicalizeBarcodeInput,
} from "@shared/barcodeNormalize";
import { normalizedMatchAny } from "../catalog/barcodeAliases";
import { toDbMoney } from "../money";
import { requireDb, withTx } from "../tx";
import type { StkActor } from "./types";

export type UnknownScanRow = {
  barcode: string;
  occurrences: number;
  lastScannedBy: string;
  lastAt: Date;
  /** يُحلّ إلى متغيّرٍ مخزنيّ قابلٍ للإلحاق (لا خدميّ/بكج ولا مضاف سلفاً). */
  resolvable: boolean;
  /** اسم المتغيّر إن حُلّ (للعرض) — null إن كان مجهولاً تماماً. */
  resolvedName: string | null;
  /** المتغيّر مُدرَجٌ في الجلسة سلفاً (فالإلحاق لا-أثر — مجرّد إغلاق). */
  alreadyInScope: boolean;
};

/** يحلّ باركوداً (أساسيّ أو بديل) إلى متغيّره + أعلام المنتج + التكلفة. للاستعمال الداخليّ. */
async function resolveBarcodesToVariants(
  tx: Tx,
  barcodes: string[],
): Promise<
  Map<
    string,
    {
      variantId: number;
      productName: string;
      isService: boolean;
  isBundle: boolean;
  isConsignment: boolean;
  costPrice: string;
    }
  >
> {
  const out = new Map<
    string,
    { variantId: number; productName: string; isService: boolean; isBundle: boolean; isConsignment: boolean; costPrice: string }
  >();
  // (٤/٩) المفتاح **مُطبَّع**: يُطابَق المسحُ المخزَّن (stocktakeUnknownScans.barcode) بكتالوجٍ صار مُطبَّعاً
  // عند الكتابة. المُدخل قد يحمل مسافةً طرفية أو أرقاماً عربية-هندية من التقاط الميدان، والكتالوج نظيف
  // ⇒ نُطبّع الطرفين ونُفهرس النتيجة بالصيغة المُطبَّعة. القرّاء يستعلمون بـ`canonicalizeBarcodeInput`.
  const canon = Array.from(new Set(barcodes.map(canonicalizeBarcodeInput).filter(Boolean)));
  if (!canon.length) return out;
  const candidates = Array.from(new Set(canon.flatMap(barcodeIdentityCandidates)));
  const requestedKeys = new Set(candidates.map(barcodeComparisonKey));
  const ambiguousKeys = new Set<string>();
  const remember = (
    storedBarcode: string | null,
    value: { variantId: number; productName: string; isService: boolean; isBundle: boolean; isConsignment: boolean; costPrice: string },
  ) => {
    if (!storedBarcode) return;
    for (const candidate of barcodeIdentityCandidates(storedBarcode)) {
      const key = barcodeComparisonKey(candidate);
      if (!requestedKeys.has(key) || ambiguousKeys.has(key)) continue;
      const prior = out.get(key);
      if (prior && prior.variantId !== value.variantId) {
        out.delete(key);
        ambiguousKeys.add(key);
      } else {
        out.set(key, value);
      }
    }
  };
  const primary = await tx
    .select({
      barcode: productUnits.barcode,
      variantId: productVariants.id,
      productName: products.name,
      isService: products.isService,
      isBundle: products.isBundle,
      isConsignment: products.isConsignment,
      costPrice: productVariants.costPrice,
    })
    .from(productUnits)
    .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        eq(products.isActive, true),
        eq(productVariants.isActive, true),
        eq(productUnits.isActive, true),
        or(inArray(productUnits.barcode, candidates), normalizedMatchAny(productUnits.barcode, candidates)!),
      ),
    );
  for (const r of primary) {
    remember(r.barcode, {
      variantId: Number(r.variantId),
      productName: r.productName,
      isService: !!r.isService,
      isBundle: !!r.isBundle,
      isConsignment: !!r.isConsignment,
      costPrice: String(r.costPrice ?? "0"),
    });
  }
  const alias = await tx
    .select({
      barcode: productUnitBarcodes.barcode,
      variantId: productVariants.id,
      productName: products.name,
      isService: products.isService,
      isBundle: products.isBundle,
      isConsignment: products.isConsignment,
      costPrice: productVariants.costPrice,
    })
    .from(productUnitBarcodes)
    .innerJoin(productUnits, eq(productUnitBarcodes.productUnitId, productUnits.id))
    .innerJoin(productVariants, eq(productUnits.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      and(
        eq(products.isActive, true),
        eq(productVariants.isActive, true),
        eq(productUnits.isActive, true),
        or(inArray(productUnitBarcodes.barcode, candidates), normalizedMatchAny(productUnitBarcodes.barcode, candidates)!),
      ),
    );
  for (const r of alias) {
    remember(r.barcode, {
      variantId: Number(r.variantId),
      productName: r.productName,
      isService: !!r.isService,
      isBundle: !!r.isBundle,
      isConsignment: !!r.isConsignment,
      costPrice: String(r.costPrice ?? "0"),
    });
  }
  return out;
}

async function loadSessionForManager(
  tx: Tx,
  sessionId: number,
  restrictBranchId: number | null,
): Promise<{ id: number; branchId: number; status: string; sessionType: string }> {
  const [session] = await tx
    .select({
      id: stocktakeSessions.id,
      branchId: stocktakeSessions.branchId,
      status: stocktakeSessions.status,
      sessionType: stocktakeSessions.sessionType,
    })
    .from(stocktakeSessions)
    .where(eq(stocktakeSessions.id, sessionId))
    .for("update")
    .limit(1);
  if (!session) throw new TRPCError({ code: "NOT_FOUND", message: "جلسة الجرد غير موجودة." });
  if (restrictBranchId != null && Number(session.branchId) !== restrictBranchId) {
    // لا تُسرّب وجود جلسةٍ في فرعٍ آخر — نفس رسالة عدم الوجود (عزل الفرع).
    throw new TRPCError({ code: "NOT_FOUND", message: "جلسة الجرد غير موجودة." });
  }
  return { id: Number(session.id), branchId: Number(session.branchId), status: session.status, sessionType: session.sessionType };
}

/** طابور الباركودات المجهولة المعلّقة، مُجمَّعاً بالباركود (occurrences) مع قابلية الحلّ. */
export async function listUnknownScans(
  sessionId: number,
  opts: { restrictBranchId: number | null } = { restrictBranchId: null },
): Promise<UnknownScanRow[]> {
  const db = requireDb();
  // تحقّق الفرع دون قفل (قراءة).
  const [session] = await db
    .select({ branchId: stocktakeSessions.branchId, sessionType: stocktakeSessions.sessionType })
    .from(stocktakeSessions)
    .where(eq(stocktakeSessions.id, sessionId))
    .limit(1);
  if (!session) throw new TRPCError({ code: "NOT_FOUND", message: "جلسة الجرد غير موجودة." });
  if (opts.restrictBranchId != null && Number(session.branchId) !== opts.restrictBranchId) {
    throw new TRPCError({ code: "NOT_FOUND", message: "جلسة الجرد غير موجودة." });
  }

  const rows = await db
    .select({
      barcode: stocktakeUnknownScans.barcode,
      occurrences: sql<number>`COUNT(*)`,
      lastAt: sql<Date>`MAX(${stocktakeUnknownScans.createdAt})`,
      lastScannedBy: sql<string>`SUBSTRING_INDEX(GROUP_CONCAT(${stocktakeUnknownScans.scannedByName} ORDER BY ${stocktakeUnknownScans.createdAt} DESC SEPARATOR 0x1f), 0x1f, 1)`,
    })
    .from(stocktakeUnknownScans)
    .where(
      and(
        eq(stocktakeUnknownScans.sessionId, sessionId),
        eq(stocktakeUnknownScans.status, "PENDING"),
      ),
    )
    .groupBy(stocktakeUnknownScans.barcode)
    .orderBy(sql`MAX(${stocktakeUnknownScans.createdAt}) DESC`);

  if (!rows.length) return [];

  const barcodes = rows.map((r) => r.barcode);
  const resolved = await withTx((tx) => resolveBarcodesToVariants(tx, barcodes));
  const variantIds = Array.from(new Set(Array.from(resolved.values()).map((v) => v.variantId)));
  const inScope = new Set<number>();
  if (variantIds.length) {
    const scopeRows = await db
      .select({ variantId: stocktakeItems.variantId })
      .from(stocktakeItems)
      .where(
        and(
          eq(stocktakeItems.sessionId, sessionId),
          inArray(stocktakeItems.variantId, variantIds),
        ),
      );
    for (const r of scopeRows) inScope.add(Number(r.variantId));
  }

  return rows.map((r) => {
    const hit = resolved.get(barcodeComparisonKey(r.barcode));
    const already = hit ? inScope.has(hit.variantId) : false;
    const resolvable = !!hit && !hit.isService && !hit.isBundle && !(session.sessionType === "OPENING" && hit.isConsignment) && !already;
    return {
      barcode: r.barcode,
      occurrences: Number(r.occurrences),
      lastScannedBy: r.lastScannedBy ?? "",
      lastAt: r.lastAt,
      resolvable,
      resolvedName: hit ? hit.productName : null,
      alreadyInScope: already,
    };
  });
}

export type ResolveUnknownScanResult = {
  resolvedRows: number;
  action: "ADD_TO_SCOPE" | "DISMISS";
  addedVariantId: number | null;
  alreadyInScope: boolean;
  reopenedToCounting?: boolean;
};

export type AddItemToStocktakeScopeResult = {
  addedVariantId: number | null;
  alreadyInScope: boolean;
  reopenedToCounting: boolean;
};

async function appendVariantToStocktakeScopeTx(
  tx: Tx,
  session: { id: number; branchId: number; status: string; sessionType: string },
  hit: {
    variantId: number;
    productName: string;
    isService: boolean;
    isBundle: boolean;
    isConsignment: boolean;
    costPrice: string;
  },
): Promise<AddItemToStocktakeScopeResult> {
  if (session.status !== "COUNTING" && session.status !== "REVIEW") {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: appErrorMessage({
        what: "تعذر اضافة الصنف لنطاق الجرد",
        why: `حالة الجلسة الحالية (${session.status}) معتمدة او ملغاة ولا تقبل تعديل النطاق`,
        doThis: "انشئ جلسة جرد دورية جديدة لجرد هذا الصنف",
      }),
    });
  }
  if (hit.isService || hit.isBundle) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `لا يجرد هذا النوع: «${hit.productName}» (خدمي او بكج) — لا يضاف لنطاق الجرد.`,
    });
  }
  if (session.sessionType === "OPENING" && hit.isConsignment) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "لا تضاف بضاعة الامانة الى الجرد الافتتاحي",
        why: `الصنف «${hit.productName}» بضاعة امانة مملوكة للمودع ولا يثبت رصيدها بجرد افتتاحي`,
        doThis: "استعمل سند ايداع امانة لتسجيل بضاعة المودع او تجاهل هذا الباركود في الجلسة الافتتاحية",
      }),
    });
  }

  const [existing] = await tx
    .select({ id: stocktakeItems.id })
    .from(stocktakeItems)
    .where(
      and(
        eq(stocktakeItems.sessionId, session.id),
        eq(stocktakeItems.variantId, hit.variantId),
      ),
    )
    .limit(1);
  if (existing) {
    return {
      addedVariantId: null,
      alreadyInScope: true,
      reopenedToCounting: false,
    };
  }

  await assertNoActiveStocktakeOverlap(
    tx,
    Number(session.branchId),
    [hit.variantId],
    Number(session.id),
  );
  const [assignment] = await tx
    .select({ id: stocktakeAssignments.id })
    .from(stocktakeAssignments)
    .where(
      and(
        eq(stocktakeAssignments.sessionId, session.id),
        ne(stocktakeAssignments.status, "REMOVED"),
      ),
    )
    .limit(1);
  if (!assignment) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "لا تكليف في الجلسة." });
  }
  const [stock] = await tx
    .select({ quantity: branchStock.quantity, openedAt: branchStock.openedAt })
    .from(branchStock)
    .where(
      and(
        eq(branchStock.variantId, hit.variantId),
        eq(branchStock.branchId, session.branchId),
      ),
    )
    .for("update")
    .limit(1);
  if (session.sessionType === "OPENING") {
    if (stock?.openedAt != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يضاف صنف مفتتح مسبقا الى الجرد الافتتاحي",
          why: `الصنف «${hit.productName}» سبق افتتاح رصيده في هذا الفرع`,
          doThis: "اجرد الصنف ضمن جلسة جرد دوري بدلا من الجرد الافتتاحي",
        }),
      });
    }
    const purchasedSet = await loadOpeningPurchaseLinkedVariantIds(
      tx,
      Number(session.branchId),
      [hit.variantId],
    );
    if (purchasedSet.has(hit.variantId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "لا يضاف صنف مرتبط بالمشتريات الى الجرد الافتتاحي",
          why: `الصنف «${hit.productName}» مرتبط بقائمة مشتريات غير ملغاة في هذا الفرع`,
          doThis: "ثبت كمية الصنف من فاتورة الشراء او اجرده ضمن جرد دوري",
        }),
      });
    }
  }
  await tx
    .insert(stocktakeItems)
    .values({
      sessionId: session.id,
      assignmentId: Number(assignment.id),
      variantId: hit.variantId,
      branchId: session.branchId,
      expectedQty: stock?.quantity ?? 0,
      unitCost: toDbMoney(hit.costPrice),
    })
    .onDuplicateKeyUpdate({ set: { sessionId: sql`${stocktakeItems.sessionId}` } });

  let reopenedToCounting = false;
  if (session.status === "REVIEW") {
    await tx
      .update(stocktakeAssignments)
      .set({ status: "ACTIVE", submittedAt: null })
      .where(
        and(
          eq(stocktakeAssignments.sessionId, session.id),
          eq(stocktakeAssignments.status, "SUBMITTED"),
        ),
      );
    await tx
      .update(stocktakeSessions)
      .set({
        status: "COUNTING",
        submittedAt: null,
        firstSignBy: null,
        firstSignAt: null,
      })
      .where(eq(stocktakeSessions.id, session.id));
    reopenedToCounting = true;
  }

  return {
    addedVariantId: hit.variantId,
    alreadyInScope: false,
    reopenedToCounting,
  };
}

/**
 * حسم باركود مجهول: يعالج كل صفوفه المعلقة في الجلسة دفعة واحدة.
 * ADD_TO_SCOPE متاح اثناء COUNTING او REVIEW قبل الاعتماد النهائي (وعند الاضافة في REVIEW يعيد فتح العد للصنف المضاف).
 */
export async function resolveUnknownScan(
  input: {
    sessionId: number;
    barcode: string;
    action: "ADD_TO_SCOPE" | "DISMISS";
    note?: string;
  },
  actor: StkActor,
  opts: { restrictBranchId: number | null } = { restrictBranchId: null },
): Promise<ResolveUnknownScanResult> {
  const barcode = canonicalizeBarcodeInput(input.barcode);
  if (!barcode) throw new TRPCError({ code: "BAD_REQUEST", message: "باركود غير صالح." });
  const barcodeCandidates = barcodeIdentityCandidates(barcode);

  return withStocktakeScopeTx(input.sessionId, async (tx) => {
    const session = await loadSessionForManager(tx, input.sessionId, opts.restrictBranchId);
    if (
      (session.status === "APPROVED" || session.status === "CANCELLED") &&
      input.action !== "DISMISS"
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "تعذر إضافة الباركود لنطاق الجرد",
          why: `جلسة الجرد بحالة (${session.status}) ومقفلة نهائيا`,
          doThis: "يمكنك استبعاد المسح المجهول فقط بعد إغلاق الجلسة، أو فتح جلسة جرد جارية للإضافة",
        }),
      });
    }

    const pending = await tx
      .select({ id: stocktakeUnknownScans.id })
      .from(stocktakeUnknownScans)
      .where(
        and(
          eq(stocktakeUnknownScans.sessionId, session.id),
          or(
            inArray(stocktakeUnknownScans.barcode, barcodeCandidates),
            normalizedMatchAny(stocktakeUnknownScans.barcode, barcodeCandidates)!,
          ),
          eq(stocktakeUnknownScans.status, "PENDING"),
        ),
      )
      .for("update");
    if (!pending.length) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "لا يوجد مسح معلق بهذا الباركود — ربما عولج للتو. حدث القائمة.",
      });
    }
    const pendingIds = pending.map((p) => Number(p.id));

    let addedVariantId: number | null = null;
    let alreadyInScope = false;
    let resolvedVariantId: number | null = null;
    let reopenedToCounting = false;

    if (input.action === "ADD_TO_SCOPE") {
      const resolved = await resolveBarcodesToVariants(tx, [barcode]);
      const hit = resolved.get(barcodeComparisonKey(barcode));
      if (!hit) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "الباركود لا يُحلّ إلى صنفٍ مسجّل — سجّله في الكتالوج أولاً، أو تجاهله.",
        });
      }
      resolvedVariantId = hit.variantId;
      const appended = await appendVariantToStocktakeScopeTx(tx, session, hit);
      addedVariantId = appended.addedVariantId;
      alreadyInScope = appended.alreadyInScope;
      reopenedToCounting = appended.reopenedToCounting;
    }

    const newStatus = input.action === "ADD_TO_SCOPE" ? "RESOLVED" : "DISMISSED";
    await tx
      .update(stocktakeUnknownScans)
      .set({
        status: newStatus,
        resolvedBy: actor.userId,
        resolvedAt: new Date(),
        resolvedVariantId,
        resolutionNote: input.note?.trim() || null,
      })
      .where(inArray(stocktakeUnknownScans.id, pendingIds));

    return {
      resolvedRows: pendingIds.length,
      action: input.action,
      addedVariantId,
      alreadyInScope,
      reopenedToCounting,
    };
  });
}

/**
 * الحاق صنف مكتشف يدويا بنطاق الجلسة اثناء العد او المراجعة قبل الاعتماد النهائي.
 */
export async function addItemToStocktakeScope(
  input: { sessionId: number; variantId: number; note?: string },
  _actor: StkActor,
  opts: { restrictBranchId?: number | null } = {},
): Promise<AddItemToStocktakeScopeResult> {
  return withStocktakeScopeTx(input.sessionId, async (tx) => {
    const session = await loadSessionForManager(
      tx,
      input.sessionId,
      opts.restrictBranchId ?? null,
    );
    const [variantRow] = await tx
      .select({
        variantId: productVariants.id,
        productName: products.name,
        isService: products.isService,
        isBundle: products.isBundle,
        isConsignment: products.isConsignment,
        costPrice: productVariants.costPrice,
      })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(eq(productVariants.id, input.variantId))
      .limit(1);
    if (!variantRow) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذر اضافة الصنف لنطاق الجرد",
          why: `الصنف رقم ${input.variantId} غير موجود في الكتالوج`,
          doThis: "ابحث عن الصنف مجددا من منتقي الاصناف واختر صنفا مسجلا",
        }),
      });
    }
    return appendVariantToStocktakeScopeTx(tx, session, {
      variantId: Number(variantRow.variantId),
      productName: variantRow.productName,
      isService: !!variantRow.isService,
      isBundle: !!variantRow.isBundle,
      isConsignment: !!variantRow.isConsignment,
      costPrice: String(variantRow.costPrice ?? "0"),
    });
  });
}
