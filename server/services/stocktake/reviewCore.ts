// محرّك المراجعة: إعادة الحساب الكامل (٦ استعلامات بلا N+1) + الحدود + الإجماليات + الحواجز.
// المعادلات حرفياً من العقد §٢ (docs/stocktake-contract.md).
import { and, asc, desc, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/mysql-core";
import { addQuantities, subtractQuantities } from "@shared/quantity";
import {
  branchStock,
  inventoryMovements,
  invoices,
  products,
  productUnits,
  productVariants,
  stocktakeAssignments,
  stocktakeCountOperations,
  stocktakeCounts,
  stocktakeDecisions,
  stocktakeItems,
  stocktakeSessions,
  users,
  workOrders,
} from "../../../drizzle/schema";
// INV-001: signedMoveQty (وadjustSignedDelta) في inventoryService — مصدر واحد للإشارة يستعمله
// الكاردكس والجرد معاً ⇒ لا تَباعُد في حساب الرصيد المُوقَّع.
import { signedMoveQty } from "../inventoryService";
import { money, toDbMoney } from "../money";
import { requireDb } from "../tx";
import { chunk, formatScopeLabel, loadSessionHeader, type DbLike } from "./internal";
import { loadActiveStocktakeOverlaps } from "./overlapGuard";
import {
  findCountInputAnomalies,
  type CountInputAnomaly,
} from "./countIntegrity";
import {
  stocktakeReviewSnapshotHash,
  stocktakeReviewSnapshotLegacyHash,
} from "./reviewSnapshot";
import {
  buildOpeningValuationIntegrity,
  type OpeningValuationIntegrity,
} from "./valuationIntegrity";

/** تسمية عربية لنوع حركة المخزون (لعرض «حركة بعد العدّ»). */
const MOVE_LABEL: Record<string, string> = {
  IN: "إدخال",
  OUT: "إخراج",
  RETURN: "مرتجع",
  TRANSFER_IN: "تحويل وارد",
  TRANSFER_OUT: "تحويل صادر",
  ADJUST: "تسوية",
};

interface CountRow {
  id: number;
  variantId: number;
  kind: "FIRST" | "RECOUNT" | "VERIFY";
  qty: number;
  unitBreakdown: string | null;
  countedByName: string;
  countedAt: Date;
  isConflict: boolean;
  resolvedPick: "FIRST" | "VERIFY" | null;
}

export interface ReviewRow {
  variantId: number;
  productName: string;
  variantName: string | null;
  sku: string;
  baseUnit: string | null;
  zone: string | null;
  assignmentName: string;
  expectedQty: number;
  rawCount: number | null;
  /** Internal detector input; stripped from the public review response. */
  countUnitBreakdown: string | null;
  /** True only when the breakdown came from an append-only count operation. */
  countGuardAttested: boolean;
  kindUsed: "FIRST" | "RECOUNT" | null;
  countedByName: string | null;
  countedAt: Date | null;
  recount: {
    status: "PENDING" | "DONE";
    reason: string | null;
    requestedByName: string | null;
    qty2: number | null;
  } | null;
  verify: { qty: number; byName: string; at: Date; match: boolean } | null;
  conflict: {
    qty1: number | null;
    by1: string | null;
    qty2: number;
    by2: string;
    resolvedPick: "FIRST" | "VERIFY" | null;
  } | null;
  movesAfter: {
    type: string;
    qty: number;
    ref: string;
    at: Date;
    preCountOrderCreatedAt: Date | null;
  }[];
  hasPreCountWorkOrderMove: boolean;
  netAfter: number;
  interveningStocktake: { sessionId: number; at: Date } | null;
  activeStocktakeOverlap: { sessionId: number; code: string } | null;
  adjustedCount: number | null;
  bookNow: number;
  diff: number | null;
  value: string | null;
  pct: number | null;
  withinThreshold: boolean;
  overThreshold: boolean;
  requiresDualSign: boolean;
  decision: {
    action: "ADJUST" | "KEEP";
    reason: string;
    note: string | null;
    decidedByName: string | null;
    autoApplied: boolean;
  } | null;
  /** اعتماد إداري مرحلي للصف أثناء استمرار العدّ؛ الترحيل يبقى عند اعتماد الجلسة النهائي. */
  reviewApproved: {
    byName: string;
    byUserId: number | null;
    at: Date;
    snapshotQty: number | null;
    snapshotOperationId: number | null;
    isCurrent: boolean;
  } | null;
  readyForReviewApproval: boolean;
  /** داخلي للاعتماد (لا يظهر في عقد الواجهة لكنه غير ضار). */
  unitCost: string;
  decidedBy: number | null;
  openConflict: boolean;
  latestCountOperationId: number | null;
  reviewSnapshotHash: string | null;
}

/**
 * تحميل بيانات المراجعة وحسابها — ٦ استعلامات مجمّعة (بلا N+1):
 * ١ الجلسة+الأسماء، ٢ الأصناف+التسميات، ٣ العدّات، ٤ أرصدة الآن، ٥ الحركات اللاحقة، ٦ القرارات.
 * المعادلات حرفياً من العقد §٢ (مصدرها jrd-data.jsx):
 *   rawCount = آخر RECOUNT وإلا FIRST (مع resolvedPick عند تعارض VERIFY)
 *   adjustedCount = rawCount + netAfter (عند autoAdjust)
 *   diff = adjustedCount − bookNow ، value = diff × unitCost(لقطة) ، pct = |diff|/expectedQty×100
 */
async function loadReviewCore(
  db: DbLike,
  sessionId: number,
  autoAdjust: boolean,
) {
  // (١) الجلسة.
  const s = await loadSessionHeader(db, sessionId);
  const branchId = Number(s.branchId);

  // (٢) الأصناف + المتغيّر/المنتج/الوحدة الأساس/التكليف/طالب إعادة العدّ.
  const requester = alias(users, "stkRecountReq");
  const reviewApprover = alias(users, "stkReviewApprover");
  const itemRows = await db
    .select({
      variantId: stocktakeItems.variantId,
      expectedQty: stocktakeItems.expectedQty,
      unitCost: stocktakeItems.unitCost,
      recountStatus: stocktakeItems.recountStatus,
      recountReason: stocktakeItems.recountReason,
      recountRequestedByName: requester.name,
      reviewApprovedBy: stocktakeItems.reviewApprovedBy,
      reviewApprovedAt: stocktakeItems.reviewApprovedAt,
      reviewApprovedByName: reviewApprover.name,
      reviewApprovedOperationId: stocktakeItems.reviewApprovedOperationId,
      reviewApprovedQty: stocktakeItems.reviewApprovedQty,
      reviewApprovedSnapshotHash: stocktakeItems.reviewApprovedSnapshotHash,
      assignmentName: stocktakeAssignments.name,
      zone: stocktakeAssignments.zone,
      productName: products.name,
      variantName: productVariants.variantName,
      sku: productVariants.sku,
      baseUnit: productUnits.unitName,
    })
    .from(stocktakeItems)
    .innerJoin(
      productVariants,
      eq(stocktakeItems.variantId, productVariants.id),
    )
    .innerJoin(products, eq(productVariants.productId, products.id))
    .leftJoin(
      productUnits,
      and(
        eq(productUnits.variantId, stocktakeItems.variantId),
        eq(productUnits.isBaseUnit, true),
      ),
    )
    .innerJoin(
      stocktakeAssignments,
      eq(stocktakeItems.assignmentId, stocktakeAssignments.id),
    )
    .leftJoin(requester, eq(stocktakeItems.recountRequestedBy, requester.id))
    .leftJoin(
      reviewApprover,
      eq(stocktakeItems.reviewApprovedBy, reviewApprover.id),
    )
    .where(
      and(
        eq(stocktakeItems.sessionId, sessionId),
        eq(products.isService, false),
      ),
    )
    .orderBy(asc(stocktakeItems.id));
  // عدّة وحدات أساس لمتغيّر = صفوف مكرّرة من الـjoin ⇒ أول صف يفوز.
  const items: typeof itemRows = [];
  const seenVariants = new Set<number>();
  for (const r of itemRows) {
    const v = Number(r.variantId);
    if (seenVariants.has(v)) continue;
    seenVariants.add(v);
    items.push(r);
  }

  // (٣) كل العدّات مرتّبة زمنياً.
  const countRowsRaw = await db
    .select({
      id: stocktakeCounts.id,
      variantId: stocktakeCounts.variantId,
      kind: stocktakeCounts.kind,
      qty: stocktakeCounts.qty,
      unitBreakdown: stocktakeCounts.unitBreakdown,
      countedByName: stocktakeCounts.countedByName,
      countedAt: stocktakeCounts.countedAt,
      isConflict: stocktakeCounts.isConflict,
      resolvedPick: stocktakeCounts.resolvedPick,
    })
    .from(stocktakeCounts)
    .where(eq(stocktakeCounts.sessionId, sessionId))
    .orderBy(asc(stocktakeCounts.countedAt), asc(stocktakeCounts.id));
  const countsByVariant = new Map<number, CountRow[]>();
  for (const c of countRowsRaw) {
    const v = Number(c.variantId);
    const list = countsByVariant.get(v) ?? [];
    list.push({
      id: Number(c.id),
      variantId: v,
      kind: c.kind,
      qty: c.qty,
      unitBreakdown: c.unitBreakdown ?? null,
      countedByName: c.countedByName,
      countedAt: c.countedAt,
      isConflict: !!c.isConflict,
      resolvedPick: c.resolvedPick ?? null,
    });
    countsByVariant.set(v, list);
  }

  // رقم آخر طلب عدّ مقبول لكل منتج هو «إصدار» العدّ عند اعتماد المراجع.
  // تبقى null للبيانات التاريخية/اختبارات الخدمة التي أُنشئت قبل سجل العمليات.
  const latestOperationByVariant = new Map<number, number>();
  const guardedBreakdownByCount = new Map<string, string | null>();
  const operationRows = await db
    .select({
      id: stocktakeCountOperations.id,
      variantId: stocktakeCountOperations.variantId,
      requestQty: stocktakeCountOperations.requestQty,
      requestUnitBreakdown: stocktakeCountOperations.requestUnitBreakdown,
      resultKind: stocktakeCountOperations.resultKind,
    })
    .from(stocktakeCountOperations)
    .where(eq(stocktakeCountOperations.sessionId, sessionId))
    .orderBy(asc(stocktakeCountOperations.id));
  for (const op of operationRows) {
    const variantId = Number(op.variantId);
    latestOperationByVariant.set(variantId, Number(op.id));
    guardedBreakdownByCount.set(
      `${variantId}:${op.resultKind}:${op.requestQty}`,
      op.requestUnitBreakdown ?? null,
    );
  }

  // (٤) أرصدة الآن (bookNow) لكل أصناف الجلسة.
  const variantIds = items.map((r) => Number(r.variantId));
  const activeOverlaps =
    s.status === "COUNTING" || s.status === "REVIEW"
      ? await loadActiveStocktakeOverlaps(db, branchId, variantIds, sessionId)
      : new Map<number, { sessionId: number; code: string }>();
  const stockNow = new Map<number, number>();
  for (const part of chunk(variantIds)) {
    const rows = await db
      .select({
        variantId: branchStock.variantId,
        quantity: branchStock.quantity,
      })
      .from(branchStock)
      .where(
        and(
          eq(branchStock.branchId, branchId),
          inArray(branchStock.variantId, part),
        ),
      );
    for (const r of rows) stockNow.set(Number(r.variantId), r.quantity);
  }

  // (٥) الحركات بعد العدّ: حركات الفرع على الأصناف المعدودة منذ أقدم عدّ، ثم تُرشَّح
  // لكل صنف بعد لحظة عدّه الفعّال. تُستبعد تسويات هذه الجلسة نفسها (STOCKTAKE:<id>)
  // كي لا يلوّث الاعتماد السابق إعادة الحساب (idempotency/التقرير).
  const countedVariantIds = Array.from(countsByVariant.keys());
  let minCountedAt: Date | null = null;
  for (const list of Array.from(countsByVariant.values())) {
    for (const c of list) {
      if (!minCountedAt || c.countedAt < minCountedAt)
        minCountedAt = c.countedAt;
    }
  }
  type MoveRow = {
    variantId: number;
    movementType: string;
    quantity: number;
    signedDelta: number | null;
    referenceType: string | null;
    referenceId: number | null;
    documentNumber: string | null;
    notes: string | null;
    createdAt: Date;
    woCreatedAt: Date | null;
  };
  const movesByVariant = new Map<number, MoveRow[]>();
  // A matching/KEEP approval also supersedes an old physical count even when it
  // produces no movement. Use the approved document, not only movement history.
  const approvedBasisByVariant = new Map<number, { sessionId: number; at: Date }>();
  if (minCountedAt) {
    for (const part of chunk(variantIds)) {
      const approvals = await db.select({ variantId: stocktakeItems.variantId, sessionId: stocktakeSessions.id, at: stocktakeSessions.approvedAt })
        .from(stocktakeItems).innerJoin(stocktakeSessions, eq(stocktakeSessions.id, stocktakeItems.sessionId))
        .where(and(eq(stocktakeSessions.branchId, branchId), eq(stocktakeSessions.status, "APPROVED"),
          ne(stocktakeSessions.id, sessionId), inArray(stocktakeItems.variantId, part), gte(stocktakeSessions.approvedAt, minCountedAt)))
        .orderBy(desc(stocktakeSessions.approvedAt), desc(stocktakeSessions.id));
      for (const approval of approvals) if (approval.at && !approvedBasisByVariant.has(Number(approval.variantId))) {
        approvedBasisByVariant.set(Number(approval.variantId), { sessionId: Number(approval.sessionId), at: approval.at });
      }
    }
  }
  if (countedVariantIds.length && minCountedAt) {
    for (const part of chunk(countedVariantIds)) {
      const rows = await db
        .select({
          variantId: inventoryMovements.variantId,
          movementType: inventoryMovements.movementType,
          quantity: inventoryMovements.quantity,
          signedDelta: inventoryMovements.signedDelta,
          referenceType: inventoryMovements.referenceType,
          referenceId: inventoryMovements.referenceId,
          documentNumber: inventoryMovements.documentNumber,
          notes: inventoryMovements.notes,
          createdAt: inventoryMovements.createdAt,
          originatedOffline: invoices.originatedOffline,
          capturedAt: invoices.capturedAt,
          woCreatedAt: workOrders.createdAt,
        })
        .from(inventoryMovements)
        .leftJoin(
          invoices,
          and(
            inArray(inventoryMovements.referenceType, ["INVOICE", "SALE", "PRINT_SALE"]),
            eq(inventoryMovements.referenceId, invoices.id),
          ),
        )
        .leftJoin(
          workOrders,
          and(
            eq(inventoryMovements.referenceType, "WORK_ORDER"),
            eq(inventoryMovements.referenceId, workOrders.id),
          ),
        )
        .where(
          and(
            eq(inventoryMovements.branchId, branchId),
            inArray(inventoryMovements.variantId, part),
            gte(inventoryMovements.createdAt, minCountedAt),
          ),
        )
        .orderBy(asc(inventoryMovements.createdAt), asc(inventoryMovements.id));
      for (const m of rows) {
        if (
          (m.referenceType === "STOCKTAKE" || m.referenceType === "OPENING") &&
          Number(m.referenceId) === sessionId
        )
          continue;
        const effectiveAt =
          m.originatedOffline && m.capturedAt ? m.capturedAt : m.createdAt;
        const v = Number(m.variantId);
        const list = movesByVariant.get(v) ?? [];
        list.push({
          ...m,
          createdAt: effectiveAt,
          variantId: v,
          referenceId: m.referenceId == null ? null : Number(m.referenceId),
          documentNumber: m.documentNumber ?? null,
          woCreatedAt: m.woCreatedAt ?? null,
        });
        movesByVariant.set(v, list);
      }
    }
  }

  // (٦) القرارات + اسم المقرِّر.
  const decisionRows = await db
    .select({
      variantId: stocktakeDecisions.variantId,
      action: stocktakeDecisions.action,
      finalQty: stocktakeDecisions.finalQty,
      diffQty: stocktakeDecisions.diffQty,
      value: stocktakeDecisions.value,
      reason: stocktakeDecisions.reason,
      note: stocktakeDecisions.note,
      decidedBy: stocktakeDecisions.decidedBy,
      decidedByName: users.name,
      autoApplied: stocktakeDecisions.autoApplied,
    })
    .from(stocktakeDecisions)
    .leftJoin(users, eq(stocktakeDecisions.decidedBy, users.id))
    .where(eq(stocktakeDecisions.sessionId, sessionId));
  const decisionMap = new Map(
    decisionRows.map((d) => [Number(d.variantId), d]),
  );

  // ── الحساب لكل صنف ──
  const thresholdPct = money(String(s.thresholdPct));
  const thresholdValue = money(String(s.thresholdValue));
  const dualThreshold = money(String(s.dualThreshold));
  // «الجرد الافتتاحي»: العتبات الصنفية تُحيَّد — الرصيد الدفتري صفر غالباً فكل قيمة عدٍّ = قيمة فرقها
  // كاملة، وحدُّ القيمة (thresholdValue) سيلتقط كل صنف تقريباً فيُغرق المراجعة بقرارات إلزامية
  // (فحص النسبة مُعفى أصلاً عند expectedQty=0 — الغارق الحقيقي حدّ القيمة). الحوكمة البديلة:
  // توقيعان إلزاميان دائماً على مستوى الجلسة (firstSign/finalize) + منشئ≠معتمد + عادّ≠معتمد.
  const isOpening = s.sessionType === "OPENING";
  const directUnderThreshold = isOpening ? true : !!s.directUnderThreshold;

  const rows: ReviewRow[] = items.map((it) => {
    const v = Number(it.variantId);
    const cs = countsByVariant.get(v) ?? [];
    const firsts = cs.filter((c) => c.kind === "FIRST");
    const recounts = cs.filter((c) => c.kind === "RECOUNT");
    const verifies = cs.filter((c) => c.kind === "VERIFY");
    const first = firsts.length ? firsts[firsts.length - 1] : null;
    const recount = recounts.length ? recounts[recounts.length - 1] : null;
    const verify = verifies.length ? verifies[verifies.length - 1] : null;

    // العدّ الفعّال: RECOUNT الأحدث يحلّ محل الجميع؛ وإلا FIRST (أو VERIFY إن فُصل التعارض لصالحه).
    let used: CountRow | null = null;
    let kindUsed: "FIRST" | "RECOUNT" | null = null;
    if (recount) {
      used = recount;
      kindUsed = "RECOUNT";
    } else if (first) {
      if (verify && verify.isConflict && verify.resolvedPick === "VERIFY")
        used = verify;
      else used = first;
      kindUsed = "FIRST";
    }
    const rawCount = used ? used.qty : null;

    // تعارض مفتوح = VERIFY مخالف بلا فصل وبلا RECOUNT لاحق (العدّ الثالث يمسح التعارض).
    const openConflict = !!(
      verify &&
      verify.isConflict &&
      !verify.resolvedPick &&
      !recount
    );
    const conflict =
      verify && verify.isConflict
        ? {
            qty1: first ? first.qty : null,
            by1: first ? first.countedByName : null,
            qty2: verify.qty,
            by2: verify.countedByName,
            resolvedPick: verify.resolvedPick,
          }
        : null;
    const verifyObj = verify
      ? {
          qty: verify.qty,
          byName: verify.countedByName,
          at: verify.countedAt,
          match: first ? verify.qty === first.qty : false,
        }
      : null;
    const recountObj = it.recountStatus
      ? {
          status: it.recountStatus,
          reason: it.recountReason,
          requestedByName: it.recountRequestedByName,
          qty2: recount ? recount.qty : null,
        }
      : null;

    // الحركات بعد لحظة العدّ الفعّال (الإشارة حسب نوع الحركة — تطابق inventoryService).
    const allMoves = used
      ? (movesByVariant.get(v) ?? []).filter(
          (m) => m.createdAt > used!.countedAt,
        )
      : [];
    const movesAfter = allMoves.map((m) => ({
      type: MOVE_LABEL[m.movementType] ?? m.movementType,
      qty: signedMoveQty(m.movementType, m.quantity, m.notes, m.signedDelta),
      ref: m.referenceType
        ? `${m.referenceType}${m.documentNumber ? `#${m.documentNumber}` : m.referenceId != null ? `#${m.referenceId}` : ""}`
        : "—",
      at: m.createdAt,
      preCountOrderCreatedAt:
        used != null && m.woCreatedAt != null && m.woCreatedAt < used.countedAt
          ? m.woCreatedAt
          : null,
    }));
    const hasPreCountWorkOrderMove = movesAfter.some(
      (m) => m.preCountOrderCreatedAt != null,
    );
    const netAfter = movesAfter.reduce((acc, m) => addQuantities(acc, m.qty), 0);

    const interveningStocktakeMovement =
      used == null
        ? null
        : (movesByVariant.get(v) ?? []).find(
            (m) =>
              m.createdAt >= used!.countedAt &&
              m.referenceId != null &&
              (m.referenceType === "STOCKTAKE" ||
                m.referenceType === "OPENING"),
          );
    const latestApproval = approvedBasisByVariant.get(v);
    const interveningStocktake = used && latestApproval && latestApproval.at >= used.countedAt
      ? latestApproval
      : interveningStocktakeMovement ? { sessionId: Number(interveningStocktakeMovement.referenceId), at: interveningStocktakeMovement.createdAt } : null;
    const activeStocktakeOverlap = activeOverlaps.get(v) ?? null;
    const countBasisBlocked =
      s.status !== "APPROVED" &&
      s.status !== "CANCELLED" &&
      (interveningStocktake != null || activeStocktakeOverlap != null);
    const adjustedCount =
      rawCount == null ? null : addQuantities(rawCount, autoAdjust ? netAfter : 0);
    const bookNow = stockNow.get(v) ?? 0;
    const diff = adjustedCount == null ? null : subtractQuantities(adjustedCount, bookNow);
    const unitCost = String(it.unitCost ?? "0");
    const valueDec = diff == null ? null : money(unitCost).times(diff);
    const value = valueDec == null ? null : toDbMoney(valueDec);
    // النسبة الخام للمقارنة بالحدّ (التقريب للعرض فقط — تقريبها قبل المقارنة يُمرّر 5.004% كـ«ضمن 5%»).
    const pctRaw =
      diff == null || it.expectedQty === 0
        ? null
        : money(Math.abs(diff)).div(Math.abs(it.expectedQty)).times(100);
    const pct = pctRaw == null ? null : pctRaw.toDecimalPlaces(2).toNumber();
    // «ضمن الحد»: pct≤حد النسبة (يُعفى إن تعذّر حسابه expectedQty=0 — كنموذج jrd-data) و|القيمة|≤حد القيمة.
    const pctOk = pctRaw == null || pctRaw.lte(thresholdPct);
    const valueOk = valueDec != null && valueDec.abs().lte(thresholdValue);
    // افتتاحي: كل فرق «ضمن الحد» (تسوية تلقائية بلا قرار صنفي) وكل فرق ≠0 يتطلب التوقيعين
    // (يُبقي شاشة المراجعة متّسقة مع إجبار التوقيعين الجلسي في firstSign/finalize).
    // أوامر الشغل المنشأة قبل لحظة العد الفعلي ثم المبدوء تنفيذها بعدها قد تكون سحبت من الرف قبل العد
    // (مثل الحادثة التاريخية على WO#1 في الجرد الافتتاحي) ⇒ نمنع التسوية التلقائية الصامتة ونلزم قراراً صريحاً.
    const preCountWoRequiresExplicitDecision =
      hasPreCountWorkOrderMove && s.status !== "APPROVED";
    const withinThreshold = preCountWoRequiresExplicitDecision
      ? false
      : isOpening
        ? diff != null
        : diff != null && pctOk && valueOk;
    const overThreshold = preCountWoRequiresExplicitDecision
      ? diff != null && diff !== 0
      : isOpening
        ? false
        : diff != null && diff !== 0 && !withinThreshold;
    const requiresDualSign = isOpening
      ? diff != null && diff !== 0
      : valueDec != null && valueDec.abs().gt(dualThreshold);

    const d = decisionMap.get(v);
    const decision = d
      ? {
          action: d.action,
          reason: d.reason,
          note: d.note,
          decidedByName: d.decidedBy == null ? null : (d.decidedByName ?? "—"),
          autoApplied: !!d.autoApplied,
        }
      : null;

    const latestCountOperationId = latestOperationByVariant.get(v) ?? null;
    const countGuardKey = used == null ? null : `${v}:${used.kind}:${used.qty}`;
    const countGuardAttested =
      countGuardKey != null && guardedBreakdownByCount.has(countGuardKey);
    const snapshotInput =
      rawCount != null && kindUsed != null && diff != null
        ? {
            variantId: v,
            rawCount,
            kindUsed,
            diff,
            countOperationId: latestCountOperationId,
            decision:
              decision && !decision.autoApplied
                ? {
                    action: decision.action,
                    reason: decision.reason,
                    note: decision.note,
                  }
                : null,
          }
        : null;
    const reviewSnapshotHash = snapshotInput
      ? stocktakeReviewSnapshotHash({
          ...snapshotInput,
          unitCost: toDbMoney(money(unitCost)),
          value: value ?? "0.00",
        })
      : null;
    // انتقال آمن: الاعتمادات القديمة v1 تبقى صالحة للصفوف التي لم تُحدَّث تكلفتها؛ مسار تحديث
    // الأساس يفتح الصفوف المتغيّرة صراحةً. كل اعتماد جديد يُكتب v2 الحساس للتكلفة والقيمة.
    const legacyReviewSnapshotHash = snapshotInput
      ? stocktakeReviewSnapshotLegacyHash(snapshotInput)
      : null;
    const reviewApprovalCurrent =
      !countBasisBlocked &&
      it.reviewApprovedAt != null &&
      it.reviewApprovedSnapshotHash != null &&
      (s.status === "APPROVED" ||
        (reviewSnapshotHash != null &&
          (it.reviewApprovedSnapshotHash === reviewSnapshotHash ||
            it.reviewApprovedSnapshotHash === legacyReviewSnapshotHash) &&
          it.reviewApprovedQty === rawCount &&
          (it.reviewApprovedOperationId == null
            ? latestCountOperationId == null
            : Number(it.reviewApprovedOperationId) ===
              latestCountOperationId)));

    const readyForReviewApproval =
      !countBasisBlocked &&
      rawCount != null &&
      it.recountStatus !== "PENDING" &&
      !openConflict &&
      (diff === 0 ||
        decision != null ||
        (withinThreshold && directUnderThreshold));

    return {
      variantId: v,
      productName: String(it.productName ?? ""),
      variantName: it.variantName,
      sku: it.sku,
      baseUnit: it.baseUnit,
      zone: it.zone,
      assignmentName: it.assignmentName,
      expectedQty: it.expectedQty,
      rawCount,
      countUnitBreakdown:
        used == null
          ? null
          : countGuardAttested
            ? (guardedBreakdownByCount.get(countGuardKey!) ?? null)
            : (used.unitBreakdown ?? null),
      countGuardAttested,
      kindUsed,
      countedByName: used ? used.countedByName : null,
      countedAt: used ? used.countedAt : null,
      recount: recountObj,
      verify: verifyObj,
      conflict,
      movesAfter,
      hasPreCountWorkOrderMove,
      netAfter,
      interveningStocktake,
      activeStocktakeOverlap,
      adjustedCount,
      bookNow,
      diff,
      value,
      pct,
      withinThreshold,
      overThreshold,
      requiresDualSign,
      decision,
      reviewApproved: it.reviewApprovedAt
        ? {
            byName: it.reviewApprovedByName ?? "—",
            byUserId:
              it.reviewApprovedBy == null ? null : Number(it.reviewApprovedBy),
            at: it.reviewApprovedAt,
            snapshotQty: it.reviewApprovedQty,
            snapshotOperationId:
              it.reviewApprovedOperationId == null
                ? null
                : Number(it.reviewApprovedOperationId),
            isCurrent: reviewApprovalCurrent,
          }
        : null,
      readyForReviewApproval,
      unitCost,
      decidedBy: d?.decidedBy == null ? null : Number(d.decidedBy),
      openConflict,
      latestCountOperationId,
      reviewSnapshotHash,
    };
  });

  return { s, rows, directUnderThreshold };
}

/** هل سيُسوّى الصف عند الاعتماد؟ (قرار ADJUST صريح، أو تلقائي ضمن الحد عند directUnderThreshold). */
function willAdjust(row: ReviewRow, directUnderThreshold: boolean): boolean {
  if (row.diff == null || row.diff === 0) return false;
  if (row.decision) return row.decision.action === "ADJUST";
  return row.withinThreshold && directUnderThreshold;
}

function buildTotals(rows: ReviewRow[]) {
  let counted = 0;
  let matched = 0;
  let over = 0;
  let short = 0;
  let overThr = 0;
  let netValue = money(0);
  let shortValue = money(0);
  let overValue = money(0);
  for (const r of rows) {
    if (r.diff == null) continue;
    counted++;
    if (r.diff === 0) matched++;
    else if (r.diff > 0) {
      over++;
      overValue = overValue.plus(money(r.value ?? 0));
    } else {
      short++;
      shortValue = shortValue.plus(money(r.value ?? 0));
    }
    if (r.overThreshold) overThr++;
    netValue = netValue.plus(money(r.value ?? 0));
  }
  return {
    total: rows.length,
    counted,
    matched,
    over,
    short,
    overThr,
    netValue: toDbMoney(netValue),
    shortValue: toDbMoney(shortValue),
    overValue: toDbMoney(overValue),
  };
}

/** معاينة القيد الدفتري: عجز/زيادة لما سيُسوّى فعلاً (KEEP لا يدخل القيد). */
function buildLedgerPreview(rows: ReviewRow[], directUnderThreshold: boolean) {
  let shortExpense = money(0);
  let overGain = money(0);
  for (const r of rows) {
    if (!willAdjust(r, directUnderThreshold)) continue;
    const v = money(r.value ?? 0);
    if ((r.diff ?? 0) < 0) shortExpense = shortExpense.plus(v.abs());
    else overGain = overGain.plus(v);
  }
  return {
    shortExpense: toDbMoney(shortExpense),
    overGain: toDbMoney(overGain),
  };
}

function buildBarriers(
  rows: ReviewRow[],
  s: Awaited<ReturnType<typeof loadSessionHeader>>,
  directUnderThreshold: boolean,
  valuationIntegrity: OpeningValuationIntegrity,
  countInputAnomalies: CountInputAnomaly[],
  viewerId?: number,
  viewerIsOwner?: boolean,
) {
  const notCounted = rows.filter((r) => r.rawCount == null).length;
  const reviewApproved = rows.filter((r) => r.reviewApproved?.isCurrent).length;
  const staleReviewApprovals = rows.filter(
    (r) => r.reviewApproved != null && !r.reviewApproved.isCurrent,
  ).length;
  const readyForReviewApproval = rows.filter(
    (r) => !r.reviewApproved?.isCurrent && r.readyForReviewApproval,
  ).length;
  const countedPendingReview = rows.filter(
    (r) => r.rawCount != null && !r.reviewApproved?.isCurrent,
  ).length;
  const pendingRecounts = rows.filter(
    (r) => r.recount?.status === "PENDING",
  ).length;
  const openConflicts = rows.filter((r) => r.openConflict).length;
  // يحتاج قراراً صريحاً: يتجاوز الحد دائماً؛ وكل فرق ≠0 عندما تكون التسوية المباشرة معطّلة.
  const undecidedOverThreshold = rows.filter((r) => {
    if (r.diff == null || r.diff === 0 || r.decision) return false;
    if (r.recount?.status === "PENDING" || r.openConflict) return false; // محسوبة في حاجزها
    return r.overThreshold || !directUnderThreshold;
  }).length;
  // حوكمة م٥: إن فُعِّل إلزام إعادة العدّ فوق الحدّ، فأيّ صنفٍ يتجاوز الحدّ ولم يُعَد عدّه فعلياً
  // (kindUsed ليس RECOUNT) يمنع الاعتماد — قرار المدير وحده لا يكفي فوق الحدّ. صفرٌ حين العَلَم مطفأ
  // (الافتراض) أو حين لا صنفَ فوق الحدّ ⇒ لا أثرَ على الجلسات القائمة.
  const overThresholdNeedingRecount = s.requireRecountOverThreshold
    ? rows.filter((r) => r.overThreshold && r.kindUsed !== "RECOUNT").length
    : 0;
  // افتتاحي: التوقيعان إلزاميان دائماً على مستوى الجلسة (حتى لو تطابق كل عدٍّ مع الدفتر —
  // الاعتماد يختم openedAt ويؤسّس الأرصدة بلا أي قيد دفتري، فهو أخفى قناة تحتاج أربع عيون).
  const requiresDualSign =
    s.sessionType === "OPENING" ||
    rows.some((r) => r.requiresDualSign && willAdjust(r, directUnderThreshold));
  const firstSigned = s.firstSignBy != null;
  const reviewerFinalSeparationBlocked =
    !viewerIsOwner &&
    viewerId != null &&
    rows.some(
      (r) =>
        r.requiresDualSign &&
        willAdjust(r, directUnderThreshold) &&
        r.reviewApproved?.byUserId === Number(viewerId),
    );
  const canApprove =
    s.status === "REVIEW" &&
    !rows.some(
      (r) => r.interveningStocktake != null || r.activeStocktakeOverlap != null,
    ) &&
    valuationIntegrity.blockingCount === 0 &&
    countInputAnomalies.length === 0 &&
    notCounted === 0 &&
    pendingRecounts === 0 &&
    openConflicts === 0 &&
    undecidedOverThreshold === 0 &&
    overThresholdNeedingRecount === 0 &&
    countedPendingReview === 0;
  const canFinalApprove =
    canApprove &&
    (!requiresDualSign ||
      (firstSigned &&
        viewerId != null &&
        (viewerIsOwner || Number(s.firstSignBy) !== Number(viewerId)) &&
        !reviewerFinalSeparationBlocked));
  return {
    notCounted,
    interveningStocktakeCounts: rows.filter(
      (r) => r.interveningStocktake != null,
    ).length,
    activeStocktakeOverlaps: rows.filter(
      (r) => r.activeStocktakeOverlap != null,
    ).length,
    reviewApproved,
    staleReviewApprovals,
    readyForReviewApproval,
    countedPendingReview,
    pendingRecounts,
    openConflicts,
    undecidedOverThreshold,
    overThresholdNeedingRecount,
    requiresDualSign,
    firstSigned,
    reviewerFinalSeparationBlocked,
    valuationBlockingAnomalies: valuationIntegrity.blockingCount,
    valuationReviewRows: valuationIntegrity.mismatchCount,
    countInputAnomalies: countInputAnomalies.length,
    canApprove,
    canFinalApprove,
  };
}

function buildReviewSession(s: Awaited<ReturnType<typeof loadSessionHeader>>) {
  return {
    id: Number(s.id),
    code: s.code,
    name: s.name,
    branchId: Number(s.branchId),
    branchName: s.branchName ?? "—",
    scopeType: s.scopeType,
    scopeLabel: formatScopeLabel(s.scopeType, s.scopeDetail),
    sessionType: s.sessionType,
    status: s.status,
    blind: !!s.blind,
    waNotify: !!s.waNotify,
    thresholdPct: String(s.thresholdPct),
    thresholdValue: String(s.thresholdValue),
    dualThreshold: String(s.dualThreshold),
    directUnderThreshold: !!s.directUnderThreshold,
    requireRecountOverThreshold: !!s.requireRecountOverThreshold,
    dupPolicy: s.dupPolicy,
    createdAt: s.createdAt,
    createdByName: s.createdByName ?? "—",
    submittedAt: s.submittedAt,
    firstSign: s.firstSignBy
      ? { byName: s.firstSignByName ?? "—", at: s.firstSignAt }
      : null,
    approved: s.approvedBy
      ? { byName: s.approvedByName ?? "—", at: s.approvedAt }
      : null,
  };
}

/** مخرج شاشة المراجعة — العقد §٤ حرفياً. الصفوف لا تتضمن أسراراً إضافية للمدير+. */
export async function computeStocktakeReview(
  sessionId: number,
  opts: { autoAdjust?: boolean; viewerId?: number; viewerIsOwner?: boolean } = {},
) {
  const db = requireDb();
  const autoAdjust = opts.autoAdjust ?? true;
  const { s, rows, directUnderThreshold } = await loadReviewCore(
    db,
    sessionId,
    autoAdjust,
  );
  const valuationIntegrity = await buildOpeningValuationIntegrity(db, s, rows);
  const countInputAnomalies = await findCountInputAnomalies(db, rows);
  return {
    session: buildReviewSession(s),
    rows: rows.map(
      ({
        decidedBy: _db2,
        openConflict: _oc,
        latestCountOperationId: _op,
        reviewSnapshotHash: _hash,
        countUnitBreakdown: _breakdown,
        countGuardAttested: _attested,
        ...pub
      }) => pub,
    ),
    totals: buildTotals(rows),
    barriers: buildBarriers(
      rows,
      s,
      directUnderThreshold,
      valuationIntegrity,
      countInputAnomalies,
      opts.viewerId,
      opts.viewerIsOwner,
    ),
    valuationIntegrity,
    countIntegrity: {
      blockingCount: countInputAnomalies.length,
      rows: countInputAnomalies,
    },
    // افتتاحي: لا قيد عجز/زيادة يُرحَّل أصلاً — معاينة صفرية كي لا تعِد الشاشة بقيدٍ لن يقع.
    ledgerPreview:
      s.sessionType === "OPENING"
        ? { shortExpense: "0.00", overGain: "0.00" }
        : buildLedgerPreview(rows, directUnderThreshold),
  };
}

// تصدير داخلي للحزمة فقط (يستهلكه reviewActions/finalize/report) — لا يُعاد تصديره من البرميل
// stocktakeService.ts ⇒ يبقى خارج الواجهة العامة.
export { loadReviewCore, willAdjust, buildReviewSession };
