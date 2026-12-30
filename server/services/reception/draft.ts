// ش٢ — دورة حياة مسوّدة طلب المحطة (م١: تعديلٌ حرّ قبل التثبيت بصفر أثرٍ ماليّ).
// docs/reception-cashier-system-design-2026-08-05.md §٥.١-٥.٢ + §٦ + §٨.٢.
//
// الثوابت الحاكمة هنا:
//  I1  — لا كتابة في invoices/accountingEntries/inventoryMovements إطلاقاً من هذا الملف.
//  I9  — `version` تفاؤليّ: تعديلان متوازيان لا يطمس أحدهما الآخر (الثاني CONFLICT).
//  I3  — هيكل حارس moneyLocked جاهز (يُفعَّل مالياً في ش٤): مسوّدةٌ مموّلة لا يُحذف بندها
//        ولا يُخفَض إجماليها دون المقبوض، وإلغاؤها مديريّ.
//  I22 — التدقيق يحمل قبل/بعد ولا يحمل designImages/printSpec أبداً.
//  ق٤  — الفارغة تنقضي بعد ٢٤ ساعة (تتجدّد بكل نشاط)؛ المموّلة لا تُطوى أبداً.
import type { WorkOrderChannel } from "@shared/receptionChannel";
import { stripRecipeSelectionMeta, type RecipeLineSelection } from "@shared/recipeVariantSelection";
import type { DraftMaterialInput } from "@shared/workOrderInvoiceContract";
import type {CheckoutChargesInput} from "../../../shared/checkoutCharges";
import {normalizeCheckoutChargesIntent} from "../checkoutCharges";
import { appErrorMessage } from "@shared/errors";
import { isMaterialStockUsage, isSellableStockUsage } from "@shared/stockUsage";
import { TRPCError } from "@trpc/server";
import Decimal from "decimal.js";
import { and, asc, desc, eq, inArray, like, lt, or, sql, type SQL } from "drizzle-orm";
import {
  accountingEntries,
  auditLogs,
  customers,
  journalEntries,
  journalLines,
  orderPayments,
  productVariants,
  products,
  receipts,
  receptionDraftLines,
  receptionDrafts,
  users,
} from "../../../drizzle/schema";
import { assertPeriodOpen } from "../periodLockService";
import { PRINT_SERVICE_TYPE } from "../printSaleService";
import { getDb, type Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { paginateKeyset } from "../../lib/paginateKeyset";
import { escLike } from "../../lib/sqlLike";
import { money, round2, toDateStr, toDbMoney } from "../money";
import { type Actor, withTx } from "../tx";
import { isBackgroundOperationActive, runBackgroundJob } from "../../lib/backgroundJobRunner";
import { heldNetOfDraft } from "../deposits";
import { checkIdempotency, findIdempotentRefId, idempotencyHash, withIdempotency } from "../idempotency";
import { nextCounterValue, nextTransactionTrackingNumber } from "../numbering";
import { logAuditTx, type AuditMetadata } from "../auditService";

export interface DraftLineInput {
  lineKind: "GOODS" | "PRINT" | "CUSTOM";
  sortOrder?: number;
  variantId?: number | null;
  productUnitId?: number | null;
  quantity: string;
  unitPrice: string;
  discountAmount?: string | null;
  promotionId?: number | null;
  promotionDiscount?: string | null;
  title?: string | null;
  customizationText?: string | null;
  designImages?: string | null; // JSON [{url,caption,sortOrder}] — لا يُنتقى في القوائم (I22)
  printSpec?: string | null; // JSON بنية CustomizationData عدا الصور
  recipeSelections?: RecipeLineSelection[] | null;
  materials?: DraftMaterialInput[] | null;
  materialsJson?: DraftMaterialInput[] | null;
  dueDate?: string | null;
  assignedTo?: number | null;
  priceOverride?: boolean;
  lineRequestId?: string | null;
}

export interface DraftOrderDeliveryInput {
  partyId?: number | null;
  partyName?: string | null;
  fee: string;
  feeCollection: "COUNTER" | "COURIER" | "SHOP";
  recipientPhone?: string | null;
  recipientName?: string | null;
  address?: string | null;
  governorate?: string | null;
  externalTrackingRef?: string | null;
}

const DRAFT_META_PREFIX = "{\"__draftMeta\":1,";

export function encodeDraftNotes(
  notes: string | null | undefined,
  orderDelivery: DraftOrderDeliveryInput | null | undefined,
): string | null {
  if (!orderDelivery) return notes ?? null;
  return JSON.stringify({
    __draftMeta: 1,
    notes: notes ?? null,
    orderDelivery: {
      partyId: Number(orderDelivery.partyId),
      partyName: orderDelivery.partyName ?? null,
      fee: toDbMoney(round2(money(orderDelivery.fee || "0"))),
      feeCollection: orderDelivery.feeCollection,
      recipientPhone: orderDelivery.recipientPhone ?? null,
      recipientName: orderDelivery.recipientName ?? null,
      address: orderDelivery.address ?? null,
      governorate: orderDelivery.governorate ?? null,
      externalTrackingRef: orderDelivery.externalTrackingRef ?? null,
    },
  });
}

export function decodeDraftNotes(rawNotes: string | null | undefined): {
  notes: string | null;
  orderDelivery: Required<DraftOrderDeliveryInput> | null;
} {
  if (!rawNotes || !rawNotes.startsWith(DRAFT_META_PREFIX)) {
    return { notes: rawNotes ?? null, orderDelivery: null };
  }
  try {
    const parsed = JSON.parse(rawNotes) as {
      __draftMeta?: number;
      notes?: string | null;
      orderDelivery?: Required<DraftOrderDeliveryInput> | null;
    };
    if (parsed?.__draftMeta === 1) {
      return {
        notes: parsed.notes ?? null,
        orderDelivery: parsed.orderDelivery ?? null,
      };
    }
  } catch {
    // treat malformed notes as plain text
  }
  return { notes: rawNotes, orderDelivery: null };
}

export interface DraftHeaderInput {
  checkoutCharges?:Pick<CheckoutChargesInput,"serviceCharges"|"approvedChargeAllocations">|null;
  orderDelivery?: DraftOrderDeliveryInput | null;
  customerId?: number | null;
  contactName?: string | null;
  contactPhone?: string | null;
  priceTier?: "RETAIL" | "WHOLESALE" | "GOVERNMENT" | null;
  /** قناة وصول الطلب — من القاموس الحاكم `@shared/receptionChannel` لا نصّاً حرّاً. */
  channel?: WorkOrderChannel | null;
  /** معرّف العميل على القناة (رقم واتساب/اسم حساب) — يُنقَل إلى أمر الشغل عند التثبيت. */
  channelHandle?: string | null;
  /** المحادثة التي وُلد منها الطلب — يُربَط بها أمرُ الشغل **داخل معاملة التثبيت**. */
  conversationId?: number | null;
  notes?: string | null;
  dueDate?: string | null;
}

const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // ق٤ — مُعتمَد افتراضياً

/** ترقيم ذرّي عبر عدّاد المعاملة الموحّد لمنع سباقات التزامن وتوريث الرقم لكافة المستندات المتفرّعة (R1). */
async function nextDraftNumber(tx: Tx, _branchId?: number): Promise<string> {
  return await nextTransactionTrackingNumber(tx);
}

/** إعادة الحساب الخادمية — الإجماليات المخزَّنة ذاكرةُ عرضٍ لا مصدرُ قرار (§٥.١). */
function computeTotals(lines: DraftLineInput[]) {
  let subtotal = money("0");
  let discountTotal = money("0");
  for (const line of lines) {
    const qty = money(line.quantity);
    const gross = round2(money(line.unitPrice).times(qty));
    const disc = round2(money(line.discountAmount ?? "0"));
    subtotal = subtotal.plus(gross);
    discountTotal = discountTotal.plus(disc);
  }
  subtotal = round2(subtotal);
  discountTotal = round2(discountTotal);
  return { subtotal, discountTotal, total: round2(subtotal.minus(discountTotal)) };
}

function normalizeDraftMaterials(
  raw: readonly DraftMaterialInput[] | null | undefined,
): DraftMaterialInput[] | null {
  if (!raw || raw.length === 0) return null;
  const out: DraftMaterialInput[] = [];
  for (const item of raw) {
    const variantId = Number(item.variantId);
    if (!Number.isInteger(variantId) || variantId <= 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حفظ خامات بند الاستقبال",
          why: `معرّف الخامة (${String(item.variantId)}) غير صالح`,
          doThis: "اختر خامة صالحة من القائمة ثم أعد الحفظ",
        }),
      });
    }
    let qtyD: Decimal;
    try {
      qtyD = new Decimal(String(item.baseQuantity)).toDecimalPlaces(
        4,
        Decimal.ROUND_HALF_UP,
      );
    } catch {
      qtyD = new Decimal(0);
    }
    if (!qtyD.isFinite() || qtyD.lte(0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حفظ خامات بند الاستقبال",
          why: `كمية الخامة #${variantId} يجب أن تكون أكبر من صفر`,
          doThis: "أدخل كمية موجبة للخامة المستهلكة أو احذف السطر",
        }),
      });
    }
    out.push({
      variantId,
      ...(item.productUnitId != null ? { productUnitId: Number(item.productUnitId) } : {}),
      baseQuantity: qtyD.toNumber(),
      ...(item.quantity != null ? { quantity: item.quantity } : {}),
      ...(item.labelSnapshot ? { labelSnapshot: item.labelSnapshot } : {}),
      ...(item.unitNameSnapshot ? { unitNameSnapshot: item.unitNameSnapshot } : {}),
      ...(item.source ? { source: item.source } : {}),
    });
  }
  return out.length > 0 ? out : null;
}

function lineRowValues(draftId: number, line: DraftLineInput, index: number) {
  const qty = money(line.quantity);
  const gross = round2(money(line.unitPrice).times(qty));
  const disc = round2(money(line.discountAmount ?? "0"));
  const rawPromoDisc =
    line.lineKind === "GOODS" &&
    line.promotionId != null &&
    Number(line.promotionId) > 0 &&
    line.promotionDiscount != null
      ? round2(money(line.promotionDiscount))
      : money("0");
  const cappedPromoDisc = rawPromoDisc.gt(disc)
    ? disc
    : rawPromoDisc.lt(0)
      ? money("0")
      : rawPromoDisc;
  const resolvedPromoId =
    line.lineKind === "GOODS" &&
    line.promotionId != null &&
    Number(line.promotionId) > 0 &&
    cappedPromoDisc.gt(0)
      ? Number(line.promotionId)
      : null;
  const normalizedMaterials = normalizeDraftMaterials(
    line.materials ?? line.materialsJson,
  );
  return {
    draftId,
    lineKind: line.lineKind,
    sortOrder: line.sortOrder ?? index,
    variantId: line.variantId ?? null,
    productUnitId: line.productUnitId ?? null,
    quantity: qty.toFixed(3),
    unitPrice: toDbMoney(round2(money(line.unitPrice))),
    discountAmount: toDbMoney(disc),
    lineTotal: toDbMoney(round2(gross.minus(disc))),
    title: line.title?.trim() || null,
    customizationText: line.customizationText ?? null,
    designImages: line.designImages ?? null,
    printSpec:
      line.printSpec ??
      (line.recipeSelections?.length
        ? JSON.stringify({ recipeSelections: stripRecipeSelectionMeta(line.recipeSelections) })
        : null),
    materialsJson: normalizedMaterials,
    dueDate: line.dueDate ? new Date(line.dueDate) : null,
    assignedTo: line.assignedTo ?? null,
    priceOverride: !!line.priceOverride,
    promotionId: resolvedPromoId,
    promotionDiscount: resolvedPromoId != null ? toDbMoney(cappedPromoDisc) : null,
    lineRequestId: line.lineRequestId ?? null,
  };
}

/** ملخّص تدقيقٍ آمن (I22): عناوين ومبالغ فقط — لا صور ولا مواصفات. */
function auditLineSummary(lines: Array<{ title: string | null; unitPrice: string; quantity: string; lineTotal: string }>) {
  return lines.map((l) => ({ title: l.title, unitPrice: l.unitPrice, quantity: l.quantity, lineTotal: l.lineTotal }));
}

export async function assertReceptionLinesEligibleTx(
  tx: Tx,
  lines: ReadonlyArray<{
    lineKind: "GOODS" | "PRINT" | "CUSTOM";
    variantId?: number | null;
    materials?: readonly DraftMaterialInput[] | null;
    materialsJson?: readonly DraftMaterialInput[] | null;
  }>,
): Promise<void> {
  const explicitMaterialIds = lines.flatMap((l) =>
    (l.materials ?? l.materialsJson ?? []).map((m) => Number(m.variantId)),
  );
  const variantIds = Array.from(
    new Set(
      [
        ...lines.map((l) => (l.variantId != null ? Number(l.variantId) : 0)),
        ...explicitMaterialIds,
      ].filter((n) => n > 0),
    ),
  ).sort((a, b) => a - b);
  if (!variantIds.length) return;
  const rows = await tx
    .select({
      variantId: productVariants.id,
      variantActive: productVariants.isActive,
      productName: products.name,
      productActive: products.isActive,
      isService: products.isService,
      isBundle: products.isBundle,
      isConsignment: products.isConsignment,
      productType: products.productType,
      showInPrintPos: products.showInPrintPos,
      showInReception: products.showInReception,
      stockUsage: products.stockUsage,
    })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(inArray(productVariants.id, variantIds))
    .orderBy(asc(products.id), asc(productVariants.id))
    .for("update");
  const byVariant = new Map(rows.map((r) => [Number(r.variantId), r]));
  for (const line of lines) {
    if (line.variantId == null) continue;
    const r = byVariant.get(Number(line.variantId));
    if (!r) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر تثبيت بنود الاستقبال",
          why: `الصنف #${line.variantId} غير موجود`,
          doThis: "حدّث شاشة الاستقبال واختر الصنف مجدداً",
        }),
      });
    }
    if (!r.productActive || !r.variantActive || r.productType === "DIGITAL_CARD") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: `تعذّر إضافة «${r.productName}» في الاستقبال`,
          why: "الصنف أو متغيّره معطّل أو غير مدعوم في شاشة الاستقبال",
          doThis: "أزل الصنف غير النشط من السلة ثم أعد المحاولة",
        }),
      });
    }
    if (line.lineKind === "GOODS") {
      if (!r.isService && !isSellableStockUsage(r.stockUsage)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر بيع «${r.productName}» كبضاعة في الاستقبال`,
            why: "تصنيف استخدام الصنف (مادة خام أو مستلزم تشغيل) يمنع بيعه المباشر",
            doThis: "أزل الصنف من سلة الاستقبال أو حدّث تصنيف استخدامه",
          }),
        });
      }
    } else if (line.lineKind === "PRINT") {
      const printAllowed = r.stockUsage == null || r.productType === PRINT_SERVICE_TYPE || r.showInPrintPos === true || r.showInReception === true;
      if (r.isBundle || !printAllowed || (!r.isService && !isSellableStockUsage(r.stockUsage))) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر تمرير «${r.productName}» كبند طباعة فورية`,
            why: "الصنف غير مفعّل لقناة الطباعة/الاستقبال أو غير مؤهّل للبيع المخزني",
            doThis: "اختر خدمة طباعة مفعّلة للاستقبال أو صنفاً مؤهّلاً للبيع",
          }),
        });
      }
    } else if (line.lineKind === "CUSTOM" && !r.isService) {
      if (r.isBundle || r.isConsignment || !isMaterialStockUsage(r.stockUsage)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر ربط «${r.productName}» كمادة لأمر الشغل`,
            why: "مادة أمر الشغل يجب أن تكون صنفاً مخزنياً مملوكاً مخصّصاً للإنتاج (خام أو مزدوج الاستخدام)",
            doThis: "اختر مادة خاماً أو صنفاً مزدوج الاستخدام لبند التخصيص",
          }),
        });
      }
    }
  }
  for (const line of lines) {
    const rawMats = line.materials ?? line.materialsJson ?? [];
    for (const mat of rawMats) {
      const matVid = Number(mat.variantId);
      if (!(matVid > 0)) continue;
      const mr = byVariant.get(matVid);
      if (!mr) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر تثبيت خامات الاستقبال",
            why: `الخامة #${matVid} غير موجودة`,
            doThis: "حدّث قائمة الخامات واختر خامة صالحة مجدّداً",
          }),
        });
      }
      if (!mr.productActive || !mr.variantActive) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر ربط الخامة «${mr.productName}»`,
            why: "الصنف أو متغيّره معطّل",
            doThis: "فعّل الخامة أو اختر خامة بديلة نشطة",
          }),
        });
      }
      if (mr.isService || mr.isBundle || mr.isConsignment || !isMaterialStockUsage(mr.stockUsage)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: appErrorMessage({
            what: `تعذّر ربط «${mr.productName}» كخامة مستهلكة`,
            why: "الخامة المستهلكة يجب أن تكون صنفاً مخزنياً مملوكاً مخصّصاً للإنتاج (خام أو مزدوج الاستخدام)",
            doThis: "اختر مادة خاماً أو صنفاً مزدوج الاستخدام",
          }),
        });
      }
    }
  }
}

export async function promoteDraft(
  input: { branchId: number; shiftId?: number | null; clientRequestId?: string; header: DraftHeaderInput; lines: DraftLineInput[] },
  actor: Actor & { role?: string },
  auditMetadata: AuditMetadata = {},
) {
  return withTx(async (tx) => {
    const idempotent = await withIdempotency(tx, {
      operation: "reception.promoteDraft",
      clientRequestId: input.clientRequestId,
      payload: { branchId: input.branchId, shiftId: input.shiftId ?? null, header: input.header, lines: input.lines },
    }, async () => {
      await assertReceptionLinesEligibleTx(tx, input.lines);
      const draftNumber = await nextDraftNumber(tx, input.branchId);
      const totals = computeTotals(input.lines);
      const res = await tx.insert(receptionDrafts).values({
        draftNumber, branchId: input.branchId, createdByShiftId: input.shiftId ?? null, commitRequestId: crypto.randomUUID(),
        customerId: input.header.customerId ?? null, contactName: input.header.contactName?.trim() || null,
        contactPhone: input.header.contactPhone?.trim() || null, priceTier: input.header.priceTier ?? "RETAIL",
        channel: input.header.channel ?? null, channelHandle: input.header.channelHandle?.trim() || null,
        conversationId: input.header.conversationId ?? null, notes: encodeDraftNotes(input.header.notes, input.header.orderDelivery),
        checkoutCharges:normalizeCheckoutChargesIntent(input.header.checkoutCharges),
        dueDate: input.header.dueDate ? new Date(input.header.dueDate) : null,
        subtotal: toDbMoney(totals.subtotal), discountTotal: toDbMoney(totals.discountTotal),
        total: toDbMoney(totals.total), expiresAt: new Date(Date.now() + DRAFT_TTL_MS), createdBy: actor.userId,
      });
      const draftId = extractInsertId(res);
      for (let i = 0; i < input.lines.length; i += 1) await tx.insert(receptionDraftLines).values(lineRowValues(draftId, input.lines[i], i));
      await logAuditTx(tx, { ...auditMetadata, userId: actor.userId, branchId: input.branchId }, {
        action: "reception.draftPromote",
        entityType: "receptionDraft",
        entityId: draftId,
        newValue: { draftNumber, lines: input.lines.length, total: totals.total.toFixed(2) },
      });
      return { refId: draftId, result: { draftId, draftNumber, version: 0, total: totals.total.toFixed(2) } };
    });
    if (idempotent.result) return { ...idempotent.result, idempotentReplay: false };
    const replay = (await tx.select({ draftNumber: receptionDrafts.draftNumber, branchId: receptionDrafts.branchId, version: receptionDrafts.version, total: receptionDrafts.total })
      .from(receptionDrafts).where(eq(receptionDrafts.id, idempotent.refId)).limit(1))[0];
    if (!replay) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذّر استعادة المسوّدة المحفوظة" });
    assertDraftBranch(replay, actor);
    return { draftId: idempotent.refId, draftNumber: replay.draftNumber, version: Number(replay.version), total: String(replay.total), idempotentReplay: true };
  });
}

/** يحسم محاولة ترقية فقد العميل ردّها من مفتاحها فقط، بلا إعادة بناء حمولة قد تغيّرت بعد hydration. */
export async function resolvePromotedDraft(
  input: { branchId: number; shiftId?: number | null; clientRequestId: string; header: DraftHeaderInput; lines: DraftLineInput[] },
  actor: Actor & { role?: string },
) {
  return withTx(async (tx) => {
    const draftId = await findIdempotentRefId(tx, "reception.promoteDraft", input.clientRequestId);
    if (draftId == null) return null;
    const hash = idempotencyHash({ branchId: input.branchId, shiftId: input.shiftId ?? null, header: input.header, lines: input.lines });
    let payloadMatches = true;
    try { await checkIdempotency(tx, "reception.promoteDraft", input.clientRequestId, hash); }
    catch (error) { if ((error as { code?: string })?.code !== "CONFLICT") throw error; payloadMatches = false; }
    const row = (await tx.select({ draftNumber: receptionDrafts.draftNumber, branchId: receptionDrafts.branchId, version: receptionDrafts.version, total: receptionDrafts.total })
      .from(receptionDrafts).where(eq(receptionDrafts.id, draftId)).limit(1))[0];
    if (!row) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذّر استعادة المسوّدة المحفوظة" });
    if (Number(row.branchId) !== input.branchId) throw new TRPCError({ code: "NOT_FOUND", message: appErrorMessage({
      what: "تعذّر حسم محاولة حفظ الطلب",
      why: "المحاولة المحفوظة تخص فرعاً آخر",
      doThis: "ارجع إلى الفرع الأصلي لإكمال الطلب أو ابدأ طلباً جديداً في هذا الفرع",
    }) });
    assertDraftBranch(row, actor);
    return { draftId, draftNumber: row.draftNumber, version: Number(row.version), total: String(row.total), idempotentReplay: true as const, payloadMatches };
  });
}

/** مزامنة **بالجملة** (§٦): المصفوفة كاملةً تستبدل الأسطر — لا سطراً-سطراً (يهدم مسح الباركود السريع). */
export async function syncDraft(
  input: { draftId: number; version: number; header: DraftHeaderInput; lines: DraftLineInput[] },
  actor: Actor & { role?: string },
) {
  return withTx(async (tx) => {
    const row = (
      await tx.select().from(receptionDrafts).where(eq(receptionDrafts.id, input.draftId)).for("update").limit(1)
    )[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "المسوّدة غير موجودة" });
    assertDraftBranch(row, actor);
    if (row.status !== "OPEN") {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: draftClosedMessage(row.status) });
    }
    if (Number(row.version) !== input.version) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "حدّث المسوّدةَ زميلٌ آخر للتوّ — أُعيد تحميلها، راجعها ثم تابع",
      });
    }
    await assertReceptionLinesEligibleTx(tx, input.lines);
    const totals = computeTotals(input.lines);
    // I3 / R2 (PR #5): مسوّدة مموّلة يُسمح بتعديل وحذف بنودها ما بقي الإجمالي الجديد >= صافي المقبوض
    // (heldNet)؛ ويُمنع الهبوط دون المقبوض إلا بعد ردّ الفارق.
    if (row.moneyLocked) {
      const heldNet = await heldNetOfDraft(tx, input.draftId);
      if (totals.total.lt(heldNet)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `الإجمالي الجديد (${totals.total.toFixed(2)}) أقل من المقبوض سلفاً (${heldNet.toFixed(2)}) — ردّ الفارق أولاً (ردّ عربون)`,
        });
      }
      if (heldNet.gt(0)) {
        const currentCustomer = row.customerId != null ? Number(row.customerId) : null;
        const nextCustomer = input.header.customerId ?? null;
        if (nextCustomer !== currentCustomer) {
          const canReassignFunded =
            actor.role === "manager" ||
            actor.role === "admin" ||
            actor.isOwner === true;
          if (!canReassignFunded) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "الطلب عليه مبلغٌ مقبوض باسم طرفه الحاليّ — تغيير العميل يتطلّب صلاحية مدير/مالك أو ردّ العربون أولاً",
            });
          }
          // نقل ربط سندات العربون المحتجز والقيود المرتبطة بها إلى العميل الجديد ذرياً
          const draftPayRows = await tx
            .select({ receiptId: orderPayments.receiptId })
            .from(orderPayments)
            .where(eq(orderPayments.draftId, input.draftId));
          const heldReceiptIds = Array.from(
            new Set(
              draftPayRows
                .map((p) => Number(p.receiptId))
                .filter((id) => Number.isSafeInteger(id) && id > 0),
            ),
          );
          if (heldReceiptIds.length > 0) {
            await tx
              .update(orderPayments)
              .set({ customerId: nextCustomer })
              .where(eq(orderPayments.draftId, input.draftId));
            await tx
              .update(receipts)
              .set({
                partyType: nextCustomer != null ? "CUSTOMER" : "OTHER",
                partyId: nextCustomer,
              })
              .where(inArray(receipts.id, heldReceiptIds));
            const affectedEntries = await tx
              .select({ id: accountingEntries.id, entryDate: accountingEntries.entryDate })
              .from(accountingEntries)
              .where(inArray(accountingEntries.receiptId, heldReceiptIds));
            for (const ae of affectedEntries) {
              if (ae.entryDate) await assertPeriodOpen(tx, new Date(ae.entryDate));
            }
            await tx
              .update(accountingEntries)
              .set({ customerId: nextCustomer })
              .where(inArray(accountingEntries.receiptId, heldReceiptIds));
            if (affectedEntries.length > 0) {
              const affectedEntryIds = affectedEntries.map((ae) => Number(ae.id));
              const linkedJournals = await tx
                .select({ id: journalEntries.id })
                .from(journalEntries)
                .where(inArray(journalEntries.entryId, affectedEntryIds));
              if (linkedJournals.length > 0) {
                await tx
                  .update(journalLines)
                  .set({ customerId: nextCustomer })
                  .where(
                    and(
                      inArray(
                        journalLines.journalId,
                        linkedJournals.map((j) => Number(j.id)),
                      ),
                      eq(journalLines.role, "OTHER_LIABILITY"),
                    ),
                  );
              }
            }
          }
          await logAuditTx(
            tx,
            { userId: actor.userId, branchId: Number(row.branchId) },
            {
              action: "reception.fundedCustomerReassigned",
              entityType: "receptionDraft",
              entityId: String(input.draftId),
              oldValue: { customerId: currentCustomer },
              newValue: { customerId: nextCustomer, heldReceiptIds },
            },
          );
        }
      }
    }

    const before = await tx
      .select({
        title: receptionDraftLines.title,
        unitPrice: receptionDraftLines.unitPrice,
        quantity: receptionDraftLines.quantity,
        lineTotal: receptionDraftLines.lineTotal,
      })
      .from(receptionDraftLines)
      .where(eq(receptionDraftLines.draftId, input.draftId));

    // ش٦ (كاشف «خفض إجماليٍّ بعد قبض»): الخفض ضمن المسموح (فوق المحتجز) مشروعٌ لكنه إشارة
    // شذوذ تُسجَّل حدثَ تدقيقٍ داخل المعاملة — يقرؤه كاشف D12 (anomalyWatch) مجمَّعاً بالفاعل.
    if (row.moneyLocked && totals.total.lt(money(String(row.total)))) {
      await logAuditTx(
        tx,
        { userId: actor.userId, branchId: Number(row.branchId) },
        {
          action: "reception.fundedTotalReduced",
          entityType: "receptionDraft",
          entityId: String(input.draftId),
          oldValue: { total: String(row.total) },
          newValue: { total: totals.total.toFixed(2) },
        },
      );
    }

    await tx.delete(receptionDraftLines).where(eq(receptionDraftLines.draftId, input.draftId));
    if (input.lines.length > 0) {
      await tx.insert(receptionDraftLines).values(
        input.lines.map((line, i) => lineRowValues(input.draftId, line, i)),
      );
    }
    const nextVersion = Number(row.version) + 1;
    await tx
      .update(receptionDrafts)
      .set({
        version: nextVersion,
        customerId: input.header.customerId ?? null,
        contactName: input.header.contactName?.trim() || null,
        contactPhone: input.header.contactPhone?.trim() || null,
        priceTier: input.header.priceTier ?? row.priceTier,
        channel: input.header.channel ?? row.channel,
        channelHandle: input.header.channelHandle?.trim() || row.channelHandle,
        conversationId: input.header.conversationId ?? row.conversationId,
        notes: (() => {
          const prevDecoded = decodeDraftNotes(row.notes);
          const nextNotes = input.header.notes === undefined ? prevDecoded.notes : input.header.notes;
          const nextOrderDelivery = input.header.orderDelivery === undefined ? prevDecoded.orderDelivery : input.header.orderDelivery;
          return encodeDraftNotes(nextNotes, nextOrderDelivery);
        })(),
        checkoutCharges:input.header.checkoutCharges===undefined?row.checkoutCharges:normalizeCheckoutChargesIntent(input.header.checkoutCharges),
        dueDate: input.header.dueDate === undefined ? row.dueDate : input.header.dueDate ? new Date(input.header.dueDate) : null,
        subtotal: toDbMoney(totals.subtotal),
        discountTotal: toDbMoney(totals.discountTotal),
        total: toDbMoney(totals.total),
        // ق٤: النشاط يجدّد النافذة (المموّلة لا تُطوى أصلاً — الكنّاس يتجاوزها).
        expiresAt: new Date(Date.now() + DRAFT_TTL_MS),
        updatedBy: actor.userId,
      })
      .where(eq(receptionDrafts.id, input.draftId));

    return {
      version: nextVersion,
      totals: {
        subtotal: totals.subtotal.toFixed(2),
        discountTotal: totals.discountTotal.toFixed(2),
        total: totals.total.toFixed(2),
      },
      auditBefore: { total: String(row.total), lines: auditLineSummary(before as never) },
    };
  });
}

export async function getDraft(draftId: number, actor: Actor & { role?: string }) {
  const db = getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير مهيّأة" });
  const row = (await db.select().from(receptionDrafts).where(eq(receptionDrafts.id, draftId)).limit(1))[0];
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "المسوّدة غير موجودة" });
  assertDraftBranch(row, actor);
  const owner = (await db.select({ name: users.name }).from(users).where(eq(users.id, Number(row.createdBy))).limit(1))[0];
  const linkedCustomer = row.customerId != null
    ? (await db
        .select({ name: customers.name, phone: customers.phone, defaultPriceTier: customers.defaultPriceTier })
        .from(customers)
        .where(eq(customers.id, Number(row.customerId)))
        .limit(1))[0]
    : null;
  // get المفرد يحمل الصور والمواصفة (الاستئناف الوفيّ) — القوائم لا تنتقيها أبداً (I22).
  const lines = await db
    .select()
    .from(receptionDraftLines)
    .where(eq(receptionDraftLines.draftId, draftId))
    .orderBy(receptionDraftLines.sortOrder, receptionDraftLines.id);
  // ش٤: صافي المحتجز — تعتمده الشاشة («مقبوض سلفاً») وتقلّص به «المتوقّع الآن».
  const opRows = await db
    .select({
      kind: orderPayments.kind,
      amount: orderPayments.amount,
      method: orderPayments.method,
      status: orderPayments.status,
    })
    .from(orderPayments)
    .where(and(eq(orderPayments.draftId, draftId), inArray(orderPayments.kind, ["COLLECTION", "REFUND"])));
  let heldNet = money(0);
  for (const r of opRows) {
    heldNet = r.kind === "COLLECTION" ? heldNet.plus(money(r.amount)) : heldNet.minus(money(r.amount));
  }
  const heldHasNonCash =
    heldNet.gt(0) &&
    opRows.some(
      (r) => r.kind === "COLLECTION" && r.status === "HELD" && r.method !== "CASH",
    );
  const decodedNotes = decodeDraftNotes(row.notes);
  return {
    ...row,
    contactName: row.contactName?.trim() ? row.contactName : (linkedCustomer?.name ?? row.contactName),
    contactPhone: row.contactPhone?.trim() ? row.contactPhone : (linkedCustomer?.phone ?? row.contactPhone),
    priceTier: row.priceTier ?? linkedCustomer?.defaultPriceTier ?? null,
    notes: decodedNotes.notes,
    orderDelivery: decodedNotes.orderDelivery,
    ownerName: owner?.name ?? null,
    lines,
    heldTotal: toDbMoney(round2(heldNet)),
    heldHasNonCash,
  };
}

export async function listDrafts(
  input: {
    branchId: number;
    mine?: boolean;
    status?: "OPEN" | "COMMITTED" | "CANCELLED" | "EXPIRED";
    fundedOnly?: boolean;
    staleOnly?: boolean;
    q?: string;
    cursor?: number;
    limit?: number;
  },
  actor: Actor & { role?: string },
) {
  const db = getDb();
  if (!db) return { rows: [], hasMore: false, nextCursor: null as number | null };
  const baseConds: SQL[] = [eq(receptionDrafts.branchId, input.branchId)];
  if (input.mine) baseConds.push(eq(receptionDrafts.createdBy, actor.userId));
  baseConds.push(eq(receptionDrafts.status, input.status ?? "OPEN"));
  if (input.fundedOnly) {
    baseConds.push(eq(receptionDrafts.moneyLocked, true));
  }
  if (input.staleOnly) {
    baseConds.push(sql`${receptionDrafts.createdAt} < DATE_SUB(NOW(), INTERVAL 24 HOUR)`);
  }
  const q = input.q?.trim();
  if (q) {
    const qAscii = q.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
    const pat = `%${escLike(qAscii)}%`;
    const phoneDigits = qAscii.replace(/\D/g, "");
    const phonePat = phoneDigits.length >= 7 ? `%${phoneDigits.slice(-10)}%` : null;
    const cond = sql`(${receptionDrafts.draftNumber} LIKE ${pat} ESCAPE '!' OR ${receptionDrafts.contactName} LIKE ${pat} ESCAPE '!' OR ${receptionDrafts.contactPhone} LIKE ${pat} ESCAPE '!'${phonePat ? sql` OR ${receptionDrafts.contactPhone} LIKE ${phonePat} ESCAPE '!'` : sql``} OR ${customers.name} LIKE ${pat} ESCAPE '!' OR ${customers.searchNorm} LIKE ${pat} ESCAPE '!' OR ${customers.phone} LIKE ${pat} ESCAPE '!'${phonePat ? sql` OR ${customers.phone} LIKE ${phonePat} ESCAPE '!'` : sql``})`;
    baseConds.push(cond);
  }
  const linesCount = sql<number>`(SELECT COUNT(*) FROM receptionDraftLines l WHERE l.draftId = ${receptionDrafts.id})`;
  // ش٤: صافي المحتجز لكل مسوّدة (COLLECTION − REFUND) — تعرضه الرقاقة/الاستئناف. أسماء أعمدة
  // DB الحرفية (orderPayKind) لا أسماء TS — raw SQL (فخّ موثَّق).
  const heldTotal = sql<string>`CAST((SELECT COALESCE(SUM(CASE WHEN op.orderPayKind = 'COLLECTION' THEN op.amount WHEN op.orderPayKind = 'REFUND' THEN -op.amount ELSE 0 END), 0) FROM orderPayments op WHERE op.draftId = ${receptionDrafts.id}) AS CHAR)`;
  const page = await paginateKeyset({
    cursor: input.cursor,
    limit: input.limit,
    defaultLimit: 20,
    idCol: receptionDrafts.id,
    baseConds,
    runQuery: (where, fetchLimit, fetchOffset) =>
      db
        .select({
          id: receptionDrafts.id,
          draftNumber: receptionDrafts.draftNumber,
          status: receptionDrafts.status,
          version: receptionDrafts.version,
          moneyLocked: receptionDrafts.moneyLocked,
          customerId: receptionDrafts.customerId,
          contactName: sql<string | null>`COALESCE(NULLIF(TRIM(${receptionDrafts.contactName}), ''), ${customers.name})`,
          contactPhone: sql<string | null>`COALESCE(NULLIF(TRIM(${receptionDrafts.contactPhone}), ''), ${customers.phone})`,
          total: receptionDrafts.total,
          createdBy: receptionDrafts.createdBy,
          ownerName: users.name,
          createdAt: receptionDrafts.createdAt,
          updatedAt: receptionDrafts.updatedAt,
          linesCount,
          heldTotal,
        })
        .from(receptionDrafts)
        .leftJoin(users, eq(users.id, receptionDrafts.createdBy))
        .leftJoin(customers, eq(customers.id, receptionDrafts.customerId))
        .where(where)
        .orderBy(desc(receptionDrafts.id))
        .limit(fetchLimit)
        .offset(fetchOffset),
  });
  return { rows: page.rows, hasMore: page.hasMore, nextCursor: page.nextCursor };
}

export async function cancelDraft(
  input: { draftId: number; version: number; reason: string },
  actor: Actor & { role?: string; isOwner?: boolean },
) {
  return withTx(async (tx) => {
    const row = (
      await tx.select().from(receptionDrafts).where(eq(receptionDrafts.id, input.draftId)).for("update").limit(1)
    )[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "المسوّدة غير موجودة" });
    assertDraftBranch(row, actor);
    if (row.status !== "OPEN") {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: draftClosedMessage(row.status) });
    }
    if (Number(row.version) !== input.version) {
      throw new TRPCError({ code: "CONFLICT", message: "حدّث المسوّدةَ زميلٌ آخر — أعد فتحها قبل الإلغاء" });
    }
    // I3/§٩.٣ + R2: إلغاء مسوّدةٍ **مموّلة** مديريٌّ/مالك حصراً (المال في receipts — الردّ مساره ش٤).
    const elevated =
      actor.role === "admin" ||
      actor.role === "manager" ||
      actor.isOwner === true;
    if (row.moneyLocked && !elevated) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "المسوّدة عليها مبلغٌ مقبوض — إلغاؤها يتطلّب مديراً (ويُردّ المبلغ بمساره الموثَّق)",
      });
    }
    // ش٤ (I17): لا يُلغى طلبٌ وعليه مالٌ محتجز — يُدفن المال بلا وعاءٍ ولا مخرج. الردّ أولاً
    // (refundDeposit: OUT موثَّق مربوط بإيصال قبضه) ثم الإلغاء المديريّ بسببه.
    if (row.moneyLocked) {
      const heldNet = await heldNetOfDraft(tx, input.draftId);
      if (heldNet.gt(0)) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `على الطلب مبلغٌ محتجز (${heldNet.toFixed(2)}) — رُدَّه أولاً (ردّ عربون) ثم ألغِ`,
        });
      }
    }
    await tx
      .update(receptionDrafts)
      .set({ status: "CANCELLED", cancelledAt: new Date(), cancelReason: input.reason.trim(), updatedBy: actor.userId })
      .where(eq(receptionDrafts.id, input.draftId));
    return { draftId: input.draftId, status: "CANCELLED" as const };
  });
}

/** كنّاس ق٤: يطوي الفارغة المنقضية فقط — **لا يمسّ المموّلة أبداً** (I14). idempotent. */
export async function sweepExpiredDrafts(): Promise<number> {
  if (!isBackgroundOperationActive("reception_draft_sweep")) {
    const runs = await runBackgroundJob("reception_draft_sweep", sweepExpiredDrafts);
    return runs.reduce((sum, affected) => sum + affected, 0);
  }
  const db = getDb();
  if (!db) return 0;
  const res = await db
    .update(receptionDrafts)
    .set({ status: "EXPIRED" })
    .where(and(
      eq(receptionDrafts.status, "OPEN"),
      eq(receptionDrafts.moneyLocked, false),
      lt(receptionDrafts.expiresAt, new Date()),
    ));
  return Number((res as unknown as [{ affectedRows?: number }])[0]?.affectedRows ?? 0);
}

function assertDraftBranch(row: { branchId: number | string }, actor: Actor & { role?: string }) {
  const elevated = actor.role === "admin" || actor.isOwner === true;
  if (elevated) return;
  if (actor.branchId == null || Number(row.branchId) !== Number(actor.branchId)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "المسوّدة تخصّ فرعاً آخر" });
  }
}

function draftClosedMessage(status: string): string {
  return status === "COMMITTED"
    ? "المسوّدة ثُبِّتت فاتورةً — افتح الفاتورة من ورشة الفواتير"
    : status === "CANCELLED"
      ? "المسوّدة أُلغيت"
      : "المسوّدة انقضت صلاحيتها (٢٤ ساعة بلا نشاط) — أنشئ طلباً جديداً";
}
