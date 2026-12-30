// إنهاء الجلسة: الاعتماد والتسوية الذرّية، الإقفال اليدوي للمراجعة، الإلغاء، وإعادة توليد PIN.
import { TRPCError } from "@trpc/server";
import { randomInt } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  branchStock,
  openingModeSettings,
  products,
  productVariants,
  stocktakeAssignments,
  stocktakeCounts,
  stocktakeDecisions,
  stocktakeItems,
  stocktakeSessions,
  stocktakeUnknownScans,
  suppliers,
} from "../../../drizzle/schema";
import { hashPassword, verifyPassword } from "../../auth/password";
import { setStock } from "../inventoryService";
import { lockInventoryVariants } from "../inventory/stockLock";
import { adjustSupplierBalance, postEntry } from "../ledgerService";
import {
  createPostingIntent,
  creditLine,
  debitLine,
} from "../accounting/postingEngine";
import { money, toDbMoney } from "../money";
import { withTx } from "../tx";
import type { StkActor } from "./types";
import {
  assertBranchAccess,
  chunk,
  loadStocktakeProgress,
  lockSession,
} from "./internal";
import { syncSingleFullStocktakeSessionTx } from "./liveScope";
import { loadReviewCore, willAdjust } from "./reviewCore";
import {
  assertNoActiveStocktakeOverlap,
  withStocktakeScopeTx,
} from "./overlapGuard";
import { appErrorMessage } from "../../../shared/errors";
import {
  assertNoCountInputAnomalies,
  findCountInputAnomalies,
} from "./countIntegrity";
import {
  assertOpeningValuationSafe,
  buildOpeningValuationIntegrity,
  lockOpeningValuationVariants,
} from "./valuationIntegrity";

export interface ApproveResult {
  ok: true;
  alreadyApproved?: boolean;
  adjustedCount: number;
  shortExpense: string;
  overGain: string;
  /** عدد الأصناف التي ثُبّتت برصيدٍ سالب حقيقي (بيعٌ استمرّ بعد العدّ وتجاوزه) — تظهر في تقرير السوالب. */
  negativeSettlements: number;
}

/**
 * الاعتماد والتسوية — الخوارزمية الذرّية (العقد §٢ «الاعتماد») خطوة خطوة داخل withTx واحدة:
 * idempotent على APPROVED، حواجز (recount/تعارض/قرارات)، توقيعان بمستخدمَين مختلفَين (تحقّق
 * خادمي بالمعرّف)، إعادة حساب كاملة داخل المعاملة، setStock حصراً بمرجع STOCKTAKE،
 * قرارات تلقائية (ADJUST ضمن الحد + KEEP للمطابق — يلزم لسجل IRA)، قيدا دفتر بـdedupeKey،
 * ثم lastCountedAt لكل معدود وختم الجلسة APPROVED.
 */
export async function approveStocktake(
  sessionId: number,
  actor: StkActor,
  autoAdjust = true,
  opts: { restrictBranchId?: number | null } = {},
): Promise<ApproveResult> {
  return withStocktakeScopeTx(sessionId, async (tx, s) => {
    assertBranchAccess(Number(s.branchId), opts.restrictBranchId);
    // (١) قفل الجلسة. APPROVED ⇒ نجاح بلا أثر (idempotent — حماية النقر المزدوج/إعادة الشبكة).
    if (s.status === "APPROVED") {
      return {
        ok: true as const,
        alreadyApproved: true,
        adjustedCount: 0,
        shortExpense: "0.00",
        overGain: "0.00",
        negativeSettlements: 0,
      };
    }
    if (s.status !== "REVIEW") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "الاعتماد متاح على جلسة قيد المراجعة فقط",
      });
    }

    // ── حوكمة الاعتماد: فصل المهام (SOD) على **كل** الجلسات + قيد نافذة الافتتاح ──
    // تدقيق عدائي ١١/٨: كان فصل المهام محصوراً بالجرد الافتتاحي (if isOpening) فقط، فجلسة NORMAL
    // كان فاعلٌ واحد يُنشئها ويَعُدّها ويعتمدها ويُرحّل قيود عجز/زيادة (SHORT/OVER) على قائمة الدخل
    // بلا رقيبٍ ثانٍ (تغطية اختلاس/نفخ ربح). نُقلت الحُرّاس (ب)(ج) خارج الشرط لتشمل كل الجلسات.
    const isOpening = s.sessionType === "OPENING";
    if (isOpening) {
      // (أ) اعتماد الجرد الافتتاحي محصور بنافذة وضع الافتتاح — بعدها تبقى القناة (بلا قيدَي عجز/زيادة) مغلقة حكماً.
      const om = (
        await tx
          .select()
          .from(openingModeSettings)
          .where(eq(openingModeSettings.id, 1))
          .limit(1)
      )[0];
      const windowActive =
        !!om?.enabled && om.endsAt != null && om.endsAt.getTime() > Date.now();
      if (!windowActive) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "وضع الافتتاح غير فعّال — مدّد النافذة من الإعدادات لاعتماد الجلسة، أو ألغِها وأعد الجرد دورياً",
        });
      }
    }
    // (ب) SOD-04: منشئ الجلسة لا يعتمدها — لكل الجلسات (admin والمالك isOwner مُستثنى للتصحيح الإداري والسيادي).
    const isElevated = actor.role === "admin" || actor.isOwner === true;
    if (
      !isElevated &&
      s.createdBy != null &&
      Number(s.createdBy) === actor.userId
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "أنشأتَ هذه الجلسة — الاعتماد النهائي لمسؤول آخر (فصل المهام)",
      });
    }
    // (ج) من كُلّف بالعدّ (تكليف USER) لا يعتمد — لكل الجلسات (تركّز العدّ والاعتماد بيدٍ واحدة يفرغ الرقابة).
    if (!isElevated) {
      const myAssignment = await tx
        .select({ id: stocktakeAssignments.id })
        .from(stocktakeAssignments)
        .where(
          and(
            eq(stocktakeAssignments.sessionId, sessionId),
            eq(stocktakeAssignments.method, "USER"),
            eq(stocktakeAssignments.userId, actor.userId),
          ),
        )
        .limit(1);
      if (myAssignment[0]) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "كُلّفتَ بالعدّ في هذه الجلسة — الاعتماد النهائي لمسؤول آخر (فصل المهام)",
        });
      }
    }

    // (١.٥) قفل أرصدة أصناف الجلسة FOR UPDATE قبل إعادة الحساب — يسدّ سباق TOCTOU مع بيع
    // متزامن: بدونه يُحتسب bookNow/netAfter على لقطة، يلتزم بيعٌ أثناءها، ثم يكتب setStock
    // هدفاً مطلقاً محسوباً على القديم فيمحو أثر البيع من الرصيد. الترتيب تصاعدي بالـvariantId
    // (نفس ترتيب التسويات لاحقاً) لتقليل نوافذ deadlock مع معاملات متعددة الأسطر.
    const lockIds = (
      await tx
        .select({ variantId: stocktakeItems.variantId })
        .from(stocktakeItems)
        .innerJoin(
          productVariants,
          eq(stocktakeItems.variantId, productVariants.id),
        )
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(
          and(
            eq(stocktakeItems.sessionId, sessionId),
            eq(products.isService, false),
          ),
        )
        .orderBy(asc(stocktakeItems.variantId))
    ).map((r) => Number(r.variantId));
    await assertNoActiveStocktakeOverlap(
      tx,
      Number(s.branchId),
      lockIds,
      sessionId,
    );
    await lockInventoryVariants(tx, lockIds);
    for (const part of chunk(lockIds)) {
      await tx
        .select({ id: branchStock.id })
        .from(branchStock)
        .where(
          and(
            eq(branchStock.branchId, Number(s.branchId)),
            inArray(branchStock.variantId, part),
          ),
        )
        .orderBy(asc(branchStock.variantId))
        .for("update");
    }

    // ترتيب الأقفال الحاكم: session → productVariants → branchStock. للجرد الافتتاحي نثبت
    // تكاليف الكتالوج حتى نهاية المعاملة، فلا يمكن أن يمر اعتماد على خليط تكاليف قديم/جديد.
    if (isOpening) await lockOpeningValuationVariants(tx, sessionId);

    // (٤ قبل ٢) أعد الحساب داخل المعاملة — لا ثقة بحسابات شاشة المراجعة.
    const { rows, directUnderThreshold } = await loadReviewCore(
      tx,
      sessionId,
      autoAdjust,
    );
    assertNoCountInputAnomalies(await findCountInputAnomalies(tx, rows));
    assertOpeningValuationSafe(
      await buildOpeningValuationIntegrity(tx, s, rows),
    );

    // (٢) الحواجز.
    const notCounted = rows.filter((r) => r.rawCount == null);
    if (notCounted.length) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `لا اعتماد نهائياً قبل عدّ كل منتجات النطاق — المتبقي ${notCounted.length} منتجاً`,
      });
    }
    const staleCounts = rows.filter((r) => r.interveningStocktake != null);
    if (staleCounts.length) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "حُجب اعتماد الجرد لأن بعض العدّات سبقها اعتماد جرد أحدث",
          why: `${staleCounts.length} صنف تغيّر أساسه بجرد آخر بعد العدّ، فلا يصح جمع تسويته مع العدّ القديم`,
          doThis:
            "اطلب إعادة عدّ الأصناف المتأثرة من شاشة المراجعة، ثم أعد قرارها واعتمادها المرحلي والتوقيع",
        }),
      });
    }
    const pendingRecounts = rows.filter((r) => r.recount?.status === "PENDING");
    if (pendingRecounts.length) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `لا اعتماد و${pendingRecounts.length} صنفاً بانتظار إعادة العدّ`,
      });
    }
    const openConflicts = rows.filter((r) => r.openConflict);
    if (openConflicts.length) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `لا اعتماد ويوجد ${openConflicts.length} تعارض عدَّين بلا فصل`,
      });
    }
    const undecided = rows.filter((r) => {
      if (r.diff == null || r.diff === 0 || r.decision) return false;
      return r.overThreshold || !directUnderThreshold;
    });
    if (undecided.length) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `${undecided.length} فرقاً يحتاج قراراً صريحاً (تسوية/إبقاء) قبل الاعتماد`,
      });
    }
    // حوكمة م٥: إلزام إعادة العدّ فوق الحدّ يُفرَض هنا في مسار الإنهاء الذرّي — لا في buildBarriers
    // وحده (Codex P1: استدعاءٌ مباشرٌ لـapproveStocktake كان يتجاوز الحاجز ويُنهي جلسةً موسومةً
    // بفروقٍ فوق الحدّ لم تُعَد عدّها). قرار المشرف وحده لا يكفي فوق الحدّ ما دام العَلَم مفعَّلاً.
    if (s.requireRecountOverThreshold) {
      const needRecount = rows.filter(
        (r) => r.overThreshold && r.kindUsed !== "RECOUNT",
      );
      if (needRecount.length) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `${needRecount.length} فرقاً يتجاوز الحدّ يلزمه إعادة عدٍّ فعلية قبل الاعتماد`,
        });
      }
    }
    const unapprovedReviewRows = rows.filter(
      (r) => !r.reviewApproved?.isCurrent,
    );
    if (unapprovedReviewRows.length) {
      const stale = unapprovedReviewRows.filter(
        (r) => r.reviewApproved != null,
      ).length;
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          stale > 0
            ? `${unapprovedReviewRows.length} منتجاً يحتاج إعادة تثبيت الاعتماد المرحلي (${stale} بصمة قديمة)`
            : `${unapprovedReviewRows.length} منتجاً معدوداً لم يُعتمد مرحلياً بعد`,
      });
    }

    // (٣) التوقيعان: عنصر سيُسوّى |قيمته| > dualThreshold ⇒ توقيع أول موجود + المعتمد شخص مختلف.
    // الجلسة الافتتاحية: توقيعان إلزاميان دائماً (حتى بصفر فروقات — الاعتماد يؤسّس الأرصدة ويختم
    // openedAt بلا أي قيد دفتري، فهو أخفى قناة تزوير محتملة ويحتاج أربع عيون حكماً).
    // (٣) التوقيعان: عنصر سيُسوّى |قيمته| > dualThreshold ⇒ توقيع أول موجود + المعتمد شخص مختلف.
    // الجلسة الافتتاحية: توقيعان إلزاميان دائماً (حتى بصفر فروقات — الاعتماد يؤسّس الأرصدة ويختم openedAt).
    const dualNeeded =
      isOpening ||
      rows.some(
        (r) => r.requiresDualSign && willAdjust(r, directUnderThreshold),
      );
    if (dualNeeded) {
      if (s.firstSignBy == null) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "فروقات تتجاوز حدّ التوقيعين — يلزم توقيع أول ثم اعتماد نهائي من مسؤول آخر",
        });
      }
      if (actor.isOwner !== true && Number(s.firstSignBy) === actor.userId) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "وقّعتَ التوقيع الأول — الاعتماد النهائي يلزم أن يكون من مسؤول آخر",
        });
      }
      const reviewedHighValueByFinalApprover = rows.filter(
        (r) =>
          r.requiresDualSign &&
          willAdjust(r, directUnderThreshold) &&
          r.reviewApproved?.byUserId === actor.userId,
      );
      if (actor.isOwner !== true && reviewedHighValueByFinalApprover.length) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: `فصل المهام: راجعتَ ${reviewedHighValueByFinalApprover.length} فرقاً عالي القيمة مرحلياً — الاعتماد النهائي لمسؤول آخر`,
        });
      }
    }

    const now = new Date();

    // (٤+٥) التسويات والقرارات النهائية.
    let adjustedMovements = 0;
    let negativeSettlements = 0;
    let shortExpense = money(0);
    let ownedShortExpense = money(0);
    let overGain = money(0);
    type DecisionUpsert = typeof stocktakeDecisions.$inferInsert;
    const upserts: DecisionUpsert[] = [];

    // بضاعة الأمانة (ش٤ تحسين): خريطة variantId → consignorId + تجميع حصص عجز الأمانة لكل مودِع.
    // قرار المالك ٥: عجز صنف أمانة = خسارة على المكتبة مقابل التزام المودِع مباشرةً (بلا INVENTORY
    // محاسبي لأنها ليست أصلنا) ⇒ استحقاق يتيم بلا invoiceId. وزيادتها تُستبعَد من OVER (ليست ربحنا).
    const consignByVariant = new Map<number, number>();
    {
      const vids = Array.from(new Set(rows.map((r) => Number(r.variantId))));
      if (vids.length) {
        const crows = await tx
          .select({
            vid: productVariants.id,
            isConsign: products.isConsignment,
            cId: products.consignorId,
          })
          .from(productVariants)
          .innerJoin(products, eq(productVariants.productId, products.id))
          .where(inArray(productVariants.id, vids));
        for (const cr of crows)
          if (cr.isConsign && cr.cId != null && !isOpening)
            consignByVariant.set(Number(cr.vid), Number(cr.cId));
      }
    }
    const consignShortByConsignor = new Map<number, ReturnType<typeof money>>();

    for (const r of rows) {
      if (r.rawCount == null || r.adjustedCount == null || r.diff == null)
        continue; // غير معدود ⇒ يبقى دفترياً بلا قرار

      let action: "ADJUST" | "KEEP";
      let decidedBy: number | null;
      let autoApplied: boolean;
      let reason: DecisionUpsert["reason"];
      let note: string | null;
      if (r.diff === 0) {
        // مطابق ⇒ KEEP تلقائي (يلزم لسجل IRA والمحضر). قرار صريح سابق يتحوّل KEEP بقيم نهائية.
        action = "KEEP";
        decidedBy = r.decision && !r.decision.autoApplied ? r.decidedBy : null;
        autoApplied = !(r.decision && !r.decision.autoApplied);
        reason =
          (r.decision?.reason as DecisionUpsert["reason"]) ?? "UNSPECIFIED";
        note = r.decision?.note ?? null;
      } else if (r.decision) {
        action = r.decision.action;
        decidedBy = r.decidedBy;
        autoApplied = r.decision.autoApplied;
        reason = r.decision.reason as DecisionUpsert["reason"];
        note = r.decision.note ?? null;
      } else if (r.withinThreshold && directUnderThreshold) {
        // (٥) ضمن الحد بلا قرار ⇒ تسوية تلقائية.
        action = "ADJUST";
        decidedBy = null;
        autoApplied = true;
        reason = "UNSPECIFIED";
        note = null;
      } else {
        // مستحيل منطقياً بعد حاجز undecided — حارس دفاعي.
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "حالة قرار غير متوقعة أثناء الاعتماد",
        });
      }

      if (action === "ADJUST" && r.diff !== 0) {
        // العدّ المصحَّح قد يكون سالباً (بيعٌ استمرّ بعد العدّ وتجاوزه قبل الاعتماد) — لكلا نوعَي
        // الجلسة على حدٍّ سواء يُثبَّت برصيده السالب الحقيقي (فيُفتتَح إن لم يكن، ويتحوّل فوراً
        // للصرامة، ويظهر في تقرير السوالب `reportsInventoryOpsService.getNegativeStock`) بدل حجب
        // اعتماد الجلسة كلّها بصنفٍ واحد (livelock مثبَت في المراجعة العدائية ١٨/٧ — البيع مستمر
        // أثناء كل «إعادة عدّ»، فمحاولة إعادة العدّ لا تُغلق النافذة على صنفٍ سريع الحركة). كان هذا
        // مُصلَحاً للافتتاحي وحده («الحارس باقٍ كما هو» للدوريّ) — وُحِّد المساران ٤/٩ بعد أن ثبت
        // الحدوث فعلياً على جلسة دوريّة حيّة (١٣٧ تسويةً محجوبة بصنفٍ واحد سريع البيع).
        if (r.adjustedCount < 0) negativeSettlements++;
        await setStock(tx, {
          variantId: r.variantId,
          branchId: Number(s.branchId),
          targetQuantity: r.adjustedCount,
          // افتتاحي: مرجع OPENING (يختم setStock معه openedAt مركزياً) + referenceId=الجلسة —
          // يلزم لاستبعاد تسويات الجلسة نفسها من netAfter ولإعادة بناء «من فتتح» من السجلات.
          referenceType: isOpening ? "OPENING" : "STOCKTAKE",
          referenceId: sessionId,
          documentNumber: s.code,
          notes: s.code,
          createdBy: actor.userId,
          allowNegativeTarget: true,
        });
        adjustedMovements++;
        // افتتاحي: لا تُجمَع قيم عجز/زيادة إطلاقاً ⇒ لا يُرحَّل أي قيد دفتري أدناه (الفرق هنا
        // «تأسيس رصيد افتتاحي» لا عجزاً/زيادة — ترحيله ربحاً كان سينفخ قائمة الدخل بقيمة المخزون كله).
        if (!isOpening) {
          const v = money(r.value ?? 0);
          const cId = consignByVariant.get(Number(r.variantId));
          if (r.diff < 0) {
            // shortExpense يبقى إجمالي خسارة المكتبة للعقد/المحضر. محاسبياً نفصل المملوك عن الأمانة:
            // المملوك يخفض INVENTORY، والأمانة خارج أصولنا فتُحمّل LOSSES مقابل التزام المودِع مباشرةً.
            shortExpense = shortExpense.plus(v.abs());
            if (cId != null) {
              consignShortByConsignor.set(
                cId,
                (consignShortByConsignor.get(cId) ?? money(0)).plus(v.abs()),
              );
            } else {
              ownedShortExpense = ownedShortExpense.plus(v.abs());
            }
          } else if (cId == null) {
            // زيادة صنف أمانة تُستبعَد من OVER (بضاعة المودِع الزائدة ليست ربحاً لنا).
            overGain = overGain.plus(v);
          }
        }
      }

      upserts.push({
        sessionId,
        variantId: r.variantId,
        action,
        finalQty: r.adjustedCount,
        diffQty: r.diff,
        value: toDbMoney(money(r.value ?? 0)),
        reason,
        note,
        decidedBy,
        autoApplied,
      });
    }

    // تثبيت كل القرارات بقيمها النهائية (upsert مجمّع على UNIQUE(sessionId, variantId)).
    for (const part of chunk(upserts, 500)) {
      await tx
        .insert(stocktakeDecisions)
        .values(part)
        .onDuplicateKeyUpdate({
          set: {
            action: sql.raw("VALUES(`action`)"),
            finalQty: sql.raw("VALUES(`finalQty`)"),
            diffQty: sql.raw("VALUES(`diffQty`)"),
            value: sql.raw("VALUES(`value`)"),
            reason: sql.raw("VALUES(`reason`)"),
            note: sql.raw("VALUES(`note`)"),
            decidedBy: sql.raw("VALUES(`decidedBy`)"),
            autoApplied: sql.raw("VALUES(`autoApplied`)"),
          },
        });
    }

    // (٦) القيدان المحاسبيان — قرار التقارير (مفحوص في reportsRouter/reportsService/reconcileService):
    //   - تقارير الربح والمبيعات (salesReport/topProducts/profitByCategory) تُشتق من invoices/invoiceItems
    //     لا من accountingEntries ⇒ قيد ADJUST لا يمسّ المبيعات إطلاقاً.
    //   - الصندوق/الوردية يُشتقان من receipts ⇒ amount=0 لا يلمس الصندوق.
    //   - reconcileLedgerProfit يفرض profit = revenue − cost على كل قيد ⇒ نكتب profit = −cost:
    //     عجز: cost موجب ⇒ profit سالب (ينخفض الربح بقيمة العجز)؛
    //     زيادة: cost سالب ⇒ profit موجب (يرتفع الربح بقيمة الزيادة). dedupeKey يمنع الازدواج بنيوياً.
    if (ownedShortExpense.gt(0)) {
      const postingSourceComponents = {
        roleDebits: { LOSSES: ownedShortExpense },
        roleCredits: { INVENTORY: ownedShortExpense },
      };
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId: Number(s.branchId),
        cost: ownedShortExpense,
        profit: ownedShortExpense.neg(),
        amount: money(0),
        notes: `جرد ${s.code} — عجز مخزون`,
        dedupeKey: `STOCKTAKE:${sessionId}:SHORT`,
        entryDate: now,
        postingIntent: createPostingIntent(
          "ADJUST_INVENTORY_LOSS",
          "ADJUST",
          [
            debitLine("LOSSES", ownedShortExpense),
            creditLine("INVENTORY", ownedShortExpense),
          ],
          {
            roleDebits: { LOSSES: ownedShortExpense },
            roleCredits: { INVENTORY: ownedShortExpense },
          },
        ),
        postingSourceComponents,
      });
    }
    if (overGain.gt(0)) {
      const postingSourceComponents = {
        roleDebits: { INVENTORY: overGain },
        roleCredits: { OTHER_REVENUE: overGain },
      };
      await postEntry(tx, {
        entryType: "ADJUST",
        branchId: Number(s.branchId),
        cost: overGain.neg(),
        profit: overGain,
        amount: money(0),
        notes: `جرد ${s.code} — زيادة جرد`,
        dedupeKey: `STOCKTAKE:${sessionId}:OVER`,
        entryDate: now,
        postingIntent: createPostingIntent(
          "ADJUST_INVENTORY_GAIN",
          "ADJUST",
          [
            debitLine("INVENTORY", overGain),
            creditLine("OTHER_REVENUE", overGain),
          ],
          {
            roleDebits: { INVENTORY: overGain },
            roleCredits: { OTHER_REVENUE: overGain },
          },
        ),
        postingSourceComponents,
      });
    }

    // بضاعة الأمانة (ش٤ تحسين): استحقاق عجز الأمانة لكل مودِع — قيد PURCHASE يتيم (بلا invoiceId ⇒ خارج
    // فلتر العمولة) بقيمة العجز من **نفس لقطة قيد SHORT** (r.value = unitCost لحظة الإنشاء) + رفع رصيده.
    // نقفل المودِعين تصاعدياً بـFOR UPDATE قبل تعديل الأرصدة (نظير transferService) لمنع deadlock.
    const consignorIds = Array.from(consignShortByConsignor.keys()).sort(
      (a, b) => a - b,
    );
    if (consignorIds.length) {
      await tx
        .select({ id: suppliers.id })
        .from(suppliers)
        .where(inArray(suppliers.id, consignorIds))
        .orderBy(asc(suppliers.id))
        .for("update");
    }
    for (const cId of consignorIds) {
      const amount = consignShortByConsignor.get(cId)!;
      if (amount.lte(0)) continue;
      const postingSourceComponents = {
        roleDebits: { LOSSES: amount },
        roleCredits: { CONSIGNMENT_PAYABLE: amount },
      };
      await postEntry(tx, {
        entryType: "PURCHASE",
        supplierId: cId,
        invoiceId: null,
        branchId: Number(s.branchId),
        amount,
        cost: amount,
        profit: amount.neg(),
        notes: `جرد ${s.code} — استحقاق عجز أمانة`,
        dedupeKey: `CONSIG:STK:${sessionId}:${cId}`,
        entryDate: now,
        postingIntent: createPostingIntent(
          "PURCHASE_CONSIGNMENT_SHORTAGE",
          "PURCHASE",
          [
            debitLine("LOSSES", amount),
            creditLine("CONSIGNMENT_PAYABLE", amount),
          ],
          {
            roleDebits: { LOSSES: amount },
            roleCredits: { CONSIGNMENT_PAYABLE: amount },
          },
        ),
        postingSourceComponents,
      });
      await adjustSupplierBalance(tx, cId, amount);
    }

    // (٧) آخر جرد معتمد لكل صنف معدود — يغذي «آخر جرد» والجرد الدوري ABC.
    // upsert لا UPDATE: صنف عُدّ صفراً بلا صفّ branchStock يبقى بلا صفّ فيظلّ «لم يُجرد» زوراً.
    // «العدّ يفتتح الصنف» (تحقيق سوالب ١٢/٨): أيّ جرد معتمد — افتتاحيّ **أو دوريّ** — يختم openedAt
    // لكل معدود، حتى KEEP والمعدود صفراً بلا setStock، لأنّ عدَّه = تثبيت أساسه ⇒ يُقفَل عليه البيع
    // بالسالب فوراً؛ COALESCE يصون افتتاحاً أسبق. (كان محصوراً بالافتتاحيّ ⇒ يبقى المعدود دوريّاً بلا
    // تعديلٍ «غير مُفتتَح» فيُباع بالسالب رغم جرده — الحلقة المتبقّية من حادثة السوالب.)
    const countedVariantIds = rows
      .filter((r) => r.rawCount != null)
      .map((r) => r.variantId);
    for (const part of chunk(countedVariantIds)) {
      if (!part.length) continue;
      await tx
        .insert(branchStock)
        .values(
          part.map((v) => ({
            variantId: v,
            branchId: Number(s.branchId),
            quantity: 0,
            lastCountedAt: now,
            openedAt: now,
          })),
        )
        .onDuplicateKeyUpdate({
          set: {
            lastCountedAt: now,
            openedAt: sql`COALESCE(${branchStock.openedAt}, ${now})`,
          },
        });
    }

    // (٨) ختم الجلسة وإغلاق أي مسوحات مجهولة معلّقة تلقائياً لمنع بقائها يتيمة بعد الاعتماد.
    await tx
      .update(stocktakeUnknownScans)
      .set({
        status: "DISMISSED",
        resolvedBy: actor.userId,
        resolvedAt: now,
        resolutionNote: "أُغلق تلقائياً مع اعتماد جلسة الجرد",
      })
      .where(
        and(
          eq(stocktakeUnknownScans.sessionId, sessionId),
          eq(stocktakeUnknownScans.status, "PENDING"),
        ),
      );
    await tx
      .update(stocktakeSessions)
      .set({ status: "APPROVED", approvedBy: actor.userId, approvedAt: now })
      .where(eq(stocktakeSessions.id, sessionId));

    return {
      ok: true as const,
      adjustedCount: adjustedMovements,
      shortExpense: toDbMoney(shortExpense),
      overGain: toDbMoney(overGain),
      negativeSettlements,
    };
  });
}

/** إقفال العدّ يدوياً: يحدّث نطاق الجلسة الشاملة تحت أقفالها ويثبّت أي سطور عدّ جديدة قبل فحص الاكتمال. */
export async function forceStocktakeReview(
  sessionId: number,
  _actor: StkActor,
): Promise<{ ok: true }> {
  const outcome = await withStocktakeScopeTx(sessionId, async (tx, s) => {
    if (s.status === "REVIEW") return { ok: true as const }; // idempotent
    if (s.status !== "COUNTING") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "إقفال العدّ متاح على جلسة قيد العدّ فقط",
      });
    }
    await tx
      .select({ id: stocktakeAssignments.id })
      .from(stocktakeAssignments)
      .where(eq(stocktakeAssignments.sessionId, sessionId))
      .for("update");
    if (s.scopeType === "FULL") {
      await syncSingleFullStocktakeSessionTx(tx, s);
    }
    const { total, counted } = await loadStocktakeProgress(tx, sessionId);
    if (counted < total) {
      // نُنهي المعاملة بالتزام (COMMIT) كي تبقى سطور العدّ الجديدة مُثبّتة ليعدّها الفريق قبل الإقفال.
      return { ok: false as const, counted, total };
    }
    const now = new Date();
    await tx
      .update(stocktakeAssignments)
      .set({ status: "SUBMITTED", submittedAt: now })
      .where(
        and(
          eq(stocktakeAssignments.sessionId, sessionId),
          eq(stocktakeAssignments.status, "ACTIVE"),
        ),
      );
    await tx
      .update(stocktakeSessions)
      .set({ status: "REVIEW", submittedAt: now })
      .where(eq(stocktakeSessions.id, sessionId));
    return { ok: true as const };
  });
  if (!outcome.ok) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `لا يمكن إنهاء العدّ قبل عدّ كل المنتجات (${outcome.counted}/${outcome.total})`,
    });
  }
  return outcome;
}

/** الغاء جلسة (مدير الفرع داخل فرعه او ادمن/مالك): لا اثر مخزونيا — الجلسة لم تسو بعد. المعتمدة لا تلغى. */
export async function cancelStocktakeSession(
  args: { sessionId: number; reason?: string },
  actor: StkActor,
  opts: { restrictBranchId?: number | null } = {},
): Promise<{ ok: true }> {
  return withTx(async (tx) => {
    const s = await lockSession(tx, args.sessionId);
    assertBranchAccess(Number(s.branchId), opts.restrictBranchId);
    if (s.status === "CANCELLED") return { ok: true as const }; // idempotent
    if (s.status === "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن إلغاء جلسة معتمدة — التسوية نُفّذت فعلاً",
      });
    }
    const notes = args.reason?.trim()
      ? `${s.notes ? `${s.notes}\n` : ""}سبب الإلغاء: ${args.reason.trim()}`
      : s.notes;
    const cancelledAt = new Date();
    await tx
      .update(stocktakeUnknownScans)
      .set({
        status: "DISMISSED",
        resolvedBy: actor.userId,
        resolvedAt: cancelledAt,
        resolutionNote: "أُغلق تلقائياً مع إلغاء جلسة الجرد",
      })
      .where(
        and(
          eq(stocktakeUnknownScans.sessionId, args.sessionId),
          eq(stocktakeUnknownScans.status, "PENDING"),
        ),
      );
    await tx
      .update(stocktakeItems)
      .set({ recountStatus: null })
      .where(
        and(
          eq(stocktakeItems.sessionId, args.sessionId),
          eq(stocktakeItems.recountStatus, "PENDING"),
        ),
      );
    await tx
      .update(stocktakeSessions)
      .set({
        status: "CANCELLED",
        cancelledBy: actor.userId,
        cancelledAt,
        notes,
      })
      .where(eq(stocktakeSessions.id, args.sessionId));
    return { ok: true as const };
  });
}

/** إعادة توليد PIN لتكليف خارجي: يُصفِّر قفل المحاولات ويعيد النص مرة واحدة فقط. */
export async function regenerateStocktakePin(
  assignmentId: number,
  opts: { restrictBranchId?: number | null } = {},
): Promise<{ pin: string }> {
  return withTx(async (tx) => {
    const rows = await tx
      .select({
        id: stocktakeAssignments.id,
        sessionId: stocktakeAssignments.sessionId,
        method: stocktakeAssignments.method,
        status: stocktakeAssignments.status,
        sessionStatus: stocktakeSessions.status,
        branchId: stocktakeSessions.branchId,
      })
      .from(stocktakeAssignments)
      .innerJoin(
        stocktakeSessions,
        eq(stocktakeAssignments.sessionId, stocktakeSessions.id),
      )
      .where(eq(stocktakeAssignments.id, assignmentId))
      .for("update")
      .limit(1);
    const a = rows[0];
    if (!a)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "تكليف الجرد غير موجود",
      });
    assertBranchAccess(Number(a.branchId), opts.restrictBranchId);
    if (a.method !== "PIN")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "هذا التكليف بحساب داخلي — لا PIN له",
      });
    if (a.status !== "ACTIVE")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "لا يمكن تجديد PIN لعامل غير نشط",
      });
    if (a.sessionStatus !== "COUNTING") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "إعادة توليد PIN متاحة أثناء العدّ فقط",
      });
    }

    // فرادة PIN داخل الجلسة: لا نملك النصوص (hash فقط) ⇒ نتحقق بـverifyPassword ضد بقية التكليفات.
    const siblings = await tx
      .select({
        id: stocktakeAssignments.id,
        pinHash: stocktakeAssignments.pinHash,
      })
      .from(stocktakeAssignments)
      .where(
        and(
          eq(stocktakeAssignments.sessionId, Number(a.sessionId)),
          eq(stocktakeAssignments.method, "PIN"),
        ),
      );
    let pin = "";
    outer: for (let i = 0; i < 100; i++) {
      pin = String(randomInt(0, 10000)).padStart(4, "0");
      for (const sib of siblings) {
        if (
          Number(sib.id) !== assignmentId &&
          sib.pinHash &&
          (await verifyPassword(pin, sib.pinHash))
        )
          continue outer;
      }
      break;
    }
    if (!pin)
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "تعذّر توليد رمز PIN فريد",
      });

    await tx
      .update(stocktakeAssignments)
      .set({
        pinHash: await hashPassword(pin),
        failedPinAttempts: 0,
        lockedUntil: null,
      })
      .where(eq(stocktakeAssignments.id, assignmentId));
    return { pin };
  });
}
