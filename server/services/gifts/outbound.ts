// G-م٢: منح هدية صادرة للعميل. تحاكي expenseService.createStockExpenseTx: applyMovement(OUT, GIFT_OUT)
// + postEntry(GIFT_OUT: revenue=0, profit=-cost, amount=cost, **بلا invoiceId** ⇒ خارج وعاء العمولة تلقائياً).
// لا بيع، لا نقد للصندوق، لا ذمة على العميل. حوكمة SOD (منع الإساءة): فوق عتبة التكلفة أو من غير مدير ⇒
// PENDING_APPROVAL بلا أثر، يعتمدها **مدير آخر** (approveGift، SOD-04: المعتمِد ≠ المنشئ، admin مُستثنى).
import { TRPCError } from "@trpc/server";
import { assertOperationAuthorityTx, canonicalOperationAllowed, loadOperationUserTx } from "../authorization/operationAuthority";
import Decimal from "decimal.js";
import { and, eq, inArray } from "drizzle-orm";
import { branches, customers, giftCampaigns, giftVoucherLines, giftVouchers, products, productVariants } from "../../../drizzle/schema";
import { appErrorMessage } from "@shared/errors";
import { canIssueDigitalGiftOrExpense, type PermissionMap } from "@shared/permissions";
import type { Tx } from "../../db";
import { extractInsertId } from "../../lib/insertId";
import { applyMovement, applyValuedInboundMovement, convertToBaseQuantity, isBundleVariant, isServiceVariant } from "../inventoryService";
import { lockEconomicInventoryScope, readEconomicOwnedPositions } from "../inventory/economicOwnership";
import { findIdempotentRefId, recordIdempotencyKey } from "../idempotency";
import { postEntry } from "../ledgerService";
import { assertPeriodOpen } from "../periodLockService";
import {
  consumeReservedDigitalGiftTx,
  issueOrReserveDigitalNonSaleTx,
  releaseReservedDigitalGiftTx,
  resolveDigitalNonSaleLinesTx,
  reverseDigitalNonSaleTx,
  type DigitalNonSaleLineInput,
} from "../digitalCards/nonSaleIssuanceService";
import {
  createPostingIntent,
  signedPostingLines,
} from "../accounting/postingEngine";
import { money, round2 } from "../money";
import { withTx, type Actor } from "../tx";
import { logAuditTx } from "../auditService";
import { autoDecideForActiveOwner } from "../approval/ownerAutoDecision";
import { ensureAndLockBranchStock, nextGiftNumber } from "./helpers";

/** عتبة تكلفة الهدية الصادرة قبل إلزام اعتماد مدير آخر (د.ع). قابلة للضبط لاحقاً عبر الإعدادات. */
export const GIFT_APPROVAL_THRESHOLD = "50000";

export interface OutboundGiftLineInput {
  variantId: number;
  productUnitId: number;
  quantity: number;
  refSalePrice?: string | null;
}
export interface CreateOutboundGiftInput {
  branchId: number;
  customerId?: number | null;
  giftType?: string | null;
  reason?: string | null;
  notes?: string | null;
  campaignId?: number | null; // ربط حملة (G-م٧) — ميزانيّتها (إن وُجدت) تُفرَض بقفل تسلسليّ
  clientRequestId?: string | null; // حماية من الازدواج (إعادة إرسالٍ بعد فقد الردّ ⇒ لا خصم/قيد مزدوج)
  lines: OutboundGiftLineInput[];
}
export interface OutboundGiftResult {
  giftVoucherId: number;
  giftNumber: string;
  status: "PENDING_APPROVAL" | "DELIVERED" | "CANCELLED" | "REVERSED";
  totalCost: string;
  pending: boolean;
}
type Converted = { variantId: number; productUnitId: number; quantity: string; baseQuantity: number; refSalePrice: string | null };

/** يحوّل الأسطر لوحدة الأساس ويمنع البكج/الخدميّ (لا مخزون ذاتيّ). */
async function convertLines(tx: Tx, lines: OutboundGiftLineInput[]): Promise<Converted[]> {
  const out: Converted[] = [];
  for (const ln of lines) {
    if (!(ln.quantity > 0)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر حفظ سطر الهدية",
          why: `كمية الهدية يجب أن تكون موجبة، والقيمة المُرسَلة ${ln.quantity}`,
          doThis: "أدخل كميّةً موجبة في «الكمية» ثمّ أعد الإرسال",
        }),
      });
    }
    if (await isBundleVariant(tx, ln.variantId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر منح الهدية لمنتج بكج (مركّب)",
          why: "البكج بلا مخزونٍ ذاتيّ ولا كلفةٍ ذاتيّة، فمنحه هديّةً يعادل تفريغَ رصيد المكوّنات بلا أثرٍ يُحسَب",
          doThis: "افتح شاشة الهدية وامنح مكوّنات البكج مباشرةً بدلاً منه، فيُطبَّق الخصم على كل مكوّن بتكلفته",
        }),
      });
    }
    if (await isServiceVariant(tx, ln.variantId)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر منح الهدية لمنتج خدميّ",
          why: "المنتج الخدميّ بلا مخزونٍ يُخصَم منه ولا كلفةٍ يُقيَّد بها الهدية",
          doThis: "امنح صنفاً مخزنياً بدلاً منه، أو استعمل «قسيمة خصم» على فاتورة الخدمة",
        }),
      });
    }
    const consRow = (
      await tx
        .select({ isConsignment: products.isConsignment })
        .from(productVariants)
        .innerJoin(products, eq(productVariants.productId, products.id))
        .where(eq(productVariants.id, ln.variantId))
        .limit(1)
    )[0];
    if (consRow?.isConsignment) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر منح هدية من صنف امانة",
          why: "صنف الامانة مملوك للمودع وليس ضمن مخزون الشركة المملوك فلا يجوز صرفه كهدية على حساب المخزون",
          doThis: "عالج الصنف عبر سندات الامانة او تملكه بفاتورة شراء قبل صرفه كهدية",
        }),
      });
    }
    const conv = await convertToBaseQuantity(tx, ln.productUnitId, ln.quantity, ln.variantId);
    out.push({
      variantId: ln.variantId,
      productUnitId: ln.productUnitId,
      quantity: money(ln.quantity).toFixed(4),
      baseQuantity: conv.baseQuantity,
      refSalePrice: ln.refSalePrice ?? null,
    });
  }
  return out;
}

/**
 * المرحلة ١ لقفل الحملة: تُستدعى **قبل** أي قفل مخزون/متغيّرات — يطابق ترتيب approveGift (حملة ← مخزون ←
 * متغيّرات) فلا ينعكس الترتيب بين الإنشاء والاعتماد (تدقيق Codex P2 — ترتيبٌ معكوس يُنتج deadlock حين
 * يتزامن إنشاءُ هديةٍ مع اعتماد أخرى لنفس الحملة/الصنف). يرمي إن كانت الحملة غير موجودة أو مغلقة، ويعيد
 * budgetCost (أو null) لاستعماله لاحقاً في المرحلة ٢ بعد معرفة تكلفة الهدية.
 */
function toCampaignYmd(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  if (typeof val === "string") return val.slice(0, 10);
  return val.toISOString().slice(0, 10);
}

function todayBaghdadYmd(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Baghdad",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function assertCampaignDateWindow(
  camp: { startDate: Date | string | null; endDate: Date | string | null },
  whatLabel: string,
): void {
  const today = todayBaghdadYmd();
  const startYmd = toCampaignYmd(camp.startDate);
  if (startYmd && today < startYmd) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: whatLabel,
        why: `الحملة لم تبدا بعد وتاريخ بدايتها المحدد هو ${startYmd}`,
        doThis: "انتظر حلول تاريخ بدء الحملة او اختر حملة سارية حاليا",
      }),
    });
  }
  const endYmd = toCampaignYmd(camp.endDate);
  if (endYmd && today > endYmd) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: whatLabel,
        why: `انتهت فترة صلاحية الحملة بتاريخ ${endYmd}`,
        doThis: "اختر حملة سارية من شاشة حملات الهدايا او انشئ حملة جديدة",
      }),
    });
  }
}

async function lockCampaignRow(tx: Tx, campaignId: number): Promise<string | null> {
  const camp = (
    await tx
      .select({
        status: giftCampaigns.status,
        budgetCost: giftCampaigns.budgetCost,
        startDate: giftCampaigns.startDate,
        endDate: giftCampaigns.endDate,
      })
      .from(giftCampaigns)
      .where(eq(giftCampaigns.id, campaignId))
      .for("update")
      .limit(1)
  )[0];
  if (!camp) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: appErrorMessage({
        what: "تعذر ربط الهدية بالحملة",
        why: `الحملة رقم ${campaignId} غير موجودة او ازيلت`,
        doThis: "افتح شاشة حملات الهدايا واختر حملة نشطة او انشئ حملة جديدة",
      }),
    });
  }
  if (camp.status !== "ACTIVE") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذر ربط الهدية بالحملة",
        why: `الحملة مغلقة (حالتها ${camp.status}) ولا تربط بها هدايا جديدة`,
        doThis: "اختر حملة نشطة من حملات الهدايا او انشئ حملة جديدة",
      }),
    });
  }
  assertCampaignDateWindow(camp, "تعذر ربط الهدية بالحملة");
  return camp.budgetCost;
}

/**
 * المرحلة ٢: تتحقّق من الميزانيّة بعد حساب تكلفة الهدية (القفل من المرحلة ١ لا يزال سارياً لنفس المعاملة).
 * ⚠️ قراءة المُنفَق **يجب** أن تكون FOR UPDATE (قراءة حيّة) لا SELECT عاديّاً (تدقيق Codex P1): تحت
 * REPEATABLE READ الافتراضي في MySQL، قراءةٌ عاديّة تُرجع لقطة المعاملة المُثبَّتة عند أوّل قراءةٍ فيها
 * (قبل انتظار قفل الحملة أعلاه) — فلا ترى هديةً منافِسةً على نفس الحملة التزمت (commit) بعد أخذ اللقطة
 * وقبل حصولنا على القفل، فيتّفق مديران على «متبقٍّ كافٍ» يتجاوز مجموعهما الميزانيّة فعلياً. FOR UPDATE
 * يفرض قراءةً حيّةً (current read) تتجاوز اللقطة القديمة، مطابقةً لأحدث التزامٍ فعليّ.
 */
async function checkCampaignBudget(tx: Tx, campaignId: number, budgetCost: string | null, additionalCost: Decimal): Promise<boolean> {
  if (budgetCost == null) return false;
  const spentRow = await tx
    .select({ spent: giftVouchers.totalCost })
    .from(giftVouchers)
    .where(and(eq(giftVouchers.campaignId, campaignId), eq(giftVouchers.status, "DELIVERED")))
    .for("update");
  const spent = spentRow.reduce((acc, r) => acc.plus(money(r.spent ?? "0")), money(0));
  return spent.plus(additionalCost).gt(money(budgetCost));
}

/** يقفل المتغيّرات تصاعدياً ويقرأ WAVG (costPrice لكل وحدة أساس). يعيد خريطة التكلفة. */
async function lockCosts(tx: Tx, variantIds: number[]): Promise<Map<number, string>> {
  const rows = await tx
    .select({ id: productVariants.id, cost: productVariants.costPrice })
    .from(productVariants)
    .where(inArray(productVariants.id, variantIds))
    .for("update");
  return new Map<number, string>(rows.map((v) => [Number(v.id), String(v.cost ?? "0")]));
}

/** يطبّق الأثر: خصم مخزون OUT لكل صنف (تصاعدياً) + قيد GIFT_OUT واحد (revenue=0, profit=-cost, بلا invoiceId). */
async function applyOutboundEffect(
  tx: Tx,
  giftVoucherId: number,
  giftNumber: string,
  branchId: number,
  customerId: number | null,
  qtyByVariant: Map<number, number>,
  totalCost: string,
  actor: Actor,
): Promise<void> {
  const variantIds = Array.from(qtyByVariant.keys()).sort((a, b) => a - b);
  for (const variantId of variantIds) {
    await applyMovement(tx, {
      variantId,
      branchId,
      baseQuantity: qtyByVariant.get(variantId)!,
      movementType: "OUT",
      referenceType: "GIFT_OUT",
      referenceId: giftVoucherId,
      documentNumber: giftNumber,
      createdBy: actor.userId,
    });
  }
  const total = money(totalCost);
  // قيد GIFT_OUT: مصروف هدايا وترويج بالكلفة — بلا invoiceId ⇒ لا يظهر في وعاء عمولة أي بائع.
  await postEntry(tx, {
    entryType: "GIFT_OUT",
    branchId,
    customerId: customerId ?? undefined,
    cost: total,
    amount: total,
    revenue: money(0),
    profit: round2(money(0).minus(total)),
    postingIntent: createPostingIntent(
      "GIFT_OUT_PROMO",
      "GIFT_OUT",
      signedPostingLines("GIFTS_PROMO", "INVENTORY", total),
    ),
    dedupeKey: `GIFT:${giftVoucherId}`,
    notes: "هدية صادرة للعميل",
  });
}

export async function createOutboundGift(input: CreateOutboundGiftInput, actor: Actor): Promise<OutboundGiftResult> {
  if (!input.lines?.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر حفظ سند الهدية",
        why: "سند الهدية بلا أسطر، ولا يُقبل سندٌ فارغ",
        doThis: "أضف صنفاً واحداً على الأقل مع كميّته من زرّ «إضافة صنف»، ثمّ أعد الحفظ",
      }),
    });
  }

  const result = await withTx(async (tx) => {
    const canonicalAuthorized = await assertOperationAuthorityTx(tx, actor, "gifts.createOutbound", true);
    const canApprove = canonicalAuthorized
      ? canonicalOperationAllowed(await loadOperationUserTx(tx, actor.userId), "gifts.approveGift") === true
      : actor.role === "manager";
    const b = (await tx.select({ id: branches.id }).from(branches).where(eq(branches.id, input.branchId)).limit(1))[0];
    if (!b) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر حفظ سند الهدية",
          why: `الفرع رقم ${input.branchId} غير موجود أو أُزيل`,
          doThis: "اختر فرعاً موجوداً من قائمة الفروع، أو راجع مدير النظام (admin) لإنشاء الفرع",
        }),
      });
    }
    if (input.customerId != null) {
      const c = (await tx.select({ id: customers.id }).from(customers).where(eq(customers.id, input.customerId)).limit(1))[0];
      if (!c) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "تعذّر حفظ سند الهدية",
            why: `العميل رقم ${input.customerId} غير موجود أو أُزيل`,
            doThis: "اختر عميلاً من القائمة، أو أنشئ العميل أوّلاً من «العملاء»، أو احفظ الهدية بلا عميلٍ محدَّد",
          }),
        });
      }
    }

    // حماية الازدواج (تدقيق Codex P1): إعادة إرسالٍ بنفس clientRequestId ⇒ تُعاد نتيجة السند الأصليّ
    // بلا خصمٍ ولا قيدٍ ثانٍ (auto-post) ولا سندٍ معلَّقٍ مكرَّر. القيد الفريد يُفشِل السباق المتزامن.
    const replayId = await findIdempotentRefId(tx, "gifts.outbound", input.clientRequestId);
    if (replayId) {
      const ex = (await tx
        .select({ n: giftVouchers.giftNumber, st: giftVouchers.status, tc: giftVouchers.totalCost })
        .from(giftVouchers)
        .where(eq(giftVouchers.id, replayId))
        .limit(1))[0];
      if (!ex || !["PENDING_APPROVAL", "DELIVERED", "CANCELLED", "REVERSED"].includes(ex.st)) {
        throw new TRPCError({ code: "CONFLICT", message: appErrorMessage({
          what: "تعذّر استرداد نتيجة طلب الهدية", why: "السند الأصلي غير موجود أو حالته لا تطابق عملية الإهداء",
          doThis: "افتح قائمة الهدايا وراجع السند الأصلي قبل إنشاء طلب آخر",
        }) });
      }
      const status = ex.st as OutboundGiftResult["status"];
      return { giftVoucherId: replayId, giftNumber: ex.n, status, totalCost: String(ex.tc), pending: status === "PENDING_APPROVAL" };
    }

    const converted = await convertLines(tx, input.lines);
    const variantIds = Array.from(new Set(converted.map((c) => c.variantId))).sort((a, b) => a - b);

    // ربط حملة (G-م٧) — المرحلة ١: قفل صفّ الحملة **قبل** قفل المخزون/المتغيّرات أدناه (يطابق ترتيب
    // approveGift: حملة ← مخزون ← متغيّرات — تدقيق Codex P2، ترتيبٌ معكوس بين المسارين يُنتج deadlock).
    // يرمي فوراً إن كانت الحملة مغلقة/غير موجودة، ويحفظ الميزانيّة لفحصها في المرحلة ٢ بعد حساب التكلفة.
    const campaignBudget = input.campaignId != null ? await lockCampaignRow(tx, input.campaignId) : null;

    // mutex المتغيّرات ثم branchStock (الترتيب الحاكم مع الوارد/الشراء).
    await ensureAndLockBranchStock(tx, variantIds, input.branchId);
    const costMap = await lockCosts(tx, variantIds);

    // تكلفة كل سطر (WAVG لكل وحدة أساس × كمية الأساس) + الإجمالي + تجميع الكمية لكل صنف.
    let total = money(0);
    const qtyByVariant = new Map<number, number>();
    const perLine = converted.map((c) => {
      const unitBaseCost = money(costMap.get(c.variantId) ?? "0");
      const lineCost = round2(unitBaseCost.times(c.baseQuantity));
      total = total.plus(lineCost);
      qtyByVariant.set(c.variantId, (qtyByVariant.get(c.variantId) ?? 0) + c.baseQuantity);
      return { ...c, unitCostSnapshot: round2(unitBaseCost).toFixed(2), lineCost: lineCost.toFixed(2) };
    });
    const totalCost = round2(total);

    // ربط حملة — المرحلة ٢: فحص الميزانيّة الآن بعد معرفة التكلفة (القفل من المرحلة ١ لا يزال سارياً).
    const overCampaignBudget = input.campaignId != null ? await checkCampaignBudget(tx, input.campaignId, campaignBudget, totalCost) : false;

    // حوكمة SOD: الإدارة المفوضة بالاعتماد تنجز تحت العتبة؛ ما فوقها أو فوق الميزانية يحتاج اعتماداً منفصلاً.
    const isAdmin = actor.role === "admin";
    const overThreshold = totalCost.gt(money(GIFT_APPROVAL_THRESHOLD));
    const needsApproval = !isAdmin && (overThreshold || !canApprove || overCampaignBudget);

    const giftNumber = await nextGiftNumber(tx, input.branchId);
    const insHead = await tx.insert(giftVouchers).values({
      giftNumber,
      direction: "OUT",
      branchId: input.branchId,
      customerId: input.customerId ?? null,
      campaignId: input.campaignId ?? null,
      giftType: input.giftType?.trim() || null,
      reason: input.reason?.trim() || null,
      sellable: true,
      status: needsApproval ? "PENDING_APPROVAL" as const : "DELIVERED" as const,
      totalCost: totalCost.toFixed(2),
      notes: input.notes?.trim() || null,
      createdBy: actor.userId,
      approvedBy: needsApproval ? null : actor.userId,
      approvedAt: needsApproval ? null : new Date(),
    });
    const giftVoucherId = extractInsertId(insHead);
    if (input.clientRequestId) await recordIdempotencyKey(tx, "gifts.outbound", input.clientRequestId, giftVoucherId);

    if (perLine.length > 0) {
      await tx.insert(giftVoucherLines).values(
        perLine.map((c) => ({
          giftVoucherId,
          variantId: c.variantId,
          productUnitId: c.productUnitId,
          quantity: c.quantity,
          baseQuantity: c.baseQuantity,
          unitCostSnapshot: c.unitCostSnapshot,
          lineCost: c.lineCost,
          refSalePrice: c.refSalePrice,
        })),
      );
    }

    // أثرٌ فوريّ فقط للمُنجَز (auto-post). المعلَّق: صفر أثر حتى الاعتماد.
    if (!needsApproval) {
      await applyOutboundEffect(tx, giftVoucherId, giftNumber, input.branchId, input.customerId ?? null, qtyByVariant, totalCost.toFixed(2), actor);
    }

    return {
      giftVoucherId,
      giftNumber,
      status: needsApproval ? "PENDING_APPROVAL" as const : "DELIVERED" as const,
      totalCost: totalCost.toFixed(2),
      pending: needsApproval,
    };
  });
  if (result.pending) {
    const approved = await autoDecideForActiveOwner(actor, {
      kind: "gifts.request.approve",
      id: result.giftVoucherId,
      reason: input.reason ?? input.notes ?? null,
    });
    if (approved) return { ...result, status: "DELIVERED" as const, pending: false };
  }
  return result;
}

export interface CreateDigitalOutboundGiftInput {
  branchId: number;
  customerId?: number | null;
  giftType?: string | null;
  reason?: string | null;
  notes?: string | null;
  campaignId?: number | null;
  clientRequestId?: string | null;
  digitalLines: DigitalNonSaleLineInput[];
}

/**
 * إصدار البطاقات والاشتراكات الرقمية كهدية مجانية للعميل بتكلفة `providerShare` الفعلية:
 *  - صلاحية «محاسب فما فوق» (`accountant`, `manager`, `admin`, `owner`).
 *  - يحجز ويخصم رصيد المحفظة (`GIFT_CONSUMPTION`) أو ذمة المزوّد (`PURCHASE_DIGITAL`) مع منع تكرار المرجع (`refKey`).
 *  - يقيّد `GIFT_OUT` (`GIFT_OUT_PROMO`) بتكلفة الحصة فقط وبلا تلويث مبيعات التجزئة (`digitalSaleDetails`).
 */
export async function createDigitalOutboundGift(
  input: CreateDigitalOutboundGiftInput,
  actor: Actor,
): Promise<OutboundGiftResult> {
  if (!input.digitalLines?.length) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "تعذّر إصدار سند الهدية الرقمية",
        why: "لم تُحدَّد أي بطاقة رقمية أو اشتراك في السند",
        doThis: "اختر بطاقة رقمية أو اشتراكاً واحداً على الأقل ثم أعد الحفظ",
      }),
    });
  }

  const result = await withTx(async (tx) => {
    const currentAuth = await loadOperationUserTx(tx, actor.userId);
    if (
      !currentAuth.isOwner &&
      !canIssueDigitalGiftOrExpense(
        currentAuth.role,
        currentAuth.permissionsOverride as PermissionMap | null,
      )
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "صلاحية غير كافية لإهداء البطاقات الرقمية",
          why: "إهداء البطاقات والاشتراكات الرقمية محصور بصلاحية محاسب فما فوق",
          doThis: "اطلب من المحاسب أو مدير الفرع أو المالك إصدار سند الهدية الرقمية",
        }),
      });
    }
    if (actor.role !== "admin" && !actor.isOwner && Number(input.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر إصدار سند هدية لفرع آخر",
          why: `السند موجّه للفرع رقم ${input.branchId} خارج نطاق فرعك المسنَد (${actor.branchId})`,
          doThis: "أصدر السند على فرعك المسنَد أو اطلب تنفيذه من المالك أو مسؤول النظام",
        }),
      });
    }
    await assertPeriodOpen(tx, new Date());

    if (input.customerId != null) {
      const [c] = await tx.select({ id: customers.id }).from(customers).where(eq(customers.id, input.customerId)).limit(1);
      if (!c) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: appErrorMessage({
            what: "العميل المستفيد غير موجود",
            why: `تعذّر العثور على سجل العميل رقم ${input.customerId}`,
            doThis: "اختر عميلاً قائماً من قائمة العملاء أو اترك الحقل فارغاً",
          }),
        });
      }
    }

    const replayId = await findIdempotentRefId(tx, "gifts.digitalOutbound", input.clientRequestId);
    if (replayId) {
      const [ex] = await tx
        .select({ n: giftVouchers.giftNumber, st: giftVouchers.status, tc: giftVouchers.totalCost })
        .from(giftVouchers)
        .where(eq(giftVouchers.id, replayId))
        .limit(1);
      if (ex) {
        const status = ex.st as OutboundGiftResult["status"];
        return {
          giftVoucherId: replayId,
          giftNumber: ex.n,
          status,
          totalCost: String(ex.tc),
          pending: status === "PENDING_APPROVAL",
        };
      }
    }

    const campaignBudget = input.campaignId != null ? await lockCampaignRow(tx, input.campaignId) : null;
    const { resolved, totalProviderShare, totalSellPrice } = await resolveDigitalNonSaleLinesTx(
      tx,
      input.branchId,
      input.digitalLines,
    );
    const totalCost = round2(money(totalProviderShare));
    const overCampaignBudget =
      input.campaignId != null ? await checkCampaignBudget(tx, input.campaignId, campaignBudget, totalCost) : false;
    const isAdmin = actor.role === "admin" || Boolean(actor.isOwner);
    const overThreshold = totalCost.gt(money(GIFT_APPROVAL_THRESHOLD));
    const needsApproval = !isAdmin && (overThreshold || overCampaignBudget);

    const giftNumber = await nextGiftNumber(tx, input.branchId);
    const insHead = await tx.insert(giftVouchers).values({
      giftNumber,
      direction: "OUT",
      branchId: input.branchId,
      customerId: input.customerId ?? null,
      campaignId: input.campaignId ?? null,
      giftType: input.giftType?.trim() || "بطاقة / اشتراك رقمي",
      reason: input.reason?.trim() || null,
      sellable: false,
      status: needsApproval ? ("PENDING_APPROVAL" as const) : ("DELIVERED" as const),
      totalCost: totalCost.toFixed(2),
      notes: input.notes?.trim() || null,
      createdBy: actor.userId,
      approvedBy: needsApproval ? null : actor.userId,
      approvedAt: needsApproval ? null : new Date(),
    });
    const giftVoucherId = extractInsertId(insHead);
    if (input.clientRequestId) {
      await recordIdempotencyKey(tx, "gifts.digitalOutbound", input.clientRequestId, giftVoucherId);
    }

    await tx.insert(giftVoucherLines).values(
      resolved.map((r) => ({
        giftVoucherId,
        variantId: r.variantId,
        productUnitId: r.productUnitId,
        quantity: "1.0000",
        baseQuantity: 1,
        unitCostSnapshot: round2(money(r.providerShare)).toFixed(2),
        lineCost: round2(money(r.providerShare)).toFixed(2),
        refSalePrice: round2(money(r.sellPrice)).toFixed(2),
      })),
    );

    await issueOrReserveDigitalNonSaleTx(tx, {
      kind: "GIFT",
      branchId: input.branchId,
      documentKey: `GIFT_VOUCHER:${giftVoucherId}`,
      documentLabel: giftNumber,
      resolved,
      totalSellPrice,
      reserveOnly: needsApproval,
      actor,
    });

    if (!needsApproval && totalCost.gt(0)) {
      await postEntry(tx, {
        entryType: "GIFT_OUT",
        branchId: input.branchId,
        customerId: input.customerId ?? undefined,
        cost: totalCost,
        amount: totalCost,
        revenue: money(0),
        profit: round2(money(0).minus(totalCost)),
        postingIntent: createPostingIntent(
          "GIFT_OUT_PROMO",
          "GIFT_OUT",
          signedPostingLines("GIFTS_PROMO", "INVENTORY", totalCost),
        ),
        dedupeKey: `GIFT:${giftVoucherId}`,
        notes: `هدية بطاقات واشتراكات رقمية (${giftNumber})`,
        createdBy: actor.userId,
      });
    }

    return {
      giftVoucherId,
      giftNumber,
      status: needsApproval ? ("PENDING_APPROVAL" as const) : ("DELIVERED" as const),
      totalCost: totalCost.toFixed(2),
      pending: needsApproval,
    };
  });

  if (result.pending) {
    const approved = await autoDecideForActiveOwner(actor, {
      kind: "gifts.request.approve",
      id: result.giftVoucherId,
      reason: input.reason ?? input.notes ?? null,
    });
    if (approved) return { ...result, status: "DELIVERED" as const, pending: false };
  }
  return result;
}

export interface ApproveGiftResult {
  giftVoucherId: number;
  status: "DELIVERED";
  totalCost: string;
}

/** اعتماد هدية صادرة معلَّقة (SOD-04). يعيد فحص التكلفة تحت القفل (قد تتغيّر WAVG بين الإنشاء والاعتماد). */
export async function approveGift(
  giftId: number,
  actor: Actor,
  options?: { allowBudgetOverride?: boolean },
): Promise<ApproveGiftResult> {
  const isAdmin = actor.role === "admin";

  return withTx(async (tx) => {
    await assertOperationAuthorityTx(tx, actor, "gifts.approveGift", isAdmin || actor.role === "manager");
    const gift = (await tx.select().from(giftVouchers).where(eq(giftVouchers.id, giftId)).for("update").limit(1))[0];
    if (!gift) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر اعتماد الهدية",
          why: `سند الهدية رقم ${giftId} غير موجود أو أُزيل`,
          doThis: "افتح شاشة «الهدايا الصادرة» واختر سنداً من القائمة الحاليّة",
        }),
      });
    }
    if (gift.direction !== "OUT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر اعتماد الهدية",
          why: `هذا المسار للهدايا الصادرة فقط، والسند اتّجاهه ${gift.direction}`,
          doThis: "افتح السند من شاشته الأصليّة، أو اختر هديّةً صادرة من قائمة الاعتماد",
        }),
      });
    }
    if (gift.status !== "PENDING_APPROVAL") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر اعتماد الهدية",
          why: `لا يُعتمَد إلّا طلبٌ في انتظار الموافقة — حالة هذا السند ${gift.status}`,
          doThis: "حدّث شاشة «الهدايا الصادرة» لترى الحالة الحاليّة",
        }),
      });
    }
    // عزل الفرع: غير الأدمن يعتمد فرعه فقط.
    if (!isAdmin && Number(gift.branchId) !== actor.branchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر اعتماد الهدية",
          why: `السند مسجَّل على فرعٍ آخر (فرع ${gift.branchId}) لا فرعك (${actor.branchId}), ومدير الفرع محظور من العبور بين الفروع`,
          doThis: "اعتمد السند من فرعه الأصليّ، أو اطلب من المالك/الأدمن اعتماده",
        }),
      });
    }
    // SOD-04: المُنشئ لا يعتمد هديته (admin مُستثنى للتصحيح الإداري).
    if (!isAdmin && Number(gift.createdBy) === actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر اعتماد الهدية",
          why: "أنت من فتح هذا السند، وفصل المهام (SOD-04) يمنعك من اعتماد هديّةٍ أنشأتها بنفسك",
          doThis: "اطلب من مديرٍ آخر أو من المالك اعتماد الطلب من نفس الشاشة",
        }),
      });
    }
    let lockedCampaign: {
      status: string;
      budgetCost: string | null;
      startDate: Date | string | null;
      endDate: Date | string | null;
    } | null = null;
    if (gift.campaignId != null) {
      lockedCampaign = (
        await tx
          .select({
            status: giftCampaigns.status,
            budgetCost: giftCampaigns.budgetCost,
            startDate: giftCampaigns.startDate,
            endDate: giftCampaigns.endDate,
          })
          .from(giftCampaigns)
          .where(eq(giftCampaigns.id, Number(gift.campaignId)))
          .for("update")
          .limit(1)
      )[0] ?? null;
      if (!isAdmin && lockedCampaign) {
        if (lockedCampaign.status !== "ACTIVE") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: appErrorMessage({
              what: "تعذر اعتماد الهدية",
              why: `الحملة المرتبطة بهذا السند أُغلقت (حالتها ${lockedCampaign.status}) بين الإنشاء والاعتماد`,
              doThis: "اطلب من الادمن اعتماد السند اداريا او الغ السند وانشئ هدية بحملة نشطة",
            }),
          });
        }
        assertCampaignDateWindow(lockedCampaign, "تعذر اعتماد الهدية");
      }
    }

    const lineRows = await tx.select().from(giftVoucherLines).where(eq(giftVoucherLines.giftVoucherId, giftId));
    if (!lineRows.length) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر اعتماد الهدية",
          why: `سند الهدية رقم ${giftId} بلا أسطر (حُذفت أو لم تُحفَظ)`,
          doThis: "ألغِ السند وأنشئ هديّةً جديدة بأسطرها الصحيحة",
        }),
      });
    }

    await assertPeriodOpen(tx, new Date());
    const digitalConsumed = await consumeReservedDigitalGiftTx(tx, {
      documentKey: `GIFT_VOUCHER:${giftId}`,
      documentLabel: gift.giftNumber,
      branchId: Number(gift.branchId),
      actor,
    });
    if (digitalConsumed) {
      const digitalCost = round2(money(digitalConsumed.totalProviderShare));
      if (gift.campaignId != null && lockedCampaign) {
        const overBudget = await checkCampaignBudget(
          tx,
          Number(gift.campaignId),
          lockedCampaign.budgetCost,
          digitalCost,
        );
        if (overBudget && !isAdmin && !options?.allowBudgetOverride) {
          throw new TRPCError({
            code: "CONFLICT",
            message: appErrorMessage({
              what: "تعذر اعتماد الهدية لتجاوز سقف ميزانية الحملة",
              why: "اعتماد هذا السند يرفع اجمالي تكلفة الهدايا المنصرفة فوق ميزانية الحملة المعتمدة",
              doThis: "فعل خيار التجاوز الصريح لسقف الميزانية في نافذة المراجعة او الغ السند المعلق",
            }),
          });
        }
      }
      if (digitalCost.gt(0)) {
        await postEntry(tx, {
          entryType: "GIFT_OUT",
          branchId: Number(gift.branchId),
          customerId: gift.customerId != null ? Number(gift.customerId) : undefined,
          cost: digitalCost,
          amount: digitalCost,
          revenue: money(0),
          profit: round2(money(0).minus(digitalCost)),
          postingIntent: createPostingIntent(
            "GIFT_OUT_PROMO",
            "GIFT_OUT",
            signedPostingLines("GIFTS_PROMO", "INVENTORY", digitalCost),
          ),
          dedupeKey: `GIFT:${giftId}`,
          notes: `هدية بطاقات واشتراكات رقمية (${gift.giftNumber})`,
          createdBy: actor.userId,
        });
      }
      await tx
        .update(giftVouchers)
        .set({ status: "DELIVERED", totalCost: digitalCost.toFixed(2), approvedBy: actor.userId, approvedAt: new Date() })
        .where(eq(giftVouchers.id, giftId));
      return { giftVoucherId: giftId, status: "DELIVERED", totalCost: digitalCost.toFixed(2) };
    }
    const variantIds = Array.from(new Set(lineRows.map((l) => Number(l.variantId)))).sort((a, b) => a - b);
    const consVariants = await tx
      .select({ isConsignment: products.isConsignment })
      .from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .where(inArray(productVariants.id, variantIds));
    if (consVariants.some((r) => Boolean(r.isConsignment))) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذر اعتماد هدية تحتوي صنف امانة",
          why: "صنف الامانة مملوك للمودع ولا يجوز تخفيض حساب مخزون الشركة به عبر سندات الهدايا",
          doThis: "الغ سند الهدية المعلق وعالج بضاعة الامانة عبر سندات الامانة او تملكها اولا",
        }),
      });
    }
    // mutex المتغيّرات ثم branchStock (الترتيب الحاكم).
    await ensureAndLockBranchStock(tx, variantIds, Number(gift.branchId));
    const costMap = await lockCosts(tx, variantIds);

    // إعادة فحص التكلفة تحت القفل (WAVG قد تتغيّر) + تحديث لقطات كل سطر بمعرّفه + تجميع الكمية.
    let total = money(0);
    const qtyByVariant = new Map<number, number>();
    for (const l of lineRows) {
      const vId = Number(l.variantId);
      const baseQty = Number(l.baseQuantity);
      const unitBaseCost = money(costMap.get(vId) ?? "0");
      const lineCost = round2(unitBaseCost.times(baseQty));
      total = total.plus(lineCost);
      qtyByVariant.set(vId, (qtyByVariant.get(vId) ?? 0) + baseQty);
      await tx
        .update(giftVoucherLines)
        .set({ unitCostSnapshot: round2(unitBaseCost).toFixed(2), lineCost: lineCost.toFixed(2) })
        .where(eq(giftVoucherLines.id, Number(l.id)));
    }
    const totalCost = round2(total);

    if (gift.campaignId != null && lockedCampaign) {
      const overBudget = await checkCampaignBudget(
        tx,
        Number(gift.campaignId),
        lockedCampaign.budgetCost,
        totalCost,
      );
      if (overBudget && !isAdmin && !options?.allowBudgetOverride) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعذر اعتماد الهدية لتجاوز سقف ميزانية الحملة",
            why: "اعتماد هذا السند يرفع اجمالي تكلفة الهدايا المنصرفة فوق ميزانية الحملة المعتمدة",
            doThis: "فعل خيار التجاوز الصريح لسقف الميزانية في نافذة المراجعة او الغ السند المعلق",
          }),
        });
      }
    }

    await applyOutboundEffect(
      tx,
      giftId,
      gift.giftNumber,
      Number(gift.branchId),
      gift.customerId != null ? Number(gift.customerId) : null,
      qtyByVariant,
      totalCost.toFixed(2),
      actor,
    );

    await tx
      .update(giftVouchers)
      .set({ status: "DELIVERED", totalCost: totalCost.toFixed(2), approvedBy: actor.userId, approvedAt: new Date() })
      .where(eq(giftVouchers.id, giftId));

    return { giftVoucherId: giftId, status: "DELIVERED", totalCost: totalCost.toFixed(2) };
  });
}

export interface CancelGiftResult {
  giftVoucherId: number;
  status: "CANCELLED";
}

/**
 * المسار و-١ (١٧/٨): إلغاء طلب هديةٍ صادرةٍ معلَّق — **المخرج الذي لم يكن موجوداً**.
 *
 * كانت الهدية المعلَّقة تملك مساراً واحداً: الاعتماد. فمن يكتشف خطأً في طلبه (صنفٌ غلط، كمية،
 * زبونٌ آخر) أمام خيارين كلاهما سيّئ: أن يُعتمَد إنفاقٌ لا يريده، أو أن يبقى الطلب في الطابور
 * أبداً يشوّش على المعتمِدين. الإلغاء هنا **صفر أثرٍ ماليّ** بحكم البناء: الأثر (حركة المخزون
 * وقيد التكلفة) لا يُطبَّق إلّا في `approveGift` عبر `applyOutboundEffect` — فالمعلَّق لم يمسّ
 * شيئاً بعد، والإلغاء تغييرُ حالةٍ محض.
 *
 * ومَن يُلغي: **صاحب الطلب** (سحبُ طلبك حقُّك) أو مديرٌ في فرع الهدية أو أدمن. لا يلزم فصل مهام
 * هنا لأنّ الإلغاء لا يُنشئ إنفاقاً — بخلاف الاعتماد الذي يحرسه SOD-04.
 */
export async function cancelOutboundGift(
  giftId: number,
  actor: Actor,
  reason?: string,
): Promise<CancelGiftResult> {
  const isAdmin = actor.role === "admin" || Boolean(actor.isOwner);
  const isManager = actor.role === "manager";
  return withTx(async (tx) => {
    const canonicalAuthorized = await assertOperationAuthorityTx(tx, actor, "gifts.cancelGift", true);
    const gift = (await tx.select().from(giftVouchers).where(eq(giftVouchers.id, giftId)).for("update").limit(1))[0];
    if (!gift) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب الهدية",
          why: `سند الهدية رقم ${giftId} غير موجود أو أُزيل`,
          doThis: "افتح شاشة «الهدايا الصادرة» واختر سنداً من القائمة الحاليّة",
        }),
      });
    }
    if (gift.direction !== "OUT") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب الهدية",
          why: `هذا المسار للهدايا الصادرة فقط، والسند اتّجاهه ${gift.direction}`,
          doThis: "افتح السند من شاشته الأصليّة، أو اختر هديّةً صادرة من قائمة الإلغاء",
        }),
      });
    }
    if (gift.status !== "PENDING_APPROVAL") {
      // المُنجَزة تُعالَج بعكسٍ محاسبيّ لا بإلغاء حالة (الأثر مُرحَّل فعلاً).
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب الهدية",
          why: `لا يُلغى إلّا طلبٌ معلَّق (PENDING_APPROVAL) — حالة هذه الهدية ${gift.status}`,
          doThis: "للهدية المُنجَزة (DELIVERED) استعمل «عكس/مرتجع الهدية» بدل الإلغاء، وللمُلغاة أو المرفوضة سلفاً لا حاجة لإجراءٍ آخر",
        }),
      });
    }
    const isOwnerOfRequest = Number(gift.createdBy) === actor.userId;
    if (!isAdmin && !isOwnerOfRequest && !isManager && !canonicalAuthorized) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب الهدية",
          why: "الإلغاء لصاحب الطلب أو لمديرٍ في فرع الهدية أو للأدمن، وحسابك ليس منهم",
          doThis: "اطلب من صاحب الطلب سحبَه، أو من المدير/الأدمن إلغاءه من شاشة «الهدايا الصادرة»",
        }),
      });
    }
    if (!isAdmin && Number(gift.branchId) !== actor.branchId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر إلغاء طلب الهدية",
          why: `السند مسجَّل على فرعٍ آخر (فرع ${gift.branchId}) لا فرعك (${actor.branchId})، ومدير الفرع محظور من العبور بين الفروع`,
          doThis: "افتح السند من فرعه الأصليّ، أو اطلب من المالك/الأدمن إلغاءه",
        }),
      });
    }
    const note = reason?.trim();
    await releaseReservedDigitalGiftTx(tx, `GIFT_VOUCHER:${giftId}`, actor.userId);
    await tx
      .update(giftVouchers)
      .set({
        status: "CANCELLED",
        notes: note ? `${gift.notes ? `${gift.notes}\n` : ""}أُلغي الطلب: ${note}` : gift.notes,
      })
      .where(eq(giftVouchers.id, giftId));
    return { giftVoucherId: giftId, status: "CANCELLED" };
  });
}

export interface ReverseGiftInput {
  giftId: number;
  reason: string;
  clientRequestId?: string | null;
}

export interface ReverseGiftResult {
  giftVoucherId: number;
  giftNumber: string;
  direction: "OUT" | "IN";
  status: "REVERSED";
  idempotentReplay?: boolean;
}

/**
 * A9 (PR #6): عكس سند هدية مُنجَزة (DELIVERED) — صادر أو وارد — بأثر مخزني ومحاسبي ذري كامل:
 *  - الصادر (OUT): يعيد المخزون (IN / GIFT_OUT_REV) ويعكس قيد GIFT_OUT بقيد سالب (DR INVENTORY / CR GIFTS_PROMO).
 *  - الوارد القابل للبيع (IN / sellable): يُخرج الكمية المضافة (OUT / GIFT_IN_REV) بعد التحقق من كفاية المخزون.
 *  - ينقل الحالة إلى REVERSED ويحرر ميزانية الحملة تلقائياً (حيث إن المصروف يُحتسب على status=DELIVERED فقط).
 */
export async function reverseGift(
  input: ReverseGiftInput,
  actor: Actor,
): Promise<ReverseGiftResult> {
  const reason = input.reason.trim();
  if (reason.length < 5) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: appErrorMessage({
        what: "سبب عكس الهدية مطلوب",
        why: "عكس سند هدية منجزة يمس المخزون والدفتر ويتطلب سبباً واضحاً من 5 أحرف على الأقل",
        doThis: "اكتب سبب عكس الهدية ثم أعد المحاولة",
      }),
    });
  }
  const isAdmin = actor.role === "admin" || Boolean(actor.isOwner);
  const isManager = actor.role === "manager";

  return withTx(async (tx) => {
    const canonicalAuthorized = await assertOperationAuthorityTx(tx, actor, "gifts.reverseGift", true);
    if (!isAdmin && !isManager && !canonicalAuthorized) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر عكس سند الهدية",
          why: "عكس الهدايا المنجزة متاح للمدير أو المالك أو لمن يحمل صلاحية عكس الهدايا فقط",
          doThis: "اطلب من مدير الفرع أو المالك تنفيذ العكس من شاشة الهدايا",
        }),
      });
    }

    const replayId = await findIdempotentRefId(tx, "gifts.reverse", input.clientRequestId);
    if (replayId != null) {
      if (Number(replayId) !== Number(input.giftId)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: appErrorMessage({
            what: "تعارض مفتاح الطلب",
            why: "مفتاح الطلب مستعمل سابقاً لعكس سند هدية مختلف",
            doThis: "أعد المحاولة بمفتاح طلب جديد",
          }),
        });
      }
      const existing = (
        await tx
          .select({ giftNumber: giftVouchers.giftNumber, direction: giftVouchers.direction })
          .from(giftVouchers)
          .where(eq(giftVouchers.id, replayId))
          .limit(1)
      )[0];
      return {
        giftVoucherId: replayId,
        giftNumber: existing?.giftNumber ?? "",
        direction: (existing?.direction as "OUT" | "IN") ?? "OUT",
        status: "REVERSED",
        idempotentReplay: true,
      };
    }

    const gift = (
      await tx
        .select()
        .from(giftVouchers)
        .where(eq(giftVouchers.id, input.giftId))
        .for("update")
        .limit(1)
    )[0];
    if (!gift) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: appErrorMessage({
          what: "تعذّر عكس سند الهدية",
          why: `سند الهدية رقم ${input.giftId} غير موجود أو أُزيل`,
          doThis: "افتح شاشة الهدايا واختر سنداً قائماً",
        }),
      });
    }
    if (!isAdmin && Number(gift.branchId) !== Number(actor.branchId)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر عكس سند الهدية",
          why: `السند مسجّل على فرع ${gift.branchId} وليس فرعك (${actor.branchId})`,
          doThis: "افتح السند من فرعه الأصلي أو اطلب من المالك/الأدمن عكسه",
        }),
      });
    }
    if (gift.status !== "DELIVERED") {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: appErrorMessage({
          what: "لا يمكن عكس سند الهدية بحالته الحالية",
          why: `العكس المحاسبي والمخزني ينطبق على الهدايا المنجزة (DELIVERED) فقط؛ الحالة الحالية: ${gift.status}`,
          doThis:
            gift.status === "PENDING_APPROVAL"
              ? "استخدم «إلغاء الطلب» لسحب الهدية المعلقة قبل اعتمادها"
              : "السند مغلق أو معكوس بالفعل ولا يتطلب إجراءً إضافياً",
        }),
      });
    }
    await assertPeriodOpen(tx, new Date());
    if (!isAdmin && Number(gift.createdBy) === actor.userId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: appErrorMessage({
          what: "تعذّر عكس سند الهدية",
          why: "فصل المهام يمنع منشئ سند الهدية من عكسه بنفسه",
          doThis: "اطلب من مدير آخر في الفرع أو من المالك تنفيذ عكس السند",
        }),
      });
    }

    const lines = await tx
      .select({
        variantId: giftVoucherLines.variantId,
        baseQuantity: giftVoucherLines.baseQuantity,
        lineCost: giftVoucherLines.lineCost,
        unitCostSnapshot: giftVoucherLines.unitCostSnapshot,
      })
      .from(giftVoucherLines)
      .where(eq(giftVoucherLines.giftVoucherId, input.giftId));

    const qtyByVariant = new Map<number, number>();
    const costByVariant = new Map<number, Decimal>();
    for (const ln of lines) {
      const vid = Number(ln.variantId);
      const qty = Number(ln.baseQuantity);
      qtyByVariant.set(vid, (qtyByVariant.get(vid) ?? 0) + qty);
      const lineHistoricalCost =
        ln.lineCost != null
          ? money(ln.lineCost)
          : round2(money(ln.unitCostSnapshot ?? "0").times(qty));
      costByVariant.set(vid, (costByVariant.get(vid) ?? money(0)).plus(lineHistoricalCost));
    }
    const sortedVariantIds = Array.from(qtyByVariant.keys()).sort((a, b) => a - b);
    const branchId = Number(gift.branchId);

    if (gift.direction === "OUT") {
      const reversedDigital = await reverseDigitalNonSaleTx(tx, {
        kind: "GIFT",
        documentKey: `GIFT_VOUCHER:${input.giftId}`,
        documentLabel: gift.giftNumber,
        branchId,
        reason,
        actor,
      });
      if (!reversedDigital) {
        await lockEconomicInventoryScope(tx, sortedVariantIds);
        for (const variantId of sortedVariantIds) {
          await applyValuedInboundMovement(tx, {
            variantId,
            branchId,
            baseQuantity: qtyByVariant.get(variantId)!,
            historicalValue: round2(costByVariant.get(variantId) ?? money(0)).toFixed(2),
            movementType: "IN",
            referenceType: "GIFT_OUT_REV",
            referenceId: input.giftId,
            documentNumber: gift.giftNumber,
            createdBy: actor.userId,
            notes: `عكس هدية صادرة: ${reason}`,
          });
        }
      }
      const total = money(gift.totalCost ?? "0");
      if (total.gt(0)) {
        await postEntry(tx, {
          entryType: "GIFT_OUT",
          branchId,
          customerId: gift.customerId ?? undefined,
          cost: total.neg(),
          amount: total.neg(),
          revenue: money(0),
          profit: round2(total),
          postingIntent: createPostingIntent(
            "GIFT_OUT_PROMO",
            "GIFT_OUT",
            signedPostingLines("GIFTS_PROMO", "INVENTORY", total.neg()),
          ),
          dedupeKey: `GIFT_REV:${input.giftId}`,
          notes: `عكس هدية صادرة (${gift.giftNumber}): ${reason}`,
        });
      }
    } else if (gift.sellable) {
      const scope = await lockEconomicInventoryScope(tx, sortedVariantIds);
      for (const variantId of sortedVariantIds) {
        const removedQty = qtyByVariant.get(variantId)!;
        const current = await readEconomicOwnedPositions(tx, scope, variantId);
        const existingRaw = current.positions.reduce(
          (sum, p) => sum.plus(p.ownedQuantity),
          money(0),
        );
        const existingQty = existingRaw.lt(0) ? money(0) : existingRaw;
        const oldCost = money(current.variant.costPrice ?? "0");
        const remainingQty = existingQty.minus(removedQty);
        const restoredCost =
          current.variant.product.isConsignment || oldCost.lte(0) || remainingQty.lte(0)
            ? oldCost
            : round2(existingQty.times(oldCost).dividedBy(remainingQty));
        await applyMovement(tx, {
          economicScope: scope,
          variantId,
          branchId,
          baseQuantity: removedQty,
          movementType: "OUT",
          referenceType: "GIFT_IN_REV",
          referenceId: input.giftId,
          documentNumber: gift.giftNumber,
          createdBy: actor.userId,
          notes: `عكس هدية واردة: ${reason}`,
        });
        if (!current.variant.product.isConsignment && remainingQty.gt(0) && !restoredCost.eq(oldCost)) {
          await tx
            .update(productVariants)
            .set({ costPrice: restoredCost.toFixed(2) })
            .where(eq(productVariants.id, variantId));
        }
      }
    }

    const appendedNotes = `${gift.notes ? `${gift.notes}\n` : ""}عُكست الهدية: ${reason}`.slice(0, 500);
    await tx
      .update(giftVouchers)
      .set({
        status: "REVERSED",
        notes: appendedNotes,
      })
      .where(eq(giftVouchers.id, input.giftId));

    if (input.clientRequestId) {
      await recordIdempotencyKey(tx, "gifts.reverse", input.clientRequestId, input.giftId);
    }

    await logAuditTx(
      tx,
      { userId: actor.userId, branchId },
      {
        action: "gifts.reverse",
        entityType: "giftVoucher",
        entityId: input.giftId,
        branchId,
        oldValue: { status: gift.status, direction: gift.direction, totalCost: gift.totalCost },
        newValue: { status: "REVERSED", reason, variantCount: sortedVariantIds.length },
      },
    );

    return {
      giftVoucherId: input.giftId,
      giftNumber: gift.giftNumber,
      direction: gift.direction as "OUT" | "IN",
      status: "REVERSED",
    };
  });
}
